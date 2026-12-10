// src/pages/api/admin/users/[id]/api-key.ts
import type { APIRoute } from 'astro';
import { defineAdminApi, getMergedAdminEmails, jsonNoCache } from '@utils/auth';
import { canAccessRecordByDataScope, resolveAdminContext } from '@utils/rbac';
import {
  getActiveApiKeyMeta,
  getSystemSettings,
  getUserById,
  recordAdminAudit,
  resetUserApiKey,
  revokeUserApiKey,
} from '@db';

export const prerender = false;

export const GET: APIRoute = defineAdminApi({ permission: 'users:read' }, async ({ params, auth }) => {
  const userId = params.id;
  if (!userId) {
    return jsonNoCache({ error: 'User ID is required.' }, 400);
  }

  const targetUser = await getUserById(userId);
  if (!targetUser) {
    return jsonNoCache({ error: 'User not found.' }, 404);
  }

  if (!canAccessRecordByDataScope(auth.adminContext, targetUser.assigned_to)) {
    return jsonNoCache({ error: 'Forbidden: Customer is outside your assigned data scope.' }, 403);
  }

  const apiKey = await getActiveApiKeyMeta(targetUser.id, targetUser.email);
  return jsonNoCache({ apiKey });
});

export const POST: APIRoute = defineAdminApi(
  { permission: 'users:block', parseJson: true },
  async ({ context, params, auth, body, cfEnv }) => {
    const userId = params.id;
    if (!userId) {
      return jsonNoCache({ error: 'User ID is required.' }, 400);
    }

    const [targetUser, settings] = await Promise.all([
      getUserById(userId),
      getSystemSettings(cfEnv).catch(() => null),
    ]);

    if (!targetUser) {
      return jsonNoCache({ error: 'User not found.' }, 404);
    }

    if (!canAccessRecordByDataScope(auth.adminContext, targetUser.assigned_to)) {
      return jsonNoCache({ error: 'Forbidden: Customer is outside your assigned data scope.' }, 403);
    }

    const adminEmails = getMergedAdminEmails(settings?.co_admin_emails, cfEnv);
    const targetEmail = (targetUser.email || '').trim().toLowerCase();
    const targetAdminCtx = await resolveAdminContext(targetEmail, cfEnv, settings?.co_admin_emails).catch(() => null);
    const isTargetAdmin = adminEmails.includes(targetEmail) || Boolean(targetAdminCtx);
    const isSuperOperator = auth.adminContext.isRootAdmin || auth.adminContext.permissions.includes('*');

    if (isTargetAdmin && !isSuperOperator && targetEmail !== auth.user.email.toLowerCase()) {
      return jsonNoCache(
        { error: 'Operation denied: Only super administrators can reset another administrator MCP API key.' },
        403
      );
    }

    const payload = body && typeof body === 'object' ? body : {};
    const action = payload.action === 'revoke' ? 'revoke' : 'reset';
    const label = typeof payload.label === 'string' ? payload.label.trim().slice(0, 60) : undefined;
    const beforeMeta = await getActiveApiKeyMeta(targetUser.id, targetUser.email);

    if (action === 'revoke') {
      const { revokedCount, previousPrefixes } = await revokeUserApiKey(
        { userId: targetUser.id, userEmail: targetUser.email },
        cfEnv
      );
      recordAdminAudit(context, {
        adminEmail: auth.user.email,
        action: 'REVOKE_API_KEY',
        targetType: 'USER',
        targetId: targetUser.id,
        before: { key_prefix: previousPrefixes[0] || beforeMeta?.key_prefix || null },
        after: { key_prefix: null },
        cfEnv,
      });
      return jsonNoCache({
        success: true,
        action: 'revoke',
        revokedCount,
        apiKey: null,
      });
    }

    const { rawKey, meta } = await resetUserApiKey(
      {
        userId: targetUser.id,
        userEmail: targetUser.email,
        actorEmail: auth.user.email,
        label,
      },
      cfEnv
    );

    recordAdminAudit(context, {
      adminEmail: auth.user.email,
      action: 'RESET_API_KEY',
      targetType: 'USER',
      targetId: targetUser.id,
      before: { key_prefix: beforeMeta?.key_prefix || null },
      after: { key_prefix: meta.key_prefix },
      cfEnv,
    });

    return jsonNoCache({
      success: true,
      action: 'reset',
      apiKey: meta,
      rawKey,
      endpoint: '/mcp',
    });
  }
);
