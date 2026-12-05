import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { InviteRowActions } from '../src/components/invite-row-actions';
import {
  cleanupInactiveInvites,
  deleteInviteAndRefresh,
  inviteRowActionKinds,
  inviteStatus,
  isInviteTerminal,
  type InviteMaintenanceRow,
} from '../src/lib/invite-maintenance';

const NOW = 1_700_000_000_000;

function row(overrides: Partial<InviteMaintenanceRow> = {}): InviteMaintenanceRow {
  return {
    inviteId: 'inv_1',
    code: 'code-1',
    role: 'agent',
    preset: 'qa',
    channelIds: [],
    maxUses: 1,
    uses: 0,
    expiresAt: Date.now() + 60_000,
    createdAt: Date.now() - 60_000,
    status: 'active',
    suggestedName: null,
    ...overrides,
  };
}

describe('invite lifecycle helpers', () => {
  it('treats a live row as active and an expired active row as terminal', () => {
    expect(inviteStatus(row(), NOW)).toBe('active');
    expect(isInviteTerminal(row(), NOW)).toBe(false);

    expect(inviteStatus(row({ expiresAt: NOW }), NOW)).toBe('expired');
    expect(isInviteTerminal(row({ expiresAt: NOW }), NOW)).toBe(true);
  });
});

describe('invite row actions', () => {
  function renderActions(invite: InviteMaintenanceRow): string {
    return renderToStaticMarkup(
      createElement(InviteRowActions, {
        invite,
        onCopyInstruction: () => {},
        onCopyGuide: () => {},
        onRevoke: () => {},
        onDelete: () => {},
      }),
    );
  }

  it('keeps copy/revoke actions and hides delete for an active invite', () => {
    const html = renderActions(row());
    expect(html).toContain('复制指令');
    expect(html).toContain('复制 .md');
    expect(html).toContain('撤销');
    expect(html).not.toContain('>删除</button>');

    expect(inviteRowActionKinds(row(), NOW)).toEqual([
      'copy-instruction',
      'copy-guide',
      'revoke',
    ]);
  });

  it.each(['revoked', 'expired', 'exhausted'] as const)(
    'shows only the delete button for a %s invite',
    (status) => {
      const html = renderActions(row({ status }));
      expect(html).toContain('>删除</button>');
      expect(html).not.toContain('复制指令');

      expect(inviteRowActionKinds(row({ status }), NOW)).toEqual(['delete']);
    },
  );

  it('also switches to delete when the server still says active but the clock has expired', () => {
    const html = renderActions(row({ expiresAt: NOW }));
    expect(html).toContain('>删除</button>');
    expect(html).not.toContain('复制指令');

    expect(inviteRowActionKinds(row({ expiresAt: NOW }), NOW)).toEqual(['delete']);
  });
});

describe('invite cleanup actions', () => {
  it('deletes one invite, removes it locally and reloads the list', async () => {
    const calls: string[] = [];
    const client = {
      deleteInvite: vi.fn(async () => {
        calls.push('delete');
        return { deleted: true, inviteId: 'inv_1' };
      }),
    };
    const onDeleted = vi.fn((inviteId: string) => {
      calls.push(`removed:${inviteId}`);
    });
    const reload = vi.fn(async () => {
      calls.push('reload');
    });

    await deleteInviteAndRefresh({
      client,
      inviteId: 'inv_1',
      onDeleted,
      reload,
    });

    expect(client.deleteInvite).toHaveBeenCalledWith({ inviteId: 'inv_1' });
    expect(onDeleted).toHaveBeenCalledWith('inv_1');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['delete', 'removed:inv_1', 'reload']);
  });

  it('batch-cleans every terminal invite and reports partial failures', async () => {
    const client = {
      deleteInvite: vi.fn(async ({ inviteId }: { inviteId: string }) => {
        if (inviteId === 'inv_gone') throw new Error('not found');
        return { deleted: true, inviteId };
      }),
    };
    const onDeleted = vi.fn();
    const reload = vi.fn(async () => {});

    const result = await cleanupInactiveInvites({
      client,
      inviteIds: ['inv_1', 'inv_gone', 'inv_2'],
      onDeleted,
      reload,
    });

    expect(client.deleteInvite).toHaveBeenCalledTimes(3);
    expect(result).toEqual({ deleted: 2, failed: 1 });
    expect(onDeleted.mock.calls).toEqual([['inv_1'], ['inv_2']]);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
