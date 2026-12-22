// HOW A SPAWNED COMMAND ENDED, as far as anybody can know. Two parts:
//
// 1. THE MARKS a far side prints around a command, and the filter that takes them out
//    of its output again (`Completion`). A kind whose client's exit status proves
//    nothing asks for them with `SpawnPlan.marked`.
//
//      start  \x01CC<nonce>+        on stderr       our script runs; what is ahead of
//                                                   it is the client's or the login
//                                                   shell's
//      end    \x01CC<nonce>-<code>; on each stream  the command ended by itself with
//                                                   <code>, and that stream is whole
//
//    THIS IS THE FORMAT'S ONE HOME, but for the script that prints it (`RUN_SCRIPT`,
//    kinds/ssh.mjs). The nonce is fresh per exec, so a mark cannot appear by accident. A
//    command can still print one on purpose: its parent's command line shows the nonce.
//    That gains it nothing, as its exit code is its own to choose. The nonce is not the
//    reap token.
//
// 2. THE ANSWER, from the marks and the client's own end (`verdict`): the command's
//    exit, a named failure of the transport, or an honest "nobody knows".

import { ProtocolError, scrub } from './protocol.mjs';

// A POSIX shell reports a child killed by signal n as 128+n.
export const SIGNAL_EXIT_BASE = 128;

// What is kept of stderr from before the start mark: enough for a classifier's head
// and for the last words of a client or a login shell that never got to our script.
const BEFORE_HEAD_BYTES = 512;
const BEFORE_TAIL_BYTES = 4096;

const EMPTY = Buffer.alloc(0);
const START = /^\+/;
const START_BEGUN = /^$/;
const END = /^-(\d{1,3});/;
const END_BEGUN = /^(-\d{0,3})?$/;
// More than any mark has behind its nonce.
const REST_BYTES = 8;

// `ProtocolError.reason` of a command that never started.
export const NOT_STARTED = 'not-started';

/** Takes one exec's marks out of its two streams, wherever their bytes are split. */
export class Completion {
  #open;
  #held = { stdout: EMPTY, stderr: EMPTY };
  #ends = { stdout: null, stderr: null };
  #head = EMPTY;
  #tail = EMPTY;
  #cut = false;

  /** Whether the start mark has arrived. */
  started = false;
  /** Whether anything at all arrived on stdout. */
  sawStdout = false;

