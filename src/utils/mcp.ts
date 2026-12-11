// src/utils/mcp.ts
// Stateless Streamable HTTP MCP Engine with Unified Web RBAC, DataScope & Account Governance
import {
  VALID_WAF_MODES,
  assignOrder,
  assignUser,
  createOrder,
  deleteWafIpAcl,
  deleteWafRule,
  generateOrderNo,
  getDashboardStats,
  getOrdersByUserId,
  getOrderById,
  getOrderByNo,
  getPendingOrdersCount,
  getSystemSettings,
  getUserById,
  getUserByIdOrEmail,
  getWafRuntime,
  listAdminOrders,
  listAdminUsers,
  listErrorLogs,
  listWafIpAcl,
  listWafRules,
  recordAdminAudit,
  toggleWafRule,
  touchApiKeyLastUsed,
  updateOrderStatus,
  updateSystemSettings,
  updateUserAdminMeta,
  upsertWafIpAcl,
  upsertWafRule,
  verifyApiKeyByRaw,
  type ApiKeyRecord,
  type CustomerTier,
  type OrderRecord,
  type OrderStatus,
  type UserRecord,
  type UserStatus,
  type WafRuleMode,
} from '../db';
import { getMergedAdminEmails, getRuntimeEnv, type AuthUser } from './auth';
import { jsonNoCache, NO_CACHE_HEADERS } from './authGuards';
import { purgeRegisteredCaches, runInBackground } from './cache';
import { getDictItems } from './dicts';
import { canAccessRecordByDataScope, hasPermission, resolveAdminContext, type AdminContextInfo } from './rbac';
import { dispatchRfqNotifications } from './rfqNotify';
import { SecurityService } from './security';
import { getTrackingUrl } from './shipping';
import { EdgeWafService, mergeActiveTimedBans, normalizeWafRuleConfig } from './waf';
import { DEFAULT_BRAND_TITLE } from '../data/defaults';
import { fetchData as fetchSiteConfig } from '../data/siteConfig';
import { ProductService, findProductByIdentifier, getProductCanonicalKey, resolveProductMoq } from '../data/products';

export const MCP_PROTOCOL_VERSION = '2025-03-26';

const MCP_AUTH_FAIL_LIMIT = 20;
const MCP_AUTH_FAIL_WINDOW_MS = 60_000;
const mcpAuthFailBuckets = new Map<string, { count: number; resetAt: number }>();

function getMcpAuthFailRetryAfter(ipKey: string, now: number): number | null {
  const bucket = mcpAuthFailBuckets.get(ipKey);
  if (!bucket || now > bucket.resetAt) return null;
  if (bucket.count >= MCP_AUTH_FAIL_LIMIT) {
    return Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
  }
  return null;
}

function recordMcpAuthFailure(ipKey: string, now: number): number | null {
  const bucket = mcpAuthFailBuckets.get(ipKey);
  if (!bucket || now > bucket.resetAt) {
    mcpAuthFailBuckets.set(ipKey, { count: 1, resetAt: now + MCP_AUTH_FAIL_WINDOW_MS });
    if (mcpAuthFailBuckets.size > 2000) {
      for (const [k, v] of mcpAuthFailBuckets.entries()) {
        if (now > v.resetAt) mcpAuthFailBuckets.delete(k);
      }
    }
    return null;
  }
  bucket.count += 1;
  if (bucket.count >= MCP_AUTH_FAIL_LIMIT) {
    return Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
  }
  return null;
}

export interface McpAuthContext {
  keyRecord: ApiKeyRecord;
  user: AuthUser;
  dbUser: UserRecord | null;
  adminContext: AdminContextInfo | null;
  systemSettings: any;
  clientMeta: ReturnType<typeof SecurityService.resolveClientMeta>;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
  requiredPermission?: string | string[];
  requiresAdmin?: boolean;
}

export function extractApiKeyFromRequest(request: Request): string | null {
  const authHeader = request.headers.get('authorization') || '';
  if (/^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (token) return token;
  }
  const xApiKey = (request.headers.get('x-api-key') || '').trim();
  return xApiKey || null;
}

function getMcpAuthErrorResponse(
  status: 401 | 403 | 429,
  message: string,
  extraHeaders: Record<string, string> = {}
): Response {
  const headers: Record<string, string> = { ...extraHeaders };
  if (status === 401) {
    headers['WWW-Authenticate'] = 'Bearer realm="mcp"';
  }
  return jsonNoCache({ error: message }, status, headers);
}

export async function resolveMcpAuthContextFromKeyRecord(
  keyRecord: ApiKeyRecord,
  clientMeta: ReturnType<typeof SecurityService.resolveClientMeta>,
  cfEnv?: any
): Promise<{ ctx?: McpAuthContext; errorResponse?: Response }> {
  const [dbUser, settings, initialAdminCtx] = await Promise.all([
    getUserByIdOrEmail(keyRecord.user_id, keyRecord.user_email).catch(() => null),
    getSystemSettings(cfEnv).catch(() => null),
    resolveAdminContext(keyRecord.user_email, cfEnv).catch(() => null),
  ]);

  if (dbUser && dbUser.status === 'BLOCKED') {
    return {
      errorResponse: getMcpAuthErrorResponse(403, 'Account suspended: Please contact concierge support.'),
    };
  }

  let adminContext = initialAdminCtx;
  if (!adminContext && settings?.co_admin_emails) {
    adminContext = await resolveAdminContext(keyRecord.user_email, cfEnv, settings.co_admin_emails).catch(() => null);
  }

  const user: AuthUser = {
    id: dbUser?.id || keyRecord.user_id,
    email: (dbUser?.email || keyRecord.user_email).trim().toLowerCase(),
    name: dbUser?.name || adminContext?.name || keyRecord.user_email.split('@')[0],
    isAdmin: Boolean(adminContext),
  };

  return {
    ctx: {
      keyRecord,
      user,
      dbUser,
      adminContext,
      systemSettings: settings,
      clientMeta,
    },
  };
}

