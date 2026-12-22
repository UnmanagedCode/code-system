// THE BOUNDED POOL: the wait queue, demand growth, idle close and open backoff,
// driven against this machine's own `/bin/sh` with no docker anywhere.
//
// Timings are INJECTED in the 50–300 ms range and the backoff clock is a fake
// `now()` the test steps by hand, so nothing is waited out. A negative assertion
// ("nothing more happened") is a bounded `until` of at most 300 ms.
//
// Every test names the invariant it pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChannelPool } from '../src/launcher/channel.mjs';
import { buildReadScript, shellQuote } from '../src/launcher/fileops.mjs';
import { buildReapScript } from '../src/launcher/kinds/reapscript.mjs';
import { FS_ERROR_CODES } from '../src/launcher/protocol.mjs';
import { makeRunner } from '../src/launcher/run.mjs';
import { readDirsArgv } from './ccReadDirs.mjs';
import { safeKill } from './helpers.mjs';

// A channel whose every open is COUNTED as a file in `<dir>/opens` (written
// before anything else, so a failed or held open counts too), which FAILS with
// exit 3 while `<dir>/down` or `<dir>/nochannel` exists, and which BLOCKS while
// `<dir>/hold` exists. The trailing remoteId keys the bucket per remote, as
// docker's `-e CC_REMOTE` does. `spawnPlan` runs the op locally, failing exit 3
// while `<dir>/down` exists — which `classifyFailure` reads as the target being
// down, exactly as a stopped container reads on the spawn path.
const CHANNEL_SCRIPT = ': > "$1/opens/$$"; [ -e "$1/down" ] && exit 3; [ -e "$1/nochannel" ] && exit 3;'
  + ' while [ -e "$1/hold" ]; do sleep 0.01; done; exec /bin/sh';
const SPAWN_SCRIPT = 'd=$1; shift; [ -e "$d/down" ] && { echo "target is down" >&2; exit 3; }; exec "$@"';

async function rig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-pool-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'opens'));
  const transport = {
    kind: 'fake',
    channelPlan(_config, { remoteId = null } = {}) {
      return { file: '/bin/sh', args: ['-c', CHANNEL_SCRIPT, 'sh', dir, remoteId ?? ''] };
    },
    spawnPlan(_config, req) {
      return { file: '/bin/sh', args: ['-c', SPAWN_SCRIPT, 'sh', dir, ...req.argv] };
    },
    classifyFailure(_config, { code }) {
      return code === 3 ? { code: 'ENOREMOTE', message: 'target is down' } : null;
    },
  };
  const at = (name) => path.join(dir, name);
  return {
    dir,
    transport,
    at,
    set: (name) => fs.writeFile(at(name), ''),
    clear: (name) => fs.rm(at(name), { force: true }),
    opens: async () => (await fs.readdir(at('opens'))).length,
  };
}

function pool(t, r, opts = {}) {
  const p = new ChannelPool({ transport: r.transport, lingerMs: 60_000, ...opts });
  t.after(() => p.close());
  return p;
}

const REQ = { config: {}, remoteId: 'r1', token: 'tok' };

// Bounded poll: no sleeps, no timing luck. Answers the truthy value, or null.
async function until(pred, ms = 5_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await new Promise(res => setTimeout(res, 10));
  }
}

// Open the bucket's first channel (the op waits for the open) and settle it.
async function warm(p, req = {}) {
  const run = p.tryRun({ ...REQ, ...req, script: ':' });
  assert.ok(run, 'an enabled pool with a plan answers a promise');
  const res = await run;
  assert.equal(res?.code, 0, 'the warm-up op was carried');
}

// A fake clock, stepped by hand: the backoff schedule is the only thing it drives
// that a test asserts on.
function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, step: (ms) => { t += ms; } };
}

const noErrnoToken = (msg) => {
  for (const code of FS_ERROR_CODES) {
    assert.doesNotMatch(msg, new RegExp(`\\b${code}\\b`), `'${code}' in the message would be re-classified by cc`);
  }
};

// The far side kills the channel shell out from under its own op.
const KILL_THE_CHANNEL = 'kill -9 $PPID; exec cat';

// ── waiting ──────────────────────────────────────────────────────────

// PINS that an op finding every channel busy at the cap WAITS FOR ONE rather than
// being refused to its own exec: `tryRun` answers a promise, the op is carried
// on the one channel, and nothing is released.
test('at the cap with every channel busy, an admitted op waits and is carried — never its own exec', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1 });
  await warm(p);
  const busy = p.tryRun({ ...REQ, script: 'sleep 0.2' });
  const second = p.tryRun({ ...REQ, script: 'printf queued' });
  assert.ok(second instanceof Promise, 'the pool answers a promise, not null');
  assert.equal(p.stats().queued, 1, 'and the op is queued behind the busy one');
  assert.equal((await second).stdout.toString(), 'queued');
  await busy;
  const s = p.stats();
  assert.equal(s.released, 0, 'nothing took its own exec');
  assert.equal(s.carried, 3, 'warm-up, busy and the queued op all rode the channel');
  assert.equal(s.channels, 1, 'on the one channel the cap allows');
});

// PINS FIFO: queued ops are handed the channel in arrival order.
test('waiters are served in arrival order', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1 });
  await warm(p);
  const w = r.at('order');
  const busy = p.tryRun({ ...REQ, script: 'sleep 0.2' });
  const queued = [1, 2, 3].map(n => p.tryRun({ ...REQ, script: `printf ${n} >> ${JSON.stringify(w)}` }));
  assert.equal(p.stats().queued, 3);
  await Promise.all([busy, ...queued]);
  assert.equal(await fs.readFile(w, 'utf8'), '123');
});

// PINS SYNCHRONOUS HANDOFF: the channel a settling op frees is handed to the head
// waiter in the same turn, before the settled op's caller even runs — never left
// idle for a later pick.
test('a freed channel is handed to the head waiter in the same turn', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1 });
  await warm(p);
  let dispatched = false;
  const first = p.tryRun({ ...REQ, script: 'sleep 0.1' });
  const second = p.tryRun({ ...REQ, script: ':', onDispatch: () => { dispatched = true; } });
  assert.equal(dispatched, false, 'queued, not dispatched');
  const seen = await first.then(() => ({ dispatched, queued: p.stats().queued }));
  assert.deepEqual(seen, { dispatched: true, queued: 0 },
    'by the time the first op\'s caller runs, the waiter already holds the channel');
  await second;
});

