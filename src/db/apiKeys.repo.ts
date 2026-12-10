// src/db/apiKeys.repo.ts
// Multi-user SHA-256 hashed API Key repository with L1 + KV tiered caching
import { formatUtcCutoff, generateUuid, type DbClient } from './client';
import { executeWithAutoSchema } from './schema';
import type { ApiKeyMeta, ApiKeyRecord } from './types';
import { createKeyedCache, runInBackground } from '../utils/cache';
import { SecurityService } from '../utils/security';

export const API_KEY_PREFIX = 'gw_live_';
const API_KEY_SYNTAX_RE = /^gw_live_[A-Za-z0-9_-]{24,120}$/;
const LAST_USED_THROTTLE_MS = 5 * 60_000;
const lastUsedTouchCache = new Map<string, number>();

export function isSyntacticallyValidApiKey(raw?: string | null): boolean {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  return trimmed.length >= 32 && trimmed.length <= 128 && API_KEY_SYNTAX_RE.test(trimmed);
}

export function generateRawApiKey(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return `${API_KEY_PREFIX}${hex}`;
}

export function formatApiKeyPrefix(rawKey: string): string {
  return rawKey.trim().slice(0, 16);
}

export async function hashApiKey(rawKey: string): Promise<string> {
  const bytes = new TextEncoder().encode(rawKey.trim());
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length; i++) {
    hex += view[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function toApiKeyMeta(record: ApiKeyRecord): ApiKeyMeta {
  return {
    id: record.id,
    user_id: record.user_id,
    user_email: record.user_email,
    key_prefix: record.key_prefix,
    label: record.label || 'Default MCP Key',
    last_used_at: record.last_used_at ?? null,
    last_used_ip: record.last_used_ip || '',
    created_by: record.created_by || '',
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

export const apiKeyLookupCache = createKeyedCache<ApiKeyRecord>(
  async (keyHash) =>
    executeWithAutoSchema(async (db: DbClient) => {
      const row = await db.first<ApiKeyRecord>(
        'SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL LIMIT 1',
        [keyHash]
      );
      return row ? { ...row } : null;
    }),
  {
    name: 'auth:api_keys',
    scope: 'users',
    kvPrefix: 'auth:apikey:v1',
    ttlMs: 300_000,
    negativeTtlMs: 0,
    maxL1Entries: 1000,
  }
);

async function findActiveKeyRows(
  db: DbClient,
  userId?: string | null,
  userEmail?: string | null
): Promise<ApiKeyRecord[]> {
  const seen = new Map<string, ApiKeyRecord>();
  const normEmail = userEmail ? userEmail.trim().toLowerCase() : '';
  const normId = userId ? userId.trim() : '';

  if (normEmail) {
    const byEmail = await db.query<ApiKeyRecord>(
      'SELECT * FROM api_keys WHERE user_email = ? AND revoked_at IS NULL ORDER BY created_at DESC',
      [normEmail]
    );
    for (const r of byEmail) seen.set(r.id, r);
  }

  if (normId) {
    const byId = await db.query<ApiKeyRecord>(
      'SELECT * FROM api_keys WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC',
      [normId]
    );
    for (const r of byId) seen.set(r.id, r);
  }

  return Array.from(seen.values());
}

export async function getActiveApiKeyMeta(
  userId?: string | null,
  userEmail?: string | null
): Promise<ApiKeyMeta | null> {
  if (!userId && !userEmail) return null;
  return executeWithAutoSchema(async (db: DbClient) => {
    const rows = await findActiveKeyRows(db, userId, userEmail);
    if (rows.length === 0) return null;
    rows.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    return toApiKeyMeta(rows[0]);
  });
}

export async function resetUserApiKey(
  input: {
    userId: string;
    userEmail: string;
    actorEmail?: string;
    label?: string;
  },
  customEnv?: any
): Promise<{ rawKey: string; meta: ApiKeyMeta }> {
  const normEmail = input.userEmail.trim().toLowerCase();
  const normUserId = input.userId.trim() || normEmail;
  const actorEmail = (input.actorEmail || normEmail).trim().toLowerCase();
  const label = (input.label || 'Default MCP Key').trim().slice(0, 60) || 'Default MCP Key';

  const rawKey = generateRawApiKey();
  const keyPrefix = formatApiKeyPrefix(rawKey);
  const keyHash = await hashApiKey(rawKey);
  const id = generateUuid();
  const nowSql = formatUtcCutoff(0);

  const oldHashes: string[] = [];

  await executeWithAutoSchema(async (db: DbClient) => {
    const existingRows = await findActiveKeyRows(db, normUserId, normEmail);
    for (const row of existingRows) {
      if (row.key_hash) oldHashes.push(row.key_hash);
    }

    const ops: Array<{ sql: string; params: any[] }> = [
      {
        sql: 'UPDATE api_keys SET revoked_at = ?, updated_at = ? WHERE user_email = ? AND revoked_at IS NULL',
        params: [nowSql, nowSql, normEmail],
      },
    ];
    if (normUserId) {
      ops.push({
        sql: 'UPDATE api_keys SET revoked_at = ?, updated_at = ? WHERE user_id = ? AND revoked_at IS NULL',
        params: [nowSql, nowSql, normUserId],
      });
    }
    ops.push({
      sql: `INSERT INTO api_keys (
        id, user_id, user_email, key_prefix, key_hash, label,
        last_used_at, last_used_ip, revoked_at, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, '', NULL, ?, ?, ?)`,
      params: [id, normUserId, normEmail, keyPrefix, keyHash, label, actorEmail, nowSql, nowSql],
    });

    await db.batch(ops);
  });

  if (oldHashes.length > 0) {
    await Promise.all(oldHashes.map((h) => apiKeyLookupCache.evict(h, customEnv)));
  }

  const newRecord: ApiKeyRecord = {
    id,
    user_id: normUserId,
    user_email: normEmail,
    key_prefix: keyPrefix,
    key_hash: keyHash,
    label,
    last_used_at: null,
    last_used_ip: '',
    revoked_at: null,
    created_by: actorEmail,
    created_at: nowSql,
    updated_at: nowSql,
  };
  apiKeyLookupCache.seed(keyHash, newRecord);

  return { rawKey, meta: toApiKeyMeta(newRecord) };
}

export async function revokeUserApiKey(
  input: { userId?: string | null; userEmail: string },
  customEnv?: any
): Promise<{ revokedCount: number; previousPrefixes: string[] }> {
  const normEmail = input.userEmail.trim().toLowerCase();
  const normUserId = input.userId ? input.userId.trim() : '';
  const nowSql = formatUtcCutoff(0);
  const oldHashes: string[] = [];
  const previousPrefixes: string[] = [];

  await executeWithAutoSchema(async (db: DbClient) => {
    const existingRows = await findActiveKeyRows(db, normUserId, normEmail);
    for (const row of existingRows) {
      if (row.key_hash) oldHashes.push(row.key_hash);
      if (row.key_prefix) previousPrefixes.push(row.key_prefix);
    }

    if (existingRows.length === 0) return;

    const ops: Array<{ sql: string; params: any[] }> = [
      {
        sql: 'UPDATE api_keys SET revoked_at = ?, updated_at = ? WHERE user_email = ? AND revoked_at IS NULL',
        params: [nowSql, nowSql, normEmail],
      },
    ];
    if (normUserId) {
      ops.push({
        sql: 'UPDATE api_keys SET revoked_at = ?, updated_at = ? WHERE user_id = ? AND revoked_at IS NULL',
        params: [nowSql, nowSql, normUserId],
      });
    }
    await db.batch(ops);
  });

  if (oldHashes.length > 0) {
    await Promise.all(oldHashes.map((h) => apiKeyLookupCache.evict(h, customEnv)));
  }

  return { revokedCount: oldHashes.length, previousPrefixes };
}

export async function verifyApiKeyByRaw(
  rawKey: string,
  customEnv?: any
): Promise<ApiKeyRecord | null> {
  if (!isSyntacticallyValidApiKey(rawKey)) return null;
  const keyHash = await hashApiKey(rawKey);
  const record = await apiKeyLookupCache.get(keyHash, customEnv);
  if (!record || record.revoked_at) return null;
  if (!SecurityService.timingSafeEqual(record.key_hash, keyHash)) {
    return null;
  }
  return record;
}

export function touchApiKeyLastUsed(keyId: string, clientIp: string): void {
  if (!keyId) return;
  const now = Date.now();
  const lastTouch = lastUsedTouchCache.get(keyId);
  if (lastTouch && now - lastTouch < LAST_USED_THROTTLE_MS) {
    return;
  }

  lastUsedTouchCache.set(keyId, now);
  if (lastUsedTouchCache.size > 1000) {
    for (const [k, ts] of lastUsedTouchCache.entries()) {
      if (now - ts >= LAST_USED_THROTTLE_MS) lastUsedTouchCache.delete(k);
    }
  }

  const nowSql = formatUtcCutoff(0);
  const safeIp = (clientIp || '').trim().slice(0, 64);
  runInBackground(
    executeWithAutoSchema(async (db: DbClient) => {
      await db.execute(
        'UPDATE api_keys SET last_used_at = ?, last_used_ip = ? WHERE id = ? AND revoked_at IS NULL',
        [nowSql, safeIp, keyId]
      );
    }).catch(() => {})
  );
}
