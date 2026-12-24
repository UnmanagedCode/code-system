// WHAT LOGS IN, AND WHAT A REFUSED LOGIN COSTS: the real ssh kind, session and pool over a
// stand-in client that counts logins. A server counts them too, and may lock the
// account. A real sshd counting is tests/ssh-auth-live.test.mjs. Each title names the
// invariant it pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { MASTER } from './fakeMaster.mjs';
import { DENIED, UNREACHABLE, sshRig } from './fakeSsh.mjs';
import { safeKill } from './helpers.mjs';
import { alive, until } from './shellFixture.mjs';

const PASSWORD = 'pw under test';
const times = (n, f) => Array.from({ length: n }, (_, i) => f(i));

async function refusedRig(t, stderr = DENIED) {
  const r = await sshRig(t);
  await r.set('fail', stderr);
  const op = (o = {}) => r.run('echo ok', { over: { password: PASSWORD }, ...o })
    .catch((e) => ({ code: e.code, message: e.message }));
  return { ...r, op };
}

test('a burst with a refused password is one login, and every operation gets its answer', async (t) => {
  const r = await refusedRig(t);
  const answers = await Promise.all(times(10, () => r.op()));
  assert.equal(answers[0].code, 'EUNKNOWN');
  assert.match(answers[0].message, /password.*Disconnect and Connect/);
  assert.deepEqual(answers, times(10, () => answers[0]));
  assert.deepEqual(await r.logins(), ['master']);
});

test('operations one after another are one login too, while the commands\' connection is up', async (t) => {
  const r = await refusedRig(t);
  await r.clear('fail');
  await r.transport.connect({ ...r.config, password: PASSWORD });
  await r.set('fail', DENIED);
  const answers = [];
  for (let i = 0; i < 10; i++) answers.push(await r.op());
  assert.equal(answers[0].code, 'EUNKNOWN');
  assert.deepEqual(answers, times(10, () => answers[0]));
  assert.equal((await r.logins()).length, 2, 'the commands\' own, and one refused');
});

test('another launcher, and another card on the same account, do not log in either', async (t) => {
  const r = await refusedRig(t);
  const first = await r.op();
  assert.deepEqual(await r.op({ pools: r.newPools() }), first);
  assert.deepEqual(await r.op({ remoteId: 'beta' }), first);
  assert.equal((await r.logins()).length, 1);
});

for (const up of [false, true]) {
  test(`Connect lets it be tried once more (already connected: ${up})`, async (t) => {
    const r = await refusedRig(t);
    const connect = async () => { await r.clear('fail'); await r.transport.connect({ ...r.config, password: PASSWORD }); };
    if (up) { await connect(); await r.set('fail', DENIED); }
    await r.op();
    await connect();
    await r.set('fail', DENIED);
    const before = (await r.logins()).length;
    await r.op();
    await r.op();
    assert.equal((await r.logins()).length, before + 1);
    await connect();
    assert.equal(await r.op(), 'ok\n');
  });
}

test('a Connect that is refused itself changes nothing', async (t) => {
  const r = await refusedRig(t);
  const first = await r.op();
  await assert.rejects(r.transport.connect({ ...r.config, password: PASSWORD }));
  assert.deepEqual(await r.op(), first);
  assert.equal((await r.logins()).length, 2);
});

for (const [name, stderr] of [
  ['behind a banner', `Authorised users only.\r\nAll access is logged.\r\n${DENIED}`],
  ['between a banner and a last line', `Authorised users only.\r\n${DENIED}Connection closed by 10.0.0.1 port 22\r\n`],
  ['as too many failures', 'Received disconnect from 10.0.0.1 port 22:2: Too many authentication failures\r\nDisconnected from 10.0.0.1 port 22\r\n'],
]) {
  test(`a refusal counts ${name}`, async (t) => {
    const r = await refusedRig(t, stderr);
    const answers = [await r.op(), await r.op()];
    assert.equal(answers[0].code, 'EUNKNOWN');
    assert.deepEqual(answers[1], answers[0]);
    assert.equal((await r.logins()).length, 1);
  });
}

for (const [name, stderr] of [
  ['an unreachable host', UNREACHABLE],
  ['a timeout', 'ssh: connect to host h port 22: Connection timed out\r\n'],
  ['a dropped handshake', 'kex_exchange_identification: Connection closed by remote host\r\n'],
  ['a host key failure', 'Host key verification failed.\r\n'],
]) {
  test(`${name} is no refusal, and is tried again`, async (t) => {
    const r = await refusedRig(t, stderr);
    await r.op();
    await r.op();
    assert.equal((await r.logins()).length, 2);
    await r.clear('fail');
    assert.equal(await r.op(), 'ok\n');
  });
}

test('a refusal is kept for its own account only', async (t) => {
  const r = await refusedRig(t);
  const accounts = [{}, { host: 'other' }, { user: 'root' }, { port: 2222 }, { password: PASSWORD }];
  for (const over of accounts) { await r.op({ over }); await r.op({ over }); }
  assert.equal((await r.logins()).length, accounts.length);
});

