// A HELD-OPEN COMMAND CHANNEL, and the pool that owns it.
//
// THE COST THIS REMOVES IS THE SPAWN, NOT THE COMMAND. Every frame today costs
// one `docker exec`: a host process, a daemon round trip and a container exec
// setup — measured at 84–94 ms median against a live container, where the same
// work written into one long-lived `docker exec -i <container> /bin/sh` costs
// 3.5–4.4 ms. So this module holds that shell open and writes framed commands
// into it.
//
// NOTHING IS DEPLOYED INTO THE TARGET. The channel execs a POSIX shell the
// container already provides — the same dependency every derived file operation
// already has (`tail`/`head`/`base64` in fileops.mjs).
//
// THE SEAM IS `Transport.channelPlan`, and it is OPTIONAL. `host` implements
// none, so every call here answers "no channel" for it and it takes the per-op
// path.
//
// ONE RESPONSIBILITY: the pool, the framing and the op state machine. Which
// FRAMES may ride it is admission.mjs's question, and reaping is the kind's.

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { makeNonce, shellQuote } from './fileops.mjs';
import { TOKEN_VAR } from './kinds/reapscript.mjs';
import { ProtocolError } from './protocol.mjs';
import { SIGNAL_EXIT_BASE } from './completion.mjs';

// THE OPERATOR'S ESCAPE HATCH AND THE CONFORMANCE SUITE'S OFF ARM. `=0` removes
// the pool entirely rather than discouraging it, so the off arm really is
// today's code path.
export const CHANNEL_ENV = 'CODE_SYSTEM_CHANNEL';

// HOW LONG A DISPATCHED OP MAY GO WITHOUT PRODUCING A SINGLE BYTE ON EITHER
// STREAM before its channel is declared dead.
//
// IDLE, NOT TOTAL ELAPSED, and the distinction is the whole reason this number
// can be small. A framing desync has exactly one signature — an op that never
// emits its sentinel, silent for ever — while a legitimately slow op is making
// progress the whole time. A total-elapsed deadline would have to clear the
// worst pathological `readDir`; an idle one needs no such margin.
//
// PROGRESS IS NOT THE SAME AS OUTPUT. They come apart for `readDirs` while it
// counts one directory's entries, a silence bounded by that directory, and for
// `writeFile` for as long as its transfer takes. Most admitted ops are either
// fast and silent (`mkdir`, `chmod`, `rm -d`, `unlink`, `ln`) or slow and
// progressively NOISY (`find` over a very large directory, a large `readFile`'s
// base64). A `writeFile` is neither: between the ready marker and its completion
// line a successful one emits ZERO bytes on either stream BY CONSTRUCTION,
// because the whole transfer is on stdin. So `#releasePayload` feeds host-side
// write progress to this same timer — see there for why an output-only timer
// would kill a healthy write.
//
// ANCHORED AT BOTH ENDS. The measured medians are 2–7 ms, and the largest payload
// the protocol permits (`MAX_FILE_BYTES`, 32 MiB) transfers in well under a
// second — measured over a real channel, 1 MiB in 18 ms and 16 MiB in 40 ms, the
// per-MiB cost falling with size as the fixed overhead amortises. So this is an
// order of magnitude above anything real. And it is a sixth of cc's own 60 s abandon
// (`DEFAULT_OP_TIMEOUT_MS`), so the watchdog reclaims a wedged channel long
// before cc gives up and can never be the first to fail an op that is merely
// slow.
//
// WHY NOT LEAVE IT TO CC AT ALL: cc does reach an in-flight channel op on both
// paths at 60 s (`#exec`'s abandon timer and `#request`'s `done()` each send
// `{type:'close', id}`), but that is 60 s of a channel held by an op that will
// never answer, it depends on the counterparty sending a frame, and a reap does
// not by itself produce a sentinel — so `close` alone would leave the channel
// unusable rather than reclaimed.
export const CHANNEL_IDLE_MS = 10_000;

// HOW LONG AN ADMITTED OP MAY WAIT IN ITS BUCKET'S QUEUE for a channel before
// it fails `ETIMEDOUT` without having run.
//
// LOWER BOUND: above `CHANNEL_IDLE_MS` plus one open, so the waiters behind a
// desynced channel outlive the watchdog reclaiming it and the replacement's
// handshake (itself watchdog-bounded). UPPER BOUND: well under cc's 60 s abandon
// (`DEFAULT_OP_TIMEOUT_MS`), so the launcher answers first, with a clear code,
// and an op that does get a channel still has most of cc's window to run.
// Healthy ops take 2–7 ms, so even a cap of 1 with fifteen queued clears in well
// under 100 ms: expiry is a pathology signal, not a throttle.
export const CHANNEL_WAIT_MS = 20_000;

// HOW LONG A CHANNEL MAY SIT IDLE before it closes itself. No warm minimum.
//
// NOT SHORTER: a reopen costs one handshake exec (84–95 ms), the price of one op
// on the spawn path, and an agent session's ops cluster inside a turn with model
// gaps of seconds to tens of seconds. NOT LONGER: an idle channel holds one host
// process (docker CLI or node bridge) and one container `sh`. NO WARM MINIMUM:
// the launcher cannot tell a quiet bucket from a stale one (a recreated container
// or a changed `user` is a new bucket key), so keeping even one channel warm
// would keep every stale bucket's shell alive for ever.
export const CHANNEL_LINGER_MS = 60_000;

// THE IDLE PROBE, for a plan with `probeIdle`. A channel idle for this long is
// STALE: before it is handed an op it answers one builtin-only round trip, and
// is closed if it does not within `CHANNEL_PROBE_MS`. An op that finds no fresh
// idle channel, new or queued, has every stale idle one of its bucket probed AT
// ONCE and takes the first to answer; if none does, a new one is opened. So
// stale dead connections cost an op one probe limit and one open whatever the
// cap, not a failure. One that died while idle for less than this is not probed,
// and fails the op it is given. A healthy round trip is around a millisecond,
// with a worst measured one of 13 ms.
export const CHANNEL_PROBE_AFTER_MS = 5_000;
export const CHANNEL_PROBE_MS = 2_000;

// AFTER A LOGIN IS REFUSED, no channel is opened for that `login` for this long, so a login that cannot be repeated (a second factor, a one-time
// code, a changed password) is not tried over and over until the account is
// locked. A changed connection setting or credential is another login, and is
// tried at once. Set by a plan's `openFailed`; a plan's `login` says what one is.
export const CHANNEL_AUTH_HOLD_MS = 30 * 60_000;

// How much of an opening client's stderr is kept to tell why it failed: enough
// for a long login banner ahead of ssh's own words.
const OPEN_STDERR_BYTES = 64 * 1024;

