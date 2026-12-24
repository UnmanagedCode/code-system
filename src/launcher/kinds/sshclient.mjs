// HOW TO CONNECT: the ssh invocation, the credential, the control directory, and opening
// and closing a connection.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeNonce } from '../fileops.mjs';
import { ProtocolError } from '../protocol.mjs';
import { operatorError } from './config.mjs';
import {
  HOSTKEY_CHANGED, LOGIN_REFUSED, SSH_ENV, allOf, authRefusedText, changedKeyMessage, destFor, failureLine, first,
  lineOf,
} from './sshfailure.mjs';

// The password helper ssh runs through SSH_ASKPASS. Shipped beside this file so
// its path is absolute without any lookup; see askpass.sh for what it answers.
export const ASKPASS_HELPER = fileURLToPath(new URL('./askpass.sh', import.meta.url));
// The child-environment name the password rides in — never argv.
export const PASSWORD_ENV = 'CODE_SYSTEM_SSH_PASSWORD';
// SSH_ASKPASS_REQUIRE arrived in OpenSSH 8.4.
const ASKPASS_MIN_VERSION = [8, 4];

// THE SHIPPED DEFAULT IS BARE `ssh`: the operator's own ~/.ssh/config and
// agent. That is what makes a remote's `host` a Host ALIAS — every identity,
// jump host, port and key lives in the operator's config, and none of it in an
// HTTP-writable store field.
const DEFAULT_CLI = ['ssh'];

/**
 * @returns {string[]} the whole ssh invocation, e.g. ['ssh'] or ['ssh','-F','/path/config']
 * @throws on a malformed override — DELIBERATELY. In the launcher this surfaces
 *   through main.mjs's resolveTransport as exit 2 before any frame with our
 *   stderr quoted. Falling back to bare `ssh` would instead make a typo look
 *   like a working default and fail every operation with an auth error that
 *   names nothing.
 */
export function sshCliArgv(env = process.env) {
  const raw = typeof env[SSH_ENV] === 'string' ? env[SSH_ENV].trim() : '';
  if (raw === '') return [...DEFAULT_CLI];
  const bad = (why) => operatorError(
    `${SSH_ENV} ${why}. It must be a JSON array of non-empty strings — the WHOLE ssh`
    + ` invocation, e.g. ${SSH_ENV}='["ssh","-F","/path/to/ssh_config"]'. Got ${JSON.stringify(raw)}`);
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { throw bad('is not valid JSON'); }
  if (!Array.isArray(parsed) || parsed.length === 0) throw bad('is not a non-empty JSON array');
  if (!parsed.every(v => typeof v === 'string' && v !== '')) throw bad('contains a non-string or empty entry');
  return parsed;
}

// Matched to docker's INSPECT_TIMEOUT_MS: `reachability` runs on every card
// render, and an operator's override could block.
const CHECK_TIMEOUT_MS = 5_000;
// Bounded by ConnectTimeout below plus the authentication round trip; `-f`
// returns as soon as authentication succeeds, so there is no polling loop.
const CONNECT_TIMEOUT_MS = 15_000;

// Seconds, for ssh's own ConnectTimeout: an unreachable host answers inside cc's deadline.
const CONNECT_TIMEOUT_S = 5;

// A FINITE idle expiry, so a master orphaned by a crashed launcher reaps
// itself. `yes` or `0` would persist for ever.
const CONTROL_PERSIST = '600';

// Linux takes 107 bytes. A truncated socket path would be a DIFFERENT socket for the
// launcher than for the backend, so past this it is refused.
export const CONTROL_PATH_MAX = 100;

/**
 * The per-uid directory the ControlPath sockets live in. NOT a bare /tmp entry —
 * see `ensureControlDir` for what the directory's ownership and mode buy.
 */
export function controlDir() {
  return path.join(os.tmpdir(), `code-system-ssh-${process.getuid()}`);
}

