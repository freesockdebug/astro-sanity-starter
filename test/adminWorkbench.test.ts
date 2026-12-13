// test/adminWorkbench.test.ts
// Unit tests for adminWorkbench pure utilities using Node 22 native test runner
import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, exportToCsv, readJsonStore, renderTierBadgeHtml, renderOrderStatusBadge, formatAdminTime, hydrateAdminTimes, createPaginationController } from '../src/utils/adminWorkbench.js';
import { getTrackingUrl } from '../src/utils/shipping.js';
import { parsePaginationParams, toIsoUtcString, formatUtcFallback } from '../src/utils/format.js';
import { getTierConfig, DICT_COLOR_TO_TIER_STYLE } from '../src/utils/tier.js';
import { toText } from '../src/i18n/utils.js';
import { toPostgresSql, formatUtcCutoff, sanitizePostgresConnectionString } from '../src/db/client.js';
import { resolveThemeContext, useStorefrontTheme } from '../src/config/storefrontThemes.js';
import { clientCache } from '../src/utils/clientCache.js';
import { useTableSettings, clearTableSettingsHydrationCache } from '../src/hooks/useTableSettings.js';

test('escapeHtml escapes dangerous HTML characters to prevent XSS', () => {
  assert.equal(escapeHtml('<script>alert("xss")</script>'), '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
  assert.equal(escapeHtml('Hello & "World" \'123\''), 'Hello &amp; &quot;World&quot; &#39;123&#39;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(12345), '12345');
});

test('exportToCsv properly formats CSV cells and handles comma, quotes and linebreaks', () => {
  let createdBlob: any = null;
  // Mock global Blob and URL for headless node environment
  (globalThis as any).Blob = class MockBlob {
    content: any[];
    options: any;
    constructor(content: any[], options: any) {
      this.content = content;
      this.options = options;
      createdBlob = this;
    }
  };
  const OrigURL = (globalThis as any).URL;
  (globalThis as any).URL = {
    createObjectURL: () => 'blob:mock-url',
    revokeObjectURL: () => {},
  };
  (globalThis as any).document = {
    createElement: () => ({
      setAttribute: () => {},
      style: {},
      click: () => {},
    }),
    body: {
      appendChild: () => {},
      removeChild: () => {},
    },
  };

  try {
    exportToCsv('test.csv', ['Name', 'Details', 'Price'], [
      ['Standard Item', 'Normal description', 100],
      ['Complex, Item', 'Quotes "Included" and\nNewline', 250],
    ]);

    assert.ok(createdBlob, 'Blob should be created');
    const csvContent = createdBlob.content[0];
    assert.match(csvContent, /Name,Details,Price/);
    assert.match(csvContent, /"Complex, Item"/);
    assert.match(csvContent, /"Quotes ""Included"" and\nNewline"/);
  } finally {
    (globalThis as any).URL = OrigURL;
  }
});

test('readJsonStore safely reads JSON from DOM element or returns fallback', () => {
  // Mock document.getElementById
  const store: Record<string, string> = {
    'valid-json': JSON.stringify({ ok: true, count: 42 }),
    'invalid-json': '{ bad json',
  };

  (globalThis as any).document = {
    getElementById: (id: string) => {
      if (id in store) {
        return { textContent: store[id] };
      }
      return null;
    },
  };

  assert.deepEqual(readJsonStore('valid-json', {}), { ok: true, count: 42 });
  assert.deepEqual(readJsonStore('invalid-json', { fallback: true }), { fallback: true });
  assert.deepEqual(readJsonStore('non-existent', ['default']), ['default']);
});

test('renderTierBadgeHtml and renderOrderStatusBadge render consistent SSOT HTML', () => {
  const vipHtml = renderTierBadgeHtml('VIP');
  assert.match(vipHtml, /VIP/);
  assert.match(vipHtml, /bg-purple-50/);

  const pendingFull = renderOrderStatusBadge('PENDING_APPROVAL');
  assert.match(pendingFull, /Pending Approval/);
  assert.match(pendingFull, /bg-amber-500/);

  const pendingCompact = renderOrderStatusBadge('PENDING_APPROVAL', true);
  assert.match(pendingCompact, /Pending/);
  assert.doesNotMatch(pendingCompact, /Pending Approval/);

  const unknownStatus = renderOrderStatusBadge('<xss>');
  assert.match(unknownStatus, /&lt;xss&gt;/);
});

test('getTrackingUrl resolves default, custom template, and dynamic carrier dictionary URLs', () => {
  assert.equal(getTrackingUrl('DHL', ''), null);
  assert.equal(
    getTrackingUrl('DHL', '123456'),
    'https://www.dhl.com/en/express/tracking.html?AWB=123456'
  );
  assert.equal(
    getTrackingUrl('Custom', 'TRK-9', 'https://track.example.com/{tracking_no}'),
    'https://track.example.com/TRK-9'
  );
  assert.equal(
    getTrackingUrl('sf_express', 'SF123', undefined, [
      { key: 'sf_express', name: 'SF Express', url: 'https://sf.example.com?no={tracking}' },
    ]),
    'https://sf.example.com?no=SF123'
  );
  assert.equal(
    getTrackingUrl('DHL', '123456', { dhl: { item_key: 'dhl' } } as any),
    'https://www.dhl.com/en/express/tracking.html?AWB=123456'
  );
});

test('parsePaginationParams bounds page, limit, offset, and trims search', () => {
  assert.deepEqual(
    parsePaginationParams(new URLSearchParams('page=-5&limit=999&search=%20abc%20'), 20, 100),
    { page: 1, limit: 100, offset: 0, search: 'abc' }
  );
  assert.deepEqual(
    parsePaginationParams(new URLSearchParams('page=3&limit=25'), 20, 100),
    { page: 3, limit: 25, offset: 50, search: '' }
  );
  assert.deepEqual(
    parsePaginationParams(new URLSearchParams('page=NaN&limit=0'), 50, 100),
    { page: 1, limit: 50, offset: 0, search: '' }
  );
});

test('getTierConfig resolves built-in configs and D1 tier dictionary overrides', () => {
  assert.equal(getTierConfig(null).shortLabel, 'Standard');
  assert.equal(getTierConfig('vip').label, 'VIP Commercial');

  const dynamicDict = {
    KEY_ACCOUNT: {
      label: 'Key Account',
      badge_color: 'amber',
      meta: { short_label: 'KA' },
    },
    VIP: {
      label: 'Custom VIP',
      badge_color: 'rose',
    },
  };

  const ka = getTierConfig('key_account', dynamicDict);
  assert.equal(ka.label, 'Key Account');
  assert.equal(ka.shortLabel, 'KA');
  assert.equal(ka.bg, DICT_COLOR_TO_TIER_STYLE.amber.bg);
  assert.equal(ka.badgeBg, DICT_COLOR_TO_TIER_STYLE.amber.badgeBg);

  const wholesale = getTierConfig('WHOLESALE', {
    WHOLESALE: { item_label: 'Wholesale Partner', badge_color: 'emerald' },
  });
  assert.equal(wholesale.label, 'Wholesale Partner');
  assert.equal(wholesale.shortLabel, 'Wholesale Partner');

  const customVip = getTierConfig('VIP', dynamicDict);
  assert.equal(customVip.label, 'Custom VIP');
  assert.equal(customVip.shortLabel, 'Custom VIP');
  assert.equal(customVip.bg, DICT_COLOR_TO_TIER_STYLE.rose.bg);
});

test('toText extracts trimmed localized strings, preserves custom strings across locales, and handles primitives', () => {
  assert.equal(toText(null, 'en', 'Default'), 'Default');
  assert.equal(toText('   ', 'fr', 'Default'), 'Default');
  assert.equal(toText('  Custom Atelier  ', 'fr', 'Fallback'), 'Custom Atelier');
  assert.equal(toText({ en: ' Gloves ', fr: ' Gants ' }, 'fr', 'Fallback'), 'Gants');
  assert.equal(toText({ en: 'Fallback EN' }, 'es', 'Default ES'), 'Fallback EN');
  assert.equal(toText({}, 'en', 'Empty Obj'), 'Empty Obj');
  assert.equal(toText(0, 'en', 'Fallback'), '0');
});

test('toPostgresSql converts ? placeholders outside string literals, datetime(now), and AUTOINCREMENT', () => {
  const sql = `
    CREATE TABLE IF NOT EXISTS demo (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT DEFAULT (datetime('now')));
    SELECT * FROM orders WHERE buyer_email = ? AND note = 'why?' AND status = ? AND updated_at < datetime('now');
  `;
  const pg = toPostgresSql(sql);
  assert.ok(pg.includes('BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY'));
  assert.ok(!pg.includes('AUTOINCREMENT'));
  assert.ok(pg.includes('buyer_email = $1'));
  assert.ok(pg.includes("note = 'why?'"));
  assert.ok(pg.includes('status = $2'));
  assert.ok(!pg.includes("datetime('now')"));
  assert.ok(pg.includes("to_char(timezone('utc', now()), 'YYYY-MM-DD HH24:MI:SS')"));
});

test('toIsoUtcString and formatUtcFallback normalize SQLite and Postgres timestamps cleanly', () => {
  const cases: Array<[string, string, string]> = [
    ['2026-11-02 02:18:09', '2026-11-02T02:18:09Z', '2026-11-02 02:18 UTC'],
    ['2026-11-02 02:18', '2026-11-02T02:18:00Z', '2026-11-02 02:18 UTC'],
    ['2026-11-17 15:52:30.123456+00', '2026-11-17T15:52:30.123456+00:00', '2026-11-17 15:52 UTC'],
    ['2026-11-17 15:52:30+00', '2026-11-17T15:52:30+00:00', '2026-11-17 15:52 UTC'],
    ['2026-11-17 15:52:30+00:00', '2026-11-17T15:52:30+00:00', '2026-11-17 15:52 UTC'],
    ['2026-11-17 15:52:30.123456', '2026-11-17T15:52:30.123456Z', '2026-11-17 15:52 UTC'],
    ['2026-11-17T15:52:30Z', '2026-11-17T15:52:30Z', '2026-11-17 15:52 UTC'],
  ];

  for (const [input, expectedIso, expectedFallback] of cases) {
    const iso = toIsoUtcString(input);
    assert.equal(iso, expectedIso);
    assert.ok(!Number.isNaN(new Date(iso).getTime()), `Expected valid Date for ${iso}`);
    assert.equal(formatUtcFallback(input), expectedFallback);
  }
});

test('formatUtcCutoff formats UTC timestamps with space separator for both sqlite and postgres', () => {
  const sqliteCutoff = formatUtcCutoff(3600_000, 'sqlite');
  const pgCutoff = formatUtcCutoff(3600_000, 'postgres');
  assert.match(sqliteCutoff, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.match(pgCutoff, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test('sanitizePostgresConnectionString strips pgbouncer/prisma params while preserving sslmode', () => {
  const cleaned = sanitizePostgresConnectionString('postgresql://user:pass@aws-0-us-east-2.pooler.supabase.com:6543/postgres?pgbouncer=true&sslmode=require&connection_limit=5');
  assert.equal(cleaned, 'postgresql://user:pass@aws-0-us-east-2.pooler.supabase.com:6543/postgres?sslmode=require');
});

test('resolveThemeContext and useStorefrontTheme resolve valid themes, fallbacks, and Astro.locals caching', () => {
  const fallback = resolveThemeContext('unknown-theme');
  assert.equal(fallback.id, 'apple-minimal');
  assert.equal(fallback.variant, 'minimal');
  assert.equal(fallback.isLuxury, false);

  const luxury = resolveThemeContext('luxury-atelier');
  assert.equal(luxury.id, 'luxury-atelier');
  assert.equal(luxury.variant, 'luxury');
  assert.equal(luxury.isLuxury, true);
  assert.match(luxury.classes.headingFont, /font-display/);

  const localsWithSettings = { systemSettings: { storefront_theme: 'editorial-gallery' } };
  const fromSettings = useStorefrontTheme(localsWithSettings);
  assert.equal(fromSettings.id, 'editorial-gallery');
  assert.equal(fromSettings.isEditorial, true);

  const localsWithInjected = {
    systemSettings: { storefront_theme: 'apple-minimal' },
    themeContext: luxury,
  };
  assert.equal(useStorefrontTheme(localsWithInjected).id, 'luxury-atelier');
});

test('hydrateAdminTimes converts SSR time[data-admin-time] elements to local formatted strings', () => {
  const mkEl = (attrs: Record<string, string>) => {
    const map = new Map(Object.entries(attrs));
    return {
      textContent: 'UTC fallback',
      getAttribute: (k: string) => map.get(k) ?? null,
      setAttribute: (k: string, v: string) => map.set(k, v),
    };
  };

  const sampleTs = '2026-11-18T14:07:18Z';
  const shortEl = mkEl({ 'data-admin-time': sampleTs, 'data-admin-time-mode': 'short', 'data-admin-time-prefix': 'Last: ', 'data-admin-time-title-prefix': 'Last hit: ' });
  const fullEl = mkEl({ 'data-admin-time': sampleTs, 'data-admin-time-mode': 'full' });
  const dateEl = mkEl({ 'data-admin-time': sampleTs, 'data-admin-time-mode': 'date', 'data-admin-time-prefix': 'Updated: ' });

  const prevDoc = (globalThis as any).document;
  (globalThis as any).document = {};
  try {
    hydrateAdminTimes({ querySelectorAll: () => [shortEl, fullEl, dateEl] } as any);
    assert.equal(shortEl.textContent, `Last: ${formatAdminTime(sampleTs, 'short')}`);
    assert.equal(shortEl.getAttribute('title'), `Last hit: ${formatAdminTime(sampleTs, 'short')}`);
    assert.equal(fullEl.textContent, formatAdminTime(sampleTs, 'full'));
    assert.equal(dateEl.textContent, `Updated: ${formatAdminTime(sampleTs, 'full').slice(0, 10)}`);
  } finally {
    (globalThis as any).document = prevDoc;
  }
});

test('useIntersectionShimmer restores pending data-src images even if apple-img-loaded was prematurely set', async () => {
  const { useIntersectionShimmer } = await import('../src/utils/useIntersectionShimmer.js');

  const prevWindow = (globalThis as any).window;
  const prevDoc = (globalThis as any).document;
  const prevElement = (globalThis as any).Element;

  let ioCallback: ((entries: any[], obs: any) => void) | null = null;
  const observed = new Set<any>();
  const unobserved = new Set<any>();

  class FakeElement {
    tagName = 'DIV';
    private classes: Set<string>;
    classList: {
      add: (c: string) => void;
      remove: (c: string) => void;
      contains: (c: string) => boolean;
    };
    private img: any;

    constructor(img: any, initialClasses: string[] = []) {
      this.img = img;
      this.classes = new Set(initialClasses);
      this.classList = {
        add: (c: string) => {
          this.classes.add(c);
        },
        remove: (c: string) => {
          this.classes.delete(c);
        },
        contains: (c: string) => this.classes.has(c),
      };
    }

    matches() {
      return false;
    }

    querySelector(sel: string) {
      if (sel === 'img') return this.img;
      if (sel === 'img[data-src], img[data-srcset]') {
        return this.img && (this.img.dataset?.src || this.img.dataset?.srcset) ? this.img : null;
      }
      return null;
    }

    querySelectorAll() {
      return [];
    }
  }

  class FakeIntersectionObserver {
    constructor(cb: (entries: any[], obs: any) => void) {
      ioCallback = cb;
    }
    observe(el: any) {
      observed.add(el);
    }
    unobserve(el: any) {
      observed.delete(el);
      unobserved.add(el);
    }
  }

  (globalThis as any).Element = FakeElement;
  (globalThis as any).document = { readyState: 'complete' };
  (globalThis as any).window = { IntersectionObserver: FakeIntersectionObserver };

  try {
    const lazyImg = {
      tagName: 'IMG',
      complete: true,
      naturalWidth: 0,
      src: '',
      srcset: '',
      dataset: {
        src: 'https://cdn.example/a.webp',
        srcset: 'https://cdn.example/a.webp 480w',
      } as Record<string, string>,
    };
    const cachedImg = {
      tagName: 'IMG',
      complete: true,
      naturalWidth: 480,
      src: 'https://cdn.example/b.webp',
      srcset: '',
      dataset: {} as Record<string, string>,
    };

    const lazyBox = new FakeElement(lazyImg, ['apple-img-loaded']);
    const cachedBox = new FakeElement(cachedImg);

    const observerRef = new FakeIntersectionObserver(() => {});
    ioCallback = null;

    useIntersectionShimmer([lazyBox as unknown as Element, cachedBox as unknown as Element], {
      rootMargin: '99px 99px',
      deferUntilIdle: false,
    });

    assert.equal(lazyBox.classList.contains('apple-img-loaded'), false);
    assert.equal(observed.has(lazyBox), true);
    assert.equal(cachedBox.classList.contains('apple-img-loaded'), true);
    assert.equal(observed.has(cachedBox), false);
    assert.ok(ioCallback);

    ioCallback!([{ target: lazyBox, isIntersecting: true }], {
      unobserve: (el: any) => observerRef.unobserve(el),
    });

    assert.equal(lazyImg.src, 'https://cdn.example/a.webp');
    assert.equal(lazyImg.srcset, 'https://cdn.example/a.webp 480w');
    assert.equal('src' in lazyImg.dataset, false);
    assert.equal('srcset' in lazyImg.dataset, false);
    assert.equal(lazyBox.classList.contains('is-shimmer-active'), true);

    lazyBox.classList.add('apple-img-loaded');
    ioCallback!([{ target: lazyBox, isIntersecting: true }], {
      unobserve: (el: any) => observerRef.unobserve(el),
    });

    assert.equal(lazyBox.classList.contains('is-shimmer-active'), false);
    assert.equal(unobserved.has(lazyBox), true);
  } finally {
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;

    if (prevDoc === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDoc;

    if (prevElement === undefined) delete (globalThis as any).Element;
    else (globalThis as any).Element = prevElement;
  }
});

test('createPaginationController triggers onPageChange once per click and detaches on AbortSignal', () => {
  const prevDoc = (globalThis as any).document;
  class FakeEl extends EventTarget {
    disabled = false;
    innerHTML = '';
    textContent = '';
    classList = {
      remove: () => {},
      toggle: () => {},
    };
  }

  const els: Record<string, FakeEl> = {
    'pg-box': new FakeEl(),
    'pg-summary': new FakeEl(),
    'pg-prev': new FakeEl(),
    'pg-next': new FakeEl(),
    'pg-cur': new FakeEl(),
  };

  (globalThis as any).document = {
    getElementById: (id: string) => els[id] ?? null,
  };

  try {
    const ac = new AbortController();
    const pages: number[] = [];
    const ctrl = createPaginationController({
      containerId: 'pg-box',
      summaryId: 'pg-summary',
      prevId: 'pg-prev',
      nextId: 'pg-next',
      currentId: 'pg-cur',
      signal: ac.signal,
      onPageChange: (p) => pages.push(p),
    });

    ctrl.render(10, 12, 600, 50);
    els['pg-next'].dispatchEvent(new Event('click'));
    assert.deepEqual(pages, [11]);

    els['pg-prev'].dispatchEvent(new Event('click'));
    assert.deepEqual(pages, [11, 10]);

    ac.abort();
    els['pg-next'].dispatchEvent(new Event('click'));
    assert.deepEqual(pages, [11, 10]);
  } finally {
    if (prevDoc === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDoc;
  }
});

test('clientCache mode="versioned" skips network while KV scopeRev matches and invalidates on scope bump', async () => {
  const prevFetch = globalThis.fetch;
  let fetchCount = 0;
  let serverVersion = 1;
  let serverScopeRev = 100;

  await clientCache.clear();
  clientCache.resetScopes();

  (globalThis as any).fetch = async () => {
    fetchCount++;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'X-Cache-Scopes': JSON.stringify({ products: serverScopeRev }) }),
      json: async () => ({ success: true, version: serverVersion }),
    };
  };

  try {
    const first = await clientCache.fetchWithCache('test:cms:products', '/api/admin/cms/products', {
      mode: 'versioned',
      scope: 'products',
      ttlMs: 60_000,
    });
    assert.deepEqual(first, { success: true, version: 1 });
    assert.equal(fetchCount, 1);
    assert.equal(clientCache.getScopeRev('products'), 100);

    // Same scopeRev within ttlMs -> 0 network requests
    let fromCacheFlag: boolean | null = null;
    const second = await clientCache.fetchWithCache('test:cms:products', '/api/admin/cms/products', {
      mode: 'versioned',
      scope: 'products',
      ttlMs: 60_000,
      onData: (_d, isFromCache) => {
        fromCacheFlag = isFromCache;
      },
    });
    assert.deepEqual(second, { success: true, version: 1 });
    assert.equal(fromCacheFlag, true);
    assert.equal(fetchCount, 1);

    // Piggybacked X-Cache-Scopes bump -> immediate invalidation and refetch
    serverVersion = 2;
    serverScopeRev = 250;
    clientCache.syncScopesFromHeaders(
      new Headers({ 'X-Cache-Scopes': JSON.stringify({ products: 250 }) })
    );
    const third = await clientCache.fetchWithCache('test:cms:products', '/api/admin/cms/products', {
      mode: 'versioned',
      scope: 'products',
      ttlMs: 60_000,
    });
    assert.deepEqual(third, { success: true, version: 2 });
    assert.equal(fetchCount, 2);

    // Transition from initial 0 -> positive scopeRev also invalidates
    let pagesFetch = 0;
    (globalThis as any).fetch = async () => {
      pagesFetch++;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ success: true, call: pagesFetch }),
      };
    };
    await clientCache.fetchWithCache('test:cms:pages', '/api/admin/cms/pages', {
      mode: 'versioned',
      scope: 'pages',
      ttlMs: 60_000,
    });
    assert.equal(pagesFetch, 1);
    clientCache.syncScopes({ pages: 500 });
    const pagesAfter = await clientCache.fetchWithCache('test:cms:pages', '/api/admin/cms/pages', {
      mode: 'versioned',
      scope: 'pages',
      ttlMs: 60_000,
    });
    assert.equal(pagesFetch, 2);
    assert.deepEqual(pagesAfter, { success: true, call: 2 });
  } finally {
    (globalThis as any).fetch = prevFetch;
    await clientCache.clear();
    clientCache.resetScopes();
  }
});

test('clientCache mode="swr" skips background revalidation within freshMs and refetches after del', async () => {
  const prevFetch = globalThis.fetch;
  let fetchCount = 0;

  await clientCache.clear();

  (globalThis as any).fetch = async () => {
    fetchCount++;
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ count: fetchCount }),
    };
  };

  try {
    const first = await clientCache.fetchWithCache('test:swr:orders', '/api/admin/orders', {
      mode: 'swr',
      freshMs: 20_000,
    });
    assert.deepEqual(first, { count: 1 });
    assert.equal(fetchCount, 1);

    // Within freshMs -> returns cache immediately with 0 network calls
    const second = await clientCache.fetchWithCache('test:swr:orders', '/api/admin/orders', {
      mode: 'swr',
      freshMs: 20_000,
    });
    assert.deepEqual(second, { count: 1 });
    assert.equal(fetchCount, 1);

    // Manual del (e.g. Refresh button) forces fresh fetch
    await clientCache.del('test:swr:orders');
    const third = await clientCache.fetchWithCache('test:swr:orders', '/api/admin/orders', {
      mode: 'swr',
      freshMs: 20_000,
    });
    assert.deepEqual(third, { count: 2 });
    assert.equal(fetchCount, 2);
  } finally {
    (globalThis as any).fetch = prevFetch;
    await clientCache.clear();
  }
});

