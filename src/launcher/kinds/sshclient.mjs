// HOW TO CONNECT: the ssh invocation, the credential, the control directory, and opening
// and closing a connection.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeNonce } from '../fileops.mjs';
import { ProtocolError } from '../protocol.mjs';
import { operatorError } from './config.mjs';
import {
  HOSTKEY_CHANGED, SSH_ENV, allOf, changedKeyMessage, destFor, failureLine, first, lineOf,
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

// Seconds, for ssh's own ConnectTimeout. Half of criterion 10: nothing waits on
// TCP past this, so an unreachable host answers ENOREMOTE in seconds rather
// than hanging past cc's deadline.
const CONNECT_TIMEOUT_S = 5;

// A FINITE idle expiry, so a master orphaned by a crashed launcher reaps
// itself. `yes` or `0` would persist for ever.
const CONTROL_PERSIST = '600';

// Linux `sun_path` is 108 bytes including the NUL, so 107 are usable. We refuse
// well inside it: a truncated socket path is a DIFFERENT socket for the
// launcher than for the backend, which is the one thing the no-IPC design
// cannot tolerate.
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
 * THE ONE SOURCE OF TRUTH for where a remote's master socket lives, so the
 * launcher and the backend compute the same path from the same config with no
 * message between them.
 *
 * KEYED ON THE RESOLVED CONNECTION IDENTITY (user, host, port, credential), NOT ON `remoteId`.
 * Two remoteIds naming the same target share one master, which is what "one
 * ControlMaster per remote" means once the remote is understood as the target
 * rather than the record. More importantly, editing a remote's `host` yields a
 * DIFFERENT socket, so a live master is never silently reused against a host it
 * was not opened to; the old one expires on ControlPersist.
 *
 * @throws when TMPDIR pushes the result past the socket ceiling. NEVER a silent
 *   fallback to a second formula — that would hand the launcher and the backend
 *   two different paths and break the no-IPC agreement invisibly.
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
 * Create the control directory, refusing one we cannot trust. Called ONLY where a
 * socket is bound: `connect` and the opening of a file shell. Never from the factory and
 * never from `spawnPlan`: the handshake must be a pure function of the launch
 * argv (.wiki/gotchas/active-registration.md) and `spawnPlan` must be pure
 * (kinds/index.mjs), and MEASUREMENT is what makes that affordable —
 * `ControlMaster=no` uses an existing master, never binds one, and runs fine
 * with no directory at all.
 *
 * An existing directory with the wrong owner or mode is REFUSED, not repaired:
 * on a world-writable /tmp that shape is suspicious, and chmod-ing it would
 * paper over exactly the hijack the mode is there to prevent.
 */
export async function ensureControlDir() {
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
 * The option block EVERY invocation shares, so no call site can drift from
 * another. `master` is the only thing that varies.
 *
 * Three of these are easy to get wrong, so each says what it prevents. The
 * measurements are all in .wiki/gotchas/ssh-controlmaster-transport.md §6-§8;
 * the user-facing policy is docs/features.md.
 *
 * NO `-M` ANYWHERE: appended after `-o ControlMaster=yes` it yields an
 * EFFECTIVE `ask`, which `BatchMode=yes` cannot answer. One mechanism only,
 * from one builder.
 *
 * `StrictHostKeyChecking=accept-new` AND NO `UserKnownHostsFile`: that is THE
 * known_hosts POLICY. An unknown host key is accepted on first use and recorded
 * in the operator's own known_hosts (whichever file their config names; keyed
 * `[host]:port` on a non-22 port), so later dials verify against it; a CHANGED
 * key is refused, with no prompt on either credential path. Being on the command
 * line it beats a `StrictHostKeyChecking` in `~/.ssh/config`; options in
 * `CODE_SYSTEM_SSH` precede ours and win, which is how an operator keeps strict
 * checking.
 *
 * `-T` IS LOAD-BEARING: we honour the operator's ssh config, so a `RequestTTY
 * force` in it would give us a pty, and a pty's CR translation corrupts
 * fileops' `CCSTAT` header parse (src/launcher/fileops.mjs). Only a TERMINAL
 * (`ptyPlan`) passes `tty: true`, for `-tt`: a tty forced although the client's
 * own stdin is the helper's pty, not a terminal ssh was started from.
 *
 * NO CONFIG VALUE EVER BECOMES AN `-o`. Every value here is a provider-owned
 * constant or the provider-computed ControlPath. Config values reach
 * argv only as a flag's optarg: `identityFile` as `-i`'s in `sshAuth` (already
 * required absolute) and `port` as `-p`'s here (already a validated integer).
 *
 * `BatchMode` IS THE ONE OPTION A CREDENTIAL CHANGES: `yes` disables password
 * prompts, askpass included (measured, .wiki/gotchas/ssh-controlmaster-transport.md
 * §13), so only a password remote gets `no`. This is the one place it is emitted.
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
 * The single funnel for every ssh invocation this module makes. Bounded, and
 * never rejects for a non-zero exit: the caller reads `code`/`stderr`.
 *
 * `signal` IS SEPARATE FROM `code` ON PURPOSE, and it is the difference between
 * "ssh answered no" and "ssh never got to answer". A child that dies by signal
 * reports `code === null`, and this function's OWN timeout is implemented as a
 * group SIGKILL — so without this field a timed-out invocation is
 * indistinguishable from a clean exit 1, and `connect`'s reclaim would unlink a
 * LIVE master's socket on a check that never completed.
 *
 * `code ?? 1` stays, and the three callers that live with it do NOT all read a
 * signalled invocation the same way:
 *
 * - `reachability` and `reap` get their ordinary negative — "not connected",
 *   "could not prove the relay" — which is the safe reading for each.
 * - `disconnect` THROWS. A signalled `-O exit` carries no cold-shape prefix on
 *   stderr (empty, when the kill lands before ssh writes), so it matches
 *   neither the exit-0 return nor the `NO_CONTROL_SOCKET` one and reports
 *   `exit 1`. That is correct, not a gap: a disconnect that was killed closed
 *   nothing, and "already closed" would be a claim it cannot make.
 *
 * `connect` is the one caller that must not collapse it at all, and it is the
 * only one that reads `signal`.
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
 * THE ONE `-O check` INVOCATION. `reachability` and `connect` must ask the
 * socket the SAME way, or the probe and the connect path could disagree about
 * the same master — and `connect`'s decision to reclaim a stale ControlPath
 * rests on this answering exactly as the probe does.
 *
 * Returns the RAW result: each caller owns its own interpretation of a non-zero
 * exit (`reachability` words it for a card, `connect` reads it as "no master").
 */
export function checkMaster(cli, controlPath, config, env, { timeoutMs = CHECK_TIMEOUT_MS, abort } = {}) {
  const auth = sshAuth(config, env);
  return runSsh(cli, [...sshBaseArgs(controlPath, { master: 'no', config }), ...auth.args, '-O', 'check', '--', destFor(config)],
    { timeoutMs, env: auth.env, abort });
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

// ssh's own wordings, MEASURED against OpenSSH_10.0p2. Every one of these is
// exit 255, which is why the text is what classifies and the code never can:
// a missing control socket, an unreachable host, a bad hostname and a remote
// command that itself exits 255 are all exit 255.
const NO_CONTROL_SOCKET = 'Control socket connect(';
// MEASURED, and it is the whole reason exit 0 could not be trusted: a second
// `ControlMaster=yes` against an EXISTING ControlPath does not fail. ssh prints
// this, disables multiplexing, connects normally and EXITS 0 — leaving a
// background `ssh -N` that owns no socket and that `-f` has already daemonised
// out of our process group. (rig RESULTS §C2, OpenSSH_10.0p2.)
//
// NOTHING IN OUR ARGV BOUNDS THAT SURVIVOR. `ControlPersist` governs how long a
// MASTER lingers idle, and this one is not a master — it is an ordinary client
// that lost its multiplexing. It lives until the connection drops or someone
// kills it. Its actual lifetime is UNMEASURED; the fix is not to bound it but
// not to create it.
//
// Matched as a WHOLE LINE (`^…$` under /m), not as a substring. A line match is
// safe HERE where a loose one is not in `classifyFailure`: `-N` carries no
// remote command, so nothing but ssh writes to this stream.
//
// THE LINE IS CRLF-TERMINATED (measured, `od -c`), and the anchoring survives
// that without help: ECMAScript counts `\r` as a LineTerminator, so `$` under
// /m matches before it exactly as it does before `\n`. Verified both ways, and
// the stub feeds the guard the real CRLF bytes. `allOf` is applied for
// consistency with this module's other stderr readers and for nothing else — it
// is NOT what makes this fire, nor what the refusal quotes (that is `first`).
// What would break is dropping /m for a whole-string anchor: that one really
// does need the CR gone.
const SOCKET_TAKEN = /^ControlSocket .+ already exists, disabling multiplexing$/m;

// THE DEDICATED MASTER. `-N` (no remote command) + `-f` (background only
// AFTER authentication succeeds), so success is bounded by ConnectTimeout
// with no polling loop — and then it PROVES itself rather than trusting
// exit 0.
//
// IT IS IDEMPOTENT, and that is not free: a `ControlMaster=yes` over a LIVE
// ControlPath does NOT fail. ssh says `ControlSocket … already exists,
// disabling multiplexing`, connects normally and EXITS 0 — so the far side
// authenticates again and the backgrounded `ssh -N` owns no socket, while a
// trailing `-O check` inspects the ORIGINAL master and reports success.
// Hence the pre-check below: the only way not to spawn that is not to spawn
// it. (.wiki/gotchas/ssh-controlmaster-transport.md)
//
// The caller has made sure of the control directory. A failure of ssh's own carries its
// `stderr` and `exitCode`.
export async function openMaster(cli, config, controlPath, { env, extra = [], signal } = {}) {
  const dest = destFor(config);
  // BEFORE ANY ssh DIAL: a credential the client cannot use is refused in
  // plain words rather than as ssh's own banner or silence.
  if (config?.password) await requireAskpassCapableSsh(cli, env);
  else if (config?.identityFile) await requireUsableKeyFile(config.identityFile);

  // ── (a) IS ONE ALREADY LIVE? ────────────────────────────────────
  const pre = await checkMaster(cli, controlPath, config, env, { abort: signal });
  // A CHECK THAT DID NOT COMPLETE IS NOT A "NO". Any non-zero exit below is
  // read as "no master" and licenses the unlink at (b) — so a check that
  // could not run, or that was KILLED BEFORE IT ANSWERED, must never reach
  // it: unlinking then would orphan a live master and re-authenticate,
  // which is the very pair of legs this method exists to prevent.
  //
  // `signal` is the load-bearing half. `runSsh` collapses a signal death to
  // `code: 1` for its other callers, and its own timeout kills the group —
  // so a pre-check that merely TIMED OUT against a healthy master arrives
  // here indistinguishable from a clean "no master" unless the signal is
  // read. The ControlPath is left exactly as it was found.
  if (pre.error || pre.code === null || pre.signal !== null) {
    const why = pre.error?.message
      ?? (pre.signal ? `it was killed by ${pre.signal} before answering`
        + ` (the bound is ${CHECK_TIMEOUT_MS} ms)` : 'no exit status');
    throw new Error(`could not ask '${cli.join(' ')}' whether a master to '${dest}' is`
      + ` live: ${why} — refusing to touch the control socket '${controlPath}'`
      + ` (override the ssh invocation with ${SSH_ENV})`);
  }
  if (pre.code === 0) {
    // IDEMPOTENT. Nothing is spawned and nothing authenticates — the master
    // that is already there IS the requested state, exactly as "already
    // closed" is `disconnect`'s.
    return { controlPath, detail: first(pre.stderr) };
  }

  // ── (b) NOT LIVE. CLEAR A DEAD SOCKET OUT OF THE WAY ────────────
  // ssh unlinks its socket on `-O exit` but NOT when the master dies, so a
  // SIGKILL or a reboot leaves the file behind. `connect` reclaims it: this
  // is the only path out, because `disconnect` reads every cold shape as
  // "already disconnected" and never clears stray files. The path is ours
  // and nothing else's — inside the 0700 directory just ensured — and (a)
  // has just proved nothing is listening on it. A directory here fails with
  // EISDIR and is reported with its errno; there is no recursive delete.
  //
  // ON EVERY PATH THAT REACHES (c) THE CONTROLPATH IS NOW ABSENT — that is
  // the precondition (d)'s proof rests on. The errno branch does not reach
  // (c) at all; it throws, and leaves whatever it found in place.
  //
  // It also makes failure self-healing, in the shape that matters: a
  // `connect` that died leaving a DEAD socket is reclaimed here by the next
  // one. (A failure that left a LIVE master is healed at (a) instead — the
  // next `connect` reuses it and returns.)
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
  // The criterion is not "does A master answer at this path" — that is what
  // let a degraded call report the original master's health as its own. It
  // is "did THIS call put one there", as two facts: ssh did not announce the
  // degrade, and a socket exists now that did not exist a moment ago —
  // guaranteed by (b), which leaves the path absent either way.
  //
  // WHAT IT GUARANTEES: a redundant or degraded master cannot report
  // success, and neither can an exit 0 that created nothing.
  //
  // WHAT IT DOES NOT GUARANTEE: a concurrent `connect()` FROM ANOTHER
  // PROCESS can bind at any point from (b) until (d)'s `lstat` — not merely
  // until (c) — and a socket that appears in that whole window passes the
  // `lstat` and the check identically. Nothing in `-O check`'s output
  // identifies the owner: `Master running (pid=…)` is the MASTER's pid,
  // which we never learn because `-f` daemonises it. So the loser of that
  // race is caught only by the WORDING below — which holds for stock ssh
  // and is what the fixture measures, but is not a proof: an operator
  // wrapper that rewrites stderr, or a future OpenSSH rewording, and the
  // loser reports a success it did not earn. Closing this properly needs a
  // mechanism this module does not have.
  //
  // No in-process lock is taken: connect state lives in the socket, not in
  // memory (see the header of ssh.mjs), and a lock would not cover two
  // processes anyway.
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
    // `exit ${code}` is the LAST resort, and it must not render `exit null`:
    // a check that could not run has no exit status to report, so say what
    // actually happened to it.
    const why = first(check.stderr) || check.error?.message
      || (check.signal ? `it was killed by ${check.signal} before answering`
        : `exit ${check.code}`);
    throw new Error(`ssh reported success opening a master to '${dest}' but the control socket`
      + ` '${controlPath}' does not answer: ${why}`);
  }
  return { controlPath, detail: first(check.stderr) };
}

// IDEMPOTENT: "already closed" IS the requested state, and the measured wording for it
// is exit 255 with `Control socket connect(…): No such file or directory`. The
// fixture's own teardown depends on that.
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

// A REFUSED LOGIN OF THE FILE SHELLS IS KEPT UNTIL CONNECT, and answers every file
// operation without another login: a server counts them, and may lock the account. In a
// file, because Connect runs in the backend and the file shells in a launcher; every
// launcher heeds it. It holds the answer, never the credential.
export const refusedPath = (config) => path.join(controlDir(), `${identityHash(config)}.refused`);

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
export async function writeRefused(config, { code, message }) {
  const file = refusedPath(config);
  const partial = `${file}.${makeNonce()}`;
  await fs.writeFile(partial, JSON.stringify({ code, message }), { mode: 0o600 });
  await fs.rename(partial, file);
}
