// THE FILE SHELLS OF THE SSH KIND, the real pool over a stand-in client. Each title names
// the invariant it pins. What a refused login does is tests/ssh-login.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { createPools } from '../src/launcher/pool.mjs';
import { createSshTransport } from '../src/launcher/kinds/ssh.mjs';
import { controlPathFor } from '../src/launcher/kinds/sshclient.mjs';
import { UNREACHABLE, sshRig } from './fakeSsh.mjs';
import { alive, held, running, until } from './shellFixture.mjs';
import { stubWindowsSsh } from './windowsSsh.mjs';

const times = (n, f) => Array.from({ length: n }, (_, i) => f(i));

test('all shells of a remote share one login', async (t) => {
  const r = await sshRig(t);
  const ops = times(6, () => r.run(held(r.at('gate'), 'echo ok'), { cap: 3 }));
  await until(async () => await running(r.at('gate')) === 3, 'three shells');
  await r.set('gate');
  assert.deepEqual(await Promise.all(ops), times(6, () => 'ok\n'));
  assert.deepEqual(await r.logins(), ['master']);
});

test('file shells and commands never share a connection', async (t) => {
  const r = await sshRig(t);
  await r.transport.connect(r.config);
  const commands = controlPathFor(r.config);
  await r.run('true');
  assert.deepEqual([(await r.logins()).length, r.sockets().length], [2, 1]);
  await Promise.all(r.pools.close());
  assert.deepEqual(r.sockets(), [], 'the file shells close their own');
  assert.ok(alive(Number(await fs.readFile(commands, 'utf8'))), 'and only that');
});

test('a session the server refuses never logs in by itself, and every operation is served', async (t) => {
  const r = await sshRig(t);
  await r.set('maxsessions', '2');
  const ops = times(8, () => r.run(held(r.at('gate'), 'echo ok'), { cap: 4 }));
  await until(async () => await running(r.at('gate')) === 2, 'two shells');
  await r.set('gate');
  assert.deepEqual(await Promise.all(ops), times(8, () => 'ok\n'));
  assert.deepEqual(await r.logins(), ['master']);
});

test('a socket whose connection died is cleared, and one new login serves the next operation', async (t) => {
  const r = await sshRig(t);
  const shell = Number(await r.run('echo $$'));
  const [socket] = r.sockets();
  process.kill(Number(await fs.readFile(socket, 'utf8')), 'SIGKILL');
  process.kill(shell, 'SIGKILL');
  await until(() => !alive(shell), 'the shell to die');
  // The pool may still hand an operation to a shell it has not seen end.
  await until(() => r.run('echo ok').then((out) => out === 'ok\n', () => false), 'an answer');
  assert.deepEqual(r.sockets(), [socket]);
  assert.deepEqual(await r.logins(), ['master', 'master']);
});

test('closing after the connection died leaves no socket behind', async (t) => {
  const r = await sshRig(t);
  await r.run('true');
  const [socket] = r.sockets();
  const master = Number(await fs.readFile(socket, 'utf8'));
  process.kill(master, 'SIGKILL');
  await until(() => !alive(master), 'the connection to die');
  assert.deepEqual(r.sockets(), [socket]);
  await Promise.all(r.pools.close());
  assert.deepEqual(r.sockets(), []);
});

test('an unreachable host is ENOREMOTE after one try, and is tried again', async (t) => {
  const r = await sshRig(t);
  await r.set('fail', UNREACHABLE);
  const codes = await Promise.all(times(5, () => r.run('true').then(() => 'ran', (e) => e.code)));
  assert.deepEqual(codes, times(5, () => 'ENOREMOTE'));
  assert.equal((await r.logins()).length, 1);
  await r.clear('fail');
  assert.equal(await r.run('echo ok'), 'ok\n');
  assert.equal((await r.logins()).length, 2);
});

test('closing during a login ends it, and leaves no connection', async (t) => {
  const r = await sshRig(t);
  await r.set('hang');
  const op = r.run('true').then(() => 'ran', (e) => e.code);
  await until(async () => (await r.logins()).length === 1, 'the login');
  const [client] = (await r.lines('pids')).map(Number);
  const closing = r.pools.close();
  assert.equal(await op, 'ETRANSPORT');
  await Promise.all(closing);
  await until(() => !alive(client), 'the client to die');
  assert.deepEqual(r.sockets(), []);
});

test('a control directory others can write to is refused before any login', async (t) => {
  const r = await sshRig(t);
  await fs.mkdir(r.controlDir());
  await fs.chmod(r.controlDir(), 0o777);
  await assert.rejects(r.run('true'), { code: 'ETRANSPORT', message: /group- or world-accessible/ });
  assert.deepEqual(await r.logins(), []);
});

// ---- a Windows host whose login shell is cmd.exe

async function windowsRig(t, over) {
  const r = await sshRig(t);
  const stub = await stubWindowsSsh(t, { cmd: true, ...over });
  const pools = createPools({ transport: createSshTransport({ cli: stub.cli }), reap: async () => {}, silenceMs: 6_000 });
  t.after(() => Promise.all(pools.close()));
  const run = (remoteId, loginShell, op) => pools.run({ remoteId, loginShell, config: r.config }, op);
  return { stub, run };
}

test('two cards on one cmd.exe login each see their own CC_REMOTE, a shell each', async (t) => {
  const { stub, run } = await windowsRig(t);
  for (const id of ['one', 'two', 'one', 'two']) {
    assert.equal((await run(id, 'cmd', { script: 'printf %s "$CC_REMOTE"' })).stdout.toString(), id);
  }
  assert.equal((await stub.commands()).length, 2);
  assert.deepEqual(await stub.ran(), [], 'cmd.exe itself ran nothing');
});

test('a payload arrives whole through a cmd.exe login', async (t) => {
  const { run } = await windowsRig(t);
  const payload = Buffer.alloc(300_000, 'line\n');
  assert.equal((await run('one', 'cmd', { script: `head -c ${payload.length} | cksum`, payload })).stdout.toString(),
    (await run('one', 'cmd', { script: `yes line | head -c ${payload.length} | cksum` })).stdout.toString());
});

test('a host that answers with cmd.exe where Git Bash was found runs nothing, and the error says why', async (t) => {
  const { stub, run } = await windowsRig(t);
  await assert.rejects(run('one', 'git-bash', { script: 'true' }), { code: 'EUNKNOWN', message: /cmd\.exe.*Nothing was run.*Disconnect and Connect/ });
  assert.deepEqual(await stub.ran(), []);
});
