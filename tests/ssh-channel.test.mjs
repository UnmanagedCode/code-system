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
import { Launcher, record, tempStore, writeRecord } from './helpers.mjs';

// `$CTL/refuse` makes it refuse a connection of its own, as a server at its
// login limit does, while a session on the master still works.
const STAND_IN = `#!/bin/sh
own=shared
for a in "$@"; do [ "$a" = ControlPath=none ] && own=own; last=$a; done
printf '%s\\n' "$own" >> "$CTL/calls"
if [ "$own" = own ] && [ -e "$CTL/refuse" ]; then echo 'ssh: connect to host h port 22: Connection refused' >&2; exit 255; fi
exec /bin/sh -c "$last"
`;

async function rig(t, env = {}, over = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-sshchan-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const ssh = path.join(dir, 'ssh');
  await fs.writeFile(ssh, STAND_IN, { mode: 0o755 });
  const store = await tempStore();
  t.after(() => store.cleanup());
  await writeRecord(store.dir, record('alpha', { kind: 'ssh', config: { host: 'h' }, enabled: true, ...over }));
  const l = new Launcher(['--kind', 'ssh'], {
    CODE_SYSTEM_STORE: store.dir, CODE_SYSTEM_SSH: JSON.stringify([ssh]), CTL: dir, ...env,
  });
  t.after(() => l.kill());
  await l.hello();
  const calls = async () => (await fs.readFile(path.join(dir, 'calls'), 'utf8').catch(() => ''))
    .split('\n').filter(Boolean);
  return { dir, l, calls };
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
// op, on the per-op path.
test('when no channel can open, ops answer on the per-op path', async (t) => {
  const r = await rig(t);
  await fs.writeFile(path.join(r.dir, 'refuse'), '');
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
