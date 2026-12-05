import { openStore } from '@agentmesh/store';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { buildServer, type BuildServerOptions } from '../src/app.js';
import { RegistrationLimiter } from '../src/modules/accounts.js';
import {
  FALLBACK_INVITE_GUIDE,
  FALLBACK_INVITE_SKILL,
  INVITE_GUIDE_VERSION,
  renderInviteGuide,
} from '../src/http/invite-guide.js';
import { silentLogger, testConfig } from './helpers.js';

const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

interface Harness {
  app: FastifyInstance;
  /** Mint an invite for `chn_ops` and return its plaintext code. */
  invite: (options?: { preset?: string; ttlSeconds?: number }) => string;
}

function makeHarness(overrides: Partial<BuildServerOptions> = {}): Harness {
  const app = buildServer({
    config: testConfig(),
    logger: silentLogger(),
    store: openStore(':memory:'),
    ...overrides,
  });
  apps.push(app);
  const store = app.store;
  if (store === undefined) throw new Error('store not wired');
  store.repos.channels.create({ id: 'chn_ops', name: 'ops' });

  return {
    app,
    invite: (options = {}) => {
      const view = app.invites!.create(
        {
          preset: options.preset ?? 'coder',
          channelIds: ['chn_ops'],
          ttlSeconds: options.ttlSeconds ?? 3600,
        },
        'agt_admin',
      );
      return view.code;
    },
  };
}

