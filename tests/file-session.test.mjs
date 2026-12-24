// WHAT THE LAUNCHER DOES IN A REMOTE'S FILE SHELLS, over its real frame loop and the fake
// kind on this machine: marked commands, reads, writes, lists and the resize relay. Each
// title names the invariant it pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { CHUNK_BYTES } from '../src/launcher/protocol.mjs';
import { CHANNEL_CAP } from '../src/launcher/pool.mjs';
import { probePtyHelper } from '../src/launcher/ptyhost.mjs';
import { FAKE_TRANSPORT, Launcher, record, tempStore, writeRecord } from './helpers.mjs';
import { alive, held, running, scratch, until } from './shellFixture.mjs';

const TERMINAL = ['exit', 'end', 'error', 'writeFileResult'];

async function rig(t, { over = {}, env = {} } = {}) {
  const store = await tempStore();
  // Registered ahead of the folder's removal: the launcher's last reap writes in it.
  let l = null;
  t.after(async () => { l?.closeStdin(); await l?.exited; await store.cleanup(); });
  const dir = await scratch(t);
  const at = (name) => path.join(dir, name);
  await fs.mkdir(at('opens'));
  await writeRecord(store.dir, record('alpha', over));
  l = new Launcher(['--kind', 'fake'], {
    CODE_SYSTEM_STORE: store.dir, CODE_SYSTEM_FAKE_TRANSPORT: FAKE_TRANSPORT,
    CODE_SYSTEM_FAKE_SHELL_OPENS: at('opens'), CODE_SYSTEM_FAKE_REAP_LOG: at('reaps'), ...env,
  });
  await l.hello();
  const of = (id) => l.frames.filter((f) => f.id === id);
  return {
    l, store, dir, at, of,
    opened: async () => (await fs.readdir(at('opens'))).length,
    reaps: async () => (existsSync(at('reaps')) ? (await fs.readFile(at('reaps'), 'utf8')).trim().split('\n').map(JSON.parse) : []),
    mark: (id, argv) => l.send({ type: 'exec', id, remoteId: 'alpha', cwd: '/', argv, stdin: 'ignore', fileOp: true }),
    sh(id, script) { this.mark(id, ['/bin/sh', '-c', script]); },
    ended: (id) => l.waitFor((f) => f.id === id && TERMINAL.includes(f.type)),
    text: (id, type = 'stdout') => Buffer.concat(of(id).filter((f) => f.type === type).map((f) => Buffer.from(f.dataB64, 'base64'))).toString(),
    set: (name) => fs.writeFile(at(name), ''),
  };
}

test('a marked command runs in a file shell and an unmarked one never does', async (t) => {
  const r = await rig(t);
  const argv = ['/bin/sh', '-c', 'echo "[$1] $CC_REMOTE"; echo warn >&2; exit 3', 'sh', "it's  *"];
  r.l.send({ type: 'exec', id: 'own', remoteId: 'alpha', cwd: '/', argv, stdin: 'ignore' });
  assert.equal((await r.ended('own')).code, 3);
  assert.equal(await r.opened(), 0);
  for (const id of ['one', 'two']) {
    r.mark(id, argv);
    const end = await r.ended(id);
    assert.deepEqual(end, { type: 'exit', id, code: 3, signal: null, timedOut: false });
    assert.deepEqual([r.text(id), r.text(id, 'stderr')], [r.text('own'), r.text('own', 'stderr')]);
  }
  assert.equal(await r.opened(), 1, 'one shell served both');
});

test('a marked command cannot change the shell for the next one', async (t) => {
  const r = await rig(t);
  r.mark('cd', ['cd', '/usr']);
  await r.ended('cd');
  r.mark('pwd', ['pwd', '-P']);
  await r.ended('pwd');
  assert.equal(r.text('pwd'), '/\n');
  assert.equal(await r.opened(), 1);
});

test('the output of a marked command travels in numbered pieces', async (t) => {
  const r = await rig(t);
  const size = CHUNK_BYTES * 2 + 5;
  r.mark('big', ['head', '-c', String(size), '/dev/zero']);
  assert.equal((await r.ended('big')).code, 0);
  const pieces = r.of('big').filter((f) => f.type === 'stdout');
  assert.deepEqual(pieces.map((f) => [f.seq, Buffer.from(f.dataB64, 'base64').length]), [[0, CHUNK_BYTES], [1, CHUNK_BYTES], [2, 5]]);
});