// PINS EXPIRY: a wait that outlives `waitMs` fails ETIMEDOUT with a message cc
// cannot re-classify as an FS error, leaves the queue, and the op never runs
// later when the channel frees.
test('a wait that outlives waitMs fails ETIMEDOUT, without an FS errno token, and the op never runs later', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1, waitMs: 100 });
  await warm(p);
  const w = r.at('ran');
  const busy = p.tryRun({ ...REQ, script: 'sleep 0.4' });
  const queued = p.tryRun({ ...REQ, script: `: > ${JSON.stringify(w)}` });
  await assert.rejects(queued, (e) => {
    assert.equal(e.code, 'ETIMEDOUT');
    noErrnoToken(e.message);
    return true;
  });
  assert.equal(p.stats().queued, 0, 'the expired waiter left the queue');
  await busy;
  assert.equal(await until(() => existsSync(w), 300), null, 'and it never ran once the channel freed');
  assert.equal(p.stats().expired, 1);
});

// PINS WITHDRAWAL: aborting a queued op's signal removes it at once and it never
// reaches a channel.
test('aborting a queued op withdraws it at once and it never runs', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1 });
  await warm(p);
  const w = r.at('ran');
  const ac = new AbortController();
  const busy = p.tryRun({ ...REQ, script: 'sleep 0.2' });
  const queued = p.tryRun({ ...REQ, script: `: > ${JSON.stringify(w)}`, signal: ac.signal });
  ac.abort();
  await assert.rejects(queued, (e) => e.notStarted === true);
  assert.equal(p.stats().queued, 0);
  await busy;
  assert.equal(await until(() => existsSync(w), 300), null, 'it never ran');
  assert.equal(p.stats().withdrawn, 1);
});

// ── demand growth ────────────────────────────────────────────────────

// PINS that a waiter's miss OPENS a channel and that the waiter RECEIVES it: a
// HAPPENS-BEFORE, not a clock — the second op settles while the first still runs.
test('an under-cap waiter receives the channel its miss opened while the busy op still runs', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 2 });
  await warm(p);
  let firstDone = false;
  const busy = p.tryRun({ ...REQ, script: 'sleep 1' });
  const watched = busy.then(() => { firstDone = true; });
  const res = await p.tryRun({ ...REQ, script: 'printf parallel' });
  assert.equal(res.stdout.toString(), 'parallel');
  assert.equal(firstDone, false, 'served concurrently, not after the busy op');
  assert.equal(p.stats().channels, 2);
  await watched;
});

// PINS DEMAND, not headroom: opens track unserved waiters, and never pass the cap.
test('opens in flight never exceed unserved waiters, nor the cap', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 4 });
  await warm(p);
  const busy = p.tryRun({ ...REQ, script: 'sleep 1' });
  await p.tryRun({ ...REQ, script: ':' });
  assert.equal(p.stats().channels, 2, 'one waiter asked for one channel, not for the cap\'s headroom');
  const many = Array.from({ length: 10 }, () => p.tryRun({ ...REQ, script: 'sleep 0.05' }));
  await Promise.all(many);
  assert.equal(await r.opens(), 4, 'ten waiters grew the bucket to the cap and no further');
  assert.equal(p.stats().channels, 4);
  assert.equal(p.stats().peak, 4, 'peak records the most channels live at once');
  await busy;
});

// PINS ONE-AT-A-TIME WHILE UNPROVEN: before a bucket has a live channel, only one
// open is in flight however many ops wait; once it is live, the rest follow.
test('an unproven bucket has at most one open in flight', async (t) => {
  const r = await rig(t);
  await r.set('hold');
  const p = pool(t, r, { maxPerTarget: 4 });
  const runs = Array.from({ length: 5 }, () => p.tryRun({ ...REQ, script: 'sleep 0.05' }));
  assert.ok(await until(async () => (await r.opens()) === 1, 2_000), 'the first open started');
  assert.equal(await until(async () => (await r.opens()) > 1, 300), null,
    'and no second open starts while the bucket is unproven');
  await r.clear('hold');
  await Promise.all(runs);
  const opens = await r.opens();
  assert.ok(opens > 1 && opens <= 4, `once proven, more opens followed, within the cap: ${opens}`);
});

// ── open backoff ─────────────────────────────────────────────────────

// PINS BACKOFF: after a failed open, a miss opens NOTHING until the backoff
// passes, and answers null synchronously so the op takes its own exec at once.
test('a failed open backs off: misses during backoff open nothing and return null at once', async (t) => {
  const r = await rig(t);
  await r.set('down');
  const c = clock();
  const p = pool(t, r, { now: c.now, backoff: { firstMs: 1_000, maxMs: 30_000 } });
  assert.equal(await p.tryRun({ ...REQ, script: ':' }), null, 'the waiter was released, not failed');
  assert.equal(await r.opens(), 1);
  assert.equal(p.stats().openFailed, 1, 'the failed open is counted');
  for (let i = 0; i < 3; i++) {
    assert.equal(p.tryRun({ ...REQ, script: ':' }), null, 'inside the backoff the answer is a synchronous null');
  }
  c.step(999);
  assert.equal(p.tryRun({ ...REQ, script: ':' }), null, 'still inside it at firstMs - 1');
  assert.equal(await until(async () => (await r.opens()) > 1, 300), null, 'and nothing was opened');
  c.step(1);
  const run = p.tryRun({ ...REQ, script: ':' });
  assert.ok(run instanceof Promise, 'at firstMs the next miss tries again');
  assert.equal(await run, null);
  assert.equal(await r.opens(), 2, 'with exactly one more open');
  assert.equal(p.stats().openFailed, 2, 'and every failed open is counted, none skipped during backoff');
});

