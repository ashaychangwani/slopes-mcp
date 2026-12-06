import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { signIn, SlopesClient } from '../src/api.mjs';

test('sign-in uses the authorization issued by Slopes', async () => {
  const header = await signIn('sam@example.invalid', 'fixture', async (url, request) => {
    assert.equal(url.href, 'https://my.getslopes.com/api/v2/account/signin');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.deepEqual(JSON.parse(request.body), { email: 'sam@example.invalid', password: 'fixture' });
    return Response.json({}, { headers: { Authorization: 'Bearer fixture' } });
  });
  assert.equal(header, 'Bearer fixture');
});

test('Logbook sync applies updates and deletions and retries after a failed fetch', async () => {
  const requests = [];
  const responses = [
    Response.json({ token: 'index 1', activities: { created: [{ id: 'first', version: 'v1' }] } }),
    Response.json({ id: 'first', start: 1_767_225_600, notes: 'First day' }),
    Response.json({ token: 'index 2', activities: {
      created: [{ id: 'second', version: 'v1' }], deleted: [{ id: 'first' }],
    } }),
    new Response(null, { status: 503 }),
    Response.json({ token: 'index 2', activities: {
      created: [{ id: 'second', version: 'v1' }], deleted: [{ id: 'first' }],
    } }),
    Response.json({ id: 'second', start: '2026-01-02T00:00:00Z' }),
    new Response(null, { status: 304 }),
  ];
  const slopes = new SlopesClient('Bearer fixture', async (url, request) => {
    assert.equal(url.origin, 'https://my.getslopes.com');
    assert.equal(request.headers.Authorization, 'Bearer fixture');
    assert.equal(request.method, 'GET');
    requests.push(url.pathname + url.search);
    return responses.shift();
  });

  const [first] = await slopes.getLogbook();
  assert.equal(first.start, '2026-01-01T00:00:00.000Z');
  await assert.rejects(slopes.getLogbook(), /HTTP 503/);
  const updated = await slopes.getLogbook();
  assert.deepEqual(updated.map(({ id }) => id), ['second']);
  assert.deepEqual(await slopes.getLogbook(), updated);
  assert.deepEqual(requests, [
    '/api/v2/account/sync', '/api/v2/activities/first',
    '/api/v2/account/sync?token=index+1', '/api/v2/activities/second',
    '/api/v2/account/sync?token=index+1', '/api/v2/activities/second',
    '/api/v2/account/sync?token=index+2',
  ]);
});

