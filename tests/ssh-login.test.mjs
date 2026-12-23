// WHAT A REFUSED LOGIN COSTS THE FILE SHELLS: the real ssh kind and the real pool over a
// stand-in client that counts logins. A server counts them too, and may lock the
// account. A real sshd counting is tests/ssh-auth-live.test.mjs. Each title names the
// invariant it pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { DENIED, UNREACHABLE, sshRig } from './fakeSsh.mjs';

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
