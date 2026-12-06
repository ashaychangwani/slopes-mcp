import { z } from 'zod';
import { activityId, person } from './api.mjs';
import { parseResortStatus } from './resort-status.mjs';

const pageInput = {
  limit: z.number().int().min(1).max(50).default(20),
  offset: z.number().int().min(0).default(0),
};
const year = z.number().int().min(1900).max(2200);
const resortFields = [
  'id', 'slug', 'name', 'name_en', 'name_ja', 'coordinate', 'location_name', 'country', 'country_code',
  'state_or_province', 'city', 'logo_url', 'website', 'status_page', 'ski_patrol', 'general_phone',
  'difficulty_system', 'closed_on', 'part_of', 'collectives', 'stats_base_altitude', 'stats_summit_altitude',
  'stats_distance', 'very_easy_run_count', 'easy_run_count', 'intermediate_run_count', 'expert_run_count',
  'offpiste_run_count', 'mapdata_generation', 'has_navigation', 'has_trail_details', 'supports_status',
  'supports_live_status', 'premium_maps_unlocked', 'bounds', 'lifts',
];

function pick(data, keys) {
  if (!data || typeof data !== 'object') return {};
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]]));
}

function array(value) {
  return Array.isArray(value) ? value : [];
}

function page(values, { limit, offset }) {
  return {
    total: values.length,
    nextOffset: offset + limit < values.length ? offset + limit : null,
    items: values.slice(offset, offset + limit),
  };
}

