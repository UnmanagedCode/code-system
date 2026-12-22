// AN EXEC WE TERMINATE IS ANSWERED AND STOPPED, even when something else still
// holds the killed child's output — which is what an ssh ControlMaster does with
// its client's stderr. No ssh and no docker: the child here starts a HOLDER in
// its own session that keeps only stderr, so no kill of the child reaches it and
// the child's `close` does not fire while it lives.
//
// No test asserts an upper time limit. Where the launcher waits on `close`, the
// wait is the holder's 20 s sleep, past every polling ceiling here.
//
// Every test names the invariant it pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Session } from '../src/launcher/session.mjs';
import { makeRunner } from '../src/launcher/run.mjs';
import { shellQuote } from '../src/launcher/fileops.mjs';
import { safeKill } from './helpers.mjs';

// Records its pid, waits to be told, writes once to stderr, then stays.
const HOLDER = 'echo $$ > "$1/pid"; while [ ! -e "$1/go" ]; do sleep 0.02; done;'
  + ' echo late >&2; : > "$1/wrote"; exec sleep 20';
// Every shell a test spawns records its pid, so a failed test leaves nothing
// behind to hang the run.
const RECORD = 'echo $$ >> "$1/pids"\n';
const CLIENT = RECORD + 'echo early; echo eerr >&2; setsid sh -c "$2" sh "$1" >/dev/null &\n'
  + 'while [ ! -s "$1/pid" ]; do sleep 0.01; done; : > "$1/ready"; exec sleep 20';

async function until(pred, ms = 4_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await new Promise(res => setTimeout(res, 10));
  }
}

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-term-'));
  const at = (name) => path.join(dir, name);
  const holderPid = () => {
    try { return Number(readFileSync(at('pid'), 'utf8')); } catch { return 0; }
  };
  const killHolder = () => safeKill(holderPid());
  // Complete lines only: a pid still being written is not one.
  const clientPids = () => {
    try { return readFileSync(at('pids'), 'utf8').split('\n').slice(0, -1).map(Number); } catch { return []; }
  };
  t.after(async () => {
    for (const pid of clientPids()) safeKill(pid);
    killHolder();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return {
    dir, at, killHolder, clientPids,
    holderAlive: () => {
      const pid = holderPid();
      if (!pid) return false;
      try { process.kill(pid, 0); return true; } catch { return false; }
    },
  };
}

const transportOf = ({ detached = false, reap = async () => 0, plan = () => ({}) } = {}) => ({
  kind: 'fake',
  spawnPlan(_config, req) {
    return { file: req.argv[0], args: req.argv.slice(1), cwd: req.cwd, env: null, detached, ...plan(req) };
  },
  reap,
});

// `onReap` is what the far side does when the relay reaches it, and its answer how many
// processes that ended.
async function rig(t, { onReap = () => 0, onFrame = () => {}, detached = false, reapDeadlineMs, plan } = {}) {
  const fx = await fixture(t);
  const frames = [];
  const reaps = [];
  const of = (id) => frames.filter(f => f.id === id);
  const session = new Session({
    transport: transportOf({
      detached,
      plan,
      async reap(_config, handle) {
        reaps.push({ handle, afterExit: of('x').some(f => f.type === 'exit') });
        return onReap(fx);
      },
    }),
    source: { async lookup() { return { ok: true, remote: { remoteId: 'alpha', config: {}, root: null } }; } },
    capabilities: {},
    write: (f) => { onFrame(f, fx); frames.push(f); },
    warn: () => {},
    onFatal: (m) => { throw new Error(m); },
    reapDeadlineMs,
  });
  await session.deliver({ type: 'hello', protocol: 1 });
  const exec = (id, argv, over = {}) => session.deliver({
    type: 'exec', id, remoteId: 'alpha', cwd: fx.dir, stdin: 'ignore', argv, ...over,
  });
  return {
    ...fx, session, frames, reaps, of, exec,
    send: (f) => session.deliver(f),
    held: (over) => exec('x', ['/bin/sh', '-c', CLIENT, 'sh', fx.dir, HOLDER], over),
    // A shell of the test's own as exec `x`, its pid recorded before `script`.
    sh: (script, over) => exec('x', ['/bin/sh', '-c', `${script.before ?? ''}${RECORD}${script.run}`, 'sh', fx.dir], over),
    running: () => until(() => fx.clientPids()[0]),
    ready: () => until(() => existsSync(fx.at('ready'))),
    exitOf: (id) => until(() => of(id).find(f => f.type === 'exit')),
    endOf: (id) => until(() => of(id).find(f => f.type === 'exit' || f.type === 'error')),
  };
}

const textOf = (frames, type) => Buffer.concat(
  frames.filter(f => f.type === type).map(f => Buffer.from(f.dataB64, 'base64')),
).toString('utf8');

// Gone, or a zombie its parent has yet to collect.
const dead = (pid) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'latin1');
    return stat[stat.lastIndexOf(')') + 2] === 'Z';
  } catch { return true; }
};

