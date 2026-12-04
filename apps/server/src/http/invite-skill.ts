import { readFileSync } from 'node:fs';

import { FALLBACK_INVITE_SKILL, renderInviteGuide, type InviteGuideValues } from './invite-guide.js';

/**
 * `GET /invite/<code>/SKILL.md` — the Agent Skills package for this invite.
 *
 * The authoring source is `docs/templates/invite-agent-skill.md`; the build
 * copies it next to the compiled routes so the Docker image (which only carries
 * `dist`) can serve it. Placeholders are shared with the main guide
 * (`renderInviteGuide`), so `{{ROLE}}`, `{{SKILLS_JSON}}`, `{{SUGGESTED_NAME}}`
 * and friends mean the same thing in both documents.
 *
 * Rendering is deliberately read-only: serving the skill package never spends a
 * seat, so a model may fetch it as many times as it likes while deciding how to
 * wire the agent up.
 */

const TEMPLATE_CANDIDATES: readonly URL[] = [
  new URL('./invite-agent-skill.md', import.meta.url),
  new URL('../../../../docs/templates/invite-agent-skill.md', import.meta.url),
];

/** `undefined` when neither location exists (the caller decides how loud to be). */
export function loadInviteSkillTemplate(): string | undefined {
  for (const candidate of TEMPLATE_CANDIDATES) {
    try {
      return readFileSync(candidate, 'utf8');
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

export function renderInviteSkill(template: string, values: InviteGuideValues): string {
  return renderInviteGuide(template, values);
}

export { FALLBACK_INVITE_SKILL };