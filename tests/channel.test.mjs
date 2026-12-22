// THE HELD-OPEN CHANNEL'S FRAMING AND OP STATE MACHINE, driven against a plain
// local `/bin/sh` — the same shell a container's `docker exec -i … /bin/sh`
// gives us, with no docker anywhere. Everything here is deterministic: no
// wall-clock dependence, no network, and the idle deadline is INJECTED in
// milliseconds rather than waited out.
//
// Every test names the invariant it pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as channel from '../src/launcher/channel.mjs';
import { CHANNEL_CAP, ChannelPool, buildOpCommand, validateMaxChannels } from '../src/launcher/channel.mjs';
import { makeNonce, readFileOp, shellQuote, writeFileOp } from '../src/launcher/fileops.mjs';
import { buildReapScript } from '../src/launcher/kinds/reapscript.mjs';
import { makeRunner } from '../src/launcher/run.mjs';
import { readDirsArgv } from './ccReadDirs.mjs';

// A Transport offering a channel that is just this machine's `/bin/sh` — which
// is exactly what `docker exec -i <container> /bin/sh` hands the pool, minus
// the container.
// It also carries a `spawnPlan`, so `makeRunner`'s fall-through is a real path
// rather than a throw — the tests that drive the production `fileops` entry
// points need both halves to exist.
const shTransport = {
  kind: 'fake',
  channelPlan() { return { file: '/bin/sh', args: [] }; },
  spawnPlan(_config, req) { return { file: req.argv[0], args: req.argv.slice(1) }; },
};

function pool(t, opts = {}) {
  const p = new ChannelPool({ transport: shTransport, ...opts });
  t.after(() => p.close());
  return p;
}

const REQ = { config: {}, remoteId: 'r1', token: 'tok' };

// Bounded poll: no sleeps, no timing luck.
async function until(pred, ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await new Promise(r => setTimeout(r, 10));
  }
}

// Open a channel (the warm-up op waits for it), so a test that is ABOUT the
// framing is not also a test of the open, and DISPATCH one op straight onto it —
// returning the still-pending promise, which several tests below need unresolved.
// Boxed, because `await` unwraps a promise returned from an async function —
// and several tests below need the op still PENDING.
async function dispatch(p, req) {
  const warm = await p.tryRun({ ...REQ, script: ':' });
  assert.equal(warm?.code, 0, 'no channel became ready');
  const run = p.tryRun({ ...REQ, ...req });
  assert.ok(run, 'the pool offers a channel');
  assert.equal(p.stats().queued, 0, 'and the op went straight onto the idle channel');
  return { run };
}

/** Dispatch and await — the shape most framing tests want. */
const onChannel = async (p, req) => (await dispatch(p, req)).run;

// ── framing ──────────────────────────────────────────────────────────

// PINS that a call settles on the AND of both streams' sentinels, and that
// neither stream's output carries a byte of the framing. A settle on one stream
// alone would truncate whichever of the two was still arriving.
test('a call settles only when BOTH streams have closed, and each stream is clean', async (t) => {
  const p = pool(t);
  const res = await onChannel(p, { script: 'printf out; printf err >&2' });
  assert.equal(res.code, 0);
  assert.equal(res.stdout.toString('utf8'), 'out');
  assert.equal(res.stderr, 'err');
});

// PINS that output which does NOT end in a newline comes back byte-identically.
// The framing prepends its own `\n` to the sentinel, so an off-by-one here would
// append or eat a newline on every single op — silently, and on every target.
test('output is byte-identical whether or not it ends in a newline', async (t) => {
  const p = pool(t);
  assert.equal((await onChannel(p, { script: 'printf "a\\nb\\n"' })).stdout.toString(), 'a\nb\n');
  assert.equal((await onChannel(p, { script: 'printf "a\\nb"' })).stdout.toString(), 'a\nb');
  assert.equal((await onChannel(p, { script: 'true' })).stdout.toString(), '');
});

// PINS THE PER-CALL NONCE. A fixed sentinel string would let a command that
// merely echoed it settle its own call early — and the far side is running paths
// and content cc did not author.
test('a foreign-nonce closing line does not settle the call early', async (t) => {
  const p = pool(t);
  const res = await onChannel(p, {
    script: `printf '\\nCCEND-deadbeefcafe 0\\n'; printf '\\nCCEND-000000000000\\n' >&2; printf tail; exit 7`,
  });
  assert.equal(res.code, 7, 'the real sentinel carried the real exit code');
  assert.equal(res.stdout.toString().endsWith('tail'), true,
    `everything after the forgery is still output: ${JSON.stringify(res.stdout.toString())}`);
  assert.equal(res.stderr.includes('CCEND-000000000000'), true,
    'and a foreign stderr sentinel is stderr, not a boundary');
});

