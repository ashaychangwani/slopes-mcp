import { z } from 'zod';

const apiRoot = 'https://my.getslopes.com/api/v2/';
export const activityId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const instant = z.union([z.number(), z.string().min(1)]).transform((value, context) => {
  const numeric = typeof value === 'number' || /^-?\d+(?:\.\d+)?$/.test(value);
  const date = new Date(numeric ? Number(value) * 1000 : value);
  if (Number.isFinite(date.getTime())) return date.toISOString();
  context.addIssue({ code: 'custom', message: 'Invalid activity timestamp' });
  return z.NEVER;
});
const optionalNumber = z.number().nullish();
const idList = z.array(activityId).nullish();
export const person = z.object({
  id: activityId,
  name: z.string().nullish(),
  shortName: z.string().nullish(),
});
const coordinates = z.object({ lat: z.number().nullish(), long: z.number().nullish(), altitude: optionalNumber });
const action = z.object({
  type: z.string(),
  number_of_type: z.number().int().nullish(),
  start: instant.nullish(),
  end: instant.nullish(),
  duration: optionalNumber,
  distance: optionalNumber,
  vertical: optionalNumber,
  ascent: optionalNumber,
  descent: optionalNumber,
  min_altitude: optionalNumber,
  max_altitude: optionalNumber,
  min_speed: optionalNumber,
  average_speed: optionalNumber,
  top_speed: optionalNumber,
  top_speed_location: coordinates.nullish(),
  min_lat: optionalNumber,
  max_lat: optionalNumber,
  min_long: optionalNumber,
  max_long: optionalNumber,
  calories: optionalNumber,
  time_of_day: z.string().nullish(),
  track_ids: z.union([z.string(), idList]).nullish(),
});
const activity = z.object({
  id: activityId,
  version: z.string().nullish(),
  start: instant.nullish(),
  end: instant.nullish(),
  record_start: instant.nullish(),
  record_end: instant.nullish(),
  timezone_offset: z.number().min(-18).max(18).nullish(),
  resort_ids: idList,
  resort_names: z.array(z.string()).nullish(),
  equipment_type: z.string().nullish(),
  sport_type: z.string().nullish(),
  source: z.string().nullish(),
  source_device: z.string().nullish(),
  trip: activityId.nullish(),
  rode_with: idList,
  friends: z.array(person).nullish(),
  favorite: z.boolean().nullish(),
  distance: optionalNumber,
  vertical: optionalNumber,
  top_speed: optionalNumber,
  peak_altitude: optionalNumber,
  altitude_offset: optionalNumber,
  ascent: optionalNumber,
  descent: optionalNumber,
  notes: z.string().nullish(),
  conditions: z.array(z.string()).nullish(),
  asset_cleanlog_url: z.string().nullish(),
  asset_rawlog_url: z.string().nullish(),
  asset_rawlog_experimental_url: z.string().nullish(),
  asset_heartrate_url: z.string().nullish(),
  asset_photo_url: z.string().nullish(),
  actions: z.array(action).nullish(),
});
const resort = z.object({
  mapdata_generation: activityId.nullish(),
  lifts: z.array(z.looseObject({ id: z.string(), name: z.string().nullish() })).nullish(),
}).passthrough();
const mappedFeature = z.object({
  properties: z.looseObject({
    slopes_id: z.string().nullish(),
    name: z.string().nullish(),
    'piste:difficulty': z.string().nullish(),
  }),
  geometries: z.array(z.object({ type: z.string(), coordinates: z.unknown() })),
});
const resortMap = z.object({
  runs: z.array(mappedFeature).nullish(),
  lifts: z.array(mappedFeature).nullish(),
  gates: z.array(mappedFeature).nullish(),
});
const resource = z.object({ id: activityId, version: z.string() });
const object = z.record(z.string(), z.unknown());
const assetField = {
  replay: 'asset_cleanlog_url', raw: 'asset_rawlog_url', heartRate: 'asset_heartrate_url',
  experimental: 'asset_rawlog_experimental_url', photo: 'asset_photo_url',
};
const syncResponse = z.object({
  token: z.string().nullish(),
  activities: z.object({
    created: z.array(resource).nullish(),
    updated: z.array(resource).nullish(),
    deleted: z.array(z.object({ id: activityId })).nullish(),
  }).nullish(),
});

class SlopesHttpError extends Error {
  constructor(response, signingIn) {
    const { status } = response;
    let message = `Slopes returned HTTP ${status}.`;
    if (signingIn && [400, 401, 403, 422].includes(status)) {
      message = 'Slopes declined email and password sign-in. Check your Slopes account credentials.';
    } else if (status === 401 || status === 403) {
      message = 'Slopes declined the session. Run npm run login to sign in again.';
    } else if (status === 429) {
      message = 'Slopes is rate-limiting requests. Try again later.';
    } else if (status === 404) {
      message = 'Slopes could not find the requested item.';
    }
    super(message);
    this.status = status;
  }
}

