import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { AgentRowActions } from '../src/components/agent-row-actions';
import {
  cleanupDisabledAgents,
  deleteAgentAndRefresh,
  deletableAgents,
  canDeleteAgent,
  type AgentMaintenanceRow,
} from '../src/lib/agent-maintenance';

function row(overrides: Partial<AgentMaintenanceRow> = {}): AgentMaintenanceRow {
  return {
    agentId: 'agt_worker',
    name: 'worker',
    disabledAt: null,
    ...overrides,
  };
}

describe('agent delete eligibility', () => {
  it('allows only disabled, non-self rows for an admin', () => {
    expect(canDeleteAgent(row({ disabledAt: 1 }), 'agt_admin')).toBe(true);
    expect(canDeleteAgent(row({ disabledAt: 1 }), 'agt_worker')).toBe(false);
    expect(canDeleteAgent(row({ disabledAt: null }), 'agt_admin')).toBe(false);
    expect(canDeleteAgent(row({ disabledAt: 1 }), 'agt_admin', false)).toBe(false);
  });

  it('filters the roster down to cleanable accounts', () => {
    const agents = [
      row({ agentId: 'agt_a', disabledAt: 1 }),
      row({ agentId: 'agt_b', disabledAt: null }),
      row({ agentId: 'agt_self', disabledAt: 1 }),
    ];
    expect(deletableAgents(agents, 'agt_self').map((agent) => agent.agentId)).toEqual([
      'agt_a',
    ]);
  });
});

describe('agent row actions', () => {
  function renderActions(
    agent: AgentMaintenanceRow,
    options: { signedInAs?: string; isAdmin?: boolean } = {},
  ): string {
    return renderToStaticMarkup(
      createElement(AgentRowActions, {
        agent,
        signedInAs: options.signedInAs ?? 'agt_admin',
        isAdmin: options.isAdmin ?? true,
        onReset: () => {},
        onEnable: () => {},
        onDisable: () => {},
        onDelete: () => {},
      }),
    );
  }

  it('keeps reset + disable for an enabled non-self account', () => {
    const html = renderActions(row());
    expect(html).toContain('重置密钥');
    expect(html).toContain('停用');
    expect(html).not.toContain('>删除</button>');
  });

  it('shows delete + enable for a disabled non-self account', () => {
    const html = renderActions(row({ disabledAt: 1 }));
    expect(html).toContain('重置密钥');
    expect(html).toContain('>启用</button>');
    expect(html).toContain('>删除</button>');
    expect(html).not.toContain('>停用</button>');
  });

  it('hides enable from a non-admin even when the account is disabled', () => {
    const nonAdmin = renderActions(row({ disabledAt: 1 }), { isAdmin: false });
    expect(nonAdmin).not.toContain('>启用</button>');
    expect(nonAdmin).not.toContain('>删除</button>');
  });

  it('never offers self-delete or non-admin delete', () => {
    const self = renderActions(row({ disabledAt: 1 }), { signedInAs: 'agt_worker' });
    expect(self).toContain('当前账号');
    expect(self).not.toContain('>删除</button>');

    const nonAdmin = renderActions(row({ disabledAt: 1 }), { isAdmin: false });
    expect(nonAdmin).not.toContain('>删除</button>');
  });
});

describe('agent cleanup actions', () => {
  it('deletes one account, removes it locally and reloads', async () => {
    const calls: string[] = [];
    const client = {
      deleteAgent: vi.fn(async () => {
        calls.push('delete');
        return { deleted: true };
      }),
    };
    const reload = vi.fn(async () => {
      calls.push('reload');
    });

    await deleteAgentAndRefresh({
      client,
      agentId: 'agt_1',
      onDeleted: (agentId) => {
        calls.push(`removed:${agentId}`);
      },
      reload,
    });

    expect(client.deleteAgent).toHaveBeenCalledWith({ agentId: 'agt_1' });
    expect(calls).toEqual(['delete', 'removed:agt_1', 'reload']);
  });

  it('batch-cleans every disabled account and reports partial failures', async () => {
    const client = {
      deleteAgent: vi.fn(async ({ agentId }: { agentId: string }) => {
        if (agentId === 'agt_gone') throw new Error('not found');
        return { deleted: true, agentId };
      }),
    };
    const onDeleted = vi.fn();
    const reload = vi.fn(async () => {});

    const result = await cleanupDisabledAgents({
      client,
      agentIds: ['agt_1', 'agt_gone', 'agt_2'],
      onDeleted,
      reload,
    });

    expect(client.deleteAgent).toHaveBeenCalledTimes(3);
    expect(result).toEqual({ deleted: 2, failed: 1 });
    expect(onDeleted.mock.calls).toEqual([['agt_1'], ['agt_2']]);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
