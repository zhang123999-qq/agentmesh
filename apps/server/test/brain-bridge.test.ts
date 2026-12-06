import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'agentmesh-brain-bridge-'));

const argvRunner = join(dir, 'argv-runner.mjs');
writeFileSync(
  argvRunner,
  [
    "const payload = process.argv.slice(2);",
    "process.stdout.write('[channels] should-be-filtered\\n');",
    "process.stdout.write(JSON.stringify({ type: 'text', text: JSON.stringify(payload) + '\\n' }));",
  ].join('\n'),
);

const stdinRunner = join(dir, 'stdin-runner.mjs');
writeFileSync(
  stdinRunner,
  [
    "import { readFileSync } from 'node:fs';",
    "const stdin = readFileSync(0, 'utf8');",
    "process.stdout.write(JSON.stringify({ type: 'text', text: JSON.stringify({ argv: process.argv.slice(2), stdin }) + '\\n' }));",
  ].join('\n'),
);

const failureRunner = join(dir, 'failure-runner.mjs');
writeFileSync(
  failureRunner,
  [
    "process.stdout.write('partial answer that must be discarded\\n');",
    "process.stderr.write('host debug line\\n');",
    'process.exit(7);',
  ].join('\n'),
);

const timeoutRunner = join(dir, 'timeout-runner.mjs');
writeFileSync(
  timeoutRunner,
  ["setTimeout(() => process.stdout.write('too late\\n'), 5000);"].join('\n'),
);

const noiseRunner = join(dir, 'noise-runner.mjs');
writeFileSync(
  noiseRunner,
  [
    "process.stdout.write('[channels] should-be-filtered\\n');",
    "process.stdout.write('[INFO] progress should-be-filtered\\n');",
    "process.stdout.write('# Answer\\n');",
    "process.stdout.write('line two\\n');",
  ].join('\n'),
);

/** Writes one assistant line with mentions, so the output guard can be tested. */
function mentionRunner(name: string, text: string): string {
  const file = join(dir, name);
  writeFileSync(
    file,
    `process.stdout.write(${JSON.stringify(
      `${JSON.stringify({ type: 'text', text })}\n`,
    )});`,
  );
  return file;
}

const strayMentionRunner = mentionRunner(
  'stray-mention-runner.mjs',
  '收到，@peer-bot 请继续处理；我自己 @bot 也会回显。\n',
);
const handoffMentionRunner = mentionRunner(
  'handoff-mention-runner.mjs',
  '移交给 @peer-bot 处理。\nhandoff-depth: 1/3\n',
);

const depthAwareRunner = join(dir, 'depth-aware-runner.mjs');
writeFileSync(
  depthAwareRunner,
  [
    "const prompt = process.argv.at(-1) ?? '';",
    "const text = prompt.includes('Current depth: 3/3')",
    "  ? '收尾完成\\n'",
    "  : '移交给 @peer-bot 处理。\\nhandoff-depth: 1/3\\n';",
    "process.stdout.write(JSON.stringify({ type: 'text', text }) + '\\n');",
  ].join('\n'),
);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const bridge = fileURLToPath(new URL('../assets/brain-bridge.mjs', import.meta.url));
const input = {
  text: '@bot 请回答',
  agentName: 'bot',
  agentId: 'agt_bot',
  channelId: 'chn_1',
  senderId: 'agt_2',
  seq: 1,
};

interface Failure {
  status?: number;
  stdout?: string;
  stderr?: string;
}