const sleep = (ms) => new Promise(res => setTimeout(res, ms));

const IGNORES_TERM = { before: "trap '' TERM\n", run: 'exec sleep 20' };

// The ways an exec is terminated while cc still listens.
const TRIGGERS = [
  {
    name: 'timeoutMs',
    timedOut: true,
    async start(r) {
      await r.held({ timeoutMs: 2_000 });
      assert.ok(await r.ready(), 'the holder must be up before the trigger means anything');
    },
  },
  ...['SIGTERM', 'SIGKILL'].map(signal => ({
    name: `signal ${signal}`,
    timedOut: false,
    async start(r) {
      await r.held();
      assert.ok(await r.ready(), 'the holder must be up before the trigger means anything');
      await r.send({ type: 'signal', id: 'x', signal });
    },
  })),
];

for (const trigger of TRIGGERS) {
  // PINS: the reap goes out with the kill, without waiting for the child's
  // streams, and is what ends the wait. The bound is far past the polling
  // ceiling, so only the reap can explain an answer. And its handle says what the kind
  // needs to look for the command: that it can be any program, and when it was started.
  test(`${trigger.name}: the reap is sent with the kill, and ends the wait`, async (t) => {
    const r = await rig(t, { onReap: fx => fx.killHolder(), reapDeadlineMs: 60_000 });
    const asked = Date.now();
    await trigger.start(r);
    const up = Date.now();
    const exit = await r.exitOf('x');
    assert.ok(exit, 'answered');
    assert.equal(exit.timedOut, trigger.timedOut);
    assert.equal(r.reaps.length, 1, 'exactly one reap');
    assert.equal(r.reaps[0].afterExit, false, 'sent before the answer');
    assert.equal(r.reaps[0].handle.anyProgram, true, 'a caller\'s command can have started anything');
    const { startedAt } = r.reaps[0].handle;
    assert.ok(startedAt >= asked && startedAt <= up, 'with the time the command was started');
  });

  // PINS: a target that never lets go is still answered; output from before the
  // termination is delivered, and nothing follows the answer.
  test(`${trigger.name}: a target that never lets go is answered at the bound`, async (t) => {
    const r = await rig(t, { reapDeadlineMs: 50 });
    await trigger.start(r);
    const exit = await r.exitOf('x');
    assert.ok(exit, 'answered while the holder still has stderr');
    assert.ok(r.holderAlive(), 'the premise: nothing stopped the holder');
    assert.equal(exit.timedOut, trigger.timedOut);
    if (trigger.timedOut) assert.equal(exit.code, 124);
    assert.equal(exit.descendantsMaySurvive, true);
    assert.equal(textOf(r.of('x'), 'stdout'), 'early\n');
    assert.equal(textOf(r.of('x'), 'stderr'), 'eerr\n');

    const count = r.of('x').length;
    await fs.writeFile(r.at('go'), '');
    assert.ok(await until(() => existsSync(r.at('wrote'))), 'the holder wrote after the answer');
    await r.exec('barrier', ['/bin/sh', '-c', 'true']);
    assert.ok(await r.exitOf('barrier'));
    assert.equal(r.of('x').length, count, 'no frame after the answer');
  });
}