// PINS THE SCHEDULE: doubling, capped at maxMs, and reset by a success.
test('backoff doubles to its ceiling and a success resets it', async (t) => {
  const r = await rig(t);
  await r.set('down');
  const c = clock();
  const p = pool(t, r, { now: c.now, backoff: { firstMs: 1_000, maxMs: 4_000 } });
  // Failure n is followed by a gap of min(1000·2^(n-1), 4000).
  assert.equal(await p.tryRun({ ...REQ, script: ':' }), null);
  for (const gap of [1_000, 2_000, 4_000, 4_000]) {
    c.step(gap - 1);
    assert.equal(p.tryRun({ ...REQ, script: ':' }), null, `no open 1 ms before the ${gap} ms gap ends`);
    c.step(1);
    const before = await r.opens();
    const run = p.tryRun({ ...REQ, script: ':' });
    assert.ok(run instanceof Promise, `an open is attempted once ${gap} ms have passed`);
    assert.equal(await run, null);
    assert.equal(await r.opens(), before + 1);
  }
  assert.equal(p.stats().openFailed, 5, 'one failed open per attempt');
  // Recovery: the next attempt succeeds and resets the count.
  await r.clear('down');
  c.step(4_000);
  assert.equal((await p.tryRun({ ...REQ, script: 'printf up' })).stdout.toString(), 'up');
  // Take the live channel away with the target down again, so the next miss
  // has to open.
  await r.set('down');
  await assert.rejects(p.tryRun({ ...REQ, script: KILL_THE_CHANNEL }), (e) => e.code === 'ETRANSPORT');
  assert.equal(await p.tryRun({ ...REQ, script: ':' }), null, 'the first failure after a success');
  c.step(999);
  assert.equal(p.tryRun({ ...REQ, script: ':' }), null);
  c.step(1);
  assert.ok(p.tryRun({ ...REQ, script: ':' }) instanceof Promise, 'backs off firstMs again, not the old ceiling');
});

// PINS RELEASE OVER EXPIRY: a down target releases its waiters to their own exec
// promptly; they are not left to run out a long wait.
test('while the target is down, queued waiters are released to their own exec well before waitMs', async (t) => {
  const r = await rig(t);
  await r.set('down');
  const p = pool(t, r, { waitMs: 10_000 });
  const runs = [p.tryRun({ ...REQ, script: ':' }), p.tryRun({ ...REQ, script: ':' })];
  const started = Date.now();
  assert.deepEqual(await Promise.all(runs), [null, null]);
  assert.ok(Date.now() - started < 5_000, 'released long before the wait could expire');
  const s = p.stats();
  assert.equal(s.expired, 0);
  assert.equal(s.released, 2);
});

// PINS the death path: a channel that dies with waiters queued and no way to
// replace it releases them, while its own in-flight op fails ETRANSPORT and is
// NEVER retried.
test('when the last live channel dies and no open can replace it, its waiters are released — and the in-flight op is not retried', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1 });
  await warm(p);
  const w = r.at('ran');
  await r.set('down');
  const busy = p.tryRun({ ...REQ, script: `printf x >> ${JSON.stringify(w)}; sleep 0.1; ${KILL_THE_CHANNEL}` });
  const queued = p.tryRun({ ...REQ, script: ':' });
  await assert.rejects(busy, (e) => e.code === 'ETRANSPORT');
  assert.equal(await queued, null, 'the waiter was released to its own exec');
  assert.equal(await fs.readFile(w, 'utf8'), 'x');
  assert.equal(await until(() => fs.readFile(w, 'utf8').then(s => s.length > 1), 300), null,
    'and the dead op ran exactly once');
});

// PINS HANDOFF AFTER RETIREMENT: a payload op that exits non-zero retires its
// channel, and a waiter queued behind it is carried on a REPLACEMENT — never
// handed the retired channel, whose stdin may hold the undrained payload.
test('a waiter behind a failed payload op is carried on a replacement, never the retired channel', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1 });
  await warm(p);
  const big = Buffer.alloc(256 * 1024, 0x61);
  const failed = p.tryRun({ ...REQ, script: 'exit 3', stdinData: big });
  const queued = p.tryRun({ ...REQ, script: 'printf fresh' });
  assert.equal((await failed).code, 3);
  const res = await queued;
  assert.equal(res.code, 0, 'the waiter was carried');
  assert.equal(res.stdout.toString(), 'fresh');
  assert.equal(p.stats().channels, 2, 'on a replacement channel');
});

// PINS RELEASE ONLY WHEN NOTHING CAN SERVE: when the last channel dies against
// a healthy target, the replacement open is in flight, so the waiter waits for
// it and rides it rather than being released to its own exec.
test('a waiter whose channel dies with a replacement opening is carried, not released', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1 });
  await warm(p);
  const busy = p.tryRun({ ...REQ, script: `sleep 0.1; ${KILL_THE_CHANNEL}` });
  const queued = p.tryRun({ ...REQ, script: 'printf replaced' });
  await assert.rejects(busy, (e) => e.code === 'ETRANSPORT');
  const res = await queued;
  assert.equal(res?.code, 0, 'the waiter was carried');
  assert.equal(res.stdout.toString(), 'replaced');
  assert.equal(p.stats().released, 0, 'nothing was released to its own exec');
  assert.equal(p.stats().channels, 2);
});

// PINS that `admitted` counts only ops the pool could plan for: a transport
// whose `channelPlan` answers null is not offered anything, so the census
// identity holds with nothing counted.
test('an op with no channel plan is not admitted', (t) => {
  const p = new ChannelPool({ transport: { kind: 'fake', channelPlan: () => null } });
  t.after(() => p.close());
  assert.equal(p.tryRun({ ...REQ, script: ':' }), null, 'null, synchronously');
  const s = p.stats();
  assert.equal(s.admitted, 0);
  assert.equal(s.admitted, s.carried + s.released + s.expired + s.withdrawn + s.queued);
});

// ── idle close ───────────────────────────────────────────────────────