// PINS THE COMMAND SHAPE ITSELF, which is the half of the framing no round trip
// can show: the per-call nonce reaches BOTH sentinels and the ready marker, the
// payload is framed by an EXACT BYTE COUNT with no delimiter of any kind, and
// the reap token rides as the COMMAND's env prefix rather than as a
// channel-wide variable.
test('the op command frames by byte count with a per-call nonce and a per-op token prefix', () => {
  const a = makeNonce();
  const b = makeNonce();
  assert.notEqual(a, b, 'makeNonce is fresh per call — the property this framing rests on');

  const withPayload = buildOpCommand({ nonce: a, token: 'TOK', script: 'cat', payloadBytes: 1234 });
  assert.match(withPayload, /printf '\\nCCRDY-/, 'the ready marker precedes a payload');
  assert.ok(withPayload.includes(`CCRDY-${a}`), 'and carries this call\'s nonce');
  assert.match(withPayload, /head -c 1234 [^|;]*\|/, 'the payload is framed by exact byte count');
  assert.ok(withPayload.includes('CC_EXEC_TOKEN=TOK /bin/sh -c'),
    'the token is the COMMAND\'s env prefix, so it reaches the op tree and not the channel shell');
  assert.ok(withPayload.includes(`CCEND-${a} %s`), 'the stdout sentinel carries the exit code');
  assert.ok(withPayload.includes(`printf '\\nCCEND-${a}\\n' >&2`), 'and stderr gets its own, bare');
  assert.equal(/<<-?\s*\w/.test(withPayload), false, 'no heredoc delimiter anywhere');

  const noPayload = buildOpCommand({ nonce: b, token: 'TOK', script: 'true', payloadBytes: null });
  assert.equal(noPayload.includes('CCRDY'), false, 'no marker when there is no payload to release');
  assert.ok(noPayload.includes('< /dev/null'),
    'and the op cannot read the channel\'s own command stream');
  assert.equal(noPayload.includes(a), false, 'two ops never share a nonce');

  // The same framing around a program the held shell starts itself.
  const direct = buildOpCommand({ nonce: b, token: 'TOK', argv: ['stat', '--', "/it's"] });
  assert.ok(direct.includes(`CC_EXEC_TOKEN=TOK LC_ALL=C 'stat' '--' '/it'\\''s' < /dev/null`),
    'the token and the locale are that program\'s env prefix, and every word is quoted');
  assert.ok(direct.includes(`CCEND-${b} %s`) && direct.includes(`printf '\\nCCEND-${b}\\n' >&2`), 'both sentinels');
});

// ── a program the held shell starts itself ───────────────────────────

const FIELDS = '%y\\t%m\\t%s\\t%T@\\t%l';
// cc's commands by admission row, each on a folder that holds `d` (a folder with `f`
// in it), `f`, `it's`, `l` (a link to `f`) and `e` (an empty folder): what succeeds and
// what fails.
const ADMITTED = {
  stat: [(d) => ['-L', '-c', '%f %s %.3Y', '--', `${d}/f`], (d) => ['-L', '-c', '%f %s %.3Y', '--', `${d}/no`]],
  lstat: [(d) => [`${d}/it's`, '-maxdepth', '0', '-printf', `${FIELDS}\\n`], (d) => [`${d}/no`, '-maxdepth', '0', '-printf', `${FIELDS}\\n`]],
  readDir: [(d) => [`${d}/d/.`, '-mindepth', '1', '-maxdepth', '1', '-printf', `${FIELDS}\\t%f\\n`],
    (d) => [`${d}/f/.`, '-mindepth', '1', '-maxdepth', '1', '-printf', `${FIELDS}\\t%f\\n`]],
  readlink: [(d) => ['-v', '--', `${d}/l`], (d) => ['-v', '--', `${d}/f`]],
  realpath: [(d) => ['-e', '--', `${d}/l`], (d) => ['-e', '--', `${d}/no`]],
  mkdir: [(d) => ['--', `${d}/new`], (d) => ['--', `${d}/d`]],
  'mkdir -p': [(d) => ['-p', '--', `${d}/a/b`], (d) => ['-p', '--', `${d}/f/x`]],
  chmod: [(d) => ['0750', '--', `${d}/f`], (d) => ['0750', '--', `${d}/no`]],
  unlink: [(d) => ['--', `${d}/f`], (d) => ['--', `${d}/d`]],
  removeEntry: [(d) => ['-d', '--', `${d}/e`], (d) => ['-d', '--', `${d}/d`]],
  symlink: [(d) => ['-sfnT', '--', 'f', `${d}/l`], (d) => ['-sfnT', '--', 'f', `${d}/d`]],
  readDirs: [(d) => readDirsArgv(`L${d}/d`, `S${d}/no`).slice(3), (d) => ['-c', 'exit 7', d]],
};
const PROGRAM = { lstat: 'find', readDir: 'find', 'mkdir -p': 'mkdir', removeEntry: 'rm', symlink: 'ln', readDirs: 'sh' };
const programOf = (row) => PROGRAM[row] ?? row;

for (const shell of ['/bin/dash', '/bin/bash']) {
  // PINS that leaving out `sh` and `env` changes no answer: the same output, error
  // text and status, and the same effect.
  test(`a command answers as it does behind env LC_ALL=C (${shell})`, async (t) => {
    const { p } = shellPool(t, shell, { ...process.env, LC_ALL: 'C.UTF-8' });
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-direct-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const made = async (name) => {
      const d = path.join(root, name);
      for (const folder of ['d', 'e']) await fs.mkdir(path.join(d, folder), { recursive: true });
      for (const file of ['f', "it's", 'd/f']) await fs.writeFile(path.join(d, file), 'x');
      await fs.symlink('f', path.join(d, 'l'));
      for (const e of ['d/f', 'd', 'e', 'f', "it's"]) await fs.utimes(path.join(d, e), 1, 1);
      await fs.lutimes(path.join(d, 'l'), 1, 1);
      return d;
    };
    const after = (d) => execFileSync('find', [d, '-printf', '%P %y %m %l\n'], { encoding: 'utf8' }).split('\n').sort();
    for (const [row, [hit, miss]] of Object.entries(ADMITTED)) {
      for (const [what, words] of [['hit', hit], ['miss', miss]]) {
        // Folder names of one length, so that no size differs.
        const [a, b] = [await made(`${programOf(row)}-direct`), await made(`${programOf(row)}-behind`)];
        const direct = await onChannel(p, { argv: [programOf(row), ...words(a)] });
        const behind = spawnSync('env', ['LC_ALL=C', programOf(row), ...words(b)]);
        const text = (s) => s.toString('latin1').replaceAll(a, 'DIR').replaceAll(b, 'DIR');
        assert.deepEqual([direct.code, text(direct.stdout), text(direct.stderr)],
          [behind.status, text(behind.stdout), text(behind.stderr)], `${row}, ${what}`);
        assert.equal(direct.code === 0, what === 'hit', `${row}: the ${what} is one`);
        assert.deepEqual(after(a), after(b), `${row}, ${what}: the folder afterwards`);
        for (const d of [a, b]) await fs.rm(d, { recursive: true });
      }
    }
  });

  // PINS that the reap still reaches the op and only the op: the program carries the
  // token, and the shell that started it does not.
  test(`only the command itself carries the token (${shell})`, async (t) => {
    const { p } = shellPool(t, shell);
    const res = await onChannel(p, {
      token: 'feedface',
      argv: ['sh', '-c', 'printf "%s %s\n" "$CC_EXEC_TOKEN" "$LC_ALL"; tr "\\0" "\\n" < /proc/$PPID/environ | grep -c feedface'],
    });
    assert.equal(res.stdout.toString(), 'feedface C\n0\n');
  });

  // PINS that no command is run by the held shell itself, where no reap could end it.
  test(`no command cc sends is a builtin (${shell})`, () => {
    for (const program of new Set(Object.keys(ADMITTED).map(programOf))) {
      const said = execFileSync(shell, ['-c', `type ${program}`], { encoding: 'utf8' });
      assert.match(said, /\/\S*/, said);
      assert.doesNotMatch(said, /builtin|function|alias/, said);
    }
  });
}

// PINS the `$?` capture: the exit code rides the stdout sentinel, so every code
// cc branches on has to survive the round trip.
test('the exit code comes back off the stdout sentinel', async (t) => {
  const p = pool(t);
  for (const code of [0, 1, 7, 137]) {
    assert.equal((await onChannel(p, { script: `exit ${code}` })).code, code);
  }
});

// PINS THE READY-MARKER / EXACT-BYTE-COUNT FRAMING, which is the one piece of
// this design that cannot be derived from the wire contract.
//
// dash OVER-READS ITS COMMAND STREAM: writing the command and the payload
// back-to-back lets the shell swallow the payload into its own input buffer,
// where it is parsed as script text while `head -c` gets nothing. The channel
// therefore emits a ready marker FIRST and releases the payload only when it
// comes back — at which point the shell has finished parsing and its buffer is
// empty, so `head -c <n>` reads exactly the payload out of the pipe.
//
// WITHOUT THE READY MARKER THIS TEST HANGS. It is not belt-and-braces.
test('a stdin payload framed by exact byte count round-trips byte-exact, twice in a row', async (t) => {
  const p = pool(t);
  // NUL, a quote, a dollar, a backtick and newlines: everything that would be
  // syntax if the payload ever reached the shell as script text.
  const payload = Buffer.concat([Buffer.from("a'b$c`d\ne f\n", 'utf8'), Buffer.from([0]), Buffer.from('z\n')]);
  for (let i = 0; i < 2; i++) {
    const res = await onChannel(p, { script: 'cat', stdinData: payload });
    assert.equal(res.code, 0);
    assert.deepEqual(res.stdout, payload, `round trip ${i} must be byte-exact`);
  }
  // AND THE CHANNEL IS STILL USABLE: `head -c <n>` must not have over-read the
  // pipe, or the next command would be short by the bytes it swallowed.
  assert.equal((await onChannel(p, { script: 'printf after' })).stdout.toString(), 'after');
});

// PINS the same framing at a size where any buffering mistake shows: a payload
// several pipe buffers long cannot be written in one go.
test('a large stdin payload round-trips byte-exact', async (t) => {
  const p = pool(t);
  const payload = Buffer.alloc(512 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  const res = await onChannel(p, { script: 'cat', stdinData: payload });
  assert.equal(res.code, 0);
  assert.deepEqual(res.stdout, payload);
});

// ── a payload op that does NOT drain its stdin ───────────────────────

// A payload larger than a pipe buffer (64 KiB on Linux), so `head` provably
// cannot have pumped all of it into the op before the op exits.
const BIG = (() => {
  const b = Buffer.alloc(256 * 1024);
  for (let i = 0; i < b.length; i++) b[i] = (i * 7) % 251;
  return b;
})();

// PINS THE INVARIANT A FAILED WRITE BREAKS: **a failed payload op is followed by
// a successful op on the same pool.**
//
// The ready marker guarantees the payload is IN the pipe; nothing guarantees the
// op CONSUMES it. Every refusal in `buildWriteScript` — the `EEXIST` pre-check,
// the `set -C` noclobber failure, `ENOTDIR`/`ENOENT`/`EISDIR`/`EACCES`, and an
// `ENOSPC` mid-decode — runs before or inside `base64 -d`, so `head` dies of
// EPIPE with the remainder still unread. Those bytes then sit in the CHANNEL's
// stdin, where the shell reads them as script text and fuses them with the next
// op's command. The op that causes it reports correctly, so the damage surfaces
// on an unrelated op later — the worst diagnostic shape there is.
//
// The boundary is nondeterministic (it depends on how much `head` pumped before
// the EPIPE), so this pins the OUTCOME, not a threshold.
test('a payload op that exits without draining its stdin does not poison the channel', async (t) => {
  // Bounded, so a poisoned channel fails this test instead of hanging it.
  const p = pool(t, { idleMs: 3_000 });
  const failed = await onChannel(p, { script: 'exit 3', stdinData: BIG });
  assert.equal(failed.code, 3, 'the op that caused it still reports correctly');

  const after = await onChannel(p, { script: 'cat', stdinData: BIG });
  assert.equal(after.code, 0, 'the NEXT op must not inherit the undrained remainder');
  assert.deepEqual(after.stdout, BIG, 'and it must be byte-exact, not fused with leftovers');
});

// PINS THE SAME INVARIANT THROUGH THE PRODUCTION PATH, with the refusal
// `docs/protocol.md` documents as the common one: `exclusive` against a file
// that already exists. `writeFileOp` must answer `EEXIST` *and* leave the pool
// able to serve the next `readFile`.
test('a real EEXIST refusal at 256 KiB leaves the pool able to serve the next op', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-chan-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const target = path.join(tmp, 'taken');
  await fs.writeFile(target, 'already here\n');

  const p = pool(t, { idleMs: 3_000 });
  const warm = await p.tryRun({ ...REQ, script: ':' });
  assert.equal(warm?.code, 0, 'no channel became ready');

  const run = makeRunner(shTransport, {}, 'r1', { channels: p });
  const before = p.stats().carried;
  await assert.rejects(
    writeFileOp(run, { path: target, data: BIG, exclusive: true }),
    (e) => { assert.equal(e.code, 'EEXIST'); return true; },
  );
  assert.ok(p.stats().carried > before, 'the refused write really rode a channel');

  const read = await readFileOp(run, { path: target });
  assert.equal(read.data.toString('utf8'), 'already here\n',
    'the next file operation is served correctly, not ETRANSPORT and not garbage');
});

// PINS THE RETIREMENT'S CONSERVATIVE HALF: **a SUCCESSFUL payload op's channel
// is returned to the pool.**
//
// Retiring on every payload op — successes included — is correctness-neutral and
// passes every other test here, while costing an extra `docker exec` per write
// and roughly halving the write path's win. Silent degradation, exactly the
// shape the drift line and the pool pins exist for.
//
// `maxPerTarget: 1` is the census idiom that makes it discriminating: a retired
// channel has to be replaced, so `channels` would climb once per write.
test('a successful payload op keeps its channel — only a failed one retires it', async (t) => {
  const p = pool(t, { maxPerTarget: 1 });
  for (let i = 0; i < 2; i++) {
    const res = await onChannel(p, { script: 'cat', stdinData: BIG });
    assert.equal(res.code, 0);
    assert.deepEqual(res.stdout, BIG);
  }
  assert.equal(p.stats().channels, 1, 'one channel served both writes; neither was retired');
});

// ── the watchdog counts STDIN progress, not only output ──────────────

// PINS THE ONE EXCEPTION to "a slow op is a noisy op". Between the ready marker
// and the sentinel a `writeFile` emits ZERO bytes on either stream BY
// CONSTRUCTION — the whole transfer is on stdin — so an output-only watchdog is
// structurally blind to it and would kill a healthy, progressing write mid
// `base64 -d`, which for a non-atomic write leaves a TRUNCATED target. The timer
// therefore also counts host-side stdin write progress.
//
// The fixture consumes 768 KiB in 32 KiB steps ~40 ms apart and prints nothing at
// all until it is done — roughly a second of total silence on both streams,
// against a 300 ms deadline it must outlive three times over.
//
// THE RESIDUAL SILENT WINDOW IS BOUNDED AND DOES NOT GROW WITH THE PAYLOAD.
// After the host writes its last byte there is genuinely no signal left but the
// sentinel, and the far side still has whatever the kernel pipes hold — at most
// two pipe buffers, ~128 KiB — to digest. That tail is the same for a 1 KiB
// write and a 32 MiB one, which is why bounding the TRANSFER is the whole of
// what this needs.
test('a large payload whose far side reads slowly is NOT killed, though it emits nothing', async (t) => {
  const p = pool(t, { idleMs: 300 });
  const payload = Buffer.alloc(768 * 1024, 0x61);
  const res = await onChannel(p, {
    script: 'i=0; while [ $i -lt 24 ]; do head -c 32768 > /dev/null; sleep 0.04; i=$((i+1)); done; printf drained',
    stdinData: payload,
  });
  assert.equal(res.code, 0, 'a progressing write must outlive an output-only deadline');
  assert.equal(res.stdout.toString(), 'drained');
});

// PINS the per-op reap handle. The token rides as the COMMAND's env prefix, so
// the op's whole process tree carries it while the channel shell's own
// environment does not — which is what keeps `buildReapScript` able to kill ONE
// op without taking the channel and every other op on it with it.
test('each op sees only its own CC_EXEC_TOKEN, and nothing leaks between ops', async (t) => {
  const p = pool(t);
  const read = 'printf %s "${CC_EXEC_TOKEN-unset}"';
  assert.equal((await onChannel(p, { script: read, token: 'abc123' })).stdout.toString(), 'abc123');
  assert.equal((await onChannel(p, { script: read, token: 'def456' })).stdout.toString(), 'def456');
});

// ── failure asymmetry ────────────────────────────────────────────────

// The far side kills the channel shell out from under its own op — exactly what
// a container-side `docker exec … /bin/sh` dying mid-op looks like.
const KILL_THE_CHANNEL = 'kill -9 $PPID; exec cat';

// PINS THE FAILURE ASYMMETRY'S REPORTING CODE. `ETRANSPORT` is what keeps a dead
// channel out of cc's errno classifier — which is precisely what stops a retried
// exclusive create's `EEXIST` being reported as a failure that actually
// succeeded.
test('a channel that dies mid-op fails that op with ETRANSPORT and is dropped from the pool', async (t) => {
  const p = pool(t);
  const { run } = await dispatch(p, { script: KILL_THE_CHANNEL });
  await assert.rejects(run, (e) => {
    assert.equal(e.code, 'ETRANSPORT');
    return true;
  });
  assert.equal(p.stats().live, 0, 'the dead channel is not offered again');
  assert.equal(p.stats().channels, 1, 'exactly one channel had opened before the death');
});

// PINS THAT AN OP IS NEVER RE-DISPATCHED after a channel death, for any op kind.
// A mutating derivation or a `writeFile` whose first attempt LANDED must report
// a failure rather than run a second time.
test('an op is never re-dispatched after a channel death', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-chan-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const witness = path.join(tmp, 'ran');

  const p = pool(t);
  // Records that it ran, then kills the channel with itself still in flight.
  const { run } = await dispatch(p, {
    script: `printf x >> ${JSON.stringify(witness)}; ${KILL_THE_CHANNEL}`,
  });
  await assert.rejects(run, (e) => e.code === 'ETRANSPORT');
  assert.equal(await fs.readFile(witness, 'utf8'), 'x', 'the op ran exactly once');
  // Give any retry every chance to show up, then re-read.
  const retried = await until(() => fs.readFile(witness, 'utf8').then(s => s.length > 1), 300);
  assert.equal(retried, null, 'and was never re-dispatched');
});