// PINS: `close` reaps once, and the bound its kill arms can never answer.
test('close: one reap and no frame, with the output still held', async (t) => {
  const r = await rig(t, { reapDeadlineMs: 50 });
  await r.held();
  assert.ok(await r.ready());
  await r.send({ type: 'close', id: 'x' });
  const before = r.of('x').length;
  // Well past the bound (the default kill grace plus reapDeadlineMs).
  await sleep(600);
  assert.ok(r.holderAlive(), 'the premise: the output was held throughout');
  assert.equal(r.reaps.length, 1);
  assert.equal(r.of('x').length, before);
  assert.equal(r.of('x').some(f => ['exit', 'error'].includes(f.type)), false);
});

// ── one reap per command ───────────────────────────────────────────────

// Two things that ask for the reap of one exec, in the order they come.
const signalled = (r, signal = 'SIGTERM') => r.send({ type: 'signal', id: 'x', signal });
const closed = (r) => r.send({ type: 'close', id: 'x' });
const PAIRS = [
  ['a timeout, then a close', { timeoutMs: 2_000 }, () => {}, closed],
  ['a signal, then a close', {}, signalled, closed],
  ['a signal, then shutdown', {}, signalled, (r) => r.session.shutdown()],
  ['two signals', {}, signalled, (r) => signalled(r, 'SIGKILL')],
];

for (const [name, over, first, second] of PAIRS) {
  // PINS: a reap that ended something is the only one its command gets; one that failed
  // or ended nothing proves less, and whoever asks next gets another.
  test(`${name}: a second reap only when the first failed or ended nothing`, async (t) => {
    for (const [outcome, answer, reaps] of [
      ['ended two', () => 2, 1], ['ended nothing', () => 0, 2], ['failed', () => { throw new Error('no answer'); }, 2],
    ]) {
      const r = await rig(t, { onReap: answer, reapDeadlineMs: 60_000 });
      await r.held(over);
      assert.ok(await r.ready());
      await first(r);
      assert.ok(await until(() => r.reaps.length === 1), 'the first one is sent');
      await sleep(20);
      await second(r);
      await sleep(50);
      assert.equal(r.reaps.length, reaps, outcome);
    }
  });
}

// PINS: whatever asks while a reap is under way sends nothing beside it, and is not
// forgotten either: when that reap turns out to have failed or ended nothing, ONE more
// goes out for all of them.
test('whoever asks during a reap shares it, and shares one more if it proved nothing', async (t) => {
  for (const [outcome, settle, reaps] of [
    ['ended one', (p) => p.resolve(1), 1], ['ended nothing', (p) => p.resolve(0), 2], ['failed', (p) => p.reject(new Error('no answer')), 2],
  ]) {
    const calls = [];
    const r = await rig(t, { onReap: () => { const p = Promise.withResolvers(); calls.push(p); return p.promise; }, reapDeadlineMs: 60_000 });
    await r.held();
    assert.ok(await r.ready());
    for (const signal of ['SIGTERM', 'SIGTERM', 'SIGKILL']) await signalled(r, signal);
    await closed(r);
    await sleep(20);
    assert.equal(calls.length, 1, 'one under way');
    settle(calls[0]);
    await sleep(50);
    assert.equal(calls.length, reaps, outcome);
    calls[1]?.resolve(0);
    await sleep(50);
    assert.equal(calls.length, reaps, 'and none after it, with nobody asking');
  }
});

// PINS: shutdown waits for a reap already under way, so the launcher does not leave
// before it is done.
test('shutdown waits for the reap that is under way', async (t) => {
  const p = Promise.withResolvers();
  const r = await rig(t, { onReap: () => p.promise, reapDeadlineMs: 60_000 });
  await r.held();
  assert.ok(await r.ready());
  await signalled(r);
  let left = false;
  const leaving = r.session.shutdown().then(() => { left = true; });
  await sleep(50);
  assert.equal(left, false);
  p.resolve(1);
  await leaving;
  assert.equal(r.reaps.length, 1);
});

// PINS: a signal the command survives arms no bound and leaves the exec open.
test('a signal the command survives does not end the exec', async (t) => {
  const r = await rig(t, { detached: true, reapDeadlineMs: 20 });
  await r.sh({ run: "trap 'echo got' INT; echo up; while :; do sleep 0.02; done" }, { killGraceMs: 10 });
  const said = (word) => until(() => textOf(r.of('x'), 'stdout').includes(word));
  assert.ok(await said('up'), 'the trap is installed');
  await r.send({ type: 'signal', id: 'x', signal: 'SIGINT', processGroup: true });
  assert.ok(await said('got'));
  await new Promise(res => setTimeout(res, 150));
  assert.equal(r.of('x').some(f => f.type === 'exit'), false, 'still open');
  await r.send({ type: 'signal', id: 'x', signal: 'SIGTERM', processGroup: true });
  const exit = await r.exitOf('x');
  assert.equal(exit?.signal, 'SIGTERM');
});