  constructor(nonce) { this.#open = Buffer.from(`\x01CC${nonce}`); }

  /** The command's own exit code, or null until BOTH streams have ended with it. */
  get code() { return this.#ends.stdout === null ? null : this.#ends.stderr; }

  /** Stderr from before the start mark, its middle dropped when there was a lot. */
  get before() {
    const tail = this.#tail.toString('utf8');
    return this.#cut ? `${this.#head.toString('utf8')}\n…\n${tail}` : tail;
  }

  /**
   * @param {'stdout'|'stderr'} stream
   * @param {Buffer} chunk
   * @returns {Buffer} what of it, and of what was held back, is the command's
   */
  push(stream, chunk) {
    if (stream === 'stdout' && chunk.length > 0) this.sawStdout = true;
    if (this.#ends[stream] !== null) return chunk;
    let bytes = this.#held[stream].length > 0 ? Buffer.concat([this.#held[stream], chunk]) : chunk;
    this.#held[stream] = EMPTY;
    if (stream === 'stderr' && !this.started) {
      const { at, end, found } = this.#find(bytes, START, START_BEGUN);
      this.#keep(bytes.subarray(0, at));
      if (!found) { this.#held.stderr = bytes.subarray(at); return EMPTY; }
      this.started = true;
      bytes = bytes.subarray(end);
    }
    const { at, end, found } = this.#find(bytes, END, END_BEGUN);
    if (!found) { this.#held[stream] = bytes.subarray(at); return bytes.subarray(0, at); }
    this.#ends[stream] = Number(found[1]);
    // Behind it: what the command left running, still writing.
    return end === bytes.length ? bytes.subarray(0, at) : Buffer.concat([bytes.subarray(0, at), bytes.subarray(end)]);
  }

  /**
   * What was held back and no more bytes will complete. With the whole opening in it, it
   * is a piece of a mark and is dropped. Anything shorter may be the command's own bytes
   * and is given back: a few stray ones are better than lost ones, and a stream that
   * ends here has no end mark, so nothing is taken for finished.
   */
  flush(stream) {
    const held = this.#held[stream];
    this.#held[stream] = EMPTY;
    if (held.subarray(0, this.#open.length).equals(this.#open)) return EMPTY;
    if (stream === 'stderr' && !this.started) { this.#keep(held); return EMPTY; }
    return held;
  }

  // The first whole mark in `bytes`, or where one may have begun (its end if nowhere).
  #find(bytes, whole, begun) {
    const open = this.#open;
    for (let at = bytes.indexOf(open); at !== -1; at = bytes.indexOf(open, at + 1)) {
      const rest = bytes.toString('latin1', at + open.length, at + open.length + REST_BYTES);
      const found = whole.exec(rest);
      if (found) return { at, end: at + open.length + found[0].length, found };
      if (begun.test(rest)) return { at };
    }
    // Only a mark's first byte is a \x01, so only the last one can have begun one.
    const at = bytes.lastIndexOf(open[0]);
    const tail = at === -1 ? 0 : bytes.length - at;
    return { at: tail > 0 && tail < open.length && open.subarray(0, tail).equals(bytes.subarray(at)) ? at : bytes.length };
  }

  #keep(bytes) {
    if (bytes.length === 0) return;
    if (this.#head.length < BEFORE_HEAD_BYTES) {
      this.#head = Buffer.concat([this.#head, bytes.subarray(0, BEFORE_HEAD_BYTES - this.#head.length)]);
    }
    const tail = Buffer.concat([this.#tail, bytes]);
    if (tail.length > BEFORE_TAIL_BYTES) this.#cut = true;
    this.#tail = Buffer.from(tail.subarray(-BEFORE_TAIL_BYTES));
  }
}

/** Stands in for the marks of a command whose connection failed before it was sent. */
export const unsent = (stderr) => ({ started: false, sawStdout: false, code: null, before: stderr });

const lastLine = (text) => text.replace(/\r/g, '').trim().split('\n').at(-1).trim();

const lost = () => ({
  lost: true,
  error: new ProtocolError('ETRANSPORT',
    'the connection to the target ended before the command reported how it ended; it may have run in part'),
});

/**
 * How a command that nobody on this side stopped has ended. One for an `exec` frame
 * (session.mjs) and for a file operation (run.mjs).
 *
 * @param {object} o
 * @param {Completion|ReturnType<typeof unsent>|null} o.marks  null when the far side prints none
 * @param {boolean} o.client  the child is a transport's client, so a signal that killed
 *   it says nothing about the command
 * @param {((res:object) => {code:string, message:string, stderr?:string, reason?:string}|null)|undefined} o.classify
 *   the kind's `classifyFailure`, its config bound
 * @param {number|null} o.code  the child's own end, with `signal`
 * @param {string|null} o.signal
 * @param {string} o.stdout  a head of it, for `classify`, as `stderr`; `stderrTail` is its end
 * @param {string} o.stderr
 * @param {string} o.stderrTail
 * @returns {{code:number, signal:string|null}|{error:ProtocolError, lost:boolean}}
 *   `lost`: the command may still be running on the far side
 */
export function verdict({ marks, client, classify, code, signal, stdout, stderr, stderrTail }) {
  const named = (exitCode, texts) => {
    const v = exitCode === 0 ? null : classify?.({ code: exitCode, stdout, stderr, stderrTail, ...texts });
    return v ? {
      lost: false,
      error: new ProtocolError(v.code, v.message, { exitCode, stderr: v.stderr ?? null, reason: v.reason ?? null }),
    } : null;
  };
  if (!marks) {
    if (client && signal) return lost();
    return named(code ?? 1) ?? { code: code ?? 1, signal: signal ?? null };
  }
  if (marks.code !== null) return named(marks.code, { started: true }) ?? { code: marks.code, signal: null };
  if (marks.started) return lost();

  const { before } = marks;
  const refused = signal ? null : named(code, {
    started: false, stderr: before.slice(0, BEFORE_HEAD_BYTES), stderrTail: before.slice(-BEFORE_HEAD_BYTES),
  });
  if (refused) return refused;
  // 0 as well: some servers answer it for a login shell that was killed.
  const cut = signal !== null || code === 0 || code === 255;
  // The start mark travels on stderr, so a cut can take it and leave output behind it.
  if (cut && marks.sawStdout) return lost();
  const said = scrub(lastLine(before)) || signal || `exit ${code}`;
  return {
    lost: false,
    error: new ProtocolError(cut ? 'ETRANSPORT' : 'EUNKNOWN', cut
      ? `the connection to the target ended before the command started: ${said}`
      : `the target's login shell never started the command: ${said}`,
    { exitCode: code, stderr: before, reason: NOT_STARTED }),
  };
}
