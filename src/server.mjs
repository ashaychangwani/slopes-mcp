import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { activityId, SlopesClient } from './api.mjs';
import { downsample, indexTrails, matchRun, parseReplayLog, segmentSamples } from './replay.mjs';
import { readSession } from './session.mjs';

const dateRange = {
  from: z.iso.date().optional().describe('Inclusive first date in YYYY-MM-DD format'),
  to: z.iso.date().optional().describe('Inclusive last date in YYYY-MM-DD format'),
};
const readOnly = { readOnlyHint: true, openWorldHint: true };
const result = (data) => ({
  content: [{ type: 'text', text: JSON.stringify(data) }],
  structuredContent: data,
});

function dateOf(recording) {
  const start = recording.start ?? recording.record_start;
  if (!start) return null;
  const offsetMilliseconds = Math.round((recording.timezone_offset ?? 0) * 3_600_000);
  return new Date(Date.parse(start) + offsetMilliseconds).toISOString().slice(0, 10);
}

function stats(recording) {
  return {
    id: recording.id,
    date: dateOf(recording),
    startedAt: recording.start ?? recording.record_start ?? null,
    endedAt: recording.end ?? recording.record_end ?? null,
    resorts: recording.resort_names ?? [],
    sport: recording.sport_type ?? null,
    equipment: recording.equipment_type ?? null,
    distanceMeters: recording.distance ?? null,
    verticalMeters: recording.vertical ?? null,
    topSpeedMetersPerSecond: recording.top_speed ?? null,
    runs: recording.actions?.filter(({ type }) => type.toLowerCase() === 'run').length ?? null,
    favorite: recording.favorite ?? null,
  };
}

async function matchingRecordings(client, { from, to, resort }) {
  if (from && to && from > to) throw new Error('The first date must be on or before the last date.');
  const resortQuery = resort?.toLowerCase();
  return (await client.getLogbook()).map(stats).filter(({ date, resorts }) => {
    if (from && (!date || date < from)) return false;
    if (to && (!date || date > to)) return false;
    return !resortQuery || resorts.some((name) => name.toLowerCase().includes(resortQuery));
  }).sort((first, second) => (second.startedAt ?? '').localeCompare(first.startedAt ?? '')
    || first.id.localeCompare(second.id));
}

function totals(recordings, field) {
  const values = recordings.map((recording) => recording[field]).filter((value) => value !== null);
  return values.length ? values.reduce((sum, value) => sum + value, 0) : null;
}

async function getSegmentNames(client, recording, segments, signal) {
  const skiResorts = new Set(recording.resort_ids ?? []);
  skiResorts.delete('00000000-0000-0000-0000-000000000000');
  skiResorts.delete('00000000-0000-0000-0000-000000000001');
  const hasRuns = segments.some(({ type }) => type.toLowerCase() === 'run');
  const mapRequests = [...skiResorts].map((id) => client.getResortMap(id));
  const [maps, replay] = await Promise.all([
    Promise.allSettled(mapRequests),
    hasRuns && mapRequests.length && recording.asset_cleanlog_url
      ? client.getReplayLog(recording, signal).then(parseReplayLog).catch(() => null)
      : null,
  ]);
  const available = maps.flatMap((outcome) => outcome.status === 'fulfilled' ? [outcome.value] : []);
  return {
    lifts: new Map(available.flatMap(({ lifts }) => lifts.filter(({ name }) => name).map(({ id, name }) => [id, name]))),
    trails: available.flatMap(indexTrails),
    trailMapAvailable: available.some(({ trailMapAvailable }) => trailMapAvailable),
    replay,
  };
}

function segmentDetail(action, index, { lifts, trails, replay }) {
  const type = action.type.toLowerCase();
  const trackIds = Array.isArray(action.track_ids) ? action.track_ids : action.track_ids?.split(',') ?? [];
  const liftNames = type === 'lift' ? trackIds.map((id) => lifts.get(id.trim())).filter(Boolean) : [];
  const recordedTrails = type === 'run' ? trails.filter(({ id }) => id && trackIds.includes(id)) : [];
  const inferredTrails = type === 'run' && !recordedTrails.length && replay
    ? matchRun(segmentSamples(replay, action), trails)
    : [];
  const trailMatches = recordedTrails.length
    ? recordedTrails.map(({ id, name, difficulty }) => ({ id, name, difficulty, sampleCoverage: null }))
    : inferredTrails;
  const names = [...new Set([...liftNames, ...trailMatches.map(({ name }) => name)])];
  return {
    segmentIndex: index,
    type: action.type,
    number: action.number_of_type ?? null,
    name: names.length ? names.join(' → ') : null,
    nameSource: liftNames.length || recordedTrails.length ? 'slopes_track_id' : inferredTrails.length ? 'gps_trail_match' : null,
    trailMatches,
    startedAt: action.start ?? null,
    endedAt: action.end ?? null,
    timeOfDay: action.time_of_day ?? null,
    durationSeconds: action.duration ?? null,
    distanceMeters: action.distance ?? null,
    verticalMeters: action.vertical ?? null,
    ascentMeters: action.ascent ?? null,
    descentMeters: action.descent ?? null,
    minimumAltitudeMeters: action.min_altitude ?? null,
    maximumAltitudeMeters: action.max_altitude ?? null,
    minimumSpeedMetersPerSecond: action.min_speed ?? null,
    averageSpeedMetersPerSecond: action.average_speed ?? null,
    topSpeedMetersPerSecond: action.top_speed ?? null,
    topSpeedAltitudeMeters: action.top_speed_location?.altitude ?? null,
    calories: action.calories ?? null,
  };
}