export async function authenticateMcpRequest(
  request: Request,
  cfEnv?: any
): Promise<{ ctx?: McpAuthContext; errorResponse?: Response }> {
  const clientMeta = SecurityService.resolveClientMeta(request);
  const now = Date.now();
  const failKey = `mcp_auth_fail:${clientMeta.ip || 'unknown'}`;
  const blockedRetryAfter = getMcpAuthFailRetryAfter(failKey, now);
  if (blockedRetryAfter !== null) {
    return {
      errorResponse: getMcpAuthErrorResponse(429, 'Too many invalid authentication attempts.', {
        'Retry-After': String(blockedRetryAfter),
      }),
    };
  }

  const rawKey = extractApiKeyFromRequest(request);
  if (!rawKey) {
    const retryAfter = recordMcpAuthFailure(failKey, now);
    if (retryAfter !== null) {
      return {
        errorResponse: getMcpAuthErrorResponse(429, 'Too many invalid authentication attempts.', {
          'Retry-After': String(retryAfter),
        }),
      };
    }
    return {
      errorResponse: getMcpAuthErrorResponse(401, 'Unauthorized: Missing API key in Authorization or X-API-Key header.'),
    };
  }

  const keyRecord = await verifyApiKeyByRaw(rawKey, cfEnv);
  if (!keyRecord) {
    const retryAfter = recordMcpAuthFailure(failKey, now);
    if (retryAfter !== null) {
      return {
        errorResponse: getMcpAuthErrorResponse(429, 'Too many invalid authentication attempts.', {
          'Retry-After': String(retryAfter),
        }),
      };
    }
    return {
      errorResponse: getMcpAuthErrorResponse(401, 'Unauthorized: Invalid or revoked API key.'),
    };
  }

  const keyRateLimit = SecurityService.checkRateLimit(`mcp_key:${keyRecord.id}`, 120, 60);
  if (!keyRateLimit.allowed) {
    return {
      errorResponse: getMcpAuthErrorResponse(429, 'Too many MCP requests for this API key.', {
        'Retry-After': String(keyRateLimit.reset),
      }),
    };
  }

  const resolved = await resolveMcpAuthContextFromKeyRecord(keyRecord, clientMeta, cfEnv);
  if (resolved.errorResponse) {
    return resolved;
  }

  touchApiKeyLastUsed(keyRecord.id, clientMeta.ip);
  return resolved;
}

