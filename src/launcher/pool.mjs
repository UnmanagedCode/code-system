// THE FILE SHELLS OF EACH REMOTE: a queue of short operations and at most `cap` shells
// (shell.mjs) that run them, one at a time each.
//
//   an operation arrives    → a free shell takes it, else one is opened
//   a shell opens           → it takes the next operation
//   a shell becomes free    → it takes the next one, or closes if there are too many
//   a shell is lost         → its operation fails, and one is opened if any wait
//   an open fails           → with no other shell, everything waiting gets that error
//   nothing for `idleMs`    → all of it closes
//
// NOTHING RUNS TWICE. An operation whose shell is lost may have taken effect.

import { randomBytes } from 'node:crypto';
import { ProtocolError } from './protocol.mjs';
import { SILENCE_MS, openFailure, openShell } from './shell.mjs';

// The first operation after this long pays for opening a shell, and on ssh for a login.
const IDLE_CLOSE_MS = 60_000;

// THE BOUNDS OF A REMOTE'S `maxChannels`: how many shells it may have. Each is a host
// process for as long as it is open, and on `agent` one of the agent's streams, whose
// own limit (`PROTOCOL` in agent/agent.py) is well above `max`.
export const CHANNEL_CAP = Object.freeze({ min: 1, default: 4, max: 16 });

/**
 * The strict check, for the REST API. `null` is "the default"; anything else must be a
 * whole number inside `CHANNEL_CAP`, never a string.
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
 * The lenient read of a stored value: one the check above refuses, as a hand edit can
 * leave, counts as absent.
 */
export function channelCapOf(raw, fallback = CHANNEL_CAP.default) {
  const v = validateMaxChannels(raw ?? null);
  return v.ok && v.value !== null ? v.value : fallback;
}

const cancelled = (started) => Object.assign(new Error('operation was closed by the client'), { started });

class Pool {
  #source;
  #classify;
  #silenceMs;
  #idleMs;
  #onLost;
  #onIdle;
  #cap = CHANNEL_CAP.default;
  // shell → the operation it is running, or null.
  #shells = new Map();
  #waiting = [];
  #opening = 0;
  #connecting = null;
  #closing = new AbortController();
  #idleTimer = null;

  constructor({ source, classify, silenceMs, idleMs, onLost, onIdle }) {
    this.#source = source;
    this.#classify = classify;
    this.#silenceMs = silenceMs;
    this.#idleMs = idleMs;
    this.#onLost = onLost;
    this.#onIdle = onIdle;
  }

