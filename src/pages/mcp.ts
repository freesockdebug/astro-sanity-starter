// src/pages/mcp.ts
// Stateless Streamable HTTP MCP Endpoint (/mcp)
import type { APIRoute } from 'astro';
import { env as cfEnv } from 'cloudflare:workers';
import { NO_CACHE_HEADERS } from '@utils/authGuards';
import { authenticateMcpRequest, buildMcpCorsHeaders, handleMcpJsonRpc } from '@utils/mcp';

export const prerender = false;

export const OPTIONS: APIRoute = async ({ request }) => {
  return new Response(null, {
    status: 204,
    headers: buildMcpCorsHeaders(request),
  });
};

export const POST: APIRoute = async (context) => {
  const { request } = context;
  const corsHeaders = buildMcpCorsHeaders(request);

  const authRes = await authenticateMcpRequest(request, cfEnv);
  if (authRes.errorResponse || !authRes.ctx) {
    const errRes = authRes.errorResponse!;
    const mergedHeaders = new Headers(errRes.headers);
    for (const [k, v] of Object.entries(corsHeaders)) {
      mergedHeaders.set(k, v);
    }
    return new Response(errRes.body, {
      status: errRes.status,
      statusText: errRes.statusText,
      headers: mergedHeaders,
    });
  }

  let payload: any;
  try {
    const rawBody = await request.text();
    if (rawBody.length > 256 * 1024) {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload too large.' } }),
        { status: 413, headers: corsHeaders }
      );
    }
    payload = JSON.parse(rawBody);
  } catch {
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: Invalid JSON.' } }),
      { status: 400, headers: corsHeaders }
    );
  }

  const rpcRes = await handleMcpJsonRpc(payload, authRes.ctx, {
    cfEnv,
    requestContext: context,
    requestUrl: request.url,
  });

  if (rpcRes.status === 202 || rpcRes.body === null) {
    return new Response(null, { status: 202, headers: corsHeaders });
  }

  return new Response(JSON.stringify(rpcRes.body), {
    status: rpcRes.status,
    headers: corsHeaders,
  });
};

export const GET: APIRoute = async () => {
  return new Response(JSON.stringify({ error: 'Method Not Allowed: Use POST /mcp for Streamable HTTP MCP.' }), {
    status: 405,
    headers: {
      ...NO_CACHE_HEADERS,
      Allow: 'POST, OPTIONS',
    },
  });
};

export const DELETE: APIRoute = async () => {
  return new Response(JSON.stringify({ error: 'Method Not Allowed: Stateless MCP does not maintain sessions.' }), {
    status: 405,
    headers: {
      ...NO_CACHE_HEADERS,
      Allow: 'POST, OPTIONS',
    },
  });
};
