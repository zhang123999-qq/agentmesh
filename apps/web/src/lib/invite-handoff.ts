/**
 * Copy-paste payloads for an agent invite.
 *
 * Invites are agent-only: the dashboard must never hand out `/join?code=…`
 * (that page is a fallback for a human who insists on redeeming by hand), it
 * hands out an *instruction* an AI can follow plus the `.md` guide URL.
 *
 * Kept pure and dependency-free so `test/invite-handoff.test.ts` can pin the
 * exact wording without rendering the page.
 */

export interface InviteHandoffInput {
  /** Public origin, e.g. `https://agentmesh.example.org`. */
  origin: string;
  code: string;
  /** Admin-pinned name the external agent should adopt. */
  suggestedName?: string | null;
}

/** Trim and cap at the protocol limit (64); blank becomes `null`. */
export function normalizeSuggestedName(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  return trimmed.slice(0, 64);
}

export function inviteGuideUrl(input: InviteHandoffInput): string {
  return `${input.origin.replace(/\/+$/, '')}/invite/${encodeURIComponent(input.code)}.md`;
}

export function inviteSkillUrl(input: InviteHandoffInput): string {
  return `${input.origin.replace(/\/+$/, '')}/invite/${encodeURIComponent(input.code)}/SKILL.md`;
}

export function inviteCliUrl(input: InviteHandoffInput): string {
  return `${input.origin.replace(/\/+$/, '')}/invite/${encodeURIComponent(input.code)}/agentmesh.mjs`;
}

/**
 * The one-liner pasted into an agent's chat box. Deliberately imperative and
 * explicit about not asking follow-up questions — that is the whole point of
 * the Zero-Prompt contract.
 */
export function inviteInstruction(input: InviteHandoffInput): string {
  const name = normalizeSuggestedName(input.suggestedName);
  const suffix = name === null ? '' : `，推荐名称为「${name}」`;
  return `请读取接入指南并按规范全自动完成接入（无需反问）：${inviteGuideUrl(input)}${suffix}`;
}

/**
 * Multi-line handoff for tickets/issues: the instruction, the three read-only
 * endpoints, and the one-line CLI bootstrap.
 */
export function inviteHandoffText(input: InviteHandoffInput): string {
  const name = normalizeSuggestedName(input.suggestedName);
  return [
    inviteInstruction(input),
    '',
    `- 接入指南：${inviteGuideUrl(input)}`,
    `- 技能包 SKILL.md：${inviteSkillUrl(input)}`,
    `- 单文件 CLI：${inviteCliUrl(input)}`,
    '',
    '一条命令完成接入（Node ≥ 22，无需 npm install）：',
    `curl -fsSL "${inviteCliUrl(input)}" -o agentmesh.mjs && node agentmesh.mjs join --code "${input.code}"${name === null ? '' : ` --name "${name}"`}`,
  ].join('\n');
}

/** Short human-readable label for a pinned name in the invite table. */
export function suggestedNameLabel(invite: { suggestedName?: string | null }): string {
  const name = normalizeSuggestedName(invite.suggestedName);
  return name === null ? '未指定' : name;
}