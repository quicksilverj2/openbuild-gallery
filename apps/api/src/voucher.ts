import type { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { prisma } from './db';

/**
 * Voucher clone — single-use redemption.
 *
 * Invariant: concurrent redeems of one voucher by the same user count ONCE,
 * and a retry is idempotent. No 5xx under contention.
 *
 * The unique index (voucherId, userId) is the whole mechanism. The first insert
 * wins; every loser gets P2002 and is answered with "already redeemed". There is
 * no counter to race on and no read-then-write window.
 */

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newVoucherCode(len = 10): string {
  const b = randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i += 1) {
    const byte = b[i] ?? 0;
    s += ALPHABET[byte % ALPHABET.length] ?? 'A';
  }
  return s;
}

function isUniqueViolation(e: unknown): e is Prisma.PrismaClientKnownRequestError {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
}

const createBody = z.object({ code: z.string().min(4).max(32).optional() });
const redeemBody = z.object({ userId: z.string().min(1).max(128) });

type RedemptionOutcome =
  | { kind: 'first'; redemption: { id: string; createdAt: Date } }
  | { kind: 'duplicate'; redemption: { createdAt: Date } | null };

/**
 * One redemption attempt. The unique index on (voucherId, userId) is the
 * arbiter: whoever loses the race gets P2002 and is answered with the winner's
 * row, so twenty concurrent redeems by one user still leave a single row.
 */
async function redeemOnce(voucherId: string, userId: string): Promise<RedemptionOutcome> {
  try {
    const redemption = await prisma.redemption.create({ data: { voucherId, userId } });
    return { kind: 'first', redemption };
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    const existing = await prisma.redemption.findUnique({
      where: { voucherId_userId: { voucherId, userId } },
    });
    return { kind: 'duplicate', redemption: existing };
  }
}

export function registerVoucherRoutes(app: FastifyInstance): void {
  app.post('/vouchers', async (req, reply) => {
    const parsed = createBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'validation_error', details: parsed.error.flatten() });
    }
    const code = parsed.data.code ?? newVoucherCode();
    try {
      const v = await prisma.voucher.create({ data: { code } });
      req.log.info({ event: 'voucher.created', code: v.code }, 'voucher created');
      return reply.code(201).send({ code: v.code, createdAt: v.createdAt });
    } catch (e) {
      if (isUniqueViolation(e)) return reply.code(409).send({ error: 'code_taken' });
      throw e;
    }
  });

  app.post('/vouchers/:code/redeem', async (req, reply) => {
    const parsed = redeemBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'validation_error', details: parsed.error.flatten() });
    }
    const { code } = req.params as { code: string };
    const { userId } = parsed.data;

    const voucher = await prisma.voucher.findUnique({ where: { code } });
    if (!voucher) return reply.code(404).send({ error: 'voucher_not_found' });

    const outcome = await redeemOnce(voucher.id, userId);

    if (outcome.kind === 'first') {
      req.log.info({ event: 'voucher.redeemed', code, userId, id: outcome.redemption.id }, 'voucher redeemed');
      return reply.code(201).send({ status: 'redeemed', code, userId, redeemedAt: outcome.redemption.createdAt });
    }

    req.log.info({ event: 'voucher.already_redeemed', code, userId }, 'duplicate redemption ignored');
    return reply.code(200).send({
      status: 'already_redeemed',
      code,
      userId,
      redeemedAt: outcome.redemption?.createdAt ?? null,
    });
  });

  app.get('/vouchers/:code', async (req, reply) => {
    const { code } = req.params as { code: string };
    const v = await prisma.voucher.findUnique({ where: { code }, include: { redemptions: true } });
    if (!v) return reply.code(404).send({ error: 'voucher_not_found' });
    return reply.send({ code: v.code, redemptions: v.redemptions.length, createdAt: v.createdAt });
  });
}