// PINS relaunch after a death: a dead channel is simply not offered, a death
// sets no open backoff, and the next op that finds the pool short reopens one.
test('the pool reopens lazily after a death', async (t) => {
  const p = pool(t);
  await assert.rejects((await dispatch(p, { script: KILL_THE_CHANNEL })).run, (e) => e.code === 'ETRANSPORT');
  const res = await onChannel(p, { script: 'printf recovered' });
  assert.equal(res.stdout.toString(), 'recovered');
  assert.equal(p.stats().channels, 2, 'a fresh channel, not the dead one');
});

// ── the idle watchdog ────────────────────────────────────────────────

// PINS THE IDLE WATCHDOG. A framing desync has exactly one signature — an op
// that never emits its sentinel — and nothing in this design may let that become
// a hung worker or a permanently wedged pool slot.
//
// The fixture blocks without writing a byte, so no sentinel can ever arrive.
// The deadline is INJECTED at 150 ms, so nothing is waited out: the channel is
// torn down long before the far side would have ended on its own.
test('an op that never answers is failed at the idle deadline and the channel is reclaimed', async (t) => {
  const p = pool(t, { idleMs: 150 });
  const { run } = await dispatch(p, { script: 'exec sleep 5' });
  await assert.rejects(run, (e) => {
    assert.equal(e.code, 'ETRANSPORT');
    assert.match(e.message, /idle/);
    return true;
  });
  assert.equal(p.stats().live, 0, 'the wedged channel is gone, not left busy for ever');
  // AND THE POOL RECOVERS: the next op is served on a fresh channel.
  assert.equal((await onChannel(p, { script: 'printf recovered' })).stdout.toString(), 'recovered');
});

