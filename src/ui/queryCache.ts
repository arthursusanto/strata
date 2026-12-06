// One shared query cache for every library-ish list (liked songs, playlists,
// saved albums, playlist/album tracks). Semantics:
//
//   - in-memory hit fresher than `ttlMs` → served, no fetch
//   - stale / persisted-from-last-session → served instantly, refreshed in
//     the background (stale-while-revalidate)
//   - nothing cached → skeleton, then data or a retryable error
//   - concurrent requests for the same key share one in-flight promise
//   - every mounted hook on a key sees every update to that key (a fresh
//     fetch by the library overlay also refreshes an already-mounted drawer)
//
// `persist: true` mirrors entries into localStorage so app boot serves the
// last session's library with zero network, then revalidates behind it.
//
// PRIVACY: everything here is one account's private library. Persisted keys
// are scoped by the signed-in account (`setCacheAccount`), and logout calls
// `resetCache()`, which drops memory + storage and invalidates in-flight
// fetches so a late response can't resurrect the old account's data.

import { useEffect, useRef, useState } from "react";

type CacheEntry = { v: unknown; at: number };

const mem = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<unknown>>();
const listeners = new Map<string, Set<() => void>>();
// Bump the version when a cached shape changes; old entries are just ignored.
const LS_PREFIX = "strata.cache.v2.";
const ACCOUNT_KEY = "strata.cacheAccount";
const MEM_CAP = 48;

/** Fetch generation: bumped by `resetCache()`; results from an older
 *  generation are discarded instead of being written into the new session. */
let generation = 0;

/** Account scope for persisted entries. `null` = unknown/logged out: nothing
 *  is persisted and nothing persisted is read. */
let account: string | null = loadAccount();

function loadAccount(): string | null {
  try {
    return localStorage.getItem(ACCOUNT_KEY);
  } catch {
    return null;
  }
}

/** The account private state is currently scoped to (null = none). */
export function cacheAccount(): string | null {
  return account;
}

/** Storage key for `key` under the current account. */
function lsKey(key: string): string | null {
  return account ? `${LS_PREFIX}${account}.${key}` : null;
}

function lsGet(key: string): CacheEntry | null {
  const k = lsKey(key);
  if (!k) return null;
  try {
    const raw = localStorage.getItem(k);
    if (!raw) return null;
    const e = JSON.parse(raw) as CacheEntry;
    return e && typeof e.at === "number" ? e : null;
  } catch {
    return null;
  }
}

function lsSet(key: string, e: CacheEntry): void {
  const k = lsKey(key);
  if (!k) return;
  try {
    localStorage.setItem(k, JSON.stringify(e));
  } catch {
    /* storage full/blocked — persistence is best-effort */
  }
}

function notify(key: string): void {
  const set = listeners.get(key);
  if (set) for (const fn of set) fn();
}

/** Memory lookup, falling back to (and re-warming from) localStorage. */
function lookup(key: string, persist: boolean): CacheEntry | null {
  const hit = mem.get(key);
  if (hit) return hit;
  if (!persist) return null;
  const stored = lsGet(key);
  if (stored) mem.set(key, stored);
  return stored;
}

function fetchInto<T>(key: string, fetcher: () => Promise<T>, persist: boolean): Promise<T> {
  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;
  const gen = generation;
  const p = fetcher().then(
    (v) => {
      if (inflight.get(key) === p) inflight.delete(key);
      if (gen !== generation) {
        // The session was reset while this was in flight: the data belongs
        // to the previous account. Drop it on the floor.
        throw new Error("cache reset during fetch");
      }
      const entry = { v, at: Date.now() };
      mem.set(key, entry);
      if (mem.size > MEM_CAP) mem.delete(mem.keys().next().value!);
      if (persist) lsSet(key, entry);
      notify(key);
      return v;
    },
    (e) => {
      if (inflight.get(key) === p) inflight.delete(key);
      throw e;
    },
  );
  inflight.set(key, p);
  return p;
}

/** Non-hook peek at a cached value (e.g. a playlist summary lookup). */
export function readCache<T>(key: string, persist = false): T | null {
  return (lookup(key, persist)?.v as T) ?? null;
}

/** Non-hook read that fetches when nothing is cached (sharing any fetch
 *  already in flight for the key). Cached data is returned as-is, stale or
 *  not — a mounted hook on the key is what keeps it fresh. */
export function loadCache<T>(key: string, fetcher: () => Promise<T>, persist = false): Promise<T> {
  const hit = lookup(key, persist);
  return hit ? Promise.resolve(hit.v as T) : fetchInto(key, fetcher, persist);
}