test('nothing on disk holds the password, and only the owner can read what is there', async (t) => {
  const r = await refusedRig(t);
  await r.op();
  const files = (await fs.readdir(r.controlDir())).map((n) => path.join(r.controlDir(), n));
  assert.equal(files.length, 1);
  assert.equal((await fs.stat(files[0])).mode & 0o777, 0o600);
  assert.ok(!(await fs.readFile(files[0], 'utf8')).includes(PASSWORD));
});

test('a refused Connect is remembered: what comes after it does not log in', async (t) => {
  const r = await refusedRig(t);
  await assert.rejects(r.transport.connect({ ...r.config, password: PASSWORD }));
  assert.match((await r.op()).message, /Disconnect and Connect/);
  assert.equal((await r.logins()).length, 1);
});

// ---- through a Session: commands and file operations together

const sh = (script, over = {}) => ({ type: 'exec', argv: ['/bin/sh', '-c', script], stdin: 'ignore', ...over });
const MIXED = [
  sh('echo ok'), sh('echo ok', { fileOp: true }), { type: 'readFile', path: '/etc/hostname' },
  { type: 'listEntries', paths: [{ path: '/etc' }] }, sh('echo ok'),
];
const TEN = [...MIXED, ...MIXED];
const answerOf = ({ type, code, message }) => ({ type, code, message });
const exists = (file) => fs.access(file).then(() => true, () => false);

for (const [how, askAll] of [
  ['at once', (s) => Promise.all(TEN.map(s.ask))],
  ['one after another', async (s) => {
    const all = [];
    for (const f of TEN) all.push(await s.ask(f));
    return all;
  }],
]) {
  test(`ten commands and file operations ${how}, with a refused password: one login, ten answers`, async (t) => {
    const r = await refusedRig(t);
    const answers = (await askAll(r.session({ over: { password: PASSWORD } }))).map(answerOf);
    assert.deepEqual([answers[0].type, answers[0].code], ['error', 'EUNKNOWN']);
    assert.match(answers[0].message, /password.*Disconnect and Connect/);
    assert.deepEqual(answers, times(10, () => answers[0]));
    assert.deepEqual(await r.logins(), ['master']);
  });
}

test('two remotes on one account, at once: one refused login', async (t) => {
  const r = await refusedRig(t);
  const s = r.session();
  const answers = await Promise.all(TEN.map((f, i) => s.ask({ ...f, remoteId: i % 2 ? 'alpha' : 'beta' })));
  assert.ok(answers.every((a) => a.code === 'EUNKNOWN'));
  assert.equal((await r.logins()).length, 1);
});

test('commands reopen a connection that is gone, with one login for all that wait, and none while it is up', async (t) => {
  const r = await sshRig(t);
  const s = r.session();
  await r.transport.connect(r.config);
  await s.ask(sh('true'));
  assert.equal((await r.logins()).length, 1);
  await r.transport.disconnect(r.config);
  const answers = await Promise.all(times(10, () => s.ask(sh('echo ok'))));
  assert.deepEqual(answers.map((a) => a.stdout), times(10, () => 'ok\n'));
  assert.deepEqual(await r.logins(), ['master', 'master']);
});

test('a connection that was killed is reopened, its socket still there', async (t) => {
  const r = await sshRig(t);
  await r.transport.connect(r.config);
  const pid = await r.master(r.shared);
  process.kill(pid, 'SIGKILL');
  await until(() => !alive(pid), 'the connection to die');
  assert.equal((await r.session().ask(sh('echo ok'))).stdout, 'ok\n');
  assert.deepEqual(await r.logins(), ['master', 'master']);
});

test('a host that is down is dialled once for ten waiting commands, and again later', async (t) => {
  const r = await sshRig(t);
  const s = r.session();
  await r.set('fail', UNREACHABLE);
  const answers = await Promise.all(times(10, () => s.ask(sh('true'))));
  assert.deepEqual(answers.map((a) => a.code), times(10, () => 'ENOREMOTE'));
  assert.equal((await r.logins()).length, 1);
  await r.clear('fail');
  assert.equal((await s.ask(sh('echo ok'))).stdout, 'ok\n');
});

test('a command that prints ssh\'s refusal and exits 255 is its own exit, and nothing is remembered', async (t) => {
  const r = await sshRig(t);
  const s = r.session();
  const end = await s.ask(sh("echo 'git@h: Permission denied (publickey).' >&2; exit 255"));
  assert.deepEqual([end.type, end.code], ['exit', 255]);
  assert.equal(await r.transport.refused(r.config), null);
  assert.equal((await s.ask(sh('echo ok'))).stdout, 'ok\n');
});

test('an opening that fails while another process opens the connection is no failure', async (t) => {
  const r = await sshRig(t);
  await r.set('hang');
  const answer = r.session().ask(sh('echo ok'));
  await until(async () => (await r.logins()).length === 1, 'the login');
  const other = spawn(process.execPath, ['-e', MASTER, r.shared], { stdio: 'ignore' });
  t.after(() => other.kill());
  await r.set(`master.${path.basename(r.shared)}`, String(other.pid));
  await until(() => exists(r.shared), 'the other connection');
  await r.set('fail', UNREACHABLE);
  await r.clear('hang');
  assert.equal((await answer).stdout, 'ok\n');
});