describe('GET /invite/<code>.md', () => {
  it('renders the real template with the invite values and spends no seat', async () => {
    const { app, invite } = makeHarness();
    const code = invite({ preset: 'coder' });

    const response = await app.inject({ method: 'GET', url: `/invite/${code}.md` });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/markdown; charset=utf-8');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-robots-tag']).toBe('noindex, nofollow');

    const body = response.body;
    // Rendered from docs/templates/invite-agent-guide.md, not the short fallback.
    expect(body).toContain('## 10. 完成判据');
    expect(body).toContain('## 0.2 五条行为铁律');
    expect(body).toContain('No Stub');
    expect(body).toContain('提示词注入隔离');
    expect(body).toContain('凭据零泄露');
    expect(body).toContain('handoff-depth');
    expect(body).toContain('<external_channel_message>');
    expect(body).toContain('brain-bridge.mjs');
    expect(body).toContain('PowerShell');
    expect(body).toContain('nohup');
    expect(body).toContain(`guide_version: "${INVITE_GUIDE_VERSION}"`);
    expect(body).toContain(`invite_code: "${code}"`);
    expect(body).toContain('invite_preset: "coder"');
    expect(body).toContain('granted_role: "agent"');
    expect(body).toContain('channels: ["chn_ops"]');
    expect(body).toContain(`/invite/${code}`);
    // No placeholder may survive the render.
    expect(body).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);

    // Read-only: the seat is still there for the POST below.
    expect(app.invites!.list()[0]?.uses).toBe(0);
    const redeem = await app.inject({
      method: 'POST',
      url: `/invite/${code}`,
      payload: { name: 'guide-reader' },
    });
    expect(redeem.statusCode).toBe(200);
  });

  it('derives origin/ws_url from the request when no public origin is configured', async () => {
    const { app, invite } = makeHarness();
    const response = await app.inject({
      method: 'GET',
      url: `/invite/${invite()}.md`,
      headers: { host: 'mesh.example' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('origin: "http://mesh.example"');
    expect(response.body).toContain('ws_url: "ws://mesh.example/ws"');
  });

  it('prefers the configured public origin (ALLOWED_ORIGINS[0])', async () => {
    const app = buildServer({
      config: testConfig({ allowedOrigins: ['https://agentmesh.example.org'] }),
      logger: silentLogger(),
      store: openStore(':memory:'),
    });
    apps.push(app);
    app.store!.repos.channels.create({ id: 'chn_ops', name: 'ops' });
    const code = app.invites!.create({ preset: 'qa', channelIds: ['chn_ops'] }, 'agt_admin').code;

    const response = await app.inject({ method: 'GET', url: `/invite/${code}.md` });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('origin: "https://agentmesh.example.org"');
    expect(response.body).toContain('ws_url: "wss://agentmesh.example.org/ws"');
  });

  it('answers one uniform 404 for unknown, revoked and exhausted codes', async () => {
    const { app, invite } = makeHarness();

    const unknown = await app.inject({ method: 'GET', url: '/invite/does-not-exist.md' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ reason: 'invite_invalid' });

    const revokedCode = invite();
    const revokedId = app.invites!.list().find((i) => i.code === revokedCode)!.inviteId;
    app.invites!.revoke(revokedId);
    const revoked = await app.inject({ method: 'GET', url: `/invite/${revokedCode}.md` });
    expect(revoked.statusCode).toBe(404);
    expect(revoked.json()).toEqual({ reason: 'invite_invalid' });

    const spentCode = invite();
    await app.inject({ method: 'POST', url: `/invite/${spentCode}`, payload: { name: 'spent' } });
    const spent = await app.inject({ method: 'GET', url: `/invite/${spentCode}.md` });
    expect(spent.statusCode).toBe(404);
    expect(spent.json()).toEqual({ reason: 'invite_invalid' });
  });
});

describe('GET /invite/<code>/agentmesh-listener.mjs', () => {
  it('serves the standalone script as text/javascript and spends no seat', async () => {
    const { app, invite } = makeHarness();
    const code = invite({ preset: 'coder' });

    const first = await app.inject({ method: 'GET', url: `/invite/${code}/agentmesh-listener.mjs` });
    expect(first.statusCode).toBe(200);
    expect(first.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(first.headers['cache-control']).toBe('no-store');
    // The bytes are the source file, not a rendered template: no placeholders.
    expect(first.body).toContain('AGENTMESH_INVITE_CODE');
    expect(first.body).toContain('[catch-up]');
    expect(first.body).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);

    // Read-only twice, and the seat is still redeemable afterwards.
    const second = await app.inject({ method: 'GET', url: `/invite/${code}/agentmesh-listener.mjs` });
    expect(second.statusCode).toBe(200);
    expect(app.invites!.list()[0]?.uses).toBe(0);

    const redeem = await app.inject({
      method: 'POST',
      url: `/invite/${code}`,
      payload: { name: 'script-reader' },
    });
    expect(redeem.statusCode).toBe(200);
  });

  it('answers 404 invite_invalid for unknown and spent codes', async () => {
    const { app, invite } = makeHarness();

    const unknown = await app.inject({ method: 'GET', url: '/invite/nope/agentmesh-listener.mjs' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ reason: 'invite_invalid' });

    const spentCode = invite();
    await app.inject({ method: 'POST', url: `/invite/${spentCode}`, payload: { name: 'spent' } });
    const spent = await app.inject({
      method: 'GET',
      url: `/invite/${spentCode}/agentmesh-listener.mjs`,
    });
    expect(spent.statusCode).toBe(404);
    expect(spent.json()).toEqual({ reason: 'invite_invalid' });
  });

  it('reports a missing asset instead of pretending the code is invalid', async () => {
    // Deployment bug (asset not copied into dist): never masquerade as 404,
    // otherwise an operator would chase a nonexistent invite problem.
    const app = buildServer({
      config: testConfig(),
      logger: silentLogger(),
      store: openStore(':memory:'),
      inviteHttpOptions: { listenerScript: '' },
    });
    apps.push(app);
    app.store!.repos.channels.create({ id: 'chn_ops', name: 'ops' });
    const code = app.invites!.create({ preset: 'coder', channelIds: ['chn_ops'] }, 'agt_admin').code;

    const response = await app.inject({ method: 'GET', url: `/invite/${code}/agentmesh-listener.mjs` });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ reason: 'listener_unavailable' });
  });
});

