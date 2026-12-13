'use client';

import { useEffect, useState } from 'react';

const STORAGE_KEY = 'obg:lastVisit';

/**
 * "New since your last visit" is a client-only concern: the server does not
 * know who you are and should not. We keep the previous visit's timestamp in
 * localStorage, compare each clone's createdAt to it, and only then render a
 * badge. First visit shows nothing — if everything is new, the badge says
 * nothing useful.
 */
export function useLastVisit(): {
  isNew: (createdAt: string | undefined) => boolean;
  ready: boolean;
} {
  const [previous, setPrevious] = useState<number | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let prev: number | null = null;
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0) prev = parsed;
      }
    } catch {
      prev = null; // storage disabled: no badges, never a crash
    }
    setPrevious(prev);
    setReady(true);
    try {
      window.localStorage.setItem(STORAGE_KEY, String(Date.now()));
    } catch {
      /* ignore */
    }
  }, []);

  function isNew(createdAt: string | undefined): boolean {
    if (previous === null || !createdAt) return false;
    const t = Date.parse(createdAt);
    return Number.isNaN(t) ? false : t > previous;
  }

  return { isNew, ready };
}

export function NewBadge() {
  return (
    <span
      title="Added since your last visit"
      style={{
        display: 'inline-block', marginLeft: 8, padding: '1px 8px', borderRadius: 999,
        fontSize: 11, fontWeight: 600, background: '#e6f4ea', color: '#1a7f37', verticalAlign: 'middle',
      }}
    >
      NEW
    </span>
  );
}

export function Contributor({ handle, role }: { handle?: string | null; role?: string | null }) {
  if (!handle) return null;
  return (
    <p className="muted" style={{ margin: '6px 0 0', fontSize: 13 }}>
      built by{' '}
      <a href={'https://github.com/' + handle} target="_blank" rel="noreferrer noopener">
        @{handle}
      </a>
      {role ? ' · ' + role : null}
    </p>
  );
}