// PINS LINGER and BUCKET RETIREMENT: an idle channel closes by itself, and its
// emptied bucket is forgotten even though no op ever names it again.
test('a channel idle past lingerMs closes, and its emptied bucket is forgotten with no further op naming it', async (t) => {
  const r = await rig(t);
  // A 400 ms linger against r2 ops every 40 ms: r2's channel survives a host
  // stall of ~360 ms, while r1's closes about 400 ms in.
  const p = pool(t, r, { lingerMs: 400 });
  await warm(p, { remoteId: 'r1' });
  assert.equal(p.stats().buckets, 1);
  // Only r2 from here on, until r1's channel has closed (bounded).
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && p.stats().idleClosed === 0) {
    await p.tryRun({ ...REQ, remoteId: 'r2', script: ':' });
    await new Promise(res => setTimeout(res, 40));
  }
  const s = p.stats();
  assert.equal(s.idleClosed, 1, 'r1\'s channel closed on its own');
  assert.equal(s.buckets, 1, 'and only r2\'s bucket is left');
  assert.equal(s.live, 1);
});

// PINS that the idle timer never takes a BUSY channel.
test('a busy channel is never closed by the idle timer', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { lingerMs: 50 });
  await warm(p);
  const res = await p.tryRun({ ...REQ, script: 'sleep 0.3; printf done' });
  assert.equal(res.stdout.toString(), 'done', 'the op outlived the linger six times over');
  assert.equal(p.stats().idleClosed, 0);
});

// PINS FIRST-IDLE SELECTION: sequential load keeps re-using the same channel, so
// a surplus one ages out. Alternating between idle channels would keep both warm.
test('under steady sequential load the surplus channel ages out', async (t) => {
  const r = await rig(t);
  // Ops every 50 ms against a 400 ms linger: the picked channel survives a host
  // stall of ~350 ms. Alternating would use each channel every 100 ms and keep
  // both warm until the bounded loop gives up.
  const LINGER = 400;
  const p = pool(t, r, { maxPerTarget: 2, lingerMs: LINGER });
  await warm(p);
  const busy = p.tryRun({ ...REQ, script: 'sleep 0.1' });
  await p.tryRun({ ...REQ, script: ':' });
  await busy;
  assert.equal(p.stats().live, 2, 'two channels to start with');
  const deadline = Date.now() + 3 * LINGER;
  while (Date.now() < deadline && p.stats().live > 1) {
    await p.tryRun({ ...REQ, script: ':' });
    await new Promise(res => setTimeout(res, 50));
  }
  assert.equal(p.stats().live, 1, 'the channel nobody picked closed');
});

// PINS that queue time is not charged to the in-flight watchdog: a waiter that
// waits longer than `idleMs` still succeeds once dispatched.
test('queue time is not charged to the in-flight watchdog', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1, idleMs: 150, waitMs: 2_000 });
  await warm(p);
  const busy = p.tryRun({ ...REQ, script: 'i=0; while [ $i -lt 6 ]; do printf .; sleep 0.1; i=$((i+1)); done' });
  const started = Date.now();
  const res = await p.tryRun({ ...REQ, script: 'printf ok' });
  assert.equal(res.stdout.toString(), 'ok');
  assert.ok(Date.now() - started > 150, 'it waited longer than idleMs');
  await busy;
});

// PINS close(): every waiter is rejected ETRANSPORT and its wait timer cleared.
test('close() rejects every waiter ETRANSPORT and leaves no live timer', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1, waitMs: 100 });
  await warm(p);
  const busy = p.tryRun({ ...REQ, script: 'sleep 0.3' });
  const queued = p.tryRun({ ...REQ, script: ':' });
  p.close();
  await assert.rejects(queued, (e) => e.code === 'ETRANSPORT');
  await busy.catch(() => {});
  await new Promise(res => setTimeout(res, 200));
  assert.equal(p.stats().expired, 0, 'the cleared wait timer never fired');
  assert.equal(p.stats().queued, 0);
});

// PINS that killing a channel ends its process even while a command runs in it:
// end of input alone stops only an idle shell.
test('killing a busy channel ends the channel shell', async (t) => {
  const r = await rig(t);
  const p = pool(t, r);
  await warm(p);
  const pids = [];
  // The op outlives its killed channel shell and holds its pipes.
  t.after(() => pids.forEach(pid => safeKill(pid)));
  const f = shellQuote(r.at('pids'));
  const busy = p.tryRun({ ...REQ, script: `echo $PPID $$ > ${f}.tmp; mv ${f}.tmp ${f}; exec sleep 30` });
  const rejected = assert.rejects(busy, (e) => e.code === 'ETRANSPORT');
  assert.ok(await until(() => existsSync(r.at('pids'))), 'the op is running');
  pids.push(...(await fs.readFile(r.at('pids'), 'utf8')).trim().split(' ').map(Number));
  const [channel] = pids;
  p.close();
  await rejected;
  const gone = () => { try { process.kill(channel, 0); return false; } catch { return true; } };
  assert.ok(await until(gone, 3_000), 'the channel shell is gone');
});

// ── the census ───────────────────────────────────────────────────────

// PINS THE IDENTITY admitted = carried + released + expired + withdrawn + queued.
test('the census accounts for every admitted op', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1, waitMs: 150 });
  await warm(p);
  const busy = p.tryRun({ ...REQ, script: 'sleep 0.4' });
  const ac = new AbortController();
  const withdrawn = p.tryRun({ ...REQ, script: ':', signal: ac.signal });
  ac.abort();
  await assert.rejects(withdrawn);
  await assert.rejects(p.tryRun({ ...REQ, script: ':' }), (e) => e.code === 'ETIMEDOUT');
  await busy;
  await r.set('down');
  await assert.rejects(p.tryRun({ ...REQ, script: KILL_THE_CHANNEL }), (e) => e.code === 'ETRANSPORT');
  assert.equal(await p.tryRun({ ...REQ, script: ':' }), null);
  assert.equal(p.tryRun({ ...REQ, script: ':' }), null);
  const s = p.stats();
  for (const k of ['carried', 'released', 'expired', 'withdrawn']) assert.ok(s[k] >= 1, `${k} was exercised: ${JSON.stringify(s)}`);
  assert.equal(s.admitted, s.carried + s.released + s.expired + s.withdrawn + s.queued, JSON.stringify(s));
});

