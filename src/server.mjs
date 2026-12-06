import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { activityId, SlopesClient } from './api.mjs';
import { downsample, indexTrails, matchRun, parseHeartRateLog, parseReplayLog, segmentSamples } from './replay.mjs';
import { registerDataTools } from './data-tools.mjs';
import { readSession } from './session.mjs';

const dateRange = {
  from: z.iso.date().optional().describe('Inclusive first date in YYYY-MM-DD format'),
  to: z.iso.date().optional().describe('Inclusive last date in YYYY-MM-DD format'),
};
const timeFields = [
  'elapsedSeconds', 'runSeconds', 'liftSeconds', 'climbSeconds', 'otherSegmentSeconds', 'outsideRecordedSegmentsSeconds',
];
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
    resortIds: recording.resort_ids ?? [],
    sport: recording.sport_type ?? null,
    equipment: recording.equipment_type ?? null,
    distanceMeters: recording.distance ?? null,
    verticalMeters: recording.vertical ?? null,
    topSpeedMetersPerSecond: recording.top_speed ?? null,
    runs: recording.actions?.filter(({ type }) => type.toLowerCase() === 'run').length ?? null,
    favorite: recording.favorite ?? null,
  };
}

function recordingTimes(recording) {
  const start = Date.parse(recording.start ?? recording.record_start);
  const end = Date.parse(recording.end ?? recording.record_end);
  const elapsedSeconds = Number.isFinite(start) && Number.isFinite(end) && end >= start ? (end - start) / 1000 : null;
  const durations = { run: 0, lift: 0, climb: 0, other: 0 };
  const intervals = [];
  let countsKnown = Boolean(recording.actions);
  for (const segment of recording.actions ?? []) {
    const type = segment.type.toLowerCase();
    let duration = segment.duration;
    const first = Date.parse(segment.start);
    const last = Date.parse(segment.end);
    if (Number.isFinite(first) && Number.isFinite(last) && first <= last) {
      if (elapsedSeconds !== null) intervals.push([Math.max(start, first), Math.min(end, last)]);
      duration ??= (last - first) / 1000;
    }
    if (duration == null || duration < 0) countsKnown = false;
    else durations[Object.hasOwn(durations, type) ? type : 'other'] += duration;
  }
  let previous = start;
  let coveredMilliseconds = 0;
  for (const [first, last] of intervals.sort((a, b) => a[0] - b[0])) {
    if (last <= Math.max(previous, first)) continue;
    coveredMilliseconds += last - Math.max(previous, first);
    previous = last;
  }
  const coverageKnown = Boolean(recording.actions) && intervals.length === recording.actions.length;
  return {
    elapsedSeconds,
    runSeconds: countsKnown ? durations.run : null,
    liftSeconds: countsKnown ? durations.lift : null,
    climbSeconds: countsKnown ? durations.climb : null,
    otherSegmentSeconds: countsKnown ? durations.other : null,
    outsideRecordedSegmentsSeconds: coverageKnown && elapsedSeconds !== null ? elapsedSeconds - coveredMilliseconds / 1000 : null,
  };
}

function bestRun(actions, field) {
  let best = null;
  for (const [index, segment] of actions.entries()) {
    if (segment.type.toLowerCase() !== 'run' || segment[field] == null) continue;
    if (!best || segment[field] > best.value) best = { segmentIndex: index, value: segment[field] };
  }
  return best;
}

function bestAcrossActivities(recordings, field) {
  let best = null;
  for (const recording of recordings) {
    const candidate = bestRun(recording.actions ?? [], field);
    if (candidate && (!best || candidate.value > best.value)) {
      best = { ...candidate, activityId: recording.id, date: dateOf(recording) };
    }
  }
  return best;
}

