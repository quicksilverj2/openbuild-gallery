import type { FastifyInstance, FastifyRequest } from 'fastify';
import { prisma } from './db';

/**
 * Shared per-key rate limiter.
 *
 * Invariant: a burst of N requests against a limit of L admits exactly L and
 * answers 429 for the rest — never L+1, never a 5xx.
 *
 * Why not an in-process Map: it is per-instance. Two instances of the API each
 * admit L, so the real limit becomes 2L the moment you scale. The counter has to
 * live in the shared store.
 *
 * Why not SELECT count → compare → INSERT: two requests can both read L-1 and
 * both insert, admitting L+1. That window is the bug the bounty is asking about.
 *
 * The mechanism here is one atomic statement per request:
 *
 *   INSERT INTO "RateWindow" (key, "windowStart", count)
 *   VALUES ($1, $2, 1)
 *   ON CONFLICT (key, "windowStart")
 *   DO UPDATE SET count = "RateWindow".count + 1
 *   RETURNING count
 *
 * The upsert takes a row lock, so concurrent callers are serialised on that one
 * row and each gets a distinct count. The caller admits if count <= limit.
 * Expired windows are ignored by the windowStart key, and a small sweeper keeps
 * the table from growing without bound.
 */

export type RateLimitOptions = {
  /** Requests allowed per window, per key. */
  limit: number;
  /** Window length in seconds. */
  windowSeconds: number;
  /** How to identify a caller. Defaults to the client IP. */
  keyOf?: (req: FastifyRequest) => string;
  /** Which routes to guard. Defaults to every request. */
  match?: (req: FastifyRequest) => boolean;
};

type WindowRow = { count: number };

function windowStartFor(now: number, windowSeconds: number): Date {
  const ms = windowSeconds * 1000;
  return new Date(Math.floor(now / ms) * ms);
}

/**
 * Returns `{ allowed, count, limit, resetAt }` and never throws on the happy
 * path: a limiter that turns every burst into a 500 has made the outage worse.
 */
export async function consume(
  key: string,
  windowStart: Date,
  limit: number,
): Promise<{ allowed: boolean; count: number }> {
  const rows = await prisma.$queryRaw<WindowRow[]>`
    INSERT INTO "RateWindow" ("key", "windowStart", "count")
    VALUES (${key}, ${windowStart}, 1)
    ON CONFLICT ("key", "windowStart")
    DO UPDATE SET "count" = "RateWindow"."count" + 1
    RETURNING "count"
  `;
  const count = rows[0]?.count ?? 1;
  return { allowed: count <= limit, count };
}

export function rateLimit(app: FastifyInstance, opts: RateLimitOptions): void {
  const {
    limit,
    windowSeconds,
    keyOf = (req) => (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip,
    match = () => true,
  } = opts;

  app.addHook('onRequest', async (req, reply) => {
    if (!match(req)) return;
    const key = keyOf(req);
    const windowStart = windowStartFor(Date.now(), windowSeconds);

    const { allowed, count } = await consume(key, windowStart, limit);
    const resetAt = new Date(windowStart.getTime() + windowSeconds * 1000);

    reply.header('x-ratelimit-limit', String(limit));
    reply.header('x-ratelimit-remaining', String(Math.max(0, limit - count)));
    reply.header('x-ratelimit-reset', String(Math.floor(resetAt.getTime() / 1000)));

    if (!allowed) {
      req.log.warn({ event: 'ratelimit.rejected', key, count, limit, windowStart }, 'rate limit hit');
      return reply.code(429).send({ error: 'rate_limited', limit, windowSeconds, retryAfter: Math.ceil((resetAt.getTime() - Date.now()) / 1000) });
    }
    req.log.info({ event: 'ratelimit.admitted', key, count, limit }, 'request admitted');
  });
}