// Two that run and one that waits, on a remote with two shells. `pid` is a process of the first.
async function busy(t) {
  const r = await rig(t, { over: { maxChannels: 2 } });
  const script = (name) => `echo $$ > '${r.at(name)}'; ${held(r.at('gate'), `echo done > '${r.at(name)}.done'`)}`;
  r.sh('runs', script('runs'));
  r.sh('other', script('other'));
  await until(async () => await running(r.at('gate')) === 2, 'both to run');
  r.sh('waits', script('waits'));
  return { ...r, pid: Number(await fs.readFile(r.at('runs'), 'utf8')) };
}

const neverRan = (r, name) => assert.equal(existsSync(r.at(name)), false, `${name} never ran`);

test('close ends a marked command that runs, withdraws one that waits, and neither says another word', async (t) => {
  const r = await busy(t);
  for (const id of ['waits', 'runs']) r.l.send({ type: 'close', id });
  await until(() => !alive(r.pid), 'the command to end');
  await until(async () => (await r.reaps()).length === 1, 'its reap');
  await r.set('gate');
  assert.equal((await r.ended('other')).code, 0, 'the one beside it went on');
  r.sh('after', 'echo ok');
  await r.ended('after');
  assert.deepEqual([r.of('runs'), r.of('waits')], [[], []]);
  neverRan(r, 'waits');
  assert.equal((await r.reaps()).length, 1);
});

test('signal answers an exit with that signal, and says when something may have survived', async (t) => {
  const r = await busy(t);
  for (const [id, signal] of [['waits', 'SIGTERM'], ['runs', 'SIGKILL']]) r.l.send({ type: 'signal', id, signal, processGroup: true });
  assert.deepEqual(await r.ended('waits'), { type: 'exit', id: 'waits', code: 1, signal: 'SIGTERM', timedOut: false });
  assert.deepEqual(await r.ended('runs'),
    { type: 'exit', id: 'runs', code: 1, signal: 'SIGKILL', timedOut: false, descendantsMaySurvive: true });
  await until(() => !alive(r.pid), 'the command to end');
  await r.set('gate');
  await r.ended('other');
  neverRan(r, 'waits');
});

test('detach forgets a marked command, which finishes', async (t) => {
  const r = await busy(t);
  r.l.send({ type: 'detach', id: 'runs' });
  // Frames are read in order, and this one needs no shell.
  r.l.send({ type: 'exec', id: 'read', remoteId: 'alpha', cwd: '/', argv: ['true'], stdin: 'ignore' });
  await r.ended('read');
  r.sh('behind', 'echo ok');
  await r.set('gate');
  await until(() => existsSync(`${r.at('runs')}.done`), 'the command to finish');
  await r.ended('behind');
  assert.deepEqual(r.of('runs'), []);
  assert.deepEqual(await r.reaps(), []);
});

test('signal and detach leave a read alone', async (t) => {
  const r = await rig(t);
  await fs.writeFile(r.at('f'), 'content');
  for (const type of ['signal', 'detach']) {
    r.l.send({ type: 'readFile', id: type, remoteId: 'alpha', path: r.at('f') });
    r.l.send({ type, id: type, signal: 'SIGKILL' });
    assert.equal((await r.ended(type)).type, 'end');
    assert.equal(r.text(type, 'data'), 'content');
  }
});

// The entries of each path of a list, and the `pathResult`s, as they came.
function answers(frames) {
  const paths = [];
  let names = [];
  for (const f of frames) {
    if (f.type === 'entry') names.push(Buffer.from(f.nameB64, 'base64').toString());
    if (f.type !== 'pathResult') continue;
    paths.push({ names: names.sort(), code: f.code, over: f.over, mode: f.entry && (f.entry.mode & 0o777) });
    names = [];
  }
  return paths;
}

test('a list answers each path in order and ends once, and two at a time stay apart', async (t) => {
  const r = await rig(t);
  await fs.mkdir(r.at('one'), { mode: 0o755 });
  await fs.mkdir(r.at('two'), { mode: 0o750 });
  for (const f of ['one/a', 'one/b', 'two/c', 'two/d', 'two/e']) await fs.writeFile(r.at(f), '');
  const paths = (...o) => o.map(([name, list]) => ({ path: r.at(name), ...(list ? { list } : {}) }));
  r.l.send({ type: 'listEntries', id: 'x', remoteId: 'alpha', paths: paths(['one', true], ['gone', true], ['two']) });
  r.l.send({ type: 'listEntries', id: 'y', remoteId: 'alpha', paths: paths(['two', true], ['one', true]), maxEntries: 2 });
  for (const id of ['x', 'y']) assert.equal((await r.ended(id)).type, 'end');
  assert.deepEqual(answers(r.of('x')), [
    { names: ['a', 'b'], code: undefined, over: undefined, mode: 0o755 },
    { names: [], code: 'ENOENT', over: undefined, mode: undefined },
    { names: [], code: undefined, over: undefined, mode: 0o750 },
  ]);
  assert.deepEqual(answers(r.of('y')), [
    { names: [], code: undefined, over: true, mode: 0o750 },
    { names: ['a', 'b'], code: undefined, over: undefined, mode: 0o755 },
  ]);
  assert.equal(r.of('x').filter((f) => f.type === 'end').length, 1);
});

