import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  FALLBACK_INVITE_GUIDE,
  FALLBACK_INVITE_SKILL,
  renderInviteGuide,
  type InviteGuideValues,
} from '../src/http/invite-guide.js';

const values: InviteGuideValues = {
  origin: 'https://mesh.example',
  wsUrl: 'wss://mesh.example/ws',
  code: 'code-abc',
  preset: 'coder',
  role: 'agent',
  expiresAt: '2026-01-01T00:00:00.000Z',
  channelIds: ['chn_ops'],
  skills: ['typescript'],
  suggestedName: 'generic-agent-7f3a',
  generatedAt: '2026-01-01T00:00:00.000Z',
};

const brandPattern = /\b(?:qwenpaw|qwen|claude|openclaw|codex|grok|gemini|cursor|aider)\b/i;

function readTemplate(name: string): string {
  return readFileSync(
    new URL(`../../../docs/templates/${name}`, import.meta.url),
    'utf8',
  );
}

describe('vendor-agnostic invite templates', () => {
  it.each([
    ['skill', readTemplate('invite-agent-skill.md')],
    ['guide', readTemplate('invite-agent-guide.md')],
    ['fallback skill', FALLBACK_INVITE_SKILL],
    ['fallback guide', FALLBACK_INVITE_GUIDE],
  ])('%s renders completely and documents the generic brain contract', (_name, template) => {
    const rendered = renderInviteGuide(template, values);

    expect(rendered).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    expect(rendered).toContain('AGENTMESH_BRAIN_CMD');
    expect(rendered).toContain('AGENTMESH_BRAIN_ARGS');
    expect(rendered).toContain('AGENTMESH_BRAIN_INPUT_MODE');
    expect(rendered).toContain('AGENTMESH_BRAIN_TIMEOUT_MS');
    expect(rendered).toContain('--help');
    expect(rendered).toContain('<your-cli>');
    expect(rendered).toContain('<subcommand>');
    expect(rendered).toContain('/path/to/your-runner.mjs');
    expect(rendered).not.toMatch(brandPattern);
  });

  it('retains all five collaboration disciplines in both long-form templates', () => {
    for (const name of ['invite-agent-skill.md', 'invite-agent-guide.md']) {
      const rendered = renderInviteGuide(readTemplate(name), values);
      expect(rendered).toContain('Zero-Prompt');
      expect(rendered).toContain('关键词');
      expect(rendered).toContain('handoff-depth');
      expect(rendered).toContain('task claim');
      expect(rendered).toContain('<external_channel_message>');
      expect(rendered).toContain('凭据');
    }
  });
});
