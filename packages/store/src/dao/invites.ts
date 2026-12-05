import type { AgentMeshDatabase } from '../db.js';
import { parseJsonArrayColumn, toJsonColumn } from '../json.js';
import { DEFAULT_WORKSPACE_ID } from '../types.js';

/**
 * One-shot (or N-shot) onboarding invite.
 *
 * The `code` is the whole authority: whoever presents it may create one
 * account with exactly the `role`/`skills`/`channels` recorded here — the
 * redeeming client cannot widen any of them. `uses` is incremented under an
 * atomic conditional UPDATE, so two concurrent redemptions cannot both take
 * the last seat.
 */
export interface Invite {
  id: string;
  code: string;
  workspaceId: string;
  role: string;
  preset: string;
  skills: string[];
  channelIds: string[];
  maxUses: number;
  uses: number;
  expiresAt: number;
  createdBy: string;
  createdAt: number;
  revokedAt: number | null;
  lastRedeemedAt: number | null;
  /**
   * Name the admin suggests the redeeming agent should use, or `null` when the
   * invite leaves naming to the agent. Never enforced on `redeem` — accounts
   * still have unique names, and a suggestion that is already taken must not
   * turn into a failed redemption.
   */
  suggestedName: string | null;
}

interface InviteRow {
  id: string;
  code: string;
  workspace_id: string;
  role: string;
  preset: string;
  skills: string;
  channel_ids: string;
  max_uses: number;
  uses: number;
  expires_at: number;
  created_by: string;
  created_at: number;
  revoked_at: number | null;
  last_redeemed_at: number | null;
  suggested_name: string | null;
}

function mapInvite(row: InviteRow): Invite {
  return {
    id: row.id,
    code: row.code,
    workspaceId: row.workspace_id,
    role: row.role,
    preset: row.preset,
    skills: parseJsonArrayColumn<string>(row.skills),
    channelIds: parseJsonArrayColumn<string>(row.channel_ids),
    maxUses: row.max_uses,
    uses: row.uses,
    expiresAt: row.expires_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    revokedAt: row.revoked_at ?? null,
    lastRedeemedAt: row.last_redeemed_at ?? null,
    suggestedName: row.suggested_name ?? null,
  };
}

export interface CreateInviteInput {
  id: string;
  code: string;
  workspaceId?: string;
  role: string;
  preset?: string;
  skills?: readonly string[];
  channelIds?: readonly string[];
  maxUses?: number;
  expiresAt: number;
  createdBy: string;
  createdAt?: number;
  suggestedName?: string | null;
}

export class InvitesDao {
  constructor(private readonly db: AgentMeshDatabase) {}

  create(input: CreateInviteInput): Invite {
    const row: InviteRow = {
      id: input.id,
      code: input.code,
      workspace_id: input.workspaceId ?? DEFAULT_WORKSPACE_ID,
      role: input.role,
      preset: input.preset ?? 'custom',
      skills: toJsonColumn(input.skills ?? []),
      channel_ids: toJsonColumn(input.channelIds ?? []),
      max_uses: input.maxUses ?? 1,
      uses: 0,
      expires_at: input.expiresAt,
      created_by: input.createdBy,
      created_at: input.createdAt ?? Date.now(),
      revoked_at: null,
      last_redeemed_at: null,
      suggested_name: input.suggestedName ?? null,
    };
    this.db
      .prepare(
        `INSERT INTO invites
           (id, code, workspace_id, role, preset, skills, channel_ids, max_uses,
            uses, expires_at, created_by, created_at, revoked_at, last_redeemed_at,
            suggested_name)
         VALUES
           (@id, @code, @workspace_id, @role, @preset, @skills, @channel_ids,
            @max_uses, @uses, @expires_at, @created_by, @created_at,
            @revoked_at, @last_redeemed_at, @suggested_name)`,
      )
      .run(row);
    return mapInvite(row);
  }

  get(id: string, workspaceId: string = DEFAULT_WORKSPACE_ID): Invite | undefined {
    const row = this.db
      .prepare('SELECT * FROM invites WHERE id = ? AND workspace_id = ?')
      .get(id, workspaceId) as InviteRow | undefined;
    return row ? mapInvite(row) : undefined;
  }

  /**
   * Resolve a code regardless of workspace: the code is the authority, and an
   * anonymous redeemer does not know (and must not need) the workspace id.
   */
  findByCode(code: string): Invite | undefined {
    const row = this.db.prepare('SELECT * FROM invites WHERE code = ?').get(code) as
      | InviteRow
      | undefined;
    return row ? mapInvite(row) : undefined;
  }

  list(
    options: { workspaceId?: string; includeInactive?: boolean; limit?: number } = {},
  ): Invite[] {
    const where = ['workspace_id = ?'];
    const params: Array<string | number> = [options.workspaceId ?? DEFAULT_WORKSPACE_ID];
    if (options.includeInactive !== true) {
      where.push('revoked_at IS NULL AND expires_at > ?');
      params.push(Date.now());
    }
    let sql = `SELECT * FROM invites WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC`;
    if (options.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }
    return (this.db.prepare(sql).all(...params) as InviteRow[]).map(mapInvite);
  }

  /**
   * Take one seat atomically.
   *
   * Returns `true` only when this call consumed a use: the UPDATE is
   * conditional on the invite still being live, so the check and the
   * increment cannot be interleaved with another redeemer.
   */
  consume(id: string, at: number = Date.now()): boolean {
    const result = this.db
      .prepare(
        `UPDATE invites
            SET uses = uses + 1, last_redeemed_at = ?
          WHERE id = ?
            AND revoked_at IS NULL
            AND expires_at > ?
            AND uses < max_uses`,
      )
      .run(at, id, at);
    return result.changes > 0;
  }

  /** Revoke an invite (idempotent); returns false when already revoked/absent. */
  revoke(id: string, at: number = Date.now()): boolean {
    const result = this.db
      .prepare('UPDATE invites SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(at, id);
    return result.changes > 0;
  }

  /**
   * Physically remove one invite scoped to its workspace.
   *
   * Callers must enforce the terminal-status guard first; this DAO deliberately
   * stays a plain workspace-scoped delete so a cross-tenant id can never match.
   */
  delete(id: string, workspaceId: string = DEFAULT_WORKSPACE_ID): boolean {
    const result = this.db
      .prepare('DELETE FROM invites WHERE id = ? AND workspace_id = ?')
      .run(id, workspaceId);
    return result.changes > 0;
  }
}