  run({ script, payload = null, signal = null }, cap) {
    this.#cap = cap;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(cancelled(false)); return; }
      const op = { script, payload, resolve, reject };
      const onAbort = () => this.#cancel(op);
      signal?.addEventListener('abort', onAbort, { once: true });
      op.forget = () => signal?.removeEventListener('abort', onAbort);
      this.#waiting.push(op);
      this.#trim();
      this.#assign();
      this.#grow();
      this.#rest();
    });
  }

  /** Ends everything. Answers what is still to finish. */
  close() {
    this.#closing.abort();
    clearTimeout(this.#idleTimer);
    for (const op of this.#waiting.splice(0)) op.reject(new ProtocolError('ETRANSPORT', 'the launcher is shutting down'));
    for (const shell of [...this.#shells.keys()]) shell.kill('it is being closed');
    return this.#source.close?.();
  }

  // A running operation keeps its shell also above a lowered cap.
  #trim() {
    for (const [shell, running] of this.#shells) {
      if (this.#shells.size <= this.#cap) return;
      if (running === null) shell.kill('the remote may have fewer shells now');
    }
  }

  #assign() {
    for (const [shell, running] of this.#shells) {
      if (this.#waiting.length === 0) return;
      if (running === null) void this.#start(shell, this.#waiting.shift());
    }
  }

  // THE FIRST OPEN GOES ALONE: on ssh it makes the connection the others share, and a
  // target that cannot be reached is asked once.
  #grow() {
    if (this.#closing.signal.aborted) return;
    const limit = this.#shells.size === 0 ? 1 : this.#cap;
    while (this.#opening < this.#waiting.length && this.#shells.size + this.#opening < limit) void this.#open();
  }

  async #start(shell, op) {
    this.#shells.set(shell, op);
    try { op.resolve(await shell.run(op)); }
    catch (e) { op.reject(e); }
    op.forget();
    if (shell.ended) return;
    this.#shells.set(shell, null);
    this.#trim();
    this.#assign();
    this.#rest();
  }

  async #open() {
    this.#opening += 1;
    let shell = null;
    let failure = null;
    try { shell = await this.#dial(); }
    catch (e) { failure = e; }
    this.#opening -= 1;
    if (this.#closing.signal.aborted) { shell?.kill('it is being closed'); return; }
    if (shell) this.#opened(shell);
    else this.#openFailed(failure);
    this.#rest();
  }

  // Fails with the answer for whoever is waiting.
  async #dial() {
    const { signal } = this.#closing;
    if (this.#source.open) {
      // Shared by the opens that ask while it runs.
      this.#connecting ??= this.#source.open(signal).finally(() => { this.#connecting = null; });
      await this.#connecting;
    }
    const token = randomBytes(12).toString('hex');
    try { return await openShell({ plan: this.#source.plan(token), token, signal, silenceMs: this.#silenceMs }); }
    catch (e) { throw openFailure(this.#classify, e); }
  }

  #opened(shell) {
    this.#shells.set(shell, null);
    shell.onEnd = (lost) => {
      this.#shells.delete(shell);
      if (lost) this.#onLost(shell);
      this.#grow();
      this.#rest();
    };
    this.#assign();
    this.#grow();
  }

  // While another shell is there or on its way, that one serves the queue: this failure
  // is nobody's, and nothing is opened in its place.
  #openFailed(error) {
    if (this.#shells.size > 0 || this.#opening > 0) return;
    for (const op of this.#waiting.splice(0)) { op.forget(); op.reject(error); }
  }

  // A running operation takes its shell with it: nothing else tells the target to stop.
  #cancel(op) {
    const at = this.#waiting.indexOf(op);
    if (at !== -1) {
      this.#waiting.splice(at, 1);
      op.reject(cancelled(false));
      this.#rest();
      return;
    }
    const [shell] = [...this.#shells].find(([, running]) => running === op) ?? [];
    op.reject(cancelled(true));
    shell?.kill('its operation was cancelled');
  }

  // Called whenever something changed: the idle time starts when nothing is left to do.
  #rest() {
    clearTimeout(this.#idleTimer);
    const busy = this.#waiting.length > 0 || this.#opening > 0 || [...this.#shells.values()].some((op) => op !== null);
    if (busy || this.#closing.signal.aborted) return;
    this.#idleTimer = setTimeout(this.#onIdle, this.#idleMs);
    this.#idleTimer.unref();
  }
}

/**
 * The pools of one launcher, one per remote as it is configured now: a changed setting
 * is another pool, and the old one idles out.
 *
 * @param {object} o
 * @param {import('./kinds/index.mjs').Transport} o.transport
 * @param {(lost:{config:object, handle:import('./kinds/index.mjs').ExecHandle}) => Promise<unknown>} o.reap
 *   ends what a lost shell left running on the target; reports its own failures
 * @param {number} [o.silenceMs]
 * @param {number} [o.idleMs]
 */
export function createPools({ transport, reap, silenceMs = SILENCE_MS, idleMs = IDLE_CLOSE_MS }) {
  const pools = new Map();
  const unfinished = new Set();
  let closed = false;

  const track = (work) => {
    if (!work) return;
    const p = Promise.resolve(work).catch(() => {}).finally(() => unfinished.delete(p));
    unfinished.add(p);
  };

  const poolFor = ({ remoteId = null, loginShell, config = {} }) => {
    const key = JSON.stringify([remoteId, loginShell, config]);
    if (pools.has(key)) return pools.get(key);
    const pool = new Pool({
      source: transport.fileShells(config, { remoteId, loginShell }),
      classify: (res) => transport.classifyFailure?.(config, res) ?? null,
      silenceMs,
      idleMs,
      onLost: ({ token, startedAt }) => track(reap({ config, handle: { pid: null, token, remoteId, loginShell, startedAt } })),
      onIdle: () => { pools.delete(key); track(pool.close()); },
    });
    pools.set(key, pool);
    return pool;
  };

  return {
    /**
     * Run a script in one of the remote's file shells (`Shell.run`).
     *
     * @param {import('./remotes.mjs').ResolvedRemote|null} remote  null when unbound
     * @param {{script:string, payload?:Buffer|null, signal?:AbortSignal|null}} op  an aborted
     *   one rejects at once, with `started` on the error, and is ended on the target
     */
    async run(remote, op) {
      if (closed) throw new ProtocolError('ETRANSPORT', 'the launcher is shutting down');
      return poolFor(remote ?? {}).run(op, channelCapOf(remote?.maxChannels));
    },

    /** Ends every shell. Answers the reaps and disconnects still under way. */
    close() {
      closed = true;
      for (const pool of pools.values()) track(pool.close());
      pools.clear();
      return [...unfinished];
    },
  };
}
