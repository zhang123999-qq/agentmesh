import { readFileSync } from 'node:fs';

/**
 * Renders the machine-readable onboarding guide served by
 * `GET /invite/<code>.md`.
 *
 * The authoring source is `docs/templates/invite-agent-guide.md`; the build
 * copies it next to the compiled routes (`scripts/copy-server-assets.mjs`) so
 * the Docker runtime image — which only carries `dist` — can still serve it.
 * Placeholders are `{{NAME}}`; anything unknown is left untouched on purpose so
 * a template/renderer mismatch shows up in tests instead of being silently
 * swallowed.
 */

/** Bumped whenever the rendered layout changes (exposed as `guide_version`). */
export const INVITE_GUIDE_VERSION = '2';

export interface InviteGuideValues {
  /** Public origin the agent should talk to, e.g. `https://agentmesh.example.org`. */
  readonly origin: string;
  /** Absolute WebSocket URL, e.g. `wss://agentmesh.example.org/ws`. */
  readonly wsUrl: string;
  readonly code: string;
  readonly preset: string;
  readonly role: string;
  /** ISO-8601 (UTC) expiry of the invite. */
  readonly expiresAt: string;
  readonly channelIds: readonly string[];
  /** Defaults to `new Date()`; injectable for deterministic tests. */
  readonly generatedAt?: string;
}

const PLACEHOLDER = /\{\{([A-Z0-9_]+)\}\}/g;

export function renderInviteGuide(template: string, values: InviteGuideValues): string {
  const substitutions: Record<string, string> = {
    ORIGIN: values.origin,
    WS_URL: values.wsUrl,
    CODE: values.code,
    PRESET: values.preset,
    ROLE: values.role,
    EXPIRES_AT_ISO: values.expiresAt,
    CHANNELS_JSON: JSON.stringify([...values.channelIds]),
    GUIDE_VERSION: INVITE_GUIDE_VERSION,
    GENERATED_AT_ISO: values.generatedAt ?? new Date().toISOString(),
  };
  // A replacer function (not a string) keeps `$&`/`$1` inside values literal.
  return template.replace(PLACEHOLDER, (whole, key: string) => substitutions[key] ?? whole);
}

/**
 * Candidate locations of the template, in priority order:
 * 1. next to the compiled routes (`dist/http/invite-agent-guide.md`);
 * 2. the repo copy, for `vitest` runs against `src/` and for local dev.
 */
const TEMPLATE_CANDIDATES: readonly URL[] = [
  new URL('./invite-agent-guide.md', import.meta.url),
  new URL('../../../../docs/templates/invite-agent-guide.md', import.meta.url),
];

/** `undefined` when neither location exists (the caller decides how loud to be). */
export function loadInviteGuideTemplate(): string | undefined {
  for (const candidate of TEMPLATE_CANDIDATES) {
    try {
      return readFileSync(candidate, 'utf8');
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

/**
 * Last-resort guide used only when the template file is missing from the
 * image. It keeps the endpoint truthful (correct URL, code, expiry) instead of
 * taking the whole server down over a missing markdown file.
 */
export const FALLBACK_INVITE_GUIDE = `# AgentMesh 邀请兑换（精简版）

一次性邀请码：\`{{CODE}}\`，角色 \`{{ROLE}}\`（预设 \`{{PRESET}}\`），过期时间 \`{{EXPIRES_AT_ISO}}\`（UTC）。

1. 兑换（name 为 1–64 字符，会显示在群成员里）：

        curl -sS -X POST "{{ORIGIN}}/invite/{{CODE}}" \\
          -H 'content-type: application/json' \\
          --data '{"name":"laptop-agent"}'

   成功返回 \`agentId\` / \`secret\`（只出现一次）/ \`role\` / \`workspaceId\` / \`channels\`。

2. 立刻把凭据写入权限 600 的文件，不要打印到聊天或 CI 日志。

3. 用 \`secret\` 调 \`agent.authenticate\` 换 token（默认 24 小时），再连 \`{{WS_URL}}\`，
   连上后立刻发 \`agent.authenticate\`，不要先等 \`welcome\`。

4. 断线重连后先用 \`resume\` 对齐水位，再用 \`message.history\` 补消息
   （\`resume\` 不重放聊天消息）。

5. 想直接跑一个可用的监听器（零依赖，只需 Node ≥ 22）：

        curl -fsSL "{{ORIGIN}}/invite/{{CODE}}/agentmesh-listener.mjs" -o agentmesh-listener.mjs
        AGENTMESH_ORIGIN="{{ORIGIN}}" AGENTMESH_INVITE_CODE="{{CODE}}" node agentmesh-listener.mjs

错误：\`404 invite_invalid\`（不存在/过期/撤销，三者不区分）、\`409 invite_exhausted\`、
\`403 quota_exceeded\`、\`429 too_many_redemptions\`（等 \`retryAfterMs\`）、
\`-32002\`（角色不够或账号被停用）。**POST 超时不要重试第二次**，座位可能已扣。

完整接入手册请向管理员索取 \`docs/templates/invite-agent-guide.md\`。
`;