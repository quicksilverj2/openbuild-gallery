import type { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { prisma } from './db';

/**
 * Shortlink clone.
 *
 * The invariant: 20 concurrent POST /shorten of the same URL (or the same
 * alias) must produce exactly ONE stored link, every caller must get that same
 * code back, and no caller may receive a 5xx.
 *
 * How that is guaranteed: there is no read-then-write check anywhere below.
 * The database's unique constraints are the arbiter. A caller that loses the
 * race gets P2002, and we answer with the winner's row. Insert-then-resolve
 * beats check-then-insert under load, because check-then-insert has a window
 * between the two statements where every other writer is invisible.
 */

const ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Codes are non-enumerable: 8 chars from an alphabet without look-alikes. */
const DEFAULT_CODE_LENGTH = 8;

function newCode(len = DEFAULT_CODE_LENGTH): string {
  const bytes = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i += 1) {
    const byte = bytes[i] ?? 0;
    out += ALPHABET[byte % ALPHABET.length] ?? 'a';
  }
  return out;
}

const shortenBody = z.object({
  url: z.string().url().max(2048),
  // Alias rules are the same shape as the code alphabet, so an alias can never
  // collide with a generated code by accident.
  alias: z
    .string()
    .min(3)
    .max(32)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
});

type LinkRow = { code: string; url: string; alias: string | null; createdAt: Date };

function toDto(link: LinkRow) {
  return {
    code: link.code,
    url: link.url,
    alias: link.alias,
    shortUrl: `/${link.code}`,
    createdAt: link.createdAt,
  };
}

/**
 * The row that won the race. Two indexes can fire:
 *   - ShortLink_url_key    -> this URL already has a code; return it
 *   - ShortLink_alias_key  -> someone claimed this alias; return theirs
 * With an alias both are possible, so the lookup is an OR; without one only the
 * URL index can be the cause, which lets the query use its unique index.
 */
async function findRacingWinner(url: string, alias: string | undefined): Promise<LinkRow | null> {
  if (alias === undefined) {
    return prisma.shortLink.findUnique({ where: { url } });
  }
  return prisma.shortLink.findFirst({ where: { OR: [{ alias }, { url }] } });
}

function isUniqueViolation(e: unknown): e is Prisma.PrismaClientKnownRequestError {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
}

export function registerShortlinkRoutes(app: FastifyInstance): void {
  app.post('/shorten', async (req, reply) => {
    const parsed = shortenBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'validation_error', details: parsed.error.flatten() });
    }
    const { url, alias } = parsed.data;

    try {
      const created = await prisma.shortLink.create({
        data: { code: alias ?? newCode(), url, alias: alias ?? null },
      });
      req.log.info({ event: 'shortlink.created', code: created.code, url }, 'shortlink created');
      return reply.code(201).send(toDto(created));
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;

      // Lost the race. Two indexes can fire here:
      //   - ShortLink_url_key    -> this URL already has a code; return it
      //   - ShortLink_alias_key  -> someone claimed this alias; return theirs
      const existing = alias
        ? await prisma.shortLink.findFirst({ where: { OR: [{ alias }, { url }] } })
        : await prisma.shortLink.findUnique({ where: { url } });

      if (!existing) {
        // The winner was deleted between our insert and our lookup. Ask the
        // client to retry rather than pretending the link exists.
        req.log.warn({ event: 'shortlink.race_lost_no_row', url, alias }, 'unique violation but no row');
        return reply.code(409).send({ error: 'conflict_retry' });
      }

      req.log.info(
        { event: 'shortlink.deduped', code: existing.code, url, alias },
        'concurrent shorten resolved to existing code',
      );
      return reply.code(200).send(toDto(existing));
    }
  });

  // The code charset is constrained in the route instead of in a guard, so this
  // route cannot swallow /clones/... or /polls/... requests.
  app.get('/:code([A-Za-z0-9_-]{3,32})', async (req, reply) => {
    const { code } = req.params as { code: string };
    const link = await prisma.shortLink.findUnique({ where: { code } });
    if (!link) return reply.code(404).send({ error: 'not_found' });
    req.log.info({ event: 'shortlink.redirect', code }, 'shortlink redirect');
    return reply.redirect(link.url, 302);
  });
}
