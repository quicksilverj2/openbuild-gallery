'use client';

import { useState } from 'react';
import { api, type Paste } from '@/lib/api';

export default function PasteClone() {
  const [content, setContent] = useState('One-time API key: sk_live_demo_only');
  const [viewsAllowed, setViewsAllowed] = useState(1);
  const [ttlSeconds, setTtlSeconds] = useState(300);
  const [created, setCreated] = useState<Paste | null>(null);
  const [readId, setReadId] = useState('');
  const [revealed, setRevealed] = useState<Paste | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleCreate() {
    setBusy(true);
    setMsg(null);
    setRevealed(null);
    try {
      const paste = await api.createPaste('paste', content, viewsAllowed, ttlSeconds);
      setCreated(paste);
      setReadId(paste.id);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleRead() {
    if (!readId.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const paste = await api.readPaste(readId.trim());
      setRevealed(paste);
      setMsg(`Served (${paste.viewsRemaining} views remaining).`);
    } catch (e) {
      setRevealed(null);
      const err = (e as Error).message;
      setMsg(
        err === 'paste_exhausted'
          ? 'This paste has no remaining views (410 Gone).'
          : err === 'paste_expired'
            ? 'This paste has expired (410 Gone).'
            : err,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <p>
        <a href="/">← Gallery</a>
      </p>
      <header className="masthead">
        <h1>
          Paste <span className="pill">view-once safe</span>
        </h1>
        <p>
          Create a secret paste with a view limit and TTL. Atomic DB decrements ensure concurrent
          reads never overserve.
        </p>
      </header>

      <section style={{ marginTop: 24 }}>
        <label className="muted">Secret content</label>
        <input
          className="input"
          value={content}
          onChange={(e) => setContent(e.target.value)}
          style={{ margin: '6px 0 14px' }}
        />
        <div className="row" style={{ gap: 12, marginBottom: 14 }}>
          <div>
            <label className="muted">Views allowed</label>
            <input
              className="input"
              type="number"
              min={1}
              max={1000}
              value={viewsAllowed}
              onChange={(e) => setViewsAllowed(Math.max(1, Number(e.target.value) || 1))}
              style={{ marginTop: 6, width: 120 }}
            />
          </div>
          <div>
            <label className="muted">TTL (seconds)</label>
            <input
              className="input"
              type="number"
              min={1}
              max={604800}
              value={ttlSeconds}
              onChange={(e) => setTtlSeconds(Math.max(1, Number(e.target.value) || 60))}
              style={{ marginTop: 6, width: 140 }}
            />
          </div>
        </div>
        <button className="btn" onClick={handleCreate} disabled={busy}>
          {busy ? 'Creating…' : 'Create paste'}
        </button>
      </section>

      {created && (
        <section style={{ marginTop: 24 }}>
          <p className="muted">
            Created paste <code>{created.id}</code> ({created.viewsAllowed} view
            {created.viewsAllowed === 1 ? '' : 's'} allowed).
          </p>
        </section>
      )}

      <section style={{ marginTop: 24 }}>
        <label className="muted">Read paste by ID</label>
        <div className="row" style={{ gap: 10, marginTop: 6 }}>
          <input
            className="input"
            value={readId}
            onChange={(e) => setReadId(e.target.value)}
            placeholder="Paste ID"
          />
          <button className="btn" onClick={handleRead} disabled={busy || !readId.trim()}>
            Read
          </button>
        </div>
        {revealed && (
          <pre style={{ marginTop: 14, padding: 12, background: '#0f1218', borderRadius: 6 }}>
            {revealed.content}
          </pre>
        )}
        {msg && (
          <p className="muted" style={{ marginTop: 12 }}>
            {msg}
          </p>
        )}
      </section>
    </main>
  );
}
