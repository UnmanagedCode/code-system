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
import { constants, existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChannelPool } from '../src/launcher/channel.mjs';
import { buildReapScript } from '../src/launcher/kinds/reapscript.mjs';
import { MAX_LINE_BYTES } from '../src/launcher/protocol.mjs';
import { Session } from '../src/launcher/session.mjs';
import { readDirsArgv } from './ccReadDirs.mjs';
import { readLauncherDiagnostics } from './launcherDiagnostics.mjs';

// The channel fails its open (exit 3) while `<dir>/down` or `<dir>/nochannel`
// exists. Its PATH puts `<dir>/bin` first, where a `mkdir` wrapper blocks while
// `<dir>/slow` exists — how a test keeps a DISPATCHED admitted op in flight.
// `spawnPlan` runs the frame's argv locally, failing exit 3 while `<dir>/down`
// exists, which `classifyFailure` reads as the target being down.
const CHANNEL_SCRIPT = '[ -e "$1/down" ] && exit 3; [ -e "$1/nochannel" ] && exit 3; exec /bin/sh';
const SPAWN_SCRIPT = 'd=$1; shift; [ -e "$d/down" ] && { echo "target is down" >&2; exit 3; }; exec "$@"';

const realTool = (name) => execFileSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
const MKDIR = realTool('mkdir');

// Feed a FIFO without blocking: a reader still parked on it gets its byte and
// ends; with no reader the open fails ENXIO and there is nothing to free.
async function unblock(fifo) {
  let fh;
  try { fh = await fs.open(fifo, constants.O_WRONLY | constants.O_NONBLOCK); }
  catch { return; }
  try { await fh.write('x'); } catch { /* reader gone mid-write */ } finally { await fh.close(); }
}