test('useTableSettings skips redundant cloud hydration within cooldown per tableKey', async () => {
  const prevFetch = globalThis.fetch;
  const prevLocalStorage = (globalThis as any).localStorage;
  const storageMap = new Map<string, string>();
  const fetchedUrls: string[] = [];

  (globalThis as any).localStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, v); },
    removeItem: (k: string) => { storageMap.delete(k); },
  };
  (globalThis as any).fetch = async (url: string) => {
    fetchedUrls.push(String(url));
    return {
      ok: true,
      status: 200,
      json: async () => ({ success: true, settings: null }),
    };
  };

  clearTableSettingsHydrationCache();

  try {
    const cols = [{ id: 'id', label: 'ID', defaultWidth: 100, visible: true }];
    const syncStatusEl = { innerHTML: '' } as any;

    // Concurrent calls before first fetch settles share the same in-flight request (1 fetch total)
    useTableSettings({ tableKey: 'orders', defaultColumns: cols, syncStatusEl });
    useTableSettings({ tableKey: 'orders', defaultColumns: cols, syncStatusEl });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(fetchedUrls.length, 1);
    assert.ok(Number(storageMap.get('admin_table_sync_ts:orders')) > 0);

    // Re-initializing the same tableKey within cooldown skips GET /api/admin/table-settings
    syncStatusEl.innerHTML = '';
    useTableSettings({ tableKey: 'orders', defaultColumns: cols, syncStatusEl });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(fetchedUrls.length, 1);
    assert.match(syncStatusEl.innerHTML, /Synced/);

    // Simulated reload: memory cleared via new localStorage-backed check still respects persisted sync_ts
    storageMap.set('admin_table_sync_ts:logs', String(Date.now()));
    useTableSettings({ tableKey: 'logs', defaultColumns: cols, syncStatusEl });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(fetchedUrls.length, 1);

    // Different tableKey without persisted sync_ts still hydrates independently
    useTableSettings({ tableKey: 'users', defaultColumns: cols, syncStatusEl });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(fetchedUrls.length, 2);

    // Clearing hydration cache clears both memory and persisted sync_ts
    clearTableSettingsHydrationCache();
    useTableSettings({ tableKey: 'orders', defaultColumns: cols, syncStatusEl });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(fetchedUrls.length, 3);
  } finally {
    clearTableSettingsHydrationCache();
    (globalThis as any).fetch = prevFetch;
    if (prevLocalStorage === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = prevLocalStorage;
  }
});
