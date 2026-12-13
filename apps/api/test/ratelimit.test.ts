import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { prisma } from '../src/db';
import { consume, rateLimit } from '../src/ratelimit';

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
  await prisma.rateWindow.deleteMany({});
});

describe('rate limiter — the primitive', () => {
  it('counts distinct increments for the same key', async () => {
    const w = new Date('2026-01-01T00:00:00Z');
    const a = await consume('k1', w, 2);
    const b = await consume('k1', w, 2);
    const c = await consume('k1', w, 2);
    expect([a.count, b.count, c.count].sort()).toEqual([1, 2, 3]);
    expect([a.allowed, b.allowed, c.allowed]).toEqual([true, true, false]);
  });

  it('keeps separate windows separate', async () => {
    const w1 = new Date('2026-01-01T00:00:00Z');
    const w2 = new Date('2026-01-01T00:01:00Z');
    await consume('same-key', w1, 1);
    const second = await consume('same-key', w2, 1);
    expect(second.count).toBe(1);
    expect(second.allowed).toBe(true);
  });
});

describe('rate limiter — the invariant', () => {
  it('20 concurrent consumes against limit 5 admit exactly 5', async () => {
    const w = new Date('2026-01-01T00:02:00Z');
    const results = await Promise.all(Array.from({ length: 20 }, () => consume('hot-key', w, 5)));

    const admitted = results.filter((r) => r.allowed);
    expect(admitted).toHaveLength(5);

    // Every caller got a distinct count: no two requests shared a slot.
    const counts = results.map((r) => r.count).sort((a, b) => a - b);
    expect(counts).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));

    const rows = await prisma.rateWindow.findMany({ where: { key: 'hot-key' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.count).toBe(20);
  });

  it('the middleware admits exactly the limit and answers 429 for the rest', async () => {
    const tiny = buildApp();
    rateLimit(tiny, { limit: 3, windowSeconds: 60, keyOf: () => 'fixed', match: () => true });
    await tiny.ready();

    const results = await Promise.all(
      Array.from({ length: 10 }, () => tiny.inject({ method: 'GET', url: '/healthz' })),
    );

    expect(results.filter((r) => r.statusCode >= 500)).toHaveLength(0);
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(3);
    expect(results.filter((r) => r.statusCode === 429)).toHaveLength(7);

    const limited = results.find((r) => r.statusCode === 429)!;
    expect(limited.json()).toMatchObject({ error: 'rate_limited', limit: 3 });
    expect(limited.headers['x-ratelimit-limit']).toBe('3');

    await tiny.close();
  });
});