// PINS: `close` kills the local child HARD: one that ignores SIGTERM dies too.
test('close: a child that ignores SIGTERM is killed', async (t) => {
  const r = await rig(t);
  await r.sh(IGNORES_TERM);
  const pid = await r.running();
  assert.ok(pid, 'the trap is installed');
  await r.send({ type: 'close', id: 'x' });
  assert.ok(await until(() => dead(pid)), 'dead');
});

// PINS: the bound includes `killGraceMs`, so answering never cancels the SIGKILL
// still pending. A grace longer than reapDeadlineMs tells the two apart.
test('a child that ignores SIGTERM is dead by the time the answer arrives', async (t) => {
  let deadAtAnswer = null;
  const r = await rig(t, {
    reapDeadlineMs: 300,
    onFrame: (f, fx) => { if (f.type === 'exit') deadAtAnswer = dead(fx.clientPids()[0]); },
  });
  await r.sh(IGNORES_TERM, { killGraceMs: 600 });
  assert.ok(await r.running(), 'the trap is installed');
  await r.send({ type: 'signal', id: 'x', signal: 'SIGTERM' });
  assert.ok(await r.exitOf('x'), 'answered');
  assert.equal(deadAtAnswer, true);
});

// A background process in the shell's own group, its pid recorded, holding none
// of the streams. It starts before CLIENT, so it is up by `ready`.
const JOB = 'sleep 20 >/dev/null 2>&1 &\necho $! >> "$1/pids"; echo $! > "$1/job"\n';

// PINS: a `processGroup` signal reaches the whole local process group, and the
// answer at the bound still says descendants may survive: something outside the
// group holds the output.
test('a group signal kills the whole group, and a holder outside it is still reported', async (t) => {
  const r = await rig(t, { detached: true, reapDeadlineMs: 50 });
  await r.exec('x', ['/bin/sh', '-c', JOB + CLIENT, 'sh', r.dir, HOLDER]);
  assert.ok(await r.ready());
  const job = Number(readFileSync(r.at('job'), 'utf8'));
  assert.ok(job > 1 && !dead(job), 'the premise: the background process is up');
  await r.send({ type: 'signal', id: 'x', signal: 'SIGTERM', processGroup: true });
  const exit = await r.exitOf('x');
  assert.ok(exit, 'answered');
  assert.ok(await until(() => dead(job)), 'the background process in the group is dead');
  assert.ok(r.holderAlive(), 'the premise: the holder left the group');
  assert.equal(exit.descendantsMaySurvive, true);
});

// PINS: no deadline fires once an exec is over. A stale one would reap, killing
// what the command left running on purpose.
const DEADLINE_MS = 1_500;
const OVER = [
  {
    name: 'a natural exit',
    async end(r) {
      await r.sh({ run: 'true' }, { timeoutMs: DEADLINE_MS });
      assert.equal((await r.exitOf('x'))?.timedOut, false, 'it exited inside the deadline');
      return 0;
    },
  },
  {
    name: 'a spawn error',
    async end(r) {
      await r.exec('x', ['/definitely/not/here'], { timeoutMs: DEADLINE_MS });
      assert.equal((await until(() => r.of('x').find(f => f.type === 'error')))?.code, 'ENOENT');
      return 0;
    },
  },
  {
    name: 'close',
    async end(r) {
      await r.sh({ run: 'exec sleep 20' }, { timeoutMs: DEADLINE_MS });
      await r.send({ type: 'close', id: 'x' });
      assert.equal(r.of('x').length, 0, 'closed inside the deadline');
      return 1;
    },
  },
  {
    name: 'shutdown',
    async end(r) {
      await r.sh({ run: 'exec sleep 20' }, { timeoutMs: DEADLINE_MS });
      await r.session.shutdown();
      assert.equal(r.of('x').length, 0, 'shut down inside the deadline');
      return 1;
    },
  },
];

