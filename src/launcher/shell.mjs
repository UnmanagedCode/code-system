// ONE SHELL HELD OPEN ON A TARGET, and the conversation with it: a script in, its
// output and exit status back. Which operation gets which shell is pool.mjs's
// question, and how a target is reached is the kind's (`Transport.fileShells`).

import { spawn } from 'node:child_process';
import { SIGNAL_EXIT_BASE } from './completion.mjs';
import { makeNonce } from './fileops.mjs';
import { ProtocolError, scrub } from './protocol.mjs';

// How long an operation may go without a byte in either direction. It is all that ends
// one on a target that has gone silent, and it stays under cc's own deadline.
export const SILENCE_MS = 30_000;

// How much of a payload is written at a time: each accepted piece is a sign of life,
// as a write prints nothing until it is done.
const PAYLOAD_CHUNK_BYTES = 64 * 1024;

const HEAD_BYTES = 512;

/**
 * Finds a mark in a stream. What comes before it, less one newline directly in front
 * of it, is handed on as it arrives; only what could still be the mark is held back.
 */
export class Scan {
  #needle;
  held = Buffer.alloc(0);
  seen = false;
  rest = Buffer.alloc(0);

  constructor(needle) { this.#needle = Buffer.from(needle, 'utf8'); }

  /** @returns {Buffer} the bytes that are definitely not part of the mark */
  push(chunk) {
    const buf = this.held.length === 0 ? chunk : Buffer.concat([this.held, chunk]);
    const i = buf.indexOf(this.#needle);
    if (i !== -1) {
      this.seen = true;
      this.rest = buf.subarray(i + this.#needle.length);
      this.held = Buffer.alloc(0);
      return buf.subarray(0, i > 0 && buf[i - 1] === 0x0a ? i - 1 : i);
    }
    const keep = Math.min(buf.length, this.#needle.length);
    this.held = buf.subarray(buf.length - keep);
    return buf.subarray(0, buf.length - keep);
  }
}

// One operation as one compound command, so the shell has read all of it before any of
// it runs.
// - THE READY MARK goes out first when there is a payload. dash reads ahead in its
//   input, so a payload sent with the command would be taken for script text.
// - THE SCRIPT WRITES TO THE REAL STDERR, on fd 3. The shell's own is discarded: when
//   something is killed, bash prints the whole command there.
// - AFTER A FAILED OPERATION WITH A PAYLOAD THE SHELL EXITS, so that what the script
//   left unread is never taken for a command.
function commandFor({ nonce, script, payload }) {
  const [ready, input, last] = payload
    ? [`printf '\\nCCRDY-${nonce}\\n'; `, '', ' [ "$rc" = 0 ] || exit;']
    : ['', ' < /dev/null', ''];
  return `{ ${ready}{ { ${script}\n}${input} 2>&3 3>&-; rc=$?; } 3>&2 2>/dev/null; `
    + `printf '\\nCCEND-${nonce} %s\\n' "$rc"; printf '\\nCCEND-${nonce}\\n' >&2;${last} }\n`;
}

class Shell {
  startedAt = Date.now();
  ended = false;
  /** Called once, when the shell is gone: `lost` says whether an operation was running. */
  onEnd = (_lost) => {};
  #child;
  #silenceMs;
  #timer = null;
  #op = null;

  constructor(plan, token, silenceMs) {
    this.token = token;
    this.#silenceMs = silenceMs;
    // `detached`: it leads a process group, so a kill reaches what runs under it here.
    this.#child = spawn(plan.file, plan.args, {
      cwd: plan.cwd, env: plan.env ?? undefined, stdio: ['pipe', 'pipe', 'pipe'], detached: true,
    });
    const { stdin, stdout, stderr } = this.#child;
    stdin.on('error', () => { /* the client's end says why */ });
    stdout.on('data', (b) => this.#stdout(b));
    stderr.on('data', (b) => this.#stderr(b));
    this.#child.on('error', (e) => this.#end(`its client could not be started: ${scrub(e.message)}`));
    this.#child.on('close', (code, signal) => this.#end(`its client ended (${signal ?? `exit ${code}`})`, code, signal));
    if (plan.stdinHead) stdin.write(plan.stdinHead);
  }

  /**
   * Run `script` in the shell itself: one that exits or changes directory brings its own
   * subshell. With a `payload` it must read exactly those bytes from its stdin, unless
   * it fails; without one its stdin is empty.
   *
   * @param {{script:string, payload?:Buffer|null}} o
   * @returns {Promise<{code:number, stdout:Buffer, stderr:string}>}  rejects `ETRANSPORT`,
   *   with `stdout` and `signal` added, when the shell is lost first
   */
  run({ script, payload = null }) {
    // A shell drops the byte without a word, and would run something else.
    if (script.includes('\0')) {
      return Promise.reject(new ProtocolError('EUNKNOWN', 'a path or an argument cannot contain a NUL byte; nothing was run'));
    }
    const nonce = makeNonce();
    return new Promise((resolve, reject) => {
      this.#op = {
        payload, resolve, reject, code: null, status: '', outs: [], errs: [],
        ready: payload ? new Scan(`CCRDY-${nonce}\n`) : null,
        out: new Scan(`CCEND-${nonce} `),
        err: new Scan(`CCEND-${nonce}\n`),
      };
      if (this.ended) { this.#lose('it had already ended'); return; }
      this.#heard();
      this.#child.stdin.write(commandFor({ nonce, script, payload }));
    });
  }

  kill(why) { this.#end(why); }

  #heard() {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#end(`nothing was heard from it for ${this.#silenceMs} ms`), this.#silenceMs);
  }

  #stdout(chunk) {
    const op = this.#op;
    if (!op) return;
    this.#heard();
    let b = chunk;
    if (op.ready && !op.ready.seen) {
      op.ready.push(b);
      if (!op.ready.seen) return;
      b = op.ready.rest;
      this.#send(op, 0);
    }
    if (!op.out.seen) {
      op.outs.push(op.out.push(b));
      if (!op.out.seen) return;
      b = op.out.rest;
    }
    // Behind the status can only be what a leftover of the script writes.
    if (op.code !== null) return;
    op.status += b.toString('latin1');
    if (!op.status.includes('\n')) return;
    op.code = Number.parseInt(op.status, 10);
    this.#settle(op);
  }

  #stderr(chunk) {
    const op = this.#op;
    if (!op) return;
    this.#heard();
    if (op.err.seen) return;
    op.errs.push(op.err.push(chunk));
    this.#settle(op);
  }

  // One piece at a time: its callback is the far side taking it.
  #send(op, at) {
    if (at >= op.payload.length) return;
    this.#child.stdin.write(op.payload.subarray(at, at + PAYLOAD_CHUNK_BYTES), (e) => {
      if (e || this.#op !== op) return;
      this.#heard();
      this.#send(op, at + PAYLOAD_CHUNK_BYTES);
    });
  }

