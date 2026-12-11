// test/security.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
// @ts-ignore
import { env as cfEnv } from 'cloudflare:workers';
import { SecurityService, maskSecret, isMaskedSecret, sanitizeAdminSettings } from '../src/utils/security.js';
import { createOAuthStateToken, verifyOAuthStateToken, buildLogtoAuthRedirect } from '../src/utils/auth.js';
import {
  apiKeyLookupCache,
  assignOrder,
  createOrder,
  ensureSchema,
  formatApiKeyPrefix,
  generateRawApiKey,
  getActiveApiKeyMeta,
  hashApiKey,
  invalidateUserStatusCache,
  resetUserApiKey,
  revokeUserApiKey,
  updateUserAdminMeta,
  upsertAdminMember,
  upsertUserOnLogin,
  verifyApiKeyByRaw,
} from '../src/db/index.js';
import { purgeRegisteredCaches } from '../src/utils/cache.js';
import { invalidateAdminRbacCache } from '../src/utils/rbac.js';
import { authenticateMcpRequest, handleMcpJsonRpc } from '../src/utils/mcp.js';

function createMemoryD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');

  const wrapPrepared = (sql: string, params: any[] = []) => ({
    bind: (...bound: any[]) => wrapPrepared(sql, bound),
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
    run: async () => {
      const info = sqlite.prepare(sql).run(...params);
      return { meta: { changes: Number(info.changes || 0), last_row_id: info.lastInsertRowid ?? null } };
    },
  });

  return {
    sqlite,
    prepare: (sql: string) => wrapPrepared(sql),
    exec: async (sql: string) => {
      sqlite.exec(sql);
    },
    batch: async (stmts: Array<{ run: () => Promise<any> }>) => {
      const results = [];
      for (const s of stmts) results.push(await s.run());
      return results;
    },
  };
}