// PINS that handoff and growth obey a LOWERED cap: a channel freed above the new
// cap retires rather than being handed on, and nothing reopens.
test('lowering the cap with waiters queued never opens above the new cap', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { waitMs: 3_000 });
  const TWO = { ...REQ, maxChannels: 2 };
  await warm(p, TWO);
  const a = p.tryRun({ ...TWO, script: 'sleep 0.6' });
  const b = p.tryRun({ ...TWO, script: 'sleep 0.1' });
  await until(() => p.stats().live === 2, 2_000);
  const w1 = p.tryRun({ ...TWO, script: ':' });
  const w2 = p.tryRun({ ...REQ, maxChannels: 1, script: ':' });
  await Promise.all([a, b, w1, w2]);
  const s = p.stats();
  assert.equal(s.channels, 2, 'no channel was opened after the cap fell');
  assert.equal(s.live, 1, 'the channel freed above the new cap retired instead of being handed on');
});

// PINS that waits are measured and reported from the ops that waited.
test('wait percentiles are reported from ops that waited', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1 });
  await warm(p);
  const busy = p.tryRun({ ...REQ, script: 'sleep 0.1' });
  await Promise.all([busy, p.tryRun({ ...REQ, script: ':' }), p.tryRun({ ...REQ, script: ':' })]);
  const s = p.stats();
  assert.ok(s.waited >= 2, JSON.stringify(s));
  assert.ok(s.waitMaxMs > 0, 'the longest wait is recorded');
  assert.ok(s.opP50Ms > 0, 'carried ops are recorded');
  // Three ops waited: the warm-up (for the open, a few ms) and two behind a
  // 100 ms op (each ≥ ~100 ms). The median is one of the long ones, so it
  // reports a bucket bound of at least 100; a percentile read off the wrong
  // rank, or off the open's wait alone, reports less.
  assert.ok(s.waitMaxMs >= 90, `the queued waits really were ~100 ms: ${JSON.stringify(s)}`);
  assert.ok(s.waitP50Ms >= 100, `the median wait is a long one: ${JSON.stringify(s)}`);
  assert.ok(s.opP95Ms >= 100, `the slowest carried ops include the 100 ms one: ${JSON.stringify(s)}`);
  // Op latency runs from the `tryRun` call, so it INCLUDES queue time. The four
  // carried ops are the warm-up (an open, a few ms), the 100 ms busy op and the
  // two waiters (~100 ms queued + ~1 ms run): the second-smallest is ≥ 100 ms.
  // Measured from dispatch instead, the waiters read ~1 ms and the median
  // falls to the first bucket.
  assert.ok(s.opP50Ms >= 100, `the op median includes queue time: ${JSON.stringify(s)}`);
});

// ── makeRunner ───────────────────────────────────────────────────────

// PINS that a RELEASED op (`null`) is run on the spawn path and answered like it.
test('a released op runs on its own spawn and reads like it', async (t) => {
  const r = await rig(t);
  await r.set('nochannel');
  const p = pool(t, r);
  const run = makeRunner(r.transport, {}, 'r1', { channels: p });
  const res = await run({ script: 'printf spawned' });
  assert.equal(res.code, 0);
  assert.equal(res.stdout.toString(), 'spawned');
  assert.equal(p.stats().released, 1, 'and it really was released by the pool');
});

// PINS the property the handshake exists for: against a down target the op's own
// exec surfaces the transport's classified error, not a bare channel failure.
test('a released op against a down target surfaces the transport\'s classified error', async (t) => {
  const r = await rig(t);
  await r.set('down');
  const p = pool(t, r);
  const run = makeRunner(r.transport, {}, 'r1', { channels: p });
  await assert.rejects(run({ script: ':' }), (e) => e.code === 'ENOREMOTE');
});

// PINS that a pool wait expiry reaches the caller as ETIMEDOUT, not remapped.
test('a pool wait expiry passes through as ETIMEDOUT', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1, waitMs: 100 });
  await warm(p);
  const busy = p.tryRun({ ...REQ, script: 'sleep 0.3' });
  const run = makeRunner(r.transport, {}, 'r1', { channels: p });
  await assert.rejects(run({ script: ':' }), (e) => e.code === 'ETIMEDOUT');
  await busy;
});

// ── retirement after an op that ended by signal ──────────────────────

// A far-side wait for `<dir>/<name>`. It gives up once the rig's directory is
// gone, so a failed test's cleanup releases every waiter, and after 500 polls
// (5 s or more) regardless.
const awaitFile = (r, name) => `i=0; while [ -d ${shellQuote(r.dir)} ] && [ ! -e ${shellQuote(r.at(name))} ]`
  + ' && [ $i -lt 500 ]; do sleep 0.01; i=$((i+1)); done';

// Each case leaves a background writer behind an op whose shell, or whose child,
// dies by signal. `op` is what follows the `&`; `abort` cancels the caller after
// dispatch, as cc's `close` on a file operation does.
const KILLED = [
  { what: 'its own shell is killed', op: 'kill -9 $$' },
  { what: 'it passes on a child\'s signal status', op: "/bin/sh -c 'kill -9 $$'; exit $?" },
  { what: 'its caller cancelled it', op: 'kill -9 $$', abort: true },
];

// PINS that no op's leftover reaches the next op: after an op that ended by
// signal the queued op runs on a replacement channel. The stray writer outlives
// its op and writes on both streams once the next op is running.
for (const { what, op, abort = false } of KILLED) {
  test(`a queued op never receives a killed op's bytes: ${what}`, async (t) => {
    const r = await rig(t);
    const p = pool(t, r, { maxPerTarget: 1 });
    await warm(p);
    const g = shellQuote(r.at('go'));
    const d = shellQuote(r.at('done'));
    const ac = new AbortController();
    const first = p.tryRun({
      ...REQ,
      signal: ac.signal,
      script: `( trap '' PIPE; ${awaitFile(r, 'go')}; printf STRAY; printf STRAY >&2; : > ${d} ) & ${op}`,
    });
    const second = p.tryRun({ ...REQ, script: `: > ${g}; ${awaitFile(r, 'done')}; printf clean` });
    if (abort) {
      ac.abort();
      await assert.rejects(first, /closed by the client/);
    } else {
      assert.equal((await first).code, 137);
    }
    const res = await second;
    assert.equal(res.stdout.toString(), 'clean');
    assert.equal(res.stderr, '');
    assert.equal(p.stats().channels, 2, 'on a second channel');
  });
}

