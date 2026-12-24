// THE agent KIND END TO END: the real launcher (`--kind agent`), the real
// broker and the real Python agent, on loopback. What these pin is the System
// protocol's contract as cc sees it, carried over the dial-in transport — and
// the kill semantics (decisions 8 and 9 of the plan) that make it safe.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs, existsSync, readFileSync, readdirSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { assertCutWritesLeaveTarget } from './cutRows.mjs';
import { cutOutputTransport, cutTransport } from './cutTransport.mjs';
import { Launcher, safeKill, writeRecord } from './helpers.mjs';
import { answered, assertCancelsLeaveNothing } from './liveShells.mjs';
import { assertUnfinishedReadsRefused } from './readRows.mjs';
import { poolRunner } from './shellFixture.mjs';
import {
  BRIDGE, NEEDS_PYTHON, agentEnv, agentRecord, agentStore, agentWorld, alive, connected, newSecret,
  pidsWithEnv, startAgent, startBroker, status, waitFor,
} from './agentFixture.mjs';
import { keyIdOf } from '../src/agent/protocol.mjs';
import { MAX_FILE_BYTES, CHUNK_BYTES } from '../src/launcher/protocol.mjs';

const skip = NEEDS_PYTHON;
const E = ['env', 'LC_ALL=C'];

async function launcher(t, store, extra = {}) {
  const l = new Launcher(['--kind', 'agent'], { ...agentEnv(store), ...extra });
  t.after(() => l.kill());
  await l.hello();
  return l;
}

const textOf = (l, id, type = 'stdout') => l.frames.filter(f => f.type === type && f.id === id)
  .map(f => Buffer.from(f.dataB64, 'base64').toString('utf8')).join('');
const settled = (l, id) => l.waitFor(f => f.id === id && (f.type === 'exit' || f.type === 'error'), { timeoutMs: 15_000 });
const exec = (l, id, remoteId, over) => l.send({ type: 'exec', id, remoteId, cwd: '/tmp', stdin: 'ignore', ...over });

// A far-side pid the command reports itself, as its first stdout line.
async function farPid(l, id) {
  const line = await waitFor(() => /^(\d+)\n/.exec(textOf(l, id))?.[1], { what: `${id} to print its pid` });
  return Number(line);
}

// The bridges the launcher spawned (its direct children running bridge.mjs).
function bridgesOf(pid) {
  return readdirSync('/proc').filter(d => /^\d+$/.test(d)).map(Number).filter((p) => {
    try {
      const stat = readFileSync(`/proc/${p}/stat`, 'latin1');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      return ppid === pid && readFileSync(`/proc/${p}/cmdline`, 'latin1').includes(BRIDGE);
    } catch { return false; }
  });
}

// The pid came from the far command's own output: data, so it is only killed
// if it is still a `sleep` (safeKill refuses pid 1, this process and its ancestors).
const killLater = (t, pid) => t.after(() => { safeKill(pid, 'SIGKILL', { expect: 'sleep' }); });

test('exec relays stdout, stderr and the exit code, with CC_REMOTE set', { skip }, async (t) => {
  const w = await agentWorld(t);
  const l = await launcher(t, w.store);
  exec(l, 'e1', w.remoteId, { argv: ['/bin/sh', '-c', 'echo "out $CC_REMOTE"; echo err >&2; exit 3'] });
  const end = await settled(l, 'e1');
  assert.deepEqual([end.type, end.code, end.signal], ['exit', 3, null]);
  assert.equal(textOf(l, 'e1'), `out ${w.remoteId}\n`);
  assert.equal(textOf(l, 'e1', 'stderr'), 'err\n');
});

// PINS the environment rule across the boundary: `env` absent inherits the
// AGENT's environment (its HOME), an `env` object REPLACES it — and CC_REMOTE
// is overlaid either way.
test('a frame env replaces the agent\'s environment; no env inherits it', { skip }, async (t) => {
  const w = await agentWorld(t);
  const l = await launcher(t, w.store);
  const show = ['/bin/sh', '-c', 'printf "%s|%s|%s" "${HOME:-none}" "${FOO:-none}" "$CC_REMOTE"'];
  exec(l, 'inherit', w.remoteId, { argv: show });
  exec(l, 'replace', w.remoteId, { argv: show, env: { FOO: 'bar', PATH: '/usr/bin:/bin' } });
  await settled(l, 'inherit');
  await settled(l, 'replace');
  assert.equal(textOf(l, 'inherit'), `${os.homedir()}|none|${w.remoteId}`);
  assert.equal(textOf(l, 'replace'), `none|bar|${w.remoteId}`);
});