// PINS THE WATCHDOG'S OTHER HALF — "and the channel is RECLAIMED".
//
// A watchdog that failed the op but left the channel BUSY IN THE POOL for ever
// passes every other test in this file: `tryRun` answers null either way, and
// `stats().channels` is a monotonic open counter that cannot tell a reclaimed
// slot from a wedged one. Wedged slots would accumulate to the cap and carriage
// would silently stop — the card's win evaporating with nothing red.
//
// `maxPerTarget: 1` is what makes it discriminating: a wedged slot leaves no
// room to grow into, so `carried` never moves again.
test('after a watchdog reclaim the pool CARRIES again, not merely answers null', async (t) => {
  const p = pool(t, { idleMs: 150, maxPerTarget: 1 });
  const { run } = await dispatch(p, { script: 'exec sleep 5' });
  await assert.rejects(run, (e) => e.code === 'ETRANSPORT');
  const carriedBefore = p.stats().carried;

  const res = await onChannel(p, { script: 'printf recovered' });
  assert.equal(res.stdout.toString(), 'recovered');
  assert.ok(p.stats().carried > carriedBefore,
    'the reclaimed slot was reused: an op was CARRIED, not merely offered');
  assert.equal(p.stats().channels, 2, 'and the wedged channel was replaced, not resurrected');
});

