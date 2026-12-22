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
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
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
// with, `<dir>/badpass` a password that is refused. `<dir>/slow` holds every
// login back, `<dir>/hang` hangs a channel's (`<dir>/hangonce` the next one
// only), `<dir>/delay` is how long each takes to open and `<dir>/hangcheck`
// hangs a control check. `<dir>/opened` names each channel's card in turn.
const standIn = (dir) => `#!/bin/sh
CTL='${dir}'
own=; check=
for a in "$@"; do
  [ "$a" = ControlPath=none ] && own=1
  [ "$a" = -O ] && check=1
  last=$a
done
if [ -n "$check" ]; then
  if [ -e "$CTL/hangcheck" ]; then echo $$ >> "$CTL/hung"; exec sleep 30; fi
  [ -e "$CTL/master" ] && exit 0
  echo 'Control socket connect(x): No such file or directory' >&2; exit 255
fi
if [ -n "$own" ] || [ ! -e "$CTL/master" ]; then
  kind=op; [ -n "$own" ] && kind=own
  echo $kind >> "$CTL/logins"
  while [ -e "$CTL/slow" ]; do sleep 0.02; done
  if [ -e "$CTL/badpass" ] && [ "$CODE_SYSTEM_SSH_PASSWORD" = "$(cat "$CTL/badpass")" ]; then
    echo 'dev@h: Permission denied (publickey,password).' >&2; exit 255
  fi
  if [ -e "$CTL/fail" ]; then sleep 0.05; cat "$CTL/fail" >&2; exit 255; fi
fi
if [ -n "$own" ]; then
  card=\${last##*CC_REMOTE=}
  echo "\${card%%[!a-z]*}" >> "$CTL/opened"
  if [ -e "$CTL/hang" ] || rm "$CTL/hangonce" 2>/dev/null; then echo $$ >> "$CTL/hung"; exec sleep 30; fi
  [ -e "$CTL/delay" ] && sleep "$(cat "$CTL/delay")"
  mkdir "$CTL/opening" 2>/dev/null || echo overlap >> "$CTL/overlap"
  sleep 0.05
  rmdir "$CTL/opening" 2>/dev/null
fi
exec /bin/sh -c "$last"
`;

