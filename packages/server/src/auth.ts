import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { Queryable } from './db.ts';
import { one } from './db.ts';

export const SESSION_COOKIE = 'grade_session';
export const SESSION_MAX_AGE_S = 180 * 24 * 3600;
export const CODE_TTL_MS = 10 * 60 * 1000;
export const CODE_MAX_ATTEMPTS = 5;
export const CODES_PER_EMAIL = 3;
export const CODE_WINDOW_MS = 15 * 60 * 1000;

export type Person = { id: string; email: string; name: string; is_superuser: boolean };

/**
 * Who is making a request. `person` is whose data they see; while a
 * superuser uses "view as", that is the target and `actor` is the superuser,
 * and the session can't write anything (§3).
 */
export type Auth = { sessionId: string; actor: Person; person: Person; readOnly: boolean; via: 'session' | 'token' };

export const sha256 = (s: string): Buffer => createHash('sha256').update(s).digest();

/** Codes are peppered so a database leak alone doesn't reveal them (10⁶ guesses otherwise). */
export const codeHash = (secret: string, email: string, code: string): Buffer =>
  createHmac('sha256', secret).update(`${email.toLowerCase()}:${code}`).digest();

export const safeEqual = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);

export const newCode = (): string => String(randomInt(0, 1_000_000)).padStart(6, '0');
export const newToken = (): string => randomBytes(32).toString('base64url');

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Fixed-window counter per key, for per-IP caps (single web process, §1). */
export class RateLimiter {
  private readonly hits = new Map<string, { n: number; reset: number }>();
  private readonly limit: number;
  private readonly windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  /** Records a hit; false when over the limit. */
  hit(key: string, now = Date.now()): boolean {
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k);
    }
    const h = this.hits.get(key);
    if (!h || h.reset <= now) {
      this.hits.set(key, { n: 1, reset: now + this.windowMs });
      return true;
    }
    h.n++;
    return h.n <= this.limit;
  }
}

export async function loadSession(db: Queryable, token: string): Promise<Auth | null> {
  const row = await one<{
    session_id: string;
    last_seen_at: Date;
    actor: Person;
    target: Person | null;
  }>(
    db,
    `select s.id as session_id, s.last_seen_at,
            json_build_object('id', a.id, 'email', a.email, 'name', a.name, 'is_superuser', a.is_superuser) as actor,
            case when t.id is null then null else
              json_build_object('id', t.id, 'email', t.email, 'name', t.name, 'is_superuser', t.is_superuser) end as target
       from session s
       join person a on a.id = s.person_id
       left join person t on t.id = s.view_as_person_id
      where s.token_hash = $1 and s.created_at > now() - make_interval(secs => $2)`,
    [sha256(token), SESSION_MAX_AGE_S],
  );
  if (!row) return null;
  if (Date.now() - row.last_seen_at.getTime() > 3600_000) {
    await db.query('update session set last_seen_at = now() where id = $1', [row.session_id]);
  }
  // Only a superuser may view as someone; if the flag was removed, the override lapses.
  const viewing = row.target && row.actor.is_superuser ? row.target : null;
  return { sessionId: row.session_id, actor: row.actor, person: viewing ?? row.actor, readOnly: viewing !== null, via: 'session' };
}

/** A personal API token for external editors (§3, §6). Only some routes accept it. */
export async function loadToken(db: Queryable, token: string): Promise<Auth | null> {
  const row = await one<{ id: string; person: Person }>(
    db,
    `update api_token t set last_used_at = now() from person p
      where t.token_hash = $1 and p.id = t.person_id
      returning t.id, json_build_object('id', p.id, 'email', p.email, 'name', p.name, 'is_superuser', p.is_superuser) as person`,
    [sha256(token)],
  );
  if (!row) return null;
  return { sessionId: '', actor: row.person, person: row.person, readOnly: false, via: 'token' };
}
