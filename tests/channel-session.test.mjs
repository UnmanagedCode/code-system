// THE SESSION'S HALF OF THE BOUNDED POOL: what a queued, expired, released,
// closed or signalled channel exec looks like ON THE WIRE, and the census lines.
// A real `Session` over a real `ChannelPool` whose channel is this machine's
// `/bin/sh`, with small injected timings and no docker anywhere.
//
// HOLDING THE ONE CHANNEL BUSY, DETERMINISTICALLY: a `readFile` of one byte from
// a fresh FIFO blocks in `tail` until the test writes the FIFO. The exec under
// test is cc's `mkdir` derivation (an admission-table row) creating a witness
// path, so "it ran" is a file on disk.
//
// Every test names the invariant it pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChannelPool } from '../src/launcher/channel.mjs';
import { Session } from '../src/launcher/session.mjs';
import { readLauncherDiagnostics } from './launcherDiagnostics.mjs';

// The channel fails its open (exit 3) while `<dir>/down` or `<dir>/nochannel`
// exists. Its PATH puts `<dir>/bin` first, where an `env` wrapper blocks while
// `<dir>/slow` exists — how a test keeps a DISPATCHED admitted op in flight.
// `spawnPlan` runs the frame's argv locally, failing exit 3 while `<dir>/down`
// exists, which `classifyFailure` reads as the target being down.
const CHANNEL_SCRIPT = '[ -e "$1/down" ] && exit 3; [ -e "$1/nochannel" ] && exit 3; exec /bin/sh';
const SPAWN_SCRIPT = 'd=$1; shift; [ -e "$d/down" ] && { echo "target is down" >&2; exit 3; }; exec "$@"';

