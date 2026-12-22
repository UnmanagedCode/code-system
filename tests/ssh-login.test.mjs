// WHAT A REFUSED OR IMPOSSIBLE LOGIN COSTS WITH A HELD-OPEN CHANNEL: the real
// ssh kind and the real pool, over a stand-in `ssh` that counts logins, with a
// fake clock. A real sshd counting them is tests/ssh-auth-live.test.mjs.
//
// A LOGIN is a dial that authenticates: a channel's own connection, or a per-op
// call while no master is up. A control check and a call over a live master are
// not.
//
// Every test names the invariant it pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChannelPool } from '../src/launcher/channel.mjs';
import { createSshTransport } from '../src/launcher/kinds/ssh.mjs';
import { makeRunner } from '../src/launcher/run.mjs';
import { safeKill } from './helpers.mjs';

const MINUTE = 60_000;
const DENIED = 'dev@h: Permission denied (publickey,password).\r\n';
const TOO_MANY = 'Received disconnect from 10.0.0.1 port 22:2: Too many authentication failures\r\n'
  + 'Disconnected from 10.0.0.1 port 22\r\n';
const UNREACHABLE = 'ssh: connect to host h port 22: Connection refused\r\n';
const DROPPED = 'kex_exchange_identification: Connection closed by remote host\r\n';

// `<dir>/master` is a live master, `<dir>/fail` the stderr every login fails
// with, `<dir>/hang` makes a channel's login hang.
const standIn = (dir) => `#!/bin/sh
CTL='${dir}'
own=; check=
for a in "$@"; do
  [ "$a" = ControlPath=none ] && own=1
  [ "$a" = -O ] && check=1
  last=$a
done
if [ -n "$check" ]; then
  [ -e "$CTL/master" ] && exit 0
  echo 'Control socket connect(x): No such file or directory' >&2; exit 255
fi
if [ -n "$own" ] || [ ! -e "$CTL/master" ]; then
  kind=op; [ -n "$own" ] && kind=own
  echo $kind >> "$CTL/logins"
  if [ -e "$CTL/fail" ]; then sleep 0.05; cat "$CTL/fail" >&2; exit 255; fi
fi
if [ -n "$own" ]; then
  if [ -e "$CTL/hang" ]; then echo $$ >> "$CTL/hung"; exec sleep 30; fi
  mkdir "$CTL/opening" 2>/dev/null || echo overlap >> "$CTL/overlap"
  sleep 0.05
  rmdir "$CTL/opening" 2>/dev/null
fi
exec /bin/sh -c "$last"
`;

async function rig(t, poolOpts = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-login-'));
  const at = (name) => path.join(dir, name);
  const lines = async (name) => (await fs.readFile(at(name), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  t.after(async () => {
    for (const pid of await lines('hung')) safeKill(Number(pid));
    await fs.rm(dir, { recursive: true, force: true });
  });
  const ssh = path.join(dir, 'ssh');
  await fs.writeFile(ssh, standIn(dir), { mode: 0o755 });
  const transport = createSshTransport({ cli: [ssh] });
  let time = 1_000_000;
  const pool = new ChannelPool({ transport, now: () => time, ...poolOpts });
  t.after(() => pool.close());
  const config = { host: 'h', user: 'dev' };
  const run = (script, over = {}) => makeRunner(transport, { ...config, ...over }, 'alpha', { channels: pool })({ script });
  return {
    dir, at, pool, transport, config, run, lines,
    logins: () => lines('logins'),
    set: (name, text = '') => fs.writeFile(at(name), text),
    clear: (name) => fs.rm(at(name), { force: true }),
    step: (ms) => { time += ms; },
  };
}

async function until(pred, ms = 8_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await pred()) return true;
    if (Date.now() > deadline) return false;
    await new Promise(res => setTimeout(res, 10));
  }
}

const failure = (e) => ({ code: e.code, message: e.message, exitCode: e.exitCode, stderr: e.stderr });

// What the op answers with no channel pool at all.
async function perOp(r) {
  const answer = await makeRunner(r.transport, r.config, 'alpha')({ script: 'true' })
    .then(res => ({ res }), e => failure(e));
  await r.clear('logins');
  return answer;
}

