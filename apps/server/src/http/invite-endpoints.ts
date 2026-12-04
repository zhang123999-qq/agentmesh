import { JsonRpcErrorCode, ProtocolError } from '@agentmesh/protocol';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Logger } from 'pino';

import type { InvitesService } from '../modules/invites.js';
import { FALLBACK_INVITE_GUIDE, loadInviteGuideTemplate, renderInviteGuide } from './invite-guide.js';
import { loadListenerScript } from './invite-listener.js';

/**
 * P3 self-service invite endpoints, meant to sit behind the `/invite/` proxy
 * rule:
 *
 * - `GET  /invite/<code>.md` — read-only, never spends a seat; returns the
 *   rendering of `docs/templates/invite-agent-guide.md` for that code.
 * - `GET  /invite/<code>/agentmesh-listener.mjs` — read-only, never spends a
 *   seat; returns the zero-dependency listener script as `text/javascript`, so
 *   an agent can `curl` it and run it without cloning the repo.
 * - `POST /invite/<code>`    — atomic redemption (`application/json` only),
 *   returns the credentials once, exactly like `invite.redeem` over WS.
 *
 * The routes exist so an agent holding nothing but a URL can bootstrap itself
 * with `curl`; the JSON-RPC path stays available and shares the same seat.
 */
export interface InviteHttpOptions {
  readonly invites: InvitesService;
  /** WS path from config (`/ws` by default) — used to build `ws_url`. */
  readonly wsPath: string;
  /**
   * Canonical public origin, e.g. `https://agentmesh.example.org`. Production
   * wires `ALLOWED_ORIGINS[0]`; when absent the request's forwarded headers are
   * used, which is fine for local/dev but wrong behind a TLS proxy that does
   * not forward them.
   */
  readonly publicOrigin?: string;
  readonly logger?: Logger;
  /** Test seam: render this template instead of reading it from disk. */
  readonly guideTemplate?: string;
  /** Test seam: serve this script instead of reading it from disk. */
  readonly listenerScript?: string;
}

/** Invite codes are base64url (18 random bytes); anything else cannot exist. */
const CODE_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

interface Endpoints {
  readonly origin: string;
  readonly wsUrl: string;
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined) return undefined;
  const trimmed = raw.split(',')[0]?.trim() ?? '';
  return trimmed.length === 0 ? undefined : trimmed;
}

function resolveEndpoints(
  request: FastifyRequest,
  wsPath: string,
  publicOrigin: string | undefined,
): Endpoints {
  let origin = publicOrigin;
  if (origin === undefined) {
    const proto = firstHeaderValue(request.headers['x-forwarded-proto']) ?? request.protocol;
    const host =
      firstHeaderValue(request.headers['x-forwarded-host']) ??
      firstHeaderValue(request.headers.host) ??
      request.hostname;
    origin = `${proto}://${host}`;
  }
  const wsScheme = origin.startsWith('https://') ? 'wss' : 'ws';
  return { origin, wsUrl: `${wsScheme}://${origin.replace(/^https?:\/\//, '')}${wsPath}` };
}

function readCode(params: unknown): string | undefined {
  if (typeof params !== 'object' || params === null) return undefined;
  const code = (params as { code?: unknown }).code;
  if (typeof code !== 'string') return undefined;
  const trimmed = code.trim();
  return CODE_PATTERN.test(trimmed) ? trimmed : undefined;
}

function readName(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const name = (body as { name?: unknown }).name;
  return typeof name === 'string' ? name : undefined;
}

function normalizeContentType(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  return raw.split(';')[0]?.trim().toLowerCase();
}

/** Protocol error codes → the HTTP status table in the guide (section 7). */
function statusFor(error: ProtocolError): number {
  switch (error.code) {
    case JsonRpcErrorCode.NotFound:
      return 404; // invite_invalid: missing / expired / revoked, deliberately merged
    case JsonRpcErrorCode.InvalidState:
      return 409; // invite_exhausted
    case JsonRpcErrorCode.QuotaExceeded:
      return 403; // quota_exceeded
    case JsonRpcErrorCode.Forbidden:
      return 403;
    case JsonRpcErrorCode.InvalidParams:
      return 400;
    case JsonRpcErrorCode.RateLimited:
      return 429;
    default:
      return 500;
  }
}

interface ErrorData {
  readonly reason?: unknown;
  readonly retryAfterMs?: unknown;
  readonly field?: unknown;
}

