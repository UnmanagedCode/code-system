// WHAT ssh's OWN WORDS MEAN, as an error for cc.

import { CHDIR_EXIT, CHDIR_REFUSED } from './sshcommand.mjs';
import {
  CMD_MARKER, CMD_SHELL, LOGIN_SHELL_EXIT, NO_GIT_BASH, NO_GIT_BASH_MARKER, NO_GIT_BASH_TEXT, changedShellText,
  cmdShellText, notWindows,
} from './windows.mjs';

// THE OPERATOR SEAM for a host where the ssh invocation needs to differ (a
// pinned config file, a wrapper). A WHOLE ARGV, JSON — not a path — because the
// thing that varies is the invocation, not the binary.
//
// The rationale for an env var rather than a store field or a launch flag is
// docker's, unchanged, and single-homed at docs/architecture.md → "Why the
// docker CLI is an env var rather than a store field or a launch flag".
export const SSH_ENV = 'CODE_SYSTEM_SSH';
// `env`'s own exit for a command it could not exec (a missing binary).
const ENV_EXEC_EXIT = 127;

export const first = (s) => String(s ?? '').split('\n')[0].trim();
// The WHOLE diagnostic, for the `stderr` a transport row reports to cc. ssh's
// host-key refusal spans TWO lines and writes them with CRLF (measured), and the
// first line alone is the less useful half — so these rows report all of it,
// normalised. The streams reaching classifyFailure are already capped at 512
// bytes by session.mjs and run.mjs, so there is no bound to add here.
export const allOf = (s) => String(s ?? '').replace(/\r/g, '').trim();