async function rig(t, poolOpts = {}, sessionOpts = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-chsess-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'bin'));
  await fs.writeFile(path.join(dir, 'bin', 'env'),
    `#!/bin/sh\nwhile [ -e ${JSON.stringify(path.join(dir, 'slow'))} ]; do sleep 0.01; done\nexec /usr/bin/env "$@"\n`,
    { mode: 0o755 });
  const reaps = [];
  const transport = {
    kind: 'fake',
    processGroupSignal: false,
    remotes: true,
    remoteDescriptors: false,
    validateConfig(raw) { return { ok: true, config: raw ?? {} }; },
    channelPlan(_config, { remoteId = null } = {}) {
      return {
        file: '/bin/sh',
        args: ['-c', CHANNEL_SCRIPT, 'sh', dir, remoteId ?? ''],
        env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}` },
      };
    },
    spawnPlan(_config, req) {
      return { file: '/bin/sh', args: ['-c', SPAWN_SCRIPT, 'sh', dir, ...req.argv], cwd: req.cwd, env: null, detached: false };
    },
    classifyFailure(_config, { code }) {
      return code === 3 ? { code: 'ENOREMOTE', message: 'target is down' } : null;
    },
    async reachability() { return { connected: true, detail: 'fake', fingerprint: 'fake:1' }; },
    async reap(_config, handle) { reaps.push(handle); },
  };
  const pool = poolOpts === null ? null
    : new ChannelPool({ transport, maxPerTarget: 1, lingerMs: 60_000, ...poolOpts });
  const frames = [];
  const warnings = [];
  const session = new Session({
    transport,
    source: {
      hasRemotes: () => true, list: async () => ['alpha'], mirrorFor: () => ({ mirrorRoot: null, exclude: [] }),
      async lookup(id) { return { ok: true, remote: { remoteId: id, config: {}, root: null } }; },
    },
    capabilities: { processGroupSignal: false, remotes: true, remoteDescriptors: false },
    write: f => frames.push(f),
    channels: pool,
    warn: m => warnings.push(m),
    onFatal: (m) => { throw new Error(m); },
    ...sessionOpts,
  });
  t.after(() => session.shutdown());
  await session.deliver({ type: 'hello', protocol: 1 });
  const at = (name) => path.join(dir, name);
  return {
    dir, at, pool, session, frames, warnings, reaps,
    set: (name) => fs.writeFile(at(name), ''),
    clear: (name) => fs.rm(at(name), { force: true }),
    send: (f) => session.deliver(f),
    of: (id) => frames.filter(f => f.id === id),
  };
}

async function until(pred, ms = 5_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await new Promise(res => setTimeout(res, 10));
  }
}

const terminal = (r, id) => until(() => r.of(id).find(f => ['exit', 'error', 'readFileResult'].includes(f.type)));

// Put a blocked `readFile` on the one channel; answers its release.
async function hold(r) {
  const fifo = r.at('hold.fifo');
  execFileSync('mkfifo', [fifo]);
  await r.send({ type: 'readFile', id: 'hold', remoteId: 'alpha', path: fifo, length: 1 });
  assert.ok(await until(() => r.pool.stats().carried >= 1), 'the read holds the channel');
  return async () => {
    await fs.writeFile(fifo, 'x');
    const f = await terminal(r, 'hold');
    assert.equal(f?.type, 'readFileResult', `the held read answered: ${JSON.stringify(f)}`);
  };
}

const mkdirFrame = (id, p) => ({
  type: 'exec', id, remoteId: 'alpha', cwd: '/', stdin: 'ignore', argv: ['env', 'LC_ALL=C', 'mkdir', '--', p],
});

// PINS WITHDRAWAL ON CLOSE: a queued exec that cc closes is withdrawn — it never
// runs once the channel frees, and nothing is written for its id.
test('a queued channel exec closed by cc never runs and emits nothing', async (t) => {
  const r = await rig(t);
  const release = await hold(r);
  const w = r.at('made');
  await r.send(mkdirFrame('e', w));
  assert.equal(r.pool.stats().queued, 1, 'the exec is queued behind the held read');
  await r.send({ type: 'close', id: 'e' });
  await release();
  assert.equal(await until(() => existsSync(w), 300), null, 'the closed exec never ran');
  assert.deepEqual(r.of('e'), [], 'and nothing was written for its id');
  assert.equal(r.pool.stats().withdrawn, 1);
});

// PINS the expiry frame: id-addressed `error` with code ETIMEDOUT.
test('a queued channel exec whose wait expires answers an id-addressed ETIMEDOUT error frame', async (t) => {
  const r = await rig(t, { waitMs: 150 });
  const release = await hold(r);
  await r.send(mkdirFrame('e', r.at('made')));
  const f = await terminal(r, 'e');
  assert.equal(f?.type, 'error');
  assert.equal(f.id, 'e');
  assert.equal(f.code, 'ETIMEDOUT');
  await release();
});

// PINS that a RELEASED exec takes the spawn path and answers exactly as an
// un-pooled session does — success and a down target alike.
test('a released channel exec takes the spawn path and answers exactly as the spawn path does', async (t) => {
  const r = await rig(t);
  await r.set('nochannel');
  await r.send(mkdirFrame('e', r.at('pooled')));
  const pooled = await terminal(r, 'e');
  assert.equal(r.pool.stats().released, 1, 'the pool released it');
  assert.ok(existsSync(r.at('pooled')), 'it ran');

  const u = await rig(t, null);
  await u.send(mkdirFrame('e', u.at('unpooled')));
  const unpooled = await terminal(u, 'e');
  assert.deepEqual(r.of('e'), u.of('e'), 'the same frames, field for field');
  assert.deepEqual(pooled, unpooled);

  await r.set('down');
  await r.send(mkdirFrame('d', r.at('down-made')));
  const f = await terminal(r, 'd');
  assert.equal(f?.type, 'error');
  assert.equal(f.code, 'ENOREMOTE', 'the transport classified the down target');
});

// PINS that a `signal` frame on a QUEUED exec ends it at once with an exit naming
// the signal, the op never runs, and no reap is relayed (nothing ran to reap).
test('a signal frame on a queued channel exec answers exit with that signal, and the op never runs', async (t) => {
  const r = await rig(t);
  const release = await hold(r);
  const w = r.at('made');
  await r.send(mkdirFrame('e', w));
  await r.send({ type: 'signal', id: 'e', signal: 'SIGTERM' });
  const f = await terminal(r, 'e');
  assert.deepEqual({ type: f?.type, code: f?.code, signal: f?.signal, timedOut: f?.timedOut },
    { type: 'exit', code: 1, signal: 'SIGTERM', timedOut: false });
  assert.equal('descendantsMaySurvive' in f, false, 'nothing ran, so nothing may survive');
  await release();
  assert.equal(await until(() => existsSync(w), 300), null, 'the signalled exec never ran');
  assert.deepEqual(r.reaps, [], 'and no reap was relayed for it');
});

// PINS that the withdrawal is NOT over-applied: a DISPATCHED exec that cc closes
// is reaped by its token as before, and no frame goes out for it.
test('a dispatched channel exec is not aborted by close — it is reaped as before', async (t) => {
  const r = await rig(t);
  await r.set('slow');
  await r.send(mkdirFrame('e', r.at('made')));
  assert.ok(await until(() => r.pool.stats().carried >= 1), 'the exec was dispatched');
  await r.send({ type: 'close', id: 'e' });
  assert.ok(await until(() => r.reaps.length >= 1), 'close relayed a reap');
  await r.clear('slow');
  await until(() => r.pool.stats().live === 1 && r.pool.stats().queued === 0
    && existsSync(r.at('made')));
  assert.equal(await until(() => r.of('e').length > 0, 300), null, 'no ETRANSPORT, and no frame at all, for the id');
  assert.equal(r.reaps.length, 1, 'reaped exactly once');
});

// PINS EMITTER/READER PARITY and SILENCE WHEN IDLE: interim lines appear only
// while the counters change, shutdown emits one final line, and both parse with
// the reader the bound runs use.
test('the interim census line appears only while counters change, and shutdown emits final', async (t) => {
  const r = await rig(t, {}, { censusIntervalMs: 50 });
  const interim = () => r.warnings.filter(w => / \| interim /.test(w));
  await new Promise(res => setTimeout(res, 150));
  assert.equal(interim().length, 0, 'an idle launcher writes nothing');
  await r.send(mkdirFrame('e', r.at('made')));
  assert.equal((await terminal(r, 'e'))?.type, 'exit');
  assert.ok(await until(() => interim().length >= 1, 2_000), 'activity produced an interim line');
  // A tick may have landed mid-op too; let one more interval report the
  // settled counters before measuring silence.
  await new Promise(res => setTimeout(res, 100));
  const n = interim().length;
  await new Promise(res => setTimeout(res, 200));
  assert.equal(interim().length, n, `four quiet intervals later, nothing more: ${JSON.stringify(interim())}`);
  await r.session.shutdown();
  const finals = r.warnings.filter(w => / \| final /.test(w));
  assert.equal(finals.length, 1);
  const d = readLauncherDiagnostics(r.warnings.join('\n'), { expectCensus: true });
  assert.deepEqual(d.problems, []);
  assert.equal(d.sessions, 1, 'only the final line is a session');
  assert.equal(d.carried, 1);
  assert.equal(d.admitted, 1);
});