function errorBody(error: ProtocolError): Record<string, unknown> {
  const data = (typeof error.data === 'object' && error.data !== null ? error.data : {}) as ErrorData;
  const body: Record<string, unknown> = {
    reason: typeof data.reason === 'string' ? data.reason : `rpc_${String(error.code)}`,
  };
  if (typeof data.field === 'string') body['field'] = data.field;
  if (typeof data.retryAfterMs === 'number') body['retryAfterMs'] = data.retryAfterMs;
  // Only surface a message we wrote ourselves; unexpected errors stay opaque.
  if (statusFor(error) < 500) body['message'] = error.message;
  return body;
}

function sendProtocolError(reply: FastifyReply, error: ProtocolError): FastifyReply {
  const status = statusFor(error);
  const body = errorBody(error);
  if (typeof body['retryAfterMs'] === 'number') {
    reply.header('retry-after', String(Math.max(1, Math.ceil(body['retryAfterMs'] / 1000))));
  }
  reply.header('cache-control', 'no-store');
  return reply.code(status).send(body);
}

export function registerInviteHttpRoutes(
  app: FastifyInstance,
  options: InviteHttpOptions,
): void {
  const template = options.guideTemplate ?? loadInviteGuideTemplate();
  if (template === undefined) {
    options.logger?.warn({
      msg: 'invite.guide.template_missing',
      hint: 'falling back to the built-in short guide; check scripts/copy-server-assets.mjs',
    });
  }
  const guideTemplate = template ?? FALLBACK_INVITE_GUIDE;

  app.get('/invite/:code.md', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('x-robots-tag', 'noindex, nofollow');

    const code = readCode(request.params);
    const invite = code === undefined ? undefined : options.invites.peek(code);
    if (code === undefined || invite === undefined) {
      // Uniform answer for unknown / expired / revoked / exhausted codes: the
      // document is only useful while the seat can still be spent.
      return reply.code(404).send({ reason: 'invite_invalid' });
    }

    const { origin, wsUrl } = resolveEndpoints(request, options.wsPath, options.publicOrigin);
    const markdown = renderInviteGuide(guideTemplate, {
      origin,
      wsUrl,
      code,
      preset: invite.preset,
      role: invite.role,
      expiresAt: new Date(invite.expiresAt).toISOString(),
      channelIds: invite.channelIds,
    });

    reply.header('content-type', 'text/markdown; charset=utf-8');
    return reply.code(200).send(markdown);
  });

  app.get('/invite/:code/agentmesh-listener.mjs', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('x-robots-tag', 'noindex, nofollow');

    const code = readCode(request.params);
    // Same uniform 404 as the guide: only a spendable seat may fetch the script.
    if (code === undefined || options.invites.peek(code) === undefined) {
      return reply.code(404).send({ reason: 'invite_invalid' });
    }

    const script = options.listenerScript ?? loadListenerScript();
    if (script === undefined || script.length === 0) {
      options.logger?.error({
        msg: 'invite.listener.script_missing',
        hint: 'expected apps/server/assets/agentmesh-listener.mjs copied into dist/http',
      });
      return reply.code(500).send({ reason: 'listener_unavailable' });
    }

    reply.header('content-type', 'text/javascript; charset=utf-8');
    return reply.code(200).send(script);
  });

  app.post('/invite/:code', async (request, reply) => {
    reply.header('cache-control', 'no-store');

    // Without this the body could arrive as a string and `name` would silently
    // be missing; an explicit 415 keeps the failure diagnosable.
    if (normalizeContentType(request.headers['content-type']) !== 'application/json') {
      return reply
        .code(415)
        .send({ reason: 'unsupported_media_type', expected: 'application/json' });
    }

    const code = readCode(request.params);
    if (code === undefined) return reply.code(404).send({ reason: 'invite_invalid' });

    const name = readName(request.body);
    if (name === undefined) {
      return reply.code(400).send({ reason: 'invalid_params', field: 'name' });
    }

    try {
      const result = options.invites.redeem({ code, name }, { remoteAddress: request.ip });
      const { wsUrl } = resolveEndpoints(request, options.wsPath, options.publicOrigin);
      // `cache-control: no-store` above matters most here: the body holds the
      // only copy of the secret.
      return reply.code(200).send({ ...result, wsUrl });
    } catch (error) {
      if (error instanceof ProtocolError) return sendProtocolError(reply, error);
      options.logger?.error({ msg: 'invite.redeem.http_failed', err: error });
      return reply.code(500).send({ reason: 'internal_error' });
    }
  });
}