test('MCP tools read and summarize a synced recording after sign-in', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'slopes-mcp-test-'));
  const sessionFile = join(directory, 'session');
  const client = new Client({ name: 'slopes-test', version: '0.1.0' });
  const mockSlopes = `
    globalThis.fetch = async (url, options) => {
      if (url.hostname === 'd3rwlnxnm4ktsg.cloudfront.net') {
        if (options.headers?.Authorization) throw new Error('Session leaked to asset host');
        if (url.pathname === '/heart-rate') return new Response('1767315600,120\\n1767315601,123');
        return new Response(Array.from({ length: 6 }, (_, index) =>
          [1767315600 + index, 45 - index * 0.0002, -120, 2000 - index * 5, 180, 10 + index, -1, 3].join(',')
        ).join('\\n'));
      }
      if (options.headers.Authorization !== 'Bearer fixture') return new Response(null, { status: 401 });
      if (url.pathname.endsWith('/account/sync')) {
        if (url.searchParams.has('token')) return new Response(null, { status: 304 });
        return Response.json({
          token: 'fixture-index', activities: { created: [{ id: 'ski-day', version: 'v1' }] },
          trips: { created: [{ id: 'trip-1', version: 'v1' }] },
          mapFeatures: { created: [{ id: 'route-1', version: 'v1' }] },
        });
      }
      if (url.pathname.endsWith('/account')) return Response.json({ id: 'self', firstname: 'Sam', iap_account_token: 'never-return' });
      if (url.pathname.endsWith('/account/friends')) return Response.json({ friends: [{ id: 'friend-1', name: 'Tess' }] });
      if (url.pathname.endsWith('/friends/data/season/2026N')) {
        return Response.json({ stats: [{ id: 'self', runs: 1 }], friends: [{ id: 'self', name: 'Sam' }], locationData: ['private-fixture'] });
      }
      if (url.pathname.endsWith('/trips/trip-1')) {
        return Response.json({ data: { id: 'trip-1', name: 'December trip', inviteURL: 'private-invitation' } });
      }
      if (url.pathname.endsWith('/mapFeatures/route-1')) {
        return Response.json({ data: { id: 'route-1', name: 'Saved Ridge', geometry: { type: 'LineString' } } });
      }
      if (url.pathname.endsWith('/search')) {
        return Response.json({ resorts: [{ id: 'example-mountain', name: 'Example Mountain' }] });
      }
      if (url.pathname.endsWith('/resorts/live')) {
        return new Response('nv1\\nl1\\nr6\\ns0900\\nt1767315600\\n');
      }
      if (url.pathname.endsWith('/activities/ski-day')) {
        return Response.json({
          id: 'ski-day',
          start: '2026-01-02T01:00:00Z',
          end: '2026-01-02T01:00:08Z',
          timezone_offset: -8,
          resort_ids: ['example-mountain'],
          resort_names: ['Example Mountain'],
          distance: 4000,
          vertical: 1100,
          notes: 'Fresh snow',
          asset_cleanlog_url: 'https://d3rwlnxnm4ktsg.cloudfront.net/fixture',
          asset_rawlog_url: 'https://d3rwlnxnm4ktsg.cloudfront.net/raw',
          asset_heartrate_url: 'https://d3rwlnxnm4ktsg.cloudfront.net/heart-rate',
          trip: 'trip-1', rode_with: ['friend-1'], friends: [{ id: 'friend-1', name: 'Tess' }],
          actions: [{ type: 'Lift', track_ids: 'chair-1', start: '2026-01-02T01:00:06Z', end: '2026-01-02T01:00:08Z' }, {
            type: 'Run', duration: 170, start: '2026-01-02T01:00:00Z', end: '2026-01-02T01:00:05Z',
            min_altitude: 1975, max_altitude: 2000, min_speed: 10, average_speed: 12.5, top_speed: 15,
            top_speed_location: { lat: 45, long: -120, altitude: 1990 },
            distance: 110, vertical: 25,
          }],
        });
      }
      if (url.pathname.endsWith('/resorts/example-mountain')) {
        return Response.json({
          mapdata_generation: 'v1', lifts: [{ id: 'chair-1', name: 'Summit Chair' }],
          hourly: { hours: [{ snowfall: 1 }, { snowfall: 2 }] },
        });
      }
      if (url.pathname.endsWith('/resorts/example-mountain/mapping/v1')) {
        return Response.json({
          runs: [{
            properties: { slopes_id: 'run-1', name: 'Example Ridge', 'piste:difficulty': 'intermediate' },
            geometries: [{ type: 'LineString', coordinates: [[-120, 45], [-120, 44.9989]] }],
          }],
          lifts: [{ properties: { slopes_id: 'chair-1', name: 'Summit Chair' }, geometries: [] }],
        });
      }
      return new Response(null, { status: 404 });
    };
  `;
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ['--import', `data:text/javascript,${encodeURIComponent(mockSlopes)}`, 'src/server.mjs'],
      env: { SLOPES_SESSION_FILE: sessionFile },
    }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(({ name }) => name).sort(), [
      'slopes_get_account', 'slopes_get_activity', 'slopes_get_activity_photo', 'slopes_get_activity_profile',
      'slopes_get_event', 'slopes_get_friend_stats', 'slopes_get_library', 'slopes_get_resort',
      'slopes_get_trip', 'slopes_list_activities', 'slopes_list_friends', 'slopes_list_inbox',
      'slopes_list_trips', 'slopes_search_resorts', 'slopes_summarize_activities',
    ]);
    assert.ok(tools.every(({ annotations }) => annotations.readOnlyHint));
    const result = await client.callTool({ name: 'slopes_list_activities', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /npm run login/);

    await writeFile(sessionFile, 'Bearer fixture\n', { mode: 0o600 });
    const list = await client.callTool({
      name: 'slopes_list_activities', arguments: { resort: 'mountain', to: '2026-01-01' },
    });
    assert.equal(list.structuredContent.total, 1);
    assert.equal(list.structuredContent.activities[0].date, '2026-01-01');

    const detail = await client.callTool({
      name: 'slopes_get_activity', arguments: { id: 'ski-day', includeCoordinates: true },
    });
    assert.equal(detail.structuredContent.notes, 'Fresh snow');
    const [lift, run] = detail.structuredContent.segments;
    assert.equal(lift.name, 'Summit Chair');
    assert.equal(lift.nameSource, 'slopes_track_id');
    assert.equal(run.name, 'Example Ridge');
    assert.equal(run.nameSource, 'gps_trail_match');
    assert.equal(run.durationSeconds, 170);
    assert.equal(run.minimumAltitudeMeters, 1975);
    assert.equal(run.averageSpeedMetersPerSecond, 12.5);
    assert.deepEqual(run.topSpeedLocation, { latitude: 45, longitude: -120 });
    assert.equal(detail.structuredContent.timeBreakdown.outsideRecordedSegmentsSeconds, 1);
    assert.equal(detail.structuredContent.rodeWith[0].name, 'Tess');

    const profile = await client.callTool({
      name: 'slopes_get_activity_profile', arguments: { id: 'ski-day', segmentIndex: 1, limit: 2 },
    });
    assert.equal(profile.structuredContent.totalSamples, 6);
    assert.deepEqual(profile.structuredContent.samples.map(({ altitudeMeters, speedMetersPerSecond }) =>
      [altitudeMeters, speedMetersPerSecond]), [[2000, 10], [1975, 15]]);
    assert.equal('latitude' in profile.structuredContent.samples[0], false);

    const summary = await client.callTool({ name: 'slopes_summarize_activities', arguments: {} });
    assert.equal(summary.structuredContent.skiDays, 1);
    assert.equal(summary.structuredContent.runs, 1);
    assert.equal(summary.structuredContent.verticalMeters, 1100);
    assert.equal(summary.structuredContent.personalBests.tallestRun.value, 25);

    const call = async (name, args = {}) => {
      const output = await client.callTool({ name: `slopes_${name}`, arguments: args });
      assert.ok(!output.isError, output.content[0]?.text);
      return output.structuredContent;
    };
    const raw = await call('get_activity_profile', { id: 'ski-day', source: 'raw', limit: 2, offset: 0 });
    assert.equal(raw.nextOffset, 2);
    assert.equal(raw.samples[0].horizontalAccuracyMeters, 3);
    assert.equal(raw.samples[0].headingDegrees, 180);
    const heartRate = await call('get_activity_profile', { id: 'ski-day', source: 'heartRate' });
    assert.deepEqual(heartRate.samples.map(({ heartRateBpm }) => heartRateBpm), [120, 123]);
    assert.equal((await call('get_activity_photo', { id: 'ski-day' })).available, false);
    assert.equal((await call('get_account')).name, 'Sam');
    assert.equal((await call('get_account')).iap_account_token, undefined);
    const board = await call('get_friend_stats', { period: 'season', year: 2026 });
    assert.equal(board.items[0].person.name, 'Sam');
    assert.equal(board.locationData, undefined);
    assert.equal((await call('list_friends')).items[0].name, 'Tess');
    assert.equal((await call('list_trips')).items[0].name, 'December trip');
    const detailTrip = await call('get_trip', { id: 'trip-1' });
    assert.equal(detailTrip.trip.inviteURL, undefined);
    assert.equal(detailTrip.recordings.total, 1);
    assert.equal((await call('get_library')).items[0].name, 'Saved Ridge');
    assert.equal((await call('get_library', { id: 'route-1' })).item.geometry.type, 'LineString');
    assert.equal((await call('search_resorts', { query: 'Example' })).items[0].id, 'example-mountain');
    const live = await call('get_resort', { id: 'example-mountain', section: 'live' });
    assert.equal(live.lifts.items[0].expectedChangeLocal, '09:00');
    assert.equal(live.trails.items[0].name, 'Example Ridge');
    assert.equal(live.trails.items[0].status, 'groomed');
    const hourly = await call('get_resort', { id: 'example-mountain', section: 'hourly', limit: 1 });
    assert.equal(hourly.nextOffset, 1);
    assert.equal((await call('list_inbox', { kind: 'events' })).total, 0);
  } finally {
    await client.close();
    await rm(directory, { recursive: true, force: true });
  }
});