test('a list that cannot be made is one error for its id, and the connection goes on', async (t) => {
  const r = await rig(t);
  r.l.send({ type: 'listEntries', id: 'bad', remoteId: 'alpha', paths: 'nothing' });
  r.l.send({ type: 'listEntries', id: 'nul', remoteId: 'alpha', paths: [{ path: '/a\0b' }] });
  r.l.send({ type: 'listEntries', id: 'gone', remoteId: 'nobody', paths: [{ path: '/' }] });
  for (const [id, code] of [['bad', 'EUNKNOWN'], ['nul', 'EUNKNOWN'], ['gone', 'ENOREMOTE']]) {
    assert.equal((await r.ended(id)).code, code);
    assert.equal(r.of(id).length, 1);
  }
  r.sh('after', 'echo ok');
  assert.equal((await r.ended('after')).code, 0);
});

test('a list is held to the fence in every one of its paths', async (t) => {
  const dir = await scratch(t);
  const l = new Launcher(['--kind', 'host', '--remote', `a=${dir}`], { CODE_SYSTEM_ALLOW_HOST_KIND: '1' });
  t.after(() => l.kill());
  await l.hello();
  l.send({ type: 'listEntries', id: 'in', remoteId: 'a', paths: [{ path: dir, list: true }] });
  assert.equal((await l.waitFor((f) => f.id === 'in' && TERMINAL.includes(f.type))).type, 'end');
  l.send({ type: 'listEntries', id: 'out', remoteId: 'a', paths: [{ path: dir }, { path: '/etc' }] });
  assert.equal((await l.waitFor((f) => f.id === 'out' && TERMINAL.includes(f.type))).code, 'EACCES');
});

test("the remote's stored maxChannels is its limit, a new one from the next operation on, and a bad one the default", async (t) => {
  const r = await rig(t, { over: { maxChannels: CHANNEL_CAP.default + 1 } });
  for (const [stored, cap] of [[CHANNEL_CAP.default + 1, CHANNEL_CAP.default + 1], [2, 2],
    [CHANNEL_CAP.default + 2, CHANNEL_CAP.default + 2], [CHANNEL_CAP.max * 10, CHANNEL_CAP.default]]) {
    await writeRecord(r.store.dir, record('alpha', { maxChannels: stored }));
    const gate = `gate-${stored}`;
    const ids = Array.from({ length: cap + 3 }, (_, i) => `${stored}-${i}`);
    for (const id of ids) r.sh(id, held(r.at(gate)));
    await until(async () => await running(r.at(gate)) >= cap, `${cap} to run`);
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(await running(r.at(gate)), cap);
    await r.set(gate);
    for (const id of ids) assert.equal((await r.ended(id)).code, 0);
  }
});

const probe = await probePtyHelper();

test('a resize is relayed in a file shell', { skip: probe.ok ? false : probe.reason }, async (t) => {
  const r = await rig(t, { env: { CODE_SYSTEM_FAKE_PTY: '1', CODE_SYSTEM_FAKE_PTY_RELAY: '1' } });
  r.l.send({ type: 'exec', id: 't', remoteId: 'alpha', cwd: '/', argv: ['cat'], pty: { cols: 80, rows: 24, term: 'xterm' } });
  await r.l.waitFor((f) => f.id === 't' && f.type === 'ptyStarted');
  assert.equal(await r.opened(), 0);
  r.l.send({ type: 'resize', id: 't', cols: 100, rows: 40 });
  await until(async () => await r.opened() === 1, 'the relay');
  r.l.send({ type: 'close', id: 't' });
});

test('shutdown ends what runs in the shells and reaps it', async (t) => {
  const r = await busy(t);
  r.l.closeStdin();
  assert.deepEqual(await r.l.exited, { code: 0, signal: null });
  assert.equal(alive(r.pid), false);
  assert.equal((await r.reaps()).length, 2);
  neverRan(r, 'waits');
});
