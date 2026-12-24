// The `ssh` kind: `exec` over a multiplexed `ssh` slave, reachability over the
// ControlPath socket, and the MUST-3 kill relay a remote command needs because
// it lives on the far host and does NOT die when this provider does.
//
// It builds argv and nothing else. Frames, ids, chunking, error codes, timeouts
// and file semantics belong to session.mjs and fileops.mjs, once, for every
// kind — and `readFile`/`writeFile` are inherited from fileops.mjs, so there is
// no ssh-specific file-transfer code here and never should be.
//
// CONNECT STATE LIVES IN THE CONTROLPATH SOCKET, not in a process and not in
// memory. That is what lets the launcher and the backend agree with no IPC —
// the same argument src/store.mjs makes for config ("there is no cache"),
// applied to connection state. An `ssh -O exit` issued outside this plugin is
// therefore reflected immediately, with nothing restarted.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { makeNonce } from '../fileops.mjs';
import { ProtocolError } from '../protocol.mjs';
import { openFailure } from '../shell.mjs';
import { asObject, cdOperand, execEnv, operand } from './config.mjs';
import { PTY_ENV_BIN, trampoline } from './ptyscript.mjs';
import { REAP_TAG, TOKEN_VAR, reapScriptFor, reapedCount } from './reapscript.mjs';
import {
  checkMaster, closeMaster, controlDir, controlPathFor, ensureControlDir, identityHash, openMaster, readRefused,
  refusedPath, requireFits, runSsh, sshAuth, sshBaseArgs, sshCliArgv, writeRefused,
} from './sshclient.mjs';
import { CHDIR_SCRIPT, CHDIR_SHELL, REAP_SHELL, SHELL_INTERPRETER, remoteCommand } from './sshcommand.mjs';
import {
  LOGIN_REFUSED, SSH_ENV, allOf, authRefusedText, classifyFailure, destFor, first, lineOf,
} from './sshfailure.mjs';
import {
  CMD_GUARD, WINDOWS_COMMAND_MAX, askHost, commandDelivery, execDelivery, fitsCommandLine, isWindows, notWindows,
  terminalStarter, typedCommand,
} from './windows.mjs';
import { buildWindowsReapScript } from './winreap.mjs';

// WHAT THE CARD UI RENDERS FOR THIS KIND, and the one home for its human label
// — see the same block in kinds/docker.mjs.
export const KIND_META = {
  label: 'SSH hosts',
  identityField: 'host',
  // A mirror of the whole host is the useful default, as for a container. Applied AT
  // REGISTRATION ONLY (`mirrorsByDefault`).
  mirrorByDefault: true,
  // How many file shells a remote may have is a setting on its card
  // (`hasChannelPool`). tests/kindmeta.test.mjs pins the flag to `fileShells`.
  channelPool: true,
  configFields: [
    {
      name: 'host',
      label: 'Host',
      required: true,
      placeholder: 'my-box',
      hint: 'A `Host` alias from the ssh config of whoever runs the plugin. HostName, User,'
        + ' IdentityFile and ProxyJump live in that file. With a password or key file under Advanced, a plain'
        + ' hostname or IP works too.',
    },
    {
      name: 'port',
      advanced: true,
      label: 'Port',
      required: false,
      placeholder: '22',
      hint: 'Optional. Blank uses ssh\'s default: 22, or the Port your ssh config sets for this Host.'
        + ' A port set here overrides that.',
    },
    {
      name: 'user',
      label: 'User',
      required: false,
      placeholder: '(from your ssh config)',
      hint: 'Optional. Leave it blank to use whatever `User` your ssh config already sets for this Host.'
        + ' Set it when you give a password or key file.',
    },
    {
      name: 'password',
      advanced: true,
      label: 'Password',
      required: false,
      secret: true,
      hint: 'Optional. Stored unencrypted in this plugin\'s store file (readable only by its owner) and never'
        + ' returned by the API. Needs OpenSSH 8.4 or later. Not combinable with a private key file.',
    },
    {
      name: 'identityFile',
      advanced: true,
      label: 'Private key file',
      required: false,
      // The path names a credential. REST serves it to the card UI; the MCP views withhold it
      // (`withheldFieldsFor`).
      credential: true,
      placeholder: '/home/me/.ssh/id_ed25519',
      hint: 'Optional. An absolute path to an unencrypted private key that is not group- or world-readable.'
        + ' It is offered first; an IdentityFile your ssh config lists for this host may still be offered after it.'
        + ' Not combinable with a password.',
    },
  ],
};
// Inside session.mjs's REAP_DEADLINE_MS (1500), itself inside cc's
// DEFAULT_SHUTDOWN_GRACE_MS (2000).
const REAP_TIMEOUT_MS = 1_200;
// The same on a Windows host, where every process start costs and several reaps at once
// slow each other down. It is also what ends the wait for a process there that nobody can
// read. Nothing else waits this long: `Session.shutdown` has its own deadline.
const WINDOWS_REAP_TIMEOUT_MS = 15_000;

