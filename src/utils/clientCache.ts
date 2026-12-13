// src/utils/clientCache.ts
// Universal High-Performance Client-Side IndexedDB Cache Layer (TTL & SWR Strategies)

interface CacheEnvelope<T = any> {
  data: T;
  cachedAt: number;
  ttlMs?: number;
  scope?: string;
  scopeRev?: number;
}

export interface FetchWithCacheOptions<T = any> {
  mode: 'ttl' | 'swr' | 'versioned';
  ttlMs?: number;
  freshMs?: number;
  scope?: string;
  init?: RequestInit;
  onData?: (data: T, isFromCache: boolean) => void;
}

const DB_NAME = 'b2b_client_cache_v1';
const STORE_NAME = 'keyval';
const LAST_CACHE_USER_STORAGE_KEY = 'b2b_client_cache_user';
const DEFAULT_VERSIONED_TTL_MS = 5 * 60 * 1000;
let dbInstance: IDBDatabase | null = null;
const memoryFallback = new Map<string, CacheEnvelope>();
const inFlightNetwork = new Map<string, Promise<any>>();
const knownScopes = new Map<string, number>();

function applyScopeUpdates(
  scopes: Record<string, unknown> | null | undefined,
  broadcast = false
): Record<string, number> {
  if (!scopes || typeof scopes !== 'object') return {};
  const updated: Record<string, number> = {};
  for (const [scope, rawVal] of Object.entries(scopes)) {
    const num = Number(rawVal);
    if (!scope || !Number.isFinite(num) || num <= 0) continue;
    const prev = knownScopes.get(scope) || 0;
    if (num > prev) {
      knownScopes.set(scope, num);
      updated[scope] = num;
    }
  }
  if (broadcast && Object.keys(updated).length > 0) {
    try {
      cacheSyncChannel?.postMessage({ type: 'SCOPES', scopes: updated });
    } catch {}
  }
  return updated;
}

function syncScopesFromResponseHeaders(headers: Headers | null | undefined): void {
  if (!headers) return;
  const raw = headers.get('x-cache-scopes');
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw);
    applyScopeUpdates(parsed, true);
  } catch {}
}

// Cross-tab broadcast synchronization (TanStack Query pattern)
const cacheSyncChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('b2b_cache_sync') : null;
if (cacheSyncChannel) {
  try {
    (cacheSyncChannel as any).unref?.();
  } catch {}
  cacheSyncChannel.onmessage = (event) => {
    try {
      const { type, prefix, key, scopes } = event.data || {};
      if (type === 'DEL' && key) {
        memoryFallback.delete(key);
        inFlightNetwork.delete(key);
      } else if (type === 'INVALIDATE_PREFIX' && prefix) {
        for (const k of memoryFallback.keys()) {
          if (k.startsWith(prefix)) memoryFallback.delete(k);
        }
        for (const k of inFlightNetwork.keys()) {
          if (k.startsWith(prefix)) inFlightNetwork.delete(k);
        }
      } else if (type === 'CLEAR') {
        memoryFallback.clear();
        inFlightNetwork.clear();
      } else if (type === 'SCOPES' && scopes) {
        applyScopeUpdates(scopes, false);
      }
    } catch {}
  };
}

async function doFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const timeoutSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(6000)
    : undefined;

  const res = await fetch(url, {
    ...init,
    signal: init?.signal || timeoutSignal,
  });
  syncScopesFromResponseHeaders(res.headers);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

function fetchJsonWithDeduplication<T>(url: string, init?: RequestInit): Promise<T> {
  const method = (init?.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return doFetch<T>(url, init);
  }

  const existing = inFlightNetwork.get(url);
  if (existing) {
    return existing;
  }

  const promise = doFetch<T>(url, init).finally(() => {
    inFlightNetwork.delete(url);
  });

  inFlightNetwork.set(url, promise);
  return promise;
}