test('a missing program is an id-addressed ENOENT error, not an exit', { skip }, async (t) => {
  const w = await agentWorld(t);
  const l = await launcher(t, w.store);
  exec(l, 'nx', w.remoteId, { argv: ['/definitely/not/here'] });
  const err = await settled(l, 'nx');
  assert.equal(err.type, 'error');
  assert.equal(err.code, 'ENOENT');
  // cc reads a spawn error's diagnostics from the stream AND the message; they must agree.
  assert.equal(textOf(l, 'nx', 'stderr'), err.message);
  exec(l, 'nd', w.remoteId, { argv: ['true'], cwd: '/definitely/not/a/dir' });
  assert.equal((await settled(l, 'nd')).code, 'ENOENT');
});

// PINS that streams are multiplexed per stream id and never cross.
test('five concurrent execs interleave without mixing', { skip }, async (t) => {
  const w = await agentWorld(t);
  const l = await launcher(t, w.store);
  const ids = ['c0', 'c1', 'c2', 'c3', 'c4'];
  for (const id of ids) {
    exec(l, id, w.remoteId, { argv: ['/bin/sh', '-c', `for i in $(seq 1 200); do echo ${id}-$i; done`] });
  }
  for (const id of ids) assert.equal((await settled(l, id)).code, 0);
  for (const id of ids) {
    const lines = textOf(l, id).trim().split('\n');
    assert.equal(lines.length, 200, id);
    assert.ok(lines.every((x, i) => x === `${id}-${i + 1}`), `${id} saw only its own lines, in order`);
  }
});

// PINS stdin through a bridge, EOF included, and its credit flow: more than
// one window must pass, which it can only if the agent acknowledges what it
// wrote.
test('stdin flows through a bridge to EOF, past one credit window', { skip }, async (t) => {
  const w = await agentWorld(t);
  const payload = randomBytes(3 * 262144 + 17);
  const r = await new Promise((resolve) => {
    const c = execFile(process.execPath, [BRIDGE, '--socket', w.broker.sock, '--remote', w.remoteId, '--key',
      keyIdOf(w.secret), '--cwd', '/', '--stdin', '--', 'sha256sum'], { env: agentEnv(w.store), encoding: 'utf8', timeout: 20_000 },
    (err, stdout, stderr) => resolve({ err, stdout, stderr }));
    c.stdin.end(payload);
  });
  assert.equal(r.err, null, r.stderr);
  const { createHash } = await import('node:crypto');
  assert.equal(r.stdout.split(' ')[0], createHash('sha256').update(payload).digest('hex'));
});

// PINS the derived file operations over the agent, at the protocol's largest
// payload: both directions are bounded by credit end to end.
test('writeFile then readFile round-trips MAX_FILE_BYTES', { skip }, async (t) => {
  const w = await agentWorld(t);
  const l = await launcher(t, w.store);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-e2e-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'big.bin');
  const payload = randomBytes(MAX_FILE_BYTES);
  l.send({ type: 'writeFile', id: 'w', remoteId: w.remoteId, path: target });
  for (let at = 0, seq = 0; at < payload.length; at += CHUNK_BYTES, seq++) {
    l.send({ type: 'data', id: 'w', seq, dataB64: payload.subarray(at, at + CHUNK_BYTES).toString('base64') });
  }
  l.send({ type: 'end', id: 'w' });
  const wr = await l.waitFor(f => f.id === 'w' && (f.type === 'writeFileResult' || f.type === 'error'), { timeoutMs: 60_000 });
  assert.equal(wr.type, 'writeFileResult', JSON.stringify(wr));
  assert.ok((await fs.readFile(target)).equals(payload));

  l.send({ type: 'readFile', id: 'r', remoteId: w.remoteId, path: target });
  await l.waitFor(f => f.id === 'r' && (f.type === 'end' || f.type === 'error'), { timeoutMs: 60_000 });
  const back = Buffer.concat(l.frames.filter(f => f.id === 'r' && f.type === 'data').map(f => Buffer.from(f.dataB64, 'base64')));
  assert.ok(back.equals(payload));
});