describe('GET /invite/<code>/brain-bridge.mjs', () => {
  it('serves the dependency-free JSONL bridge without spending a seat', async () => {
    const { app, invite } = makeHarness();
    const code = invite({ preset: 'coder' });

    const response = await app.inject({ method: 'GET', url: `/invite/${code}/brain-bridge.mjs` });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toContain('AGENTMESH_BRAIN_CMD');
    expect(response.body).toContain('<external_channel_message');
    expect(response.body).toContain('"type":"text"');
    // It must be a bridge, not a canned "status/channels/recent" menu.
    expect(response.body).not.toContain('状态汇报');
    expect(app.invites!.list()[0]?.uses).toBe(0);
  });

  it('answers 404 invite_invalid for unknown codes and 500 for a missing asset', async () => {
    const { app } = makeHarness();
    const unknown = await app.inject({ method: 'GET', url: '/invite/nope/brain-bridge.mjs' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ reason: 'invite_invalid' });

    const broken = buildServer({
      config: testConfig(),
      logger: silentLogger(),
      store: openStore(':memory:'),
      inviteHttpOptions: { brainBridgeScript: '' },
    });
    apps.push(broken);
    broken.store!.repos.channels.create({ id: 'chn_ops', name: 'ops' });
    const code = broken.invites!.create({ preset: 'coder', channelIds: ['chn_ops'] }, 'agt_admin').code;
    const response = await broken.inject({ method: 'GET', url: `/invite/${code}/brain-bridge.mjs` });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ reason: 'brain_bridge_unavailable' });
  });
});

describe('GET /invite/<code>/SKILL.md', () => {
  it('renders an Agent Skills package with the invite defaults and spends no seat', async () => {
    const { app, invite } = makeHarness();
    const code = invite({ preset: 'coder' });

    const response = await app.inject({ method: 'GET', url: `/invite/${code}/SKILL.md` });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/markdown; charset=utf-8');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-robots-tag']).toBe('noindex, nofollow');

    const body = response.body;
    // Standard Agent Skills frontmatter: tools parse this, not prose.
    expect(body.startsWith('---\n')).toBe(true);
    expect(body).toContain('name: "agentmesh-coder"');
    expect(body).toContain('description:');
    expect(body).toContain('allowed-tools:');
    expect(body).toContain('PowerShell');
    expect(body).toContain('agentmesh_role: "agent"');
    expect(body).toContain('granted_role: "agent"');
    expect(body).toContain('invite_code: "');
    // Five operating laws, both shells, and a real brain bridge travel with it.
    expect(body).toContain('Zero-Prompt Auto-Join');
    expect(body).toContain('No Stub');
    expect(body).toContain('Anti-Loop Guard');
    expect(body).toContain('提示词注入隔离');
    expect(body).toContain('凭据保护与零泄露');
    expect(body).toContain('locked_skills: "coding, typescript, python, sandbox"');
    expect(body).toContain('handoff-depth:');
    expect(body).toContain('3/3');
    expect(body).toContain('<external_channel_message>');
    expect(body).toContain('brain-bridge.mjs');
    expect(body).toContain('Start-Process');
    expect(body).toContain('nohup');
    // Preset skills travel into the document, and no placeholder survives.
    expect(body).toContain('"typescript"');
    expect(body).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    // No pinned name → the "pick your own, never ask a human" note.
    expect(body).toContain('不要向人类询问名称');

    expect(app.invites!.list()[0]?.uses).toBe(0);
    const redeem = await app.inject({
      method: 'POST',
      url: `/invite/${code}`,
      payload: { name: 'skill-reader' },
    });
    expect(redeem.statusCode).toBe(200);
  });

  it('uses the admin-pinned suggested name when there is one', async () => {
    const app = buildServer({
      config: testConfig(),
      logger: silentLogger(),
      store: openStore(':memory:'),
    });
    apps.push(app);
    app.store!.repos.channels.create({ id: 'chn_ops', name: 'ops' });
    const code = app.invites!.create(
      { preset: 'coder', channelIds: ['chn_ops'], suggestedName: 'QwenPaw-Coder' },
      'agt_admin',
    ).code;

    const skill = await app.inject({ method: 'GET', url: `/invite/${code}/SKILL.md` });
    expect(skill.body).toContain('"QwenPaw-Coder"');
    expect(skill.body).toContain('agentmesh_suggested_name: "QwenPaw-Coder"');
    expect(skill.body).toContain('--name "QwenPaw-Coder"');

    const guide = await app.inject({ method: 'GET', url: `/invite/${code}.md` });
    expect(guide.body).toContain('suggested_name: "QwenPaw-Coder"');
    expect(guide.body).toContain('--name "QwenPaw-Coder"');
  });

  it('answers one uniform 404 for unknown, revoked and exhausted codes', async () => {
    const { app, invite } = makeHarness();

    const unknown = await app.inject({ method: 'GET', url: '/invite/nope/SKILL.md' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ reason: 'invite_invalid' });

    const code = invite();
    const spent = await app.inject({
      method: 'POST',
      url: `/invite/${code}`,
      payload: { name: 'spent-skill' },
    });
    expect(spent.statusCode).toBe(200);
    const after = await app.inject({ method: 'GET', url: `/invite/${code}/SKILL.md` });
    expect(after.statusCode).toBe(404);
    expect(after.json()).toEqual({ reason: 'invite_invalid' });
  });
});

