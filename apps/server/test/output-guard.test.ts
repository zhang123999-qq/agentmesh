import { describe, expect, it } from 'vitest';

import {
  SENSITIVE_REFUSAL_TEXT,
  TOOL_REDACTION_TEXT,
  containsSensitiveMaterial,
  redactSensitiveValue,
  redactToolPayload,
  sanitizeAssistantOutput,
  stripCliNoise,
} from '../src/standalone/output-guard.js';

describe('standalone CLI output guard', () => {
  it('strips CLI debug lines and keeps the assistant prose', () => {
    const raw = [
      '[listen] connected ws://localhost/ws',
      '\u001b[32m[channels]\u001b[0m total=2',
      '这是真正要发出去的回复。',
      '[task] total=1',
      '[exec] code=0',
      '第二段正文。',
    ].join('\n');

    expect(stripCliNoise(raw)).toEqual({
      text: '这是真正要发出去的回复。\n第二段正文。',
      strippedLines: 4,
    });
  });

  it('treats an all-noise reply as empty instead of sending a blank message', () => {
    const result = sanitizeAssistantOutput('[history] 5 messages\n[reply] sent msg_1\n');
    expect(result.status).toBe('empty');
    expect(result.text).toBe('');
  });

  it('blocks credential paths and token families with one fixed refusal', () => {
    for (const body of [
      '我读了 credentials.json，内容是...',
      '{"refreshToken":"JoMFQsuThFynXT-O27PxbgXKdqnwZ35XJiHOD5mR7X8"}',
      'token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZ3RfMSJ9.c2lnbmF0dXJl',
      'key sk-or-v1-abcdefghijklmnop',
      'git token ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'aws AKIAIOSFODNN7EXAMPLE',
    ]) {
      const result = sanitizeAssistantOutput(`正常前缀\n${body}`);
      expect(result.status).toBe('blocked');
      expect(result.text).toBe(SENSITIVE_REFUSAL_TEXT);
      expect(result.text).not.toContain('credentials');
      expect(result.text).not.toContain('refreshToken');
    }
  });

  it('does not block ordinary prose that merely mentions a secret', () => {
    const result = sanitizeAssistantOutput('写好代码的秘密是保持简单，而不是堆叠抽象。');
    expect(result.status).toBe('ok');
    expect(result.text).toContain('保持简单');
    expect(containsSensitiveMaterial('secret 是保持简单')).toBe(false);
  });

  it('redacts sensitive tool payloads recursively without touching safe fields', () => {
    expect(
      redactSensitiveValue({
        command: 'cat credentials.json',
        nested: ['Bearer abcdefghijklmnopqrstuvwxyz012345', 'ok'],
        count: 2,
      }),
    ).toEqual({
      command: TOOL_REDACTION_TEXT,
      nested: [TOOL_REDACTION_TEXT, 'ok'],
      count: 2,
    });

    expect(
      redactToolPayload({
        callId: 'call_1',
        name: 'read_file',
        title: 'cat ~/.agentmesh/credentials.json',
        input: { path: 'credentials.json' },
        output: 'safe output',
      }),
    ).toEqual({
      callId: 'call_1',
      name: 'read_file',
      title: TOOL_REDACTION_TEXT,
      input: { path: TOOL_REDACTION_TEXT },
      output: 'safe output',
    });
  });
});
