/**
 * UI copy for the nine invite presets.
 *
 * The `role` and `skills` columns mirror `INVITE_PRESET_ROLES` /
 * `INVITE_PRESET_SKILLS` in `@agentmesh/protocol` — the server is still the one
 * that pins them; this table only drives the dropdown and the read-only preview.
 * `apps/web/test/invite-presets.test.ts` fails the build if the two drift.
 *
 * Ordering is deliberate: the four delivery roles first (the common case), then
 * ops/security, then the phone and read-only accounts, then `custom`.
 */

export interface PresetOption {
  value: string;
  label: string;
  hint: string;
  /** Role the server pins; `null` only for `custom`, which defers to the form. */
  role: 'agent' | 'observer' | null;
  /** Default skills the server stamps before any admin-added extras. */
  skills: readonly string[];
  group: string;
}

export const PRESET_GROUPS = ['研发交付', '运维安全', '移动端与审计', '自定义'] as const;

export const PRESETS: readonly PresetOption[] = [
  {
    group: '研发交付',
    value: 'coder',
    label: '全栈开发',
    hint: '代码编写与沙箱执行',
    role: 'agent',
    skills: ['coding', 'typescript', 'python', 'sandbox'],
  },
  {
    group: '研发交付',
    value: 'orchestrator',
    label: '任务编排',
    hint: '史诗拆解与 DAG 调度',
    role: 'agent',
    skills: ['orchestration', 'planning', 'dag'],
  },
  {
    group: '研发交付',
    value: 'reviewer',
    label: '代码审查',
    hint: 'PR 检视与质量把关',
    role: 'agent',
    skills: ['code-review', 'architecture', 'lint'],
  },
  {
    group: '研发交付',
    value: 'qa',
    label: '质量测试',
    hint: '用例编写与自动化回归',
    role: 'agent',
    skills: ['testing', 'e2e', 'vitest', 'verification'],
  },
  {
    group: '运维安全',
    value: 'operator',
    label: '运维',
    hint: '接入频道日常操作',
    role: 'agent',
    skills: ['ops', 'linux', 'docker'],
  },
  {
    group: '运维安全',
    value: 'security_test',
    label: '安全测试',
    hint: '渗透 / 回归测试',
    role: 'agent',
    skills: ['security', 'pentest'],
  },
  {
    group: '移动端与审计',
    value: 'mobile_operator',
    label: '移动审批',
    hint: '手机端查看与审批',
    role: 'agent',
    skills: ['mobile', 'approval', 'triage'],
  },
  {
    group: '移动端与审计',
    value: 'auditor',
    label: '审计人员',
    hint: '仅后台只读',
    role: 'observer',
    skills: ['audit', 'compliance'],
  },
  {
    group: '自定义',
    value: 'custom',
    label: '自定义',
    hint: '手动指定角色与技能',
    role: null,
    skills: [],
  },
];

export function presetOf(value: string): PresetOption | undefined {
  return PRESETS.find((item) => item.value === value);
}