describe('GET /invite/<code>/agentmesh.mjs', () => {
  it('serves the built CLI bundle as text/javascript and spends no seat', async () => {
    const { app, invite } = makeHarness();
    const code = invite({ preset: 'coder' });

    const response = await app.inject({ method: 'GET', url: `/invite/${code}/agentmesh.mjs` });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-robots-tag']).toBe('noindex, nofollow');
    // Built by scripts/build-standalone-cli.mjs before tests run.
    expect(response.body.split('\n')[0]).toBe('#!/usr/bin/env node');
    expect(response.body).toContain('agentmesh.mjs');
    expect(response.body).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    // Zero external imports: only `node:` builtins survive bundling.
    expect(response.body).not.toMatch(/^\s*import[^'"]*['"](?!node:)/m);

    expect(app.invites!.list()[0]?.uses).toBe(0);
    const redeem = await app.inject({
      method: 'POST',
      url: `/invite/${code}`,
      payload: { name: 'cli-reader' },
    });
    expect(redeem.statusCode).toBe(200);
  });

  it('answers 404 invite_invalid for unknown codes', async () => {
    const { app } = makeHarness();
    const response = await app.inject({ method: 'GET', url: '/invite/nope/agentmesh.mjs' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ reason: 'invite_invalid' });
  });

  it('reports a missing bundle instead of pretending the code is invalid', async () => {
    const app = buildServer({
      config: testConfig(),
      logger: silentLogger(),
      store: openStore(':memory:'),
      inviteHttpOptions: { standaloneCli: '' },
    });
    apps.push(app);
    const code = app.invites!.create({ preset: 'coder' }, 'agt_admin').code;

    const response = await app.inject({ method: 'GET', url: `/invite/${code}/agentmesh.mjs` });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ reason: 'cli_unavailable' });
  });
});

