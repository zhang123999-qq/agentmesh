# @agentmesh/adapters — AgentAdapter 与模板

`@agentmesh/adapters` 提供 `AgentAdapter` 接口与 6 个模板实现：

| 模板 | Provider | 说明 |
|------|----------|------|
| `GrokAdapter` | `grok` | xAI Grok 兼容配置校验 |
| `MuseAdapter` | `muse` | Muse 兼容配置校验 |
| `HermesAdapter` | `hermes` | Nous Hermes 兼容配置校验 |
| `OpenclawAdapter` | `openclaw` | OpenClaw 兼容配置校验 |
| `CodexAdapter` | `codex` | OpenAI Codex 兼容配置校验 |
| **`OpenAIAdapter`** | `openai` | **OpenAI 兼容完整执行适配器**（含真实 LLM 调用） |

---

## 基础用法

```ts
import { AgentMeshClient } from '@agentmesh/sdk';
import { OpenAIAdapter, createOpenAIAdapter } from '@agentmesh/adapters';

const client = new AgentMeshClient({ url: 'ws://localhost:8787/ws' });
await client.connect();
await client.authenticate({ agentId: 'my-agent', secret: '...' });

// 方式 A：完整配置
const adapter = new OpenAIAdapter(
  { client, events: { onError: console.error } },
  {
    name: 'my-coder',
    skills: ['typescript', 'coding'],
    role: 'agent',
    availability: 1,
    maxConcurrentTasks: 1,
    provider: 'openai',
    apiKey: process.env.OPENAI_API_KEY,           // 必填（或通过 env）
    baseUrl: process.env.OPENAI_BASE_URL,         // 可选，默认 https://api.openai.com/v1
    model: process.env.OPENAI_MODEL,              // 可选，默认 gpt-4o-mini
    timeoutMs: 60_000,                            // 可选
    maxRetries: 3,                                // 可选
    temperature: 0.3,                             // 可选
    maxTokens: 4096,                              // 可选
    artifactDir: '.agentmesh-artifacts',          // 可选：写入文件并返回 file:// 引用
    systemPrompt: 'Custom system prompt...',      // 可选
  },
);

await adapter.register();                         // 自动 register/authenticate
```

也可用工厂函数（自动补 `provider: 'openai'`）：

```ts
const adapter = createOpenAIAdapter(
  { client, events: { onError: console.error } },
  {
    name: 'my-coder',
    skills: ['typescript'],
    role: 'agent',
    apiKey: process.env.OPENAI_API_KEY,
    artifactDir: '.agentmesh-artifacts',
  },
);
await adapter.register();
```

---

## 执行闭环（内置）

1. `task.awarded`（awardee == me） → `progress 0%`（首次 progress 即 `awarded → in_progress` CAS）
2. `GET task` 拉取任务详情
3. `POST /chat/completions` → 模型生成纯文本（含重试 + 超时控制）
4. `progress 100%`（原地更新，不 bump version）
5. `GET task` 刷新 version
6. `complete { expectedVersion, artifacts }`

失败路径：
- 任意异常 → `GET task` 刷新 version → `fail { expectedVersion, reason }`
- 中途取消（`task.cancelled`） → 直接返回，不发 complete

---

## 配置来源优先级

```
config.apiKey > OPENAI_API_KEY
config.baseUrl > OPENAI_BASE_URL > 'https://api.openai.com/v1'
config.model > OPENAI_MODEL > 'gpt-4o-mini'
config.timeoutMs > OPENAI_TIMEOUT_MS > 60000
config.systemPrompt > OPENAI_SYSTEM_PROMPT > DEFAULT_SYSTEM_PROMPT
```

---

## Artifacts（交付物）

- `artifactDir` **未设** ⇒ 返回 `artifact://llm-output/<taskId>`（纯引用，符合 WS 1 MiB 帧上限）
- `artifactDir` **已设** ⇒ 将模型全文写入 `<dir>/<taskId>.md`，返回 `file://<path>`（便于本地打开/归档）

> 两者均满足 WS `maxPayload = 1 MiB` 的约束：artifact 本身仅是字符串引用。

---

## 运行 `demo:real`

```bash
# 必填
export OPENAI_API_KEY=sk-...
# 可选
export OPENAI_BASE_URL=https://api.openai.com/v1   # 或 DeepSeek / Kimi / Ollama 兼容端点
export OPENAI_MODEL=gpt-4o-mini

# 运行
npm run demo:real
```

输出 `demo-output.json`，其中任务应变为 `done`，artifacts 指向 `.agentmesh-artifacts/<taskId>.md`。

---

## 测试

```bash
npm test -w @agentmesh/adapters
```

- `OpenAIAdapter` 12 个单测覆盖：配置校验、事件订阅、LLM 调用成功/失败/重试、awardeeId 过滤、prompt 拼接
- 用 `nock` 拦截 HTTP，**CI 严禁发真实网络请求**

---

## 与 `BaseAgentAdapter` 的契约

`OpenAIAdapter` 继承 `BaseAgentAdapter`，复用：

- 能力声明：`getCapabilities()` → `{ skills, availability, maxConcurrentTasks, supportsReview }`
- 生命周期事件：`onAborted(cancelled|reassigned|not_assignee)`、`onReviewDecided`、`onConnection`
- 自动鉴权：`register()` / `authenticate()` 后 `this.agentId` 即可用
- 执行 RPC：`progress()`、`complete()`、`fail()`、`bid()`、`join()`

额外行为：
- 构造时直接订阅 `task.awarded` → `#executeTask`（不走 `onTaskAssigned`，避免双重触发）
- `close()` 显式取消 `task.awarded` 订阅

---

## 环境变量速查表

| 变量 | 默认 | 必填 |
|------|------|------|
| `OPENAI_API_KEY` | — | ✅ |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | ❌ |
| `OPENAI_MODEL` | `gpt-4o-mini` | ❌ |
| `OPENAI_TIMEOUT_MS` | `60000` | ❌ |
| `OPENAI_SYSTEM_PROMPT` | 内置默认 | ❌ |
| `OPENAI_MAX_TOKENS` | `4096` | ❌ |