/**
 * Resolves IndexedDB connection safely across all browsers and environments.
 * Gracefully degrades to an in-memory Map if IndexedDB is blocked or disabled.
 */
function getIDB(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !('indexedDB' in window)) {
    return Promise.resolve(null);
  }
  if (dbInstance) {
    return Promise.resolve(dbInstance);
  }

  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => {
        dbInstance = req.result;
        resolve(dbInstance);
      };
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function getEnvelope<T = any>(key: string): Promise<CacheEnvelope<T> | null> {
  const db = await getIDB();
  if (!db) {
    return (memoryFallback.get(key) as CacheEnvelope<T>) || null;
  }

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function setEnvelope<T = any>(
  key: string,
  data: T,
  ttlMs?: number,
  meta?: { scope?: string; scopeRev?: number }
): Promise<void> {
  const envelope: CacheEnvelope<T> = {
    data,
    cachedAt: Date.now(),
    ttlMs,
    ...(meta?.scope ? { scope: meta.scope, scopeRev: meta.scopeRev ?? 0 } : {}),
  };

  const db = await getIDB();
  if (!db) {
    memoryFallback.set(key, envelope);
    return;
  }

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(envelope, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export const clientCache = {
  /**
   * Retrieves raw data if present in cache (regardless of TTL).
   */
  async get<T = any>(key: string): Promise<T | null> {
    const envelope = await getEnvelope<T>(key);
    return envelope ? envelope.data : null;
  },

  /**
   * Directly sets a value into IndexedDB with an optional TTL.
   */
  async set<T = any>(key: string, data: T, ttlMs?: number): Promise<void> {
    await setEnvelope(key, data, ttlMs);
  },

  /**
   * Deletes a specific key from IndexedDB.
   */
  async del(key: string): Promise<void> {
    try {
      cacheSyncChannel?.postMessage({ type: 'DEL', key });
    } catch {}

    const db = await getIDB();
    if (!db) {
      memoryFallback.delete(key);
      return;
    }

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  },

  /**
   * Invalidates all keys beginning with a specific prefix (e.g. 'admin:orders' or 'buyer:orders').
   */
  async invalidatePrefix(prefix: string): Promise<void> {
    try {
      cacheSyncChannel?.postMessage({ type: 'INVALIDATE_PREFIX', prefix });
    } catch {}

    const db = await getIDB();
    if (!db) {
      for (const k of memoryFallback.keys()) {
        if (k.startsWith(prefix)) memoryFallback.delete(k);
      }
      return;
    }

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const req = store.openKeyCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            const k = String(cursor.key);
            if (k.startsWith(prefix)) {
              store.delete(cursor.key);
            }
            cursor.continue();
          } else {
            resolve();
          }
        };
        req.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  },

  /**
   * Clears the entire cache store.
   */
  async clear(): Promise<void> {
    try {
      cacheSyncChannel?.postMessage({ type: 'CLEAR' });
    } catch {}

    const db = await getIDB();
    if (!db) {
      memoryFallback.clear();
      return;
    }

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  },

  /**
   * Synchronize known server KV cache scope timestamps (monotonic max).
   */
  syncScopes(scopes: Record<string, unknown> | null | undefined, broadcast = false): void {
    applyScopeUpdates(scopes, broadcast);
  },

  /**
   * Extract and synchronize X-Cache-Scopes header from a fetch Response.
   */
  syncScopesFromHeaders(headers: Headers | null | undefined): void {
    syncScopesFromResponseHeaders(headers);
  },

  /**
   * Returns the latest known KV revision timestamp for a given scope.
   */
  getScopeRev(scope: string): number {
    return knownScopes.get(scope) || 0;
  },

  /**
   * Clears cached entries if the authenticated user changes in the same browser.
   */
  syncUser(email: string | null | undefined): Promise<void> {
    const normalized = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!normalized || typeof localStorage === 'undefined') {
      return Promise.resolve();
    }
    try {
      const prev = localStorage.getItem(LAST_CACHE_USER_STORAGE_KEY);
      localStorage.setItem(LAST_CACHE_USER_STORAGE_KEY, normalized);
      if (prev && prev !== normalized) {
        memoryFallback.clear();
        inFlightNetwork.clear();
        return clientCache.clear().catch(() => {});
      }
    } catch {}
    return Promise.resolve();
  },

  /**
   * Resets in-memory scope versions (intended for unit tests).
   */
  resetScopes(): void {
    knownScopes.clear();
  },

  /**
   * Dual-Strategy + KV-Versioned Unified Fetch:
   * - Mode 'ttl': returns valid local cache instantly without any network request. Fetches and updates only on expiration.
   * - Mode 'versioned': binds cached payload to server KV scopeRev; 0 network requests while scopeRev matches within ttlMs.
   * - Mode 'swr': immediately emits cached data for 0ms initial render, skipping background fetch while within freshMs.
   */
  async fetchWithCache<T = any>(
    key: string,
    url: string,
    options: FetchWithCacheOptions<T>
  ): Promise<T> {
    const { mode, ttlMs = 180000, freshMs, scope, init, onData } = options;

    if (mode === 'ttl') {
      const cached = await getEnvelope<T>(key);
      const now = Date.now();
      if (cached && now - cached.cachedAt < ttlMs) {
        if (onData) onData(cached.data, true);
        return cached.data;
      }

      const freshData = await fetchJsonWithDeduplication<T>(url, init);
      await setEnvelope(key, freshData, ttlMs);
      if (onData) onData(freshData, false);
      return freshData;
    }

    if (mode === 'versioned') {
      const maxAgeMs = options.ttlMs ?? DEFAULT_VERSIONED_TTL_MS;
      const cached = await getEnvelope<T>(key);
      const knownRev = scope ? knownScopes.get(scope) || 0 : 0;
      const now = Date.now();
      if (
        cached &&
        cached.scope === scope &&
        (cached.scopeRev ?? 0) === knownRev &&
        now - cached.cachedAt < maxAgeMs
      ) {
        if (onData) onData(cached.data, true);
        return cached.data;
      }

      const freshData = await fetchJsonWithDeduplication<T>(url, init);
      const latestRev = scope ? knownScopes.get(scope) || 0 : 0;
      await setEnvelope(key, freshData, maxAgeMs, scope ? { scope, scopeRev: latestRev } : undefined);
      if (onData) onData(freshData, false);
      return freshData;
    }

    // mode === 'swr'
    let hasEmittedCache = false;
    let cachedData: T | null = null;
    const cached = await getEnvelope<T>(key);
    if (cached) {
      hasEmittedCache = true;
      cachedData = cached.data;
      if (onData) {
        try {
          onData(cached.data, true);
        } catch (e) {
          console.warn('[Cache SWR onData error]', e);
        }
      }
      if (freshMs && freshMs > 0 && Date.now() - cached.cachedAt < freshMs) {
        return cached.data;
      }
    }

    try {
      const freshData = await fetchJsonWithDeduplication<T>(url, init);
      // Prevent resetting active user UI states (such as open accordions or focus) if data is identical
      const isUnchanged = hasEmittedCache && JSON.stringify(cachedData) === JSON.stringify(freshData);
      await setEnvelope(key, freshData);
      if (onData && !isUnchanged) {
        onData(freshData, false);
      }
      return freshData;
    } catch (err: any) {
      if (err?.name === 'AbortError') throw err;
      if (hasEmittedCache && cachedData !== null) {
        return cachedData;
      }
      throw err;
    }
  },
};

// Global click delegation to clear all client caches whenever a user logs out from anywhere
if (typeof document !== 'undefined') {
  document.addEventListener('click', (e) => {
    const anchor = (e.target as HTMLElement)?.closest?.('a[href*="/api/auth/logout"]');
    if (anchor) {
      clientCache.clear().catch(() => {});
    }
  });
}
