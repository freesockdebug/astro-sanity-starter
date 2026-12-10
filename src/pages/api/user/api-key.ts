// src/pages/api/user/api-key.ts
import type { APIRoute } from 'astro';
import { defineBuyerApi, jsonNoCache } from '@utils/auth';
import { resolveAdminContext } from '@utils/rbac';
import {
  getActiveApiKeyMeta,
  getSystemSettings,
  recordAdminAudit,
  resetUserApiKey,
  revokeUserApiKey,
} from '@db';

export const prerender = false;

async function resolveOptionalAdminCtx(email: string, cfEnv: any) {
  let adminCtx = await resolveAdminContext(email, cfEnv).catch(() => null);
  if (!adminCtx) {
    const settings = await getSystemSettings(cfEnv).catch(() => null);
    if (settings?.co_admin_emails) {
      adminCtx = await resolveAdminContext(email, cfEnv, settings.co_admin_emails).catch(() => null);
    }
  }
  return adminCtx;
}

export const GET: APIRoute = defineBuyerApi({}, async ({ user, cfEnv }) => {
  const [apiKey, adminCtx] = await Promise.all([
    getActiveApiKeyMeta(user.id, user.email),
    resolveOptionalAdminCtx(user.email, cfEnv),
  ]);

  return jsonNoCache({
    apiKey,
    endpoint: '/mcp',
    isAdmin: Boolean(adminCtx),
    role: adminCtx ? adminCtx.role.code : 'buyer',
    roleName: adminCtx ? adminCtx.role.name : 'B2B Buyer',
    dataScope: adminCtx ? adminCtx.dataScope : 'SELF_ONLY',
  });
});

export const POST: APIRoute = defineBuyerApi({ parseJson: true }, async ({ context, user, body, cfEnv }) => {
  const payload = body && typeof body === 'object' ? body : {};
  const action = payload.action === 'revoke' ? 'revoke' : 'reset';
  const label = typeof payload.label === 'string' ? payload.label.trim().slice(0, 60) : undefined;

  const [beforeMeta, adminCtx] = await Promise.all([
    getActiveApiKeyMeta(user.id, user.email),
    resolveOptionalAdminCtx(user.email, cfEnv),
  ]);

  if (action === 'revoke') {
    const { revokedCount, previousPrefixes } = await revokeUserApiKey(
      { userId: user.id, userEmail: user.email },
      cfEnv
    );
    if (adminCtx && revokedCount > 0) {
      recordAdminAudit(context, {
        adminEmail: user.email,
        action: 'REVOKE_API_KEY',
        targetType: 'USER',
        targetId: user.id,
        before: { key_prefix: previousPrefixes[0] || beforeMeta?.key_prefix || null },
        after: { key_prefix: null },
        cfEnv,
      });
    }
    return jsonNoCache({
      success: true,
      action: 'revoke',
      revokedCount,
      apiKey: null,
    });
  }

  const { rawKey, meta } = await resetUserApiKey(
    {
      userId: user.id,
      userEmail: user.email,
      actorEmail: user.email,
      label,
    },
    cfEnv
  );

  if (adminCtx) {
    recordAdminAudit(context, {
      adminEmail: user.email,
      action: 'RESET_API_KEY',
      targetType: 'USER',
      targetId: user.id,
      before: { key_prefix: beforeMeta?.key_prefix || null },
      after: { key_prefix: meta.key_prefix },
      cfEnv,
    });
  }

  return jsonNoCache({
    success: true,
    action: 'reset',
    apiKey: meta,
    rawKey,
    endpoint: '/mcp',
  });
});