async function request(fetcher, path, { authorization, credentials, signal } = {}) {
  const headers = { Accept: 'application/json', 'User-Agent': 'slopes-mcp/0.1.0' };
  if (authorization) headers.Authorization = authorization;
  if (credentials) headers['Content-Type'] = 'application/json';

  const response = await fetcher(new URL(path, apiRoot), {
    method: credentials ? 'POST' : 'GET',
    headers,
    body: credentials ? JSON.stringify(credentials) : undefined,
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
  });
  if (!response.ok && response.status !== 304) {
    await response.body?.cancel();
    throw new SlopesHttpError(response, Boolean(credentials));
  }
  return response;
}

async function readJson(response, schema, name) {
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`Slopes returned unreadable ${name} data.`);
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Error(`Slopes returned an unexpected ${name} format.`);
  return parsed.data;
}

export async function signIn(email, password, fetcher = fetch) {
  const response = await request(fetcher, 'account/signin', { credentials: { email, password } });
  const authorization = response.headers.get('authorization');
  await response.body?.cancel();
  if (!authorization) throw new Error('Slopes sign-in returned no session.');
  return authorization;
}

export class SlopesClient {
  #authorization;
  #fetcher;
  #syncToken;
  #activities = new Map();
  #syncInProgress;
  #resorts = new Map();
  #lastActivityFile;

  constructor(authorization, fetcher = fetch) {
    this.#authorization = authorization;
    this.#fetcher = fetcher;
  }