// AFTER THE n-TH CONSECUTIVE FAILED OPEN, no open is attempted for
// `min(firstMs·2^(n-1), maxMs)`; a successful open resets the count.
//
// `firstMs` 1 s picks a restarting container up almost at once. `maxMs` 30 s caps
// a down target at one handshake exec per 30 s per bucket instead of one per
// miss, and is the longest the pool keeps sending ops to their own exec after
// the target recovers — which is the unpooled path, so nothing regresses.
export const CHANNEL_OPEN_BACKOFF = Object.freeze({ firstMs: 1_000, maxMs: 30_000 });

// The census's latency histogram, in ms. A percentile is reported as its
// bucket's UPPER BOUND: bounded memory and a deterministic line.
export const LATENCY_BUCKETS_MS = Object.freeze([1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, Infinity]);

// THE BOUNDS OF A REMOTE'S CHANNEL CAP — how many channels one pool bucket, one
// (container, user, remoteId), may hold. The operator sets it per remote as the
// record's top-level `maxChannels`; absent means `default`.
//
// `default`: a single `sh` is strictly sequential, so without growth any
// concurrency in cc's lookups would queue every op behind one channel. Four
// idle shells per target is the same order as the transient exec clients the
// per-op path creates and destroys. On `ssh` each is a login of its own, so its
// plan opens them one at a time (`serialOpen`).
//
// `min` IS 1, NOT 0: `CODE_SYSTEM_CHANNEL=0` is the one off switch, and the
// conformance suite's off arm rests on it being the only one.
//
// `max`: each channel holds one host process for its whole life (a docker CLI
// or ssh client, or a node bridge for `agent`), and each agent channel also holds one
// stream of the agent's `maxStreamsPerSession` (agent/agent.py `PROTOCOL`). The
// ceiling sits well below that stream limit.
export const CHANNEL_CAP = Object.freeze({ min: 1, default: 4, max: 16 });

/**
 * THE STRICT CHECK, the REST front door's. `null` is "the default"; anything
 * else must be a whole number inside `CHANNEL_CAP`. A string such as `"8"` is
 * refused, never coerced.
 *
 * @returns {{ok:true, value:number|null}|{ok:false, error:string}}
 */
export function validateMaxChannels(raw) {
  if (raw === null) return { ok: true, value: null };
  if (Number.isInteger(raw) && raw >= CHANNEL_CAP.min && raw <= CHANNEL_CAP.max) return { ok: true, value: raw };
  return {
    ok: false,
    error: `maxChannels must be a whole number from ${CHANNEL_CAP.min} to ${CHANNEL_CAP.max},`
      + ` or null for the default (${CHANNEL_CAP.default}); got ${JSON.stringify(raw)}`,
  };
}

/**
 * THE LENIENT READ, the pool's: a stored value `validateMaxChannels` accepts,
 * else `fallback`. Absent and a hand-edited bad value share one rule — the card
 * is where a bad value gets loud (its edit form prefills it and Save refuses it).
 *
 * THIS GUARD IS LOAD-BEARING. Passed raw, an out-of-range number grows the
 * bucket past `CHANNEL_CAP.max`, and a non-number makes the cap arithmetic `NaN`,
 * so the bucket never opens a channel and every op waits out its wait.
 */
export function channelCapOf(raw, fallback) {
  const v = validateMaxChannels(raw ?? null);
  return v.ok && v.value !== null ? v.value : fallback;
}

// How much of a stdin payload is handed to the channel at a time. It is not a
// throughput knob — the whole payload could be written in one call — it is the
// GRANULARITY OF PROGRESS the idle watchdog below sees. One `write` per pipe
// buffer is the finest resolution the far side's reading can actually be
// observed at.
const PAYLOAD_CHUNK_BYTES = 64 * 1024;

/**
 * Is the pool on? Off only for an explicit `0`, so an unset or unreadable
 * variable is the shipped behaviour.
 */
export function channelEnabled(env = process.env) {
  return String(env[CHANNEL_ENV] ?? '').trim() !== '0';
}

// The two framing markers. Each is emitted with a LEADING NEWLINE, and each is
// followed by a per-call nonce — never a fixed string, so a command that echoes
// one cannot settle its own call early.
const RDY = 'CCRDY';
const END = 'CCEND';

/**
 * ONE OP'S COMMAND, as it is written into the channel.
 *
 * A SINGLE COMPOUND COMMAND, deliberately. The shell cannot execute any part of
 * `{ … }` before it has parsed the whole of it, which is what makes the ready
 * marker's guarantee independent of the shell's input-buffer size: by the time
 * the marker is printed, everything this op will ever need to parse has already
 * been read out of the pipe.
 *
 * THE READY MARKER IS LOAD-BEARING, not belt-and-braces. dash OVER-READS its
 * command stream: writing the command and a stdin payload back-to-back lets the
 * shell swallow the payload into its own buffer, where it is parsed as script
 * text while `head -c` gets nothing. So the marker goes out first and the
 * payload is released only when it comes back — at which point the shell has
 * finished parsing, its buffer is empty, and `head -c <n>` reads exactly the
 * payload out of the pipe. The payload is still framed by EXACT BYTE COUNT,
 * known host-side, unspoofable by content, with no delimiter anywhere.
 *
 * `< /dev/null` ON THE NO-PAYLOAD BRANCH matches the spawn path's
 * `stdin: 'ignore'` and keeps the channel's own command stream out of reach of
 * the op — an op that read it would eat the next command.
 *
 * THE TOKEN RIDES AS THE COMMAND'S ENV PREFIX, never as a channel-wide
 * variable: a prefix assignment reaches that command's whole process tree and
 * nothing else, so the channel shell's own `/proc/<pid>/environ` carries no
 * token and the unmodified `buildReapScript` kills one op without touching the
 * channel or any other op on it.
 *
 * THE SHELL'S OWN STDERR IS DISCARDED WHILE THE OP RUNS, and the op writes to
 * the real one, duplicated on fd 3 and closed again for the op itself. When an
 * op is killed, bash writes the whole command there, token and script included,
 * and the script's own "No such file or directory" would be read as the op's
 * ENOENT. The redirect is on a group INSIDE the compound command, so both end
 * markers go to the real stderr.
 *
 * AN OP IS A `script` FOR `/bin/sh -c`, OR AN `argv` that the held shell starts itself,
 * under the `LC_ALL=C` cc asks for: two program starts fewer. The program must not be a
 * builtin of the shell, which would run in it, without the token. With neither, the op
 * is the shell's own `:`, the probe's round trip.
 *
 * `steps` IS AN OP THE HELD SHELL RUNS ITSELF, and the only kind that does. That shell
 * carries no token, so no reap can end it, and a step stuck in it could go on long
 * after the op was reported failed. So it is split: `prepare` may touch nothing that
 * matters, then the shell asks with the ready marker and waits, and only the answer
 * `go` lets it run `commit`. The pool answers `no` for an op that was given up, and a
 * channel that is gone is an end of input. `finish` runs either way. The ready marker
 * is printed whatever `prepare` did, so the answer is always read and never left in the
 * channel; with the channel gone, printing it must not end the shell ahead of `finish`,
 * hence the trap. The steps leave the op's status in `cc_rc`, and start every program through
 * `start`, which gives it the token.
 *
 * @param {{nonce:string, token:string|null, script?:string|null, argv?:string[]|null, payloadBytes?:number|null,
 *   steps?:((start:(words:string[]) => string) => {prepare:string, commit:string, finish:string})|null}} o
 */