  // Both streams have to be whole.
  #settle(op) {
    if (op.code === null || !op.err.seen) return;
    this.#op = null;
    clearTimeout(this.#timer);
    op.resolve({ code: op.code, stdout: Buffer.concat(op.outs), stderr: Buffer.concat(op.errs).toString('utf8') });
    // Something that ended by a signal may have left a writer behind, whose output
    // would land in the next operation's.
    if (op.code >= SIGNAL_EXIT_BASE) this.#end('an operation in it ended by a signal');
    else if (op.payload && op.code !== 0) this.#end('an operation in it did not take its payload');
  }

  #lose(why, code = null, signal = null) {
    const { reject, outs, errs, out, err } = this.#op;
    this.#op = null;
    reject(Object.assign(new ProtocolError('ETRANSPORT', `the shell on the target was lost: ${why}`, {
      exitCode: code, stderr: Buffer.concat([...errs, err.held]).toString('utf8'),
    }), { signal, stdout: Buffer.concat([...outs, out.held]).toString('utf8') }));
  }

  #end(why, code, signal) {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.#timer);
    this.#child.stdin.end();
    try { process.kill(-this.#child.pid, 'SIGKILL'); } catch { /* already gone, or never started */ }
    const lost = this.#op !== null;
    if (lost) this.#lose(why, code, signal);
    this.onEnd(lost);
  }
}

/**
 * Start a shell and wait until it answers.
 *
 * @param {{plan:import('./kinds/index.mjs').SpawnPlan, token:string, signal?:AbortSignal|null, silenceMs?:number}} o
 *   `token` is the one `plan` put in the shell's environment, for the reap
 * @returns {Promise<Shell>}  rejects as `run` does; `openFailure` reads that
 */
export async function openShell({ plan, token, signal = null, silenceMs = SILENCE_MS }) {
  signal?.throwIfAborted();
  const shell = new Shell(plan, token, silenceMs);
  const onAbort = () => shell.kill('the launcher is shutting down');
  signal?.addEventListener('abort', onAbort, { once: true });
  try { await shell.run({ script: ':' }); }
  finally { signal?.removeEventListener('abort', onAbort); }
  return shell;
}

/**
 * Why no shell could be opened, as an operation's answer: what the kind recognises in
 * its client's words, else `ETRANSPORT` with the last of them.
 *
 * @param {(res:object) => {code:string, message:string, stderr?:string, reason?:string}|null} classify
 *   the kind's `classifyFailure`, its config bound
 * @param {Error & {exitCode?:number|null, stdout?:string, stderr?:string|null}} e
 */
export function openFailure(classify, e) {
  const { exitCode = null, stdout = '' } = e;
  const stderr = e.stderr ?? '';
  const v = exitCode ? classify({
    code: exitCode, started: false,
    stdout: stdout.slice(0, HEAD_BYTES), stderr: stderr.slice(0, HEAD_BYTES), stderrTail: stderr.slice(-HEAD_BYTES),
  }) : null;
  if (v) return new ProtocolError(v.code, v.message, { exitCode, stderr: v.stderr ?? stderr, reason: v.reason ?? null });
  const said = stderr.replace(/\r/g, '').trim().split('\n').at(-1) || e.message;
  return new ProtocolError('ETRANSPORT', `no shell could be opened on the target: ${scrub(said)}`, { exitCode, stderr });
}