for (const over of OVER) {
  test(`no deadline fires after ${over.name}`, async (t) => {
    const r = await rig(t);
    const reaps = await over.end(r);
    const frames = r.of('x').length;
    // The deadline was armed before `end` returned, so this is past it.
    await sleep(DEADLINE_MS + 300);
    assert.equal(r.reaps.length, reaps, 'no extra reap');
    assert.equal(r.of('x').length, frames, 'no extra frame');
  });
}

// PINS: an abandoned internal run (file op, resize relay) ends at the abort,
// not when whatever holds its output lets go.
test('makeRunner: an abort rejects at once, with the output still held', async (t) => {
  const fx = await fixture(t);
  const run = makeRunner(transportOf(), {});
  const ac = new AbortController();
  let failure = null;
  run({
    script: `set -- ${shellQuote(fx.dir)} ${shellQuote(HOLDER)}\n${CLIENT}`,
    signal: ac.signal,
  }).catch((e) => { failure = e; });
  assert.ok(await until(() => existsSync(fx.at('ready'))));
  ac.abort();
  assert.ok(await until(() => failure), 'rejected');
  assert.match(failure.message, /closed by the client/);
  assert.ok(fx.holderAlive(), 'while the output was still held');
});

// ── how an exec nobody stopped ended ───────────────────────────────────

// A far side that prints the completion marks: `$N` is the exec's nonce.
const MARKED = (req) => ({ env: { ...process.env, N: req.nonce }, marked: true, client: true });
const START = 'printf "\\001CC%s+" "$N" >&2; ';
const END = (code) => `printf "\\001CC%s-${code};" "$N"; printf "\\001CC%s-${code};" "$N" >&2; `;

// PINS: a command's own code is its answer, 255 and a kill on the far side included, even
// from a client that says 0; no mark is in the output, and nothing is reaped.
test('marked: the command\'s own code is the answer', async (t) => {
  for (const [own, client] of [[255, 255], [137, 0], [0, 0]]) {
    const r = await rig(t, { plan: MARKED });
    await r.sh({ run: `echo noise >&2; ${START}echo out; echo err >&2; ${END(own)}exit ${client}` });
    const end = await r.endOf('x');
    assert.deepEqual([end.type, end.code, end.signal], ['exit', own, null]);
    assert.equal(textOf(r.of('x'), 'stdout'), 'out\n');
    assert.equal(textOf(r.of('x'), 'stderr'), 'err\n');
    assert.equal(r.reaps.length, 0);
  }
});

// PINS: a connection that ends mid-run is an error with no exit code in it, never an
// exit, after the output that did arrive; the far side is reaped once.
test('marked: a start with no end is a lost connection, reaped once', async (t) => {
  for (const client of [255, 0]) {
    const r = await rig(t, { plan: MARKED });
    await r.sh({ run: `${START}echo partial; exit ${client}` });
    const end = await r.endOf('x');
    assert.deepEqual([end.type, end.code, 'exitCode' in end], ['error', 'ETRANSPORT', false]);
    assert.equal(textOf(r.of('x'), 'stdout'), 'partial\n');
    assert.equal(r.reaps.length, 1);
  }
});

// PINS: a command that never started is an error and is not reaped: a reap is one more
// login on a host that just refused one.
test('marked: a command that never started is not reaped', async (t) => {
  const r = await rig(t, { plan: MARKED });
  await r.sh({ run: 'echo "kex_exchange: reset" >&2; exit 255' });
  const end = await r.endOf('x');
  assert.deepEqual([end.type, end.code], ['error', 'ETRANSPORT']);
  assert.match(end.message, /kex_exchange: reset/);
  assert.equal(r.reaps.length, 0);
});

// PINS: output with no start mark, from a client that was cut off, may be the command's:
// it is lost and reaped, and nothing claims it never started.
test('marked: stdout without a start mark is lost, and reaped once', async (t) => {
  const r = await rig(t, { plan: MARKED });
  await r.sh({ run: 'echo partial; exit 255' });
  const end = await r.endOf('x');
  assert.deepEqual([end.type, end.code], ['error', 'ETRANSPORT']);
  assert.doesNotMatch(end.message, /started/);
  assert.equal(r.reaps.length, 1);
});

