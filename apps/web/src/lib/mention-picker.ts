/**
 * Pure helpers behind the `@` mention picker.
 *
 * Kept free of React so the filtering, ranking and insertion rules can be unit
 * tested directly (and reused by both `/chat` and `/dashboard/channels`).
 */

export interface MentionDirectoryAccount {
  agentId: string;
  name: string;
  role: string;
  skills: readonly string[];
  disabledAt?: number | null;
}

export interface MentionQuery {
  /** Index of the `@` that opened the picker. */
  start: number;
  /** Text typed between `@` and the caret. */
  query: string;
}

export interface MentionCandidate {
  agentId: string;
  name: string;
  role: string;
  skills: string[];
  online: boolean;
  member: boolean;
}

export interface MentionCandidateInput {
  accounts: readonly MentionDirectoryAccount[];
  memberIds: readonly string[];
  onlineAgentIds: readonly string[];
  selfId: string | null;
  query: string;
  limit?: number;
}

export const DEFAULT_MENTION_LIMIT = 8;

/**
 * Finds the mention token that the caret currently sits in.
 *
 * Triggers only when `@` starts a word (so `foo@bar.com` does not open the
 * picker) and closes as soon as whitespace is typed after it.
 */
export function findMentionQuery(text: string, caret: number): MentionQuery | null {
  const clamped = Math.max(0, Math.min(caret, text.length));
  const beforeCaret = text.slice(0, clamped);
  const start = beforeCaret.lastIndexOf('@');
  if (start === -1) {
    return null;
  }
  const query = beforeCaret.slice(start + 1);
  if (/[\s@]/.test(query)) {
    return null;
  }
  const previous = start === 0 ? '' : (beforeCaret[start - 1] ?? '');
  if (previous !== '' && !/\s/.test(previous)) {
    return null;
  }
  return { start, query };
}

/**
 * Filters disabled/self accounts, matches the query against name, role, skills
 * and id, then ranks: in-channel + online → in-channel offline → online
 * elsewhere → everything else. Ties break on name so the order is stable.
 */
export function buildMentionCandidates(input: MentionCandidateInput): MentionCandidate[] {
  const memberIds = new Set(input.memberIds);
  const onlineIds = new Set(input.onlineAgentIds);
  const query = input.query.trim().toLowerCase();
  const limit = input.limit ?? DEFAULT_MENTION_LIMIT;

  const candidates: Array<MentionCandidate & { rank: number }> = [];
  for (const account of input.accounts) {
    if (account.agentId === input.selfId || account.disabledAt !== undefined && account.disabledAt !== null) {
      continue;
    }
    const online = onlineIds.has(account.agentId);
    const member = memberIds.has(account.agentId);
    if (query !== '' && !matches(account, query)) {
      continue;
    }
    const rank = member && online ? 0 : member ? 1 : online ? 2 : 3;
    candidates.push({
      agentId: account.agentId,
      name: account.name,
      role: account.role,
      skills: [...account.skills],
      online,
      member,
      rank,
    });
  }

  candidates.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.name.localeCompare(b.name, 'zh-Hans-CN', { sensitivity: 'base' }) ||
      a.agentId.localeCompare(b.agentId),
  );

  return candidates.slice(0, limit).map(({ rank: _rank, ...candidate }) => candidate);
}

function matches(account: MentionDirectoryAccount, query: string): boolean {
  return (
    account.name.toLowerCase().includes(query) ||
    account.role.toLowerCase().includes(query) ||
    account.agentId.toLowerCase().includes(query) ||
    account.skills.some((skill) => skill.toLowerCase().includes(query))
  );
}

/**
 * Replaces the `@query` token with `@name ` (trailing space included) and
 * returns the caret position right after the space.
 */
export function applyMention(
  text: string,
  query: MentionQuery,
  name: string,
): { value: string; caret: number } {
  const insert = `@${name} `;
  const end = query.start + 1 + query.query.length;
  const value = `${text.slice(0, query.start)}${insert}${text.slice(end)}`;
  return { value, caret: query.start + insert.length };
}