export function destFor(config) {
  const host = String(config?.host ?? '');
  const user = String(config?.user ?? '');
  return user ? `${user}@${host}` : host;
}
const CONNECT_FAILED = 'ssh: connect to host ';
const NO_RESOLVE = 'ssh: Could not resolve hostname ';
const BAD_HOSTNAME = 'hostname contains invalid characters';
// NONE OF THESE NEEDS TO OPEN THE STREAM: a server's banner, the known_hosts notice of a
// first connect (`KEY_RECORDED`) or ssh's own lead-in may come first (measured). So each
// is looked for on every line, and only where no command of a caller's can be speaking: a
// nested ssh prints the same bytes.
//
// The second refusal is `MaxAuthTries` exceeded.
export const LOGIN_REFUSED = /^(?:(?:\S+: )?Permission denied \([a-z,-]+\)|Received disconnect from .*: Too many authentication failures).*$/m;
const HOSTKEY_FAILED = /^Host key verification failed.*$/m;
const PTY_REFUSED = /^PTY allocation request failed.*$/m;
// A host key that differs from the recorded one. ssh's `Host key verification failed.` is
// the last line of this ~900-byte banner, past the head `classifyFailure` gets.
export const HOSTKEY_CHANGED = /^@\s+WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\s+@$/m;
// The line of `stderr` that `pattern` names.
export const lineOf = (stderr, pattern) => pattern.exec(allOf(stderr))?.[0];
// A shared connection with no room for one more session. The client says so and logs
// in on a connection of its own, so this is a failure only when that fails too.
const SESSION_REFUSED = 'Session open refused by peer';
// How a Windows console host names itself before it runs anything.
const CONSOLE_TITLE = 'conhost.exe\x07';
// A printed line that is wrapped while the screen scrolls: the console host ends the row,
// goes back to its last column and paints that character again before the rest.
const joinWrapped = (text) => text.replace(/(.)\n\x1b\[\d+;\d+H\1/g, '$1');

// The notice `accept-new` writes when it records an unknown key — FIRST on
// stderr, ahead of an auth refusal on the same dial (measured, CRLF).
const KEY_RECORDED = /^Warning: Permanently added .+ to the list of known hosts\.$/;

// ONE wording for a changed key, so `connect`'s throw and the exec path's
// EUNKNOWN cannot drift. The banner's own `ssh-keygen -R` line names the exact
// entry, but it falls past the classified head — so this names the shape.
export function changedKeyMessage(config) {
  const host = String(config?.host ?? '');
  const entry = config?.port !== undefined ? `'[${host}]:${config.port}'` : host;
  return `ssh refused '${destFor(config)}': its host key has CHANGED since it was recorded in known_hosts,`
    + ' which can mean a man-in-the-middle. Verify the new key out of band, then remove the stale entry'
    + ` from the operator's own known_hosts (ssh-keygen -R ${entry}, using the name ssh dials) and retry`;
}

// The line worth quoting from a failed dial's stderr: its first, past the
// known_hosts notice, which is never the failure.
export function failureLine(stderr) {
  return allOf(stderr).split('\n').find(line => !KEY_RECORDED.test(line)) ?? '';
}

// `env` failing to exec the command opens stderr with this (GNU `env: 'x': No
// such file or directory`, BusyBox `env: can't execute 'x': …`).
const ENV_PREFIX = 'env: ';
// GNU `env` follows its refusal with this second line when the command name
// contains whitespace (measured, exit 127). The ONE trailing line the 127 arm
// permits; any other second line is the command's own output.
const ENV_SHEBANG_HINT = 'env: use -[v]S to pass options in shebang lines';

// What to fix when authentication is refused: the card's own credential when it
// has one, the operator's ssh config otherwise.
function authAdvice(config) {
  if (config?.password) return 'Check the password stored on this remote\'s card';
  if (config?.identityFile) {
    return `Check that the key file '${config.identityFile}' is authorized for this user on the host`;
  }
  return `Fix it in the operator's own ~/.ssh/config or ssh agent (${SSH_ENV} sets the whole ssh invocation)`;
}

export const authRefusedText = (config, line) => `ssh could not authenticate to '${destFor(config)}' — the host is reachable`
  + ` but this provider was refused. ${authAdvice(config)}: ${line}`;

// THE TRANSPORT'S OWN ERROR VOCABULARY, read once. An unreachable host
// cannot be caught by remotes.mjs — the store record exists, so the lookup
// succeeds and the failure appears only as a non-zero exit of ssh.
//
// EVERY ROW IS GUARDED ON AN EMPTY STDOUT PLUS ssh's OWN WORDING, ANCHORED,
// because EXIT 255 ON ITS OWN CLASSIFIES NOTHING: ssh forwards a remote
// command's exit status verbatim, so a command may itself exit 255
// (measured). A wording that opens the stream is matched with `startsWith`, any
// other on whichever line it stands (`lineOf`). The measurements live in
// .wiki/gotchas/ssh-controlmaster-transport.md, the contract and the
// residual limitation in docs/protocol.md.
export function classifyFailure(config, { code, stdout = '', stderr = '', stderrTail = '', terminal = false, loginShell, started }) {
  const host = String(config?.host ?? '');
  const dest = destFor(config);

  // A TERMINAL THAT ENDED BEFORE ANYTHING OF OURS SPOKE, on a host that may be
  // Windows. No command of a caller's has run, so the words may stand anywhere,
  // and the exit code says nothing: under a tty that host's is 0 for whatever ran.
  if (terminal && !notWindows(loginShell)) {
    const answer = (message) => ({ code: 'EUNKNOWN', message });
    const printed = joinWrapped(stderrTail);
    if (printed.includes(NO_GIT_BASH_MARKER)) return answer(NO_GIT_BASH_TEXT);
    if (printed.includes(CMD_MARKER)) return answer(cmdShellText(dest));
    // Looked for at the start as well: a bash prints all its variables after it.
    if (stderr.includes(CONSOLE_TITLE) || stderrTail.includes(CONSOLE_TITLE)) return answer(changedShellText(dest));
    if (code === 255 && stderrTail.includes(SESSION_REFUSED)) {
      return answer(`the shared ssh connection to '${dest}' has no room for another session, and a connection of`
        + ` its own failed: ${allOf(stderrTail).split('\n').at(-1)}`);
    }
  }

  // `started`: a refusal of ssh's own comes before the command, never from it.
  if (code === 255 && stdout === '' && started !== true) {
    // THE HOST IS NOT THERE. All three measured, all opening stderr.
    if (stderr.startsWith(CONNECT_FAILED) || stderr.startsWith(NO_RESOLVE)) {
      return {
        code: 'ENOREMOTE',
        message: `ssh cannot reach host '${host}': ${first(stderr)}`,
        stderr: allOf(stderr),
      };
    }
    if (stderr.startsWith(BAD_HOSTNAME)) {
      return {
        code: 'ENOREMOTE',
        message: `ssh refused the configured host '${host}' as a hostname: ${first(stderr)}`,
        stderr: allOf(stderr),
      };
    }
    // A TERMINAL REFUSED BY THE SERVER (`PermitTTY no`) on a DIRECT
    // connection: under `-tt` ssh refuses it itself and never runs the
    // command (measured, OpenSSH 10). Through a multiplexed master it runs
    // the command tty-less instead, which the trampoline answers.
    const ptyLine = lineOf(stderr, PTY_REFUSED);
    if (ptyLine) {
      return { code: 'EPTY', message: `'${dest}' refused this provider a terminal: ${ptyLine}`, stderr: allOf(stderr) };
    }
    // OUR ACCESS FAILING IS NOT THE REMOTE BEING ABSENT, so never
    // ENOREMOTE: that would send a user to rebuild a host that is fine.
    const authLine = lineOf(stderr, LOGIN_REFUSED);
    if (authLine) {
      return {
        code: 'EUNKNOWN',
        message: authRefusedText(config, authLine),
        stderr: allOf(stderr),
      };
    }
    // THE known_hosts POLICY, surfacing. `accept-new` records an unknown
    // key, so the one refusal it makes is a CHANGED key — matched on the
    // banner's opening, because the classic wording is past the head.
    if (lineOf(stderr, HOSTKEY_CHANGED)) {
      return { code: 'EUNKNOWN', message: changedKeyMessage(config), stderr: allOf(stderr) };
    }
    // An UNKNOWN key refused: strict checking the operator forced through
    // CODE_SYSTEM_SSH (their options precede ours, and ssh keeps the first
    // value). Both measured shapes are accepted: `Host key verification
    // failed.` alone (`ask`), and the same line preceded by `No ED25519
    // host key is known for <ip> and you have requested strict checking.`
    // with both lines in CRLF (`yes`). The MATCHED line is what the message
    // quotes — stderr's first line is the less diagnostic half here.
    const hostkeyLine = lineOf(stderr, HOSTKEY_FAILED);
    if (hostkeyLine) {
      return {
        code: 'EUNKNOWN',
        message: `ssh could not verify the host key for '${dest}' under the strict checking`
          + ` ${SSH_ENV} requests — add the key to the operator's own known_hosts out of band`
          + ` (e.g. ${config?.port !== undefined ? `ssh-keyscan -p ${config.port}` : 'ssh-keyscan'}),`
          + ` then retry: ${hostkeyLine}`,
        stderr: allOf(stderr),
      };
    }
  }

  // §5's "a command that never started is an `error` frame, not an `exit`
  // frame", in TWO arms that each need their own code AND their own bytes,
  // so a command's own 125/127 is not read as ours:
  //  - the trampoline refusing the cwd: OUR marker opens stderr at our own
  //    exit code, so a nested `env` emitting 125 can no longer pass;
  //  - `env` failing to exec: exit 127 and a stderr opening `env: ` that is
  //    a SINGLE line (plus GNU's whitespace hint), so a chatty command's
  //    own 127 cannot.
  // Both are printed behind the start mark, and what cmd.exe says never is.
  // What stays unseparable is a command whose only act is a nested failing
  // `env`: it prints those same bytes at 127 (docs/protocol.md).
  if (stdout === '') {
    // THE LOGIN SHELL IS cmd.exe and ran nothing of ours: the guard's answer, and
    // the starter's when there is no Git Bash to run. `reason` is for the
    // baseline probe, which acts on both.
    if (started !== true && code === LOGIN_SHELL_EXIT && stderr.startsWith(CMD_MARKER)) {
      return { code: 'EUNKNOWN', reason: CMD_SHELL, message: cmdShellText(dest), stderr: allOf(stderr) };
    }
    if (started !== true && code === LOGIN_SHELL_EXIT && stderr.startsWith(NO_GIT_BASH_MARKER)) {
      return { code: 'EUNKNOWN', reason: NO_GIT_BASH, message: NO_GIT_BASH_TEXT, stderr: allOf(stderr) };
    }
    const refused = code === CHDIR_EXIT && stderr.startsWith(CHDIR_REFUSED);
    const [, ...rest] = allOf(stderr).split('\n');
    const unexecable = code === ENV_EXEC_EXIT && stderr.startsWith(ENV_PREFIX)
      && (rest.length === 0 || (rest.length === 1 && rest[0] === ENV_SHEBANG_HINT));
    if (started !== false && (refused || unexecable)) {
      return { code: 'ENOENT', message: first(stderr), stderr: allOf(stderr) };
    }
  }

  // The common case by far: the failure is the command's own.
  return null;
}