export function buildOpCommand({ nonce, token, script = null, argv = null, payloadBytes = null, steps = null }) {
  const parts = [];
  const direct = (words) => `${TOKEN_VAR}=${token} LC_ALL=C ${words.map(shellQuote).join(' ')}`;
  let op = ':';
  if (argv !== null) op = direct(argv);
  else if (script !== null) op = `${TOKEN_VAR}=${token} /bin/sh -c ${shellQuote(script)}`;
  const run = payloadBytes !== null
    ? `head -c ${payloadBytes} 2>&3 3>&- | ${op} 2>&3 3>&-`
    : `${op} < /dev/null 2>&3 3>&-`;
  if (steps !== null) {
    const { prepare, commit, finish } = steps(words => `${direct(words)} < /dev/null 3>&-`);
    parts.push(`{ ${prepare}
trap '' PIPE; printf '\\n${RDY}-${nonce}\\n'; trap - PIPE
cc_go=; read -r cc_go
if [ "$cc_go" = go ]; then ${commit}; fi
${finish}
rc=$cc_rc; } 3>&2 2>/dev/null`);
  } else {
    if (payloadBytes !== null) parts.push(`printf '\\n${RDY}-${nonce}\\n'`);
    parts.push(`{ ${run}; rc=$?; } 3>&2 2>/dev/null`);
  }
  // TWO SENTINELS, ONE PER STREAM, each printed with a leading newline so it
  // starts a line. `Scan` matches the marker without that newline, because bash
  // writes it separately and a leftover writer can land between the two. The
  // stdout one carries the exit code; the stderr one is bare.
  parts.push(`printf '\\n${END}-${nonce} %s\\n' "$rc"`);
  parts.push(`printf '\\n${END}-${nonce}\\n' >&2`);
  return `{ ${parts.join('; ')}; }\n`;
}

/**
 * Scans a stream for a needle, emitting everything before it, less one newline
 * directly in front of it, and holding back only the bytes that could still be a
 * partial match or that newline. Output is therefore STREAMED rather than
 * buffered, and memory is bounded by the needle rather than by the op's output
 * size.
 */
export class Scan {
  #needle;
  #pending = Buffer.alloc(0);
  seen = false;
  rest = Buffer.alloc(0);

