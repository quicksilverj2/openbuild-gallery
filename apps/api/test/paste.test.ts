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
  await prisma.paste.deleteMany({});
});

function create(content: string, viewsAllowed = 1, ttlSeconds = 3600) {
  return app.inject({
    method: 'POST',
    url: '/clones/paste/pastes',
    payload: { content, viewsAllowed, ttlSeconds },
  });
}

function read(code: string) {
  return app.inject({ method: 'GET', url: `/clones/paste/${code}` });
}

describe('paste — basic', () => {
  it('returns the content once, then 404s', async () => {
    const made = await create('hello world');
    expect(made.statusCode).toBe(201);
    const { code } = made.json();

    const first = await read(code);
    expect(first.statusCode).toBe(200);
    expect(first.json().content).toBe('hello world');

    const second = await read(code);
    expect(second.statusCode).toBe(404);
  });

  it('honours viewsAllowed > 1', async () => {
    const { code } = (await create('three times', 3)).json();
    expect((await read(code)).statusCode).toBe(200);
    expect((await read(code)).statusCode).toBe(200);
    expect((await read(code)).statusCode).toBe(200);
    expect((await read(code)).statusCode).toBe(404);
  });

  it('404s an expired paste', async () => {
    const { code } = (await create('gone', 1, 30)).json();
    await prisma.paste.update({ where: { code }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await read(code)).statusCode).toBe(404);
  });
});

describe('paste — the invariant', () => {
  it('20 concurrent reads of a view-once paste serve the content exactly once', async () => {
    const { code } = (await create('read me once', 1)).json();

    const results = await Promise.all(Array.from({ length: 20 }, () => read(code)));
    expect(results.filter((r) => r.statusCode >= 500)).toHaveLength(0);

    const served = results.filter((r) => r.statusCode === 200);
    expect(served).toHaveLength(1);
    expect(results.filter((r) => r.statusCode === 404)).toHaveLength(19);

    const row = await prisma.paste.findUnique({ where: { code } });
    expect(row?.viewsUsed).toBe(1);
  });

  it('with viewsAllowed = 5, exactly 5 of 20 concurrent reads are served', async () => {
    const { code } = (await create('five', 5)).json();
    const results = await Promise.all(Array.from({ length: 20 }, () => read(code)));
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(5);
    const row = await prisma.paste.findUnique({ where: { code } });
    expect(row?.viewsUsed).toBe(5);
  });
});