test('a Disconnect while commands reopen the connection leaves none, and starts none of them', async (t) => {
  const r = await sshRig(t);
  const s = r.session();
  await r.set('hang');
  const answers = Promise.all(times(3, () => s.ask(sh(`: > '${r.at('started')}'`))));
  await until(async () => (await r.logins()).length === 1, 'the login');
  s.off.add('alpha');
  await r.transport.disconnect(r.config);
  await r.clear('hang');
  assert.deepEqual((await answers).map((a) => [a.code, /switched off/.test(a.message)]), times(3, () => ['ENOREMOTE', true]));
  assert.equal((await r.transport.reachability(r.config)).connected, false);
  assert.equal(await exists(r.at('started')), false);
  assert.equal((await r.logins()).length, 1);
});

test('a refusal stops new commands while the connection is up; a running one goes on and can be cancelled', async (t) => {
  const r = await sshRig(t);
  const s = r.session();
  const running = s.ask(sh('echo up; exec sleep 60', { id: 'running' }));
  await until(() => s.of('running').length > 0, 'its output');
  await r.set('fail', DENIED);
  assert.equal((await s.ask(MIXED[2])).code, 'EUNKNOWN');
  assert.match((await s.ask(sh('true'))).message, /Disconnect and Connect/);
  assert.deepEqual(s.of('running').map((f) => f.type), ['stdout']);
  await s.send({ type: 'signal', id: 'running', signal: 'SIGTERM', processGroup: true });
  assert.equal((await running).signal, 'SIGTERM');
  assert.equal(s.reaps.length, 1);
  assert.equal((await r.logins()).length, 2, 'the kill relay used the connection that is up');
});

test('a kill relay that the full connection has no room for does not log in on a refused account', async (t) => {
  const r = await sshRig(t);
  await r.set('maxsessions', '1');
  const s = r.session();
  const running = s.ask(sh('echo $$; exec sleep 60', { id: 'running' }));
  await until(() => s.of('running').length > 0, 'its output');
  // Nothing else ends it.
  const survivor = Number(Buffer.from(s.of('running')[0].dataB64, 'base64'));
  t.after(() => safeKill(survivor, 'SIGKILL', { expect: 'sleep 60' }));
  await r.set('fail', DENIED);
  assert.equal((await s.ask(MIXED[2])).code, 'EUNKNOWN');
  await s.send({ type: 'signal', id: 'running', signal: 'SIGTERM', processGroup: true });
  assert.equal((await running).signal, 'SIGTERM');
  await until(() => s.warnings.length > 0, 'the warning');
  assert.match(s.warnings[0], /could not be proved.*Disconnect and Connect/);
  assert.deepEqual(await r.logins(), ['master', 'master'], 'the shared one, and the refused one of the file shells');
});

test('a kill relay does not log in on a refused account', async (t) => {
  const r = await refusedRig(t);
  await r.run('true').catch(() => {});
  await assert.rejects(r.transport.reap(r.config, { token: 'f'.repeat(24), loginShell: 'posix' }), /Disconnect and Connect/);
  assert.equal((await r.logins()).length, 1);
});

test('a refusal that cannot be read fails the operation and not the session', async (t) => {
  const r = await refusedRig(t);
  await r.run('true').catch(() => {});
  const [file] = await fs.readdir(r.controlDir());
  await fs.writeFile(path.join(r.controlDir(), file), 'no JSON');
  assert.equal((await r.session().ask(sh('true'))).type, 'error');
});

for (const [how, end, want] of [
  ['a signal', (s) => s.send({ type: 'signal', id: 'x', signal: 'SIGINT' }), { type: 'exit', code: 1, signal: 'SIGINT', timedOut: false }],
  ['its deadline', () => {}, { type: 'exit', code: 124, signal: 'SIGTERM', timedOut: true }],
  ['close', (s) => s.send({ type: 'close', id: 'x' }), null],
  ['detach', (s) => s.send({ type: 'detach', id: 'x' }), null],
  ['shutdown', (s) => s.shutdown(), null],
]) {
  test(`a command ended by ${how} during the login never starts, and nothing is reaped`, async (t) => {
    const r = await sshRig(t);
    const s = r.session();
    await r.set('hang');
    await s.send(sh(`: > '${r.at('started')}'`, { id: 'x', ...(how === 'its deadline' ? { timeoutMs: 50 } : {}) }));
    await until(async () => (await r.logins()).length === 1, 'the login');
    await end(s);
    if (want) await until(() => s.of('x').length > 0, 'the answer, with the login still under way');
    await r.clear('hang');
    // Started after it, on the same connection.
    assert.equal((await s.ask(sh('echo ok'))).stdout, 'ok\n');
    assert.deepEqual(s.of('x'), want ? [{ ...want, id: 'x' }] : []);
    assert.deepEqual([s.reaps, await exists(r.at('started'))], [[], false]);
  });
}
