import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { prisma } from './db';

/**
 * Paste clone — view-once with TTL.
 *
 * Invariant: with views_allowed = N, the content is returned AT MOST N times,
 * even when the reads arrive concurrently. Expired or exhausted pastes 404.
 *
 * How: one statement does the check, the increment and the read.
 *
 *   UPDATE "Paste" SET "viewsUsed" = "viewsUsed" + 1
 *    WHERE code = $1 AND "viewsUsed" < "viewsAllowed" AND "expiresAt" > (now() AT TIME ZONE 'UTC')
 *   RETURNING content
 *
 * Timezone note: Prisma stores DateTime as TIMESTAMP(3) in UTC with no zone.
 * Comparing it to now() (timestamptz) makes Postgres convert the column using
 * the session TimeZone, so on a UTC+8 host every paste looks expired the moment
 * it is created. now() AT TIME ZONE 'UTC' yields the naive UTC timestamp the
 * column actually holds.
 *
 * A row comes back only if that caller actually consumed a view. Two concurrent
 * readers cannot both see the Nth view, because the row lock serialises them and
 * the second one re-evaluates the WHERE clause after the first commits. Doing it
 * as SELECT → check → UPDATE would let both read N-1 and both succeed.
 */

const ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newCode(len = 10): string {
  const b = randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i += 1) {
    const byte = b[i] ?? 0;
    s += ALPHABET[byte % ALPHABET.length] ?? 'A';
  }
  return s;
}

const createBody = z.object({
  content: z.string().min(1).max(64 * 1024),
  viewsAllowed: z.number().int().min(1).max(100).default(1),
  ttlSeconds: z.number().int().min(30).max(60 * 60 * 24 * 30).default(3600),
});

export function registerPasteRoutes(app: FastifyInstance): void {
  app.post('/clones/paste/pastes', async (req, reply) => {
    const parsed = createBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'validation_error', details: parsed.error.flatten() });
    }
    const { content, viewsAllowed, ttlSeconds } = parsed.data;
    const paste = await prisma.paste.create({
      data: {
        code: newCode(),
        content,
        viewsAllowed,
        expiresAt: new Date(Date.now() + ttlSeconds * 1000),
      },
    });
    req.log.info({ event: 'paste.created', code: paste.code, viewsAllowed }, 'paste created');
    return reply.code(201).send({
      code: paste.code,
      viewsAllowed: paste.viewsAllowed,
      expiresAt: paste.expiresAt,
    });
  });

  app.get('/clones/paste/:code', async (req, reply) => {
    const { code } = req.params as { code: string };
    const rows = await prisma.$queryRaw<{ content: string }[]>`
      UPDATE "Paste"
         SET "viewsUsed" = "viewsUsed" + 1
       WHERE "code" = ${code}
         AND "viewsUsed" < "viewsAllowed"
         AND "expiresAt" > (now() AT TIME ZONE 'UTC')
      RETURNING "content"
    `;
    if (rows.length === 0) {
      req.log.info({ event: 'paste.miss', code }, 'paste gone or exhausted');
      return reply.code(404).send({ error: 'not_found' });
    }
    req.log.info({ event: 'paste.viewed', code }, 'paste view consumed');
    return reply.send({ code, content: rows[0]?.content ?? '' });
  });
}
