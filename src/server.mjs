import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { activityId, SlopesClient } from './api.mjs';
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
    description: 'Get Slopes stats, notes, and run and lift segments for an activity ID returned by the Logbook list.',
    inputSchema: z.object({
      id: activityId,
      segmentLimit: z.number().int().min(1).max(100).default(30),
      segmentOffset: z.number().int().min(0).default(0),
    }),
    annotations: readOnly,
  }, async ({ id, segmentLimit, segmentOffset }, context) => {
    const recording = await (await getClient()).getActivity(id, context.signal);
    const actions = recording.actions ?? [];
    const nextOffset = segmentOffset + segmentLimit;
    return result({
      ...stats(recording),
      peakAltitudeMeters: recording.peak_altitude ?? null,
      ascentMeters: recording.ascent ?? null,
      descentMeters: recording.descent ?? null,
      notes: recording.notes ?? null,
      segmentCount: actions.length,
      nextSegmentOffset: nextOffset < actions.length ? nextOffset : null,
      segments: actions.slice(segmentOffset, nextOffset).map((action) => ({
        type: action.type,
        number: action.number_of_type ?? null,
        startedAt: action.start ?? null,
        endedAt: action.end ?? null,
        durationSeconds: action.duration ?? null,
        distanceMeters: action.distance ?? null,
        verticalMeters: action.vertical ?? null,
        topSpeedMetersPerSecond: action.top_speed ?? null,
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
