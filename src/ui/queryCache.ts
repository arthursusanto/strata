// Everything here is one account's private library: persisted keys are
// scoped by the signed-in account, and a reset invalidates in-flight fetches
// so a late response can't resurrect the old account's data.

import { useEffect, useRef, useState } from "react";

type CacheEntry = { v: unknown; at: number };

const mem = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<unknown>>();
const listeners = new Map<string, Set<() => void>>();
// Bump the version when a cached shape changes; old entries are just ignored.
const LS_PREFIX = "strata.cache.v2.";
const ACCOUNT_KEY = "strata.cacheAccount";
const MEM_CAP = 48;

let generation = 0;

let account: string | null = loadAccount();

function loadAccount(): string | null {
  try {
    return localStorage.getItem(ACCOUNT_KEY);
  } catch {
    return null;
  }
}

export function cacheAccount(): string | null {
  return account;
}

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
  }
}

function notify(key: string): void {
  const set = listeners.get(key);
  if (set) for (const fn of set) fn();
}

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

export function readCache<T>(key: string, persist = false): T | null {
  return (lookup(key, persist)?.v as T) ?? null;
}

export function loadCache<T>(key: string, fetcher: () => Promise<T>, persist = false): Promise<T> {
  const hit = lookup(key, persist);
  return hit ? Promise.resolve(hit.v as T) : fetchInto(key, fetcher, persist);
}

export function writeCache<T>(key: string, v: T, persist = false): void {
  const entry = { v, at: Date.now() };
  mem.set(key, entry);
  if (persist) lsSet(key, entry);
  notify(key);
}

export function setCacheAccount(accountId: string | null): void {
  if (accountId === account) return;
  account = accountId;
  try {
    if (accountId) localStorage.setItem(ACCOUNT_KEY, accountId);
    else localStorage.removeItem(ACCOUNT_KEY);
  } catch {
  }
  generation++;
  mem.clear();
  inflight.clear();
  for (const key of listeners.keys()) notify(key);
}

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
  }
  for (const key of listeners.keys()) notify(key);
}

export function invalidate(key: string): void {
  const hit = mem.get(key);
  if (hit) mem.set(key, { ...hit, at: 0 });
  notify(key);
}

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
  data: T | null;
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

  useEffect(() => {
    const sync = () => {
      const entry = lookup(key, persist);
      setState((s) =>
        s.key === key && s.data === (entry?.v ?? null) ? s : { key, data: (entry?.v as T) ?? null, failed: false },
      );
      if (enabled && entry && Date.now() - entry.at >= ttl && !inflight.has(key)) {
        setAttempt((n) => n + 1);
      }
    };
    return subscribeCache(key, sync);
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
        if (!cancelled)
          setState((s) => (s.key === key && s.data != null ? s : { key, data: null, failed: true }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [key, enabled, attempt, opts?.revalidateOn]);

  const current = state.key === key ? state : { key, data: null, failed: false };
  return { data: current.data, failed: current.failed, retry: () => setAttempt((n) => n + 1) };
}