// PINS one login, and the per-op path's own words, for a login that cannot work
// and has no master to fall back on: refused, and unreachable.
for (const [name, stderr, code] of [['a refused login', DENIED, 'EUNKNOWN'], ['an unreachable host', UNREACHABLE, 'ENOREMOTE']]) {
  test(`${name} with no master costs one login and answers as the per-op path does`, async (t) => {
    const r = await rig(t);
    await r.set('fail', stderr);
    const expected = await perOp(r);
    assert.equal(expected.code, code);
    await assert.rejects(r.run('true'), (e) => { assert.deepEqual(failure(e), expected); return true; });
    assert.deepEqual(await r.logins(), ['own']);
  });
}

// PINS that everything queued behind a failed open gets its failure, not a login
// of its own.
test('a burst behind a refused login costs one login, and every op answers with it', async (t) => {
  const r = await rig(t);
  await r.set('fail', DENIED);
  const expected = await perOp(r);
  const answers = await Promise.all(Array.from({ length: 10 }, () => r.run('true').then(() => 'ran', failure)));
  assert.deepEqual(answers, Array.from({ length: 10 }, () => expected));
  assert.deepEqual(await r.logins(), ['own']);
});

// PINS that a refusal the per-op path reports as the command's own exit is one
// login too, answered the same way, and held.
test('too many authentication failures: one login, the per-op answer, and no other channel', async (t) => {
  const r = await rig(t);
  await r.set('fail', TOO_MANY);
  const expected = await perOp(r);
  assert.equal(expected.res.code, 255);
  assert.deepEqual(await r.run('true'), expected.res);
  assert.deepEqual(await r.logins(), ['own']);
  assert.equal((await r.run('true')).code, 255);
  assert.deepEqual(await r.logins(), ['own', 'op'], 'the next op logs in itself, and opens no channel');
});

// PINS the hold: with a master, one refused login, every op served over the
// master, and no other channel for 30 minutes or until the credential or a
// connection setting changes.
test('a refused login with a live master is not tried again until the hold ends or the card changes', async (t) => {
  const r = await rig(t);
  await r.set('master');
  await r.set('fail', DENIED);
  const answers = await Promise.all(Array.from({ length: 8 }, () => r.run('printf ok', { password: 'one' })));
  assert.deepEqual(answers.map(a => a.stdout.toString()), Array(8).fill('ok'));
  assert.deepEqual(await r.logins(), ['own']);
  const next = async (over) => assert.equal((await r.run('printf ok', over)).stdout.toString(), 'ok');
  r.step(30 * MINUTE - 1);
  await next({ password: 'one' });
  assert.equal((await r.logins()).length, 1, 'held to the last millisecond');
  r.step(1);
  await next({ password: 'one' });
  assert.equal((await r.logins()).length, 2, 'tried again once it ends');
  await next({ password: 'two' });
  assert.equal((await r.logins()).length, 3, 'a changed credential is tried at once');
  await next({ password: 'two', port: 2222 });
  assert.equal((await r.logins()).length, 4, 'and so is a changed setting');
  await next({ password: 'two', port: 2222 });
  assert.equal((await r.logins()).length, 4);
});

// PINS that the hold outlives the bucket, which goes when its last channel
// idles out.
test('the hold survives the bucket being dropped when idle', async (t) => {
  const r = await rig(t, { lingerMs: 500 });
  await r.set('master');
  await r.run('true');
  await r.set('fail', DENIED);
  await Promise.all(Array.from({ length: 3 }, () => r.run('sleep 0.2')));
  assert.equal((await r.logins()).length, 2, 'the first channel, then one refused');
  assert.ok(await until(() => r.pool.stats().buckets === 0), 'the bucket is gone');
  assert.equal((await r.run('printf ok')).stdout.toString(), 'ok');
  assert.equal((await r.logins()).length, 2);
});