// PINS THE BOUNDARY: an exit status below 128 keeps the channel, so an ordinary
// failure (an `ENOENT`, a refusal, a missing binary) costs no reopen, and one of
// 128 or more retires it.
test('a channel is retired at an exit status of 128 or more, and kept below it', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1 });
  await warm(p);
  for (const [code, retired] of [[1, false], [2, false], [126, false], [127, false], [128, true], [129, true], [137, true]]) {
    const before = p.stats().channels;
    assert.equal((await p.tryRun({ ...REQ, script: `exit ${code}` })).code, code);
    assert.equal((await p.tryRun({ ...REQ, script: ':' })).code, 0);
    assert.equal(p.stats().channels - before, retired ? 1 : 0, `exit ${code}`);
  }
});

// A channel whose PATH puts shims first, each a `/bin/sh` body.
async function shimmed(t, r, shims) {
  const bin = r.at('bin');
  await fs.mkdir(bin);
  for (const [name, body] of Object.entries(shims)) {
    await fs.writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  r.transport.channelPlan = () => ({
    file: '/bin/sh', args: [], env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  const p = pool(t, r, { maxPerTarget: 1 });
  await warm(p);
  return p;
}

// PINS that a `readDirs` that exits 0 has no writer left even when one of its
// `find`s was killed, so its channel is kept, and is clean.
test('a `readDirs` whose inner `find` is killed exits 0 and leaves a clean channel', async (t) => {
  const r = await rig(t);
  const p = await shimmed(t, r, { find: 'printf partial\nkill -9 $$' });
  const res = await p.tryRun({ ...REQ, script: readDirsArgv('L/usr').map(shellQuote).join(' ') });
  assert.equal(res.code, 0);
  assert.ok(res.stdout.includes('#s137'), JSON.stringify(res.stdout.toString()));
  assert.equal((await p.tryRun({ ...REQ, script: 'printf clean' })).stdout.toString(), 'clean');
  assert.equal(p.stats().channels, 1, 'the channel was kept');
});

// PINS that a file read's script waits for its last writer even when an earlier
// pipeline stage is killed: it exits 0 only after that writer is done.
test('a `readFile` with a killed stage settles after its last writer, and leaves a clean channel', async (t) => {
  const r = await rig(t);
  const p = await shimmed(t, r, {
    tail: 'kill -9 $$',
    base64: 'cat > /dev/null; sleep 0.1; printf LATE',
  });
  await fs.writeFile(r.at('file'), 'content');
  const res = await p.tryRun({ ...REQ, script: buildReadScript({ path: r.at('file') }) });
  assert.equal(res.code, 0);
  assert.ok(res.stdout.includes('LATE'), JSON.stringify(res.stdout.toString()));
  assert.equal((await p.tryRun({ ...REQ, script: 'printf clean' })).stdout.toString(), 'clean');
  assert.equal(p.stats().channels, 1, 'the channel was kept');
});

// PINS that a killed op never waits for the watchdog. Its shell dies first and
// its writers still send megabytes on both streams, so they race bash's end
// marker, whose leading newline is a write of its own. A marker missed that way
// fails the op ETRANSPORT after `idleMs`.
test('a killed op settles by its marker while its leftovers are still writing', async (t) => {
  if (!existsSync('/bin/bash')) { t.skip('no /bin/bash'); return; }
  const transport = { kind: 'fake', channelPlan: () => ({ file: '/bin/bash', args: [] }) };
  const p = new ChannelPool({ transport, idleMs: 400, maxPerTarget: 1 });
  t.after(() => p.close());
  const script = '(exec dd if=/dev/zero bs=4096 count=2000 status=none) &'
    + ' (exec dd if=/dev/zero bs=64 count=5000 status=none >&2) & sleep 0.005; kill -9 $$';
  const outcomes = [];
  for (let i = 0; i < 40; i++) {
    const dead = await p.tryRun({ ...REQ, script, collect: false }).then(r => r.code, e => e.code);
    const next = await p.tryRun({ ...REQ, script: 'printf clean' });
    outcomes.push(`${dead} ${next.stdout.toString()}|${next.stderr}`);
  }
  assert.deepEqual(outcomes, Array.from({ length: 40 }, () => '137 clean|'));
});

// ── the lost op ──────────────────────────────────────────────────────

// PINS that every op that may still be running on the far side is reported lost,
// exactly once: its channel's client killed, the watchdog, and a cancelled op
// that never ended.
test('onLost fires once for a killed client, a watchdog kill and a cancelled op that never ends', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1, idleMs: 500 });
  const lost = [];
  const run = (what, script, extra = {}) => p.tryRun({ ...REQ, script, onLost: () => lost.push(what), ...extra });
  await warm(p);
  await assert.rejects(run('client', KILL_THE_CHANNEL), (e) => e.code === 'ETRANSPORT');
  await assert.rejects(run('watchdog', awaitFile(r, 'gate')), (e) => e.code === 'ETRANSPORT');
  const ac = new AbortController();
  const cancelled = run('cancelled', awaitFile(r, 'gate'), { signal: ac.signal });
  assert.ok(await until(() => p.stats().carried === 4), 'dispatched');
  ac.abort();
  await assert.rejects(cancelled, /closed by the client/);
  assert.ok(await until(() => lost.length === 3), JSON.stringify(lost));
  assert.equal(await until(() => lost.length > 3, 300), null);
  assert.deepEqual(lost, ['client', 'watchdog', 'cancelled']);
});

// PINS that nothing is reported lost that cannot be running: an op that ended,
// by exit or by signal, one still queued, and everything at `close()`, where the
// launcher reaps for itself.
test('onLost does not fire for an ended op, a queued op, or close()', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1 });
  const lost = [];
  const run = (what, script) => p.tryRun({ ...REQ, script, onLost: () => lost.push(what) });
  await warm(p);
  assert.equal((await run('ended', ':')).code, 0);
  assert.equal((await run('signalled', 'kill -9 $$')).code, 137);
  await warm(p);
  const busy = run('busy', `: > ${shellQuote(r.at('started'))}; ${awaitFile(r, 'gate')}`);
  const queued = run('queued', ':');
  assert.ok(await until(() => existsSync(r.at('started'))), 'the op is on the channel');
  p.close();
  await assert.rejects(queued, (e) => e.code === 'ETRANSPORT');
  await busy.catch(() => {});
  assert.deepEqual(lost, []);
});

