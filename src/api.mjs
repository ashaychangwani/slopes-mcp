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
const action = z.object({
  type: z.string(),
  number_of_type: z.number().int().nullish(),
  start: instant.nullish(),
  end: instant.nullish(),
  duration: optionalNumber,
  distance: optionalNumber,
  vertical: optionalNumber,
  top_speed: optionalNumber,
});
const activity = z.object({
  id: activityId,
  start: instant.nullish(),
  end: instant.nullish(),
  record_start: instant.nullish(),
  record_end: instant.nullish(),
  timezone_offset: z.number().min(-18).max(18).nullish(),
  resort_names: z.array(z.string()).nullish(),
  equipment_type: z.string().nullish(),
  sport_type: z.string().nullish(),
  favorite: z.boolean().nullish(),
  distance: optionalNumber,
  vertical: optionalNumber,
  top_speed: optionalNumber,
  peak_altitude: optionalNumber,
  ascent: optionalNumber,
  descent: optionalNumber,
  notes: z.string().nullish(),
  actions: z.array(action).nullish(),
});
const resource = z.object({ id: activityId, version: z.string() });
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
      message = 'Slopes could not find that activity.';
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