  async getActivity(id, signal) {
    const safeId = activityId.parse(id);
    const response = await request(this.#fetcher, `activities/${safeId}`, {
      authorization: this.#authorization,
      signal,
    });
    const recording = await readJson(response, activity, 'activity');
    if (recording.id !== safeId) throw new Error('Slopes returned a different activity ID.');
    return recording;
  }

  async #getData(path, signal) {
    const response = await request(this.#fetcher, path, { authorization: this.#authorization, signal });
    return readJson(response, object, 'response');
  }

  getAccount(signal) {
    return this.#getData('account', signal);
  }

  getFriends(resortId, signal) {
    const path = resortId ? `friends/data/resort/${activityId.parse(resortId)}` : 'account/friends';
    return this.#getData(path, signal);
  }

  getFriendStats({ period, id, year, month, hemisphere }, signal) {
    const periodKeys = {
      year: `${year}`,
      month: `${year}${String(month).padStart(2, '0')}`,
      season: `${year}${hemisphere === 'south' ? 'S' : 'N'}`,
    };
    const key = period === 'activity' || period === 'trip' ? activityId.parse(id) : periodKeys[period];
    return this.#getData(`friends/data/${period}/${key}`, signal);
  }

  getSyncedIndex(signal) {
    return this.#getData('account/sync', signal);
  }

  getTrip(id, signal) {
    return this.#getData(`trips/${activityId.parse(id)}`, signal);
  }

  getLibraryItem(kind, id, signal) {
    const route = { features: 'mapFeatures', collections: 'collections' }[kind];
    return this.#getData(`${route}/${activityId.parse(id)}`, signal);
  }

  getNotification(id, signal) {
    return this.#getData(`notifications/${activityId.parse(id)}`, signal);
  }

  getEvent(id, section, signal) {
    const suffix = { details: '', leaderboard: '/leaderboard', participants: '/participants' }[section];
    return this.#getData(`events/${activityId.parse(id)}${suffix}`, signal);
  }

  searchResorts(query, signal) {
    if (!query) return this.#getData('resorts/popular', signal);
    return this.#getData(`search?${new URLSearchParams({ query, allow: 'osm' })}`, signal);
  }

  getResortDetail(id, section, signal) {
    const resortPath = `resorts/${activityId.parse(id)}`;
    const weather = {
      forecast: 'forecast', conditions: 'conditions_summary,rides,conditions_history',
      hourly: 'hourly', snowpack: 'snowpack_chart',
    }[section];
    return this.#getData(weather ? `${resortPath}?include=${weather}&allow=osm,openmeteo` : resortPath, signal);
  }

  async getResortStatus(id, signal) {
    try {
      const response = await request(this.#fetcher, `resorts/live?resort=${activityId.parse(id)}`, {
        authorization: this.#authorization,
        signal,
      });
      return response.text();
    } catch (error) {
      if (!(error instanceof SlopesHttpError) || error.status !== 404) throw error;
      return null;
    }
  }

  getResortCollective(id, signal) {
    return this.#getData(`collectives/${activityId.parse(id)}`, signal);
  }

  async getResortMap(id) {
    const safeId = activityId.parse(id);
    if (!this.#resorts.has(safeId)) {
      const pending = this.#loadResortMap(safeId).catch((error) => {
        this.#resorts.delete(safeId);
        throw error;
      });
      this.#resorts.set(safeId, pending);
    }
    return this.#resorts.get(safeId);
  }

  async #loadResortMap(id) {
    const options = { authorization: this.#authorization };
    const detail = await request(this.#fetcher, `resorts/${id}`, options);
    const { lifts, mapdata_generation: generation } = await readJson(detail, resort, 'resort');
    const summary = { generation: generation ?? null, lifts: lifts ?? [], runs: [], mappedLifts: [], gates: [], trailMapAvailable: false };
    if (!generation) return summary;

    try {
      const response = await request(this.#fetcher, `resorts/${id}/mapping/${generation}`, options);
      const map = await readJson(response, resortMap, 'resort trail map');
      return { ...summary, runs: map.runs ?? [], mappedLifts: map.lifts ?? [], gates: map.gates ?? [], trailMapAvailable: true };
    } catch (error) {
      if (!(error instanceof SlopesHttpError) || ![403, 404].includes(error.status)) throw error;
      return summary;
    }
  }

  async getReplayLog(recording, signal, source = 'replay') {
    const file = await this.getActivityFile(recording, source, signal);
    return file?.bytes.toString('utf8') ?? null;
  }

  async getActivityFile(recording, source, signal) {
    const assetUrl = recording[assetField[source]];
    if (!assetUrl) return null;
    const url = new URL(assetUrl);
    if (url.origin !== 'https://d3rwlnxnm4ktsg.cloudfront.net' || url.username || url.password) {
      throw new Error('Slopes returned an unrecognized activity file host.');
    }
    const key = JSON.stringify([recording.id, recording.version, source, url.pathname]);
    if (this.#lastActivityFile?.key === key && this.#lastActivityFile.expiresAt > Date.now()) return this.#lastActivityFile.file;

    const timeout = AbortSignal.timeout(20_000);
    let response;
    try {
      // The asset URL authorizes this request. Keep the Slopes session on the account API.
      response = await this.#fetcher(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch {
      throw new Error('Could not download the Slopes activity file.');
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`Slopes activity file returned HTTP ${response.status}.`);
    }

    const maxSize = source === 'photo' ? 5 * 1024 * 1024 : 20 * 1024 * 1024;
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > maxSize) throw new Error(`The Slopes activity file exceeds ${maxSize / 1024 / 1024} MB.`);
      chunks.push(chunk);
    }
    const file = { bytes: Buffer.concat(chunks, length), contentType: response.headers.get('content-type') };
    this.#lastActivityFile = { key, file, expiresAt: Date.now() + 120_000 };
    return file;
  }

  getLogbook() {
    this.#syncInProgress ??= this.#syncLogbook().finally(() => { this.#syncInProgress = undefined; });
    return this.#syncInProgress;
  }

  async #syncLogbook() {
    const path = this.#syncToken
      ? `account/sync?${new URLSearchParams({ token: this.#syncToken })}`
      : 'account/sync';
    const response = await request(this.#fetcher, path, { authorization: this.#authorization });
    if (response.status === 304) return [...this.#activities.values()].map(({ recording }) => recording);

    const { activities, token } = await readJson(response, syncResponse, 'Logbook');
    const next = this.#syncToken ? new Map(this.#activities) : new Map();
    const changes = new Map();
    for (const entry of [...(activities?.created ?? []), ...(activities?.updated ?? [])]) {
      changes.set(entry.id, entry.version);
    }
    for (const { id } of activities?.deleted ?? []) {
      next.delete(id);
      changes.delete(id);
    }

    const entries = [...changes];
    const batch = new AbortController();
    try {
      for (let index = 0; index < entries.length; index += 4) {
        await Promise.all(entries.slice(index, index + 4).map(async ([id, version]) => {
          const known = this.#activities.get(id);
          if (known?.version === version) {
            next.set(id, known);
            return;
          }
          try {
            next.set(id, { version, recording: await this.getActivity(id, batch.signal) });
          } catch (error) {
            if (!(error instanceof SlopesHttpError) || error.status !== 404) throw error;
            // A recording can be deleted between downloading the index and fetching it.
            next.delete(id);
          }
        }));
      }
    } finally {
      batch.abort();
    }

    this.#activities = next;
    this.#syncToken = token;
    return [...next.values()].map(({ recording }) => recording);
  }
}
