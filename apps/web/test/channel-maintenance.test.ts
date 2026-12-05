import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { ChannelDeleteButton } from '../src/components/channel-delete-button';
import {
  canDeleteChannel,
  defaultChannelId,
  deleteChannelAndRefresh,
} from '../src/lib/channel-maintenance';

const CHANNELS = [
  { channelId: 'chn_main', name: '主频道' },
  { channelId: 'chn_temp', name: '临时频道' },
];

describe('channel delete eligibility', () => {
  it('treats the oldest channel as the protected default', () => {
    expect(defaultChannelId(CHANNELS)).toBe('chn_main');
    expect(canDeleteChannel(CHANNELS[0]!, CHANNELS, true)).toBe(false);
  });

  it('offers delete only for an admin on a non-default channel', () => {
    expect(canDeleteChannel(CHANNELS[1]!, CHANNELS, true)).toBe(true);
    expect(canDeleteChannel(CHANNELS[1]!, CHANNELS, false)).toBe(false);
  });
});

describe('channel delete button', () => {
  function render(channelIndex: number, isAdmin = true): string {
    return renderToStaticMarkup(
      createElement(ChannelDeleteButton, {
        channel: CHANNELS[channelIndex]!,
        channels: CHANNELS,
        isAdmin,
        onDelete: () => {},
      }),
    );
  }

  it('hides the button for the default channel and non-admins', () => {
    expect(render(0)).toBe('');
    expect(render(1, false)).toBe('');
  });

  it('renders the destructive action for a removable channel', () => {
    const html = render(1);
    expect(html).toContain('>删除</button>');
    expect(html).toContain('强制清空成员与消息');
  });
});

describe('channel force cleanup', () => {
  it('calls channel.delete with force and reloads the list', async () => {
    const calls: string[] = [];
    const client = {
      deleteChannel: vi.fn(async () => {
        calls.push('delete');
        return { deleted: true };
      }),
    };
    const reload = vi.fn(async () => {
      calls.push('reload');
    });

    await deleteChannelAndRefresh({
      client,
      channelId: 'chn_temp',
      reload,
    });

    expect(client.deleteChannel).toHaveBeenCalledWith({
      channelId: 'chn_temp',
      force: true,
    });
    expect(calls).toEqual(['delete', 'reload']);
  });
});