serveStdio(() => {
  const server = new McpServer({ name: 'slopes', version: '0.1.0' });
  let savedAuthorization;
  let client;

  async function getClient() {
    const authorization = await readSession();
    if (authorization !== savedAuthorization) {
      savedAuthorization = authorization;
      client = new SlopesClient(authorization);
    }
    return client;
  }

  server.registerTool('slopes_list_activities', {
    description: 'List synced recordings from your Slopes Logbook, newest first. Filter by local ski date or resort name.',
    inputSchema: z.object({
      ...dateRange,
      resort: z.string().trim().min(1).max(120).optional(),
      limit: z.number().int().min(1).max(50).default(15),
      offset: z.number().int().min(0).default(0),
    }),
    annotations: readOnly,
  }, async ({ limit, offset, ...filters }) => {
    const recordings = await matchingRecordings(await getClient(), filters);
    return result({
      total: recordings.length,
      nextOffset: offset + limit < recordings.length ? offset + limit : null,
      activities: recordings.slice(offset, offset + limit),
    });
  });

  server.registerTool('slopes_get_activity', {
    description: 'Get ski-day stats and detailed run and lift segments, including names where available, GPS-matched trail names, minimum and maximum altitude, and average and top speed.',
    inputSchema: z.object({
      id: activityId,
      segmentLimit: z.number().int().min(1).max(100).default(30),
      segmentOffset: z.number().int().min(0).default(0),
    }),
    annotations: readOnly,
  }, async ({ id, segmentLimit, segmentOffset }, context) => {
    const slopes = await getClient();
    const recording = await slopes.getActivity(id, context.signal);
    const actions = recording.actions ?? [];
    const nextOffset = segmentOffset + segmentLimit;
    const page = actions.slice(segmentOffset, nextOffset);
    const names = await getSegmentNames(slopes, recording, page, context.signal);
    return result({
      ...stats(recording),
      peakAltitudeMeters: recording.peak_altitude ?? null,
      altitudeOffsetMeters: recording.altitude_offset ?? null,
      ascentMeters: recording.ascent ?? null,
      descentMeters: recording.descent ?? null,
      notes: recording.notes ?? null,
      conditions: recording.conditions ?? [],
      replayAvailable: Boolean(recording.asset_cleanlog_url),
      trailMapAvailable: names.trailMapAvailable,
      replayUsedForTrailMatching: Boolean(names.replay),
      segmentCount: actions.length,
      nextSegmentOffset: nextOffset < actions.length ? nextOffset : null,
      segments: page.map((action, index) => segmentDetail(action, segmentOffset + index, names)),
    });
  });

  server.registerTool('slopes_get_activity_profile', {
    description: 'Read timestamped altitude and speed samples from the Slopes Replay track for the full ski day or a single segment. Coordinates are optional.',
    inputSchema: z.object({
      id: activityId,
      segmentIndex: z.number().int().min(0).optional().describe('Segment index from slopes_get_activity'),
      limit: z.number().int().min(2).max(250).default(120),
      includeCoordinates: z.boolean().default(false),
    }),
    annotations: readOnly,
  }, async ({ id, segmentIndex, limit, includeCoordinates }, context) => {
    const slopes = await getClient();
    const recording = await slopes.getActivity(id, context.signal);
    const segment = segmentIndex === undefined ? undefined : recording.actions?.[segmentIndex];
    if (segmentIndex !== undefined && !segment) throw new Error('Slopes activity has no segment at that index.');
    const log = await slopes.getReplayLog(recording, context.signal);
    if (log === null) throw new Error('Slopes has no synced Replay track for this activity.');
    const samples = parseReplayLog(log);
    const selected = segment ? segmentSamples(samples, segment) : samples;
    return result({
      id,
      segmentIndex: segmentIndex ?? null,
      totalSamples: selected.length,
      samples: downsample(selected, limit).map((sample) => ({
        timestamp: new Date(sample.time).toISOString(),
        altitudeMeters: sample.altitude,
        speedMetersPerSecond: sample.speed,
        ...(includeCoordinates ? { latitude: sample.latitude, longitude: sample.longitude } : {}),
      })),
    });
  });

  server.registerTool('slopes_summarize_activities', {
    description: 'Summarize synced Slopes recordings across a date range, with ski days, runs, distance, vertical, top speed, and resort visits.',
    inputSchema: z.object(dateRange),
    annotations: readOnly,
  }, async (filters) => {
    const recordings = await matchingRecordings(await getClient(), filters);
    const days = new Set();
    const resorts = new Map();
    let topSpeed = null;
    for (const { date, resorts: names, topSpeedMetersPerSecond } of recordings) {
      if (date) days.add(date);
      for (const name of new Set(names)) resorts.set(name, (resorts.get(name) ?? 0) + 1);
      if (topSpeedMetersPerSecond !== null) {
        topSpeed = Math.max(topSpeed ?? topSpeedMetersPerSecond, topSpeedMetersPerSecond);
      }
    }
    return result({
      recordingCount: recordings.length,
      skiDays: days.size,
      runs: totals(recordings, 'runs'),
      distanceMeters: totals(recordings, 'distanceMeters'),
      verticalMeters: totals(recordings, 'verticalMeters'),
      topSpeedMetersPerSecond: topSpeed,
      resorts: [...resorts].map(([name, recordingCount]) => ({ name, recordingCount }))
        .sort((first, second) => second.recordingCount - first.recordingCount || first.name.localeCompare(second.name)),
    });
  });

  return server;
});
