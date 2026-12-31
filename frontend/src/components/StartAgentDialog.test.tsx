// The "How to start the agent" dialog, through the real App over the stub backend. The card behind an
// open dialog is aria-hidden, so queries are scoped to the dialog.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SECRET_PLACEHOLDER } from '@/lib/cardState.mjs';
import {
  AGENT, BROKER, DOCKER, REAL_SSH, REMOTES, addTile, agentRemote, card, cardEl, lastBody, renderApp, settle,
  type Call, type Reply,
} from '@/test/fixtures';
import type { BrokerStatus, Remote, WorkingRemote } from '@/lib/types';

const KINDS = [DOCKER, REAL_SSH, AGENT];
const LINK = 'How to start the agent';
const ADDRESS = 'Listener address, as the target reaches it';
const OTHER: BrokerStatus = { ...BROKER, listen: '0.0.0.0:7999', dialDefault: '127.0.0.1:7999', address: '0.0.0.0:7999' };

const up = { connected: true, detail: "agent on 'box' connected" };

const serve = (broker: () => BrokerStatus | null): Reply => (path) => {
  if (path !== 'api/agent/broker') return undefined;
  const b = broker();
  return b ? { body: b } : { status: 500, body: { error: 'broker unreadable' } };
};

const dialog = () => screen.getByRole('dialog', { name: LINK });
const inDialog = () => within(dialog());
const commands = () => [...dialog().querySelectorAll('[data-slot="agent-command"]')].map((e) => e.textContent ?? '');
const status = () => inDialog().getByRole('status').textContent ?? '';
const link = (id: string) => card(id).queryByRole('button', { name: LINK });

const fakePoll = () => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
const gets = (calls: Call[]) => calls.filter((c) => c.method === 'GET' && c.path === 'api/remotes').length;
async function poll(calls: Call[]) {
  const before = gets(calls);
  await act(async () => { vi.advanceTimersByTime(10_000); });
  await waitFor(() => expect(gets(calls)).toBe(before + 1));
  await act(settle);
}

async function openDialog(opts: { broker?: () => BrokerStatus | null; remotes?: Remote[] } = {}) {
  const user = userEvent.setup();
  const app = await renderApp({
    kinds: KINDS, remotes: opts.remotes ?? [agentRemote()], reply: serve(opts.broker ?? (() => BROKER)),
  });
  await user.click(card('host-a').getByRole('button', { name: LINK }));
  return { user, ...app };
}

async function createAgent(user: ReturnType<typeof userEvent.setup>, calls: Call[]) {
  await user.click(screen.getByRole('button', { name: 'Add remote' }));
  await user.selectOptions(addTile().querySelector('select')!, 'agent');
  await user.type(addTile().querySelector<HTMLInputElement>('#f-id')!, 'host-a');
  await user.click(within(addTile()).getByRole('button', { name: 'Create' }));
  return (lastBody(calls, 'POST', 'api/remotes') as { config: { secret: string } }).config.secret;
}

function createBackend(broker: () => BrokerStatus | null) {
  const remotes: Remote[] = [];
  const listener = serve(broker);
  const reply: Reply = (path, method, body) => {
    if (path === 'api/remotes' && method === 'POST') {
      const { remoteId } = body as { remoteId: string };
      remotes.push(agentRemote({ remoteId, label: remoteId }));
      return { status: 201, body: {} };
    }
    return listener(path, method, body);
  };
  return { remotes, kinds: KINDS, reply };
}