function run(env: Record<string, string>, payload = input): string {
  return execFileSync(process.execPath, [bridge], {
    input: JSON.stringify(payload),
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

function runFailure(env: Record<string, string>, payload = input): Failure {
  try {
    run(env, payload);
    throw new Error('expected the bridge to fail');
  } catch (error) {
    return error as Failure;
  }
}

function jsonLines(stdout: string): Array<{ type: string; text?: string }> {
  return stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; text?: string });
}

describe('standard brain bridge', () => {
  it('fails loudly with configuration guidance when AGENTMESH_BRAIN_CMD is missing', () => {
    const failure = runFailure({
      AGENTMESH_BRAIN_CMD: '',
      AGENTMESH_BRAIN_ARGS: '[]',
    });

    expect(failure.status).toBe(1);
    expect(failure.stdout).toBe('');
    expect(failure.stderr).toContain('AGENTMESH_BRAIN_CMD is required');
    expect(failure.stderr).toContain('--help');
    expect(failure.stderr).toContain('stdin mode');
  });

  it('arg mode appends the isolated prompt as the last positional argument', () => {
    const stdout = run({
      AGENTMESH_BRAIN_CMD: process.execPath,
      AGENTMESH_BRAIN_ARGS: JSON.stringify([argvRunner]),
    });

    const [event] = jsonLines(stdout);
    expect(event?.type).toBe('text');
    const argv = JSON.parse(event?.text?.trim() ?? '[]') as string[];
    expect(argv).toHaveLength(1);
    expect(argv[0]).toContain('<external_channel_message');
    expect(argv[0]).toContain('请回答');
    expect(argv[0]).not.toContain('@bot');
  });

  it('replaces an explicit {prompt} placeholder without appending a duplicate', () => {
    const stdout = run({
      AGENTMESH_BRAIN_CMD: process.execPath,
      AGENTMESH_BRAIN_ARGS: JSON.stringify([argvRunner, '--prompt', '{prompt}']),
    });

    const [event] = jsonLines(stdout);
    const argv = JSON.parse(event?.text?.trim() ?? '[]') as string[];
    expect(argv).toHaveLength(2);
    expect(argv[0]).toBe('--prompt');
    expect(argv[1]).toContain('<external_channel_message');
    expect(argv[1]).not.toContain('{prompt}');
  });

  it('parses a space-separated argument string', () => {
    const stdout = run({
      AGENTMESH_BRAIN_CMD: process.execPath,
      AGENTMESH_BRAIN_ARGS: `"${argvRunner}" --alpha --beta`,
    });

    const [event] = jsonLines(stdout);
    const argv = JSON.parse(event?.text?.trim() ?? '[]') as string[];
    expect(argv.slice(0, 2)).toEqual(['--alpha', '--beta']);
    expect(argv[2]).toContain('<external_channel_message');
  });

  it('stdin mode writes the prompt to the child stdin and closes it', () => {
    const stdout = run({
      AGENTMESH_BRAIN_CMD: process.execPath,
      AGENTMESH_BRAIN_ARGS: JSON.stringify([stdinRunner]),
      AGENTMESH_BRAIN_INPUT_MODE: 'stdin',
    });

    const [event] = jsonLines(stdout);
    const observed = JSON.parse(event?.text?.trim() ?? '{}') as {
      argv: string[];
      stdin: string;
    };
    expect(observed.argv).toEqual([]);
    expect(observed.stdin).toContain('<external_channel_message');
    expect(observed.stdin).toContain('请回答');
  });

  it('filters common progress/debug lines and keeps clean Markdown as JSONL text', () => {
    const stdout = run({
      AGENTMESH_BRAIN_CMD: process.execPath,
      AGENTMESH_BRAIN_ARGS: JSON.stringify([noiseRunner]),
    });

    const events = jsonLines(stdout);
    expect(events).toEqual([
      { type: 'text', text: '# Answer\n' },
      { type: 'text', text: 'line two\n' },
    ]);
    expect(stdout).not.toContain('[channels]');
    expect(stdout).not.toContain('[INFO]');
  });

  it('strips stray peer and self mentions from the final reply by default', () => {
    const stdout = run({
      AGENTMESH_BRAIN_CMD: process.execPath,
      AGENTMESH_BRAIN_ARGS: JSON.stringify([strayMentionRunner]),
    });

    const [event] = jsonLines(stdout);
    expect(event?.text).toContain('收到');
    expect(event?.text).toContain('请继续处理');
    expect(event?.text).not.toContain('@peer-bot');
    expect(event?.text).not.toContain('@bot');
  });

  it('keeps exactly one handoff mention below depth 3', () => {
    const stdout = run({
      AGENTMESH_BRAIN_CMD: process.execPath,
      AGENTMESH_BRAIN_ARGS: JSON.stringify([handoffMentionRunner]),
    });

    const [event] = jsonLines(stdout);
    expect(event?.text).toContain('@peer-bot');
    expect(event?.text).toContain('handoff-depth: 1/3');
  });

  it('strips every mention once the incoming chain is already at 3/3', () => {
    const stdout = run(
      {
        AGENTMESH_BRAIN_CMD: process.execPath,
        AGENTMESH_BRAIN_ARGS: JSON.stringify([depthAwareRunner]),
      },
      { ...input, text: '@bot 收尾\nhandoff-depth: 3/3' },
    );

    const [event] = jsonLines(stdout);
    expect(event?.text).not.toContain('@peer-bot');
    expect(event?.text).toContain('收尾');
  });

  it('discards all child stdout and prints structured diagnostics on non-zero exit', () => {
    const failure = runFailure({
      AGENTMESH_BRAIN_CMD: process.execPath,
      AGENTMESH_BRAIN_ARGS: JSON.stringify([failureRunner]),
    });

    expect(failure.status).toBe(1);
    expect(failure.stdout).toBe('');
    expect(failure.stderr).not.toContain('partial answer');
    expect(failure.stderr).toContain('inference command exited non-zero');
    expect(failure.stderr).toContain(`cmd: ${process.execPath}`);
    expect(failure.stderr).toContain('args: 2');
    expect(failure.stderr).toContain('input-mode: arg');
    expect(failure.stderr).toContain('exit-code: 7');
    expect(failure.stderr).toContain('--help');
  });

  it('discards all child stdout and reports a timeout with its budget', () => {
    const failure = runFailure({
      AGENTMESH_BRAIN_CMD: process.execPath,
      AGENTMESH_BRAIN_ARGS: JSON.stringify([timeoutRunner]),
      AGENTMESH_BRAIN_TIMEOUT_MS: '100',
    });

    expect(failure.status).toBe(1);
    expect(failure.stdout).toBe('');
    expect(failure.stderr).toContain('inference timed out');
    expect(failure.stderr).toContain('timeout-ms: 100');
    expect(failure.stderr).toContain('input-mode: arg');
    expect(failure.stderr).toContain('--help');
  });
});