// ── growth, and the cap ──────────────────────────────────────────────

// PINS GROWTH UNDER CONCURRENCY — the property the card was filed for, and the
// one no other test models, because every other test's ops are sequential.
//
// Growth capped at one channel passes the whole docker-free suite while silently
// serialising every concurrent op behind the one channel.
test('an op arriving while the only channel is busy grows a second one and rides it', async (t) => {
  const p = pool(t, { maxPerTarget: 2 });
  const { run: busy } = await dispatch(p, { script: 'sleep 1' });
  assert.equal(p.stats().channels, 1, 'exactly one channel so far');
  // A HAPPENS-BEFORE, not a clock: with growth capped at one the second op can
  // only be served once the FIRST has finished, and this is what tells the two
  // apart without measuring time.
  let firstDone = false;
  const settled = busy.then(() => { firstDone = true; }, () => { firstDone = true; });

  // It queues, and its wait is what asks the pool to grow.
  const carriedBefore = p.stats().carried;
  const second = p.tryRun({ ...REQ, script: 'printf parallel' });
  assert.ok(second, 'the op is offered a channel');
  const res = await second;
  assert.equal(firstDone, false, 'and it was served CONCURRENTLY, not after the first finished');
  assert.equal(res.stdout.toString(), 'parallel');
  assert.ok(p.stats().carried > carriedBefore, 'and the later op really rode it');
  assert.equal(p.stats().channels, 2, 'exactly one channel was added');
  await busy;
  await settled;
});

// Busy the pool's one channel, fire ten concurrent ops behind it — each asking
// the pool to grow — and answer how many channels had opened once every op
// settled. The busy op outlasts any open (~ms) many times over, so an uncapped
// pool grows several. Every call carries `req`, so the cap under test is the one
// each op sees.
async function missHard(p, req) {
  const warm = await p.tryRun({ ...REQ, ...req, script: ':' });
  assert.equal(warm?.code, 0, 'no channel became ready');
  const busy = p.tryRun({ ...REQ, ...req, script: 'sleep 0.5' });
  assert.equal(p.stats().queued, 0, 'the warm channel carries the busy op');
  const queued = Array.from({ length: 10 }, () => p.tryRun({ ...REQ, ...req, script: ':' }));
  await Promise.all([busy, ...queued]);
  return p.stats().channels;
}

// PINS THE CAP IN THE OTHER DIRECTION. With the ceiling deleted, a busy target
// grows one held-open shell per waiting op, and no test in this file notices.
test('concurrent ops against a busy pool never open past the cap', async (t) => {
  const p = pool(t, { maxPerTarget: 1 });
  assert.equal(await missHard(p, {}), 1, 'the cap held: no second channel was opened');
});

// ── the per-remote cap (`maxChannels`) ───────────────────────────────

// PINS that the per-call cap is what growth obeys, ABOVE the constructor's
// fallback. With `maxChannels` ignored, the pool stays at its fallback of one.
test('a per-call maxChannels above the constructor fallback lets the pool grow past it', async (t) => {
  const p = pool(t, { maxPerTarget: 1 });
  const C = { maxChannels: 2 };
  const warm = await p.tryRun({ ...REQ, ...C, script: ':' });
  assert.equal(warm?.code, 0, 'no channel became ready');
  const busy = p.tryRun({ ...REQ, ...C, script: 'sleep 1' });
  let firstDone = false;
  const settled = busy.then(() => { firstDone = true; }, () => { firstDone = true; });
  const second = p.tryRun({ ...REQ, ...C, script: 'printf parallel' });
  assert.equal((await second).stdout.toString(), 'parallel');
  assert.equal(firstDone, false, 'a second channel opened under the per-call cap of 2 and carried it concurrently');
  assert.equal(p.stats().channels, 2);
  await busy;
  await settled;
});