async function rig(t, poolOpts = {}, transportOpts = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-login-'));
  const at = (name) => path.join(dir, name);
  const lines = async (name) => (await fs.readFile(at(name), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  t.after(async () => {
    for (const pid of await lines('hung')) safeKill(Number(pid));
    await fs.rm(dir, { recursive: true, force: true });
  });
  const ssh = path.join(dir, 'ssh');
  await fs.writeFile(ssh, standIn(dir), { mode: 0o755 });
  const transport = createSshTransport({ cli: [ssh], ...transportOpts });
  let time = 1_000_000;
  const pool = new ChannelPool({ transport, now: () => time, ...poolOpts });
  t.after(() => pool.close());
  const config = { host: 'h', user: 'dev' };
  // One op of the card `remoteId`, on the account `over` changes.
  const as = (remoteId, script, over = {}, signal = null) => makeRunner(
    transport, { ...config, ...over }, remoteId, { channels: pool })({ script, signal });
  const run = (script, over = {}) => as('alpha', script, over);
  return {
    dir, at, pool, transport, config, run, as, lines,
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

// PINS that a refusal in words no row of the classifier knows is one login too, answered
// the same way as the per-op path does, with ssh's last line and no exit code, and held.
test('too many authentication failures: one login, the per-op answer, and no other channel', async (t) => {
  const r = await rig(t);
  await r.set('fail', TOO_MANY);
  const expected = await perOp(r);
  assert.equal(expected.code, 'ETRANSPORT');
  assert.match(expected.message, /before the command started: Disconnected from 10\.0\.0\.1/);
  assert.deepEqual(await r.run('true').catch(failure), expected);
  assert.deepEqual(await r.logins(), ['own']);
  assert.equal((await r.run('true').catch(failure)).code, 'ETRANSPORT');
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

// PINS that a client which exits 255 without opening failed to connect whatever
// it says: with no master its failure answers the ops, never as an exit code of theirs;
// they dial no second time, and nothing is held.
test('a dropped handshake answers the waiting ops with one login, and is not held', async (t) => {
  const r = await rig(t);
  await r.set('fail', DROPPED);
  const answers = await Promise.all(Array.from({ length: 5 }, () => r.run('true').catch(e => e)));
  for (const a of answers) assert.deepEqual([a.code, a.stderr], ['ETRANSPORT', DROPPED]);
  assert.deepEqual(await r.logins(), ['own']);
  await r.clear('fail');
  r.step(MINUTE);
  assert.equal((await r.run('true')).code, 0);
  assert.deepEqual(await r.logins(), ['own', 'own']);
});

// PINS that only a refusal holds: once an unreachable host or a host key fault
// is gone and the backoff has passed, a channel is opened again.
for (const [name, stderr] of [['an unreachable host', UNREACHABLE], ['a host key failure', 'Host key verification failed.\r\n']]) {
  test(`after ${name} a channel is opened again`, async (t) => {
    const r = await rig(t);
    await r.set('fail', stderr);
    await assert.rejects(r.run('true'));
    await r.clear('fail');
    r.step(MINUTE);
    assert.equal((await r.run('true')).code, 0);
    assert.deepEqual(await r.logins(), ['own', 'own']);
    assert.equal(r.pool.stats().live, 1);
  });
}

// PINS the plan's payload limit at its boundary: at it a write rides the channel,
// one byte more takes its own session.
test('a payload at the ssh limit rides the channel, one byte more does not', async (t) => {
  const r = await rig(t);
  await r.set('master');
  const limit = 256 * 1024;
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

// PINS that a refusal is found on any line: between a banner and what follows it.
test('a refusal between a banner and a trailing line is held', async (t) => {
  const r = await rig(t);
  await r.set('master');
  await r.set('fail', `Authorised users only.\r\n${DENIED}Connection closed by 10.0.0.1 port 22\r\n`);
  await r.run('true');
  r.step(MINUTE);
  await r.run('true');
  assert.deepEqual(await r.logins(), ['own']);
});

// PINS that ops arriving with a new credential while the old one's login is in
// progress get their own login's outcome, never the old one's failure.
test('a password changed during a login does not inherit its failure', async (t) => {
  const r = await rig(t);
  await r.set('badpass', 'old');
  await r.set('slow');
  const stale = r.run('printf old', { password: 'old' }).then(() => null, e => e.code);
  assert.ok(await until(async () => (await r.logins()).length === 1));
  const fresh = r.run('printf new', { password: 'new' });
  await r.clear('slow');
  assert.equal(await stale, 'EUNKNOWN');
  assert.equal((await fresh).stdout.toString(), 'new');
});

// PINS that a control check which does not answer is not "no master": the
// waiting ops take the per-op path.
test('a control check that does not answer releases the ops to their own exec', async (t) => {
  const r = await rig(t, {}, { checkTimeoutMs: 300 });
  await r.set('fail', UNREACHABLE);
  await r.set('hangcheck');
  const started = Date.now();
  await assert.rejects(r.run('true'), (e) => e.code === 'ENOREMOTE');
  assert.ok(Date.now() - started < 3_000, `the injected limit, not the default: ${Date.now() - started} ms`);
  assert.deepEqual(await r.logins(), ['own', 'op']);
});

const CARDS = ['alpha', 'beta', 'gamma'];

// PINS that one account is refused once however many cards name it, whether they
// ask together or one after another.
for (const master of [true, false]) {
  test(`three cards on one account asking together cost one refused login (master: ${master})`, async (t) => {
    const r = await rig(t);
    if (master) await r.set('master');
    await r.set('fail', DENIED);
    const answers = await Promise.all(CARDS.map(id => r.as(id, 'printf ok')
      .then(res => res.stdout.toString(), e => e.code)));
    assert.deepEqual(answers, Array(3).fill(master ? 'ok' : 'EUNKNOWN'));
    assert.deepEqual(await r.logins(), ['own']);
  });
}

test('a card asking after another on the same account was refused opens nothing', async (t) => {
  const r = await rig(t);
  await r.set('master');
  await r.set('fail', DENIED);
  for (const id of CARDS) assert.equal((await r.as(id, 'printf ok')).stdout.toString(), 'ok');
  assert.deepEqual(await r.logins(), ['own']);
});

// PINS that cards sharing one account share its logins one at a time, and each
// still gets its channel.
test('three cards on one account all get a channel, never two logins at once', async (t) => {
  const r = await rig(t);
  await Promise.all(CARDS.map(id => r.as(id, 'true')));
  assert.equal(r.pool.stats().live, 3);
  assert.deepEqual(await r.lines('overlap'), []);
});

// PINS that another host, user, port, password or key is another login.
test('a hold covers its own account only', async (t) => {
  const r = await rig(t);
  await r.set('master');
  await r.set('fail', DENIED);
  const accounts = [{}, { host: 'other' }, { user: 'root' }, { port: 2222 }, { password: 'pw' }, { identityFile: '/k' }];
  for (const [i, over] of accounts.entries()) {
    await r.as(`card${i}`, 'true', over);
    await r.as(`again${i}`, 'true', over);
  }
  assert.equal((await r.logins()).length, accounts.length);
});

// PINS that holds do not accumulate: an expired one goes when the next is set.
test('expired holds are dropped when a new one is set', async (t) => {
  const r = await rig(t);
  await r.set('master');
  await r.set('fail', DENIED);
  await r.run('true', { host: 'a' });
  await r.run('true', { host: 'b' });
  assert.equal(r.pool.stats().holds, 2);
  r.step(31 * MINUTE);
  await r.run('true', { host: 'c' });
  assert.equal(r.pool.stats().holds, 1);
});

// PINS that an open whose only waiter was cancelled still completes, lingers out
// and leaves nothing that blocks the next one.
test('a cancelled op during an open leaves the bucket able to open again', async (t) => {
  const r = await rig(t, { lingerMs: 300 });
  await r.set('slow');
  const ac = new AbortController();
  const gone = r.as('alpha', 'true', {}, ac.signal).then(() => 'ran', () => 'cancelled');
  assert.ok(await until(async () => (await r.logins()).length === 1));
  ac.abort();
  assert.equal(await gone, 'cancelled');
  await r.clear('slow');
  assert.ok(await until(() => r.pool.stats().live === 1), 'the open completes');
  assert.ok(await until(() => r.pool.stats().buckets === 0), 'and the bucket goes');
  assert.equal((await r.run('printf ok')).stdout.toString(), 'ok');
  assert.deepEqual(await r.logins(), ['own', 'own']);
});

// An op that holds its channel until `<dir>/gate` goes.
const gated = (r) => `while [ -e '${r.at('gate')}' ]; do sleep 0.02; done; printf ok`;

// PINS that a card growing does not keep another card on its login waiting for a
// first channel.
test('a card gets its first channel while another on the login is still growing', async (t) => {
  const r = await rig(t, { waitMs: 900 });
  await r.set('delay', '0.2');
  await r.set('gate');
  const growing = Array.from({ length: 4 }, () => r.as('alpha', gated(r)).catch(e => e.code));
  const other = await r.as('beta', 'printf ok').then(a => a.stdout.toString(), e => e.code);
  await r.clear('gate');
  await Promise.all(growing);
  assert.equal(other, 'ok');
});

// PINS the order of turns on one login: every card has a channel before any has
// a second, and then they take turns.
test('cards sharing a login open their channels in turn', async (t) => {
  const r = await rig(t);
  await r.set('gate');
  const runs = CARDS.flatMap(id => Array.from({ length: 3 }, () => r.as(id, gated(r))));
  assert.ok(await until(() => r.pool.stats().live === 9, 15_000), `full: ${r.pool.stats().live}`);
  await r.clear('gate');
  await Promise.all(runs);
  const opened = await r.lines('opened');
  for (const round of [0, 3, 6]) assert.deepEqual(opened.slice(round, round + 3).sort(), [...CARDS].sort(), opened.join(' '));
});

// PINS that nothing of a bucket with no use is kept, so a changed password
// leaves no old one behind: after refused and unreachable opens only the live
// channel's bucket remains, and no earlier plan is reachable.
for (const [name, stderr] of [['refused', DENIED], ['unreachable', UNREACHABLE]]) {
  test(`after ${name} opens with changed passwords only the bucket in use remains`, async (t) => {
    const r = await rig(t);
    const plans = [];
    const channelPlan = r.transport.channelPlan.bind(r.transport);
    r.transport.channelPlan = (...args) => {
      const plan = channelPlan(...args);
      plans.push({ password: args[0].password, ref: new WeakRef(plan) });
      return plan;
    };
    await r.set('master');
    await r.set('fail', stderr);
    for (const password of ['one', 'two', 'three']) await r.run('true', { password });
    await r.clear('fail');
    await r.run('true', { password: 'four' });
    assert.equal(r.pool.stats().buckets, 1);
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc');
    // A WeakRef holds its target until the job that made or read it ends.
    await new Promise(res => setTimeout(res, 20));
    gc();
    assert.deepEqual(plans.filter(p => p.password !== 'four' && p.ref.deref()).map(p => p.password), []);
  });
}

// PINS that a failure to connect is every card's answer on the login, whatever
// it says.
for (const [name, stderr] of [['an unreachable host', UNREACHABLE], ['a dropped handshake', DROPPED]]) {
  test(`three cards with ${name} and no master cost one login, and all get its answer`, async (t) => {
    const r = await rig(t);
    await r.set('fail', stderr);
    const answers = await Promise.all(CARDS.map(id => r.as(id, 'true')
      .then(a => [a.code, a.stderr], e => [e.code, e.message])));
    assert.deepEqual(answers, Array(3).fill(answers[0]));
    assert.deepEqual(await r.logins(), ['own']);
  });
}

// PINS that a hung open passes the turn on when its watchdog ends it, whether
// its op is still there or not.
for (const cancelled of [false, true]) {
  test(`a hung open hands the login to the next card at its limit (waiter cancelled: ${cancelled})`, async (t) => {
    const r = await rig(t, { idleMs: 800 });
    await r.set('hangonce');
    const ac = new AbortController();
    const first = r.as('alpha', 'printf a', {}, ac.signal).then(a => a.stdout.toString(), () => 'cancelled');
    assert.ok(await until(async () => (await r.lines('hung')).length === 1));
    if (cancelled) ac.abort();
    const second = await r.as('beta', 'printf b');
    assert.equal(second.stdout.toString(), 'b');
    assert.equal(await first, cancelled ? 'cancelled' : 'a');
    assert.deepEqual((await r.lines('opened')).slice(0, 2), ['alpha', 'beta']);
    assert.equal(r.pool.stats().live, 1);
  });
}

// PINS that a card whose last channel dies while another is logging in waits its
// turn: no login beside that one, and its queued op is served.
test('a card left with no channel while another logs in waits its turn and is served', async (t) => {
  const r = await rig(t);
  await r.as('beta', 'true');
  await r.set('gate');
  await r.set('slow');
  const dies = r.as('beta', `${gated(r)}; kill -9 $PPID; exec cat`).then(() => 'ran', e => e.code);
  const other = r.as('alpha', 'printf a');
  assert.ok(await until(async () => (await r.logins()).length === 2), 'alpha is logging in');
  const queued = r.as('beta', 'printf b');
  await r.clear('gate');
  assert.equal(await dies, 'ETRANSPORT');
  assert.equal((await r.logins()).length, 2, 'no login beside the one under way');
  await r.clear('slow');
  assert.equal((await other).stdout.toString(), 'a');
  assert.equal((await queued).stdout.toString(), 'b');
  assert.deepEqual(await r.logins(), ['own', 'own', 'own']);
});

// PINS that a failure count is forgotten once its key has rested longer than the
// longest wait past its backoff, so the next failure waits `firstMs` again,
// whether or not another key failed in between.
for (const between of [false, true]) {
  test(`a rested key backs off from the start again (another key failed in between: ${between})`, async (t) => {
    const r = await rig(t, { backoff: { firstMs: 1_000, maxMs: 8_000 } });
    await r.set('master');
    await r.set('fail', UNREACHABLE);
    for (const wait of [1_000, 2_000, 4_000, 8_000]) {
      await r.run('true');
      r.step(wait);
    }
    r.step(8_000);
    if (between) await r.run('true', { host: 'other' });
    await r.run('true');
    const tried = (await r.logins()).length;
    r.step(999);
    await r.run('true');
    assert.equal((await r.logins()).length, tried, 'still backing off');
    r.step(1);
    await r.run('true');
    assert.equal((await r.logins()).length, tried + 1);
  });
}

// PINS that a refusal's hold replaces the key's backoff, count and all.
test('a held key starts its backoff over', async (t) => {
  const r = await rig(t, { backoff: { firstMs: 1_000, maxMs: 60 * MINUTE } });
  await r.set('master');
  await r.set('fail', UNREACHABLE);
  await r.run('true');
  r.step(1_000);
  await r.set('fail', DENIED);
  await r.run('true');
  r.step(30 * MINUTE);
  await r.set('fail', UNREACHABLE);
  await r.run('true');
  r.step(1_000);
  await r.run('true');
  assert.equal((await r.logins()).length, 4);
});

// PINS that a card with no channel goes first even when its own turn was the
// latest.
test('a card that lost its channel opens before one that has a channel and waited longer', async (t) => {
  const r = await rig(t);
  await r.set('gate');
  await r.set('busy');
  await r.as('beta', 'true');
  const dies = r.as('alpha', `${gated(r)}; kill -9 $PPID; exec cat`).then(() => 'ran', e => e.code);
  assert.ok(await until(() => r.pool.stats().carried === 2), 'alpha holds its channel');
  const holds = r.as('beta', `while [ -e '${r.at('busy')}' ]; do sleep 0.02; done`);
  await r.set('slow');
  const gamma = r.as('gamma', 'true');
  assert.ok(await until(async () => (await r.logins()).length === 3), 'gamma is logging in');
  const beta = r.as('beta', 'printf b');
  const alpha = r.as('alpha', 'printf a');
  await r.clear('gate');
  assert.equal(await dies, 'ETRANSPORT');
  await r.clear('slow');
  assert.equal((await alpha).stdout.toString(), 'a');
  assert.equal((await beta).stdout.toString(), 'b');
  await gamma;
  assert.deepEqual(await r.lines('opened'), ['beta', 'alpha', 'gamma', 'alpha', 'beta']);
  await r.clear('busy');
  await holds;
});

// PINS that no bucket is left behind by ops that end without a channel.
for (const [name, master, stderr] of [['answered by one failed open', false, UNREACHABLE], ['released by a refusal', true, DENIED]]) {
  test(`three cards ${name} leave no bucket`, async (t) => {
    const r = await rig(t);
    if (master) await r.set('master');
    await r.set('fail', stderr);
    await Promise.all(CARDS.map(id => r.as(id, 'true').catch(() => {})));
    assert.equal(r.pool.stats().buckets, 0);
    assert.deepEqual(await r.logins(), ['own']);
  });
}

test('a waiter cancelled while waiting for a turn leaves no bucket', async (t) => {
  const r = await rig(t);
  await r.set('slow');
  const first = r.as('alpha', 'true');
  const ac = new AbortController();
  const second = r.as('beta', 'true', {}, ac.signal).then(() => 'ran', () => 'cancelled');
  assert.equal(r.pool.stats().buckets, 2);
  ac.abort();
  assert.equal(await second, 'cancelled');
  assert.equal(r.pool.stats().buckets, 1);
  await r.clear('slow');
  await first;
});

test('a waiter expired while waiting for a turn leaves no bucket', async (t) => {
  const r = await rig(t, { waitMs: 300 });
  await r.set('slow');
  const run = (id) => r.as(id, 'true').then(() => 'ran', e => e.code);
  assert.deepEqual(await Promise.all([run('alpha'), run('beta')]), ['ETIMEDOUT', 'ETIMEDOUT']);
  assert.equal(r.pool.stats().buckets, 1, 'the one still logging in');
});

// PINS that an op turned away by a backoff or a hold leaves no bucket either.
for (const [name, stderr, card] of [['a backoff', UNREACHABLE, 'alpha'], ['a hold', DENIED, 'beta']]) {
  test(`an op that finds ${name} leaves no bucket`, async (t) => {
    const r = await rig(t);
    await r.set('master');
    await r.set('fail', stderr);
    await r.run('true');
    assert.equal(r.pool.stats().buckets, 0);
    await r.as(card, 'true');
    assert.equal(r.pool.stats().buckets, 0);
    assert.deepEqual(await r.logins(), ['own']);
  });
}