// PINS the tooling-baseline probe over the agent, through the backend's own
// card composition: reachable, and the target passes.
test('a card over a connected agent reads connected, and its baseline probes ok', { skip }, async (t) => {
  const w = await agentWorld(t);
  const prior = process.env.CODE_SYSTEM_STORE;
  process.env.CODE_SYSTEM_STORE = w.store;
  t.after(() => { if (prior === undefined) delete process.env.CODE_SYSTEM_STORE; else process.env.CODE_SYSTEM_STORE = prior; });
  const { cardFor } = await import('../src/cards.mjs');
  const { readRemote } = await import('../src/store.mjs');
  const card = await cardFor(await readRemote(w.remoteId));
  assert.equal(card.reachability.connected, true, card.reachability.detail);
  assert.equal(card.reachability.fingerprint, `agent:${w.remoteId}:${w.session}`);
  assert.equal(card.baseline.state, 'ok', JSON.stringify(card.baseline));
  assert.equal(JSON.stringify(card).includes(w.secret), false);
});

// THE NEGATIVE CONTROL for every reap test below: killing a bridge alone kills
// nothing on the far side (decision 8). Without it, "reaped" could be the
// bridge's death doing the work.
test('SIGKILL on a bridge alone leaves the far process running', { skip }, async (t) => {
  const w = await agentWorld(t);
  // No launcher: it reaps after a bridge that somebody else killed.
  const bridge = execFile(process.execPath, [BRIDGE, '--socket', w.broker.sock, '--remote', w.remoteId, '--key',
    keyIdOf(w.secret), '--cwd', '/', '--', '/bin/sh', '-c', 'echo $$; exec sleep 30'], { env: agentEnv(w.store) }, () => {});
  t.after(() => bridge.kill('SIGKILL'));
  let out = '';
  bridge.stdout.on('data', b => { out += b; });
  const pid = Number(await waitFor(() => /^(\d+)\n/.exec(out)?.[1], { what: 'the far pid' }));
  killLater(t, pid);
  const closed = new Promise(r => bridge.once('close', r));
  bridge.kill('SIGKILL');
  await closed;
  await new Promise(r => setTimeout(r, 300));
  assert.equal(alive(pid), true, 'the far process outlived its bridge');
});

// PINS: a bridge killed under a running command is a lost connection and not an exit
// code, and what it left behind is reaped.
test('a bridge killed under an exec is ETRANSPORT, and the far process is reaped', { skip }, async (t) => {
  const w = await agentWorld(t);
  const l = await launcher(t, w.store);
  exec(l, 'k', w.remoteId, { argv: ['/bin/sh', '-c', 'echo $$; exec sleep 30'] });
  const pid = await farPid(l, 'k');
  killLater(t, pid);
  const [bridge] = bridgesOf(l.pid);
  assert.ok(bridge, 'the launcher spawned a bridge');
  process.kill(bridge, 'SIGKILL');
  const end = await settled(l, 'k');
  assert.deepEqual([end.type, end.code], ['error', 'ETRANSPORT']);
  await waitFor(() => !alive(pid), { what: 'the far process to be reaped' });
});

// PINS the same for a file operation: a write whose bridge is killed is not the far
// tools' failure.
test('a bridge killed mid-write is ETRANSPORT', { skip }, async (t) => {
  const w = await agentWorld(t, { remoteId: `cut-write-${process.pid}` });
  const l = await launcher(t, w.store);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-e2e-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // Nobody reads the FIFO, so the write stops in the middle.
  const fifo = path.join(dir, 'fifo');
  await new Promise((resolve, reject) => { execFile('mkfifo', [fifo], e => (e ? reject(e) : resolve())); });
  l.send({ type: 'writeFile', id: 'w', remoteId: w.remoteId, path: fifo });
  l.send({ type: 'data', id: 'w', seq: 0, dataB64: Buffer.from('payload').toString('base64') });
  l.send({ type: 'end', id: 'w' });
  const bridge = await waitFor(() => bridgesOf(l.pid)[0], { what: 'the bridge' });
  // The agent's file shell, and the script in it.
  const far = () => pidsWithEnv('CC_REMOTE', w.remoteId).filter(p => {
    try { return readFileSync(`/proc/${p}/cmdline`, 'latin1') === '/bin/sh\0'; } catch { return false; }
  }).length > 1;
  await waitFor(far, { what: 'the far script' });
  process.kill(bridge, 'SIGKILL');
  const end = await l.waitFor(f => f.id === 'w' && ['error', 'writeFileResult'].includes(f.type), { timeoutMs: 15_000 });
  assert.deepEqual([end.type, end.code], ['error', 'ETRANSPORT']);
  await waitFor(() => !far(), { what: 'the far script to be reaped' });
});

