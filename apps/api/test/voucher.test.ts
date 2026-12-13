import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { prisma } from '../src/db';

let app: FastifyInstance;

beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});
beforeEach(async () => {
  await prisma.redemption.deleteMany({});
  await prisma.voucher.deleteMany({});
});

async function createVoucher(code = 'TESTCODE') {
  const res = await app.inject({ method: 'POST', url: '/vouchers', payload: { code } });
  expect(res.statusCode).toBe(201);
  return code;
}

function redeem(code: string, userId: string) {
  return app.inject({ method: 'POST', url: `/vouchers/${code}/redeem`, payload: { userId } });
}

describe('voucher — basic', () => {
  it('redeems once and reports the balance', async () => {
    const code = await createVoucher();
    const r = await redeem(code, 'u1');
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ status: 'redeemed' });

    const info = await app.inject({ method: 'GET', url: `/vouchers/${code}` });
    expect(info.json().redemptions).toBe(1);
  });

  it('404s an unknown voucher', async () => {
    const r = await redeem('NOPE', 'u1');
    expect(r.statusCode).toBe(404);
  });
});

describe('voucher — the invariant', () => {
  it('20 concurrent redeems by the same user count exactly once, zero 5xx', async () => {
    const code = await createVoucher('CONCURRENT');
    const results = await Promise.all(Array.from({ length: 20 }, () => redeem(code, 'same-user')));

    expect(results.filter((r) => r.statusCode >= 500)).toHaveLength(0);
    expect(results.every((r) => r.statusCode === 200 || r.statusCode === 201)).toBe(true);

    const statuses = results.map((r) => r.json().status);
    expect(statuses.filter((s) => s === 'redeemed')).toHaveLength(1);
    expect(statuses.filter((s) => s === 'already_redeemed')).toHaveLength(19);

    const rows = await prisma.redemption.findMany();
    expect(rows).toHaveLength(1);
  });

  it('different users each get one redemption', async () => {
    const code = await createVoucher('MULTI');
    const results = await Promise.all(['a', 'b', 'c'].map((u) => redeem(code, u)));
    expect(results.map((r) => r.statusCode)).toEqual([201, 201, 201]);
    expect(await prisma.redemption.count()).toBe(3);
  });
});
