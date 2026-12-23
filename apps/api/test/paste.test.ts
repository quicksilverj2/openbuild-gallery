import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { prisma } from '../src/db';

let app: FastifyInstance;

beforeAll(async () => {
  app = buildApp();
  await app.ready();
  await prisma.clone.upsert({
    where: { slug: 'paste' },
    update: {},
    create: { slug: 'paste', title: 'Paste', summary: 'test', demoPath: '/clones/paste' },
  });
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

async function newPaste(payload: Record<string, unknown>) {
  const res = await app.inject({
    method: 'POST',
    url: '/clones/paste/pastes',
    payload,
  });
  expect(res.statusCode).toBe(201);
  return res.json() as {
    id: string;
    viewsAllowed: number;
    viewsRemaining: number;
    expiresAt: string | null;
  };
}

function readPaste(id: string) {
  return app.inject({ method: 'GET', url: `/pastes/${id}` });
}

describe('paste clone — happy path & expiry', () => {
  it('decrements viewsRemaining and returns 410 once exhausted', async () => {
    const created = await newPaste({ content: 'top-secret', viewsAllowed: 2, ttlSeconds: 60 });
    expect(created.viewsAllowed).toBe(2);
    expect(created.viewsRemaining).toBe(2);

    const first = await readPaste(created.id);
    expect(first.statusCode).toBe(200);
    expect(first.json().content).toBe('top-secret');
    expect(first.json().viewsRemaining).toBe(1);

    const second = await readPaste(created.id);
    expect(second.statusCode).toBe(200);
    expect(second.json().viewsRemaining).toBe(0);

    const third = await readPaste(created.id);
    expect(third.statusCode).toBe(410);
    expect(third.json().error).toBe('paste_exhausted');
  });

  it('returns 404 for unknown paste id', async () => {
    const res = await readPaste('nonexistent-paste-id');
    expect(res.statusCode).toBe(404);
  });

  it('returns 410 for an expired paste without serving content', async () => {
    const created = await newPaste({ content: 'stale-secret', views_allowed: 5, ttl_seconds: 60 });
    await prisma.paste.update({
      where: { id: created.id },
      data: { expiresAt: new Date(Date.now() - 5000) },
    });

    const res = await readPaste(created.id);
    expect(res.statusCode).toBe(410);
    expect(res.json().error).toBe('paste_expired');
    expect(res.json().content).toBeUndefined();
  });
});

describe('invariant: view-once paste under concurrent reads', () => {
  it('20 concurrent reads of a 1-view paste serve content exactly once, with zero 5xx', async () => {
    const created = await newPaste({ content: 'burn-after-reading', viewsAllowed: 1 });
    const N = 20;

    const results = await Promise.all(Array.from({ length: N }, () => readPaste(created.id)));
    const codes = results.map((r) => r.statusCode);
    const served = results.filter((r) => r.statusCode === 200);

    expect(codes.filter((c) => c >= 500)).toHaveLength(0);
    expect(served).toHaveLength(1);
    const winner = served[0];
    expect(winner).toBeDefined();
    expect(winner?.json().content).toBe('burn-after-reading');
    expect(winner?.json().viewsRemaining).toBe(0);
    expect(codes.filter((c) => c === 404 || c === 410)).toHaveLength(N - 1);
  });

  it('20 concurrent reads of a 3-view paste serve content exactly 3 times, with zero 5xx', async () => {
    const created = await newPaste({ content: 'three-views-only', viewsAllowed: 3 });
    const N = 20;

    const results = await Promise.all(Array.from({ length: N }, () => readPaste(created.id)));
    const codes = results.map((r) => r.statusCode);

    expect(codes.filter((c) => c >= 500)).toHaveLength(0);
    expect(codes.filter((c) => c === 200)).toHaveLength(3);
    expect(codes.filter((c) => c === 404 || c === 410)).toHaveLength(N - 3);
  });
});
