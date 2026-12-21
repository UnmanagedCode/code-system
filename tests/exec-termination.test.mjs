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
const CLIENT = 'echo early; echo eerr >&2; setsid sh -c "$2" sh "$1" >/dev/null &\n'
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
  t.after(async () => {
    killHolder();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return {
    dir, at, killHolder,
    holderAlive: () => {
      const pid = holderPid();
      if (!pid) return false;
      try { process.kill(pid, 0); return true; } catch { return false; }
    },
  };
}

const transportOf = ({ detached = false, reap = async () => {} } = {}) => ({
  kind: 'fake',
  spawnPlan(_config, req) {
    return { file: req.argv[0], args: req.argv.slice(1), cwd: req.cwd, env: null, detached };
  },
  reap,
});

// `onReap` is what the far side does when the relay reaches it.
async function rig(t, { onReap = () => {}, detached = false, reapDeadlineMs } = {}) {
  const fx = await fixture(t);
  const frames = [];
  const reaps = [];
  const of = (id) => frames.filter(f => f.id === id);
  const session = new Session({
    transport: transportOf({
      detached,
      async reap(_config, handle) {
        reaps.push({ handle, afterExit: of('x').some(f => f.type === 'exit') });
        onReap(fx);
      },
    }),
    source: { async lookup() { return { ok: true, remote: { remoteId: 'alpha', config: {}, root: null } }; } },
    capabilities: {},
    write: f => frames.push(f),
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
    ready: () => until(() => existsSync(fx.at('ready'))),
    exitOf: (id) => until(() => of(id).find(f => f.type === 'exit')),
  };
}

const textOf = (frames, type) => Buffer.concat(
  frames.filter(f => f.type === type).map(f => Buffer.from(f.dataB64, 'base64')),
).toString('utf8');

// The two ways an exec is terminated while cc still listens.
const TRIGGERS = [
  {
    name: 'timeoutMs',
    timedOut: true,
    async start(r) {
      await r.held({ timeoutMs: 1_000 });
      assert.ok(await r.ready(), 'the holder must be up before the trigger means anything');
    },
  },
  {
    name: 'signal',
    timedOut: false,
    async start(r) {
      await r.held();
      assert.ok(await r.ready(), 'the holder must be up before the trigger means anything');
      await r.send({ type: 'signal', id: 'x', signal: 'SIGTERM' });
    },
  },
];

for (const trigger of TRIGGERS) {
  // PINS: the reap goes out with the kill, without waiting for the child's
  // streams, and is what ends the wait. The bound is far past the polling
  // ceiling, so only the reap can explain an answer.
  test(`${trigger.name}: the reap is sent with the kill, and ends the wait`, async (t) => {
    const r = await rig(t, { onReap: fx => fx.killHolder(), reapDeadlineMs: 60_000 });
    await trigger.start(r);
    const exit = await r.exitOf('x');
    assert.ok(exit, 'answered');
    assert.equal(exit.timedOut, trigger.timedOut);
    assert.equal(r.reaps.length, 1, 'exactly one reap');
    assert.equal(r.reaps[0].afterExit, false, 'sent before the answer');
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
  // Past the bound (the default kill grace plus reapDeadlineMs).
  await new Promise(res => setTimeout(res, 250));
  assert.equal(r.reaps.length, 1);
  assert.equal(r.of('x').length, before);
  assert.equal(r.of('x').some(f => ['exit', 'error'].includes(f.type)), false);
});

// PINS: a signal the command survives arms no bound and leaves the exec open.
test('a signal the command survives does not end the exec', async (t) => {
  const r = await rig(t, { detached: true, reapDeadlineMs: 20 });
  await r.exec('x', ['/bin/sh', '-c', "trap 'echo got' INT; echo up; while :; do sleep 0.02; done"],
    { killGraceMs: 10 });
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