// PINS the per-call cap BELOW the fallback. With it ignored, the default
// fallback lets the busy pool grow a second channel within the half second.
test('a per-call maxChannels below the fallback caps growth', async (t) => {
  const p = pool(t);
  assert.ok(CHANNEL_CAP.default > 1, 'the fallback must sit above the cap under test');
  assert.equal(await missHard(p, { maxChannels: 1 }), 1, 'the per-call cap held at one channel');
});

// PINS `channelCapOf` on the growth path. Raw, `max + 1` and `2.5` grow past
// the fallback of one; `'lots'`, `NaN` and `0` would open nothing at all and
// strand every op until its wait expired (bounded here by `waitMs`).
test('a maxChannels outside validateMaxChannels falls back, never grows unbounded', async (t) => {
  for (const bad of ['lots', 0, CHANNEL_CAP.max + 1, 2.5, NaN]) {
    const p = pool(t, { maxPerTarget: 1, waitMs: 2_000 });
    assert.equal(await missHard(p, { maxChannels: bad }), 1,
      `${JSON.stringify(bad)} (${String(bad)}) falls back to the constructor's cap of one`);
    p.close();
  }
});

// PINS `#trim`: a lowered cap retires IDLE channels above it on the next op.
// Without it the second idle channel stays and carries the probe op below.
test('lowering the cap retires idle channels above it on the next op', async (t) => {
  const p = pool(t, { maxPerTarget: 1 });
  const TWO = { ...REQ, maxChannels: 2 };
  assert.equal((await p.tryRun({ ...TWO, script: ':' }))?.code, 0);
  const a = p.tryRun({ ...TWO, script: 'sleep 0.3' });
  const b = p.tryRun({ ...TWO, script: ':' });
  await Promise.all([a, b]);
  assert.equal(p.stats().channels, 2, 'a second channel opened under the cap of 2');
  assert.equal(p.stats().live, 2, 'two channels, both idle now');

  const ONE = { ...REQ, maxChannels: 1 };
  const held = p.tryRun({ ...ONE, script: 'sleep 0.2' });
  assert.equal(p.stats().queued, 0, 'one channel survives the trim and carries');
  assert.equal(p.stats().live, 1, 'the other idle channel was retired');
  await held;
});

// PINS that a lowered cap NEVER RETIRES A BUSY CHANNEL: only idle extras go,
// and the in-flight op finishes cleanly on the channel it started on. A trim
// that picked any live channel would kill the busy one first — it is the
// bucket's oldest — and fail its op ETRANSPORT.
test('lowering the cap while an op is in flight retires only idle channels, never the busy one', async (t) => {
  const p = pool(t, { maxPerTarget: 1 });
  const THREE = { ...REQ, maxChannels: 3 };
  assert.equal((await p.tryRun({ ...THREE, script: ':' }))?.code, 0);
  const busy = p.tryRun({ ...THREE, script: 'sleep 1; printf done' });
  let busyOutcome = null;
  const watched = busy.then(r => { busyOutcome = r; }, e => { busyOutcome = e; });
  // Two ops queued at once ask for two channels, and each rides its own.
  const second = p.tryRun({ ...THREE, script: 'sleep 0.1' });
  const third = p.tryRun({ ...THREE, script: ':' });
  await Promise.all([second, third]);
  // Two idle channels now, beside the busy one.
  assert.equal(p.stats().channels, 3);
  assert.equal(p.stats().live, 3);
  assert.equal(busyOutcome, null, 'the busy op is still in flight');

  const ONE = { ...REQ, maxChannels: 1 };
  const queued = p.tryRun({ ...ONE, script: 'printf queued' });
  assert.equal(p.stats().live, 1, 'both idle extras were retired, and only the busy one is left');
  assert.equal(p.stats().queued, 1, 'so the op waits for it');
  const res = await busy;
  await watched;
  assert.equal(res.code, 0, 'the busy op was never killed');
  assert.equal(res.stdout.toString(), 'done');
  assert.equal((await queued).stdout.toString(), 'queued', 'the formerly busy channel survived and carries the next op');
  assert.equal(p.stats().channels, 3, 'and nothing was reopened to get there');
});

// PINS the REST front door's bounds, both edges and just outside them, and that
// a refusal quotes what it was given.
test('validateMaxChannels accepts both bounds and null, and refuses just outside them', () => {
  for (const ok of [CHANNEL_CAP.min, CHANNEL_CAP.max]) {
    assert.deepEqual(validateMaxChannels(ok), { ok: true, value: ok });
  }
  assert.deepEqual(validateMaxChannels(null), { ok: true, value: null });
  for (const bad of [CHANNEL_CAP.min - 1, CHANNEL_CAP.max + 1, 2.5, '4', true, NaN]) {
    const v = validateMaxChannels(bad);
    assert.equal(v.ok, false, `${String(bad)} is refused`);
    assert.ok(v.error.includes(JSON.stringify(bad)), `the error quotes ${JSON.stringify(bad)}: ${v.error}`);
  }
});

// PINS *IDLE*, NOT TOTAL ELAPSED — the distinction the whole constant rests on.
// A `readDir` over a huge directory, or a large `readFile`'s base64, is slow and
// progressively NOISY; only a desynced op is silent. A total-elapsed deadline
// would have to be set above the worst pathological case.
test('an op that keeps producing output outlives its idle deadline many times over', async (t) => {
  const p = pool(t, { idleMs: 400 });
  // Six chunks at ~100 ms: well past 400 ms in total, never 400 ms silent.
  const res = await onChannel(p, {
    script: 'i=0; while [ $i -lt 6 ]; do printf .; sleep 0.1; i=$((i+1)); done; printf done',
  });
  assert.equal(res.code, 0);
  assert.equal(res.stdout.toString(), '......done');
});

