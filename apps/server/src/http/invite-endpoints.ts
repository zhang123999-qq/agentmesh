import { JsonRpcErrorCode, ProtocolError, type InviteView } from '@agentmesh/protocol';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Logger } from 'pino';

import type { InvitesService } from '../modules/invites.js';
import {
  FALLBACK_INVITE_GUIDE,
  loadInviteGuideTemplate,
  renderInviteGuide,
  type InviteGuideValues,
} from './invite-guide.js';
import { loadStandaloneCli } from './invite-cli.js';
import { loadBrainBridgeScript } from './invite-brain-bridge.js';
import { loadListenerScript } from './invite-listener.js';
import {
  FALLBACK_INVITE_SKILL,
  loadInviteSkillTemplate,
  renderInviteSkill,
} from './invite-skill.js';

/**
 * Self-service invite endpoints, meant to sit behind the `/invite/` proxy rule.
 *
 * Invites are **agent-only** since v15: a human logs in with `Agent ID + Secret`
 * on the web/APK, and an invite exists solely to let an external AI bootstrap
 * itself. Everything an agent needs is therefore served from here, read-only:
 *
 * - `GET  /invite/<code>.md` — the zero-prompt onboarding guide.
 * - `GET  /invite/<code>/SKILL.md` — the Agent Skills package (YAML frontmatter
 *   + role/skills/协作规范) to drop into `skills/agentmesh/SKILL.md`.
 * - `GET  /invite/<code>/agentmesh.mjs` — the single-file CLI (join / listen /
 *   send / channels / history / task …), no `node_modules` needed.
 * - `GET  /invite/<code>/agentmesh-listener.mjs` — legacy listener, kept as a
 *   working alias so links already handed out keep functioning.
 * - `GET  /invite/<code>/brain-bridge.mjs` — standard cross-platform stdin ->
 *   headless AI command -> JSONL bridge for `listen --exec`.
 * - `POST /invite/<code>` — atomic redemption (`application/json`), the only
 *   route that spends a seat.
 *
 * The GETs use `invites.peek()`: unknown / expired / revoked / exhausted
 * codes all answer one uniform `404 {"reason":"invite_invalid"}` and every
 * response is `no-store` + `noindex`.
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
  /** Test seam: serve this brain bridge instead of reading it from disk. */
  readonly brainBridgeScript?: string;
  /** Test seam: render this SKILL.md template instead of reading it from disk. */
  readonly skillTemplate?: string;
  /** Test seam: serve this CLI bundle instead of reading the build artifact. */
  readonly standaloneCli?: string;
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
  const skillTemplate = options.skillTemplate ?? loadInviteSkillTemplate() ?? FALLBACK_INVITE_SKILL;

  /** Everything both markdown documents need; one source of truth per request. */
  const guideValues = (
    request: FastifyRequest,
    code: string,
    invite: InviteView,
  ): InviteGuideValues => {
    const { origin, wsUrl } = resolveEndpoints(request, options.wsPath, options.publicOrigin);
    return {
      origin,
      wsUrl,
      code,
      preset: invite.preset,
      role: invite.role,
      expiresAt: new Date(invite.expiresAt).toISOString(),
      channelIds: invite.channelIds,
      skills: invite.skills,
      suggestedName: invite.suggestedName,
    };
  };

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

    const markdown = renderInviteGuide(guideTemplate, guideValues(request, code, invite));

    reply.header('content-type', 'text/markdown; charset=utf-8');
    return reply.code(200).send(markdown);
  });

  app.get('/invite/:code/SKILL.md', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('x-robots-tag', 'noindex, nofollow');

    const code = readCode(request.params);
    const invite = code === undefined ? undefined : options.invites.peek(code);
    if (code === undefined || invite === undefined) {
      return reply.code(404).send({ reason: 'invite_invalid' });
    }

    const markdown = renderInviteSkill(skillTemplate, guideValues(request, code, invite));
    reply.header('content-type', 'text/markdown; charset=utf-8');
    return reply.code(200).send(markdown);
  });

  app.get('/invite/:code/agentmesh.mjs', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('x-robots-tag', 'noindex, nofollow');

    const code = readCode(request.params);
    // Only a spendable seat may fetch the tool, same rule as the guide.
    if (code === undefined || options.invites.peek(code) === undefined) {
      return reply.code(404).send({ reason: 'invite_invalid' });
    }

    const script = options.standaloneCli ?? loadStandaloneCli();
    if (script === undefined || script.length === 0) {
      options.logger?.error({
        msg: 'invite.cli.script_missing',
        hint: 'run `node scripts/build-standalone-cli.mjs`; expects dist/http/agentmesh-cli.mjs',
      });
      return reply.code(500).send({ reason: 'cli_unavailable' });
    }

    reply.header('content-type', 'text/javascript; charset=utf-8');
    return reply.code(200).send(script);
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

  app.get('/invite/:code/brain-bridge.mjs', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('x-robots-tag', 'noindex, nofollow');

    const code = readCode(request.params);
    if (code === undefined || options.invites.peek(code) === undefined) {
      return reply.code(404).send({ reason: 'invite_invalid' });
    }

    const script = options.brainBridgeScript ?? loadBrainBridgeScript();
    if (script === undefined || script.length === 0) {
      options.logger?.error({
        msg: 'invite.brain_bridge.script_missing',
        hint: 'expected apps/server/assets/brain-bridge.mjs copied into dist/http',
      });
      return reply.code(500).send({ reason: 'brain_bridge_unavailable' });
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