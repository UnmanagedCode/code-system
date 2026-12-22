// THE SSH KIND ON A HELD-OPEN CHANNEL, through the shipped launcher, with no ssh
// server: a stand-in `ssh` runs its last argument on this machine, as sshd's
// login shell would, and logs one line per invocation. What a real client and
// server do is tests/ssh-live.test.mjs.
//
// Every test names the invariant it pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChannelPool } from '../src/launcher/channel.mjs';
import { createSshTransport } from '../src/launcher/kinds/ssh.mjs';
import { Launcher, record, safeKill, tempStore, writeRecord } from './helpers.mjs';
import { stubWindowsSsh } from './windowsSsh.mjs';

// `$CTL/master` is a live master. `$CTL/refuse` makes it refuse a connection of
// its own, as a server at its login limit does, while a session on the master
// still works; `$CTL/hold` holds such a login back, and `$CTL/hang` hangs it.
// The pid of each such client is added to `$CTL/own`.
const STAND_IN = `#!/bin/sh
own=shared; check=
for a in "$@"; do [ "$a" = ControlPath=none ] && own=own; [ "$a" = -O ] && check=1; last=$a; done
if [ -n "$check" ]; then
  if [ -e "$CTL/hangcheck" ]; then echo $$ >> "$CTL/checks"; exec sleep 30; fi
  [ -e "$CTL/master" ] && exit 0
  echo 'Control socket connect(x): No such file or directory' >&2; exit 255
fi
printf '%s\\n' "$own" >> "$CTL/calls"
if [ "$own" = own ]; then
  echo $$ >> "$CTL/own"
  if [ -e "$CTL/dead" ]; then echo 'ssh: connect to host h port 22: Connection refused' >&2; exit 255; fi
  if [ -e "$CTL/hang" ]; then exec sleep 30; fi
  while [ -e "$CTL/hold" ]; do sleep 0.02; done
fi
if [ "$own" = own ] && [ -e "$CTL/refuse" ]; then echo 'ssh: connect to host h port 22: Connection refused' >&2; exit 255; fi
exec /bin/sh -c "$last"
`;

// `uname`, which the host check runs, blocks while `$CTL/gate` exists and adds
// its pid to `$CTL/uname.pids`.
const UNAME = `#!/bin/sh
echo $$ >> "$CTL/uname.pids"
while [ -e "$CTL/gate" ]; do sleep 0.02; done
exec /bin/uname "$@"
`;

async function rig(t, env = {}, over = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-sshchan-'));
  const lines = async (name) => (await fs.readFile(path.join(dir, name), 'utf8').catch(() => ''))
    .split('\n').filter(Boolean);
  t.after(async () => {
    for (const pid of [...await lines('own'), ...await lines('checks')]) safeKill(Number(pid));
    await fs.rm(dir, { recursive: true, force: true });
  });
  const ssh = path.join(dir, 'ssh');
  await fs.writeFile(ssh, STAND_IN, { mode: 0o755 });
  await fs.writeFile(path.join(dir, 'uname'), UNAME, { mode: 0o755 });
  const store = await tempStore();
  t.after(() => store.cleanup());
  await writeRecord(store.dir, record('alpha', { kind: 'ssh', config: { host: 'h' }, enabled: true, ...over }));
  const l = new Launcher(['--kind', 'ssh'], {
    CODE_SYSTEM_STORE: store.dir, CODE_SYSTEM_SSH: JSON.stringify([ssh]), CTL: dir, PATH: `${dir}:${process.env.PATH}`, ...env,
  });
  t.after(() => l.kill());
  await l.hello();
  const set = (name) => fs.writeFile(path.join(dir, name), '');
  const clear = (name) => fs.rm(path.join(dir, name), { force: true });
  return { dir, l, lines, set, clear, calls: () => lines('calls') };
}

// Ten derivations, a write and a read of what it wrote, one at a time. Answers
// what cc would see of each.
async function work({ dir, l }) {
  const answers = [];
  const settled = (id, types) => l.waitFor(f => f.id === id && types.includes(f.type));
  const of = (id, type) => l.frames.filter(f => f.id === id && f.type === type)
    .map(f => Buffer.from(f.dataB64, 'base64').toString('utf8')).join('');
  for (let i = 0; i < 10; i++) {
    const id = `d${i}`;
    l.send({
      type: 'exec', id, remoteId: 'alpha', cwd: '/', stdin: 'ignore',
      argv: ['env', 'LC_ALL=C', 'find', '/etc', '-maxdepth', '0', '-printf', '%y\\t%m\\t%s\\t%T@\\t%l\\n'],
    });
    const f = await settled(id, ['exit', 'error']);
    answers.push([f.type, f.code, of(id, 'stdout'), of(id, 'stderr')]);
  }
  const file = path.join(dir, 'written');
  l.send({ type: 'writeFile', id: 'w', remoteId: 'alpha', path: file, atomic: true });
  l.send({ type: 'data', id: 'w', seq: 0, dataB64: Buffer.from('hello\0there\n').toString('base64') });
  l.send({ type: 'end', id: 'w' });
  answers.push((await settled('w', ['writeFileResult', 'error'])).type);
  l.send({ type: 'readFile', id: 'r', remoteId: 'alpha', path: file });
  const end = await settled('r', ['end', 'error']);
  answers.push([end.type, of('r', 'data')]);
  return answers;
}