test('close reaps the far process', { skip }, async (t) => {
  const w = await agentWorld(t);
  const l = await launcher(t, w.store);
  exec(l, 'c', w.remoteId, { argv: ['/bin/sh', '-c', 'echo $$; exec sleep 30'] });
  const pid = await farPid(l, 'c');
  killLater(t, pid);
  l.send({ type: 'close', id: 'c' });
  await waitFor(() => !alive(pid), { what: 'the far process to be reaped' });
});

test('timeoutMs ends the exec with 124 and reaps the far process', { skip }, async (t) => {
  const w = await agentWorld(t);
  const l = await launcher(t, w.store);
  exec(l, 'to', w.remoteId, { argv: ['/bin/sh', '-c', 'echo $$; exec sleep 30'], timeoutMs: 700 });
  const pid = await farPid(l, 'to');
  killLater(t, pid);
  const end = await settled(l, 'to');
  assert.deepEqual([end.type, end.code, end.timedOut], ['exit', 124, true]);
  await waitFor(() => !alive(pid), { what: 'the timed-out process to be reaped' });
});

// PINS `detach`'s promise across a launcher shutdown: the command, and the
// session it runs in, are left alone.
test('detach leaves the command running, even through launcher shutdown', { skip }, async (t) => {
  const w = await agentWorld(t);
  const l = await launcher(t, w.store);
  exec(l, 'd', w.remoteId, { argv: ['/bin/sh', '-c', 'echo $$; exec sleep 30'] });
  const pid = await farPid(l, 'd');
  killLater(t, pid);
  l.send({ type: 'detach', id: 'd' });
  l.closeStdin();
  await l.exited;
  await new Promise(r => setTimeout(r, 300));
  assert.equal(alive(pid), true);
  assert.equal((await status(w.broker.sock, w.remoteId)).session, w.session, 'and the session did not move');
});

test('shutdown reaps open execs inside the reap deadline', { skip }, async (t) => {
  const w = await agentWorld(t);
  const l = await launcher(t, w.store);
  const pids = [];
  for (const id of ['s1', 's2']) {
    exec(l, id, w.remoteId, { argv: ['/bin/sh', '-c', 'echo $$; exec sleep 30'] });
    pids.push(await farPid(l, id));
  }
  for (const p of pids) killLater(t, p);
  const started = Date.now();
  l.closeStdin();
  await l.exited;
  assert.ok(Date.now() - started < 1500 + 500, `the launcher exited in ${Date.now() - started} ms`);
  for (const p of pids) assert.equal(alive(p), false, `far pid ${p} was reaped before the launcher exited`);
});

// PINS decision 9: the agent's session dropping fails the in-flight op as
// ETRANSPORT, id-addressed, AND the agent ends the command's process group.
// A broker and a real agent with an in-test TCP proxy between them, so a test
// can CUT the agent's link mid-command. `ready` is a file a command touches
// once its output is written; the cut waits for it (and for the frames to land).
async function cutWorld(t) {
  const store = await agentStore(t);
  const secret = newSecret();
  await writeRecord(store, agentRecord('px', secret));
  const broker = await startBroker(t, store);
  const conns = new Set();
  const proxy = net.createServer((c) => {
    const up = net.createConnection({ host: '127.0.0.1', port: broker.port });
    conns.add(c); conns.add(up);
    c.pipe(up); up.pipe(c);
    c.on('error', () => {}); up.on('error', () => {});
  });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  startAgent(t, { address: `127.0.0.1:${proxy.address().port}`, remoteId: 'px', secret });
  await connected(broker.sock, 'px');
  const ready = path.join(store, 'ready');
  const cut = async () => {
    await waitFor(() => existsSync(ready), { what: 'the command to signal ready' });
    await new Promise(r => setTimeout(r, 300));
    for (const c of conns) c.destroy();
  };
  return { store, secret, broker, cut, ready };
}