async function rig(t, poolOpts = {}, sessionOpts = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-chsess-'));
  const fifos = [];
  // ONE cleanup, in order, and on the FAILURE path too: a far-side reader left
  // parked on a FIFO (or a `mkdir` wrapper spinning on `slow`) outlives its
  // channel — the fake `reap` kills nothing — and holds this process's pipes,
  // so without it a failed assertion hangs the runner instead of failing.
  let session = null;
  t.after(async () => {
    await fs.rm(path.join(dir, 'slow'), { force: true });
    await Promise.all(fifos.map(unblock));
    await session?.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(dir, 'bin'));
  await fs.writeFile(path.join(dir, 'bin', 'mkdir'),
    `#!/bin/sh\nwhile [ -e ${JSON.stringify(path.join(dir, 'slow'))} ]; do sleep 0.01; done\nexec ${MKDIR} "$@"\n`,
    { mode: 0o755 });
  const reaps = [];
  const out = { reap: async (_config, handle) => { reaps.push(handle); } };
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
    // A test that needs the reap to do something replaces `rig().reap`.
    async reap(config, handle) { return out.reap(config, handle); },
  };
  const pool = poolOpts === null ? null
    : new ChannelPool({ transport, maxPerTarget: 1, lingerMs: 60_000, ...poolOpts });
  const frames = [];
  const warnings = [];
  session = new Session({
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
  await session.deliver({ type: 'hello', protocol: 1 });
  const at = (name) => path.join(dir, name);
  Object.assign(out, {
    dir, at, pool, session, frames, warnings, reaps, fifos,
    set: (name) => fs.writeFile(at(name), ''),
    clear: (name) => fs.rm(at(name), { force: true }),
    send: (f) => session.deliver(f),
    of: (id) => frames.filter(f => f.id === id),
  });
  return out;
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
  r.fifos.push(fifo);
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

// PINS that the one-reap rule holds for a dispatched channel exec and for a file
// operation too: a second trigger joins the reap under way, and only one that ended
// nothing is followed by another. And that neither is ever looked for among a target's
// other programs, which costs that target far more, but by when it was started.
test('a channel exec and a file operation get one reap, and one more only if it ended nothing', async (t) => {
  for (const [ended, reaps] of [[1, 1], [0, 2]]) {
    const r = await rig(t);
    const calls = [];
    r.reap = (_config, handle) => { const p = Promise.withResolvers(); calls.push({ handle, ...p }); return p.promise; };
    const between = (from, at, to) => at >= from && at <= to;
    await r.set('slow');
    let asked = Date.now();
    await r.send(mkdirFrame('e', r.at('made')));
    assert.ok(await until(() => r.pool.stats().carried >= 1), 'the exec was dispatched');
    let up = Date.now();
    await r.send({ type: 'signal', id: 'e', signal: 'SIGTERM' });
    await r.send({ type: 'signal', id: 'e', signal: 'SIGKILL' });
    await r.send({ type: 'close', id: 'e' });
    assert.equal(calls.length, 1, 'one under way');
    calls[0].resolve(ended);
    await until(() => calls.length > 1, 100);
    assert.equal(calls.length, reaps);
    assert.equal(calls[0].handle.anyProgram, undefined, 'it runs our own tools only');
    assert.ok(between(asked, calls[0].handle.startedAt, up));
    for (const c of calls) c.resolve(1);
    await r.clear('slow');

    // A file operation has two triggers as well: its `close`, and its channel dying.
    const u = await rig(t, { idleMs: 300 });
    const seen = [];
    u.reap = (_config, handle) => { const p = Promise.withResolvers(); seen.push({ handle, ...p }); return p.promise; };
    await stall(u, 'base64');
    await fs.writeFile(u.at('file'), 'content');
    await u.set('slow-a');
    asked = Date.now();
    await u.send({ type: 'readFile', id: 'f', remoteId: 'alpha', path: u.at('file') });
    await running(u, 'a');
    up = Date.now();
    await u.send({ type: 'close', id: 'f' });
    assert.equal(seen.length, 1);
    assert.ok(await until(() => u.pool.stats().live === 0), 'the channel died under it');
    assert.equal(seen.length, 1, 'which joined');
    seen[0].resolve(ended);
    await until(() => seen.length > 1, 100);
    assert.equal(seen.length, reaps);
    assert.equal(seen[0].handle.anyProgram, undefined, 'so does this');
    assert.ok(between(asked, seen[0].handle.startedAt, up));
    for (const c of seen) c.resolve(1);
    await u.clear('slow-a');
  }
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
  assert.deepEqual(d.problems, [], 'every line parses, the tail fields the reader sums included');
  assert.equal(d.sessions, 1, 'only the final line is a session');
  assert.equal(d.carried, 1);
  assert.equal(d.admitted, 1);
});

// The key=value tail of a census line, as numbers.
const tailOf = (line) => Object.fromEntries(line.split(' | ')[1].split(' ').slice(1)
  .map(kv => kv.split('=')).map(([k, v]) => [k, Number(v)]));
const headOf = (line) => {
  const m = /channel carried (\d+) of (\d+) admitted/.exec(line);
  return { carried: Number(m[1]), admitted: Number(m[2]) };
};

// PINS SHUTDOWN WITH QUEUED EXECS: they are withdrawn, not reaped and never run,
// nothing is written for them, and the final census counts them as withdrawn
// with the identity intact.
test('queued channel execs at shutdown are withdrawn, silent, and counted in the final census', async (t) => {
  const r = await rig(t);
  await hold(r);
  const w = r.at('made');
  await r.send(mkdirFrame('e', w));
  assert.equal(r.pool.stats().queued, 1);
  await r.session.shutdown();
  const final = r.warnings.find(x => / \| final /.test(x));
  assert.ok(final, `a final census line: ${JSON.stringify(r.warnings)}`);
  const tail = tailOf(final);
  const head = headOf(final);
  assert.equal(tail.withdrawn, 1, 'the queued exec counts as withdrawn');
  assert.equal(tail.queued, 0);
  assert.equal(head.admitted, head.carried + tail.released + tail.expired + tail.withdrawn + tail.queued,
    `the identity holds: ${final}`);
  assert.deepEqual(r.of('e'), [], 'nothing was written for it');
  assert.equal(r.reaps.length, 1, 'only the dispatched read was reaped, not the queued exec');
  await Promise.all(r.fifos.map(unblock));
  assert.equal(await until(() => existsSync(w), 300), null, 'and it never ran');
});

// PINS that `detach` on a QUEUED exec withdraws it: a detached op that
// dispatched later would run with nobody listening.
test('a queued channel exec that cc detaches is withdrawn and never runs', async (t) => {
  const r = await rig(t);
  const release = await hold(r);
  const w = r.at('made');
  await r.send(mkdirFrame('e', w));
  await r.send({ type: 'detach', id: 'e' });
  assert.equal(r.pool.stats().queued, 0, 'it left the queue at once');
  await release();
  assert.equal(await until(() => existsSync(w), 300), null, 'it never ran');
  assert.deepEqual(r.of('e'), []);
  assert.equal(r.pool.stats().withdrawn, 1);
});

// ── the admission verdict reaches the pool ───────────────────────────

const derivationFrame = (id, argv) => ({ type: 'exec', id, remoteId: 'alpha', cwd: '/', stdin: 'ignore', argv });
const lstatFrame = (id, p) => derivationFrame(id,
  ['env', 'LC_ALL=C', 'find', p, '-maxdepth', '0', '-printf', '%y\\t%m\\t%s\\t%T@\\t%l\\n']);
const stdoutOf = (r, id) => r.of(id).filter(f => f.type === 'stdout')
  .map(f => Buffer.from(f.dataB64, 'base64').toString('utf8')).join('');

// PINS that the session path retires the channel of a killed exec, whatever its
// row. A shim of the program the held shell starts kills the first op and leaves a
// writer on the channel, which speaks once the next op runs.
for (const [row, tool, frame] of [
  ['lstat', 'find', (r, id) => lstatFrame(id, r.dir)],
  ['readDirs', 'sh', (r, id) => derivationFrame(id, readDirsArgv('L/usr'))],
]) {
  test(`a killed \`${row}\` retires its channel, and the exec queued behind it answers cleanly`, async (t) => {
    const r = await rig(t);
    const q = (name) => JSON.stringify(r.at(name));
    const waitFor = (name) => `i=0; while [ ! -e ${q(name)} ] && [ $i -lt 500 ]; do sleep 0.01; i=$((i+1)); done`;
    // The next op is an `lstat`; for `readDirs` its `find` waits for the writer too.
    const next = (name) => `if [ -e ${q('armed')} ]; then : > ${q('go')}; ${waitFor('done')}; exec ${realTool(name)} "$@"; fi`;
    if (tool !== 'find') await fs.writeFile(path.join(r.dir, 'bin', 'find'), `#!/bin/sh\n${next('find')}\n`, { mode: 0o755 });
    await fs.writeFile(path.join(r.dir, 'bin', tool), [
      '#!/bin/sh',
      next(tool),
      `: > ${q('armed')}`,
      `( trap '' PIPE; ${waitFor('go')}; printf STRAY; printf STRAY >&2; : > ${q('done')} ) &`,
      'kill -9 $$',
      '',
    ].join('\n'), { mode: 0o755 });

    await r.send(frame(r, 'killed'));
    await r.send(lstatFrame('next', r.dir));
    assert.equal((await terminal(r, 'killed'))?.code, 137);
    assert.equal((await terminal(r, 'next'))?.code, 0);
    assert.match(stdoutOf(r, 'next'), /^d\t\d+\t\d+\t[\d.]+\t\n$/, 'only its own answer');
    assert.deepEqual(r.of('next').filter(f => f.type === 'stderr'), []);
    assert.equal(r.pool.stats().channels, 2, 'on a replacement');
  });
}

// PINS that an ordinary failure (an `ENOENT`) costs no reopen.
test('a failed `lstat` keeps its channel', async (t) => {
  const r = await rig(t);
  await r.send(lstatFrame('gone', r.at('absent')));
  assert.equal((await terminal(r, 'gone'))?.code, 1);
  await r.send(lstatFrame('next', r.dir));
  assert.equal((await terminal(r, 'next'))?.code, 0);
  assert.equal(r.pool.stats().carried, 2, 'both rode the channel');
  assert.equal(r.pool.stats().channels, 1, 'the same one');
});

// ── a lost op ────────────────────────────────────────────────────────

// Put `tool` on the channel's PATH so that, while `<dir>/slow-<tag>` exists, a
// run of it records its op's token and its pid and waits there, silent.
async function stall(r, tool) {
  const real = realTool(tool);
  const q = (name) => `${JSON.stringify(r.dir)}/${name}`;
  await fs.writeFile(path.join(r.dir, 'bin', tool), [
    '#!/bin/sh',
    `for tag in a b; do if [ -e ${q('slow-$tag')} ] && [ ! -e ${q('running-$tag')} ]; then`,
    `  printf '%s %s' "$CC_EXEC_TOKEN" $$ > ${q('tmp-$tag')}; mv ${q('tmp-$tag')} ${q('running-$tag')}`,
    `  i=0; while [ -e ${q('slow-$tag')} ] && [ $i -lt 500 ]; do sleep 0.01; i=$((i+1)); done; break; fi; done`,
    `exec ${real} "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
}

const running = async (r, tag) => {
  const at = r.at(`running-${tag}`);
  assert.ok(await until(() => existsSync(at)), `op ${tag} is running`);
  const [token, pid] = (await fs.readFile(at, 'utf8')).split(' ');
  return { token, pid: Number(pid) };
};

const writeFrames = (id, p) => [
  { type: 'writeFile', id, remoteId: 'alpha', path: p, atomic: true },
  { type: 'data', id, seq: 0, dataB64: Buffer.from('x').toString('base64') },
  { type: 'end', id },
];

// PINS that an op whose channel dies under it is reaped, once, by its own token:
// the far side does not end it by itself.
for (const [what, tool, frames] of [
  ['exec', 'mkdir', (r) => [mkdirFrame('e', r.at('made'))]],
  ['read', 'base64', (r) => [{ type: 'readFile', id: 'e', remoteId: 'alpha', path: r.at('file') }]],
  ['write', 'base64', (r) => writeFrames('e', r.at('written'))],
]) {
  test(`a channel that dies under a ${what} fails it ETRANSPORT and reaps it by its token`, async (t) => {
    const r = await rig(t, { idleMs: 800 });
    // The shipped reap script, so the orphaned op is gone before the cleanup.
    r.reap = async (_config, handle) => {
      r.reaps.push(handle);
      execFileSync('/bin/sh', ['-c', buildReapScript(handle.token)]);
    };
    await stall(r, tool);
    await fs.writeFile(r.at('file'), 'content');
    await r.set('slow-a');
    for (const f of frames(r)) await r.send(f);
    const op = await running(r, 'a');
    const answer = await terminal(r, 'e');
    await r.clear('slow-a');
    assert.deepEqual([answer?.type, answer?.code], ['error', 'ETRANSPORT']);
    assert.ok(await until(() => r.reaps.length >= 1), 'a reap was relayed');
    assert.equal(await until(() => r.reaps.length > 1, 300), null, 'one');
    assert.equal(r.reaps[0].token, op.token);
  });
}

// PINS that a detached command is left alone when its channel dies.
test('a detached channel exec whose channel dies is not reaped', async (t) => {
  const r = await rig(t, { idleMs: 800 });
  await stall(r, 'mkdir');
  await r.set('slow-a');
  await r.send(mkdirFrame('e', r.at('made')));
  await running(r, 'a');
  await r.send({ type: 'detach', id: 'e' });
  assert.ok(await until(() => r.pool.stats().live === 0), 'the watchdog took the channel');
  assert.deepEqual(r.reaps, []);
  await r.clear('slow-a');
  assert.ok(await until(() => existsSync(r.at('made'))), 'and it ran to its end');
});

// PINS that the reap of a lost op, however late it lands, never hits the op that
// followed it: here the real reap script runs while the next op is in flight.
test('a lost op\'s late reap kills that op and spares the one running after it', async (t) => {
  const r = await rig(t, { idleMs: 1_500 });
  let land;
  const landing = new Promise(res => { land = res; });
  r.reap = async (_config, handle) => {
    await landing;
    execFileSync('/bin/sh', ['-c', buildReapScript(handle.token)]);
    r.reaps.push(handle);
  };
  await stall(r, 'mkdir');
  await r.set('slow-a');
  await r.send(mkdirFrame('a', r.at('made-a')));
  const a = await running(r, 'a');
  await r.set('slow-b');
  await r.send(mkdirFrame('b', r.at('made-b')));
  const b = await running(r, 'b');
  assert.notEqual(a.token, b.token);
  land();
  assert.ok(await until(() => r.reaps.length >= 1), 'the reap landed');
  const gone = (pid) => { try { process.kill(pid, 0); return false; } catch { return true; } };
  assert.ok(await until(() => gone(a.pid)), 'the lost op is gone');
  await r.clear('slow-b');
  assert.equal((await terminal(r, 'b'))?.code, 0);
  assert.ok(existsSync(r.at('made-b')));
  await r.clear('slow-a');
  assert.equal(existsSync(r.at('made-a')), false, 'and it never finished');
});

// ── a short listing ──────────────────────────────────────────────────

const readDirsFrame = (id, ...requests) => derivationFrame(id, readDirsArgv(...requests));
const fellBack = async (r) => {
  await r.session.shutdown();
  return tailOf(r.warnings.find(w => / \| final /.test(w))).fell_back;
};
// The answer on the op's own exec, which never takes a short form.
async function unpooled(t, frame) {
  const u = await rig(t, null);
  await u.send(frame);
  assert.equal((await terminal(u, frame.id))?.type, 'exit');
  return stdoutOf(u, frame.id);
}

// PINS that a translated listing is sent in frames cc accepts, whatever its size, and
// arrives whole.
test('a listing longer than one line may be arrives complete, in frames within the limit', async (t) => {
  const r = await rig(t);
  await fs.mkdir(r.at('wide'));
  await Promise.all(Array.from({ length: 900 }, (_, i) => fs.writeFile(r.at(`wide/${String(i).padEnd(250, 'x')}`), '')));
  const frame = readDirsFrame('e', ...Array(20).fill(`L${r.at('wide')}`));
  await r.send(frame);
  assert.equal((await terminal(r, 'e'))?.code, 0);
  const lines = r.of('e').map(f => JSON.stringify(f).length);
  assert.ok(lines.reduce((a, b) => a + b, 0) > MAX_LINE_BYTES, 'the answer is longer than one line may be');
  assert.ok(Math.max(...lines) <= MAX_LINE_BYTES);
  assert.equal(stdoutOf(r, 'e'), await unpooled(t, frame));
  assert.equal(await fellBack(r), 0);
});

// PINS both ways out of a short listing: each ends in today's answer and is counted,
// and one that is not readable is asked again on an exec of its own.
for (const [what, body] of [['fails', 'exit 1'], ['answers what cannot be read', 'printf garbage; exit 0']]) {
  test(`a short listing whose find ${what} ends in today's answer, and is counted`, async (t) => {
    const r = await rig(t);
    await fs.writeFile(path.join(r.dir, 'bin', 'find'),
      `#!/bin/sh\ncase "$*" in *%d*) ${body} ;; esac\nexec ${realTool('find')} "$@"\n`,
      { mode: 0o755 });
    const frame = readDirsFrame('e', 'L/usr', 'S/etc');
    await r.send(frame);
    assert.equal((await terminal(r, 'e'))?.code, 0);
    assert.equal(stdoutOf(r, 'e'), await unpooled(t, frame));
    assert.equal(await fellBack(r), 1);
  });
}

// PINS that a listing that hangs ends as any lost op does: the answer comes at the
// idle limit, and the reap reaches it by its token.
test('a short listing whose find hangs answers ETRANSPORT and is reaped by its token', async (t) => {
  const r = await rig(t, { idleMs: 800 });
  await stall(r, 'find');
  await r.set('slow-a');
  await r.send(readDirsFrame('e', 'L/usr'));
  const op = await running(r, 'a');
  const answer = await terminal(r, 'e');
  assert.deepEqual([answer?.type, answer?.code], ['error', 'ETRANSPORT']);
  assert.ok(await until(() => r.reaps.length >= 1), 'a reap was relayed');
  assert.equal(r.reaps[0].token, op.token);
  assert.ok(op.token, 'the hanging process carries it');
});