const expectWork = (answers) => {
  assert.equal(answers.length, 12);
  for (const [type, code, stdout, stderr] of answers.slice(0, 10)) {
    assert.deepEqual([type, code, stderr], ['exit', 0, '']);
    assert.match(stdout, /^d\t/);
  }
  assert.deepEqual(answers.slice(10), ['writeFileResult', ['end', 'hello\0there\n']]);
};

async function finish({ l }) {
  l.closeStdin();
  await l.exited;
}

// PINS that admitted ops ride one held shell: twelve ops cost one connection.
test('ten derivations, a write and a read cost one ssh invocation', async (t) => {
  const r = await rig(t);
  expectWork(await work(r));
  assert.deepEqual(await r.calls(), ['own']);
  await finish(r);
});

// PINS the off switch: today's path, one invocation per op, and no pool at all.
test('CODE_SYSTEM_CHANNEL=0: one invocation per op, no census line, same answers', async (t) => {
  const r = await rig(t, { CODE_SYSTEM_CHANNEL: '0' });
  expectWork(await work(r));
  assert.deepEqual(await r.calls(), Array.from({ length: 12 }, () => 'shared'));
  await finish(r);
  assert.doesNotMatch(r.l.stderr, /channel carried/);
});

// PINS the fallback: a host that takes no further connection still answers every
// op, on the per-op path over the live master.
test('when no channel can open, ops answer over the master', async (t) => {
  const r = await rig(t);
  await r.set('master');
  await r.set('refuse');
  expectWork(await work(r));
  const calls = await r.calls();
  assert.ok(calls.includes('own'), 'a channel was tried');
  assert.equal(calls.filter(c => c === 'shared').length, 12);
  await finish(r);
});

// PINS that ssh's live host check is one of the channel's ops: asking twice costs
// one connection.
test('the host check of describeRemote rides the held shell', async (t) => {
  const r = await rig(t, {}, { mirror: { root: '/', exclude: [] } });
  for (const id of ['h1', 'h2']) {
    r.l.send({ type: 'describeRemote', id, remoteId: 'alpha' });
    assert.equal((await r.l.waitFor(f => f.id === id)).type, 'remoteDescriptor');
  }
  assert.deepEqual(await r.calls(), ['own']);
  await finish(r);
});

// Remotes on one login of a Windows host whose login shell is cmd.exe.
async function cmdRig(t, remotes, { env = {}, ...host } = {}) {
  const store = await tempStore();
  t.after(() => store.cleanup());
  const stub = await stubWindowsSsh(t, { cmd: true, ...host });
  for (const [id, loginShell] of Object.entries(remotes)) {
    await writeRecord(store.dir, record(id, {
      kind: 'ssh', config: { host: 'h' }, baseline: { state: 'ok', fingerprint: 'f', missing: [], checkedAt: null, loginShell },
    }));
  }
  const l = new Launcher(['--kind', 'ssh'], { CODE_SYSTEM_STORE: store.dir, CODE_SYSTEM_SSH: stub.env, ...env });
  t.after(() => l.kill());
  await l.hello();
  return { l, stub, store };
}

// PINS that what goes on stdin is part of which channel an op may ride: on a
// cmd.exe host two cards on one login have the same argv, and only that tells them
// apart. Each stays on its one held shell.
test('two cards on one cmd.exe login each see their own CC_REMOTE', async (t) => {
  const stub = await stubWindowsSsh(t, { cmd: true });
  const pool = new ChannelPool({ transport: createSshTransport({ cli: stub.cli }) });
  t.after(() => pool.close());
  for (const remoteId of ['one', 'two', 'one', 'two']) {
    const res = await pool.tryRun({
      config: { host: 'h' }, remoteId, loginShell: 'cmd', token: 'tok', script: 'printf %s "$CC_REMOTE"',
    });
    assert.equal(res?.stdout.toString(), remoteId);
  }
  assert.equal((await stub.commands()).length, 2, 'one held shell per card');
});

