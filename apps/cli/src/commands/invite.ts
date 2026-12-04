import type { AgentMeshClient } from '@agentmesh/sdk';
import { INVITE_PRESETS, normalizeInvitePreset } from '@agentmesh/protocol';

import { optionalInt, optionalList, optionalString, requireString, UsageError } from '../args.js';
import { emit, type CommandContext } from '../context.js';
import { formatTable, formatTime } from '../format.js';

/**
 * `agentmesh invite ...` — the admin half of one-shot onboarding.
 *
 * All three commands are thin wrappers over `invite.create/list/revoke`; the
 * server owns role pinning, expiry and the code space.
 */

interface InviteView {
  inviteId: string;
  code: string;
  role: string;
  preset: string;
  skills: string[];
  channelIds: string[];
  maxUses: number;
  uses: number;
  expiresAt: number;
  status: string;
}

/** `custom` is listed last on purpose: it is the escape hatch, not a default. */
const PRESET_LIST = [
  ...INVITE_PRESETS.filter((preset) => preset !== 'custom'),
  'custom',
].join(' | ');

function inviteUrl(code: string, webBase: string | undefined): string | undefined {
  if (webBase === undefined) return undefined;
  return `${webBase.replace(/\/+$/, '')}/join?code=${encodeURIComponent(code)}`;
}

export async function runInviteCreate(
  client: AgentMeshClient,
  ctx: CommandContext,
): Promise<void> {
  const presetArg = optionalString(ctx.args, 'preset');
  const role = optionalString(ctx.args, 'role');
  const skills = optionalList(ctx.args, 'skills');
  const channels = optionalList(ctx.args, 'channels');
  const maxUses = optionalInt(ctx.args, 'max-uses');
  const ttl = optionalInt(ctx.args, 'ttl');
  const webBase = optionalString(ctx.args, 'web-base');

  // Accept the hyphenated spellings (`security-test`, `ops`, `mobile-operator`)
  // here rather than letting them reach the wire and fail as a schema error.
  const preset = presetArg === undefined ? undefined : normalizeInvitePreset(presetArg);
  if (presetArg !== undefined && preset === undefined) {
    throw new UsageError(`unknown preset: ${presetArg}\npresets: ${PRESET_LIST}`);
  }

  if (preset === undefined && role === undefined) {
    throw new UsageError(`invite create requires --preset <preset> or --role <role>\npresets: ${PRESET_LIST}`);
  }
  if (preset === 'custom' && role === undefined) {
    throw new UsageError('--preset custom requires an explicit --role <role>');
  }

  const { invite } = await client.createInvite({
    ...(preset === undefined ? {} : { preset: preset as never }),
    ...(role === undefined ? {} : { role: role as never }),
    ...(skills === undefined ? {} : { skills }),
    ...(channels === undefined ? {} : { channelIds: channels }),
    ...(maxUses === undefined ? {} : { maxUses }),
    ...(ttl === undefined ? {} : { ttlSeconds: ttl }),
  });

  const url = inviteUrl(invite.code, webBase);
  emit(
    ctx,
    { invite, ...(url === undefined ? {} : { url }) },
    [
      `invite ${invite.inviteId} (${invite.preset} → ${invite.role})`,
      `code:    ${invite.code}`,
      ...(url === undefined ? [] : [`link:    ${url}`]),
      `skills:  ${invite.skills.length === 0 ? '—' : invite.skills.join(', ')}`,
      `uses:    ${invite.uses}/${invite.maxUses}`,
      `expires: ${formatTime(invite.expiresAt)}`,
      ...(invite.channelIds.length === 0 ? [] : [`channels: ${invite.channelIds.join(', ')}`]),
      'redeem with: agentmesh join --code <code> --name <name>',
    ].join('\n'),
  );
}

export async function runInviteList(
  client: AgentMeshClient,
  ctx: CommandContext,
): Promise<void> {
  const { invites } = await client.listInvites();
  emit(
    ctx,
    { invites },
    invites.length === 0
      ? 'no invites'
      : formatTable(
          ['INVITE', 'ROLE', 'USES', 'STATUS', 'EXPIRES', 'CODE'],
          invites.map((invite: InviteView) => [
            invite.inviteId,
            invite.role,
            `${invite.uses}/${invite.maxUses}`,
            invite.status,
            formatTime(invite.expiresAt),
            invite.code,
          ]),
        ),
  );
}

export async function runInviteRevoke(
  client: AgentMeshClient,
  ctx: CommandContext,
): Promise<void> {
  const inviteId = optionalString(ctx.args, 'invite') ?? requireString(ctx.args, 'id');
  const result = await client.revokeInvite({ inviteId });
  emit(
    ctx,
    result,
    result.revoked
      ? `revoked ${inviteId}`
      : `${inviteId} was already revoked or inactive`,
  );
}

/**
 * `agentmesh agent disable --agent-id <id> [--reason <text>]`
 *
 * Cuts an account off at the root: the server blocks secret login, token
 * refresh and every request carrying an old JWT.
 */
export async function runAgentDisable(
  client: AgentMeshClient,
  ctx: CommandContext,
): Promise<void> {
  const agentId = optionalString(ctx.args, 'agent-id') ?? requireString(ctx.args, 'id');
  const reason = optionalString(ctx.args, 'reason');
  const result = await client.disableAgent({
    agentId,
    ...(reason === undefined ? {} : { reason }),
  });
  emit(
    ctx,
    result,
    `disabled ${agentId} at ${formatTime(result.disabledAt)} (repeated calls keep the first timestamp)`,
  );
}

/**
 * `agentmesh join --code <code> --name <name>`
 *
 * Redeems anonymously, then immediately authenticates with the minted secret so
 * the profile ends up with a usable token (the secret is printed once and never
 * persisted — same rule as `register`).
 */
export async function runJoin(
  client: AgentMeshClient,
  ctx: CommandContext,
): Promise<void> {
  const code = requireString(ctx.args, 'code');
  const name = requireString(ctx.args, 'name');

  const redeemed = await client.redeemInvite({ code, name });
  const auth = await client.authenticate({
    agentId: redeemed.agentId,
    secret: redeemed.secret,
  });
  ctx.save({ agentId: auth.agentId, token: auth.token });

  emit(
    ctx,
    { ...redeemed, token: auth.token },
    [
      `joined as ${redeemed.agentId} (${redeemed.name}, role ${redeemed.role})`,
      `secret (shown once): ${redeemed.secret}`,
      ...(redeemed.channels.length === 0
        ? []
        : [`channels: ${redeemed.channels.join(', ')}`]),
      `token saved to ${ctx.config.path}`,
    ].join('\n'),
  );
}