function people(values) {
  return array(values).flatMap((entry) => {
    const parsed = person.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

function syncedIds(index, kind) {
  const changes = index[kind];
  const deleted = new Set(array(changes?.deleted).map(({ id }) => id));
  return [...new Set([...array(changes?.created), ...array(changes?.updated)].map(({ id }) => id))]
    .filter((id) => !deleted.has(id) && activityId.safeParse(id).success);
}

function dateValue(value) {
  if (value == null) return null;
  const numeric = typeof value === 'number' || /^-?\d+(?:\.\d+)?$/.test(value);
  const date = numeric ? new Date(Number(value) * 1000) : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : value;
}

// These resource payloads include map geometry and app-specific metadata. Leave credentials and
// capability links inside Slopes, including invitations and friend location downloads.
function displayData(value) {
  if (Array.isArray(value)) return value.map(displayData);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !/(token|password|secret|inviteurl|invite_url|locationlogs|asset_)/i.test(key))
    .map(([key, field]) => [key, displayData(field)]));
}

async function getTrip(client, id, signal) {
  const response = await client.getTrip(id, signal);
  const trip = response.data ?? response;
  return {
    ...pick(trip, ['id', 'name', 'role', 'timezone_offset']),
    start: dateValue(trip.start),
    end: dateValue(trip.end),
    destinations: displayData(array(trip.destinations)),
    people: people(trip.friends),
    registered: array(trip.registered).flatMap((entry) => typeof entry === 'string' ? [entry] : people([entry])),
    owner: typeof trip.owner === 'string' ? trip.owner : people([trip.owner])[0] ?? null,
  };
}

function competition(response, pagination) {
  const names = new Map(people(response.friends).map((friend) => [friend.id, friend]));
  const stats = array(response.stats).map((entry) => ({
    ...pick(entry, ['id', 'days', 'runs', 'timeOnRuns', 'totalVertical', 'totalDistance', 'maxDailyVertical', 'maxDailyDistance', 'topSpeed']),
    person: names.get(entry.id) ?? null,
  }));
  return { ...page(stats, pagination), resortVisits: array(response.visits).map((entry) => pick(entry, ['id', 'lat', 'lon', 'count'])) };
}

export function registerDataTools(server, getClient, result) {
  function register(name, description, inputSchema, handler) {
    server.registerTool(`slopes_${name}`, {
      description, inputSchema, annotations: { readOnlyHint: true, openWorldHint: true },
    }, async (args, { signal }) => result(await handler(await getClient(), args, signal)));
  }

  register('get_account', 'Read your Slopes profile, plan, favorite or watched resorts, and enabled integrations.', z.object({}),
    async (client, _, signal) => {
      const account = await client.getAccount(signal);
      return {
        id: account.id,
        name: [account.firstname, account.lastname].filter(Boolean).join(' '),
        firstSeen: dateValue(account.first_seen),
        tier: account.pass_tier ?? null,
        planExpiresAt: dateValue(account.pass_expiration),
        favoriteResorts: array(account.fav_resorts),
        watchedResorts: array(account.watched_resorts),
        integrations: Object.fromEntries(['strava', 'garmin', 'ikon', 'insta360'].map((name) => [name, Boolean(account[`${name}_enabled`])])),
      };
    });

  register('list_friends', 'List Slopes friends, or friends who visited a specific resort.',
    z.object({ resortId: activityId.optional(), ...pageInput }), async (client, { resortId, ...pagination }, signal) => {
      const response = await client.getFriends(resortId, signal);
      return page(people(response.friends), pagination);
    });

  register('get_friend_stats', 'Read your Slopes leaderboard or friend comparisons for an activity, trip, month, season, or calendar year. Use the starting calendar year for a northern season.',
    z.discriminatedUnion('period', [
      z.object({ period: z.literal('activity'), id: activityId, ...pageInput }),
      z.object({ period: z.literal('trip'), id: activityId, ...pageInput }),
      z.object({ period: z.literal('month'), year, month: z.number().int().min(1).max(12), ...pageInput }),
      z.object({ period: z.literal('season'), year, hemisphere: z.enum(['north', 'south']).default('north'), ...pageInput }),
      z.object({ period: z.literal('year'), year, ...pageInput }),
    ]), async (client, args, signal) => competition(await client.getFriendStats(args, signal), args));

  register('list_trips', 'List past and upcoming trips synced to your Slopes account.', z.object(pageInput),
    async (client, pagination, signal) => {
      const { items, ...info } = page(syncedIds(await client.getSyncedIndex(signal), 'trips'), pagination);
      return { ...info, items: await loadDetails(items, (id) => getTrip(client, id, signal)) };
    });

  register('get_trip', 'Get a Slopes trip, its destinations, participants, and linked Logbook recordings.', z.object({ id: activityId, ...pageInput }),
    async (client, { id, ...pagination }, signal) => {
      const [trip, logbook] = await Promise.all([getTrip(client, id, signal), client.getLogbook()]);
      const recordings = logbook.filter((recording) => recording.trip === id).map((recording) => ({
        id: recording.id,
        startedAt: recording.start ?? recording.record_start ?? null,
        resorts: recording.resort_names ?? [],
        distanceMeters: recording.distance ?? null,
        verticalMeters: recording.vertical ?? null,
        runs: recording.actions?.filter(({ type }) => type.toLowerCase() === 'run').length ?? null,
      }));
      return { trip, recordings: page(recordings, pagination) };
    });

  register('get_library', 'Read your synced Guide places, routes, areas, or collections. Supply an ID to read one item including its geometry.',
    z.object({ kind: z.enum(['features', 'collections']).default('features'), id: activityId.optional(), ...pageInput }),
    async (client, { kind, id, ...pagination }, signal) => {
      const load = async (itemId) => {
        const response = await client.getLibraryItem(kind, itemId, signal);
        return displayData(response.data ?? response);
      };
      if (id) return { kind, item: await load(id) };
      const field = kind === 'features' ? 'mapFeatures' : 'collections';
      const { items, ...info } = page(syncedIds(await client.getSyncedIndex(signal), field), pagination);
      const summaries = await loadDetails(items, async (itemId) => {
        const item = await load(itemId);
        return { id: itemId, ...pick(item, ['type', 'name', 'title', 'collection_ids', 'collections', 'properties']) };
      });
      return { kind, ...info, items: summaries };
    });

  register('search_resorts', 'Search Slopes resort and collective names, or list popular resorts without a query.',
    z.object({ query: z.string().trim().min(1).max(100).optional(), ...pageInput }), async (client, { query, ...pagination }, signal) => {
      const data = await client.searchResorts(query, signal);
      return {
        ...page(array(data.resorts ?? data.data).map((resort) => pick(resort, resortFields)), pagination),
        locations: array(data.locations).slice(0, pagination.limit),
        collectives: array(data.collectives).slice(0, pagination.limit),
      };
    });

  register('get_resort', 'Read Slopes resort details, trails and lifts, live status, forecast, conditions, hourly weather, or snowpack. Geometry and snowpack series are optional.',
    z.object({
      id: activityId,
      section: z.enum(['overview', 'trails', 'lifts', 'gates', 'live', 'forecast', 'conditions', 'hourly', 'snowpack', 'collective']).default('overview'),
      query: z.string().trim().min(1).max(100).optional(),
      includeGeometry: z.boolean().default(false),
      includeSeries: z.boolean().default(false),
      ...pageInput,
    }), readResort);

  register('list_inbox', 'Read Slopes notifications or synced events and challenges.',
    z.object({ kind: z.enum(['notifications', 'events']), ...pageInput }), async (client, { kind, ...pagination }, signal) => {
      const { items, ...info } = page(syncedIds(await client.getSyncedIndex(signal), kind), pagination);
      const results = await loadDetails(items, async (id) => {
        const response = kind === 'notifications' ? await client.getNotification(id, signal) : await client.getEvent(id, 'details', signal);
        return displayData(response.data ?? response);
      });
      return { ...info, items: results };
    });

  register('get_event', 'Read a Slopes event or challenge by ID, including its leaderboard or participants when available.',
    z.object({ id: activityId, section: z.enum(['details', 'leaderboard', 'participants']).default('details') }),
    async (client, { id, section }, signal) => displayData(await client.getEvent(id, section, signal)));
}

async function loadDetails(ids, load) {
  const results = [];
  for (let start = 0; start < ids.length; start += 4) {
    results.push(...await Promise.all(ids.slice(start, start + 4).map(load)));
  }
  return results;
}

async function readResort(client, { id, section, query, includeGeometry, includeSeries, ...pagination }, signal) {
  if (section === 'collective') return { id, section, data: await client.getResortCollective(id, signal) };
  if (['trails', 'lifts', 'gates'].includes(section)) {
    const { runs, lifts, mappedLifts, gates, trailMapAvailable } = await client.getResortMap(id);
    const recordsByType = { trails: runs, lifts: mappedLifts, gates };
    const records = section === 'lifts' ? lifts.map((lift) => ({
      ...lift,
      ...(includeGeometry ? { geometries: mappedLifts.find(({ properties }) => properties.slopes_id === lift.id)?.geometries ?? [] } : {}),
    })) : recordsByType[section].map(({ properties, geometries }) => ({
      id: properties.slopes_id ?? null,
      name: properties.name ?? null,
      difficulty: properties['piste:difficulty'] ?? null,
      properties,
      ...(includeGeometry ? { geometries } : {}),
    }));
    const term = query?.toLowerCase();
    return { id, section, trailMapAvailable, ...page(records.filter(({ name }) => !term || name?.toLowerCase().includes(term)), pagination) };
  }

  const data = await client.getResortDetail(id, section, signal);
  if (section === 'overview') return { id, section, data: pick(data, resortFields) };
  if (section === 'live') {
    const [feed, map] = await Promise.all([client.getResortStatus(id, signal), client.getResortMap(id)]);
    const live = feed ? parseResortStatus(feed, map) : null;
    if (!live) return { id, section, available: false, statusPage: data.status_page ?? null };
    const term = query?.toLowerCase();
    const statusPage = (values) => page(values.filter(({ name }) => !term || name?.toLowerCase().includes(term)), pagination);
    return {
      id, section, available: true, updatedAt: live.updatedAt, statusPage: data.status_page ?? null,
      lifts: statusPage(live.lifts), trails: statusPage(live.trails), gates: statusPage(live.gates),
    };
  }
  if (section === 'hourly' && data.hourly) {
    const { hours, ...metadata } = data.hourly;
    return { id, section, available: true, ...metadata, ...page(array(hours), pagination), strings: data.strings?.hourly ?? {} };
  }
  if (section === 'snowpack' && data.snowpack_chart) {
    const { series, compare, ...summary } = data.snowpack_chart;
    return {
      id, section, available: true, data: summary,
      ...(includeSeries ? {
        series: Object.fromEntries(Object.entries(series ?? {}).map(([name, values]) => [name, page(array(values), pagination)])),
        compare: page(array(compare), pagination),
      } : {}),
    };
  }
  const fields = section === 'conditions' ? ['conditions_summary', 'rides', 'conditions_history'] : [section];
  const weather = pick(data, fields);
  return { id, section, available: Object.values(weather).some((entry) => entry != null), data: weather, strings: pick(data.strings ?? {}, fields) };
}
