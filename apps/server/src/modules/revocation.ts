/**
 * Token revocation RPC (US-021D).
 *
 * `agent.revokeToken` (admin-only) revokes a single issued JWT by its `jti`
 * until it expires. The caller passes the token being revoked; the server
 * derives `jti`/`exp` from it and never logs the token. The actual rejection
 * happens inside `TokenService.verify` (shared by the WS gateway and the HTTP
 * dispatcher), so a revoked token fails uniformly with `-32001`.
 *
 * Revocation also takes effect immediately on live sessions: the registry
 * notifies the WS gateway (wired in `app.ts`), which terminates every socket
 * authenticated with that token (4401 `token_revoked`). A revoked token can
 * no longer be used to open a session, and an already-open one is closed.
 */
import {
  agentRevokeTokenParamsSchema,
  JsonRpcErrorCode,
  METHODS,
  ProtocolError,
} from '@agentmesh/protocol';
import type { Logger } from 'pino';

import type { TokenRevocationRegistry } from '../auth/revocation.js';
import { WORKSPACE_ADMIN_ROLES, requireRole } from '../auth/roles.js';
import type { TokenService } from '../auth/token.js';
import type { HandlerRegistry } from '../registry.js';
import type { RefreshTokensDao } from '@agentmesh/store';

export interface RevocationModuleOptions {
  readonly tokens: TokenService;
  readonly revocations: TokenRevocationRegistry;
  readonly logger?: Logger;
  /**
   * Refresh-token store (v13). Revoking an access token must also kill the
   * ability to mint a new one, otherwise a "revoked" client refreshes five
   * minutes later and is back in business.
   */
  readonly refreshTokens?: RefreshTokensDao;
}

export function registerRevocationModule(
  registry: HandlerRegistry,
  options: RevocationModuleOptions,
): void {
  registry.registerHandler(
    METHODS.agent.revokeToken,
    async (ctx, params) => {
      requireRole(ctx, WORKSPACE_ADMIN_ROLES);
      const parsed = agentRevokeTokenParamsSchema.safeParse(params);
      if (!parsed.success) {
        throw new ProtocolError(
          JsonRpcErrorCode.InvalidParams,
          'agent.revokeToken params invalid',
          { issues: parsed.error.issues },
        );
      }

      // Verify the target token to recover its jti/exp (a revoked or expired
      // token throws -32001 here, which is the correct observable behaviour).
      const verified = await options.tokens.verify(parsed.data.targetToken);
      // US-023: an admin may only revoke tokens of their own workspace.
      if (verified.workspaceId !== ctx.workspaceId) {
        throw new ProtocolError(
          JsonRpcErrorCode.Forbidden,
          'cannot revoke a token from another workspace',
        );
      }
      const jti = verified.tokenId;
      const expiresAt = verified.expiresAt;
      if (jti === undefined || expiresAt === undefined) {
        throw new ProtocolError(
          JsonRpcErrorCode.InvalidParams,
          'token has no jti/exp to revoke',
        );
      }

      options.revocations.revoke(jti, expiresAt, verified.workspaceId);
      // Kill the account's refresh tokens too: the point of revoking a token is
      // to end that client's access, and a live refresh row would hand it a new
      // JWT within the hour. Scoped to the per-agent rows of this workspace.
      const revokedRefresh = options.refreshTokens?.revokeAllForAgent(verified.agentId) ?? 0;
      // Log jti + agentId (jti is a random opaque id, safe to log); never the token.
      options.logger?.info?.({
        agentId: verified.agentId,
        jti,
        expiresAt,
        revokedRefresh,
        msg: 'token.revoked',
      });
      return { revoked: true, jti, expiresAt };
    },
    { description: 'Revoke an issued token by jti (admin-only, US-021D)' },
  );
}