/** The 20-hex identity of a connection target, and the whole of what keys it. */
export function identityHash(config) {
  const user = String(config?.user ?? '');
  const host = String(config?.host ?? '');
  // The credential, so an ambient master is never reused to "prove" a password
  // or a key. Absent for no credentials, which keeps every pre-existing socket
  // path. The password VALUE is never hashed in: a changed password reuses a
  // live master until it idles out (docs/features.md).
  const auth = config?.password ? '\0password'
    : config?.identityFile ? `\0key:${config.identityFile}` : '';
  // A set port splits the master per port; unset adds nothing, which keeps every
  // existing path. The tag cannot collide with the credential tags below it.
  const port = config?.port !== undefined ? `\0port:${config.port}` : '';
  // A NUL separator, because it is the one byte no username or hostname can
  // contain: with a joinable separator, ('ab','c') and ('a','bc') would collide
  // onto one master.
  return createHash('sha256').update(`${user}\0${host}${port}${auth}`).digest('hex').slice(0, 20);
}

/**
 * Where a remote's shared connection has its socket: the same for the launcher and the
 * backend, from the same config, with no message between them. Keyed on the connection's
 * identity and not on `remoteId`, so an edited `host` never reuses a live master
 * (docs/architecture.md, "The ControlPath formula").
 *
 * @throws when TMPDIR makes the path too long. NEVER a second formula, which would give
 *   the two processes two paths.
 */
export function controlPathFor(config) {
  return requireFits(path.join(controlDir(), identityHash(config)));
}

export function requireFits(p) {
  if (Buffer.byteLength(p) > CONTROL_PATH_MAX) {
    throw new Error(
      `the ssh ControlPath '${p}' is ${Buffer.byteLength(p)} bytes, past this provider's`
      + ` ${CONTROL_PATH_MAX}-byte limit (Linux caps a unix socket path at 107) — set TMPDIR to a`
      + ' shorter directory for the process running this plugin');
  }
  return p;
}

/**
 * Create the control directory, refusing one we cannot trust. Called ONLY where a socket is
 * bound: the factory must do no I/O and `spawnPlan` is pure.
 *
 * One with the wrong owner or mode is REFUSED, not repaired: another local user may have
 * put a socket of theirs in it.
 */
async function ensureControlDir() {
  const dir = controlDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await fs.stat(dir);
  if (st.uid !== process.getuid()) {
    throw new Error(`the ssh control directory '${dir}' is owned by uid ${st.uid}, not by this`
      + ` process (uid ${process.getuid()}) — refusing to put a control socket in it`);
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error(`the ssh control directory '${dir}' has mode`
      + ` 0${(st.mode & 0o7777).toString(8)}, which is group- or world-accessible — ssh_config(5)`
      + ' requires otherwise, and another local user could pre-create a socket there and attach'
      + ' this provider\'s commands to their own master. Remove it or fix its mode (0700).');
  }
  return dir;
}

/**
 * The option block EVERY invocation shares, so no call site can drift from another. The
 * measurements are in .wiki/gotchas/ssh-controlmaster-transport.md §6-§8 and §13.
 *
 * - `StrictHostKeyChecking=accept-new` and no `UserKnownHostsFile` is THE known_hosts
 *   POLICY (docs/features.md). It beats `~/.ssh/config`; options in `CODE_SYSTEM_SSH`
 *   precede ours and win, which is how an operator keeps strict checking.
 * - `-T` IS LOAD-BEARING: a `RequestTTY force` in the operator's config would give a pty,
 *   whose CR translation corrupts what fileops parses. Only a terminal passes `tty`, for
 *   `-tt`: a tty forced although the client's own stdin is the helper's pty.
 * - NO `-M`: after `-o ControlMaster=yes` it yields an effective `ask`.
 * - NO CONFIG VALUE EVER BECOMES AN `-o`: `port` is `-p`'s optarg and `identityFile`
 *   `-i`'s (`sshAuth`), both validated.
 * - `BatchMode=yes` disables askpass too, so only a password remote gets `no`.
 *
 * @param {'no'|'yes'} master
 * @param {object} [config] the remote's stored config
 * @param {boolean} [tty]
 */