/** Store `v` under `key` as if a fetch had just landed (a paged list grown
 *  by its next page, say): every mounted hook on the key sees it, and the
 *  entry is fresh for `ttlMs` from now. */
export function writeCache<T>(key: string, v: T, persist = false): void {
  const entry = { v, at: Date.now() };
  mem.set(key, entry);
  if (persist) lsSet(key, entry);
  notify(key);
}

/** Scope persisted entries to `accountId` (the Spotify user id). Switching
 *  accounts drops the in-memory cache so nothing from the previous account
 *  can render, even for a frame. Call with the id once a session is
 *  validated, and with `null` on logout (after `resetCache`). */
export function setCacheAccount(accountId: string | null): void {
  if (accountId === account) return;
  account = accountId;
  try {
    if (accountId) localStorage.setItem(ACCOUNT_KEY, accountId);
    else localStorage.removeItem(ACCOUNT_KEY);
  } catch {
    /* best-effort */
  }
  generation++;
  mem.clear();
  inflight.clear();
  for (const key of listeners.keys()) notify(key);
}

/** Logout: forget everything — memory, every persisted entry for every
 *  account, and any fetch still in flight (its result is discarded). */
export function resetCache(): void {
  generation++;
  mem.clear();
  inflight.clear();
  try {
    const doomed: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      // Every version: entries written by an older build are just as private.
      if (k && k.startsWith("strata.cache.")) doomed.push(k);
    }
    for (const k of doomed) localStorage.removeItem(k);
  } catch {
    /* best-effort */
  }
  for (const key of listeners.keys()) notify(key);
}

/** Mark `key` stale so every mounted, enabled hook on it refetches now
 *  (stale-while-revalidate: current data keeps showing until the new lands). */
export function invalidate(key: string): void {
  const hit = mem.get(key);
  if (hit) mem.set(key, { ...hit, at: 0 });
  notify(key);
}

/** Subscribe to changes of one key (fetch landed, invalidated, reset). */
export function subscribeCache(key: string, fn: () => void): () => void {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(fn);
  return () => {
    set!.delete(fn);
    if (set!.size === 0) listeners.delete(key);
  };
}

export type CachedList<T> = {
  /** null = loading (only when nothing cached). Stale data is served as data. */
  data: T | null;
  /** True only when a fetch failed AND there is no data to show. */
  failed: boolean;
  retry: () => void;
};

export function useCachedList<T>(
  key: string,
  fetcher: () => Promise<T>,
  opts?: {
    ttlMs?: number;
    persist?: boolean;
    enabled?: boolean;
    /** Any value; when it changes the staleness check re-runs (e.g. pass a
     *  drawer's `open` flag so opening it revalidates an expired list). */
    revalidateOn?: unknown;
  },
): CachedList<T> {
  const ttl = opts?.ttlMs ?? 60_000;
  const persist = opts?.persist ?? false;
  const enabled = opts?.enabled ?? true;
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ key: string; data: T | null; failed: boolean }>(() => ({
    key,
    data: (lookup(key, persist)?.v as T) ?? null,
    failed: false,
  }));

  // Shared-cache subscription: whoever fetches this key, we render it.
  useEffect(() => {
    const sync = () => {
      const entry = lookup(key, persist);
      setState((s) =>
        s.key === key && s.data === (entry?.v ?? null) ? s : { key, data: (entry?.v as T) ?? null, failed: false },
      );
      // A stale mark (invalidate/reset) while enabled: refetch in place.
      if (enabled && entry && Date.now() - entry.at >= ttl && !inflight.has(key)) {
        setAttempt((n) => n + 1);
      }
    };
    return subscribeCache(key, sync);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, persist, enabled, ttl]);

  useEffect(() => {
    let cancelled = false;
    const entry = lookup(key, persist);
    setState((s) =>
      s.key === key && s.data === (entry?.v ?? null) && !s.failed
        ? s
        : { key, data: (entry?.v as T) ?? null, failed: false },
    );
    if (!enabled) return;
    if (entry && Date.now() - entry.at < ttl) return;
    fetchInto(key, fetcherRef.current, persist).then(
      (v) => {
        if (!cancelled) setState({ key, data: v, failed: false });
      },
      () => {
        // Keep serving stale data on failure; only flag when we have nothing.
        if (!cancelled)
          setState((s) => (s.key === key && s.data != null ? s : { key, data: null, failed: true }));
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, attempt, opts?.revalidateOn]);

  const current = state.key === key ? state : { key, data: null, failed: false };
  return { data: current.data, failed: current.failed, retry: () => setAttempt((n) => n + 1) };
}