// PINS that the launcher carries the stored fact to the channel, and that a payload
// behind the head arrives whole.
test('file operations on a cmd.exe host ride one held shell', async (t) => {
  const { l, stub, store } = await cmdRig(t, { alpha: 'cmd' });
  expectWork(await work({ dir: store.dir, l }));
  assert.equal((await stub.commands()).length, 1);
  assert.deepEqual(await stub.ran(), []);
  await finish({ l });
});

// PINS that a stale fact is safe on the channel path too, and as clear.
test('a channel to a host that now answers with cmd.exe runs nothing, and the read says why', async (t) => {
  const { l, stub } = await cmdRig(t, { alpha: 'git-bash' });
  l.send({ type: 'readFile', id: 'r', remoteId: 'alpha', path: '/etc/hostname' });
  const end = await l.waitFor(f => f.id === 'r');
  assert.equal(end.type, 'error');
  assert.match(end.message, /cmd\.exe.*Nothing was run.*Disconnect and Connect/);
  assert.deepEqual(await stub.ran(), []);
  await finish({ l });
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function until(pred, what) {
  const deadline = Date.now() + 8_000;
  while (!(await pred())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise(res => setTimeout(res, 10));
  }
}

// PINS that an op the pool gives back still goes the way cmd.exe needs: it succeeds
// on its own session.
test('with no channel to be had, a file operation on a cmd.exe host still works', async (t) => {
  const { l, stub, store } = await cmdRig(t, { alpha: 'cmd' }, { ownConnections: false });
  const file = path.join(store.dir, 'x');
  await fs.writeFile(file, 'hello');
  l.send({ type: 'readFile', id: 'r', remoteId: 'alpha', path: file });
  const end = await l.waitFor(f => f.id === 'r' && ['end', 'error'].includes(f.type));
  assert.equal(end.type, 'end', end.message);
  assert.equal(Buffer.from(l.frames.find(f => f.id === 'r' && f.type === 'data').dataB64, 'base64').toString(), 'hello');
  assert.equal((await stub.commands()).length, 2, 'a channel was tried, then one session');
  assert.deepEqual(await stub.ran(), []);
  await finish({ l });
});

// PINS that cancelling an op a held shell is running ends it on a cmd.exe host: the
// reap goes the way that host needs. The op blocks in a tool of ours, `tool`, first
// on PATH, which only the reap can end.
for (const [what, tool, frame] of [
  ['an exec', 'find', { type: 'exec', cwd: '/', stdin: 'ignore', argv: ['env', 'LC_ALL=C', 'find', '/etc', '-maxdepth', '0', '-printf', '%y\\t%m\\t%s\\t%T@\\t%l\\n'] }],
  ['a file operation', 'base64', { type: 'readFile', path: '/etc/passwd' }],
]) {
  test(`${what} cancelled on a cmd.exe host's held shell is reaped there`, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-cmdreap-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const pidFile = path.join(dir, 'pid');
    await fs.writeFile(path.join(dir, tool), `#!/bin/sh\necho $$ > "${pidFile}.new"; mv "${pidFile}.new" "${pidFile}"\nexec sleep 60\n`, { mode: 0o755 });
    const { l, stub } = await cmdRig(t, { alpha: 'cmd' }, { env: { PATH: `${dir}:${process.env.PATH}` } });
    l.send({ ...frame, id: 'x', remoteId: 'alpha' });
    const pidOf = () => fs.readFile(pidFile, 'utf8').then(Number, () => 0);
    await until(pidOf, 'the op to run');
    const pid = await pidOf();
    t.after(() => safeKill(pid));
    assert.equal((await stub.commands()).length, 1, 'it runs on the held shell');
    l.send({ type: 'close', id: 'x' });
    await until(() => !alive(pid), 'the op to die on the host');
    await finish({ l });
    assert.doesNotMatch(l.stderr, /reap failed/);
    assert.deepEqual(await stub.ran(), []);
  });
}

const readFrame = (id) => ({ type: 'readFile', id, remoteId: 'alpha', path: '/etc/hostname' });

// PINS that a launcher leaves no client behind, one still logging in included.
for (const [how, stop] of [['stdin ends', (l) => l.closeStdin()], ['it is told to stop', (l) => l.kill('SIGTERM')]]) {
  test(`an open that hangs is killed when ${how}`, async (t) => {
    const r = await rig(t);
    await r.set('hang');
    r.l.send(readFrame('r'));
    await until(async () => (await r.lines('own')).length === 1, 'the login to start');
    const pid = Number((await r.lines('own'))[0]);
    stop(r.l);
    await r.l.exited;
    await until(() => !alive(pid), 'the client to die');
  });
}

// PINS that an exec frame a failed login answers says what the per-op path says.
test('an unreachable host answers an admitted exec as the per-op path does, after one dial', async (t) => {
  const derivation = { type: 'exec', remoteId: 'alpha', cwd: '/', stdin: 'ignore', argv: ['env', 'LC_ALL=C', 'readlink', '-v', '--', '/etc'] };
  const answer = async (env) => {
    const r = await rig(t, env);
    await fs.writeFile(path.join(r.dir, 'ssh'),
      `#!/bin/sh\nfor a in "$@"; do [ "$a" = -O ] && exit 255; done\necho dial >> "$CTL/calls"\n`
      + `echo 'ssh: connect to host h port 22: Connection refused' >&2; exit 255\n`);
    r.l.send({ ...derivation, id: 'e' });
    const f = await r.l.waitFor(x => x.id === 'e' && ['exit', 'error'].includes(x.type));
    return { frame: f, dials: (await r.calls()).length };
  };
  const without = await answer({ CODE_SYSTEM_CHANNEL: '0' });
  assert.equal(without.frame.code, 'ENOREMOTE');
  assert.deepEqual(await answer({}), without);
});

// The host check on the held shell. A mirror rooted at `/` with no stored
// verdict is what asks for it.
const HOST_CHECK = { mirror: { root: '/', exclude: [] } };
const ask = (r, id) => r.l.send({ type: 'describeRemote', id, remoteId: 'alpha' });
const answered = (r, id) => r.l.waitFor(f => f.id === id);

// PINS that a check whose channel dies is an error, and that a later ask answers.
test('a host check whose channel dies is an error, and the next ask answers', async (t) => {
  const r = await rig(t, {}, HOST_CHECK);
  await r.set('gate');
  ask(r, 'h1');
  await until(async () => (await r.lines('uname.pids')).length === 1, 'the check to run');
  process.kill(Number((await r.lines('own'))[0]), 'SIGKILL');
  const err = await answered(r, 'h1');
  assert.equal(err.type, 'error');
  assert.equal(err.code, 'ETRANSPORT');
  assert.match(err.message, /could not check whether this host runs Windows/);
  await r.clear('gate');
  ask(r, 'h2');
  assert.equal((await answered(r, 'h2')).type, 'remoteDescriptor');
  await finish(r);
});

// PINS that `close` on a check running on the channel kills it and silences its id.
test('close while the host check runs on the channel ends it with no frame', async (t) => {
  const r = await rig(t, {}, HOST_CHECK);
  await r.set('gate');
  ask(r, 'h1');
  await until(async () => (await r.lines('uname.pids')).length === 1, 'the check to run');
  const pid = Number((await r.lines('uname.pids'))[0]);
  r.l.send({ type: 'close', id: 'h1' });
  await until(() => !alive(pid), 'the check to die');
  await r.clear('gate');
  ask(r, 'h2');
  assert.equal((await answered(r, 'h2')).type, 'remoteDescriptor');
  assert.deepEqual(r.l.frames.filter(f => f.id === 'h1'), []);
  await finish(r);
});

// PINS that `close` on a check still waiting for its channel means it never runs.
test('close while the host check waits for the open: it never runs and says nothing', async (t) => {
  const r = await rig(t, {}, HOST_CHECK);
  await r.set('hold');
  ask(r, 'h1');
  await until(async () => (await r.lines('own')).length === 1, 'the open to start');
  r.l.send({ type: 'close', id: 'h1' });
  await r.clear('hold');
  ask(r, 'h2');
  assert.equal((await answered(r, 'h2')).type, 'remoteDescriptor');
  assert.equal((await r.lines('uname.pids')).length, 1, 'only the second ask ran it');
  assert.deepEqual(r.l.frames.filter(f => f.id === 'h1'), []);
  await finish(r);
});

// PINS that the control check after a failed open dies with the launcher too.
for (const [how, stop] of [['stdin ends', (l) => l.closeStdin()], ['it is told to stop', (l) => l.kill('SIGTERM')]]) {
  test(`a control check that hangs is killed when ${how}`, async (t) => {
    const r = await rig(t);
    await r.set('dead');
    await r.set('hangcheck');
    r.l.send(readFrame('r'));
    await until(async () => (await r.lines('checks')).length === 1, 'the check to start');
    const pid = Number((await r.lines('checks'))[0]);
    stop(r.l);
    await r.l.exited;
    await until(() => !alive(pid), 'the check to die');
  });
}