test('SecurityService.isSafeWebhookUrl allows public HTTPS endpoints and blocks SSRF vectors', () => {
  assert.equal(SecurityService.isSafeWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/abc'), true);
  assert.equal(SecurityService.isSafeWebhookUrl('https://qyapi.weixin.qq.com:443/cgi-bin/webhook/send'), true);

  assert.equal(SecurityService.isSafeWebhookUrl('http://open.feishu.cn/hook'), false);
  assert.equal(SecurityService.isSafeWebhookUrl('https://localhost/hook'), false);
  assert.equal(SecurityService.isSafeWebhookUrl('https://127.0.0.1/hook'), false);
  assert.equal(SecurityService.isSafeWebhookUrl('https://10.0.0.5/hook'), false);
  assert.equal(SecurityService.isSafeWebhookUrl('https://172.16.0.1/hook'), false);
  assert.equal(SecurityService.isSafeWebhookUrl('https://192.168.1.1/hook'), false);
  assert.equal(SecurityService.isSafeWebhookUrl('https://169.254.169.254/latest/meta-data/'), false);
  assert.equal(SecurityService.isSafeWebhookUrl('https://[::1]/hook'), false);
  assert.equal(SecurityService.isSafeWebhookUrl('https://internal.service.local:8443/hook'), false);
  assert.equal(SecurityService.isSafeWebhookUrl('https://example.com:8080/hook'), false);
});

test('maskSecret, isMaskedSecret, and sanitizeAdminSettings redact secret keys safely', () => {
  assert.equal(maskSecret(''), '');
  assert.equal(maskSecret('short'), '••••••••');
  assert.equal(maskSecret('re_1234567890abcdef'), 're_1••••cdef');

  assert.equal(isMaskedSecret('re_1••••cdef'), true);
  assert.equal(isMaskedSecret('••••••••'), true);
  assert.equal(isMaskedSecret('re_1234567890abcdef'), false);

  const sanitized = sanitizeAdminSettings({
    brand_name: 'ATELIER',
    resend_api_key: 're_live_secret_token_9988',
    turnstile_secret_key: '0x4AAAAAA_secret_key_1234',
    revalidate_secret: 'my-secret',
    cloudflare_api_token: '',
  });

  assert.equal(sanitized.brand_name, 'ATELIER');
  assert.equal(sanitized.resend_api_key, 're_l••••9988');
  assert.equal(sanitized.turnstile_secret_key, '0x4A••••1234');
  assert.equal(sanitized.revalidate_secret, 'my-s••••cret');
  assert.equal(sanitized.cloudflare_api_token, '');
});

test('Stateless HMAC OAuth state token signs, verifies, rejects tampering/expiry, and builds HTTPS redirect', async () => {
  const env = { SESSION_SECRET: 'test-oauth-secret-key-123456' };
  const token = await createOAuthStateToken({ returnUrl: '/account', isPopup: true, ttlSeconds: 3600 }, env);
  const verified = await verifyOAuthStateToken(token, env);
  assert.ok(verified);
  assert.equal(verified.returnUrl, '/account');
  assert.equal(verified.isPopup, true);
  assert.ok(verified.nonce.length > 0);

  // Tampered payload or signature must fail
  assert.equal(await verifyOAuthStateToken(`${token}tampered`, env), null);
  assert.equal(await verifyOAuthStateToken(token, { SESSION_SECRET: 'wrong-secret' }), null);

  // Expired state token must fail
  const expired = await createOAuthStateToken({ returnUrl: '/orders', isPopup: false, ttlSeconds: -10 }, env);
  assert.equal(await verifyOAuthStateToken(expired, env), null);

  // buildLogtoAuthRedirect sets SameSite=None; Secure on HTTPS and Max-Age=3600
  const res = await buildLogtoAuthRedirect({
    request: new Request('https://example.com/api/auth/login?returnUrl=/orders'),
    endpoint: 'https://auth.example.com',
    appId: 'app_123',
    returnUrl: '/orders',
    isPopup: false,
    cfEnv: env,
  });
  assert.equal(res.status, 302);
  const setCookie = res.headers.get('Set-Cookie') || '';
  assert.match(setCookie, /Max-Age=3600/);
  assert.match(setCookie, /SameSite=None; Secure/);
  const loc = new URL(res.headers.get('Location') || '');
  const stateParam = loc.searchParams.get('state') || '';
  assert.ok(await verifyOAuthStateToken(stateParam, env));
});

test('Scheme B API Key lifecycle: SHA-256 storage, reset invalidates previous key, revoke, and high-frequency valid calls', async () => {
  const memD1 = createMemoryD1();
  const prevDb = cfEnv.DB;
  const prevProvider = cfEnv.DB_PROVIDER;
  const prevAdmins = cfEnv.ADMIN_EMAILS;

  cfEnv.DB = memD1;
  cfEnv.DB_PROVIDER = 'd1';
  cfEnv.ADMIN_EMAILS = 'root@example.com';

  try {
    await purgeRegisteredCaches('all', cfEnv);
    await ensureSchema(memD1, true);

    const raw1 = generateRawApiKey();
    assert.match(raw1, /^gw_live_[0-9a-f]{48}$/);
    const prefix1 = formatApiKeyPrefix(raw1);
    const hash1 = await hashApiKey(raw1);
    assert.equal(hash1.length, 64);
    assert.notEqual(hash1, raw1);

    const first = await resetUserApiKey({ userId: 'usr_buyer_1', userEmail: 'buyer1@example.com' }, cfEnv);
    assert.match(first.rawKey, /^gw_live_[0-9a-f]{48}$/);
    assert.equal(first.meta.key_prefix, formatApiKeyPrefix(first.rawKey));
    assert.equal((first.meta as any).key_hash, undefined);

    const verified1 = await verifyApiKeyByRaw(first.rawKey, cfEnv);
    assert.ok(verified1);
    assert.equal(verified1.user_email, 'buyer1@example.com');

    // Resetting immediately invalidates the previous key in both DB and cache
    const second = await resetUserApiKey({ userId: 'usr_buyer_1', userEmail: 'buyer1@example.com' }, cfEnv);
    assert.notEqual(second.rawKey, first.rawKey);
    assert.equal(await verifyApiKeyByRaw(first.rawKey, cfEnv), null);
    const verified2 = await verifyApiKeyByRaw(second.rawKey, cfEnv);
    assert.ok(verified2);
    assert.equal(verified2.key_prefix, second.meta.key_prefix);

    const activeMeta = await getActiveApiKeyMeta('usr_buyer_1', 'buyer1@example.com');
    assert.equal(activeMeta?.key_prefix, second.meta.key_prefix);

    // Legitimate authenticated traffic (>20 requests/min) must never trigger auth-fail throttling
    for (let i = 0; i < 25; i++) {
      const okAuth = await authenticateMcpRequest(
        new Request('https://example.com/mcp', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${second.rawKey}`,
            'cf-connecting-ip': '203.0.113.10',
          },
        }),
        cfEnv
      );
      assert.ok(okAuth.ctx, `Expected valid request #${i + 1} to succeed`);
    }

    // Revoking immediately invalidates the active key
    const revoked = await revokeUserApiKey({ userId: 'usr_buyer_1', userEmail: 'buyer1@example.com' }, cfEnv);
    assert.equal(revoked.revokedCount, 1);
    assert.equal(await verifyApiKeyByRaw(second.rawKey, cfEnv), null);
    assert.equal(await getActiveApiKeyMeta('usr_buyer_1', 'buyer1@example.com'), null);
  } finally {
    apiKeyLookupCache.invalidate();
    await purgeRegisteredCaches('all', cfEnv);
    if (prevDb === undefined) delete cfEnv.DB;
    else cfEnv.DB = prevDb;
    if (prevProvider === undefined) delete cfEnv.DB_PROVIDER;
    else cfEnv.DB_PROVIDER = prevProvider;
    if (prevAdmins === undefined) delete cfEnv.ADMIN_EMAILS;
    else cfEnv.ADMIN_EMAILS = prevAdmins;
    memD1.sqlite.close();
  }
});

test('MCP governance matches web RBAC, DataScope, and BLOCKED status enforcement', async () => {
  const memD1 = createMemoryD1();
  const prevDb = cfEnv.DB;
  const prevProvider = cfEnv.DB_PROVIDER;
  const prevAdmins = cfEnv.ADMIN_EMAILS;

  cfEnv.DB = memD1;
  cfEnv.DB_PROVIDER = 'd1';
  cfEnv.ADMIN_EMAILS = 'root@example.com';

  try {
    await purgeRegisteredCaches('all', cfEnv);
    await ensureSchema(memD1, true);

    await upsertUserOnLogin({ id: 'u_buyer', email: 'buyer@example.com', name: 'Buyer One' });
    await upsertUserOnLogin({ id: 'u_other', email: 'other@example.com', name: 'Buyer Two' });
    await upsertUserOnLogin({ id: 'u_rep', email: 'rep@example.com', name: 'Sales Rep' });
    await upsertUserOnLogin({ id: 'u_root', email: 'root@example.com', name: 'Root Admin' });
    await upsertAdminMember({ email: 'rep@example.com', name: 'Sales Rep', role_code: 'sales_rep', status: 'ACTIVE' });

    const buyerOrd = await createOrder({
      orderNo: 'ORD-MCP-1',
      userId: 'u_buyer',
      buyerEmail: 'buyer@example.com',
      companyName: 'Buyer Co',
      items: [{ title: 'Silk Sock', sku: 'SK-1', quantity: 100 }],
    });
    const otherOrd = await createOrder({
      orderNo: 'ORD-MCP-2',
      userId: 'u_other',
      buyerEmail: 'other@example.com',
      companyName: 'Other Co',
      items: [{ title: 'Wool Sock', sku: 'SK-2', quantity: 200 }],
    });
    await assignOrder(otherOrd.orderId, 'other-rep@example.com');

    const buyerKey = await resetUserApiKey({ userId: 'u_buyer', userEmail: 'buyer@example.com' }, cfEnv);
    const repKey = await resetUserApiKey({ userId: 'u_rep', userEmail: 'rep@example.com' }, cfEnv);
    const rootKey = await resetUserApiKey({ userId: 'u_root', userEmail: 'root@example.com' }, cfEnv);

    // 1. Missing key -> 401
    const unauth = await authenticateMcpRequest(new Request('https://example.com/mcp', { method: 'POST' }), cfEnv);
    assert.equal(unauth.errorResponse?.status, 401);

    // 2. Ordinary buyer sees only buyer tools and cannot call admin tools or inspect other buyer's order
    const buyerAuth = await authenticateMcpRequest(
      new Request('https://example.com/mcp', {
        method: 'POST',
        headers: { Authorization: `Bearer ${buyerKey.rawKey}` },
      }),
      cfEnv
    );
    assert.ok(buyerAuth.ctx);
    const buyerToolsRes = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, buyerAuth.ctx, { cfEnv });
    const buyerToolNames = (buyerToolsRes.body?.result?.tools || []).map((t: any) => t.name);
    assert.ok(buyerToolNames.includes('search_products'));
    assert.ok(buyerToolNames.includes('submit_quote'));
    assert.equal(buyerToolNames.some((n: string) => n.startsWith('admin_')), false);

    const buyerAdminDeny = await handleMcpJsonRpc(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'admin_list_orders', arguments: {} } },
      buyerAuth.ctx,
      { cfEnv }
    );
    assert.equal(buyerAdminDeny.status, 403);
    assert.equal(buyerAdminDeny.body?.error?.code, -32003);

    const buyerCrossOrderDeny = await handleMcpJsonRpc(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_my_order', arguments: { orderId: otherOrd.orderId } } },
      buyerAuth.ctx,
      { cfEnv }
    );
    assert.equal(buyerCrossOrderDeny.status, 403);

    const buyerOwnOrderOk = await handleMcpJsonRpc(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_my_order', arguments: { orderId: buyerOrd.orderId } } },
      buyerAuth.ctx,
      { cfEnv }
    );
    assert.equal(buyerOwnOrderOk.status, 200);

    // 3. Blocking buyer on web immediately blocks their MCP key with 403
    await updateUserAdminMeta('u_buyer', { status: 'BLOCKED' });
    const blockedAuth = await authenticateMcpRequest(
      new Request('https://example.com/mcp', {
        method: 'POST',
        headers: { Authorization: `Bearer ${buyerKey.rawKey}` },
      }),
      cfEnv
    );
    assert.equal(blockedAuth.errorResponse?.status, 403);

    // 4. Sales rep (SELF_AND_POOL) sees order tools, not WAF/logs tools, and cannot access orders assigned to another rep
    const repAuth = await authenticateMcpRequest(
      new Request('https://example.com/mcp', {
        method: 'POST',
        headers: { 'X-API-Key': repKey.rawKey },
      }),
      cfEnv
    );
    assert.ok(repAuth.ctx);
    const repToolsRes = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 5, method: 'tools/list' }, repAuth.ctx, { cfEnv });
    const repToolNames = (repToolsRes.body?.result?.tools || []).map((t: any) => t.name);
    assert.ok(repToolNames.includes('admin_list_orders'));
    assert.equal(repToolNames.includes('admin_waf_status'), false);

    const repCrossOrderDeny = await handleMcpJsonRpc(
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'admin_get_order', arguments: { orderId: otherOrd.orderId } } },
      repAuth.ctx,
      { cfEnv }
    );
    assert.equal(repCrossOrderDeny.status, 403);

    const repPoolOrderOk = await handleMcpJsonRpc(
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'admin_get_order', arguments: { orderId: buyerOrd.orderId } } },
      repAuth.ctx,
      { cfEnv }
    );
    assert.equal(repPoolOrderOk.status, 200);

    // 5. Auditor (waf:read only) can read admin_waf_status, cannot see or execute admin_manage_waf
    await upsertUserOnLogin({ id: 'u_auditor', email: 'auditor@example.com', name: 'Auditor' });
    await upsertAdminMember({ email: 'auditor@example.com', name: 'Auditor', role_code: 'auditor', status: 'ACTIVE' });
    const auditorKey = await resetUserApiKey({ userId: 'u_auditor', userEmail: 'auditor@example.com' }, cfEnv);
    const auditorAuth = await authenticateMcpRequest(
      new Request('https://example.com/mcp', {
        method: 'POST',
        headers: { Authorization: `Bearer ${auditorKey.rawKey}` },
      }),
      cfEnv
    );
    assert.ok(auditorAuth.ctx);
    const auditorToolsRes = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 80, method: 'tools/list' }, auditorAuth.ctx, { cfEnv });
    const auditorToolNames = (auditorToolsRes.body?.result?.tools || []).map((t: any) => t.name);
    assert.ok(auditorToolNames.includes('admin_waf_status'));
    assert.equal(auditorToolNames.includes('admin_manage_waf'), false);

    const auditorReadWaf = await handleMcpJsonRpc(
      { jsonrpc: '2.0', id: 81, method: 'tools/call', params: { name: 'admin_waf_status', arguments: {} } },
      auditorAuth.ctx,
      { cfEnv }
    );
    assert.equal(auditorReadWaf.status, 200);
    const auditorReadPayload = JSON.parse(auditorReadWaf.body?.result?.content?.[0]?.text || '{}');
    assert.ok(Array.isArray(auditorReadPayload.rules));
    assert.ok(Array.isArray(auditorReadPayload.waf_active_modes));

    const auditorWriteWafDeny = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 82,
        method: 'tools/call',
        params: { name: 'admin_manage_waf', arguments: { action: 'toggle_rule', ruleId: 'sys_probe_paths', is_enabled: false } },
      },
      auditorAuth.ctx,
      { cfEnv }
    );
    assert.equal(auditorWriteWafDeny.status, 403);
    assert.equal(auditorWriteWafDeny.body?.error?.code, -32003);

    // 6. Super admin sees all 17 tools and can read/write WAF + inspect any order
    const rootAuth = await authenticateMcpRequest(
      new Request('https://example.com/mcp', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rootKey.rawKey}` },
      }),
      cfEnv
    );
    assert.ok(rootAuth.ctx);
    const rootToolsRes = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 8, method: 'tools/list' }, rootAuth.ctx, { cfEnv });
    const rootToolNames = (rootToolsRes.body?.result?.tools || []).map((t: any) => t.name);
    assert.equal(rootToolNames.length, 17);
    assert.ok(rootToolNames.includes('admin_waf_status'));
    assert.ok(rootToolNames.includes('admin_manage_waf'));

    const rootUpsertWaf = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 83,
        method: 'tools/call',
        params: {
          name: 'admin_manage_waf',
          arguments: {
            action: 'upsert_rule',
            rule: {
              id: 'cr_test_mcp_waf',
              name: 'Test MCP WAF Rule',
              category: 'custom',
              priority: 95,
              match_mode: 'ALL',
              action: 'log_only',
              is_enabled: false,
              conditions: [{ field: 'path', op: 'equals', value: '/__mcp_test_never_hit__' }],
            },
          },
        },
      },
      rootAuth.ctx,
      { cfEnv }
    );
    assert.equal(rootUpsertWaf.status, 200);
    const rootToggleWaf = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 84,
        method: 'tools/call',
        params: { name: 'admin_manage_waf', arguments: { action: 'toggle_rule', ruleId: 'cr_test_mcp_waf', is_enabled: true } },
      },
      rootAuth.ctx,
      { cfEnv }
    );
    assert.equal(rootToggleWaf.status, 200);

    const rootReadAfterToggle = await handleMcpJsonRpc(
      { jsonrpc: '2.0', id: 85, method: 'tools/call', params: { name: 'admin_waf_status', arguments: {} } },
      rootAuth.ctx,
      { cfEnv }
    );
    const wafStateAfter = JSON.parse(rootReadAfterToggle.body?.result?.content?.[0]?.text || '{}');
    const createdRule = (wafStateAfter.rules || []).find((r: any) => r.id === 'cr_test_mcp_waf');
    assert.equal(createdRule?.is_enabled, 1);

    const rootBlockIp = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 86,
        method: 'tools/call',
        params: {
          name: 'admin_manage_waf',
          arguments: { action: 'block_ip_acl', ipAcl: { ip_cidr: '198.51.100.200', list_type: 'BLACKLIST', reason: 'MCP test' } },
        },
      },
      rootAuth.ctx,
      { cfEnv }
    );
    assert.equal(rootBlockIp.status, 200);

    const rootUnblockIp = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 87,
        method: 'tools/call',
        params: { name: 'admin_manage_waf', arguments: { action: 'unblock_ip_acl', ip: '198.51.100.200' } },
      },
      rootAuth.ctx,
      { cfEnv }
    );
    assert.equal(rootUnblockIp.status, 200);

    const rootDeleteWaf = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 88,
        method: 'tools/call',
        params: { name: 'admin_manage_waf', arguments: { action: 'delete_rule', ruleId: 'cr_test_mcp_waf' } },
      },
      rootAuth.ctx,
      { cfEnv }
    );
    assert.equal(rootDeleteWaf.status, 200);

    const rootCrossOrderOk = await handleMcpJsonRpc(
      { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'admin_get_order', arguments: { orderId: otherOrd.orderId } } },
      rootAuth.ctx,
      { cfEnv }
    );
    assert.equal(rootCrossOrderOk.status, 200);

    // Super admin key reset invalidates old key immediately
    const rootKey2 = await resetUserApiKey({ userId: 'u_root', userEmail: 'root@example.com' }, cfEnv);
    const rootOldAuth = await authenticateMcpRequest(
      new Request('https://example.com/mcp', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rootKey.rawKey}` },
      }),
      cfEnv
    );
    assert.equal(rootOldAuth.errorResponse?.status, 401);
    const rootNewAuth = await authenticateMcpRequest(
      new Request('https://example.com/mcp', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rootKey2.rawKey}` },
      }),
      cfEnv
    );
    assert.ok(rootNewAuth.ctx);
  } finally {
    invalidateUserStatusCache('u_buyer', 'buyer@example.com');
    invalidateAdminRbacCache('rep@example.com', cfEnv).catch(() => {});
    apiKeyLookupCache.invalidate();
    await purgeRegisteredCaches('all', cfEnv);
    if (prevDb === undefined) delete cfEnv.DB;
    else cfEnv.DB = prevDb;
    if (prevProvider === undefined) delete cfEnv.DB_PROVIDER;
    else cfEnv.DB_PROVIDER = prevProvider;
    if (prevAdmins === undefined) delete cfEnv.ADMIN_EMAILS;
    else cfEnv.ADMIN_EMAILS = prevAdmins;
    memD1.sqlite.close();
  }
});