// PINS that a credential refused while a channel is up costs exactly one refused
// login, with and without a master: the live channel serves the queue.
for (const master of [true, false]) {
  test(`a credential refused while one channel is up costs one refused login (master: ${master})`, async (t) => {
    const r = await rig(t);
    if (master) await r.set('master');
    await r.run('true');
    await r.set('fail', DENIED);
    const answers = await Promise.all(Array.from({ length: 12 }, () => r.run('sleep 0.05; printf ok')));
    assert.deepEqual(answers.map(a => a.stdout?.toString()), Array(12).fill('ok'));
    assert.equal((await r.logins()).length, 2);
    assert.equal(r.pool.stats().live, 1);
  });
}

// PINS that ssh logs in one at a time: a burst fills a bucket to its cap, at the
// default and far above it, with never two opens in progress.
for (const cap of [4, 16]) {
  test(`a burst at cap ${cap} never has two logins in progress, and every op is served`, async (t) => {
    const r = await rig(t);
    const runner = makeRunner(r.transport, r.config, 'alpha', { channels: r.pool, maxChannels: cap });
    await r.set('gate');
    const script = `while [ -e '${r.at('gate')}' ]; do sleep 0.02; done; printf ok`;
    const runs = Array.from({ length: cap }, () => runner({ script }));
    assert.ok(await until(() => r.pool.stats().live === cap, 15_000), `full: ${r.pool.stats().live}`);
    await r.clear('gate');
    assert.deepEqual((await Promise.all(runs)).map(a => a.stdout.toString()), Array(cap).fill('ok'));
    assert.deepEqual(await r.lines('overlap'), []);
    assert.equal((await r.logins()).length, cap);
  });
}

// PINS that an open which hangs holds growth back no longer than its own
// watchdog, while the live channel goes on serving.
test('a hanging open blocks growth no longer than its time limit', async (t) => {
  const r = await rig(t, { idleMs: 1_000 });
  await r.run('true');
  await r.set('hang');
  const burst = () => Promise.all(Array.from({ length: 4 }, () => r.run('sleep 0.05; printf ok')));
  assert.equal((await burst()).length, 4, 'served by the live channel');
  assert.equal((await r.lines('hung')).length, 1);
  assert.ok(await until(() => r.pool.stats().openFailed === 1), 'the watchdog ended it');
  await r.clear('hang');
  r.step(MINUTE);
  await burst();
  assert.ok(await until(() => r.pool.stats().live >= 2), 'and the bucket grows again');
});

// PINS that a failure that is no refusal and no unreachable host keeps the
// ordinary backoff and the per-op path.
test('a dropped handshake takes the per-op path and is not held', async (t) => {
  const r = await rig(t);
  await r.set('fail', DROPPED);
  assert.equal((await r.run('true')).code, 255);
  assert.deepEqual(await r.logins(), ['own', 'op']);
  await r.clear('fail');
  r.step(MINUTE);
  await r.run('true');
  assert.deepEqual(await r.logins(), ['own', 'op', 'own']);
});

// PINS the plan's payload limit at its boundary: at it a write rides the channel,
// one byte more takes its own session.
test('a payload at the ssh limit rides the channel, one byte more does not', async (t) => {
  const r = await rig(t);
  await r.set('master');
  const limit = r.transport.channelPlan(r.config).maxPayloadBytes;
  const write = async (n) => {
    const res = await makeRunner(r.transport, r.config, 'alpha', { channels: r.pool })(
      { script: 'wc -c', stdinData: Buffer.alloc(n, 0x61) });
    return [Number(res.stdout.toString()), r.pool.stats().carried];
  };
  assert.deepEqual(await write(limit), [limit, 1]);
  assert.deepEqual(await write(limit + 1), [limit + 1, 1]);
  assert.ok(existsSync(r.at('logins')), 'the channel logged in');
});

// PINS that a server's login banner, ahead of ssh's refusal on stderr, does not
// hide it from the hold.
test('a refusal behind a login banner is held too', async (t) => {
  const r = await rig(t);
  await r.set('master');
  await r.set('fail', `Authorised users only.\r\nAll access is logged.\r\n${DENIED}`);
  assert.equal((await r.run('printf ok')).stdout.toString(), 'ok');
  r.step(MINUTE);
  await r.run('printf ok');
  assert.deepEqual(await r.logins(), ['own']);
});