// ── cancellation ─────────────────────────────────────────────────────

// PINS that an abort alone does not retire a channel: the caller is released at
// once, the op runs on to its sentinel, and having ended by itself it leaves the
// channel to serve the next one.
test('an aborted op rejects at once and the channel survives to serve the next one', async (t) => {
  // ONE channel allowed, which is what makes this discriminating: had the
  // abort torn the channel down, the pool would have had to OPEN a second one
  // to serve the next op, and the census would say 2.
  const p = pool(t, { idleMs: 2_000, maxPerTarget: 1 });
  const ac = new AbortController();
  const { run } = await dispatch(p, { script: 'printf slow', signal: ac.signal });
  ac.abort();
  await assert.rejects(run, (e) => /closed by the client/.test(e.message));
  assert.equal((await onChannel(p, { script: 'printf next' })).stdout.toString(), 'next');
  assert.equal(p.stats().channels, 1, 'the same channel was reused, not replaced');
});

// ── the pool's own boundaries ────────────────────────────────────────

// PINS the census head's counters: `admitted` is what was OFFERED to the pool,
// `carried` what actually rode a channel, and `channels` the opens that
// succeeded. On a healthy pool the very first op waits for the open and rides it.
test('the pool counts what it was offered and what it carried', async (t) => {
  const p = pool(t);
  const first = p.tryRun({ ...REQ, script: ':' });
  assert.ok(first instanceof Promise, 'the very first op waits for the open');
  assert.equal(p.stats().admitted, 1);
  assert.equal(p.stats().carried, 0, 'and is not carried until a channel is ready');
  await first;
  const s = p.stats();
  assert.deepEqual({ admitted: s.admitted, carried: s.carried, waited: s.waited, released: s.released, channels: s.channels },
    { admitted: 1, carried: 1, waited: 1, released: 0, channels: 1 });
});

const head = (s) => ({ admitted: s.admitted, carried: s.carried, channels: s.channels });

// PINS THE KILL SWITCH. `CODE_SYSTEM_CHANNEL=0` must remove the pool entirely,
// not merely discourage it — it is the conformance suite's off arm and the
// operator's escape hatch.
test('a disabled pool offers nothing at all, and does not even count', async (t) => {
  const p = pool(t, { enabled: false });
  assert.equal(p.tryRun({ ...REQ, script: ':' }), null);
  assert.deepEqual(head(p.stats()), { admitted: 0, carried: 0, channels: 0 });
});

// PINS that a kind which offers no `channelPlan`, as `host` does not, is never
// given a channel: the seam is optional.
test('a transport with no channelPlan is never given a channel', async (t) => {
  const p = new ChannelPool({ transport: { kind: 'host' } });
  t.after(() => p.close());
  assert.equal(p.tryRun({ ...REQ, script: ':' }), null);
  assert.deepEqual(head(p.stats()), { admitted: 0, carried: 0, channels: 0 });
});

// ── the marker scanner ───────────────────────────────────────────────

const MARK = 'CCEND-0123abcd ';

// Feed `stream` as the given chunks; answer what the scanner calls output and
// what it calls the rest, with the chunks after the match appended to the rest
// as `#feedOut` appends them.
function scan(chunks) {
  const s = new channel.Scan(MARK);
  const out = [];
  const rest = [];
  for (const c of chunks) {
    if (s.seen) { rest.push(c); continue; }
    out.push(Buffer.from(s.push(c)));
    if (s.seen) rest.push(s.rest);
  }
  return { seen: s.seen, out: Buffer.concat(out).toString(), rest: Buffer.concat(rest).toString() };
}

// Every split of `stream` into three chunks, empty ones included.
function* splits(stream) {
  for (let i = 0; i <= stream.length; i++) {
    for (let j = i; j <= stream.length; j++) {
      yield [stream.subarray(0, i), stream.subarray(i, j), stream.subarray(j)];
    }
  }
}

// PINS that an op's output is byte-exact wherever the pipe's chunks fall: the
// one newline the marker's `printf` writes in front of it is not output, and
// every other byte is, final newlines and near-miss markers included.
test('the scanner is byte-exact over every split into three chunks', () => {
  const bodies = [
    '', 'x', 'line\n', 'two\n\n\n\n', '\n', 'CCEND-0123abcd\n', 'a\nCCEND-0123abc ', 'CCEND-9999abcd 0\n', 'tail CCEND-0123',
  ];
  for (const body of bodies) {
    const stream = Buffer.from(`${body}\n${MARK}0\n`);
    for (const chunks of splits(stream)) {
      const got = scan(chunks);
      const where = `body ${JSON.stringify(body)}, chunk lengths ${chunks.map(c => c.length)}`;
      assert.equal(got.seen, true, where);
      assert.equal(got.out, body, where);
      assert.equal(got.rest, '0\n', where);
    }
  }
});

// PINS that a marker a leftover writer split off its newline is still found, and
// that the writer's bytes are kept as output rather than lost.
test('the scanner finds a marker with bytes between its newline and it', () => {
  const stream = Buffer.from(`body\nSTRAY${MARK}137\n`);
  for (const chunks of splits(stream)) {
    const got = scan(chunks);
    const where = `chunk lengths ${chunks.map(c => c.length)}`;
    assert.equal(got.seen, true, where);
    assert.equal(got.out, 'body\nSTRAY', where);
    assert.equal(got.rest, '137\n', where);
  }
});

// ── the shell's own stderr ───────────────────────────────────────────

// A pool whose channel is `file`, with `env` for its environment.
function shellPool(t, file, env = undefined) {
  const transport = { ...shTransport, channelPlan: () => ({ file, args: [], env }) };
  const p = new ChannelPool({ transport });
  t.after(() => p.close());
  return { p, transport };
}

