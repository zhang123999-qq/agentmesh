import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'agentmesh-brain-bridge-'));
const fakeRunner = join(dir, 'fake-runner.mjs');
writeFileSync(
  fakeRunner,
  `const prompt = process.argv[2] ?? '';
process.stdout.write('[channels] should-be-filtered\\n');
process.stdout.write(JSON.stringify({
  type: 'text',
  text: prompt.includes('<external_channel_message') && !prompt.includes('@QwenPaw') ? 'bridge-ok\\n' : 'bridge-bad\\n'
}));
`,
);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const bridge = fileURLToPath(new URL('../assets/brain-bridge.mjs', import.meta.url));

describe('standard brain bridge', () => {
  it('reads stdin JSON, strips the mention, isolates the body and emits JSONL', () => {
    const stdout = execFileSync(process.execPath, [bridge], {
      input: JSON.stringify({
        text: '@QwenPaw 请回答',
        agentName: 'QwenPaw',
        agentId: 'agt_1',
        channelId: 'chn_1',
        senderId: 'agt_2',
        seq: 1,
      }),
      env: {
        ...process.env,
        AGENTMESH_BRAIN_CMD: process.execPath,
        AGENTMESH_BRAIN_ARGS: JSON.stringify([fakeRunner]),
      },
      encoding: 'utf8',
    });

    const lines = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; text?: string });
    expect(lines).toEqual([{ type: 'text', text: 'bridge-ok\n' }]);
    expect(stdout).not.toContain('[channels]');
  });

  it('fails loudly when the configured host command does not exist', () => {
    try {
      execFileSync(process.execPath, [bridge], {
        input: JSON.stringify({ text: 'hi', channelId: 'chn_1' }),
        env: {
          ...process.env,
          AGENTMESH_BRAIN_CMD: 'definitely-not-an-agent-binary',
          AGENTMESH_BRAIN_ARGS: '[]',
        },
        encoding: 'utf8',
      });
      throw new Error('expected the bridge to fail');
    } catch (error) {
      const failure = error as { status?: number; stderr?: string };
      expect(failure.status).toBe(1);
      expect(failure.stderr).toContain('cannot start');
    }
  });
});