  constructor(needle) { this.#needle = Buffer.from(needle, 'utf8'); }

  /** @returns {Buffer} the bytes that are definitely not part of the needle */
  push(chunk) {
    const buf = this.#pending.length === 0 ? chunk : Buffer.concat([this.#pending, chunk]);
    const i = buf.indexOf(this.#needle);
    if (i !== -1) {
      this.seen = true;
      this.rest = buf.subarray(i + this.#needle.length);
      this.#pending = Buffer.alloc(0);
      return buf.subarray(0, i > 0 && buf[i - 1] === 0x0a ? i - 1 : i);
    }
    const keep = Math.min(buf.length, this.#needle.length);
    this.#pending = buf.subarray(buf.length - keep);
    return buf.subarray(0, buf.length - keep);
  }
}

/** A fixed-bucket latency histogram; see `LATENCY_BUCKETS_MS`. */
class Histogram {
  #counts = new Array(LATENCY_BUCKETS_MS.length).fill(0);
  #total = 0;
  max = 0;

  add(ms) {
    const v = Math.max(0, ms);
    this.#counts[LATENCY_BUCKETS_MS.findIndex(b => v <= b)] += 1;
    this.#total += 1;
    if (v > this.max) this.max = v;
  }

  /** The upper bound of the bucket holding the p-th sample; 0 with no samples. */
  percentile(p) {
    if (this.#total === 0) return 0;
    const rank = Math.ceil(p * this.#total);
    let seen = 0;
    for (let i = 0; i < this.#counts.length; i++) {
      seen += this.#counts[i];
      if (seen >= rank) return LATENCY_BUCKETS_MS[i];
    }
    return Infinity;
  }
}

const isIdle = (c) => c.ready && !c.busy && !c.dead;

// A BUCKET IS ONE ARGV, ENVIRONMENT AND STDIN HEAD. The environment carries a
// password: ops of a changed credential never wait on, or ride, a login made with
// the old one. The head can carry the whole command, `CC_REMOTE` included, behind an
// argv every card on that login shares. Hashed, so no password is kept in clear.
const bucketKey = (plan) => createHash('sha256')
  .update(JSON.stringify([plan.file, plan.args, plan.env ?? null, plan.stdinHead?.toString('base64') ?? null])).digest('hex');

export class ChannelPool {
  #transport;
  #idleMs;
  #maxPerTarget;
  #enabled;
  #waitMs;
  #lingerMs;
  #backoff;
  #probeAfterMs;
  #probeMs;
  #now;
  #buckets = new Map();
  // Clients still in their handshake, in no bucket yet: `close()` kills them too.
  #opening = new Set();
  // A `login` → when its hold ends. Outside the buckets, which come and go.
  #holds = new Map();
  // The logins with an open in flight, for a plan with `serialOpen`: buckets of
  // one login share it, so it is refused once whichever of them asked. They take
  // it in turns, numbered as they are taken (`#passTurn`).
  #logins = new Set();
  #turns = 0;
  // A bucket's key → its consecutive failed opens and when the next may be tried.
  // Outside the buckets, so an empty one can go, with its plan, during a backoff.
  #backoffs = new Map();
  // Aborted at `close()`: whatever a plan's `openFailed` started dies with it.
  #closing = new AbortController();
  #closed = false;
  #n = {
    admitted: 0, carried: 0, channels: 0, released: 0, waited: 0, expired: 0,
    withdrawn: 0, openFailed: 0, idleClosed: 0, peak: 0,
  };
  #wait = new Histogram();
  #op = new Histogram();

  constructor({
    transport, idleMs = CHANNEL_IDLE_MS,
    maxPerTarget = CHANNEL_CAP.default, enabled = true,
    waitMs = CHANNEL_WAIT_MS, lingerMs = CHANNEL_LINGER_MS,
    backoff = CHANNEL_OPEN_BACKOFF, now = Date.now,
    probeAfterMs = CHANNEL_PROBE_AFTER_MS, probeMs = CHANNEL_PROBE_MS,
  }) {
    this.#transport = transport;
    this.#idleMs = idleMs;
    this.#maxPerTarget = maxPerTarget;
    this.#enabled = enabled === true && typeof transport?.channelPlan === 'function';
    this.#waitMs = waitMs;
    this.#lingerMs = lingerMs;
    this.#backoff = backoff;
    this.#probeAfterMs = probeAfterMs;
    this.#probeMs = probeMs;
    this.#now = now;
  }

  /**
   * The census counters. `docs/architecture.md` → "The channel census line"
   * defines every field. Carried ops are counted at dispatch, so
   * `admitted = carried + released + expired + withdrawn + queued` at any
   * instant while the pool is open; `close()` rejects its waiters uncounted.
   */
  stats() {
    let live = 0;
    let queued = 0;
    for (const b of this.#buckets.values()) { live += b.channels.length; queued += b.waiters.length; }
    return {
      ...this.#n,
      live,
      queued,
      buckets: this.#buckets.size,
      holds: this.#holds.size,
      waitP50Ms: this.#wait.percentile(0.5),
      waitP95Ms: this.#wait.percentile(0.95),
      waitMaxMs: this.#wait.max,
      opP50Ms: this.#op.percentile(0.5),
      opP95Ms: this.#op.percentile(0.95),
    };
  }

  /**
   * Run one op on a channel of this op's bucket.
   *
   * ANSWERS ONE OF THREE THINGS:
   *   - `null`, synchronously: the pool does not apply (off, closed, no plan), or
   *     the bucket has no live channel, no open in flight and is backing off —
   *     the target is presumed down, so take your own exec now, with no
   *     handshake exec on top;
   *   - a promise of the result, when the op was carried;
   *   - a promise of `null` ("released"): the pool could not serve this op, so
   *     take your own exec now. That keeps the transport's classified error
   *     (`classifyFailure` → `ENOREMOTE`) for a down target.
   *
   * AN OP THAT FINDS EVERY CHANNEL BUSY WAITS in its bucket's FIFO, never forks:
   * an unbounded fork per op under a burst is the host-load hazard this queue
   * exists to remove. A wait is bounded by `waitMs` and fails `ETIMEDOUT`;
   * aborting `signal` while queued WITHDRAWS the op (rejects with `notStarted`),
   * so a command cc abandoned can never run later. Once dispatched — the only
   * way out of the queue onto a channel — `signal` orphans the op as before,
   * and the watchdog, `ETRANSPORT` on death and never-retried all apply.
   *
   * `onDispatch()` is called synchronously when the op is written to a channel.
 *
 * `onLost()` is called once if the channel dies with this op unfinished, so the
 * op may still be running on the far side: its owner reaps it. Not at
 * `close()`, where the launcher has already reaped every op it holds.
   *
   * The op is `script`, `argv` or `steps` (`buildOpCommand`). One of `steps` that is
   * aborted before its commit changes nothing.
   *
   * `loginShell` is this remote's stored fact, for `channelPlan`.
   *
   * `maxChannels` IS THIS REMOTE'S CAP, read off its record on every request
   * frame, so a change applies from the next op with no relaunch. Sanitised by
   * `channelCapOf`; the constructor's `maxPerTarget` is the fallback.
   *
   * @returns {Promise<{code:number, stdout:Buffer, stderr:string, unsent?:true}|null>|null}
   *   `unsent`: the op never left, and `code` and `stderr` are the failed client's.
   */
  tryRun({
    config, remoteId = null, script = null, argv = null, steps = null, stdinData = null, token,
    signal = null, collect = true, onStdout = null, onStderr = null, maxChannels = undefined,
    onDispatch = null, onLost = null, loginShell = undefined,
  }) {
    if (!this.#enabled || this.#closed) return null;
    let plan;
    try { plan = this.#transport.channelPlan(config ?? {}, { remoteId, loginShell }); }
    catch { return null; }
    if (!plan) return null;
    // A larger payload than the channel can carry takes its own exec.
    if (stdinData && stdinData.length > (plan.maxPayloadBytes ?? Infinity)) return null;
    this.#n.admitted += 1;
    const startedAt = this.#now();
    const opts = { script, argv, steps, stdinData, token, signal, collect, onStdout, onStderr, onDispatch, onLost };

    const cap = channelCapOf(maxChannels, this.#maxPerTarget);
    const bucket = this.#bucketFor(plan);
    bucket.cap = cap;
    this.#trim(bucket);
    // THE FIRST fresh idle channel in array order, always: the hot set stays
    // compact, so a surplus channel ages out under steady load.
    const ch = this.#fresh(bucket);
    if (ch) return this.#carry(ch, opts, startedAt);
    if (bucket.channels.length === 0 && bucket.opening === 0
      && (this.#backingOff(bucket) || this.#held(bucket))) {
      this.#sweep(bucket);
      this.#n.released += 1;
      return null;
    }
    return this.#enqueue(bucket, opts, startedAt);
  }

  /**
   * Close every channel and reject every waiter. Called from
   * `Session.shutdown()` inside its existing reap deadline.
   *
   * THE CHANNEL NEEDS NO REAP TOKEN OF ITS OWN, and that is measured rather than
   * assumed: a shell blocked on a `docker exec`'s stdin dies with its host
   * client (unlike a RUNNING command, which is why the per-op relay exists), and
   * closing stdin ends it cleanly. In-flight channel OPS are already covered by
   * `#fileOps`/`#execs` reaping, by their own per-op tokens.
   */
  close() {
    this.#closed = true;
    this.#closing.abort();
    for (const bucket of this.#buckets.values()) {
      for (const w of bucket.waiters.splice(0)) {
        this.#unhook(w);
        w.reject(new ProtocolError('ETRANSPORT', 'the launcher is shutting down'));
      }
      for (const ch of [...bucket.channels]) this.#kill(ch, 'the launcher is shutting down');
    }
    for (const ch of [...this.#opening]) this.#kill(ch, 'the launcher is shutting down');
    this.#buckets.clear();
  }

  #bucketFor(plan) {
    // THE KEY IS THE PLAN'S OWN — which for docker is (container, user,
    // remoteId), since the rest is invariant across every candidate op. No
    // separate key derivation to keep in step with the plan.
    const key = bucketKey(plan);
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      bucket = {
        key, plan, login: plan.login ?? key,
        cap: this.#maxPerTarget, channels: [], opening: 0, waiters: [], turn: 0,
      };
      this.#buckets.set(key, bucket);
    }
    return bucket;
  }

  // A BUCKET OF NO FURTHER USE IS DROPPED, and its plan with it, which carries a
  // password: what must outlive it is in `#holds` and `#backoffs`.
  #sweep(bucket) {
    if (bucket.channels.length > 0 || bucket.opening > 0 || bucket.waiters.length > 0) return;
    if (this.#buckets.get(bucket.key) === bucket) this.#buckets.delete(bucket.key);
  }

  // The one way an op reaches a channel, from `tryRun` or from the queue.
  #carry(ch, opts, startedAt) {
    this.#n.carried += 1;
    if (ch.lingerTimer) { clearTimeout(ch.lingerTimer); ch.lingerTimer = null; }
    const run = this.#dispatch(ch, opts);
    opts.onDispatch?.();
    const done = () => this.#op.add(this.#now() - startedAt);
    run.then(done, done);
    return run;
  }

  #stale(ch) {
    return ch.bucket.plan.probeIdle === true && this.#now() - ch.idleSince >= this.#probeAfterMs;
  }

  // The channel an op may be handed at once, if any.
  #fresh(bucket) {
    return bucket.channels.find(c => isIdle(c) && !this.#stale(c));
  }

  // The channel is BUSY while it is probed, so nothing is handed to it, and it
  // goes on to the head waiter when it answers. Not a carried op.
  async #probe(ch) {
    if (ch.lingerTimer) { clearTimeout(ch.lingerTimer); ch.lingerTimer = null; }
    ch.probing = true;
    try { await this.#dispatch(ch, { script: null, token: null, collect: false, idleMs: this.#probeMs }); }
    catch { /* unanswered: the watchdog has already closed the channel */ }
  }

  #enqueue(bucket, opts, startedAt) {
    return new Promise((resolve, reject) => {
      const w = { resolve, reject, opts, startedAt, enqueuedAt: this.#now(), waitTimer: null, onAbort: null };
      if (opts.signal?.aborted) { this.#withdraw(bucket, w, false); return; }
      bucket.waiters.push(w);
      w.waitTimer = setTimeout(() => this.#expire(bucket, w), this.#waitMs);
      w.waitTimer.unref?.();
      if (opts.signal) {
        w.onAbort = () => this.#withdraw(bucket, w);
        opts.signal.addEventListener('abort', w.onAbort, { once: true });
      }
      // Before growing: it starts the probes, which `#grow` counts.
      this.#serve(bucket);
      this.#grow(bucket);
    });
  }

  #unhook(w) {
    if (w.waitTimer) { clearTimeout(w.waitTimer); w.waitTimer = null; }
    if (w.onAbort) { w.opts.signal.removeEventListener('abort', w.onAbort); w.onAbort = null; }
  }

  #dequeue(bucket, w) {
    const i = bucket.waiters.indexOf(w);
    if (i === -1) return false;
    bucket.waiters.splice(i, 1);
    this.#unhook(w);
    return true;
  }

  // NO FS ERRNO TOKEN IN THE MESSAGE: cc re-parses refusal text for one
  // (.wiki/gotchas/refusal-message-errno-tokens.md). `ETIMEDOUT` because cc's
  // protocol defines it as "a bounded wait elapsed"; `ETRANSPORT` would claim
  // the connection is gone, which is false.
  #expire(bucket, w) {
    if (!this.#dequeue(bucket, w)) return;
    this.#n.expired += 1;
    w.reject(new ProtocolError('ETIMEDOUT', `no held-open channel to this remote came free within`
      + ` ${this.#waitMs}ms (cap ${bucket.cap}, all busy); the operation did not run`));
    this.#sweep(bucket);
  }

  #withdraw(bucket, w, queued = true) {
    if (queued && !this.#dequeue(bucket, w)) return;
    this.#n.withdrawn += 1;
    w.reject(Object.assign(new Error('operation was closed by the client'), { notStarted: true }));
    this.#sweep(bucket);
  }

  // THE POOL CANNOT SERVE THIS BUCKET: no live channel and no open in flight.
  // Every waiter takes its own exec, whose failure the transport classifies. A
  // bucket only waiting for its turn at a login is not stranded.
  #releaseIfStranded(bucket) {
    if (bucket.channels.length > 0 || bucket.opening > 0) return;
    if (this.#waitsItsTurn(bucket) && !this.#backingOff(bucket) && !this.#held(bucket)) return;
    for (const w of bucket.waiters.splice(0)) {
      this.#unhook(w);
      this.#n.released += 1;
      w.resolve(null);
    }
    this.#sweep(bucket);
  }

  // HANDOFF, synchronous: while a waiter and a fresh idle channel both exist,
  // the head waiter takes the channel; with only stale ones, all are probed. So
  // an idle channel never coexists with a non-empty queue. Over-cap idle channels
  // are retired first, so a lowered cap is never handed past.
  #serve(bucket) {
    this.#trim(bucket);
    while (bucket.waiters.length > 0) {
      const ch = this.#fresh(bucket);
      if (!ch) {
        // Found again each time: a probe that cannot be written closes its
        // channel, and that may have probed others already.
        let stale;
        while ((stale = bucket.channels.find(isIdle))) void this.#probe(stale);
        return;
      }
      const w = bucket.waiters.shift();
      this.#unhook(w);
      this.#n.waited += 1;
      this.#wait.add(this.#now() - w.enqueuedAt);
      this.#carry(ch, w.opts, w.startedAt).then(w.resolve, w.reject);
    }
  }

  // A channel just went idle (or opened): hand it on, else start its linger.
  #idle(ch) {
    if (ch.dead || !ch.ready) return;
    this.#serve(ch.bucket);
    if (!isIdle(ch) || ch.lingerTimer) return;
    ch.lingerTimer = setTimeout(() => {
      ch.lingerTimer = null;
      this.#kill(ch, `idle for ${this.#lingerMs}ms`);
      this.#n.idleClosed += 1;
    }, this.#lingerMs);
    ch.lingerTimer.unref?.();
  }

  #held(bucket) {
    return this.#now() < (this.#holds.get(bucket.login) ?? 0);
  }

  #hold(login) {
    for (const [other, until] of this.#holds) if (this.#now() >= until) this.#holds.delete(other);
    this.#holds.set(login, this.#now() + CHANNEL_AUTH_HOLD_MS);
  }

  #backingOff(bucket) {
    return this.#now() < (this.#backoffs.get(bucket.key)?.until ?? 0);
  }

  #backOff(key) {
    const { firstMs, maxMs } = this.#backoff;
    // A count left alone for longer than the longest wait is forgotten.
    for (const [other, b] of this.#backoffs) if (this.#now() >= b.until + maxMs) this.#backoffs.delete(other);
    const failures = (this.#backoffs.get(key)?.failures ?? 0) + 1;
    this.#backoffs.set(key, { failures, until: this.#now() + Math.min(firstMs * 2 ** (failures - 1), maxMs) });
  }

  #waitsItsTurn(bucket) {
    return bucket.plan.serialOpen === true && this.#logins.has(bucket.login);
  }

  // DEMAND-DRIVEN: one open per unserved waiter, up to the cap — but while the
  // bucket is UNPROVEN (no live channel) only one at a time, so a dead target
  // costs one failed exec rather than `cap` of them, and ALWAYS one at a time
  // per login for a plan with `serialOpen`, so a login that does not work is
  // refused once. Host processes stay bounded by the cap either way. Nothing opens while
  // the bucket backs off or its login is held.
  #grow(bucket) {
    if (this.#closed || this.#backingOff(bucket) || this.#held(bucket)) return;
    const limit = bucket.channels.length === 0 || bucket.plan.serialOpen
      ? 1 : bucket.cap - bucket.channels.length;
    // A channel being probed will take a waiter, so it asks for no open.
    const probing = bucket.channels.filter(c => c.probing).length;
    while (!this.#waitsItsTurn(bucket)
      && bucket.opening < Math.min(bucket.waiters.length - probing, limit)
      && bucket.channels.length + bucket.opening < bucket.cap) {
      bucket.opening += 1;
      const serial = bucket.plan.serialOpen === true;
      if (serial) {
        this.#logins.add(bucket.login);
        bucket.turn = ++this.#turns;
      }
      void this.#open(bucket).then(({ ch, failure }) => {
        bucket.opening -= 1;
        // The login is still this bucket's here, so what follows an open cannot
        // take it again ahead of the others.
        if (ch) this.#opened(bucket, ch);
        else this.#openFailed(bucket, failure);
        if (!serial) return;
        this.#logins.delete(bucket.login);
        this.#passTurn(bucket, failure);
      });
    }
  }

  // AFTER AN OPEN OF A LOGIN, what it learnt is its other buckets' too, and else
  // the login passes on: first to those with no channel at all, then to the one
  // longest since its turn, and last back to the one that just had it. So no op
  // waits on a card that is growing past its first channel.
  #passTurn(done, failure) {
    const others = [...this.#buckets.values()]
      .filter(b => b !== done && b.login === done.login && b.waiters.length > 0)
      .sort((a, b) => (a.channels.length > 0) - (b.channels.length > 0) || a.turn - b.turn);
    for (const bucket of others) {
      if (failure?.final && bucket.channels.length === 0) {
        this.#answer(bucket, failure);
        continue;
      }
      this.#grow(bucket);
      if (failure?.hold) this.#releaseIfStranded(bucket);
    }
    this.#grow(done);
  }

  #opened(bucket, ch) {
    this.#backoffs.delete(bucket.key);
    ch.ready = true;
    ch.idleSince = this.#now();
    bucket.channels.push(ch);
    this.#n.channels += 1;
    let live = 0;
    for (const b of this.#buckets.values()) live += b.channels.length;
    if (live > this.#n.peak) this.#n.peak = live;
    this.#idle(ch);
    this.#grow(bucket);
  }

  // `failure` is what the plan's `openFailed` made of it, with the client's exit
  // status and stderr; absent for a failure the plan says nothing about.
  #openFailed(bucket, failure) {
    this.#n.openFailed += 1;
    if (failure?.hold) {
      // The hold stands in for the backoff.
      this.#hold(bucket.login);
      this.#backoffs.delete(bucket.key);
    } else {
      this.#backOff(bucket.key);
    }
    if (failure?.final && bucket.channels.length === 0 && bucket.opening === 0) this.#answer(bucket, failure);
    else this.#releaseIfStranded(bucket);
    // With no waiter left to release, as after a cancelled op.
    this.#sweep(bucket);
  }

  // THE OPEN'S FAILURE IS EVERY WAITER'S ANSWER, marked `unsent`, so its caller
  // classifies it as it does an exec that could not dial and nobody logs in again to
  // learn the same thing.
  #answer(bucket, { code, stderr }) {
    for (const w of bucket.waiters.splice(0)) {
      this.#unhook(w);
      this.#n.released += 1;
      w.resolve({ code, stdout: Buffer.alloc(0), stderr: stderr.toString('utf8'), unsent: true });
    }
    this.#sweep(bucket);
  }

  // A LOWERED CAP RETIRES IDLE CHANNELS ABOVE IT, on the remote's next op or the
  // next handoff. A BUSY channel is never touched: its op finishes, and the
  // handoff after it retires the channel if the bucket is still over the cap.
  #trim(bucket) {
    while (bucket.channels.length > bucket.cap) {
      const idle = bucket.channels.find(isIdle);
      if (!idle) return;
      this.#kill(idle, "the remote's channel cap was lowered");
    }
  }

  /** @returns {Promise<{ch?:object, failure?:object|null}>} the proved-alive channel, or why there is none */
  async #open(bucket) {
    const { plan } = bucket;
    let proc;
    try {
      proc = spawn(plan.file, plan.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: plan.env ?? undefined,
      });
    } catch { return {}; }
    const ch = {
      proc, bucket, ready: false, busy: false, dead: false, op: null, timer: null, lingerTimer: null,
      // When it last went idle, and whether it is answering the probe now.
      idleSince: 0, probing: false,
    };
    this.#opening.add(ch);
    let exit = null;
    const said = [];
    let saidBytes = 0;
    proc.stdin.on('error', () => { /* a dead far side is reported by the op, not here */ });
    // Ahead of the handshake below, so of everything else the far side reads.
    if (plan.stdinHead) proc.stdin.write(plan.stdinHead);
    proc.stdout.on('data', b => this.#onData(ch, 'out', b));
    proc.stderr.on('data', (b) => {
      if (!ch.ready && saidBytes < OPEN_STDERR_BYTES) { said.push(b); saidBytes += b.length; }
      this.#onData(ch, 'err', b);
    });
    proc.on('error', e => this.#kill(ch, `the channel could not be started: ${e?.message ?? e}`));
    proc.on('close', (code) => { exit = code; this.#kill(ch, 'the channel ended'); });

    // A HANDSHAKE BEFORE THE CHANNEL IS OFFERED, so "ready" means "proved
    // alive". Without it, a channel against a stopped container would be handed
    // an op that then failed `ETRANSPORT` — losing `classifyFailure`'s
    // operator-facing `ENOREMOTE` message, which is the answer that actually
    // tells someone what to do.
    let proved = false;
    try {
      const res = await this.#dispatch(ch, {
        script: ':', token: randomBytes(12).toString('hex'), collect: false,
      });
      proved = res.code === 0;
      if (!proved) this.#kill(ch, `the channel answered ${res.code} to its handshake`);
    } catch { /* the channel is already down */ }
    this.#opening.delete(ch);
    if (proved && !ch.dead && !this.#closed) return { ch };
    this.#kill(ch, 'the channel was not opened');
    // A client that ended by itself says why; one we killed says nothing.
    if (this.#closed || exit === null || !plan.openFailed) return {};
    const stderr = Buffer.concat(said);
    const verdict = await plan.openFailed({
      code: exit, stderr: stderr.toString('utf8'), signal: this.#closing.signal,
    });
    return { failure: verdict ? { ...verdict, code: exit, stderr } : null };
  }

  #dispatch(ch, {
    script = null, argv = null, steps = null, stdinData = null, token, signal = null, collect = true,
    onStdout = null, onStderr = null, onLost = null, idleMs = this.#idleMs,
  }) {
    const nonce = makeNonce();
    return new Promise((resolve, reject) => {
      const op = {
        nonce,
        collect,
        onStdout,
        onStderr,
        onLost,
        idleMs,
        out: new Scan(`${END}-${nonce} `),
        err: new Scan(`${END}-${nonce}\n`),
        rdy: stdinData || steps ? new Scan(`${RDY}-${nonce}\n`) : null,
        stdinData,
        commits: steps !== null,
        outChunks: [],
        errChunks: [],
        rcBuf: Buffer.alloc(0),
        code: null,
        settled: false,
        // ORPHANED: the caller has gone (a `close`, a `signal`, a timeout) but
        // the far side has not. The channel stays BUSY until the op's sentinel
        // arrives, because the caller leaving does not end the op — the reap
        // relay is what kills it, and the idle watchdog is what bounds the wait.
        // How it ended then decides whether the channel is kept.
        orphaned: false,
        resolve,
        reject,
        onAbort: null,
      };
      ch.busy = true;
      ch.op = op;
      if (signal) {
        // `makeRunner` already refuses an ALREADY-aborted signal before it gets
        // here, so this only ever fires for an abort that arrives mid-op.
        op.onAbort = () => {
          if (op.settled || op.orphaned) return;
          op.orphaned = true;
          reject(new Error('operation was closed by the client'));
        };
        signal.addEventListener('abort', op.onAbort, { once: true });
        op.signal = signal;
      }
      this.#arm(ch);
      try {
        ch.proc.stdin.write(buildOpCommand({
          nonce, token, script, argv, steps, payloadBytes: stdinData ? stdinData.length : null,
        }));
      } catch (e) {
        this.#kill(ch, `the channel could not be written to: ${e?.message ?? e}`);
      }
    });
  }

  // ONE TIMER PER DISPATCHED OP, reset on every byte received on either of its
  // streams. It subsumes the post-reap settle: after a reap no further bytes
  // arrive, so the same watchdog reclaims the channel — which is why there is
  // one constant here and not two.
  #arm(ch) {
    if (ch.timer) clearTimeout(ch.timer);
    const { idleMs } = ch.op;
    ch.timer = setTimeout(() => {
      this.#kill(ch, `no output for ${idleMs}ms — the channel is idle and presumed desynced`);
    }, idleMs);
    ch.timer.unref?.();
  }