// PINS that an op killed from outside is never reported as a missing file: bash
// writes the killed command's whole text, token and script included, to its own
// stderr, and that text holds "No such file or directory".
test('a file op whose shell is killed never reads as a missing file, and carries no token or script text', async (t) => {
  if (!existsSync('/bin/bash')) { t.skip('no /bin/bash'); return; }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-killed-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const at = (name) => path.join(dir, name);
  await fs.mkdir(at('bin'));
  // `base64` is a stage of the read and of both writes. While `slow` exists it
  // says it is running and waits, bounded, to be killed with its op.
  await fs.writeFile(at('bin/base64'), [
    '#!/bin/sh',
    `if [ -e ${shellQuote(at('slow'))} ]; then : > ${shellQuote(at('running'))}; i=0;`
      + ` while [ -e ${shellQuote(at('slow'))} ] && [ $i -lt 500 ]; do sleep 0.01; i=$((i+1)); done; fi`,
    'exec /usr/bin/base64 "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
  const { p, transport } = shellPool(t, '/bin/bash', { ...process.env, PATH: `${at('bin')}:${process.env.PATH}` });
  await fs.writeFile(at('file'), 'content');

  // A cut read with nothing on stderr is ETRANSPORT, a cut write EUNKNOWN.
  const ops = [
    ['read', 'ETRANSPORT', (run) => readFileOp(run, { path: at('file') })],
    ['atomic write', 'EUNKNOWN', (run) => writeFileOp(run, { path: at('atomic'), data: Buffer.from('x'), atomic: true })],
    ['plain write', 'EUNKNOWN', (run) => writeFileOp(run, { path: at('plain'), data: Buffer.from('x') })],
  ];
  for (const [what, code, op] of ops) {
    const token = `feedfacefeedface${what.length}`;
    await fs.writeFile(at('slow'), '');
    await fs.rm(at('running'), { force: true });
    const failed = op(makeRunner(transport, {}, 'r1', { channels: p, token })).then(() => null, e => e);
    assert.ok(await until(() => existsSync(at('running'))), `${what}: the op is running`);
    execFileSync('/bin/sh', ['-c', buildReapScript(token)]);
    const err = await failed;
    await fs.rm(at('slow'), { force: true });
    assert.equal(err?.code, code, `${what}: ${err?.message}`);
    const said = `${err.message}\n${err.stderr ?? ''}`;
    assert.doesNotMatch(said, new RegExp(`${token}|CC_EXEC_TOKEN|/bin/sh -c`), `${what}: ${said}`);
  }
});

// PINS that the framing carries an op unchanged on both shells: its exit code,
// both streams, its payload, and its own use of fd 3, which the framing borrows.
for (const shell of ['/bin/sh', '/bin/bash']) {
  test(`the framing on ${shell} carries exit codes, both streams, a payload and fd 3`, async (t) => {
    if (!existsSync(shell)) { t.skip(`no ${shell}`); return; }
    const { p } = shellPool(t, shell);
    const both = await onChannel(p, { script: 'printf out; printf err >&2; exit 3' });
    assert.deepEqual([both.code, both.stdout.toString(), both.stderr], [3, 'out', 'err']);
    const payload = Buffer.alloc(200 * 1024, 0x62);
    const piped = await onChannel(p, { script: 'cat; printf e >&2', stdinData: payload });
    assert.deepEqual([piped.code, piped.stderr], [0, 'e']);
    assert.deepEqual(piped.stdout, payload);
    const fd3 = await onChannel(p, { script: '[ -e /proc/$$/fd/3 ] && echo inherited; exec 3>&1; echo via3 >&3' });
    assert.deepEqual([fd3.code, fd3.stdout.toString(), fd3.stderr], [0, 'via3\n', '']);
    const fd3Payload = await onChannel(p, {
      script: '[ -e /proc/$$/fd/3 ] && echo inherited; exec 3>&1; cat >&3', stdinData: Buffer.from('via3\n'),
    });
    assert.deepEqual([fd3Payload.code, fd3Payload.stdout.toString(), fd3Payload.stderr], [0, 'via3\n', '']);
    const missing = await onChannel(p, { script: '/nonexistent/tool' });
    assert.equal(missing.code, 127);
    assert.match(missing.stderr, /nonexistent\/tool.*not found|nonexistent\/tool: No such file/);
    // A payload op that fails without reading its payload says why, and the
    // next op is clean.
    const refused = await onChannel(p, { script: 'echo refused >&2; exit 4', stdinData: payload });
    assert.equal(refused.code, 4);
    assert.match(refused.stderr, /^refused$/m);
    assert.doesNotMatch(refused.stderr, /CC_EXEC_TOKEN/);
    assert.equal((await onChannel(p, { script: 'printf clean' })).stdout.toString(), 'clean');
  });

  // PINS that a command the SHELL cannot start still says so on the op's stderr:
  // a missing `head`, and a missing interpreter for the op itself.
  test(`a command ${shell} cannot start is reported on the op\'s stderr`, async (t) => {
    if (!existsSync(shell)) { t.skip(`no ${shell}`); return; }
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-nopath-'));
    t.after(() => fs.rm(empty, { recursive: true, force: true }));
    const { p } = shellPool(t, shell, { PATH: empty });
    const noHead = await onChannel(p, { script: 'read x || exit 9', stdinData: Buffer.from('abc') });
    assert.equal(noHead.code, 9, 'the op ran, with no input');
    assert.match(noHead.stderr, /head.*not found/);

    const nonce = makeNonce();
    for (const payloadBytes of [null, 0]) {
      const text = buildOpCommand({ nonce, token: 'tok', script: ':', payloadBytes })
        .replace('/bin/sh -c', '/nonexistent/sh -c');
      const run = spawnSync(shell, { input: text, encoding: 'utf8' });
      assert.match(run.stdout, new RegExp(`CCEND-${nonce} 127\\n`), `payload ${payloadBytes}`);
      assert.match(run.stderr, /nonexistent\/sh.*(not found|No such file)[\s\S]*CCEND-/, `payload ${payloadBytes}`);
    }
  });
}