async function matchingRecordings(client, { from, to, resort }) {
  if (from && to && from > to) throw new Error('The first date must be on or before the last date.');
  const resortQuery = resort?.toLowerCase();
  return (await client.getLogbook()).filter((recording) => {
    const date = dateOf(recording);
    if (from && (!date || date < from)) return false;
    if (to && (!date || date > to)) return false;
    return !resortQuery || recording.resort_names?.some((name) => name.toLowerCase().includes(resortQuery));
  }).sort((first, second) => (second.start ?? second.record_start ?? '').localeCompare(first.start ?? first.record_start ?? '')
    || first.id.localeCompare(second.id));
}

function totals(recordings, field) {
  const values = recordings.map((recording) => recording[field]).filter((value) => value !== null);
  return values.length ? values.reduce((sum, value) => sum + value, 0) : null;
}

function photoMimeType({ bytes, contentType }) {
  const header = contentType?.split(';', 1)[0];
  if (['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(header)) return header;
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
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

function segmentDetail(action, index, { lifts, trails, replay }, includeCoordinates) {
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
    ...(includeCoordinates ? {
      topSpeedLocation: action.top_speed_location?.lat == null || action.top_speed_location.long == null ? null : {
        latitude: action.top_speed_location.lat, longitude: action.top_speed_location.long,
      },
      bounds: action.min_lat == null || action.max_lat == null || action.min_long == null || action.max_long == null
        ? null : { south: action.min_lat, north: action.max_lat, west: action.min_long, east: action.max_long },
    } : {}),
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
      activities: recordings.slice(offset, offset + limit).map(stats),
    });
  });

  server.registerTool('slopes_get_activity', {
    description: 'Get ski-day stats and detailed run and lift segments, including names where available, GPS-matched trail names, minimum and maximum altitude, and average and top speed.',
    inputSchema: z.object({
      id: activityId,
      segmentLimit: z.number().int().min(1).max(100).default(30),
      segmentOffset: z.number().int().min(0).default(0),
      includeCoordinates: z.boolean().default(false).describe('Include segment bounds and top-speed locations'),
    }),
    annotations: readOnly,
  }, async ({ id, segmentLimit, segmentOffset, includeCoordinates }, context) => {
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
      source: recording.source ?? null,
      sourceDevice: recording.source_device ?? null,
      recordingStartedAt: recording.record_start ?? null,
      recordingEndedAt: recording.record_end ?? null,
      tripId: recording.trip ?? null,
      rodeWith: (recording.rode_with ?? []).map((id) => recording.friends?.find((friend) => friend.id === id) ?? { id }),
      timeBreakdown: recordingTimes(recording),
      longestRun: bestRun(actions, 'distance'),
      tallestRun: bestRun(actions, 'vertical'),
      fastestRun: bestRun(actions, 'top_speed'),
      replayAvailable: Boolean(recording.asset_cleanlog_url),
      rawGpsAvailable: Boolean(recording.asset_rawlog_url),
      experimentalGpsAvailable: Boolean(recording.asset_rawlog_experimental_url),
      heartRateAvailable: Boolean(recording.asset_heartrate_url),
      photoAvailable: Boolean(recording.asset_photo_url),
      trailMapAvailable: names.trailMapAvailable,
      replayUsedForTrailMatching: Boolean(names.replay),
      segmentCount: actions.length,
      nextSegmentOffset: nextOffset < actions.length ? nextOffset : null,
      segments: page.map((action, index) => segmentDetail(action, segmentOffset + index, names, includeCoordinates)),
    });
  });

  server.registerTool('slopes_get_activity_profile', {
    description: 'Read Replay GPS, raw GPS, or synced heart-rate samples for a day or segment. Set offset to page through every sample in order. Coordinates are optional.',
    inputSchema: z.object({
      id: activityId,
      segmentIndex: z.number().int().min(0).optional().describe('Segment index from slopes_get_activity'),
      source: z.enum(['replay', 'raw', 'heartRate', 'experimental']).default('replay'),
      offset: z.number().int().min(0).optional().describe('First sample index for full-resolution pages. Omit to sample across the whole selection.'),
      limit: z.number().int().min(2).max(250).default(120),
      includeCoordinates: z.boolean().default(false),
    }),
    annotations: readOnly,
  }, async ({ id, segmentIndex, source, offset, limit, includeCoordinates }, context) => {
    const slopes = await getClient();
    const recording = await slopes.getActivity(id, context.signal);
    const segment = segmentIndex === undefined ? undefined : recording.actions?.[segmentIndex];
    if (segmentIndex !== undefined && !segment) throw new Error('Slopes activity has no segment at that index.');
    const log = await slopes.getReplayLog(recording, context.signal, source);
    if (log === null) {
      if (source === 'replay') throw new Error('Slopes has no synced Replay track for this activity.');
      return result({ id, source, segmentIndex: segmentIndex ?? null, available: false, totalSamples: 0, nextOffset: null, samples: [] });
    }
    const samples = source === 'heartRate' ? parseHeartRateLog(log) : parseReplayLog(log);
    const selected = segment ? segmentSamples(samples, segment) : samples;
    const page = offset === undefined ? downsample(selected, limit) : selected.slice(offset, offset + limit);
    return result({
      id,
      source,
      available: true,
      segmentIndex: segmentIndex ?? null,
      totalSamples: selected.length,
      nextOffset: offset !== undefined && offset + limit < selected.length ? offset + limit : null,
      samples: page.map((sample) => ({
        timestamp: new Date(sample.time).toISOString(),
        ...(source === 'heartRate' ? { heartRateBpm: sample.heartRateBpm } : {
          altitudeMeters: sample.altitude,
          speedMetersPerSecond: sample.speed,
          headingDegrees: sample.heading,
          verticalAccuracyMeters: sample.verticalAccuracy,
          horizontalAccuracyMeters: sample.horizontalAccuracy,
          ...(includeCoordinates ? { latitude: sample.latitude, longitude: sample.longitude } : {}),
        }),
      })),
    });
  });

  server.registerTool('slopes_summarize_activities', {
    description: 'Summarize synced recordings across a date range or over your lifetime, with ski days, time breakdowns, personal bests, and resort visits.',
    inputSchema: z.object(dateRange),
    annotations: readOnly,
  }, async (filters) => {
    const matches = await matchingRecordings(await getClient(), filters);
    const recordings = matches.map((recording) => ({ ...stats(recording), ...recordingTimes(recording) }));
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
      timeBreakdown: Object.fromEntries(timeFields.map((field) => [field, totals(recordings, field)])),
      personalBests: {
        longestRun: bestAcrossActivities(matches, 'distance'),
        tallestRun: bestAcrossActivities(matches, 'vertical'),
        fastestRun: bestAcrossActivities(matches, 'top_speed'),
        highestAltitudeMeters: matches.reduce((best, { peak_altitude }) => peak_altitude == null ? best : Math.max(best ?? peak_altitude, peak_altitude), null),
      },
      resorts: [...resorts].map(([name, recordingCount]) => ({ name, recordingCount }))
        .sort((first, second) => second.recordingCount - first.recordingCount || first.name.localeCompare(second.name)),
    });
  });

  server.registerTool('slopes_get_activity_photo', {
    description: 'Read a photo attached to a synced Slopes recording when Slopes has an image file.',
    inputSchema: z.object({ id: activityId }),
    annotations: readOnly,
  }, async ({ id }, { signal }) => {
    const slopes = await getClient();
    const file = await slopes.getActivityFile(await slopes.getActivity(id, signal), 'photo', signal);
    if (!file) return result({ id, available: false });
    const mimeType = photoMimeType(file);
    if (!mimeType) throw new Error('Slopes returned an unsupported photo format.');
    const response = result({ id, available: true, mimeType });
    response.content.push({ type: 'image', mimeType, data: file.bytes.toString('base64') });
    return response;
  });

  registerDataTools(server, getClient, result);

  return server;
});