const ALL_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'whoami',
    description: 'Inspect your authenticated identity, buyer tier, admin RBAC role, permissions, and DataScope.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'search_products',
    description: 'Search wholesale catalog products by keyword or category (returns compact card fields, MOQ, and tier prices).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword matching title, SKU, ASIN, or category' },
        category: { type: 'string', description: 'Optional category name filter' },
        limit: { type: 'number', description: 'Max results (1-30, default 10)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_product_detail',
    description: 'Fetch detailed specifications, MOQ, tier pricing, and color/size variants for a product by slug, SKU, or ASIN.',
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'Product slug, SKU, or ASIN' },
      },
      required: ['identifier'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_my_orders',
    description: 'List B2B inquiries and orders belonging to your own account.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'Optional status filter (PENDING_APPROVAL, APPROVED, SHIPPED, REJECTED)' },
        limit: { type: 'number', description: 'Max results (1-50, default 20)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_my_order',
    description: 'Inspect one of your own orders by orderNo or orderId, including line items and carrier tracking URL.',
    inputSchema: {
      type: 'object',
      properties: {
        orderNo: { type: 'string', description: 'Order number such as ORD-...' },
        orderId: { type: 'string', description: 'Internal order UUID' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'submit_quote',
    description: 'Submit a B2B RFQ / quote inquiry under your authenticated buyer email.',
    inputSchema: {
      type: 'object',
      properties: {
        company: { type: 'string', description: 'Buyer company or atelier name' },
        contactName: { type: 'string', description: 'Contact person name' },
        whatsapp: { type: 'string', description: 'WhatsApp or phone number' },
        destination: { type: 'string', description: 'Destination country or city' },
        message: { type: 'string', description: 'Inquiry notes or customization specs' },
        inquiryType: { type: 'string', description: 'quote_cart, swatch_request, or custom_oem' },
        locale: { type: 'string', description: 'en, de, fr, or es' },
        items: {
          type: 'array',
          description: '1 to 50 requested product items',
          items: {
            type: 'object',
            properties: {
              productId: { type: 'string' },
              sku: { type: 'string' },
              title: { type: 'string' },
              variant: { type: 'string' },
              quantity: { type: 'number' },
            },
            required: ['title', 'quantity'],
          },
        },
      },
      required: ['company', 'items'],
      additionalProperties: false,
    },
  },
  {
    name: 'admin_dashboard_stats',
    description: 'Get admin dashboard KPIs and pending order counts (requires dashboard:read).',
    requiresAdmin: true,
    requiredPermission: 'dashboard:read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'admin_list_orders',
    description: 'List B2B orders filtered by status, search, timeWindow, and your RBAC DataScope (requires orders:read).',
    requiresAdmin: true,
    requiredPermission: 'orders:read',
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string' },
        status: { type: 'string' },
        timeWindow: { type: 'string', description: 'ALL, 24h, 7d, 30d' },
        assignedTo: { type: 'string' },
        page: { type: 'number' },
        limit: { type: 'number' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'admin_get_order',
    description: 'Get full admin order details enforced by your RBAC DataScope (requires orders:read).',
    requiresAdmin: true,
    requiredPermission: 'orders:read',
    inputSchema: {
      type: 'object',
      properties: {
        orderId: { type: 'string' },
        orderNo: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'admin_update_order_status',
    description: 'Approve, reject, or dispatch/ship an order within your RBAC DataScope (requires orders:approve or orders:ship).',
    requiresAdmin: true,
    requiredPermission: ['orders:approve', 'orders:ship'],
    inputSchema: {
      type: 'object',
      properties: {
        orderId: { type: 'string' },
        action: { type: 'string', enum: ['approve', 'reject', 'ship'] },
        carrier: { type: 'string' },
        trackingNumber: { type: 'string' },
        adminRemark: { type: 'string' },
      },
      required: ['orderId', 'action'],
      additionalProperties: false,
    },
  },
  {
    name: 'admin_assign_order',
    description: 'Claim an order for yourself (orders:claim) or assign it to a rep (orders:assign).',
    requiresAdmin: true,
    requiredPermission: ['orders:claim', 'orders:assign'],
    inputSchema: {
      type: 'object',
      properties: {
        orderId: { type: 'string' },
        assignedTo: { type: 'string', description: 'Target rep email, null/empty to return to pool, or omit to claim self' },
      },
      required: ['orderId'],
      additionalProperties: false,
    },
  },
  {
    name: 'admin_list_users',
    description: 'List B2B customers filtered by tier, status, search, and your RBAC DataScope (requires users:read).',
    requiresAdmin: true,
    requiredPermission: 'users:read',
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string' },
        tier: { type: 'string' },
        status: { type: 'string' },
        timeWindow: { type: 'string' },
        assignedTo: { type: 'string' },
        page: { type: 'number' },
        limit: { type: 'number' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'admin_update_user',
    description: 'Update customer tier, block/unblock status, assigned rep, or notes within RBAC permissions & DataScope.',
    requiresAdmin: true,
    requiredPermission: ['users:read', 'users:edit_tier', 'users:block', 'users:assign'],
    inputSchema: {
      type: 'object',
      properties: {
        userId: { type: 'string' },
        tier: { type: 'string' },
        status: { type: 'string', enum: ['ACTIVE', 'BLOCKED'] },
        assignedTo: { type: ['string', 'null'] },
        adminNotes: { type: 'string' },
      },
      required: ['userId'],
      additionalProperties: false,
    },
  },
  {
    name: 'admin_list_logs',
    description: 'Inspect diagnostic and error logs (requires logs:read).',
    requiresAdmin: true,
    requiredPermission: 'logs:read',
    inputSchema: {
      type: 'object',
      properties: {
        level: { type: 'string' },
        source: { type: 'string' },
        search: { type: 'string' },
        page: { type: 'number' },
        limit: { type: 'number' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'admin_waf_status',
    description: 'Read Edge WAF active modes, rule config, compiled rules, IP ACL entries, and active bans (requires waf:read).',
    requiresAdmin: true,
    requiredPermission: 'waf:read',
    inputSchema: {
      type: 'object',
      properties: {
        includeExpiredAcl: { type: 'boolean' },
        forceRefresh: { type: 'boolean', description: 'Force refresh WAF rules and settings from primary DB (default true)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'admin_manage_waf',
    description: 'Configure Edge WAF rules, IP ACLs, or active modes (requires waf:manage). Actions: upsert_rule, toggle_rule, delete_rule, block_ip_acl, unblock_ip_acl, unban_ip, save_modes.',
    requiresAdmin: true,
    requiredPermission: 'waf:manage',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['upsert_rule', 'toggle_rule', 'delete_rule', 'block_ip_acl', 'unblock_ip_acl', 'unban_ip', 'save_modes'],
        },
        ruleId: { type: 'string', description: 'Rule ID for toggle_rule or delete_rule' },
        is_enabled: { type: 'boolean', description: 'Target enabled state for toggle_rule' },
        rule: {
          type: 'object',
          description: 'Rule payload for upsert_rule (id, name, category, priority, match_mode, action, conditions, is_enabled, strike_weight, expires_at)',
        },
        ip: { type: 'string', description: 'IP or CIDR for unblock_ip_acl or unban_ip' },
        ipAcl: {
          type: 'object',
          description: 'IP ACL payload for block_ip_acl (ip_cidr, list_type, reason, ttlMinutes)',
        },
        waf_active_modes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Active WAF modes for save_modes (block_malicious_ips, strict_rate_limiting, bot_challenge)',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'admin_purge_cache',
    description: 'Purge registered L1/KV caches by scope (requires cache:purge).',
    requiresAdmin: true,
    requiredPermission: 'cache:purge',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', description: 'all, products, pages, config, dicts, settings, waf, rbac, orders, or users' },
      },
      additionalProperties: false,
    },
  },
];

export function isToolAuthorized(tool: McpToolDefinition, authCtx: McpAuthContext): boolean {
  if (!tool.requiresAdmin && !tool.requiredPermission) return true;
  if (!authCtx.adminContext) return false;
  if (!tool.requiredPermission) return true;
  const perms = Array.isArray(tool.requiredPermission) ? tool.requiredPermission : [tool.requiredPermission];
  return perms.some((perm) => hasPermission(authCtx.adminContext, perm));
}

export function getVisibleMcpTools(authCtx: McpAuthContext): Array<{
  name: string;
  description: string;
  inputSchema: Record<string, any>;
}> {
  return ALL_MCP_TOOLS.filter((tool) => isToolAuthorized(tool, authCtx)).map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }));
}

function mcpTextResult(data: unknown, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

class McpToolError extends Error {
  constructor(public readonly code: number, message: string) {
    super(message);
  }
}

async function executeMcpTool(
  name: string,
  args: Record<string, any>,
  authCtx: McpAuthContext,
  options: { cfEnv?: any; requestContext?: any; requestUrl?: string } = {}
): Promise<any> {
  const toolDef = ALL_MCP_TOOLS.find((t) => t.name === name);
  if (!toolDef) {
    throw new McpToolError(-32601, `Unknown tool: ${name}`);
  }
  if (!isToolAuthorized(toolDef, authCtx)) {
    throw new McpToolError(-32003, `Forbidden: Missing required web permission for tool "${name}".`);
  }

  const cfEnv = options.cfEnv;

  switch (name) {
    case 'whoami': {
      return mcpTextResult({
        user: {
          id: authCtx.user.id,
          email: authCtx.user.email,
          name: authCtx.user.name,
          tier: authCtx.dbUser?.tier || 'STANDARD',
          status: authCtx.dbUser?.status || 'ACTIVE',
          isAdmin: authCtx.user.isAdmin,
        },
        rbac: authCtx.adminContext
          ? {
              roleCode: authCtx.adminContext.role.code,
              roleName: authCtx.adminContext.role.name,
              dataScope: authCtx.adminContext.dataScope,
              permissions: authCtx.adminContext.permissions,
            }
          : null,
        key: {
          prefix: authCtx.keyRecord.key_prefix,
          label: authCtx.keyRecord.label,
          lastUsedAt: authCtx.keyRecord.last_used_at,
        },
      });
    }

    case 'search_products': {
      const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      const cat = typeof args.category === 'string' ? args.category.trim().toLowerCase() : '';
      const limit = Math.min(30, Math.max(1, Number(args.limit) || 10));
      const all = await ProductService.getNormalizedAll(800, false);
      const filtered = all.filter((p) => {
        if (cat && (p.category || '').toLowerCase() !== cat) return false;
        if (!q) return true;
        return (
          (p.title || '').toLowerCase().includes(q) ||
          (p.sku || '').toLowerCase().includes(q) ||
          (p.amazonAsin || '').toLowerCase().includes(q) ||
          (p.slug || '').toLowerCase().includes(q) ||
          (p.category || '').toLowerCase().includes(q)
        );
      });
      return mcpTextResult({
        total: filtered.length,
        items: filtered.slice(0, limit).map((p) => ({
          id: p.id,
          title: p.title,
          slug: p.slug,
          sku: p.sku,
          amazonAsin: p.amazonAsin || null,
          category: p.category,
          moq: p.moq,
          moqQty: p.moqQty,
          unit: p.unit,
          currency: p.currency,
          price: p.price,
          pricingTiers: p.pricingTiers || [],
          leadTime: p.leadTime,
        })),
      });
    }

    case 'get_product_detail': {
      const identifier = typeof args.identifier === 'string' ? args.identifier.trim() : '';
      if (!identifier) throw new McpToolError(-32602, 'identifier is required.');

      let product = await ProductService.getBySlug(identifier, cfEnv);
      if (!product) {
        const allRaw = await ProductService.getAll(false, cfEnv);
        product = findProductByIdentifier(allRaw, identifier);
      }
      if (!product) {
        return mcpTextResult({ error: `Product not found for identifier "${identifier}".` }, true);
      }
      const resolvedMoq = resolveProductMoq(product.pricingTiers, product.moq);
      const categoryLabel = typeof product.category === 'string' ? product.category : (product.category?.title || '');
      return mcpTextResult({
        id: product._id,
        canonicalKey: getProductCanonicalKey(product),
        title: product.title,
        slug: product.slug,
        sku: product.sku,
        amazonAsin: product.amazonAsin || null,
        category: categoryLabel,
        tagline: product.tagline || '',
        story: product.story || '',
        moq: resolvedMoq.formatted,
        moqQty: resolvedMoq.quantity,
        unit: resolvedMoq.unit,
        currency: product.currency || 'USD',
        leadTime: product.leadTime || '',
        pricingTiers: product.pricingTiers || [],
        specifications: product.specifications || [],
        variants: (product.colors || []).map((c) => ({
          name: c.name || '',
          hex: c.hex || null,
          pantone: c.pantone || null,
        })),
      });
    }

    case 'list_my_orders': {
      const limit = Math.min(50, Math.max(1, Number(args.limit) || 20));
      const statusFilter = typeof args.status === 'string' ? args.status.trim().toUpperCase() : '';
      const orders = await getOrdersByUserId(authCtx.user.id, authCtx.user.email);
      const filtered = statusFilter ? orders.filter((o) => o.status === statusFilter) : orders;
      return mcpTextResult({
        total: filtered.length,
        orders: filtered.slice(0, limit).map((o) => ({
          id: o.id,
          orderNo: o.order_no,
          status: o.status,
          inquiryType: o.inquiry_type,
          totalStyles: o.total_styles,
          totalQuantity: o.total_quantity,
          carrier: o.carrier,
          trackingNumber: o.tracking_number,
          createdAt: o.created_at,
          updatedAt: o.updated_at,
        })),
      });
    }

    case 'get_my_order': {
      const orderId = typeof args.orderId === 'string' ? args.orderId.trim() : '';
      const orderNo = typeof args.orderNo === 'string' ? args.orderNo.trim() : '';
      if (!orderId && !orderNo) {
        throw new McpToolError(-32602, 'orderId or orderNo is required.');
      }
      const order = orderId ? await getOrderById(orderId) : await getOrderByNo(orderNo);
      if (!order) {
        return mcpTextResult({ error: 'Order not found.' }, true);
      }
      const ownsById = Boolean(order.user_id && order.user_id === authCtx.user.id);
      const ownsByEmail = order.buyer_email.trim().toLowerCase() === authCtx.user.email.trim().toLowerCase();
      if (!ownsById && !ownsByEmail) {
        throw new McpToolError(-32003, 'Forbidden: You can only inspect your own orders.');
      }
      const carrierItems = order.carrier ? await getDictItems(cfEnv, 'shipping_carriers', true).catch(() => []) : [];
      const customCarriers = carrierItems.map((c: any) => ({
        id: c.item_key,
        key: c.item_key,
        name: c.item_label,
        urlTemplate: c.meta?.tracking_url,
      }));
      const trackingUrl = order.tracking_number
        ? getTrackingUrl(order.carrier || undefined, order.tracking_number, undefined, customCarriers)
        : null;
      return mcpTextResult({ order, trackingUrl });
    }

    case 'submit_quote': {
      const rl = SecurityService.checkRateLimit(`mcp_quote:${authCtx.user.id}`, 5, 60);
      if (!rl.allowed) {
        return mcpTextResult({ error: `Rate limit exceeded. Retry in ${rl.reset}s.` }, true);
      }
      const company = typeof args.company === 'string' ? args.company.trim().slice(0, 120) : '';
      if (!company) throw new McpToolError(-32602, 'company is required.');
      if (!Array.isArray(args.items) || args.items.length === 0 || args.items.length > 50) {
        throw new McpToolError(-32602, 'items must be an array with 1 to 50 items.');
      }

      const cleanItems = args.items
        .filter((item: any) => item && typeof item === 'object')
        .map((item: any) => ({
          productId: typeof item.productId === 'string' ? item.productId.trim().slice(0, 80) : undefined,
          sku: typeof item.sku === 'string' ? item.sku.trim().slice(0, 80) : '',
          title: typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 150) : 'Item',
          variant: typeof item.variant === 'string' ? item.variant.trim().slice(0, 80) : '',
          quantity: Math.max(1, Math.min(100_000, Math.floor(Number(item.quantity) || 1))),
        }));

      if (cleanItems.length === 0) {
        throw new McpToolError(-32602, 'At least one valid item is required.');
      }

      const allowedLocales = new Set(['en', 'de', 'fr', 'es']);
      const locale = typeof args.locale === 'string' && allowedLocales.has(args.locale.toLowerCase()) ? args.locale.toLowerCase() : 'en';
      const inquiryType = typeof args.inquiryType === 'string' && args.inquiryType.trim() ? args.inquiryType.trim().slice(0, 40) : 'quote_cart';
      const contactName = typeof args.contactName === 'string' ? args.contactName.trim().slice(0, 80) : (authCtx.dbUser?.name || authCtx.user.name);
      const whatsapp = typeof args.whatsapp === 'string' ? args.whatsapp.trim().slice(0, 50) : (authCtx.dbUser?.phone || '');
      const destination = typeof args.destination === 'string' ? args.destination.trim().slice(0, 100) : (authCtx.dbUser?.country || '');
      const message = typeof args.message === 'string' ? args.message.trim().slice(0, 2000) : '';

      const orderNo = generateOrderNo('ORD');
      const created = await createOrder({
        orderNo,
        userId: authCtx.user.id,
        buyerEmail: authCtx.user.email,
        companyName: company,
        contactName,
        whatsapp,
        destinationCountry: destination,
        customerNotes: message,
        inquiryType,
        items: cleanItems,
      });

      const reqHostname = options.requestUrl ? new URL(options.requestUrl).hostname : 'localhost';
      runInBackground(
        fetchSiteConfig(false)
          .catch(() => null)
          .then((siteConfig) =>
            dispatchRfqNotifications({
              orderNo: created.orderNo,
              effectiveBrand: authCtx.systemSettings?.brand_name || siteConfig?.brandName || DEFAULT_BRAND_TITLE,
              buyerInfo: {
                company,
                email: authCtx.user.email,
                name: contactName,
                whatsapp,
                destination,
                message,
              },
              items: cleanItems.map((i) => ({ ...i, sku: i.sku || '' })),
              resolvedDestination: destination || authCtx.clientMeta.country || 'Not provided',
              visitorIp: authCtx.clientMeta.ip || 'mcp',
              detectedCountry: authCtx.clientMeta.country || 'XX',
              inquiryType,
              locale,
              reqHostname,
              systemSettings: authCtx.systemSettings,
              siteConfig,
              getVal: (key: string) => getRuntimeEnv(key, cfEnv),
            })
          )
          .catch(() => {})
      );

      return mcpTextResult({
        success: true,
        orderId: created.orderId,
        orderNo: created.orderNo,
        buyerEmail: authCtx.user.email,
      });
    }

    case 'admin_dashboard_stats': {
      const [stats, pendingCount] = await Promise.all([getDashboardStats(), getPendingOrdersCount()]);
      return mcpTextResult({ pendingCount, stats });
    }

    case 'admin_list_orders': {
      const adminCtx = authCtx.adminContext!;
      const result = await listAdminOrders({
        search: typeof args.search === 'string' ? args.search : undefined,
        status: typeof args.status === 'string' ? args.status : undefined,
        timeWindow: typeof args.timeWindow === 'string' ? args.timeWindow : undefined,
        assignedTo: typeof args.assignedTo === 'string' ? args.assignedTo : undefined,
        dataScope: adminCtx.dataScope,
        currentAdminEmail: adminCtx.email,
        page: Math.max(1, Number(args.page) || 1),
        limit: Math.min(50, Math.max(1, Number(args.limit) || 20)),
      });
      return mcpTextResult(result);
    }

    case 'admin_get_order': {
      const adminCtx = authCtx.adminContext!;
      const orderId = typeof args.orderId === 'string' ? args.orderId.trim() : '';
      const orderNo = typeof args.orderNo === 'string' ? args.orderNo.trim() : '';
      if (!orderId && !orderNo) throw new McpToolError(-32602, 'orderId or orderNo is required.');

      const order = orderId ? await getOrderById(orderId) : await getOrderByNo(orderNo);
      if (!order) return mcpTextResult({ error: 'Order not found.' }, true);
      if (!canAccessRecordByDataScope(adminCtx, order.assigned_to)) {
        throw new McpToolError(-32003, 'Forbidden: Order is outside your assigned DataScope.');
      }
      return mcpTextResult({ order });
    }

    case 'admin_update_order_status': {
      const adminCtx = authCtx.adminContext!;
      const orderId = typeof args.orderId === 'string' ? args.orderId.trim() : '';
      const action = typeof args.action === 'string' ? args.action.trim() : '';
      if (!orderId || !['approve', 'reject', 'ship'].includes(action)) {
        throw new McpToolError(-32602, 'orderId and action (approve, reject, ship) are required.');
      }

      const requiredPerm = action === 'ship' ? 'orders:ship' : 'orders:approve';
      if (!hasPermission(adminCtx, requiredPerm)) {
        throw new McpToolError(-32003, `Forbidden: Missing required permission ${requiredPerm}`);
      }

      const targetStatus: OrderStatus =
        action === 'approve' ? 'APPROVED' : action === 'reject' ? 'REJECTED' : 'SHIPPED';
      const carrier = typeof args.carrier === 'string' ? args.carrier.trim() : undefined;
      const trackingNumber = typeof args.trackingNumber === 'string' ? args.trackingNumber.trim() : undefined;
      const adminRemark = typeof args.adminRemark === 'string' ? args.adminRemark.trim() : undefined;
      if (action === 'ship' && !carrier && !trackingNumber) {
        throw new McpToolError(-32602, 'carrier or trackingNumber is required to ship an order.');
      }

      const beforeOrder = await getOrderById(orderId);
      if (!beforeOrder) return mcpTextResult({ error: 'Order not found.' }, true);
      if (!canAccessRecordByDataScope(adminCtx, beforeOrder.assigned_to)) {
        throw new McpToolError(-32003, 'Forbidden: Order is outside your assigned DataScope.');
      }

      const ok = await updateOrderStatus(orderId, {
        status: targetStatus,
        carrier,
        trackingNumber,
        adminRemark,
        adminUser: authCtx.user.name || authCtx.user.email,
      });
      if (!ok) return mcpTextResult({ error: 'Failed to update order status.' }, true);

      const afterOrder = await getOrderById(orderId);
      recordAdminAudit(options.requestContext, {
        adminEmail: authCtx.user.email,
        action: action === 'approve' ? 'APPROVE_ORDER' : action === 'reject' ? 'REJECT_ORDER' : 'SHIP_ORDER',
        targetType: 'ORDER',
        targetId: orderId,
        before: { status: beforeOrder.status, carrier: beforeOrder.carrier, tracking_number: beforeOrder.tracking_number },
        after: { status: afterOrder?.status, carrier: afterOrder?.carrier, tracking_number: afterOrder?.tracking_number },
        cfEnv,
      });
      return mcpTextResult({ success: true, order: afterOrder });
    }

    case 'admin_assign_order': {
      const adminCtx = authCtx.adminContext!;
      const orderId = typeof args.orderId === 'string' ? args.orderId.trim() : '';
      if (!orderId) throw new McpToolError(-32602, 'orderId is required.');

      const targetAssignedTo = args.assignedTo !== undefined ? (args.assignedTo ? String(args.assignedTo).trim() : null) : authCtx.user.email;
      const isClaimingSelf = Boolean(targetAssignedTo && targetAssignedTo.toLowerCase() === authCtx.user.email.toLowerCase());
      if (isClaimingSelf) {
        if (!hasPermission(adminCtx, 'orders:claim') && !hasPermission(adminCtx, 'orders:assign')) {
          throw new McpToolError(-32003, 'Forbidden: Missing orders:claim permission.');
        }
      } else if (!hasPermission(adminCtx, 'orders:assign')) {
        throw new McpToolError(-32003, 'Forbidden: Missing orders:assign permission.');
      }

      const beforeOrder = await getOrderById(orderId);
      if (!beforeOrder) return mcpTextResult({ error: 'Order not found.' }, true);
      if (
        beforeOrder.assigned_to &&
        beforeOrder.assigned_to.toLowerCase() !== authCtx.user.email.toLowerCase() &&
        !hasPermission(adminCtx, 'orders:assign')
      ) {
        throw new McpToolError(-32003, 'Forbidden: This order is already assigned to another sales rep.');
      }

      const ok = await assignOrder(orderId, targetAssignedTo || null);
      if (!ok) return mcpTextResult({ error: 'Failed to assign order.' }, true);

      const afterOrder = await getOrderById(orderId);
      recordAdminAudit(options.requestContext, {
        adminEmail: authCtx.user.email,
        action: isClaimingSelf ? 'CLAIM_ORDER' : 'ASSIGN_ORDER',
        targetType: 'ORDER',
        targetId: orderId,
        before: { assigned_to: beforeOrder.assigned_to },
        after: { assigned_to: afterOrder?.assigned_to },
        cfEnv,
      });
      return mcpTextResult({ success: true, orderId, assignedTo: afterOrder?.assigned_to || null });
    }

    case 'admin_list_users': {
      const adminCtx = authCtx.adminContext!;
      const result = await listAdminUsers({
        search: typeof args.search === 'string' ? args.search : undefined,
        tier: typeof args.tier === 'string' ? args.tier : undefined,
        status: typeof args.status === 'string' ? args.status : undefined,
        timeWindow: typeof args.timeWindow === 'string' ? args.timeWindow : undefined,
        assignedTo: typeof args.assignedTo === 'string' ? args.assignedTo : undefined,
        dataScope: adminCtx.dataScope,
        currentAdminEmail: adminCtx.email,
        page: Math.max(1, Number(args.page) || 1),
        limit: Math.min(50, Math.max(1, Number(args.limit) || 20)),
      });
      return mcpTextResult(result);
    }

    case 'admin_update_user': {
      const adminCtx = authCtx.adminContext!;
      const userId = typeof args.userId === 'string' ? args.userId.trim() : '';
      if (!userId) throw new McpToolError(-32602, 'userId is required.');

      const { tier, status, assignedTo, adminNotes } = args;
      if (!tier && !status && assignedTo === undefined && adminNotes === undefined) {
        throw new McpToolError(-32602, 'At least one field (tier, status, assignedTo, adminNotes) is required.');
      }

      const existingUser = await getUserById(userId);
      if (!existingUser) return mcpTextResult({ error: 'User not found.' }, true);
      if (!canAccessRecordByDataScope(adminCtx, existingUser.assigned_to)) {
        throw new McpToolError(-32003, 'Forbidden: Customer is outside your assigned DataScope.');
      }

      if (tier && tier !== existingUser.tier && !hasPermission(adminCtx, 'users:edit_tier')) {
        throw new McpToolError(-32003, 'Forbidden: Missing users:edit_tier permission.');
      }
      if (status && status !== existingUser.status && !hasPermission(adminCtx, 'users:block')) {
        throw new McpToolError(-32003, 'Forbidden: Missing users:block permission.');
      }
      if (
        assignedTo !== undefined &&
        (assignedTo ? String(assignedTo).trim().toLowerCase() : null) !== (existingUser.assigned_to ? existingUser.assigned_to.toLowerCase() : null) &&
        !hasPermission(adminCtx, 'users:assign')
      ) {
        throw new McpToolError(-32003, 'Forbidden: Missing users:assign permission.');
      }

      const adminEmails = getMergedAdminEmails(authCtx.systemSettings?.co_admin_emails, cfEnv);
      const targetEmail = (existingUser.email || '').trim().toLowerCase();
      if (status === 'BLOCKED' && (existingUser.id === authCtx.user.id || adminEmails.includes(targetEmail))) {
        throw new McpToolError(-32003, 'Operation denied: Cannot block your own or an administrator account.');
      }
      if (status && !['ACTIVE', 'BLOCKED'].includes(status)) {
        throw new McpToolError(-32602, 'Invalid status. Allowed: ACTIVE, BLOCKED.');
      }

      if (assignedTo !== undefined) {
        await assignUser(userId, assignedTo ? String(assignedTo).trim().toLowerCase() : null);
      }
      if (tier || status || adminNotes !== undefined) {
        await updateUserAdminMeta(userId, {
          tier: tier as CustomerTier | undefined,
          status: status as UserStatus | undefined,
          adminNotes: typeof adminNotes === 'string' ? adminNotes : undefined,
        });
      }

      const updatedUser = await getUserById(userId);
      recordAdminAudit(options.requestContext, {
        adminEmail: authCtx.user.email,
        action: 'UPDATE_USER_META',
        targetType: 'USER',
        targetId: userId,
        before: {
          tier: existingUser.tier,
          status: existingUser.status,
          admin_notes: existingUser.admin_notes,
          assigned_to: existingUser.assigned_to,
        },
        after: {
          tier: updatedUser?.tier,
          status: updatedUser?.status,
          admin_notes: updatedUser?.admin_notes,
          assigned_to: updatedUser?.assigned_to,
        },
        cfEnv,
      });

      return mcpTextResult({ success: true, user: updatedUser });
    }

    case 'admin_list_logs': {
      const result = await listErrorLogs(
        {
          level: typeof args.level === 'string' ? args.level : undefined,
          source: typeof args.source === 'string' ? args.source : undefined,
          search: typeof args.search === 'string' ? args.search : undefined,
          page: Math.max(1, Number(args.page) || 1),
          limit: Math.min(50, Math.max(1, Number(args.limit) || 20)),
        },
        cfEnv
      );
      return mcpTextResult(result);
    }

    case 'admin_waf_status': {
      const forceRefresh = args.forceRefresh !== false;
      if (forceRefresh) {
        await getWafRuntime(cfEnv, true).catch(() => null);
      }
      const [settings, rules, ipAcl] = await Promise.all([
        getSystemSettings(cfEnv, forceRefresh).catch(() => null),
        listWafRules(cfEnv),
        listWafIpAcl(cfEnv, Boolean(args.includeExpiredAcl)),
      ]);
      const activeBans = mergeActiveTimedBans(ipAcl);
      return mcpTextResult({
        waf_active_modes: settings?.waf_active_modes || [],
        waf_rule_config: normalizeWafRuleConfig(settings?.waf_rule_config),
        rulesCount: rules.length,
        rules,
        ipAclCount: ipAcl.length,
        ipAcl,
        activeBans,
      });
    }

    case 'admin_manage_waf': {
      const action = typeof args.action === 'string' ? args.action.trim() : '';
      if (!action) throw new McpToolError(-32602, 'action is required.');

      if (action === 'upsert_rule') {
        const r = args.rule && typeof args.rule === 'object' ? args.rule : null;
        if (!r) throw new McpToolError(-32602, 'rule object is required for upsert_rule.');
        const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `cr_${Date.now()}`;
        const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim() : id;
        const saveRes = await upsertWafRule(
          {
            id,
            category: r.category,
            name,
            is_system: r.is_system ? 1 : 0,
            is_enabled: r.is_enabled === 0 || r.is_enabled === false ? 0 : 1,
            priority: r.priority,
            conditions_json: typeof r.conditions_json === 'string' ? r.conditions_json : JSON.stringify(r.conditions || []),
            match_mode: r.match_mode,
            action: r.action,
            rate_limit_json: typeof r.rate_limit_json === 'string' ? r.rate_limit_json : JSON.stringify(r.rate_limit || {}),
            strike_weight: r.strike_weight,
            expires_at: r.expires_at ?? null,
          },
          authCtx.user.email,
          cfEnv
        );
        if (!saveRes.success) {
          return mcpTextResult({ error: saveRes.error || 'Failed to save WAF rule.' }, true);
        }
        recordAdminAudit(options.requestContext, {
          adminEmail: authCtx.user.email,
          action: 'UPDATE_WAF_RULES',
          targetType: 'SETTINGS',
          targetId: id,
          after: { action: 'upsert_rule', id, name },
          cfEnv,
        });
        const rules = await listWafRules(cfEnv);
        return mcpTextResult({ success: true, action, ruleId: id, rulesCount: rules.length });
      }

      if (action === 'toggle_rule') {
        const ruleId = typeof args.ruleId === 'string' ? args.ruleId.trim() : '';
        if (!ruleId) throw new McpToolError(-32602, 'ruleId is required for toggle_rule.');
        const isEnabled = args.is_enabled !== false;
        const res = await toggleWafRule(ruleId, isEnabled, authCtx.user.email, cfEnv);
        if (!res.success) return mcpTextResult({ error: res.error || 'Failed to toggle rule.' }, true);
        recordAdminAudit(options.requestContext, {
          adminEmail: authCtx.user.email,
          action: 'UPDATE_WAF_RULES',
          targetType: 'SETTINGS',
          targetId: ruleId,
          after: { action: 'toggle_rule', is_enabled: isEnabled },
          cfEnv,
        });
        return mcpTextResult({ success: true, action, ruleId, is_enabled: isEnabled });
      }

      if (action === 'delete_rule') {
        const ruleId = typeof args.ruleId === 'string' ? args.ruleId.trim() : '';
        if (!ruleId) throw new McpToolError(-32602, 'ruleId is required for delete_rule.');
        const res = await deleteWafRule(ruleId, cfEnv);
        if (!res.success) return mcpTextResult({ error: res.error || 'Failed to delete rule.' }, true);
        recordAdminAudit(options.requestContext, {
          adminEmail: authCtx.user.email,
          action: 'UPDATE_WAF_RULES',
          targetType: 'SETTINGS',
          targetId: ruleId,
          after: { action: 'delete_rule', deleted: true },
          cfEnv,
        });
        return mcpTextResult({ success: true, action, ruleId });
      }

      if (action === 'block_ip_acl') {
        const acl = args.ipAcl && typeof args.ipAcl === 'object' ? args.ipAcl : null;
        const ipCidr = typeof acl?.ip_cidr === 'string' ? acl.ip_cidr.trim() : '';
        if (!ipCidr) throw new McpToolError(-32602, 'ipAcl.ip_cidr is required for block_ip_acl.');
        const listType = acl.list_type === 'WHITELIST' ? 'WHITELIST' : acl.list_type === 'AUTO_BAN' ? 'AUTO_BAN' : 'BLACKLIST';
        const res = await upsertWafIpAcl(
          {
            ip_cidr: ipCidr,
            list_type: listType,
            reason: typeof acl.reason === 'string' ? acl.reason : '',
            ttlMinutes: acl.ttlMinutes ? Number(acl.ttlMinutes) : null,
          },
          authCtx.user.email,
          cfEnv
        );
        if (!res.success) return mcpTextResult({ error: res.error || 'Failed to update IP ACL.' }, true);
        recordAdminAudit(options.requestContext, {
          adminEmail: authCtx.user.email,
          action: 'UPDATE_WAF_RULES',
          targetType: 'SETTINGS',
          targetId: ipCidr,
          after: { action: 'block_ip_acl', ip_cidr: ipCidr, list_type: listType },
          cfEnv,
        });
        const ipAcl = await listWafIpAcl(cfEnv);
        return mcpTextResult({ success: true, action, ip_cidr: ipCidr, list_type: listType, ipAclCount: ipAcl.length });
      }

      if (action === 'unblock_ip_acl' || action === 'unban_ip') {
        const ipCidr = typeof args.ip === 'string' ? args.ip.trim().toLowerCase() : '';
        if (!ipCidr) throw new McpToolError(-32602, `ip is required for ${action}.`);
        EdgeWafService.unbanIp(ipCidr);
        await deleteWafIpAcl(ipCidr, cfEnv);
        recordAdminAudit(options.requestContext, {
          adminEmail: authCtx.user.email,
          action: 'UNBAN_WAF_IP',
          targetType: 'SETTINGS',
          targetId: ipCidr,
          after: { action, ip: ipCidr },
          cfEnv,
        });
        const ipAcl = await listWafIpAcl(cfEnv);
        return mcpTextResult({ success: true, action, ip: ipCidr, ipAclCount: ipAcl.length });
      }

      if (action === 'save_modes') {
        if (!Array.isArray(args.waf_active_modes)) {
          throw new McpToolError(-32602, 'waf_active_modes array is required for save_modes.');
        }
        const validSet = new Set<string>(VALID_WAF_MODES);
        const invalid = args.waf_active_modes.filter((m: unknown) => typeof m !== 'string' || !validSet.has(m));
        if (invalid.length > 0) {
          throw new McpToolError(-32602, `Invalid WAF mode(s): ${invalid.join(', ')}`);
        }
        const normalizedModes = Array.from(new Set(args.waf_active_modes as WafRuleMode[]));
        const currentSettings = await getSystemSettings(cfEnv);
        const res = await updateSystemSettings({ waf_active_modes: normalizedModes }, authCtx.user.email, cfEnv);
        if (!res.success) return mcpTextResult({ error: res.error || 'Failed to save WAF modes.' }, true);
        recordAdminAudit(options.requestContext, {
          adminEmail: authCtx.user.email,
          action: 'UPDATE_WAF_RULES',
          targetType: 'SETTINGS',
          targetId: 'edge_waf_modes',
          before: { waf_active_modes: currentSettings.waf_active_modes },
          after: { waf_active_modes: normalizedModes },
          cfEnv,
        });
        return mcpTextResult({ success: true, action, waf_active_modes: normalizedModes });
      }

      throw new McpToolError(-32602, `Unsupported WAF action: ${action}`);
    }

    case 'admin_purge_cache': {
      const scope = typeof args.scope === 'string' && args.scope.trim() ? args.scope.trim() : 'all';
      const purged = await purgeRegisteredCaches(scope, cfEnv);
      recordAdminAudit(options.requestContext, {
        adminEmail: authCtx.user.email,
        action: 'CACHE_PURGE',
        targetType: 'cache',
        targetId: scope,
        after: { scope, purged },
        cfEnv,
      });
      return mcpTextResult({ success: true, scope, purged });
    }

    default:
      throw new McpToolError(-32601, `Unknown tool: ${name}`);
  }
}

export interface JsonRpcResponseEnvelope {
  status: number;
  body: Record<string, any> | null;
}

export async function handleMcpJsonRpc(
  payload: any,
  authCtx: McpAuthContext,
  options: { cfEnv?: any; requestContext?: any; requestUrl?: string } = {}
): Promise<JsonRpcResponseEnvelope> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
    return {
      status: 400,
      body: {
        jsonrpc: '2.0',
        id: payload?.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 Request.' },
      },
    };
  }

  const id = payload.id ?? null;
  const method = payload.method;

  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return { status: 202, body: null };
  }

  try {
    if (method === 'initialize') {
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'gwenvenni-b2b-mcp', version: '1.0.0' },
          },
        },
      };
    }

    if (method === 'ping') {
      return { status: 200, body: { jsonrpc: '2.0', id, result: {} } };
    }

    if (method === 'tools/list') {
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          result: { tools: getVisibleMcpTools(authCtx) },
        },
      };
    }

    if (method === 'tools/call') {
      const toolName = payload.params?.name;
      const toolArgs = payload.params?.arguments ?? {};
      if (typeof toolName !== 'string' || !toolName) {
        return {
          status: 400,
          body: { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing tool name.' } },
        };
      }
      if (typeof toolArgs !== 'object' || toolArgs === null || Array.isArray(toolArgs)) {
        return {
          status: 400,
          body: { jsonrpc: '2.0', id, error: { code: -32602, message: 'Tool arguments must be an object.' } },
        };
      }

      const result = await executeMcpTool(toolName, toolArgs, authCtx, options);
      return { status: 200, body: { jsonrpc: '2.0', id, result } };
    }

    return {
      status: 404,
      body: { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } },
    };
  } catch (err: any) {
    const code = err instanceof McpToolError ? err.code : -32603;
    const httpStatus = code === -32003 ? 403 : code === -32601 ? 404 : code === -32602 ? 400 : 500;
    return {
      status: httpStatus,
      body: {
        jsonrpc: '2.0',
        id,
        error: { code, message: err?.message || 'Internal MCP server error' },
      },
    };
  }
}

export function buildMcpCorsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get('origin');
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, Mcp-Session-Id',
    'Vary': 'Origin',
    ...NO_CACHE_HEADERS,
  };
}