  #onData(ch, stream, chunk) {
    if (ch.op) this.#arm(ch);
    const op = ch.op;
    if (!op) return;
    if (stream === 'out') this.#feedOut(ch, op, chunk);
    else this.#feedErr(ch, op, chunk);
  }

  /**
   * Hand the payload to the channel a pipe buffer at a time, RE-ARMING THE
   * WATCHDOG on every accepted chunk and on every drain.
   *
   * THE WATCHDOG WOULD OTHERWISE BE STRUCTURALLY BLIND TO THIS PHASE. Between
   * the ready marker and its completion line a successful `writeFile` emits ZERO
   * bytes on either stream by construction — the whole transfer is on stdin — so
   * an output-only timer measures the far side's *silence* while it is in fact reading as fast
   * as it can. On a slower daemon than the one `CHANNEL_IDLE_MS` was measured
   * against, a large write would then be killed mid-`base64 -d`, and for an
   * `exclusive` write that can leave a PARTIAL NEW FILE: worse than a spurious
   * failure. Backpressure from the far side is the progress signal, so it is the
   * one this reads.
   */
  #releasePayload(ch, op) {
    let at = 0;
    const pump = () => {
      if (ch.dead || ch.op !== op || op.settled) return;
      if (at >= op.stdinData.length) return;
      const end = Math.min(at + PAYLOAD_CHUNK_BYTES, op.stdinData.length);
      const chunk = op.stdinData.subarray(at, end);
      at = end;
      try {
        // ONE CHUNK IN FLIGHT AT A TIME, and the WRITE CALLBACK — not `drain` —
        // is the progress signal. `drain` fires when node's own buffer falls
        // below its high-water mark, which for a payload node has already
        // accepted whole is once, near the end; the per-chunk callback fires
        // when THAT chunk reached the far side's pipe, which is exactly the far
        // side reading. Queuing the next chunk only from the callback is also
        // what makes backpressure fall out rather than be handled.
        ch.proc.stdin.write(chunk, (err) => {
          if (err || ch.dead || ch.op !== op || op.settled) return;
          this.#arm(ch);
          pump();
        });
      } catch (e) {
        this.#kill(ch, `the payload could not be written: ${e?.message ?? e}`);
      }
    };
    pump();
  }

  // THE COMMIT: the far side has prepared and waits. Nothing it did so far counts, so
  // an op whose caller has gone is told to undo it.
  #decide(ch, op) {
    try { ch.proc.stdin.write(op.orphaned ? 'no\n' : 'go\n'); }
    catch (e) { this.#kill(ch, `the channel could not be written to: ${e?.message ?? e}`); }
  }

  #feedOut(ch, op, chunk) {
    let c = chunk;
    if (op.rdy && !op.rdy.seen) {
      op.rdy.push(c);
      if (!op.rdy.seen) return;
      c = op.rdy.rest;
      // THE HANDSHAKE'S SECOND HALF: the shell has parsed the whole command and
      // its input buffer is empty, so the bytes written now are the ones
      // `head -c <n>` will read.
      if (op.commits) this.#decide(ch, op);
      else this.#releasePayload(ch, op);
    }
    if (!op.out.seen) {
      const emit = op.out.push(c);
      if (emit.length > 0) {
        op.onStdout?.(emit);
        if (op.collect) op.outChunks.push(emit);
      }
      if (!op.out.seen) return;
      c = op.out.rest;
    }
    // Everything after the stdout sentinel is the exit code and its newline;
    // what follows those is a leftover writer's, and is not kept. With the code
    // read, only the stderr sentinel is awaited: parsing again would let those
    // bytes replace it.
    if (op.code !== null) return;
    op.rcBuf = op.rcBuf.length === 0 ? c : Buffer.concat([op.rcBuf, c]);
    const nl = op.rcBuf.indexOf(0x0a);
    if (nl === -1) return;
    const parsed = Number.parseInt(op.rcBuf.subarray(0, nl).toString('utf8').trim(), 10);
    op.code = Number.isFinite(parsed) ? parsed : 1;
    this.#maybeSettle(ch, op);
  }

  #feedErr(ch, op, chunk) {
    if (op.err.seen) return;
    const emit = op.err.push(chunk);
    if (emit.length > 0) {
      op.onStderr?.(emit);
      if (op.collect) op.errChunks.push(emit);
    }
    if (op.err.seen) this.#maybeSettle(ch, op);
  }

  // THE AND OF BOTH STREAMS, plus the exit code the stdout sentinel carries.
  // Settling on one stream alone would truncate whichever was still arriving.
  #maybeSettle(ch, op) {
    if (op.settled) return;
    if (!op.out.seen || !op.err.seen || op.code === null) return;
    op.settled = true;
    if (op.signal && op.onAbort) op.signal.removeEventListener('abort', op.onAbort);
    if (ch.timer) { clearTimeout(ch.timer); ch.timer = null; }
    ch.busy = false;
    ch.op = null;
    ch.probing = false;
    ch.idleSince = this.#now();
    if (!op.orphaned) {
      op.resolve({
        code: op.code,
        stdout: Buffer.concat(op.outChunks),
        stderr: Buffer.concat(op.errChunks).toString('utf8'),
      });
    }
    // A FAILED PAYLOAD OP MAY HAVE LEFT ITS PAYLOAD IN THE CHANNEL'S STDIN, so
    // the channel is retired rather than returned to the pool.
    //
    // The ready marker guarantees the payload is IN the pipe; nothing guarantees
    // the op CONSUMES it. Every refusal `buildWriteScript` can produce — the
    // documented-common `EEXIST` pre-check, the `set -C` noclobber failure,
    // `ENOTDIR`/`ENOENT`/`EISDIR`/`EACCES`, and `ENOSPC` mid-decode — that
    // happens before or inside `base64 -d` leaves `head` to die of EPIPE with
    // the remainder still unread. Those bytes sit in the CHANNEL's stdin, where the
    // shell reads them as script text and fuses them with the next op's command:
    // the op that caused it reports correctly and an unrelated op later dies.
    //
    // A SUCCESSFUL PAYLOAD OP PROVABLY DRAINED — `base64 -d` reads to EOF — so
    // exit 0 is the whole condition, and no threshold is involved: how much
    // `head` had pumped before the EPIPE is not something this side can know.
    // Retiring costs one lazy reopen, which is already the status quo for a
    // channel death. An op of `steps` has no payload: it always reads the one line
    // it is sent.
    //
    // AN OP THAT ENDED BY SIGNAL MAY HAVE LEFT A WRITER BEHIND. The reap kills
    // from one snapshot of `/proc`, so a child of the op can outlive its shell
    // and write into the NEXT op's output. A status below `SIGNAL_EXIT_BASE`
    // means the op's shell ended by itself, after waiting for its foreground
    // commands (docs/architecture.md → "The held-open channel" has what each
    // script guarantees past that).
    if (op.code >= SIGNAL_EXIT_BASE || (op.code !== 0 && op.stdinData)) {
      this.#kill(ch, op.code >= SIGNAL_EXIT_BASE
        ? `an op ended by signal (exit ${op.code}) and may have left a writer behind`
        : `a stdin payload op exited ${op.code} and may not have drained its payload`);
      return;
    }
    // HANDOFF AFTER THE RETIREMENT DECISION, so a retired channel is never
    // handed on.
    this.#idle(ch);
  }

  // A DEAD CHANNEL IS NOT OFFERED AGAIN, and its in-flight op is NEVER RETRIED —
  // for any op kind. That is the strongest reading of the failure asymmetry and
  // it needs no per-op mutating/idempotent table: a retried exclusive create
  // whose first attempt LANDED would answer `EEXIST` and report a failure that
  // actually succeeded.
  //
  // `ETRANSPORT` is what keeps it out of cc's errno classifier: `#derive` reads
  // it through `spawnErrorCode` and throws `SystemError('ETRANSPORT')` rather
  // than matching the message for an errno.
  //
  // QUEUED WAITERS ARE UNTOUCHED by a death — nothing of theirs was dispatched —
  // and a replacement is opened for them, subject to backoff; with none possible
  // they are released to their own exec.
  #kill(ch, why) {
    if (ch.dead) return;
    ch.dead = true;
    if (ch.timer) { clearTimeout(ch.timer); ch.timer = null; }
    if (ch.lingerTimer) { clearTimeout(ch.lingerTimer); ch.lingerTimer = null; }
    const i = ch.bucket.channels.indexOf(ch);
    if (i !== -1) ch.bucket.channels.splice(i, 1);
    const op = ch.op;
    ch.op = null;
    ch.busy = false;
    if (op && !op.settled) {
      op.settled = true;
      if (op.signal && op.onAbort) op.signal.removeEventListener('abort', op.onAbort);
      if (!op.orphaned) op.reject(new ProtocolError('ETRANSPORT', `the held-open channel failed: ${why}`));
      // A far side does not end a running command because its client has gone.
      if (!this.#closed) op.onLost?.();
    }
    try { ch.proc.stdin.end(); } catch { /* already gone */ }
    try { ch.proc.kill('SIGKILL'); } catch { /* already gone */ }
    // Only a REGISTERED channel's death changes what the bucket can serve; a
    // channel still in its handshake is accounted for by its open's outcome.
    if (i !== -1 && ch.bucket.waiters.length > 0) {
      this.#serve(ch.bucket);
      this.#grow(ch.bucket);
      this.#releaseIfStranded(ch.bucket);
    }
    if (i !== -1) this.#sweep(ch.bucket);
  }
}

/**
 * The pool for this launcher, or `null` when there is none to build — the kind
 * offers no `channelPlan`, or the operator switched it off.
 *
 * ONE POOL PER LAUNCHER PROCESS, built in main.mjs and handed to `Session`.
 * `src/baseline.mjs` passes none: its probe is one-off, runs in the backend, and
 * has no shutdown path to close a channel on.
 */
export function createChannelPool(transport, { env = process.env, idleMs } = {}) {
  if (typeof transport?.channelPlan !== 'function') return null;
  if (!channelEnabled(env)) return null;
  return new ChannelPool({ transport, ...(idleMs === undefined ? {} : { idleMs }) });
}
