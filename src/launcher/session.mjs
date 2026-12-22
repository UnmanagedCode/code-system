// THE FRAME LOOP: the whole of the System protocol, once, for every kind.
//
// It owns ids, routing, chunking, error codes, timeouts and shutdown. A
// Transport (src/launcher/kinds/) owns only "how do I reach this target", and
// its spawnPlan is a pure function this module spawns — which is what makes
// `host` passing cc's conformance suite a statement about the core that every
// kind inherits.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  CHUNK_BYTES, DEFAULT_KILL_GRACE_MS, MAX_FILE_BYTES, PROTOCOL_VERSION,
  REQUEST_FRAMES, classifySpawnError,
} from './protocol.mjs';
import { admits, derivedCommand } from './admission.mjs';
import { Completion, unsent, verdict } from './completion.mjs';
import { makeNonce, readFileOp, shellQuote, writeFileOp } from './fileops.mjs';
import { feedStdin, makeRunner, stdinFor } from './run.mjs';
import { isWindows } from './hostos.mjs';
import { Terminals } from './terminal.mjs';
import { withinRoot } from './remotes.mjs';
import { completeRootListing } from './rootlisting.mjs';
import { NOT_GIT_BASH, shortRead, shortWrite } from './fileforms.mjs';
import { shortReadDirs, shortRootReadDir } from './listingforms.mjs';

// THE ONE CWD A FENCE MUST NOT REFUSE, and it is cc's placeholder, not a
// location: every derived operation (`stat`, `readDir`, `realpath`, `mkdir`,
// `removeTree`, `unlink`, `chmod`) runs at `/` and carries its real target in
// argv. A provider that fenced it would refuse EVERY derivation while `exec`
// and the two file primitives kept working — which reads as cc being broken
// rather than as a fence doing its job (systems-protocol.md §7, "Every derivation is sent with cwd: '/'").
const PLACEHOLDER_CWD = '/';

// Reaping must finish inside cc's own window: cc closes our stdin and SIGKILLs
// us after `DEFAULT_SHUTDOWN_GRACE_MS` = 2000 (code-conductor
// src/systems/providerConnection.ts, :75 at the pin). Past that we are killed
// mid-reap and the orphans survive anyway.
export const REAP_DEADLINE_MS = 1500;

// How much of each stream is retained for `classifyFailure`. The transport
// diagnostics it reads are a single short line arriving before anything else —
// or, for a transport that can fail MID-COMMAND (`agent`), the last line, which
// is why stderr also keeps a bounded TAIL of the same size.
const HEAD_BYTES = 512;

const tailOf = (prev, b) => (prev + b.toString('utf8')).slice(-HEAD_BYTES);

// THE TWO DIAGNOSTIC LINES A BOUND RUN READS BACK, and the only reason they are
// constants: `tests/conformance-docker.mjs` matches on them to turn admission
// drift into a red run, and it must match the text this file writes rather than
// a copy of it.
export const ADMISSION_DRIFT_WARNING =
  'a derivation-shaped exec matched no admission row and took the per-op spawn path';
export const CHANNEL_CENSUS_PREFIX = 'channel carried';

// How often the periodic census line may go out. One a minute is fine enough to
// watch a burst and coarse enough to be noise-free; a line is written only when
// the counters changed since the last one, so an idle launcher writes nothing.
export const CHANNEL_CENSUS_INTERVAL_MS = 60_000;

/**
 * THE CENSUS LINE, the one place it is composed. `phase` is `interim` (the
 * periodic line) or `final` (the shutdown line). The format is documented in
 * docs/architecture.md → "The channel census line", and read back by
 * tests/launcherDiagnostics.mjs.
 *
 * @param {ReturnType<import('./channel.mjs').ChannelPool['stats']> & {fellBack:number}} c
 * @param {'interim'|'final'} phase
 */
export function censusLine(c, phase) {
  const n = (v) => (v === Infinity ? 'inf' : String(v));
  return `code-system launcher: ${CHANNEL_CENSUS_PREFIX} ${c.carried} of ${c.admitted}`
    + ` admitted ops on ${c.channels} channels | ${phase}`
    + ` released=${n(c.released)} waited=${n(c.waited)} expired=${n(c.expired)} withdrawn=${n(c.withdrawn)}`
    + ` open_failed=${n(c.openFailed)} idle_closed=${n(c.idleClosed)} live=${n(c.live)} peak=${n(c.peak)}`
    + ` queued=${n(c.queued)} wait_p50_ms=${n(c.waitP50Ms)} wait_p95_ms=${n(c.waitP95Ms)}`
    + ` wait_max_ms=${n(c.waitMaxMs)} op_p50_ms=${n(c.opP50Ms)} op_p95_ms=${n(c.opP95Ms)}`
    + ` fell_back=${n(c.fellBack)}`;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms).unref?.());

function errMsg(e) { return e instanceof Error ? e.message : String(e); }

// A remote known to be a Windows machine (kinds/index.mjs → `LoginShell`), whose file
// operations are offered a short form.
const onWindows = (remote) => isWindows(remote?.loginShell);

export class Session {
  #transport;
  #source;
  #caps;
  #write;
  #onFatal;
  #warn;
  #version;
  #reapDeadlineMs;
  // The held-open channel pool, or null for a kind that offers none (and for
  // every launcher run with CODE_SYSTEM_CHANNEL=0). Owned by main.mjs, closed
  // here at shutdown.
  #channels;
  // ONE-SHOT. Admission failing closed is safe and SILENT, and this is a
  // performance change: if cc changes one flag in a derivation, that row
  // de-admits, every op quietly returns to the per-op spawn, and every test
  // still passes. So the first frame that is unambiguously a cc derivation and
  // matches no row says so, once, on the launcher's stderr — which cc keeps only
  // a bounded tail of and prints only when the provider dies, so the bound run
  // redirects that stream to a file of its own and reads the alarm there
  // (tests/conformance-docker.mjs).
  #driftWarned = false;
  // The periodic census timer, and the snapshot its last line reported.
  #censusTimer = null;
  #censusLast = null;
  // Short forms that ended in today's command (fallback.mjs).
  #fellBack = 0;
  // The remotes whose shell turned out not to be Git Bash, by id.
  #notGitBash = new Set();