export function sshBaseArgs(controlPath, { master, config, tty = false }) {
  return [
    tty ? '-tt' : '-T',
    '-o', `BatchMode=${config?.password ? 'no' : 'yes'}`,
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `ConnectTimeout=${CONNECT_TIMEOUT_S}`,
    '-o', `ControlPath=${controlPath}`,
    '-o', `ControlMaster=${master}`,
    '-o', `ControlPersist=${CONTROL_PERSIST}`,
    ...(config?.port !== undefined ? ['-p', String(config.port)] : []),
  ];
}

/**
 * The credential half of every ssh invocation: extra argv and the child
 * environment that carries a password. ONE FUNNEL, so no call site can forget
 * either half.
 *
 * The password rides in the CHILD'S ENVIRONMENT, never argv. `env` is
 * `undefined` with no password, so a no-credentials remote spawns exactly as it
 * always did.
 *
 * @returns {{args:string[], env:Record<string,string>|undefined}}
 */
export function sshAuth(config, baseEnv = process.env) {
  if (config?.password) {
    return {
      // One attempt, and only password-shaped methods: a refused password fails
      // once instead of looping, and nothing else can be offered.
      args: ['-o', 'NumberOfPasswordPrompts=1', '-o', 'PreferredAuthentications=password,keyboard-interactive'],
      env: {
        ...baseEnv,
        SSH_ASKPASS: ASKPASS_HELPER,
        SSH_ASKPASS_REQUIRE: 'force',
        [PASSWORD_ENV]: config.password,
      },
    };
  }
  if (config?.identityFile) {
    return {
      args: ['-i', config.identityFile, '-o', 'IdentitiesOnly=yes', '-o', 'PreferredAuthentications=publickey'],
      env: undefined,
    };
  }
  return { args: [], env: undefined };
}

/**
 * One ssh, run to its end and bounded. Never rejects for a non-zero exit: the caller reads
 * `code` and `stderr`.
 *
 * `signal` IS SEPARATE FROM `code`: it tells "ssh answered no" from "ssh never got to
 * answer". The timeout is a group SIGKILL, and a check that timed out must not read as "no
 * master" (`openMaster`). `reachability` and `reap` may read both as their ordinary
 * negative, and `closeMaster` throws for both.
 *
 * `abort` kills it as the timeout does: its caller is going away. `timedOut` is true for
 * the timeout alone. `input` is all its stdin gets; without it there is none.
 *
 * @returns {Promise<{code:number|null, signal:string|null, stdout:string,
 *   stderr:string, error:Error|null, timedOut?:boolean}>}
 */
