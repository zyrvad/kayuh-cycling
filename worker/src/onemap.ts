/**
 * OneMap login. Search needs a token that lasts 3 days and does not renew itself, so the Worker
 * logs in with the account secrets when it has to: isolate memory, then D1, then a fresh login.
 * Never log or return the email, password, token or login response body.
 */
import { OneMapError, searchPlaces, type Place } from "./search.ts";

const LOGIN = "https://www.onemap.gov.sg/api/auth/post/getToken";
const NAME = "onemap";
export const RENEW_BEFORE_MS = 12 * 3600_000;
export const RETRY_AFTER_MS = 60_000;
export const TIMEOUT_MS = 6000;
// A shared login older than this is abandoned (its request may have been cancelled mid-flight).
const SHARED_WAIT_MS = TIMEOUT_MS + 2000;

export interface OneMapEnv {
  DB: D1Database;
  ONEMAP_EMAIL?: string;
  ONEMAP_PASSWORD?: string;
}

export class NotConfigured extends Error {}

/** OneMap's HTTP 400 `error` texts that we recognise. Only our own wording is ever logged. */
const LOGIN_ERRORS: [RegExp, string][] = [
  [/not registered\/confirmed/i, "account is not registered or confirmed"],
  [/email address is invalid/i, "email address is invalid"],
  [/password should be between 8 and 60/i, "password must be 8 to 60 characters"],
  [/at least 3 out of 4 conditions/i, "password does not meet OneMap's password rules"],
  [/password field is empty/i, "password field is empty or invalid"],
];

async function loginFailure(res: Response): Promise<string> {
  if (res.status === 401) return "login refused";
  if (res.status !== 400) return "";
  const error = ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
  return typeof error === "string" ? LOGIN_ERRORS.find(([re]) => re.test(error))?.[1] ?? "" : "";
}

interface Token { token: string; expiresAt: number }

export function createOneMap(deps: { fetch?: typeof fetch; now?: () => number } = {}) {
  // Look up the global fetch at call time, and never call it as a method of another object.
  const fetcher: typeof fetch = (input, init) => (deps.fetch ?? fetch)(input, init);
  const now = deps.now ?? Date.now;

  let memory: Token | null = null;
  let pending: { promise: Promise<Token>; at: number } | null = null;
  let failedAt = -Infinity;

  const fresh = (t: Token | null) => !!t && t.expiresAt - now() >= RENEW_BEFORE_MS;
  const valid = (t: Token | null) => !!t && t.expiresAt > now();

  async function load(db: D1Database): Promise<Token | null> {
    try {
      const row = await db.prepare("SELECT token, expires_at FROM service_tokens WHERE name = ?")
        .bind(NAME).first<{ token: string; expires_at: number }>();
      return row ? { token: row.token, expiresAt: row.expires_at } : null;
    } catch {
      console.error("OneMap token: D1 read failed");
      return null;
    }
  }

  async function write(db: D1Database, sql: string, ...params: (string | number)[]) {
    try {
      await db.prepare(sql).bind(...params).run();
    } catch {
      console.error("OneMap token: D1 write failed");
    }
  }

  async function requestToken(env: OneMapEnv): Promise<Token> {
    let res: Response;
    try {
      res = await fetcher(LOGIN, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: env.ONEMAP_EMAIL?.trim(), password: env.ONEMAP_PASSWORD }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new Error("OneMap login: request failed");
    }
    if (!res.ok) {
      const reason = await loginFailure(res);
      throw new Error(`OneMap login ${res.status}${reason && `: ${reason}`}`);
    }
    // A parse error can quote the body, so replace it.
    const body = (await res.json().catch(() => null)) as { access_token?: unknown; expiry_timestamp?: unknown } | null;
    const token = body?.access_token;
    const expiresAt = Number(body?.expiry_timestamp) * 1000;
    if (typeof token !== "string" || !token || !(expiresAt > now())) throw new Error(`OneMap login ${res.status}: unexpected reply`);
    return { token, expiresAt };
  }

  /** One login at a time per isolate, and none for a minute after a failed one. */
  function login(env: OneMapEnv): Promise<Token> {
    if (pending && now() - pending.at < SHARED_WAIT_MS) return pending.promise;
    if (now() - failedAt < RETRY_AFTER_MS) return Promise.reject(new Error("OneMap login: waiting after a failure"));
    let promise: Promise<Token> | null = null;
    promise = (async () => {
      try {
        const t = await requestToken(env);
        memory = t;
        await write(env.DB,
          `INSERT INTO service_tokens (name, token, expires_at) VALUES (?, ?, ?)
           ON CONFLICT (name) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at`,
          NAME, t.token, t.expiresAt);
        return t;
      } catch (e) {
        failedAt = now();
        throw e;
      } finally {
        if (pending?.promise === promise) pending = null;
      }
    })();
    pending = { promise, at: now() };
    return promise;
  }

  async function currentToken(env: OneMapEnv): Promise<Token> {
    if (fresh(memory)) return memory!;
    // Another isolate may already have renewed.
    const stored = await load(env.DB);
    if (stored && stored.expiresAt > (memory?.expiresAt ?? 0)) memory = stored;
    const have = memory;
    if (fresh(have)) return have!;
    try {
      return await login(env);
    } catch (e) {
      if (!valid(have)) throw e;
      console.error(e instanceof Error ? e.message : "OneMap login failed");
      return have!;
    }
  }

  /** OneMap refused this token: forget it and get another. */
  async function replaceToken(env: OneMapEnv, rejected: Token): Promise<Token> {
    // A concurrent search may have replaced it already.
    if (memory && memory.token !== rejected.token) return memory;
    memory = null;
    await write(env.DB, "DELETE FROM service_tokens WHERE name = ? AND token = ?", NAME, rejected.token);
    return login(env);
  }

  const refused = (e: unknown) => e instanceof OneMapError && (e.status === 401 || e.status === 403);
  const run = (q: string, t: Token) => searchPlaces(q, t.token, fetcher, AbortSignal.timeout(TIMEOUT_MS));

  return {
    async search(q: string, env: OneMapEnv): Promise<Place[]> {
      if (!env.ONEMAP_EMAIL?.trim() || !env.ONEMAP_PASSWORD) throw new NotConfigured("OneMap secrets are not set");
      const t = await currentToken(env);
      try {
        return await run(q, t);
      } catch (e) {
        if (!refused(e)) throw e;
        const next = await replaceToken(env, t);
        try {
          return await run(q, next);
        } catch (again) {
          // A brand-new token refused too: don't log in again on every search.
          if (refused(again)) failedAt = now();
          throw again;
        }
      }
    },
    /** Forget everything held in memory, as a new isolate would. */
    reset() {
      memory = null;
      pending = null;
      failedAt = -Infinity;
    },
  };
}

export const oneMap = createOneMap();