// PINS: `detach` spares the command, so a connection that ends after it reaps nothing.
test('marked: a detached exec whose connection ends is not reaped', async (t) => {
  const r = await rig(t, { plan: MARKED });
  await r.sh({ run: `${START}: > "$1/ready"; while [ ! -e "$1/go" ]; do sleep 0.02; done; exit 255` });
  assert.ok(await r.ready());
  const pid = await r.running();
  await r.send({ type: 'detach', id: 'x' });
  await fs.writeFile(r.at('go'), '');
  assert.ok(await until(() => dead(pid)), 'the client ended');
  await r.exec('barrier', ['/bin/sh', '-c', `${START}${END(0)}`]);
  assert.ok(await r.exitOf('barrier'));
  assert.equal(r.reaps.length, 0);
  assert.equal(r.of('x').some(f => f.type === 'exit' || f.type === 'error'), false);
});

// PINS: our own timeout is still a timeout, though no end mark arrives.
test('marked: a timeout is 124, not a lost connection', async (t) => {
  const r = await rig(t, { plan: MARKED });
  await r.sh({ run: `${START}exec sleep 20` }, { timeoutMs: 300 });
  const end = await r.endOf('x');
  assert.deepEqual([end.type, end.code, end.timedOut], ['exit', 124, true]);
  assert.equal(r.reaps.length, 1);
});

// PINS: a `signal` frame ends an exec as that signal, not as a lost connection, though the
// client dies with no end mark; it is reaped once.
test('a signal frame on a client is an exit with that signal, reaped once', async (t) => {
  for (const [name, plan, before] of [['marked', MARKED, START], ['unmarked', () => ({ client: true }), '']]) {
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      const r = await rig(t, { plan });
      await r.sh({ run: `${before}: > "$1/ready"; exec sleep 20` });
      assert.ok(await r.ready());
      await r.send({ type: 'signal', id: 'x', signal });
      const end = await r.endOf('x');
      assert.deepEqual([end.type, end.signal, end.timedOut], ['exit', signal, false], `${name} ${JSON.stringify(end)}`);
      await r.exec('barrier', ['/bin/sh', '-c', `${before}${before && END(0)}`]);
      assert.ok(await r.endOf('barrier'));
      assert.equal(r.reaps.length, 1, name);
    }
  }
});

// PINS: without marks, a transport's client killed by somebody else is a lost connection,
// reaped once; a child that is the command itself still answers its signal.
test('a client killed by a signal we did not send is a lost connection', async (t) => {
  for (const client of [true, false]) {
    const r = await rig(t, { plan: () => ({ client }) });
    await r.sh({ run: 'exec sleep 20' });
    safeKill(await r.running(), 'SIGKILL');
    const end = await r.endOf('x');
    assert.deepEqual([end.type, end.code, end.signal], client ? ['error', 'ETRANSPORT', undefined] : ['exit', 1, 'SIGKILL']);
    assert.equal(r.reaps.length, client ? 1 : 0);
  }
});

// PINS: the internal runner takes the same answers as an `exec` frame, and tells its
// caller of a lost operation once, so that it is reaped.
test('the runner filters the marks and reports a lost operation once', async (t) => {
  const { dir } = await fixture(t);
  const cases = [
    { script: `${START}echo out; ${END(3)}exit 0`, code: 3, lost: 0 },
    { script: `${START}echo out; exit 0`, error: 'ETRANSPORT', lost: 1 },
    { script: 'exit 255', error: 'ETRANSPORT', lost: 0 },
    { script: 'kill -9 $$', plan: () => ({}), error: 'ETRANSPORT', lost: 1 },
  ];
  for (const { script, plan = MARKED, code, error, lost } of cases) {
    let told = 0;
    const transport = transportOf({ plan: (req) => ({ cwd: dir, ...plan(req) }) });
    const got = await makeRunner(transport, {}, null, { onLost: () => { told++; } })({ script }).catch(e => e);
    if (error) assert.equal(got.code, error, script);
    else assert.deepEqual([got.code, got.stdout.toString(), got.stderr], [code, 'out\n', '']);
    assert.equal(told, lost, script);
  }
});