// 2000+ bytes of stderr — past the 512-byte HEAD, so only the TAIL can carry
// the bridge's marker — then optionally a last line with no newline.
const NOISY = (ready, last) => `head -c 2500 /dev/zero | tr '\\0' x >&2; ${last}; touch ${ready}; exec sleep 30`;

// C1. PINS decision 9 with a discriminating command: the cut kills the far
// process GROUP — the background job AND the leader — not just the leader.
test('a cut agent link fails the in-flight exec ETRANSPORT and kills its whole far group', { skip }, async (t) => {
  const w = await cutWorld(t);
  const l = await launcher(t, w.store);
  exec(l, 'cut', 'px', { argv: ['/bin/sh', '-c', `sleep 30 & echo "$! $$"; touch ${w.ready}; exec sleep 30`] });
  const line = await waitFor(() => /^(\d+) (\d+)\n/.exec(textOf(l, 'cut')), { what: 'the pids' });
  const [bg, leader] = [Number(line[1]), Number(line[2])];
  killLater(t, bg);
  killLater(t, leader);
  assert.equal(alive(bg) && alive(leader), true, 'both run before the cut');
  await w.cut();
  const err = await settled(l, 'cut');
  assert.deepEqual([err.type, err.id, err.code], ['error', 'cut', 'ETRANSPORT']);
  assert.match(err.message, /disconnected/);
  await waitFor(() => !alive(bg) && !alive(leader), { what: 'the background job and the leader to die' });
});

// A4 + C2 (exec path). PINS: a link lost after much stderr is still read as the
// bridge's own outcome — through session.mjs's stderr TAIL — whether or not the
// command's last stderr byte was a newline (the marker starts its own line).
for (const [name, last] of [['no trailing newline', 'printf working >&2'], ['a trailing newline', 'echo working >&2']]) {
  test(`a lost link after 2500 bytes of stderr ending in ${name} is ETRANSPORT on exec`, { skip }, async (t) => {
    const w = await cutWorld(t);
    const l = await launcher(t, w.store);
    exec(l, 'n', 'px', { argv: ['/bin/sh', '-c', NOISY(w.ready, last)] });
    await w.cut();
    const err = await settled(l, 'n');
    assert.deepEqual([err.type, err.code], ['error', 'ETRANSPORT'], JSON.stringify(err));
    assert.ok(textOf(l, 'n', 'stderr').length > 2500);
  });
}

// C2 (run.mjs path). PINS the same on the path the baseline
// probe runs through: run.mjs passes the stderr tail to classifyFailure.
test('a lost link after 2500 bytes of stderr is ETRANSPORT through run.mjs', { skip }, async (t) => {
  const w = await cutWorld(t);
  const prior = process.env.CODE_SYSTEM_STORE;
  process.env.CODE_SYSTEM_STORE = w.store;
  t.after(() => { if (prior === undefined) delete process.env.CODE_SYSTEM_STORE; else process.env.CODE_SYSTEM_STORE = prior; });
  const { createAgentTransport } = await import('../src/launcher/kinds/agent.mjs');
  const { makeRunner } = await import('../src/launcher/run.mjs');
  const run = makeRunner(createAgentTransport(), { secret: w.secret }, 'px')({ script: NOISY(w.ready, 'printf working >&2') });
  const outcome = run.then(() => null, e => e);
  await w.cut();
  const e = await outcome;
  assert.ok(e, 'the run rejected');
  assert.equal(e.code, 'ETRANSPORT', String(e?.message));
});