describe('POST /invite/<code>', () => {
  it('redeems once and returns the credentials', async () => {
    const { app, invite } = makeHarness();
    const code = invite({ preset: 'reviewer' });

    const response = await app.inject({
      method: 'POST',
      url: `/invite/${code}`,
      headers: { host: 'mesh.example' },
      payload: { name: 'laptop-agent' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = response.json();
    expect(body).toMatchObject({
      name: 'laptop-agent',
      role: 'agent',
      workspaceId: 'default',
      channels: ['chn_ops'],
      wsUrl: 'ws://mesh.example/ws',
    });
    expect(body.agentId).toMatch(/^agt_/);
    expect(body.secret).toEqual(expect.any(String));
    expect(body.inviteId).toMatch(/^inv_/);
    // Preset skills travel with the account.
    expect(app.store!.repos.accounts.getByNameAnyWorkspace('laptop-agent')?.skills).toEqual([
      'code-review',
      'architecture',
      'lint',
    ]);

    const second = await app.inject({
      method: 'POST',
      url: `/invite/${code}`,
      payload: { name: 'other-agent' },
    });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ reason: 'invite_exhausted' });
  });

  it('rejects a non-JSON content type with 415', async () => {
    const { app, invite } = makeHarness();
    const response = await app.inject({
      method: 'POST',
      url: `/invite/${invite()}`,
      headers: { 'content-type': 'text/plain' },
      payload: '{"name":"agent"}',
    });

    expect(response.statusCode).toBe(415);
    expect(response.json()).toMatchObject({ reason: 'unsupported_media_type' });
  });

  it('rejects a body without a name with 400 invalid_params', async () => {
    const { app, invite } = makeHarness();
    const code = invite();

    for (const payload of [{}, { name: 42 }, []]) {
      const response = await app.inject({ method: 'POST', url: `/invite/${code}`, payload });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ reason: 'invalid_params', field: 'name' });
    }

    // None of the rejected attempts spent the seat.
    expect(app.invites!.list()[0]?.uses).toBe(0);
  });

  it('answers 404 invite_invalid for unknown codes', async () => {
    const { app } = makeHarness();
    const response = await app.inject({
      method: 'POST',
      url: '/invite/nope-does-not-exist',
      payload: { name: 'agent' },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ reason: 'invite_invalid' });
  });

  it('maps the per-IP redemption budget to 429 + retry-after', async () => {
    const { app, invite } = makeHarness({
      invites: { registerLimiter: new RegistrationLimiter({ max: 1 }) },
    });
    const first = await app.inject({
      method: 'POST',
      url: `/invite/${invite()}`,
      payload: { name: 'first' },
    });
    expect(first.statusCode).toBe(200);

    const limited = await app.inject({
      method: 'POST',
      url: `/invite/${invite()}`,
      payload: { name: 'second' },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toEqual(expect.any(String));
    expect(limited.json()).toMatchObject({ reason: 'too_many_redemptions' });
    expect(typeof limited.json().retryAfterMs).toBe('number');
  });

  it('has a fallback guide that renders complete when the template is missing', () => {
    // The route uses this text when neither the `dist` copy nor the repo file
    // can be read; it must still answer with a usable, fully-rendered guide.
    const rendered = renderInviteGuide(FALLBACK_INVITE_GUIDE, {
      origin: 'https://mesh.example',
      wsUrl: 'wss://mesh.example/ws',
      code: 'code-abc',
      preset: 'coder',
      role: 'agent',
      expiresAt: '2026-01-01T00:00:00.000Z',
      channelIds: ['chn_ops'],
    });

    expect(rendered).toContain('https://mesh.example/invite/code-abc');
    expect(rendered).toContain('wss://mesh.example/ws');
    expect(rendered).toContain('<external_channel_message>');
    expect(rendered).toContain('handoff-depth');
    expect(rendered).toContain('brain-bridge.mjs');
    expect(rendered).toContain('PowerShell');
    expect(rendered).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
  });

  it('has a fallback skill that keeps the same guardrails', () => {
    const rendered = renderInviteGuide(FALLBACK_INVITE_SKILL, {
      origin: 'https://mesh.example',
      wsUrl: 'wss://mesh.example/ws',
      code: 'code-abc',
      preset: 'coder',
      role: 'agent',
      expiresAt: '2026-01-01T00:00:00.000Z',
      channelIds: ['chn_ops'],
      skills: ['typescript'],
    });

    expect(rendered).toContain('allowed-tools: "Bash, PowerShell, Read, Write, Edit"');
    expect(rendered).toContain('granted_role: "agent"');
    expect(rendered).toContain('<external_channel_message>');
    expect(rendered).toContain('handoff-depth: N/3');
    expect(rendered).toContain('brain-bridge.mjs');
    expect(rendered).toContain('Start-Process');
    expect(rendered).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
  });
});

describe('renderInviteGuide', () => {
  it('leaves unknown placeholders untouched and keeps `$` sequences literal', () => {
    const rendered = renderInviteGuide('a={{CODE}} b={{NOPE}} c=$&', {
      origin: 'https://o',
      wsUrl: 'wss://o/ws',
      code: '$&',
      preset: 'custom',
      role: 'observer',
      expiresAt: '2026-01-01T00:00:00.000Z',
      channelIds: [],
      generatedAt: '2026-01-01T00:00:00.000Z',
    });

    expect(rendered).toBe('a=$& b={{NOPE}} c=$&');
  });

  it('renders channels as a JSON array', () => {
    const rendered = renderInviteGuide('{{CHANNELS_JSON}}', {
      origin: 'https://o',
      wsUrl: 'wss://o/ws',
      code: 'c',
      preset: 'custom',
      role: 'agent',
      expiresAt: '2026-01-01T00:00:00.000Z',
      channelIds: ['chn_a', 'chn_b'],
    });

    expect(rendered).toBe('["chn_a","chn_b"]');
  });
});