describe('how to start the agent', () => {
  // Invariant: only a working agent card with no agent connected offers the link; nothing is open on load.
  it('offers the link on an agent card with no agent, and on no other card', async () => {
    await renderApp({
      kinds: KINDS,
      reply: serve(() => BROKER),
      remotes: [
        agentRemote(), agentRemote({ remoteId: 'on', enabled: true }), agentRemote({ remoteId: 'up', reachability: up }),
        REMOTES[1] as WorkingRemote, REMOTES[3] as WorkingRemote,
        { remoteId: 'bad', broken: { reason: 'malformed', message: 'bad' } },
      ],
    });
    expect(link('host-a')).not.toBeNull();
    expect(link('on')).not.toBeNull();
    for (const id of ['up', 'on-down', 'ssh-down', 'bad']) expect(link(id), id).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  // Invariant: the link is absent while the card shows the one-time command, and present after Dismiss.
  it('is not offered beside the one-time command', async () => {
    const user = userEvent.setup();
    const { calls } = await renderApp(createBackend(() => BROKER));
    await createAgent(user, calls);
    await waitFor(() => expect(cardEl('host-a').querySelectorAll('[data-slot="agent-command"]')).toHaveLength(2));
    expect(link('host-a')).toBeNull();
    await user.click(card('host-a').getByRole('button', { name: 'Dismiss' }));
    expect(link('host-a')).not.toBeNull();
  });

  // Invariant: after Dismiss the dialog holds the placeholder, and the secret is nowhere on the page.
  it('never shows the real secret', async () => {
    const user = userEvent.setup();
    const { calls } = await renderApp(createBackend(() => BROKER));
    const secret = await createAgent(user, calls);
    await user.click(await waitFor(() => card('host-a').getByRole('button', { name: 'Dismiss' })));
    await user.click(card('host-a').getByRole('button', { name: LINK }));
    expect(document.body.innerHTML).not.toContain(secret);
    expect(commands()).toHaveLength(2);
    for (const c of commands()) expect(c).toContain(SECRET_PLACEHOLDER);
  });

  // Invariant: while the page still holds the secret, the dialog's commands hold the placeholder.
  it('keeps the secret out while the page still holds it', async () => {
    fakePoll();
    const user = userEvent.setup();
    let broker: BrokerStatus | null = null;
    const { calls } = await renderApp(createBackend(() => broker));
    const secret = await createAgent(user, calls);
    await user.click(await waitFor(() => card('host-a').getByRole('button', { name: LINK })));
    expect(commands()).toHaveLength(0);
    broker = BROKER;
    await poll(calls);
    await waitFor(() => expect(commands()).toHaveLength(2));
    expect(dialog().innerHTML).not.toContain(secret);
    for (const c of commands()) expect(c).toContain(SECRET_PLACEHOLDER);
  });

  // Invariant: both commands carry this install's port and the remote id, and follow an edited address.
  it('builds the commands from the served address and the remote id', async () => {
    const { user } = await openDialog({ broker: () => OTHER });
    expect(commands()).toHaveLength(2);
    for (const c of commands()) {
      expect(c).toContain('--connect 127.0.0.1:7999');
      expect(c).toContain('--remote host-a');
    }
    const dial = inDialog().getByLabelText(ADDRESS);
    await user.clear(dial);
    await user.type(dial, '10.0.0.9:7999');
    for (const c of commands()) expect(c).toContain('--connect 10.0.0.9:7999');
    expect(commands()[0]).toContain('http://10.0.0.9:7999/agent.py');
  });

  // Invariant: each Copy puts exactly the shown command on the clipboard.
  it('copies exactly what is shown', async () => {
    await openDialog();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const labels = ['Without a checkout', 'From inside a code-system checkout'];
    for (const [i, label] of labels.entries()) {
      const button = inDialog().getByRole('button', { name: `Copy: ${label}` });
      fireEvent.click(button);
      expect(writeText).toHaveBeenLastCalledWith(commands()[i]);
      await waitFor(() => expect(button.textContent).toBe('Copied'));
    }
  });

  // Invariant: with the listener down or unreadable there are no commands and no address field; a down
  // listener's served reason is shown; the commands appear once a poll says it runs.
  it.each([
    ['down', { ...BROKER, running: false, error: 'the port is already in use' } as BrokerStatus, /already in use/],
    ['unreadable', null, /could not read/],
  ])('shows no commands while the listener is %s', async (_name, first, reason) => {
    fakePoll();
    let broker: BrokerStatus | null = first;
    const { calls } = await openDialog({ broker: () => broker });
    expect(status()).toMatch(reason);
    expect(commands()).toHaveLength(0);
    expect(inDialog().queryByLabelText(ADDRESS)).toBeNull();
    broker = BROKER;
    await poll(calls);
    await waitFor(() => expect(commands()).toHaveLength(2));
    expect(status()).toBe('');
  });

  // Invariant: a typed address survives a poll, and a failed broker poll followed by a good one.
  it('keeps a typed address across polls', async () => {
    fakePoll();
    let broker: BrokerStatus | null = BROKER;
    const { user, calls } = await openDialog({ broker: () => broker });
    const address = () => inDialog().getByLabelText<HTMLInputElement>(ADDRESS);
    await user.clear(address());
    await user.type(address(), '10.0.0.9:7420');
    await poll(calls);
    expect(address().value).toBe('10.0.0.9:7420');
    broker = null;
    await poll(calls);
    await waitFor(() => expect(commands()).toHaveLength(0));
    broker = BROKER;
    await poll(calls);
    await waitFor(() => expect(commands()).toHaveLength(2));
    expect(address().value).toBe('10.0.0.9:7420');
  });

  // Invariant: an agent connecting leaves the dialog open with no commands; they return when it drops.
  it('replaces the commands while an agent is connected', async () => {
    fakePoll();
    const { state, calls } = await openDialog();
    state.remotes = [agentRemote({ reachability: up })];
    await poll(calls);
    await waitFor(() => expect(status()).toMatch(/agent is connected/));
    expect(commands()).toHaveLength(0);
    state.remotes = [agentRemote()];
    await poll(calls);
    await waitFor(() => expect(commands()).toHaveLength(2));
  });

  // Invariant: a remote deleted while the dialog is open leaves it open, saying so, with no commands, and
  // still described, without telling the reader to start that remote.
  it('says so when the remote is deleted', async () => {
    fakePoll();
    const { state, calls } = await openDialog();
    state.remotes = [];
    await poll(calls);
    await waitFor(() => expect(status()).toMatch(/not available/));
    expect(commands()).toHaveLength(0);
    const description = document.getElementById(dialog().getAttribute('aria-describedby') ?? '')?.textContent ?? '';
    expect(description).not.toBe('');
    expect(description).not.toContain('host-a');
  });

  // Invariant: opening, editing, copying and closing send only GETs.
  it('never writes', async () => {
    const { user, calls } = await openDialog();
    await user.type(inDialog().getByLabelText(ADDRESS), '1');
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => {}) }, configurable: true });
    fireEvent.click(inDialog().getByRole('button', { name: 'Copy: Without a checkout' }));
    await user.click(inDialog().getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  // Invariant: Enter on the link opens the dialog with focus inside; Escape closes it and returns focus to the link.
  it('works from the keyboard', async () => {
    const user = userEvent.setup();
    await renderApp({ kinds: KINDS, remotes: [agentRemote()], reply: serve(() => BROKER) });
    const opener = card('host-a').getByRole('button', { name: LINK });
    opener.focus();
    await user.keyboard('{Enter}');
    expect(dialog().contains(document.activeElement)).toBe(true);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });
});