// PINS that the bridge passes an early end of input through to the agent, and
// that the write then leaves the target alone.
test('a write whose payload is cut leaves the target alone', { skip }, async (t) => {
  const w = await agentWorld(t);
  const prior = process.env.CODE_SYSTEM_STORE;
  process.env.CODE_SYSTEM_STORE = w.store;
  t.after(() => { if (prior === undefined) delete process.env.CODE_SYSTEM_STORE; else process.env.CODE_SYSTEM_STORE = prior; });
  const { createAgentTransport } = await import('../src/launcher/kinds/agent.mjs');
  const tr = createAgentTransport();
  const runner = (transport) => poolRunner(t, transport, { remoteId: w.remoteId, config: { secret: w.secret } });
  await assertCutWritesLeaveTarget(runner(tr), (n) => runner(cutTransport(tr, n)));
});

// PINS that through the bridge a failed or shortened read is refused, and a
// whole one is exact.
test('a read that fails or is cut short is refused', { skip }, async (t) => {
  const w = await agentWorld(t);
  const prior = process.env.CODE_SYSTEM_STORE;
  process.env.CODE_SYSTEM_STORE = w.store;
  t.after(() => { if (prior === undefined) delete process.env.CODE_SYSTEM_STORE; else process.env.CODE_SYSTEM_STORE = prior; });
  const { createAgentTransport } = await import('../src/launcher/kinds/agent.mjs');
  const tr = createAgentTransport();
  const runner = (transport) => poolRunner(t, transport, { remoteId: w.remoteId, config: { secret: w.secret } });
  await assertUnfinishedReadsRefused(runner(tr), (n) => runner(cutOutputTransport(tr, n)));
});

// A2 (+ round 3). PINS: the secret is nowhere a command the agent runs can
// read. The agent is non-dumpable, so its environ and its fd table are REFUSED
// to its own commands (where its Python has ctypes, as here); its command line,
// which stays readable, carries no secret; and nothing readable does either.
test('a command cannot find the secret in its parent agent\'s /proc entries', { skip }, async (t) => {
  const w = await agentWorld(t);
  const l = await launcher(t, w.store);
  exec(l, 's', w.remoteId, {
    argv: ['/bin/sh', '-c', '{ tr "\\0" "\\n" < /proc/$PPID/environ; } 2>&1; echo ---; tr "\\0" " " < /proc/$PPID/cmdline; echo ---;'
      + ' { ls /proc/$PPID/fd; } 2>&1; for f in /proc/$PPID/fd/*; do readlink "$f" 2>&1; done; true'],
  });
  const end = await settled(l, 's');
  assert.equal(end.code, 0, textOf(l, 's', 'stderr'));
  const out = textOf(l, 's');
  const [environ, cmdline, fds] = out.split('---\n');
  assert.match(environ, /Permission denied/, `the agent's environ is refused to its commands: ${environ.slice(0, 200)}`);
  assert.match(fds, /Permission denied/, `and so is its fd table: ${fds.slice(0, 200)}`);
  assert.match(cmdline, /--connect/, 'its command line was really read');
  assert.equal(out.includes(w.secret), false);
  assert.equal(cmdline.includes('CODE_SYSTEM_AGENT_SECRET'), false);
  assert.equal(/memfd:/.test(fds), false);
});

test('no agent connected is ENOREMOTE naming the remote', { skip }, async (t) => {
  const store = await agentStore(t);
  await writeRecord(store, agentRecord('lonely', newSecret()));
  await startBroker(t, store);
  const l = await launcher(t, store);
  exec(l, 'n', 'lonely', { argv: ['true'] });
  const err = await settled(l, 'n');
  assert.equal(err.code, 'ENOREMOTE');
  assert.match(err.message, /'lonely'/);
});

test('no broker is ENOREMOTE saying the listener is not running', { skip }, async (t) => {
  const store = await agentStore(t);
  await writeRecord(store, agentRecord('nobroker', newSecret()));
  const l = await launcher(t, store);
  exec(l, 'n', 'nobroker', { argv: ['true'] });
  const err = await settled(l, 'n');
  assert.equal(err.code, 'ENOREMOTE');
  assert.match(err.message, /listener is not running/);
});

// PINS that the GATE is enforced before any bridge exists: a gate-off remote's
// command never reaches the agent at all.
test('gate off refuses before any bridge spawns', { skip }, async (t) => {
  const w = await agentWorld(t, { enabled: false });
  const l = await launcher(t, w.store);
  const marker = path.join(w.store, 'should-not-exist');
  exec(l, 'g', w.remoteId, { argv: ['/usr/bin/touch', marker] });
  const err = await settled(l, 'g');
  assert.equal(err.type, 'error');
  assert.equal(bridgesOf(l.pid).length, 0);
  await assert.rejects(fs.stat(marker));
});

