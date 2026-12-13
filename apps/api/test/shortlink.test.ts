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
  await prisma.shortLink.deleteMany({});
});

function shorten(payload: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: '/shorten', payload });
}

describe('shortlink — basic behaviour', () => {
  it('creates a link and redirects on GET', async () => {
    const res = await shorten({ url: 'https://example.com/target' });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.code).toMatch(/^[A-Za-z0-9_-]{3,32}$/);

    const follow = await app.inject({ method: 'GET', url: `/${body.code}` });
    expect(follow.statusCode).toBe(302);
    expect(follow.headers.location).toBe('https://example.com/target');
  });

  it('404s on an unknown code', async () => {
    const res = await app.inject({ method: 'GET', url: '/zzzzzzzz' });
    expect(res.statusCode).toBe(404);
  });

  it('rejects a non-URL payload with 400, never 500', async () => {
    const res = await shorten({ url: 'not-a-url' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'validation_error' });
  });
});

describe('shortlink — the invariant', () => {
  it('20 concurrent /shorten of the same URL yield exactly one code, zero 5xx', async () => {
    const url = 'https://example.com/same';
    const results = await Promise.all(Array.from({ length: 20 }, () => shorten({ url })));

    // The gate: no 5xx under contention.
    const serverErrors = results.filter((r) => r.statusCode >= 500);
    expect(serverErrors).toHaveLength(0);
    expect(results.every((r) => r.statusCode === 201 || r.statusCode === 200)).toBe(true);

    // Exactly one code wins; every caller sees it.
    const codes = new Set(results.map((r) => r.json().code));
    expect(codes.size).toBe(1);

    const rows = await prisma.shortLink.findMany({ where: { url } });
    expect(rows).toHaveLength(1);
    const onlyCode = [...codes][0];
    expect(rows[0]?.code).toBe(onlyCode);
  });

  it('20 concurrent /shorten with the same alias resolve to that alias', async () => {
    const alias = 'my-alias';
    const url = 'https://example.com/aliased';
    const results = await Promise.all(
      Array.from({ length: 20 }, () => shorten({ url, alias })),
    );

    expect(results.filter((r) => r.statusCode >= 500)).toHaveLength(0);
    const codes = new Set(results.map((r) => r.json().code));
    expect(codes.size).toBe(1);
    expect([...codes][0]).toBe(alias);
  });

  it('a second URL with a taken alias does not create a duplicate alias', async () => {
    const first = await shorten({ url: 'https://example.com/one', alias: 'shared' });
    expect(first.statusCode).toBe(201);

    const second = await shorten({ url: 'https://example.com/two', alias: 'shared' });
    expect(second.statusCode).toBe(200);
    expect(second.json().code).toBe('shared');

    const rows = await prisma.shortLink.findMany({ where: { alias: 'shared' } });
    expect(rows).toHaveLength(1);
  });
});
