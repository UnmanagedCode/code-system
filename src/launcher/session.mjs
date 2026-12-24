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
import { Completion, verdict } from './completion.mjs';
import { makeNonce, readFileOp, shellQuote, writeFileOp } from './fileops.mjs';
import { listEntries } from './list.mjs';
import { createPools } from './pool.mjs';
import { feedHead, stdinFor } from './run.mjs';
import { Terminals } from './terminal.mjs';
import { withinRoot } from './remotes.mjs';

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

const sleep = (ms) => new Promise(r => setTimeout(r, ms).unref?.());

function errMsg(e) { return e instanceof Error ? e.message : String(e); }

// `bytes` as frames: one frame with all of it could breach the line ceiling.
function* chunks(type, bytes) {
  for (let at = 0; at < bytes.length; at += CHUNK_BYTES) {
    yield { type, dataB64: bytes.subarray(at, at + CHUNK_BYTES).toString('base64') };
  }
}

export class Session {
  #transport;
  #source;
  #caps;
  #write;
  #onFatal;
  #warn;
  #version;
  #reapDeadlineMs;
  // The file shells of every remote.
  #pools;

  #execs = new Map();
  #writes = new Map();
  // The operations in the file shells that cc still listens to: marked commands, reads,
  // writes and lists. id → {ac, exec, signalled}. `ac` ends one wherever it is; the pool
  // does the rest, reap included.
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
    version = '0.1.0', reapDeadlineMs = REAP_DEADLINE_MS,
    // The probed python3 that runs the pty helper, or null when `pty` is not
    // advertised.
    ptyInterpreter = null,
  }) {
    this.#transport = transport;
    this.#source = source;
    this.#caps = capabilities;
    this.#write = write;
    this.#onFatal = onFatal;
    this.#warn = warn;
    this.#version = version;
    this.#reapDeadlineMs = reapDeadlineMs;
    this.#pools = createPools({ transport, reap: (lost) => this.#reap(lost) });
    this.#terminals = new Terminals({
      transport, write, warn, pools: this.#pools, interpreter: ptyInterpreter,
      reap: (config, handle) => this.#reap({ config, handle }),
    });
  }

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

  #failWith(id, e) {
    this.#fail(id, e?.code ?? 'EUNKNOWN', errMsg(e), {
      ...(e?.exitCode != null ? { exitCode: e.exitCode } : {}),
      ...(e?.stderr ? { stderr: e.stderr } : {}),
    });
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

    // THE ROUTING GATE, on the `REQUEST_FRAMES` only. Every follow-on frame is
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
        const reached = f.type === 'exec' ? [f.cwd].filter(cwd => cwd !== PLACEHOLDER_CWD)
          : f.type === 'listEntries' && Array.isArray(f.paths) ? f.paths.map(p => p?.path) : [f.path];
        const outside = reached.find(p => typeof p === 'string' && !withinRoot(remote.root, p));
        if (outside !== undefined) {
          this.#fail(String(f.id), 'EACCES',
            `'${outside}' is not on remote '${remote.remoteId}' (rooted at '${remote.root}')`);
          return;
        }
      }
    }

    switch (f.type) {
      case 'exec':
        if (f.pty !== undefined && f.pty !== null) return this.#terminals.open(f, remote);
        // One of cc's own short file commands (systems-protocol.md §5).
        if (f.fileOp === true) return this.#markedExec(f, remote);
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
      case 'listEntries': return this.#listEntries(f, remote);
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
    };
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
    feedHead(child, plan, { end: stdinMode === 'ignore' });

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

  // One piece of an exec's output: kept for the classifier, and sent.
  #chunk(id, state, type, b) {
    if (b.length === 0) return;
    const head = type === 'stdout' ? 'head' : 'errHead';
    if (state[head].length < HEAD_BYTES) {
      state[head] = (state[head] + b.toString('utf8')).slice(0, HEAD_BYTES);
    }
    if (type === 'stderr') state.errTail = tailOf(state.errTail, b);
    if (!state.closed) this.#write({ type, id, seq: state.seq++, dataB64: b.toString('base64') });
  }

  // SIGTERM now, SIGKILL after the grace — a script that traps or ignores
  // SIGTERM would otherwise never die.
  #terminate(state, signal, group) {
    state.terminated = true;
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
    // A POSIX signal NAME in SIG* form — never a bare name and never a number.
    const sig = typeof f.signal === 'string' ? f.signal : 'SIGTERM';
    const op = this.#fileOps.get(String(f.id));
    if (op?.exec) { op.signalled = sig; op.ac.abort(); return; }
    const state = this.#execs.get(String(f.id));
    if (!state) return;
    this.#terminate(state, sig, f.processGroup === true);
  }

  // cc has stopped listening: kill hard, emit NO further frames for the id, and
  // give the kind its chance to reap what it left on the far side.
  #close(f) {
    const id = String(f.id);
    const state = this.#execs.get(id);
    if (state) {
      this.#execs.delete(id);
      this.#terminate(state, 'SIGKILL', true);
      state.closed = true;
      this.#disarm(state);
    }
    this.#writes.delete(id);
    const op = this.#fileOps.get(id);
    this.#fileOps.delete(id);
    op?.ac.abort();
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
    if (this.#fileOps.get(id)?.exec) { this.#fileOps.delete(id); return; }
    const state = this.#execs.get(id);
    if (!state) return;
    state.closed = true;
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

  // ── operations in the file shells ──────────────────────────────────

  // `work` gets the runner and answers the frames to send, without their id. Detached on
  // purpose: a round trip must not serialise every other id behind it.
  async #fileOp(id, remote, work, { exec = false } = {}) {
    const op = { ac: new AbortController(), exec, signalled: null };
    this.#fileOps.set(id, op);
    let frames = [];
    let failure = null;
    try { frames = await work((o) => this.#pools.run(remote, { ...o, signal: op.ac.signal })); }
    catch (e) { failure = e; }
    // cc closed it, or detached from it, while we were away.
    if (this.#fileOps.get(id) !== op) return;
    this.#fileOps.delete(id);
    if (op.signalled && failure) {
      this.#write({
        type: 'exit', id, code: 1, signal: op.signalled, timedOut: false,
        ...(failure.started ? { descendantsMaySurvive: true } : {}),
      });
      return;
    }
    if (failure) { this.#failWith(id, failure); return; }
    for (const f of frames) this.#write({ ...f, id });
  }

  // The subshell keeps a `cd` or an `export` from the next operation. Nothing here looks
  // at what the command is.
  #markedExec(f, remote) {
    void this.#fileOp(String(f.id), remote, async (run) => {
      const { code, stdout, stderr } = await run({ script: `( exec ${f.argv.map(shellQuote).join(' ')} )` });
      const output = [...chunks('stdout', stdout), ...chunks('stderr', Buffer.from(stderr))];
      return [...output.map((c, seq) => ({ ...c, seq })), { type: 'exit', code, signal: null, timedOut: false }];
    }, { exec: true });
  }

  #readFileOpen(f, remote) {
    void this.#fileOp(String(f.id), remote, async (run) => {
      const { size, mode, isBinary, data } = await readFileOp(run, {
        path: String(f.path),
        offset: typeof f.offset === 'number' ? f.offset : 0,
        length: typeof f.length === 'number' ? f.length : null,
      });
      return [
        { type: 'readFileResult', size, mode, isBinary },
        ...[...chunks('data', data)].map((c, seq) => ({ ...c, seq })),
        { type: 'end' },
      ];
    });
  }

  // One `entry` per child, then the path's own `pathResult` (systems-protocol.md §6.1).
  #listEntries(f, remote) {
    void this.#fileOp(String(f.id), remote, async (run) => {
      const answers = await listEntries(run, {
        paths: f.paths,
        maxEntries: Number.isInteger(f.maxEntries) ? f.maxEntries : undefined,
        // Any host not known to be something else: one that is not Windows lacks nothing.
        mayBeWindows: this.#transport.mayBeWindows === true && remote?.loginShell !== 'posix',
      });
      return [
        ...answers.flatMap(({ children, ...result }) => [
          ...children.map((c) => ({ type: 'entry', ...c })), { type: 'pathResult', ...result },
        ]),
        { type: 'end' },
      ];
    });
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
    void this.#fileOp(id, w.remote, async (run) => {
      await writeFileOp(run, {
        path: w.path, data: Buffer.concat(w.chunks), mode: w.mode, atomic: w.atomic, exclusive: w.exclusive,
      });
      return [{ type: 'writeFileResult', ok: true }];
    });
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
      // then the kind reaps whatever it left on the far side.
      try {
        if (state.detached && state.child.pid) process.kill(-state.child.pid, 'SIGKILL');
        else state.child.kill('SIGKILL');
      } catch { /* already gone */ }
      pending.push(this.#reap(state));
    }
    this.#execs.clear();
    this.#writes.clear();
    this.#fileOps.clear();
    pending.push(...this.#pools.close());
    if (pending.length === 0) return;
    await Promise.race([Promise.allSettled(pending), sleep(this.#reapDeadlineMs)]);
  }
}