// PINS rotation: the broker drops a session whose secret changed, and an op
// against the remote is refused by name until an agent with the new secret
// dials — the old one is refused as wrong-secret.
test('a rotated secret drops the stale session and ops are ENOREMOTE', { skip }, async (t) => {
  const w = await agentWorld(t);
  const l = await launcher(t, w.store);
  await writeRecord(w.store, agentRecord(w.remoteId, newSecret()));
  await waitFor(async () => !(await status(w.broker.sock, w.remoteId)).connected, { what: 'the stale session to drop' });
  exec(l, 'r', w.remoteId, { argv: ['true'] });
  const err = await settled(l, 'r');
  assert.equal(err.code, 'ENOREMOTE');
  const st = await waitFor(async () => { const s = await status(w.broker.sock, w.remoteId); return s.lastRefusal ? s : null; });
  assert.equal(st.lastRefusal.reason, 'wrong-secret', 'the agent still on the old secret is refused');
});

// PINS that marked commands share a file shell: one bridge carries them all.
test('marked commands share one bridge', { skip }, async (t) => {
  const w = await agentWorld(t);
  const l = await launcher(t, w.store);
  const bridges = new Set();
  for (let i = 0; i < 12; i++) {
    exec(l, `d${i}`, w.remoteId, { cwd: '/', argv: [...E, 'realpath', '-e', '--', '/tmp'], fileOp: true });
    assert.equal((await answered(l, `d${i}`)).code, 0);
    assert.equal(textOf(l, `d${i}`), `${await fs.realpath('/tmp')}\n`);
    for (const pid of bridgesOf(l.pid)) bridges.add(pid);
  }
  assert.equal(bridges.size, 1);
});

test('a running read, write, list and marked command each leave nothing once cancelled', { skip }, async (t) => {
  // This machine is the target, so the remote's name tells its processes from others'.
  const w = await agentWorld(t, { remoteId: `cancel-${process.pid}` });
  const l = await launcher(t, w.store);
  await assertCancelsLeaveNothing(l, w.remoteId, (script) => new Promise((resolve, reject) => {
    execFile('/bin/sh', ['-c', script], (e, stdout) => (e ? reject(e) : resolve(stdout)));
  }));
});

// Invariant: an agent remote is never asked its OS: a stored `/` with no verdict
// goes out as stored, with the agent offline and online, and nothing runs on it.
test('describeRemote for an agent remote sends a stored / and checks nothing', { skip }, async (t) => {
  const store = await agentStore(t);
  const secret = newSecret();
  const mirror = { root: '/', exclude: ['/proc'] };
  await writeRecord(store, agentRecord('ag', secret, { mirror }));
  const broker = await startBroker(t, store);
  // A `uname` on the agent's PATH that logs every call and claims Windows, so a
  // check would show both in the log and in the frame.
  const shim = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-uname-'));
  t.after(() => fs.rm(shim, { recursive: true, force: true }));
  const calls = path.join(shim, 'calls');
  await fs.writeFile(path.join(shim, 'uname'),
    `#!/bin/sh\necho called >> '${calls}'\necho MINGW64_NT\n`, { mode: 0o755 });
  const l = await launcher(t, store);
  const ask = async (id) => {
    l.send({ type: 'describeRemote', id, remoteId: 'ag' });
    return l.waitFor(f => f.id === id);
  };
  const sent = id => ({ type: 'remoteDescriptor', id, mirrorRoot: '/', exclude: ['/proc'] });

  assert.deepEqual(await ask('offline'), sent('offline'));
  startAgent(t, { address: broker.address, remoteId: 'ag', secret, env: { PATH: `${shim}:${process.env.PATH}` } });
  await connected(broker.sock, 'ag');
  assert.deepEqual(await ask('online'), sent('online'));
  assert.equal(existsSync(calls), false, 'no check ran');
  // NON-VACUOUS: a command on this agent does reach the shim.
  exec(l, 'e', 'ag', { argv: ['uname', '-s'] });
  await settled(l, 'e');
  assert.equal(textOf(l, 'e'), 'MINGW64_NT\n');
});