// ── large payloads, a changed credential ─────────────────────────────

// PINS that a payload past the plan's limit never meets the channel's watchdog:
// it is not admitted at all, and one at the limit is carried.
test('a payload over maxPayloadBytes is refused to its own exec; one at the limit is carried', async (t) => {
  const r = await rig(t);
  const base = r.transport.channelPlan;
  r.transport.channelPlan = (...a) => ({ ...base(...a), maxPayloadBytes: 1000 });
  const p = pool(t, r);
  await warm(p);
  assert.equal(p.tryRun({ ...REQ, script: 'cat', stdinData: Buffer.alloc(1001, 0x61) }), null);
  assert.equal(p.stats().admitted, 1);
  const res = await p.tryRun({ ...REQ, script: 'cat', stdinData: Buffer.alloc(1000, 0x61) });
  assert.equal(res.stdout.length, 1000);
});

// PINS that a changed password takes effect: the bucket is keyed on argv, which
// the password is not part of, so the next open takes the latest plan.
test('a plan with the same argv and a new env opens the next channel with the new env', async (t) => {
  const r = await rig(t);
  let password = 'old';
  r.transport.channelPlan = () => ({ file: '/bin/sh', args: [], env: { ...process.env, PASSWORD_UNDER_TEST: password } });
  const p = pool(t, r, { maxPerTarget: 1 });
  const read = async () => (await p.tryRun({ ...REQ, script: 'printf %s "$PASSWORD_UNDER_TEST"' })).stdout.toString();
  assert.equal(await read(), 'old');
  password = 'new';
  await assert.rejects(p.tryRun({ ...REQ, script: KILL_THE_CHANNEL }));
  assert.equal(await read(), 'new');
});

// PINS that a plan's `stdinHead` reaches the held shell first, and that two plans
// differing in nothing else never share a channel.
test('plans that differ only in stdinHead have a channel each', async (t) => {
  const r = await rig(t);
  r.transport.channelPlan = (_config, { remoteId }) => ({
    file: '/bin/sh', args: [], stdinHead: Buffer.from(`WHO=${remoteId}; export WHO\n`),
  });
  const p = pool(t, r);
  for (const remoteId of ['a', 'b', 'a']) {
    const res = await p.tryRun({ ...REQ, remoteId, script: 'printf %s "$WHO"' });
    assert.equal(res.stdout.toString(), remoteId);
  }
  assert.equal(p.stats().buckets, 2);
  assert.equal(p.stats().channels, 2);
});

// ── the idle probe ───────────────────────────────────────────────────

const MUTE_RELAY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'muteRelay.mjs');

// Channels behind a relay the test can silence, on a clock the test steps.
async function muted(t, { probeIdle = true, ...opts } = {}) {
  const r = await rig(t);
  r.transport.channelPlan = () => ({
    file: process.execPath, args: [MUTE_RELAY, r.dir, '/bin/sh'], probeIdle,
  });
  const c = clock();
  const p = pool(t, r, { now: c.now, probeAfterMs: 5_000, probeMs: 300, ...opts });
  const relays = async () => (await fs.readFile(r.at('relays'), 'utf8')).trim().split('\n');
  const input = () => fs.readFile(r.at('input'), 'utf8');
  const commands = async () => (await input()).split('rc=$?').length - 1;
  const silence = async () => Promise.all((await relays()).map(pid => r.set(`mute.${pid}`)));
  return { r, p, c, relays, input, commands, silence };
}

// PINS that a dead idle connection costs a bounded probe, never an op: the op
// runs once, on a new channel, long before the watchdog.
test('a stale channel that no longer answers is replaced, and the op runs once on the new one', async (t) => {
  const { r, p, c, silence } = await muted(t, { maxPerTarget: 1, idleMs: 8_000 });
  await warm(p);
  await silence();
  c.step(5_000);
  const ran = shellQuote(r.at('ran'));
  const started = Date.now();
  const res = await p.tryRun({ ...REQ, script: `printf x >> ${ran}; printf ok` });
  assert.equal(res.stdout.toString(), 'ok');
  assert.ok(Date.now() - started < 4_000, `${Date.now() - started} ms`);
  assert.equal(await fs.readFile(r.at('ran'), 'utf8'), 'x');
  assert.equal(p.stats().channels, 2);
});

// Fill the bucket with `n` live, idle channels.
async function fill(p, n) {
  await warm(p);
  await Promise.all(Array.from({ length: n }, () => p.tryRun({ ...REQ, script: 'sleep 0.3' })));
  assert.equal(p.stats().live, n);
}

// PINS that silent idle channels are probed together, never one after another:
// whatever the cap, the op waits about one probe limit and one open, runs once,
// and answers on a new channel. No open starts while the probes are out.
test('silent idle channels, as after a suspend, cost one probe limit and one open', async (t) => {
  const { r, p, c, relays, silence } = await muted(t, { maxPerTarget: 4, idleMs: 8_000, probeMs: 1_000 });
  await fill(p, 3);
  await silence();
  c.step(5_000);
  const ran = shellQuote(r.at('ran'));
  const started = Date.now();
  const run = p.tryRun({ ...REQ, script: `printf x >> ${ran}; printf ok` });
  assert.equal(await until(async () => (await relays()).length > 3, 300), null, 'no open beside the probes');
  assert.equal((await run).stdout.toString(), 'ok');
  const took = Date.now() - started;
  assert.ok(took >= 1_000 && took < 2_000, `one probe limit, not three: ${took} ms`);
  assert.equal(await fs.readFile(r.at('ran'), 'utf8'), 'x');
  assert.equal((await relays()).length, 4, 'one new channel');
  assert.equal(p.stats().live, 1);
});