// For the file shells' connection alone: nothing else notices that its remote is gone.
const FILE_KEEPALIVE = ['-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3'];

// A FILE SHELL. The one shell every op already needs: `dash` is no faster and
// the tooling baseline does not guarantee it.
const FILE_SHELL = '/bin/sh';

/**
 * A card's `port`: absent (undefined, null, blank) or a whole number 1-65535,
 * given as a JSON number or a string of ASCII digits. Stored as a number, so a
 * form re-sending the stored value as a string is not a change.
 * @returns {{ok:true, value:number|undefined}|{ok:false, error:string}}
 */
function portOf(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  let n;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string') {
    const t = raw.trim();
    if (t === '') return { ok: true, value: undefined };
    n = /^[0-9]+$/.test(t) ? Number(t) : NaN;
  } else n = NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    return { ok: false, error: `ssh config: 'port' must be a whole number from 1 to 65535 (got ${JSON.stringify(raw)})` };
  }
  return { ok: true, value: n };
}

export function createSshTransport({ cli, env = process.env } = {}) {
  // No I/O here, deliberately: the factory runs on the handshake path and, in
  // the backend, once per remote per card render (src/api.mjs).
  const argv0 = cli ?? sshCliArgv();

  return {
    kind: 'ssh',

    // FINAL, not "until this card". Advertising `true` obliges SIGNAL FIDELITY
    // (§5: "delivers exactly that signal"), i.e. a whole `Transport.signal`
    // seam relaying into the far host — for a capability whose only consumer at
    // the pin is one call site meaning "kill the command". `false` costs
    // nothing: the core sets `descendantsMaySurvive: true` on every exit it
    // terminated and `reap` SIGKILLs the far-side subtree anyway. The argument
    // is docker's, and lives once at kinds/docker.mjs → processGroupSignal.
    processGroupSignal: false,

    // ALWAYS TRUE, never derived from store contents: cc memoises the handshake
    // per connection generation, so a capability that flapped as remotes were
    // added would be memoised wrong. One row serves every host.
    remotes: true,

    // ALWAYS TRUE, with the per-remote answer in the frame. The argument is
    // docker's, and lives once at kinds/docker.mjs → remoteDescriptors.
    remoteDescriptors: true,

    askHost,

    // Any host not known to be something else: one that is not Windows lacks nothing.
    hasDrives: (loginShell) => !notWindows(loginShell),

    validateConfig(raw) {
      const o = asObject(raw);
      // Both become ARGV OPERANDS (`ssh <user>@<host>`), so a leading `-` would
      // make either an option — see kinds/config.mjs.
      const host = operand(o.host, 'host');
      if (!host.ok) return { ok: false, error: `ssh config: ${host.error}` };
      const user = operand(o.user, 'user', { required: false });
      if (!user.ok) return { ok: false, error: `ssh config: ${user.error}` };
      const port = portOf(o.port);
      if (!port.ok) return { ok: false, error: port.error };
      const hasPassword = o.password !== undefined && o.password !== null;
      const identityFile = typeof o.identityFile === 'string' ? o.identityFile.trim() : '';
      if (hasPassword) {
        // NOT trimmed: a password's edge spaces are part of it. One line only,
        // because askpass answers with a single line.
        if (typeof o.password !== 'string' || o.password === '') {
          return { ok: false, error: "ssh config: 'password' must be a non-empty string" };
        }
        if (/[\0\r\n]/.test(o.password)) {
          return { ok: false, error: "ssh config: 'password' must not contain a newline or NUL" };
        }
      }
      if (identityFile) {
        // ssh percent- and ${}-expands an identity path (measured, wiki §13), so
        // a literal path may contain neither.
        if (!path.isAbsolute(identityFile)) {
          return { ok: false, error: `ssh config: 'identityFile' must be an absolute path (got ${JSON.stringify(identityFile)})` };
        }
        if (/[%$]/.test(identityFile)) {
          return { ok: false, error: "ssh config: 'identityFile' must not contain '%' or '$' — ssh expands them in a key path" };
        }
        // eslint-disable-next-line no-control-regex
        if (/[\x00-\x1f\x7f]/.test(identityFile)) {
          return { ok: false, error: "ssh config: 'identityFile' must not contain control characters" };
        }
      }
      if (hasPassword && identityFile) {
        return { ok: false, error: "ssh config: give a 'password' or an 'identityFile', not both" };
      }
      return {
        ok: true,
        config: {
          host: host.value,
          ...(port.value !== undefined ? { port: port.value } : {}),
          ...(user.value ? { user: user.value } : {}),
          ...(identityFile ? { identityFile } : {}),
          ...(hasPassword ? { password: o.password } : {}),
        },
      };
    },

    // PURE. No I/O and no spawning — the core spawns what this returns, which
    // is what makes the whole argv assertable with no ssh present.
    //
    // `master: 'no'` ON EVERY OPERATION, AND THAT IS WHAT KEEPS THIS PURE.
    // `no` means "use a master if one exists, never create one" — so this path
    // multiplexes when it can, connects normally when it cannot, and needs no
    // control directory. `auto` would have to BIND one, and nothing here may
    // create it, because this function is pure. Measurements, with controls, in
    // .wiki/gotchas/ssh-controlmaster-transport.md §4-§5.
    spawnPlan(config, req) {
      const dest = destFor(config);
      const controlPath = controlPathFor(config);
      const auth = sshAuth(config, env);

      const command = req.shell !== null
        ? [SHELL_INTERPRETER, '-lc', req.shell]
        : [String(req.argv?.[0]), ...(req.argv ?? []).slice(1)];

      // THE INHERIT BRANCH MUST NOT CALL `execEnv`, and this is a trap rather
      // than a style choice. Its signature is
      // `execEnv(frameEnv, remoteId, base = process.env)` (kinds/config.mjs).
      // This kind is always `remotes:true`, so `remoteId` is always set, so
      // `execEnv(null, id)` returns `{...process.env, CC_REMOTE}` — it would
      // ship THE LAUNCHER's whole environment across the wire, destroying §7's
      // promise that an absent `env` means the far side's own PATH and
      // toolchain, and breaking every fileops script and the baseline probe.
      // `docker` avoids it the same way: by not calling it on that branch.
      const assignments = req.env === null
        ? [
            ...(req.remoteId !== null ? [`CC_REMOTE=${req.remoteId}`] : []),
            `${TOKEN_VAR}=${req.token}`,
          ]
        // REPLACE, exactly as posix_spawn does (§5's `env` row). `{}` as the
        // base so the launcher's environment cannot leak even if this branch
        // were ever reached with a null frameEnv. CC_REMOTE is overlaid AFTER
        // the replacement, so the provider's binding beats a frame-supplied one.
        : Object.entries({ ...execEnv(req.env, req.remoteId, {}), [TOKEN_VAR]: req.token })
          .map(([k, v]) => `${k}=${v}`);

      // TERMINATOR 2 — `env`'s own option section. Frame-supplied env KEYS
      // are arbitrary strings and `env` reads leading-`-` operands as ITS OWN
      // options until the first non-option operand: measured for docker,
      // `env -i '--chdir=/tmp' PATH=/usr/bin pwd` runs at /tmp and
      // `--argv0=EVIL` spoofs `$0`. NEEDED IN BOTH ENV BRANCHES — on the
      // inherit branch the assignments are ours, but `command[0]` is the
      // FRAME's argv[0] and may start with `-`.
      //
      // The nonce and `<dir>` are positional parameters of the script and never
      // begin with `-` (see `cdOperand`), and it `shift`s them off before
      // `env` sees its arguments, so neither is part of `env`'s option
      // section. The script's `cd` replaces docker's `-w`, which has no ssh
      // equivalent.
      const { command: remote, stdinHead } = execDelivery([
        req.nonce,
        cdOperand(req.cwd),
        ...(req.env === null ? [] : ['-i']),
        '--',
        ...assignments,
        ...command,
      ], req);

      return {
        file: argv0[0],
        args: [
          ...argv0.slice(1),
          ...sshBaseArgs(controlPath, { master: 'no', config }),
          ...auth.args,
          // TERMINATOR 1 — ssh's option section. Measured: WITH it, a
          // leading-dash host is refused by ssh itself (`hostname contains
          // invalid characters`); WITHOUT it, `-badhost true` makes ssh read
          // `-b` as an option, swallow `adhost`, and take the COMMAND as the
          // hostname (`ssh: Could not resolve hostname true`). Both exit 255,
          // which is why the pinning test asserts THIS argv and not stderr.
          '--',
          dest,
          // ONE element: ssh joins everything after the destination with spaces
          // and the remote login shell re-parses it, so a command split across
          // elements loses its quoting (measured).
          remote,
        ],
        // `cwd` UNSET: the frame's cwd rides in the remote command, not as the
        // host client's working directory (see SpawnPlan's typedef).
        // `env` is set ONLY for a password remote: it carries the password.
        env: auth.env,
        // NOT detached. session.#terminate reads `detached` as "a group kill
        // reached the far side"; for ssh it did not — the remote command is not
        // our OS descendant at all — so claiming it would make every terminated
        // exec falsely omit `descendantsMaySurvive`.
        detached: false,
        client: true,
        marked: true,
        ...(stdinHead ? { stdinHead } : {}),
      };
      // `stdinMode` needs nothing here: the core opens ssh's stdin. With no
      // `stdinHead`, 'ignore' gives ssh a closed stdin and 'pipe' an open one.
      // With one, ssh always gets a pipe: the head, then writeFile's base64
      // payload if there is one, then the end unless the pipe is to stay open.
      // Either way it cannot eat the launcher's frame stream. No `-n`, no `-i`.
    },

    // ONE CONNECTION FOR ALL FILE SHELLS OF A POOL, never the one commands and
    // terminals share: `MaxSessions` counts sessions per connection, so neither takes
    // room from the other.
    // - `FILE_KEEPALIVE`: a remote that went silent loses the connection, so a later
    //   operation opens another.
    // - `ProxyCommand=false`: a session the server refuses would otherwise have ssh log
    //   in by itself. With it that client fails at once.
    fileShells(config, { remoteId = null, loginShell } = {}) {
      const auth = sshAuth(config, env);
      const controlPath = path.join(controlDir(), `f${makeNonce()}`);
      let opening = null;
      const open = async (signal) => {
        requireFits(controlPath);
        await ensureControlDir();
        const refused = await readRefused(config);
        if (refused) throw refused;
        await openMaster(argv0, config, controlPath, { env, signal, extra: FILE_KEEPALIVE });
      };
      const failure = async (e) => {
        if (e instanceof ProtocolError) return e;
        const line = lineOf(e.stderr, LOGIN_REFUSED);
        if (!line) return openFailure((res) => this.classifyFailure(config, res), e);
        const refusal = new ProtocolError('EUNKNOWN', `${authRefusedText(config, line)}`
          + ' — correct the credential, then Disconnect and Connect on the card', { stderr: allOf(e.stderr) });
        await writeRefused(config, refusal);
        return refusal;
      };
      return {
        open: (signal) => {
          opening = open(signal).catch(async (e) => { throw await failure(e); });
          return opening;
        },
        close: async () => {
          if (!opening) return;
          // What it left is closed too, also when it was cut short.
          await opening.catch(() => {});
          await closeMaster(argv0, config, controlPath, env);
          // A connection that died left its socket, and no other pool uses this path.
          await fs.rm(controlPath, { force: true });
        },
        plan: (token) => {
          const { command, stdinHead } = commandDelivery(remoteCommand([
            CHDIR_SHELL, '-c', CHDIR_SCRIPT, 'sh', '/', '--',
            ...(remoteId !== null ? [`CC_REMOTE=${remoteId}`] : []),
            `${TOKEN_VAR}=${token}`,
            FILE_SHELL,
          ]), { loginShell, token });
          return {
            file: argv0[0],
            args: [
              ...argv0.slice(1), ...sshBaseArgs(controlPath, { master: 'no', config }), '-o', 'ProxyCommand=false',
              ...auth.args, '--', destFor(config), command,
            ],
            env: auth.env,
            ...(stdinHead ? { stdinHead } : {}),
          };
        },
      };
    },

    // A TERMINAL (systems-protocol.md §5, "pty exec"). `child`, because a far
    // program that dies by a signal reads as exit 255 through ssh — the same
    // code as a transport failure — while a trampoline that stays its parent
    // hands back 128+n (measured). The resize relay, because the multiplexed
    // client relays a resize late enough to lose the race to the next keystroke
    // (measured: 18/200; direct ssh 0/200).
    ptyMode: 'child',
    ptyResizeRelay: true,

    // PURE, like `spawnPlan`. `-tt` for the tty; `LogLevel=ERROR`, or ssh
    // writes "(Shared) connection to … closed." into the terminal at exit
    // (measured); escape char `none`, or `\n~.` in a paste disconnects. The
    // remote is ONE element, in which the plumbing rides `env` ahead of the
    // trampoline — on the trampoline itself, where the reap finds it. The
    // caller's env overlay is in no argv: it goes in-band over the terminal and
    // reaches the program only. The client's own env is the credential's, as
    // for every invocation.
    //
    // ON A WINDOWS HOST the command goes in-band too, as `answers.command`: the string ssh is
    // given is `terminalStarter`'s, whichever of its two shells answers.
    // `ControlMaster=no` also means a master with no room for another session costs
    // one more login and nothing else.
    ptyPlan(config, req) {
      const auth = sshAuth(config, env);
      const viaConsole = isWindows(req.loginShell);
      const { command, answers } = trampoline(req, { mode: this.ptyMode, viaConsole });
      const plain = remoteCommand([
        PTY_ENV_BIN, '--',
        ...(req.remoteId !== null ? [`CC_REMOTE=${req.remoteId}`] : []),
        `${TOKEN_VAR}=${req.token}`,
        ...command,
      ]);
      const typed = viaConsole ? typedCommand(plain) : null;
      const bare = notWindows(req.loginShell);
      if (!typed && !bare && !fitsCommandLine(plain)) {
        throw new Error(`the terminal's command is ${plain.length} characters long once quoted, and at most`
          + ` ${WINDOWS_COMMAND_MAX - CMD_GUARD.length} can be sent to an ssh host that is, or may be, Windows`);
      }
      const remote = typed ? terminalStarter(req.nonce, typed.length) : bare ? plain : CMD_GUARD + plain;
      return {
        file: argv0[0],
        args: [
          ...argv0.slice(1),
          ...sshBaseArgs(controlPathFor(config), { master: 'no', config, tty: true }),
          '-o', 'LogLevel=ERROR', '-e', 'none',
          ...auth.args,
          '--', destFor(config), remote,
        ],
        env: auth.env,
        answers: typed ? { command: typed, ...answers } : answers,
      };
    },

    // TIER 1 of the two-tier baseline probe: it reads a HOST-SIDE artifact —
    // the ControlPath socket — and never makes a round trip INTO the target,
    // because this runs on every card render.
    //
    // IT NEVER CONNECTS. `-O check` asks the socket and nothing else, so a card
    // render cannot side-effect a connection into existence.
    async reachability(config) {
      const dest = destFor(config);
      // `fingerprint` MUST be null on every non-connected answer:
      // baseline.mjs's needsProbe treats a falsy fingerprint as "probe again",
      // so a non-null one here would cache a stale verdict against a host we
      // could not reach.
      const no = (detail) => ({ connected: false, detail, fingerprint: null });

      let controlPath;
      try { controlPath = controlPathFor(config); }
      catch (e) { return no(e instanceof Error ? e.message : String(e)); }

      const res = await checkMaster(argv0, controlPath, config, env);

      if (res.error || res.code === null) {
        return no(`could not run '${argv0.join(' ')}': ${res.error?.message ?? 'no exit status'}`
          + ` (override the ssh invocation with ${SSH_ENV})`);
      }
      if (res.code !== 0) {
        // The ordinary "not connected" answer, and the measured wording for it
        // is `Control socket connect(<path>): No such file or directory`.
        return no(`no multiplexed connection to '${dest}': ${first(res.stderr) || `exit ${res.code}`}`
          + ` — the control socket is '${controlPath}' (${SSH_ENV} sets the ssh invocation)`);
      }

      // THE FINGERPRINT RECIPE IS THE ONE ALREADY LOCKED at
      // .wiki/gotchas/baseline-probe-two-tier.md: the config hash plus the
      // socket's inode and ctime. A new master means a new socket means a new
      // inode, which is exactly the property needsProbe needs — and it is NOT
      // parsed out of `Master running (pid=…)`, which would never move across a
      // reconnect that reused a pid.
      let st;
      try { st = await fs.stat(controlPath); }
      catch (e) {
        // `-O check` said yes and the socket is not there. Claiming connected
        // without a fingerprint would cache a verdict keyed on nothing.
        return no(`ssh reports a master for '${dest}' but its control socket '${controlPath}'`
          + ` cannot be read: ${e instanceof Error ? e.message : String(e)}`);
      }
      return {
        connected: true,
        detail: `multiplexed connection to '${dest}' is up`
          + ` (${first(res.stderr) || 'master running'}); control socket '${controlPath}'`,
        fingerprint: `ssh:${identityHash(config)}:${st.ino}:${Math.trunc(st.ctimeMs)}`,
      };
    },

    // The master commands, terminals and reaps share.
    async connect(config) {
      const controlPath = controlPathFor(config);
      // BEFORE ANY ssh RUNS, also for a master that is up already: in a group- or
      // world-accessible directory another local user can pre-create a socket at our
      // derivable path.
      await ensureControlDir();
      const opened = await openMaster(argv0, config, controlPath, { env });
      await fs.rm(refusedPath(config), { force: true });
      return opened;
    },

    async disconnect(config) { await closeMaster(argv0, config, controlPathFor(config), env); },

    // PROTOCOL MUST 3. A remote command is not the ssh client's OS descendant:
    // killing the local slave leaves the remote process running, so the kill
    // has to be relayed to the far side. Same token scan `docker` uses, from
    // the same module (kinds/reapscript.mjs).
    async reap(config, handle) {
      const dest = destFor(config);
      if (!dest || !handle?.token) return 0;
      let controlPath;
      try { controlPath = controlPathFor(config); }
      catch (e) { throw new Error(`reap could not address '${dest}': ${e instanceof Error ? e.message : e}`); }

      // The relay carries NO token in its own environment, so it cannot kill
      // itself — the token appears only inside the script it scans FOR.
      const windows = isWindows(handle.loginShell);
      const words = windows
        ? [SHELL_INTERPRETER, '-c', buildWindowsReapScript(handle)]
        : [REAP_SHELL, '-c', reapScriptFor(handle)];
      const { command: remote, stdinHead } = commandDelivery(remoteCommand(words), handle);
      const auth = sshAuth(config, env);
      const timeoutMs = windows ? WINDOWS_REAP_TIMEOUT_MS : REAP_TIMEOUT_MS;
      const res = await runSsh(
        argv0, [...sshBaseArgs(controlPath, { master: 'no', config }), ...auth.args, '--', dest, remote],
        { timeoutMs, env: auth.env, input: stdinHead });

      // A REAP THAT COULD NOT RUN MUST NOT READ AS A REAP THAT FOUND NOTHING.
      // From here the two are identical — no kills, exit 0 — and the difference
      // is a leaked far-side subtree versus a clean shutdown. So this throws,
      // and session.#reap REPORTS it without taking the connection down.
      // An answer counts even when the client had not closed by the limit: something else
      // can hold it open.
      const ended = reapedCount(res.stdout);
      if ((res.code === 0 || res.timedOut) && ended !== null) return ended;

      // THE ONE BENIGN FAILURE: the host is not there, so its processes went
      // with it. Recognised through the SAME classifier the exec path uses, so
      // the two cannot drift — and crying wolf on every shutdown against a
      // down host would train the warning away.
      const verdict = this.classifyFailure(config, {
        code: res.code ?? 1, stdout: res.stdout, stderr: res.stderr,
      });
      if (verdict?.code === 'ENOREMOTE') return 0;

      const why = res.stdout.startsWith(`${REAP_TAG} blind`)
        ? 'the target could not read any /proc/<pid>/environ (no `tr`, or no readable /proc)'
        : res.timedOut && !res.stdout.startsWith(REAP_TAG) ? `no answer within ${timeoutMs} ms`
          : first(res.error?.message || res.stdout || res.stderr) || `exit ${res.code}`;
      throw new Error(
        `reap could not be proved to have run on '${dest}': ${why}`
        + ' — a remote process may have survived');
    },

    classifyFailure,
  };
}