  #execs = new Map();
  #writes = new Map();
  // id → {ac, config, handle} for an IN-FLIGHT derived file operation. It is the
  // "is this id still live" check, the kill handle `close` needs, AND the
  // (config, handle) pair `reap` needs: the body runs detached so one round trip
  // does not serialise every other id, so dropping bookkeeping alone would
  // leave the far-side command running. A file operation is as much a far-side
  // process as an `exec` is, so it gets the same reap treatment.
  #fileOps = new Map();
  // Every open pty exec (src/launcher/terminal.mjs).
  #terminals;
  #greeted = false;
  #chain = Promise.resolve();

  constructor({
    transport, source, capabilities, write, onFatal,
    // DIAGNOSTIC, never fatal and never a frame. Everything but frames goes to
    // stderr, of which cc keeps a bounded tail (MUST 1).
    warn = (msg) => { try { process.stderr.write(`${msg}\n`); } catch { /* nobody listening */ } },
    version = '0.1.0', reapDeadlineMs = REAP_DEADLINE_MS, channels = null,
    // The probed python3 that runs the pty helper, or null when `pty` is not
    // advertised.
    ptyInterpreter = null,
    censusIntervalMs = CHANNEL_CENSUS_INTERVAL_MS,
  }) {
    this.#transport = transport;
    this.#source = source;
    this.#caps = capabilities;
    this.#write = write;
    this.#onFatal = onFatal;
    this.#warn = warn;
    this.#version = version;
    this.#reapDeadlineMs = reapDeadlineMs;
    this.#channels = channels;
    this.#terminals = new Terminals({
      transport, write, warn, channels, interpreter: ptyInterpreter,
      reap: (config, handle) => this.#reap({ config, handle }),
    });
    if (channels) {
      this.#censusLast = JSON.stringify(this.#census());
      this.#censusTimer = setInterval(() => {
        const c = this.#census();
        const key = JSON.stringify(c);
        if (key === this.#censusLast) return;
        this.#censusLast = key;
        this.#warn(censusLine(c, 'interim'));
      }, censusIntervalMs);
      this.#censusTimer.unref?.();
    }
  }

  #census() { return { ...this.#channels.stats(), fellBack: this.#fellBack }; }

  // Frames are handled STRICTLY IN ARRIVAL ORDER. Resolving a remote is an
  // await (the store is read fresh from disk), and a `signal` for an id can
  // arrive in the same chunk as the `exec` that opened it — so without this
  // chain the follow-on frame would be processed first and dropped as an
  // unknown id.
  //
  // Only the routing-and-registration phase is serialised: a readFile's round
  // trip runs detached, so one slow operation never serialises cc behind it
  // (MUST 4).
  deliver(frame) {
    this.#chain = this.#chain
      .then(() => this.handle(frame))
      .catch(e => { this.#onFatal(`frame handling failed: ${errMsg(e)}`); });
    return this.#chain;
  }

  #fail(id, code, message, extra = {}) {
    this.#write({ type: 'error', ...(id ? { id } : {}), code, message, ...extra });
  }

  async handle(f) {
    if (!this.#greeted) {
      if (f.type !== 'hello') {
        this.#fail(undefined, 'EPROTO', `expected hello, got '${f.type}'`);
        this.#onFatal('client did not open with hello');
        return;
      }
      this.#greeted = true;
      this.#write(this.hello());
      return;
    }

    // THE ROUTING GATE, on the four REQUESTS only. Every follow-on frame is
    // addressed by an id already bound to a remote, so re-checking one would
    // ask a question the id has already answered.
    let remote = null;
    if (REQUEST_FRAMES.has(f.type)) {
      const named = typeof f.remoteId === 'string' ? f.remoteId : null;
      const res = await this.#source.lookup(named);
      if (!res.ok) {
        // ID-ADDRESSED, always: an id-less error frame is connection-level and
        // would fail every OTHER target's in-flight work
        // (systems-protocol.md §9, "One dead remote is not a dead connection").
        this.#fail(String(f.id), res.code, res.message, res.stderr ? { stderr: res.stderr } : {});
        return;
      }
      remote = res.remote;
      // THE ROOT SCOPE. A path or a cwd belonging to another target is refused,
      // never served.
      if (remote.root) {
        const reach = f.type === 'exec' ? f.cwd : f.path;
        if (typeof reach === 'string'
          && !(f.type === 'exec' && reach === PLACEHOLDER_CWD)
          && !withinRoot(remote.root, reach)) {
          this.#fail(String(f.id), 'EACCES',
            `'${reach}' is not on remote '${remote.remoteId}' (rooted at '${remote.root}')`);
          return;
        }
      }
    }

    switch (f.type) {
      case 'exec':
        if (f.pty !== undefined && f.pty !== null) return this.#terminals.open(f, remote);
        return this.#exec(f, remote);
      // A `signal` or `detach` naming a terminal finds no exec and is dropped:
      // cc never sends either for a pty id, and §5 lets a provider ignore them.
      case 'signal': return this.#signal(f);
      case 'close': return this.#terminals.close(String(f.id)) ? undefined : this.#close(f);
      case 'input': return this.#terminals.input(f);
      case 'resize': return this.#terminals.resize(f);
      case 'ack': return this.#terminals.ack(f);
      case 'detach': return this.#detach(f);
      case 'readFile': return this.#readFileOpen(f, remote);
      case 'writeFile': return this.#writeOpen(f, remote);
      case 'data': return this.#writeData(f);
      case 'end': return this.#writeEnd(f);
      case 'describeRemote': return this.#describeRemote(f, remote);
      case 'listRemotes': return this.#listRemotes(f);
      // UNKNOWN TYPES ARE IGNORED — the extension point that lets the contract
      // grow without a version bump.
      default: return undefined;
    }
  }

  // NO `system` DESCRIPTOR. cc's HelloProviderFrame is
  // {type, protocol, provider, capabilities?} and nothing reads a descriptor —
  // `shell` was its only ever reader and went with the long-lived shell. We
  // send no key with zero readers.
  hello() {
    return {
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      provider: `code-system-${this.#transport.kind}/${this.#version}`,
      capabilities: { ...this.#caps },
    };
  }

  // ── exec ───────────────────────────────────────────────────────────

  #exec(f, remote) {
    const id = String(f.id);
    const stdinMode = f.stdin === 'ignore' ? 'ignore' : 'pipe';
    // THE FRAME'S OWN env, or null. NOT `process.env` when the field is absent:
    // `null` means "inherit the FAR SIDE's environment", which for docker is the
    // container's PATH/HOME/toolchain — cc sends no `env` on ANY `exec` it
    // issues, its own plumbing and a caller's command alike, for exactly that
    // reason (§7). Substituting cc's host
    // environment here would run every derivation inside the container with
    // cc's PATH (measured: `env: 'git': No such file or directory`, exit 127).
    // The kind composes, with `execEnv` (kinds/config.mjs), which is also where
    // CC_REMOTE is overlaid — the POSITIVE ROUTING EVIDENCE cc's conformance
    // suite asserts on, since on a host where every target may be the same
    // filesystem "the command worked" is what a MISROUTE also looks like.
    const env = (f.env && typeof f.env === 'object' && !Array.isArray(f.env)) ? f.env : null;
    const token = randomBytes(12).toString('hex');
    const req = {
      argv: Array.isArray(f.argv) ? f.argv.map(String) : null,
      shell: typeof f.shell === 'string' ? f.shell : null,
      cwd: typeof f.cwd === 'string' ? f.cwd : PLACEHOLDER_CWD,
      env,
      stdinMode,
      remoteId: remote?.remoteId ?? null,
      token,
      nonce: makeNonce(),
      loginShell: remote?.loginShell,
      // Whether `argv` is cc's listing of `/` with the drives added.
      drives: false,
    };
    const verdict = admits(f);
    // Before the routing, so a channel and the per-op spawn send the same command.
    // Any host not known to be something else: a host that is not Windows has
    // nothing to add.
    if (req.argv && this.#transport.mayBeWindows === true && req.loginShell !== 'posix') {
      const asked = req.argv;
      try { req.argv = completeRootListing(verdict.op, asked); }
      catch (e) { this.#fail(id, e?.code ?? 'EUNKNOWN', errMsg(e)); return; }
      req.drives = req.argv !== asked;
    }

    // THE HELD-OPEN CHANNEL, when this frame is one of cc's own derivations.
    // Everything else — every user command, every frame carrying a deadline or a
    // real cwd, and `removeTree` — falls through to the per-op spawn, unchanged.
    if (this.#channels && this.#routeToChannel(f, id, remote, req, verdict)) return;
    this.#spawnExec(f, id, remote, req);
  }

  // The per-op spawn: an `exec` frame as its own host-side child.
  #spawnExec(f, id, remote, req) {
    const { stdinMode, token } = req;
    let plan;
    try { plan = this.#transport.spawnPlan(remote?.config ?? {}, req); }
    catch (e) { this.#fail(id, classifySpawnError(e), errMsg(e)); return; }

    let child;
    try {
      child = spawn(plan.file, plan.args, {
        cwd: plan.cwd,
        env: plan.env ?? undefined,
        detached: plan.detached === true,
        stdio: [stdinFor(plan, stdinMode), 'pipe', 'pipe'],
      });
    } catch (e) {
      // spawn throws SYNCHRONOUSLY for an invalid argument (a NUL byte in an
      // argv entry). Either way the command NEVER STARTED, which is an `error`
      // frame, not an `exit` frame.
      this.#fail(id, classifySpawnError(e), errMsg(e));
      return;
    }

    const state = {
      child,
      seq: 0,
      timer: null,
      // The SIGTERM→SIGKILL backstop #terminate schedules. Held so the close
      // handler can cancel it: without that it outlives the exec it belonged to.
      killTimer: null,
      // The bound on waiting for `close` once #terminate has killed the command.
      settleTimer: null,
      timedOut: false,
      orphaned: false,
      closed: false,
      terminated: false,
      // A BOUNDED HEAD of each stream, for `classifyFailure` only. The
      // transport's own diagnostics are one short line and arrive first, so a
      // cap is enough — and it is what stops a chatty command turning this into
      // an unbounded buffer beside the frames we already streamed.
      head: '',
      errHead: '',
      errTail: '',
      detached: plan.detached === true,
      config: remote?.config ?? {},
      handle: {
        pid: child.pid ?? null, token, remoteId: remote?.remoteId ?? null, loginShell: remote?.loginShell,
        startedAt: Date.now(), anyProgram: true,
      },
      killGraceMs: typeof f.killGraceMs === 'number' ? f.killGraceMs : DEFAULT_KILL_GRACE_MS,
    };
    this.#execs.set(id, state);
    if (plan.stdinHead) feedStdin(child, { head: plan.stdinHead, end: stdinMode === 'ignore' });

    const marks = plan.marked ? new Completion(req.nonce) : null;
    for (const stream of ['stdout', 'stderr']) {
      child[stream]?.on('data', b => this.#chunk(id, state, stream, marks ? marks.push(stream, b) : b));
    }
    child.on('error', (e) => {
      if (state.closed) return;
      state.closed = true;
      this.#disarm(state);
      this.#execs.delete(id);
      this.#fail(id, classifySpawnError(e), errMsg(e));
    });
    // The exec's answer. A command that exited ON ITS OWN is not reaped: it has
    // already ended on the far side, and a round trip per command buys nothing.
    // One WE TERMINATED was reaped by #terminate, with the kill.
    const settle = (code, signal) => {
      if (state.closed) return;
      if (marks) for (const stream of ['stdout', 'stderr']) this.#chunk(id, state, stream, marks.flush(stream));
      state.closed = true;
      this.#disarm(state);
      this.#execs.delete(id);
      // THE TRANSPORT'S OWN FAILURE, not the command's: a stopped or missing
      // container is a non-zero exit of the docker CLI and nothing else, so
      // without this it would be reported as the command's `exit`. The kind
      // decides; a null verdict is the common case. §1 MUST 5 only requires the
      // id to TERMINATE in a frame, and an `error` frame is one — the stdout and
      // stderr frames already streamed are not retracted.
      // Not consulted for an exec WE killed: that failure is ours, and reading
      // it through the transport's vocabulary could only mislabel it.
      const end = state.timedOut || state.terminated ? { code: code ?? 1, signal } : verdict({
        marks,
        client: plan.client === true,
        classify: (res) => this.#transport.classifyFailure?.(state.config, res),
        code,
        signal,
        stdout: state.head,
        stderr: state.errHead,
        stderrTail: state.errTail,
      });
      if (end.error) {
        this.#failWith(id, end.error);
        // Its connection is gone and it may run on. A command that never started is not
        // asked after: that is one more login on a host that just refused one.
        if (end.lost) void this.#reap(state);
      } else {
        this.#write({
          type: 'exit',
          id,
          // 124 on timeout, matching timeout(1) — the convention cc's callers
          // already branch on.
          code: state.timedOut ? 124 : end.code,
          signal: end.signal ?? null,
          timedOut: state.timedOut,
          ...(state.orphaned ? { descendantsMaySurvive: true } : {}),
        });
      }
    };
    child.on('close', settle);
    // The bound: something we cannot reach still holds the child's output.
    state.abandon = () => { state.orphaned = true; settle(child.exitCode, child.signalCode); };

    if (typeof f.timeoutMs === 'number') {
      state.timer = setTimeout(() => {
        state.timedOut = true;
        this.#terminate(state, 'SIGTERM', true);
      }, f.timeoutMs);
    }
  }

  /**
   * Try to put this `exec` frame on a channel. Answers whether the pool took it.
   *
   * REFUSING IS THE DEFAULT: `admits` fails closed. An admitted frame the pool
   * takes may WAIT in its bucket's queue for a free channel; the pool may later
   * RELEASE it (`null`), and then it takes the per-op spawn exactly as a refused
   * frame does. A queued frame that cc closes or signals is WITHDRAWN through
   * `state.ac` — it never reaches a channel, so a command cc abandoned can never
   * run later. Once dispatched, it is a channel op like any other.
   */
  #routeToChannel(f, id, remote, req, verdict) {
    if (!verdict.ok) {
      if (verdict.drift) this.#warnDrift(f.argv);
      return false;
    }
    // NO `timer`, `killGraceMs` OR `detached`, and their absence is the
    // admission rule showing through: a frame carrying a `timeoutMs` or a
    // `killGraceMs` fails the envelope, so a channel op can never time out or
    // schedule a SIGTERM→SIGKILL grace, and `detached` is read only on the
    // spawn path this state never takes. The idle watchdog in channel.mjs is
    // what bounds a channel op.
    const state = {
      // What tells every other method on this class that there is no host-side
      // child to signal: the op lives in a shell that is already running, and
      // the only thing that reaches it is the kind's reap relay.
      channel: true,
      seq: 0,
      // Set by `#terminate`, and it is set UNCONDITIONALLY there for the same
      // reason `docker`'s spawnPlan is never `detached`: nothing we can signal
      // from here reaches the far side's process tree, so every result we
      // terminated must say descendants may survive.
      orphaned: false,
      closed: false,
      terminated: false,
      head: '',
      errHead: '',
      errTail: '',
      config: remote?.config ?? {},
      handle: { pid: null, token: req.token, remoteId: remote?.remoteId ?? null, loginShell: remote?.loginShell, startedAt: Date.now() },
      // WITHDRAWS the op while it is queued; never aborted once `dispatched`.
      ac: new AbortController(),
      dispatched: false,
      // Set by `#detach`: its command must be left running, lost or not.
      spared: false,
      // The signal a queued op was terminated with, for its `exit` frame.
      signalName: null,
      release: () => this.#spawnExec(f, id, remote, req),
    };
    // A listing may go as its short form; `req` keeps today's command, for the
    // op's own exec.
    const short = verdict.op === 'readDirs' ? shortReadDirs(req.argv, { drives: req.drives })
      : verdict.op === 'readDir' && req.drives ? shortRootReadDir(req.argv) : null;
    const argv = short?.argv ?? req.argv;
    // The liveness probe alone has no command of its own behind `env LC_ALL=C`.
    const command = derivedCommand(argv);
    const run = this.#channels.tryRun({
      config: state.config,
      remoteId: state.handle.remoteId,
      maxChannels: remote?.maxChannels,
      loginShell: remote?.loginShell,
      ...(command ? { argv: command } : { script: argv.map(shellQuote).join(' ') }),
      token: req.token,
      // STREAMED, not collected: the frames go out as the bytes arrive, exactly
      // as the spawn path's stream handlers do, so a large `readDir` is not
      // materialised here. A short form's stdout is: it has to be translated.
      collect: short !== null,
      onStdout: short ? null : (b) => this.#chunk(id, state, 'stdout', b),
      onStderr: (b) => this.#chunk(id, state, 'stderr', b),
      signal: state.ac.signal,
      onDispatch: () => { state.dispatched = true; },
      onLost: () => { if (!state.spared) void this.#reap(state); },
    });
    if (!run) return false;
    this.#execs.set(id, state);
    void this.#channelSettle(id, state, run, short);
    return true;
  }

  // One piece of an exec's output, on either path: kept for the classifier, and sent.
  #chunk(id, state, type, b) {
    if (b.length === 0) return;
    const head = type === 'stdout' ? 'head' : 'errHead';
    if (state[head].length < HEAD_BYTES) {
      state[head] = (state[head] + b.toString('utf8')).slice(0, HEAD_BYTES);
    }
    if (type === 'stderr') state.errTail = tailOf(state.errTail, b);
    if (!state.closed) this.#write({ type, id, seq: state.seq++, dataB64: b.toString('base64') });
  }

  // The channel's equivalent of the spawn path's `close` handler, and it answers
  // the same three questions in the same order: is the id still ours, is this
  // the TRANSPORT's failure or the command's, and does the far side need reaping.
  async #channelSettle(id, state, run, short) {
    let res = null;
    let err = null;
    try { res = await run; }
    catch (e) { err = e; }
    if (state.closed) {
      // `close`, `detach` or shutdown got here first. They own the reap.
      return;
    }
    this.#execs.delete(id);
    const answer = !err && res !== null && short ? this.#shortAnswer(res, short) : undefined;
    if ((!err && res === null) || answer === null) {
      // RELEASED: the pool could not serve it, or its short form answered nothing
      // readable, so it runs on the spawn path, which registers it under the same id.
      state.release();
      return;
    }
    // In pieces, for `MAX_LINE_BYTES`.
    for (let at = 0; at < (answer?.length ?? 0); at += CHUNK_BYTES) {
      this.#chunk(id, state, 'stdout', answer.subarray(at, at + CHUNK_BYTES));
    }
    state.closed = true;
    if (err?.notStarted && state.terminated) {
      // A `signal` withdrew it from the queue: nothing ran, so nothing may
      // survive. `code 1` mirrors the spawn path's `code ?? 1` for a signalled
      // child.
      this.#write({ type: 'exit', id, code: 1, signal: state.signalName, timedOut: false });
      return;
    }
    if (err) {
      // THE CHANNEL DIED WITH THIS OP IN FLIGHT. `ETRANSPORT` and never a
      // retry: cc's `#derive` reads it through `spawnErrorCode` and keeps it out
      // of the errno classifier, which is what stops a mutating derivation that
      // LANDED being re-run and reported as `EEXIST`.
      this.#fail(id, err?.code ?? 'ETRANSPORT', errMsg(err));
      return;
    }
    // Not consulted for an op WE killed: that failure is ours, and reading it
    // through the transport's vocabulary could only mislabel it.
    const end = state.terminated ? { code: res.code } : verdict({
      marks: res.unsent ? unsent(res.stderr) : null,
      client: false,
      classify: (r) => this.#transport.classifyFailure?.(state.config, r),
      code: res.code,
      signal: null,
      stdout: state.head,
      stderr: state.errHead,
      stderrTail: state.errTail,
    });
    if (end.error) {
      this.#failWith(id, end.error);
    } else {
      this.#write({
        type: 'exit',
        id,
        code: res.code,
        signal: null,
        timedOut: false,
        ...(state.orphaned ? { descendantsMaySurvive: true } : {}),
      });
    }
  }

  #failWith(id, error) {
    this.#fail(id, error.code, error.message, {
      ...(error.exitCode !== null ? { exitCode: error.exitCode } : {}),
      ...(error.stderr ? { stderr: error.stderr } : {}),
    });
  }

  // A listing's stdout as cc knows it, or null when it has to be asked again. One that
  // failed without falling back, killed or never started, answers its status alone.
  #shortAnswer(res, short) {
    const { fellBack, out } = short.parse(res.stdout);
    if (!fellBack && res.code !== 0) return Buffer.alloc(0);
    if (fellBack || out === null) this.#fellBack += 1;
    return out;
  }

  // ONE LINE, ONCE PER SESSION. A frame that passes the envelope AND opens
  // `['env','LC_ALL=C',…]` is a cc derivation by construction — nothing a user
  // command can produce reaches that shape — so matching no row is unambiguously
  // cc-side drift rather than "something was refused". Silent in the healthy
  // case, and it names the file to edit.
  #warnDrift(argv) {
    if (this.#driftWarned) return;
    this.#driftWarned = true;
    this.#warn(`code-system launcher: ${ADMISSION_DRIFT_WARNING} — the table in`
      + ` src/launcher/admission.mjs may no longer match this cc: ${JSON.stringify(argv)}`);
  }

  // SIGTERM now, SIGKILL after the grace — a script that traps or ignores
  // SIGTERM would otherwise never die.
  #terminate(state, signal, group) {
    state.terminated = true;
    // A CHANNEL OP HAS NO HOST-SIDE CHILD AT ALL. It is a command inside a shell
    // that is already running, so there is nothing here to signal and the kill
    // has to go the only way it can: the kind's reap relay, by this op's own
    // token. That relay reaches the op's process tree and spares the channel
    // shell — which is the whole reason the token rides as the command's env
    // prefix — so the op settles with its sentinel, and the pool retires the
    // channel if the op ended by signal.
    //
    // A QUEUED channel op has not run at all: it is withdrawn, and nothing is
    // reaped. A DISPATCHED one is never aborted.
    if (state.channel) {
      state.signalName = signal;
      if (!state.dispatched) { state.ac.abort(); return; }
      state.orphaned = true;
      void this.#reap(state);
      return;
    }
    const reach = group && state.detached;
    // Without group reach we terminated the direct child only, so grandchildren
    // may still be running and every result we terminated must say so.
    if (!reach) state.orphaned = true;
    const send = (sig) => {
      if (state.closed) return;
      try {
        if (reach && state.child.pid) process.kill(-state.child.pid, sig);
        else state.child.kill(sig);
      } catch { /* already gone */ }
    };
    send(signal);
    if (signal === 'SIGTERM') {
      // One backstop at a time: a second SIGTERM must not strand the first.
      if (state.killTimer) clearTimeout(state.killTimer);
      state.killTimer = setTimeout(() => send('SIGKILL'), state.killGraceMs);
      state.killTimer.unref?.();
    }
    // THE REAP GOES OUT WITH THE KILL, never from the `close` handler. Killing
    // the host-side client leaves the far-side command running, and `close` may
    // not fire until that command ends: an ssh master holds a copy of its
    // client's stderr.
    void this.#reap(state);
    // And a target that never lets go is answered anyway. Only these signals are
    // certain to end a command; one that handles another stays open. The delay
    // includes the grace because settling cancels the SIGKILL still pending.
    if (signal === 'SIGTERM' || signal === 'SIGKILL') {
      if (state.settleTimer) clearTimeout(state.settleTimer);
      state.settleTimer = setTimeout(state.abandon, state.killGraceMs + this.#reapDeadlineMs);
      state.settleTimer.unref?.();
    }
  }

  // Every deadline armed for a spawned exec.
  #disarm(state) {
    if (state.timer) clearTimeout(state.timer);
    if (state.killTimer) clearTimeout(state.killTimer);
    if (state.settleTimer) clearTimeout(state.settleTimer);
  }

  #signal(f) {
    const state = this.#execs.get(String(f.id));
    if (!state) return;
    // A POSIX signal NAME in SIG* form — never a bare name and never a number.
    const sig = typeof f.signal === 'string' ? f.signal : 'SIGTERM';
    this.#terminate(state, sig, f.processGroup === true);
  }

  // cc has stopped listening: kill hard, emit NO further frames for the id, and
  // give the kind its chance to reap what it left on the far side.
  #close(f) {
    const id = String(f.id);
    const state = this.#execs.get(id);
    if (state) {
      this.#execs.delete(id);
      // Kills and reaps; a queued channel op, which never ran, is withdrawn.
      this.#terminate(state, 'SIGKILL', true);
      state.closed = true;
      this.#disarm(state);
    }
    this.#writes.delete(id);
    // `close` means cc has stopped listening: kill the command HARD, then let
    // the kind reap whatever it left on the far side. Without this the derived
    // `sh -c` and its whole pipeline keep running.
    this.#cancelFileOp(id);
  }

  // THE OPPOSITE OF `close`: the operation is over and NOTHING is to be killed
  // — the one thing `close` cannot say (systems-protocol.md §5). cc sends it
  // when a redirected shell command settles on cc's own framing sentinel, which
  // may be long before, or instead of, the `exit` we would have reported.
  //
  // Drop the id, cancel every deadline armed for it, emit no further frames for
  // it, and leave the command AND ANYTHING IT BACKGROUNDED RUNNING.
  //
  // DROPPING IT FROM #execs IS THE SECOND HALF, not bookkeeping: MUST 3's exit
  // reap is scoped to operations still OPEN and `shutdown()` iterates #execs,
  // so leaving the id there would reap at exit the background job this frame
  // exists to spare (§1 MUST 3's carve-out, §11 item 1).
  //
  // THE STREAM HANDLERS STAY ATTACHED, reading and discarding: §5 measured that
  // pausing them blocks a survivor still writing and destroying them kills it
  // with SIGPIPE. `state.closed` is what silences the frames, and `head` /
  // `errHead` are already capped at HEAD_BYTES.
  //
  // `exec` IDS ONLY (§5). A detach naming a file operation or an id we do not
  // have is DROPPED — the same answer §4 gives every frame for a closed id.
  #detach(f) {
    const id = String(f.id);
    const state = this.#execs.get(id);
    if (!state) return;
    state.closed = true;
    // A QUEUED channel exec has not started, so there is nothing to leave
    // running: withdraw it, or it would run later with nobody listening.
    if (state.channel && !state.dispatched) state.ac.abort();
    state.spared = true;
    // NOT HYGIENE. `state.closed` stops an expired deadline signalling and
    // answering, but `#terminate` sends the reap regardless, which would kill
    // the command this frame spares.
    this.#disarm(state);
    this.#execs.delete(id);
  }

  // A FAILED REAP IS REPORTED, NOT SWALLOWED. It still must not take the
  // connection with it — one target's leftovers are not a dead session — but a
  // relay that could not be proved to have run is the MUST-3 hazard itself, and
  // a silent catch here makes it indistinguishable from a clean shutdown. The
  // kind decides what counts as failure (kinds/docker.mjs → `reap`).
  //
  // Answers how many processes it ended: 0 after a failure.
  async #reapOnce(state) {
    try { return await this.#transport.reap(state.config, state.handle); }
    catch (e) {
      this.#warn(`code-system launcher: reap failed for remote`
        + ` '${state.handle?.remoteId ?? '(unrouted)'}': ${errMsg(e)}`);
      return 0;
    }
  }

  // ONE REAP PER COMMAND, however many things ask for it (a deadline, a signal, a
  // `close`, a lost connection, shutdown): each reap SIGKILLs everything there is, so
  // one that ended something leaves the next nothing to do.
  //
  // ONE THAT FAILED OR ENDED NOTHING PROVES LESS: it may not have connected, or have
  // looked before the command had started, as the token exists only once `env` has run.
  // So whoever asks after it gets another, and those who asked while it ran get one
  // more between them.
  #reap(state) {
    if (state.reaping) {
      state.reapAgain = true;
      return state.reaping;
    }
    state.reaping = (async () => {
      let ended;
      do {
        state.reapAgain = false;
        ended = await this.#reapOnce(state);
      } while (!ended && state.reapAgain);
      if (!ended) state.reaping = null;
    })();
    return state.reaping;
  }

  // ── the internal exec runner fileops rides on ──────────────────────

  // Registers the operation and returns the runner bound to it. The handle is
  // MUTATED with the child's pid as soon as it spawns, so `reap` is handed the
  // real far-side identity rather than a placeholder.
  #openFileOp(id, remote) {
    const token = randomBytes(12).toString('hex');
    const handle = { pid: null, token, remoteId: remote?.remoteId ?? null, loginShell: remote?.loginShell, startedAt: Date.now() };
    const ac = new AbortController();
    const op = { ac, config: remote?.config ?? {}, handle };
    this.#fileOps.set(id, op);
    const runner = makeRunner(this.#transport, op.config, handle.remoteId, {
      token,
      onSpawn: (child) => { handle.pid = child.pid ?? null; },
      // ADMITTED BY PROVENANCE, not by inspection. These scripts are authored by
      // fileops.mjs itself — nothing frame-supplied reaches them except as a
      // quoted operand — and they background nothing, so the `exit`-frame hazard
      // (a survivor holding stdout open) cannot arise. `pid` stays null; `reap`
      // works by token, not by pid.
      channels: this.#channels,
      // Captured at open: a file op uses the cap its frame resolved.
      maxChannels: remote?.maxChannels,
      loginShell: remote?.loginShell,
      onLost: () => void this.#reap(op),
    });
    return { op, runner };
  }

  // Drop the operation and take the far side with it. Returns whether there was
  // one, so `close` can stay quiet about ids it never had.
  #cancelFileOp(id) {
    const op = this.#fileOps.get(id);
    if (!op) return false;
    this.#fileOps.delete(id);
    op.ac.abort();
    void this.#reap(op);
    return true;
  }

  // ── readFile ───────────────────────────────────────────────────────

  #readFileOpen(f, remote) {
    const id = String(f.id);
    const { op, runner } = this.#openFileOp(id, remote);
    // Detached on purpose: a round trip to a container must not serialise every
    // other id behind it.
    void this.#readFileBody(f, id, remote, runner, op.ac.signal);
  }

  async #readFileBody(f, id, remote, runner, signal) {
    try {
      const res = await readFileOp(runner, {
        path: String(f.path),
        offset: typeof f.offset === 'number' ? f.offset : 0,
        length: typeof f.length === 'number' ? f.length : null,
        signal,
        short: onWindows(remote) ? shortRead : null,
        onFellBack: () => { this.#fellBack += 1; },
      });
      if (!this.#fileOps.has(id)) return; // cc closed it while we were away
      this.#write({ type: 'readFileResult', id, size: res.size, mode: res.mode, isBinary: res.isBinary });
      // BOTH ENDS MUST CHUNK: a payload riding as one frame breaches the line
      // ceiling and dies EPROTO mid-transfer.
      for (let at = 0, seq = 0; at < res.data.length; at += CHUNK_BYTES, seq++) {
        this.#write({ type: 'data', id, seq, dataB64: res.data.subarray(at, at + CHUNK_BYTES).toString('base64') });
      }
      this.#write({ type: 'end', id });
    } catch (e) {
      if (!this.#fileOps.has(id)) return;
      this.#fail(id, e?.code ?? 'EUNKNOWN', errMsg(e), {
        ...(e?.exitCode !== null && e?.exitCode !== undefined ? { exitCode: e.exitCode } : {}),
        ...(e?.stderr ? { stderr: e.stderr } : {}),
      });
    } finally {
      this.#fileOps.delete(id);
    }
  }

  // ── writeFile ──────────────────────────────────────────────────────

  #writeOpen(f, remote) {
    this.#writes.set(String(f.id), {
      path: String(f.path),
      mode: typeof f.mode === 'number' ? f.mode : null,
      atomic: f.atomic === true,
      exclusive: f.exclusive === true,
      remote,
      chunks: [],
      bytes: 0,
      failed: false,
    });
  }

  #writeData(f) {
    const w = this.#writes.get(String(f.id));
    if (!w || w.failed) return;
    // The decoder has already proved this payload is canonical base64, so a
    // corrupted chunk never reaches here as a silent truncation.
    const b = Buffer.from(String(f.dataB64 ?? ''), 'base64');
    w.bytes += b.length;
    if (w.bytes > MAX_FILE_BYTES) {
      w.failed = true;
      w.chunks = [];
      this.#fail(String(f.id), 'EFBIG', `write to '${w.path}' exceeds the ${MAX_FILE_BYTES}-byte protocol cap`);
      return;
    }
    w.chunks.push(b);
  }

  #writeEnd(f) {
    const id = String(f.id);
    const w = this.#writes.get(id);
    if (!w) return;
    this.#writes.delete(id);
    if (w.failed) return;
    const { op, runner } = this.#openFileOp(id, w.remote);
    void this.#writeEndBody(w, id, runner, op.ac.signal);
  }

  async #writeEndBody(w, id, runner, signal) {
    try {
      await writeFileOp(runner, {
        path: w.path,
        data: Buffer.concat(w.chunks),
        mode: w.mode,
        atomic: w.atomic,
        exclusive: w.exclusive,
        signal,
        short: onWindows(w.remote) && !this.#notGitBash.has(w.remote.remoteId) ? shortWrite : null,
        onFellBack: (code) => {
          this.#fellBack += 1;
          if (code === NOT_GIT_BASH) this.#notGitBash.add(w.remote.remoteId);
        },
      });
      if (!this.#fileOps.has(id)) return;
      this.#write({ type: 'writeFileResult', id, ok: true });
    } catch (e) {
      if (!this.#fileOps.has(id)) return;
      this.#fail(id, e?.code ?? 'EUNKNOWN', errMsg(e), {
        ...(e?.exitCode !== null && e?.exitCode !== undefined ? { exitCode: e.exitCode } : {}),
        ...(e?.stderr ? { stderr: e.stderr } : {}),
      });
    } finally {
      this.#fileOps.delete(id);
    }
  }

  // ── describeRemote ─────────────────────────────────────────────────

  // `async` because the store-backed source reads the record; `handle` returns
  // this promise into the serialised frame chain, whose existing catch reports a
  // throw.
  async #describeRemote(f, remote) {
    const id = String(f.id);
    if (!this.#caps.remoteDescriptors) {
      // cc reads this as "I advertise nothing" rather than failing the session.
      this.#fail(id, 'EUNSUPPORTED', 'this provider advertises no mirror descriptors');
      return;
    }
    this.#writeDescriptor(id, await this.#source.mirrorFor(remote?.remoteId ?? null));
  }

  // THE SINGLE PLACE A DESCRIPTOR IS SHAPED: a source that advertises nothing
  // yields a frame with NEITHER field, which §2.1 calls a valid "I advertise
  // nothing".
  #writeDescriptor(id, m) {
    const frame = { type: 'remoteDescriptor', id };
    // ABSENT vs FALSY, and the distinction is load-bearing. A stored root of
    // `""` or `0` is an INVALID claim, not an absent one, and swallowing it here
    // would turn cc's MIRROR_ADVERTISEMENT_INVALID into a silently different
    // session. Only `null`/`undefined` mean "nothing advertised".
    if (m.mirrorRoot != null) frame.mirrorRoot = m.mirrorRoot;
    // An EMPTY LIST really is the same as none — §2.1's "advertise nothing" —
    // so it is omitted. Anything else present goes on the wire for cc to judge.
    if (m.exclude != null && !(Array.isArray(m.exclude) && m.exclude.length === 0)) {
      frame.exclude = m.exclude;
    }
    this.#write(frame);
  }

  // ── listRemotes ────────────────────────────────────────────────────

  // REMOTE ENUMERATION (systems-protocol.md §2.2). NOT ROUTED: the frame names no
  // remote, and `lookup` would refuse it ENOREMOTE for naming none, which §2.2
  // forbids. Answered in the serialised chain like `describeRemote`, with one
  // terminal frame and nothing after it, so a later `close` for its id finds
  // nothing to stop.
  //
  // ALL OR NOTHING. The source lists its configured set, or throws when the
  // configuration cannot be read; a throw is an id-addressed EUNKNOWN with the
  // reason in `message`, never a partial list and never an id-less error, which
  // would fail every other target's work.
  //
  // The reason is passed through verbatim, errno token and all, unlike the
  // gate's refusal: the token hazard is cc's exec-path re-parsers (`runGit`,
  // `ProviderShell`), and cc's one `listRemotes` sender reports an error answer
  // as a failed enumeration with the message as its reason, so none reads this.
  async #listRemotes(f) {
    const id = String(f.id);
    if (!this.#caps.remoteListing) {
      this.#fail(id, 'EUNSUPPORTED', 'this provider serves one unnamed target and lists no remotes');
      return;
    }
    let ids;
    try { ids = await this.#source.list(); }
    catch (e) {
      this.#fail(id, 'EUNKNOWN', `could not enumerate the remotes this provider serves: ${errMsg(e)}`);
      return;
    }
    this.#write({ type: 'remoteList', id, remotes: ids.map(remoteId => ({ remoteId })) });
  }

  // ── shutdown: protocol MUST 3 ──────────────────────────────────────

  // Kill everything still running and take the far side's leftovers with it.
  // A `docker exec` child is not our OS descendant at all — the daemon starts it
  // inside the container on our behalf — and an `ssh` slave outlives its parent.
  // Neither dies when we do (measured: .wiki/gotchas/docker-exec-transport.md),
  // and cc has no way to clean up after a provider that does not do this itself.
  async shutdown() {
    // Terminals first: each hangs its host pty up, and its reap joins the race.
    const pending = [...this.#terminals.shutdown()];
    for (const [, state] of this.#execs) {
      state.closed = true;
      this.#disarm(state);
      // The host-side child (its group where the kind detached it) goes first,
      // then the kind reaps whatever it left on the far side. A CHANNEL op has
      // no host-side child; the reap is the whole of its kill — and a QUEUED one
      // has not run, so it is withdrawn and needs no reap.
      if (state.channel && !state.dispatched) { state.ac.abort(); continue; }
      if (!state.channel) {
        try {
          if (state.detached && state.child.pid) process.kill(-state.child.pid, 'SIGKILL');
          else state.child.kill('SIGKILL');
        } catch { /* already gone */ }
      }
      pending.push(this.#reap(state));
    }
    this.#execs.clear();
    this.#writes.clear();
    // A derived file operation is a live child too — MUST 3 takes it with us,
    // reap included.
    for (const [, op] of this.#fileOps) {
      op.ac.abort();
      pending.push(this.#reap(op));
    }
    this.#fileOps.clear();
    if (this.#censusTimer) { clearInterval(this.#censusTimer); this.#censusTimer = null; }
    if (this.#channels) {
      // THE FINAL CENSUS LINE: beside the reap warnings already emitted here,
      // answering "was the channel carrying ops" for any session that ended
      // cleanly. Queued ops were withdrawn above, so they count as withdrawn.
      this.#warn(censusLine(this.#census(), 'final'));
      // The channels themselves need no reap token: a shell blocked on a
      // `docker exec`'s stdin dies with its host client (measured), and closing
      // stdin ends it cleanly. In-flight channel OPS are reaped above, by their
      // own per-op tokens.
      this.#channels.close();
    }
    if (pending.length === 0) return;
    await Promise.race([Promise.allSettled(pending), sleep(this.#reapDeadlineMs)]);
  }
}