// PINS that one healthy channel among silent ones serves the op as soon as it
// answers: nothing waits for the dead ones' probes to expire.
test('a healthy channel among silent ones serves the op without waiting for them', async (t) => {
  const { r, p, c, relays } = await muted(t, { maxPerTarget: 3, idleMs: 8_000, probeMs: 3_000 });
  await fill(p, 3);
  const [a, b] = await relays();
  await r.set(`mute.${a}`);
  await r.set(`mute.${b}`);
  c.step(5_000);
  const started = Date.now();
  assert.equal((await p.tryRun({ ...REQ, script: 'printf ok' })).stdout.toString(), 'ok');
  assert.ok(Date.now() - started < 1_500, `${Date.now() - started} ms`);
  assert.equal((await relays()).length, 3, 'and opened nothing');
});

// PINS that a probe of a healthy channel costs one round trip and no login.
test('an op on a stale live channel is probed first, and opens no second channel', async (t) => {
  const { r, p, c, commands, input } = await muted(t);
  await warm(p);
  const before = await commands();
  const sent = (await input()).length;
  c.step(5_000);
  const res = await p.tryRun({ ...REQ, script: `printf x >> ${shellQuote(r.at('ran'))}; printf ok` });
  assert.equal(res.stdout.toString(), 'ok');
  assert.equal(await commands() - before, 2, 'the probe and the op');
  const [probe] = (await input()).slice(sent).split('\n');
  assert.doesNotMatch(probe, /CC_EXEC_TOKEN|printf x/, 'the probe carries no token and no script');
  assert.equal(await fs.readFile(r.at('ran'), 'utf8'), 'x', 'and the op ran once');
  assert.equal(p.stats().channels, 1);
});

// PINS that only a plan that asks is probed: docker and agent channels are
// handed their op at once, however long they sat.
test('without probeIdle nothing is probed', async (t) => {
  const { p, c, commands } = await muted(t, { probeIdle: false });
  await warm(p);
  const before = await commands();
  c.step(60_000);
  assert.equal((await p.tryRun({ ...REQ, script: ':' })).code, 0);
  assert.equal(await commands() - before, 1);
});

// PINS the login bound: a burst filling a proven bucket to its cap never has
// more than cap - 1 opens in progress.
test('a burst with cap waiters has at most cap - 1 opens in progress', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 4 });
  await warm(p);
  await r.set('hold');
  const runs = Array.from({ length: 5 }, () => p.tryRun({ ...REQ, script: 'sleep 0.3' }));
  assert.ok(await until(async () => (await r.opens()) === 4, 2_000), 'three opens beside the live channel');
  assert.equal(await until(async () => (await r.opens()) > 4, 300), null);
  await r.clear('hold');
  await Promise.all(runs);
});

// PINS that a reap arriving after its op settled touches nothing: tokens are per
// op, so the op now on the channel is not matched.
test('a late reap never touches the op now on the channel', async (t) => {
  const r = await rig(t);
  const p = pool(t, r, { maxPerTarget: 1 });
  await warm(p);
  const [a, b] = [randomBytes(12).toString('hex'), randomBytes(12).toString('hex')];
  assert.equal((await p.tryRun({ ...REQ, token: a, script: ':' })).code, 0);
  const started = shellQuote(r.at('started'));
  const run = p.tryRun({ ...REQ, token: b, script: `: > ${started}; ${awaitFile(r, 'gate')}; printf clean` });
  assert.ok(await until(() => existsSync(r.at('started'))), 'the second op is running');
  const reaped = execFileSync('/bin/sh', ['-c', buildReapScript(a)], { encoding: 'utf8' });
  assert.match(reaped, /^CCREAP ok 0 /);
  await r.set('gate');
  const res = await run;
  assert.equal(res.code, 0);
  assert.equal(res.stdout.toString(), 'clean');
});

// PINS that a probe is over when it answers: a bucket that was probed still grows.
test('after a probe the bucket still grows', async (t) => {
  const { p, c, relays } = await muted(t, { maxPerTarget: 2 });
  await warm(p);
  c.step(5_000);
  await p.tryRun({ ...REQ, script: ':' });
  await Promise.all([p.tryRun({ ...REQ, script: 'sleep 0.3' }), p.tryRun({ ...REQ, script: 'sleep 0.3' })]);
  assert.equal((await relays()).length, 2);
  assert.equal(p.stats().live, 2);
});

// PINS the shipped idle threshold at its boundary.
test('by default a channel is probed from 5 s idle, not before', async (t) => {
  const { p, c, commands } = await muted(t, { probeAfterMs: undefined, probeMs: undefined });
  await warm(p);
  const sent = async (idle) => {
    const before = await commands();
    c.step(idle);
    await p.tryRun({ ...REQ, script: ':' });
    return await commands() - before;
  };
  assert.equal(await sent(4_999), 1);
  assert.equal(await sent(5_000), 2);
});

// PINS the shipped probe limit: a silent channel is given up at it, long before
// the op watchdog.
test('by default a silent channel is replaced after 2 s', async (t) => {
  const { p, c, silence } = await muted(t, { maxPerTarget: 1, probeAfterMs: undefined, probeMs: undefined });
  await warm(p);
  await silence();
  c.step(5_000);
  const started = Date.now();
  assert.equal((await p.tryRun({ ...REQ, script: ':' })).code, 0);
  const took = Date.now() - started;
  assert.ok(took >= 2_000 && took < 4_000, `${took} ms`);
});

// PINS that the probe takes the channel out of its linger: it is not closed
// under the op it is being probed for.
test('a channel probed as its linger is about to end serves the op and is not closed', async (t) => {
  const { p, c, relays } = await muted(t, { maxPerTarget: 1, lingerMs: 400, probeMs: 4_000 });
  await warm(p);
  const [pid] = await relays();
  c.step(5_000);
  process.kill(Number(pid), 'SIGSTOP');
  t.after(() => safeKill(Number(pid), 'SIGCONT'));
  const run = p.tryRun({ ...REQ, script: 'printf ok' });
  await new Promise(res => setTimeout(res, 700));
  process.kill(Number(pid), 'SIGCONT');
  assert.equal((await run).stdout.toString(), 'ok');
  assert.equal((await relays()).length, 1);
  assert.equal(p.stats().idleClosed, 0);
});