export function runSsh(cli, args, { timeoutMs, env, abort, input }) {
  return new Promise((resolve) => {
    let child;
    try {
      // detached so the timeout can kill the whole group: an operator's wrapper
      // invocation may put ssh a generation below us.
      child = spawn(cli[0], [...cli.slice(1), ...args], { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'], detached: true, env });
    } catch (e) { resolve({ code: null, signal: null, stdout: '', stderr: '', error: e }); return; }
    const out = [];
    const err = [];
    let settled = false;
    // The bound settles the call itself: `close` may not fire until the remote
    // command ends, because a master holds a copy of this client's stderr.
    const kill = (timedOut) => {
      if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }
      done({
        code: 1,
        signal: 'SIGKILL',
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        error: null,
        timedOut,
      });
    };
    const timer = setTimeout(() => kill(true), timeoutMs);
    timer.unref?.();
    const onAbort = () => kill(false);
    abort?.addEventListener('abort', onAbort, { once: true });
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abort?.removeEventListener('abort', onAbort);
      resolve(v);
    };
    if (input && child.stdin) {
      // A client gone before it read this says so by its exit.
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    child.stdout?.on('data', b => out.push(b));
    child.stderr?.on('data', b => err.push(b));
    child.on('error', e => done({ code: null, signal: null, stdout: '', stderr: '', error: e }));
    child.on('close', (code, signal) => done({
      code: code ?? 1,
      signal: signal ?? null,
      stdout: Buffer.concat(out).toString('utf8'),
      stderr: Buffer.concat(err).toString('utf8'),
      error: null,
    }));
  });
}

/**
 * THE ONE `-O check` INVOCATION, so that `reachability` and `openMaster` cannot disagree
 * about the same master. Returns the raw result: each caller reads a non-zero exit its own
 * way.
 */
export function checkMaster(cli, controlPath, config, env, { timeoutMs = CHECK_TIMEOUT_MS, abort } = {}) {
  const auth = sshAuth(config, env);
  return runSsh(cli, [...sshBaseArgs(controlPath, { master: 'no', config }), ...auth.args, '-O', 'check', '--', destFor(config)],
    { timeoutMs, env: auth.env, abort });
}

/**
 * Whether a connection is up at this socket. It starts no process and asks nothing of the
 * remote, so a command can afford it. A socket whose master was killed answers no.
 */
export function masterAnswers(controlPath) {
  return new Promise((resolve) => {
    const socket = net.connect(controlPath);
    socket.on('connect', () => { socket.destroy(); resolve(true); });
    socket.on('error', () => resolve(false));
  });
}

/**
 * A password remote needs `SSH_ASKPASS_REQUIRE`, which OpenSSH added in 8.4. An
 * older client would ignore it and fail with no usable message, so `connect`
 * refuses first and the gate stays off.
 */
async function requireAskpassCapableSsh(argv0, env) {
  const res = await runSsh(argv0, ['-V'], { timeoutMs: CHECK_TIMEOUT_MS, env });
  const m = /OpenSSH_(\d+)\.(\d+)/.exec(`${res.stderr}${res.stdout}`);
  const [maj, min] = ASKPASS_MIN_VERSION;
  const need = `OpenSSH ${maj}.${min} or later`;
  if (!m) {
    throw new Error(`password login needs ${need}, but '${argv0.join(' ')} -V' did not report an OpenSSH`
      + ` version (${first(res.stderr || res.stdout) || res.error?.message || `exit ${res.code}`})`);
  }
  if (Number(m[1]) < maj || (Number(m[1]) === maj && Number(m[2]) < min)) {
    throw new Error(`password login needs ${need}; this ssh is OpenSSH ${m[1]}.${m[2]}`);
  }
}

/** A key file must exist and be private, or ssh's own message is a banner nobody can act on. */
async function requireUsableKeyFile(file) {
  let st;
  try { st = await fs.stat(file); }
  catch (e) { throw new Error(`the private key file '${file}' cannot be read: ${e?.code ?? e}`); }
  if (!st.isFile()) throw new Error(`the private key file '${file}' is not a regular file`);
  if ((st.mode & 0o077) !== 0) {
    throw new Error(`the private key file '${file}' has mode 0${(st.mode & 0o7777).toString(8)}; ssh refuses a key`
      + ' that is group- or world-accessible — chmod 600 it');
  }
  try { await fs.access(file, fs.constants.R_OK); }
  catch (e) { throw new Error(`the private key file '${file}' cannot be read: ${e?.code ?? e}`); }
}

const NO_CONTROL_SOCKET = 'Control socket connect(';
// ssh's words for a `ControlMaster=yes` against a ControlPath that is taken: it connects
// without multiplexing and EXITS 0, leaving a background `ssh -N` that owns no socket and
// that nothing of ours ends (OpenSSH_10.0p2). A whole line, ended by CRLF, which `$` under
// /m matches before.
const SOCKET_TAKEN = /^ControlSocket .+ already exists, disabling multiplexing$/m;

// Open a master at `controlPath`, or find the one that is up. `-N -f`: ssh goes to the
// background only AFTER authentication succeeds, so there is no polling loop. Why each step
// is there: docs/architecture.md, "`connect` is IDEMPOTENT" and what follows it.
//
// The caller has made sure of the control directory. A failure of ssh's own carries its
// `stderr` and `exitCode`.
async function openMaster(cli, config, controlPath, { env, extra = [], signal } = {}) {
  const dest = destFor(config);
  // BEFORE ANY ssh DIAL: a credential the client cannot use is refused in
  // plain words rather than as ssh's own banner or silence.
  if (config?.password) await requireAskpassCapableSsh(cli, env);
  else if (config?.identityFile) await requireUsableKeyFile(config.identityFile);

  // ── (a) IS ONE ALREADY LIVE? ────────────────────────────────────
  const pre = await checkMaster(cli, controlPath, config, env, { abort: signal });
  // A CHECK THAT DID NOT COMPLETE IS NOT A "NO", which would license the unlink below and
  // orphan a live master. A timeout arrives here as a `signal`.
  if (pre.error || pre.code === null || pre.signal !== null) {
    const why = pre.error?.message
      ?? (pre.signal ? `it was killed by ${pre.signal} before answering`
        + ` (the bound is ${CHECK_TIMEOUT_MS} ms)` : 'no exit status');
    throw new Error(`could not ask '${cli.join(' ')}' whether a master to '${dest}' is`
      + ` live: ${why} — refusing to touch the control socket '${controlPath}'`
      + ` (override the ssh invocation with ${SSH_ENV})`);
  }
  if (pre.code === 0) {
    // Nothing is spawned and nothing authenticates.
    return { controlPath, detail: first(pre.stderr) };
  }

  // ── (b) NOT LIVE. CLEAR A DEAD SOCKET OUT OF THE WAY ────────────
  // ssh leaves its socket behind when the master is killed. The path is ours alone, and (a)
  // has proved that nothing listens on it. From here on it is ABSENT, which (d) rests on.
  try { await fs.unlink(controlPath); }
  catch (e) {
    if (e?.code !== 'ENOENT') {
      throw new Error(`no master answers at the ssh control socket '${controlPath}' for`
        + ` '${dest}', and the stale file there could not be cleared:`
        + ` ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ── (c) OPEN IT ─────────────────────────────────────────────────
  const auth = sshAuth(config, env);
  const res = await runSsh(
    cli, [...sshBaseArgs(controlPath, { master: 'yes', config }), ...extra, ...auth.args, '-N', '-f', '--', dest],
    { timeoutMs: CONNECT_TIMEOUT_MS, env: auth.env, abort: signal });
  if (res.code !== 0) {
    const why = lineOf(res.stderr, HOSTKEY_CHANGED) ? changedKeyMessage(config)
      : failureLine(res.stderr) || res.error?.message
        || (res.signal ? `it was killed by ${res.signal} before answering`
          + ` (the bound is ${CONNECT_TIMEOUT_MS} ms)` : `exit ${res.code}`);
    throw Object.assign(new Error(`ssh could not open a master connection to '${dest}': ${why}`),
      { stderr: res.stderr, exitCode: res.signal ? null : res.code });
  }

  // ── (d) PROVE THE MASTER **THIS CALL** IS RESPONSIBLE FOR ───────
  // Not "does A master answer here" but "did this call put one there": ssh did not announce
  // that it was too late, and there is a socket where (b) left none.
  //
  // Another PROCESS can still bind it between (b) and here. That is told by ssh's words
  // alone, as `-O check` does not say whose master answers.
  if (SOCKET_TAKEN.test(allOf(res.stderr))) {
    throw new Error(`ssh did not open the master to '${dest}': something else took the control`
      + ` socket '${controlPath}' first, so this connection degraded to no multiplexing`
      + ` — ${first(res.stderr)}`);
  }
  try { await fs.lstat(controlPath); }
  catch {
    throw new Error(`ssh reported success opening a master to '${dest}' but created no control`
      + ` socket at '${controlPath}'`);
  }
  const check = await checkMaster(cli, controlPath, config, env, { abort: signal });
  if (check.code !== 0 || check.signal !== null) {
    // A check that could not run has no exit status to report.
    const why = first(check.stderr) || check.error?.message
      || (check.signal ? `it was killed by ${check.signal} before answering`
        : `exit ${check.code}`);
    throw new Error(`ssh reported success opening a master to '${dest}' but the control socket`
      + ` '${controlPath}' does not answer: ${why}`);
  }
  return { controlPath, detail: first(check.stderr) };
}

// Already closed is no failure: ssh says so with exit 255 and `NO_CONTROL_SOCKET`.
export async function closeMaster(cli, config, controlPath, env) {
  const dest = destFor(config);
  const auth = sshAuth(config, env);
  const res = await runSsh(
    cli, [...sshBaseArgs(controlPath, { master: 'no', config }), ...auth.args, '-O', 'exit', '--', dest],
    { timeoutMs: CHECK_TIMEOUT_MS, env: auth.env });
  if (res.code === 0) return;
  if (res.stderr.startsWith(NO_CONTROL_SOCKET)) return;
  throw new Error(`ssh could not disconnect the master for '${dest}' (control socket`
    + ` '${controlPath}'): ${first(res.stderr) || res.error?.message || `exit ${res.code}`}`);
}

// A REFUSED LOGIN IS KEPT UNTIL CONNECT, and answers everything asked of the account
// without another login: a server counts them, and may lock the account. In a file, because
// Connect runs in the backend; every launcher heeds it. It holds the answer, never the
// credential.
const refusedPath = (config) => path.join(controlDir(), `${identityHash(config)}.refused`);

export async function readRefused(config) {
  let text;
  try { text = await fs.readFile(refusedPath(config), 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  const { code, message } = JSON.parse(text);
  return new ProtocolError(code, message);
}

// Renamed into place: another launcher may be reading it.
async function writeRefused(config, { code, message }) {
  const file = refusedPath(config);
  const partial = `${file}.${makeNonce()}`;
  await fs.writeFile(partial, JSON.stringify({ code, message }), { mode: 0o600 });
  await fs.rename(partial, file);
}

/**
 * EVERY LOGIN THAT OPENS A CONNECTION, and the only code that remembers a refusal: the
 * words are of an ssh that runs no command of anybody's, so no command can forge one.
 *
 * `asked`: somebody pressed Connect, which tries again whatever was refused.
 *
 * Rejects with the refusal as a `ProtocolError`, else as `openMaster` does.
 */
export async function logIn(cli, config, controlPath, { env, signal, extra, asked = false }) {
  // BEFORE ANY ssh RUNS, also when a connection is up already: in a directory others can
  // write to, another local user can put a socket at our path.
  await ensureControlDir();
  return inTurn(identityHash(config), async () => {
    signal?.throwIfAborted();
    const refused = asked ? null : await readRefused(config);
    if (refused) throw refused;
    try {
      const opened = await openMaster(cli, config, controlPath, { env, signal, extra });
      if (asked) await fs.rm(refusedPath(config), { force: true });
      return opened;
    } catch (e) {
      const line = lineOf(e.stderr, LOGIN_REFUSED);
      if (!line) throw e;
      const refusal = new ProtocolError('EUNKNOWN', `${authRefusedText(config, line)}`
        + ' — correct the credential, then Disconnect and Connect on the card', { stderr: allOf(e.stderr) });
      await writeRefused(config, refusal);
      throw asked ? e : refusal;
    }
  });
}

// The last login of each account in this process; the next one starts when it has ended, and
// finds its refusal. Of the module, as the backend makes a transport per request.
const lastLogin = new Map();
function inTurn(account, work) {
  const mine = (lastLogin.get(account) ?? Promise.resolve()).then(work, work);
  lastLogin.set(account, mine);
  return mine;
}
