import { withTransaction, type AgentMeshDatabase } from '../db.js';
import { DEFAULT_WORKSPACE_ID } from '../types.js';

/**
 * Long-lived refresh credential for one agent account.
 *
 * Only the SHA-256 of the token is stored (`token_hash`), so a database leak
 * does not hand out usable refresh tokens — the same reasoning as account
 * secrets. A row is single-use: `rotate()` stamps `rotated_at` on the old row
 * and inserts the new one in one transaction, so a replayed token finds a
 * non-null `rotated_at` and is rejected (anti-replay).
 */
export interface RefreshTokenRow {
  tokenHash: string;
  agentId: string;
  workspaceId: string;
  createdAt: number;
  expiresAt: number;
  rotatedAt: number | null;
  revokedAt: number | null;
}

interface RawRow {
  token_hash: string;
  agent_id: string;
  workspace_id: string;
  created_at: number;
  expires_at: number;
  rotated_at: number | null;
  revoked_at: number | null;
}

function mapRow(row: RawRow): RefreshTokenRow {
  return {
    tokenHash: row.token_hash,
    agentId: row.agent_id,
    workspaceId: row.workspace_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    rotatedAt: row.rotated_at ?? null,
    revokedAt: row.revoked_at ?? null,
  };
}

export interface CreateRefreshTokenInput {
  tokenHash: string;
  agentId: string;
  workspaceId?: string;
  expiresAt: number;
  createdAt?: number;
}

/**
 * Timestamps come in as **epoch milliseconds** (the rest of the schema's
 * convention), while `expires_at` is stored in **epoch seconds** (it mirrors a
 * JWT `exp`). {@link toSeconds} is the single place that bridges the two; every
 * comparison below goes through it so a unit slip cannot silently disable
 * expiry checks.
 */
function toSeconds(atMs: number): number {
  return Math.floor(atMs / 1000);
}

export class RefreshTokensDao {
  constructor(private readonly db: AgentMeshDatabase) {}

  create(input: CreateRefreshTokenInput): RefreshTokenRow {
    const row: RawRow = {
      token_hash: input.tokenHash,
      agent_id: input.agentId,
      workspace_id: input.workspaceId ?? DEFAULT_WORKSPACE_ID,
      created_at: input.createdAt ?? Date.now(),
      expires_at: input.expiresAt,
      rotated_at: null,
      revoked_at: null,
    };
    this.db
      .prepare(
        `INSERT INTO refresh_tokens
           (token_hash, agent_id, workspace_id, created_at, expires_at, rotated_at, revoked_at)
         VALUES
           (@token_hash, @agent_id, @workspace_id, @created_at, @expires_at, @rotated_at, @revoked_at)`,
      )
      .run(row);
    return mapRow(row);
  }

  findByHash(tokenHash: string): RefreshTokenRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM refresh_tokens WHERE token_hash = ?')
      .get(tokenHash) as RawRow | undefined;
    return row ? mapRow(row) : undefined;
  }

  /**
   * Consume `tokenHash` and issue `next` in one transaction.
   *
   * Returns `false` when the old row is not spendable (unknown, rotated,
   * revoked or expired) — the caller must not create the new row in that case.
   */
  rotate(tokenHash: string, next: CreateRefreshTokenInput, at: number = Date.now()): boolean {
    return withTransaction(this.db, () => {
      const consumed = this.db
        .prepare(
          `UPDATE refresh_tokens
              SET rotated_at = ?
            WHERE token_hash = ?
              AND rotated_at IS NULL
              AND revoked_at IS NULL
              AND expires_at > ?`,
        )
        .run(at, tokenHash, toSeconds(at));
      if (consumed.changes === 0) return false;
      this.create({ ...next, createdAt: at });
      return true;
    });
  }

  /** Revoke every live token of an account (account disabled, or tokens revoked). */
  revokeAllForAgent(agentId: string, at: number = Date.now()): number {
    const result = this.db
      .prepare(
        `UPDATE refresh_tokens
            SET revoked_at = ?
          WHERE agent_id = ?
            AND revoked_at IS NULL`,
      )
      .run(at, agentId);
    return result.changes;
  }

  countActive(agentId: string, at: number = Date.now()): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM refresh_tokens
          WHERE agent_id = ?
            AND revoked_at IS NULL
            AND rotated_at IS NULL
            AND expires_at > ?`,
      )
      .get(agentId, toSeconds(at)) as { n: number };
    return row.n;
  }

  /** Remove every refresh row of an account (physical account deletion). */
  deleteAllForAgent(agentId: string, workspaceId: string = DEFAULT_WORKSPACE_ID): number {
    const result = this.db
      .prepare('DELETE FROM refresh_tokens WHERE agent_id = ? AND workspace_id = ?')
      .run(agentId, workspaceId);
    return result.changes;
  }

  /** Drop rows that can never be spent again (expired and not already pruned). */
  pruneExpired(now: number = Date.now()): number {
    const result = this.db
      .prepare('DELETE FROM refresh_tokens WHERE expires_at <= ?')
      .run(toSeconds(now));
    return result.changes;
  }
}