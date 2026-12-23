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
//
// THE ONE THING SSH DOES NOT SHARE WITH DOCKER: `docker exec` takes an ARGV,
// while `ssh` takes a SHELL STRING — everything after the destination is joined
// with spaces and re-parsed by the remote user's login shell. Measured: passing
// `/bin/sh -c 'pwd; echo $CC_REMOTE'` as separate argv elements ran
// `/bin/sh -c pwd` and then evaluated `echo $CC_REMOTE` in the LOGIN shell,
// where it was unset. So the whole remote command is built ONCE by
// `remoteCommand` (each word through `wireQuote`, behind one leading space) and
// handed over as a SINGLE argv element. Git Bash on Windows rewrites and cuts that
// string before it parses it: `wireQuote` spells around the first, `commandDelivery`
// goes round the second. cmd.exe, Windows' own login shell, cannot parse it at all
// and runs pieces of it: `commandDelivery` is also what keeps every string away
// from it, and what starts Git Bash there instead.
// See .wiki/gotchas/ssh-controlmaster-transport.md for every measurement.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asObject, cdOperand, execEnv, operand, operatorError } from './config.mjs';
// `shellQuote` is for `wireQuote` and `remoteCommand` alone.
import { makeNonce, shellQuote } from '../fileops.mjs';
// The kill relay's far-side script is SHARED with `docker`: identical
// mechanism, identical reason (a far-side child is not this process's OS
// descendant).
import { CMD_SHELL, NO_GIT_BASH, NO_GIT_BASH_TEXT, changedShellText, cmdShellText, isWindows } from '../hostos.mjs';
import { PTY_INPUT_WINDOW_BYTES, ProtocolError } from '../protocol.mjs';
import { openFailure } from '../shell.mjs';
import { REAP_TAG, TOKEN_VAR, reapScriptFor, reapedCount } from './reapscript.mjs';
import { PTY_ENV_BIN } from './ptyscript.mjs';
import { buildWindowsReapScript, readWindowsReap } from './winreap.mjs';

// THE ONE PLACE an ssh remote command string is made. Every builder hands it
// WORDS, never a pre-joined string.
// The leading space: Win32-OpenSSH, with Git Bash as its default shell, drops every
// argument after the first word of a command that BEGINS with `'` (measured),
// and shellQuote always opens with one. A POSIX login shell skips leading
// blanks, so Linux targets parse the identical argv.
//
// NO LITERAL CR IN IT, because Git Bash ignores one in script text. Words holding
// one go as a single word, spelled for a POSIX shell with `$2` for each CR, that
// a `/bin/sh` puts back together. The login shell never spells a CR itself:
// `"$( )"` is not fish syntax before 3.4, and later versions lose track of the
// quotes that follow it.
function remoteCommand(words) {
  if (words.some(w => String(w).includes('\r'))) {
    const inner = words.map(w => shellQuote(w).replaceAll('\r', `'"$2"'`)).join(' ');
    return remoteCommand([POSIX_SHELL, '-c', CR_SCRIPT, 'sh', inner]);
  }
  return ` ${words.map(wireQuote).join(' ')}`;
}

const POSIX_SHELL = '/bin/sh';
// `$1` the command, `$2` a CR. No shell variables, for the reason given at
// `CHDIR_SCRIPT`; `exec`, so the far process tree is the one without it.
const CR_SCRIPT = 'set -- "$1" "$(printf "\\r")"; eval "exec $1"';

// ONE SPELLING, EXACT ON EVERY HOST WE SERVE. `shellQuote`'s, except that these
// backslashes leave the single quotes, each as `"\\"`:
// - a run of two or more: Git Bash's runtime halves it, unless a `"` follows it
//   directly, and fish reads `\\` as an escape inside single quotes;
// - one in front of a `'` or at the end of the word: there it would stand before
//   a closing quote, which fish reads as an escaped one, and the text after it
//   would run as commands.
// POSIX shells and fish read `"\\"` alike. A word with no backslash is spelled as
// `shellQuote` spells it, and so is a lone backslash anywhere else.
function wireQuote(word) {
  // Every second piece is a run the pattern caught.
  return String(word).split(/(\\{2,}|\\(?='|$))/)
    .map((piece, i) => (i % 2 === 1 ? '"\\\\"'.repeat(piece.length) : shellQuote(piece)))
    .join('');
}

// THE LONGEST COMMAND STRING SENT ON THE COMMAND LINE to a host that may be
// Windows, everything included. Git Bash's runtime keeps only the first 8,186 characters, reports
// nothing, and may run what is left. `.length` counts at least as many.
const WINDOWS_COMMAND_MAX = 8000;
// The most bytes sent the other way, over stdin. A multi-megabyte argument can
// leave a process on the target that `kill -9` does not end.
const LONG_COMMAND_MAX = 1024 * 1024;
// That shell's exit code when it could not read the whole command.
const COMMAND_CUT_EXIT = 125;

// WHAT cmd.exe SAYS INSTEAD OF RUNNING ANYTHING, at our own exit code. Each opens
// stderr, which is how `classifyFailure` tells it from a command's own words.
const LOGIN_SHELL_EXIT = 125;
const CMD_MARKER = 'code-system: this login shell is cmd.exe';
const NO_GIT_BASH_MARKER = 'code-system: Git Bash was not found';

// WHAT BOTH FIXED LINES OPEN WITH. To cmd.exe, a `set` that does nothing, and then
// the commands behind the `&`. To every shell we serve, a `set` that does nothing
// and a comment: bash and dash set positional parameters of a shell that has none,
// fish sets a variable of its own.
const CMD_ONLY = 'set "code_system" "x=" # & ';
const cmdSays = (marker) => `echo ${marker}>&2& exit ${LOGIN_SHELL_EXIT}`;

// THE GUARD, in front of a command string for a host that may answer with cmd.exe.
// `cmd.exe /c` stops at the first newline, so it never sees the string itself.
const CMD_GUARD = `${CMD_ONLY}${cmdSays(CMD_MARKER)}\n`;

// THE STARTER, the whole command string for a host known to answer with cmd.exe: it
// runs the first Git Bash it finds, which reads the command from stdin (`stdinHead`).
// - FULL PATHS ONLY. `bash` by name is WSL's.
// - The user's own Git first. On PATH there is only `git.exe`, as Git's installer
//   puts its `cmd` folder there and not the one with bash.
// - `bin\bash.exe` sets up PATH, as it does when it is the default shell.
// - The second line is for a host that has gone back to Git Bash since.
// EVERY CHARACTER WAS RUN ON A REAL HOST: tests/windowsSsh.mjs has it spelled out.
const CMD_STARTER = `${CMD_ONLY}(for %I in ("%LOCALAPPDATA%\\Programs\\Git\\bin\\bash.exe"`
  + ' "%ProgramFiles%\\Git\\bin\\bash.exe") do @if exist %I (%I & exit)) & (for %I in (git.exe) do'
  + ' @if not "%~$PATH:I"=="" if exist "%~dp$PATH:I..\\bin\\bash.exe" ("%~dp$PATH:I..\\bin\\bash.exe" & exit))'
  + ` & ${cmdSays(NO_GIT_BASH_MARKER)}\nexec /bin/bash`;

// What that Git Bash reads first.
// - THE BRACES: bash runs nothing of a group it has not read to the end, so a copy
//   cut short is a syntax error.
// - Bash reads a script from a pipe byte by byte, so what follows is left for the
//   command.
// - `~/.bashrc`, because bash reads it for a command it is given as an argument
//   under sshd, so a PATH set there works whichever shell answers.
// - `SHELL` names cmd.exe there, and a program that starts it would get that.
const starterHead = (run) => `{ [ -r ~/.bashrc ] && . ~/.bashrc </dev/null\nexport SHELL="$BASH"\n${run}\n}\n`;

// `RUN_SCRIPT` IN THAT GIT BASH ITSELF: another shell in between would cost a process,
// which is slow there. What `~/.bashrc` left in this shell is undone where it would
// change how the script runs or ends; none of it reaches the command either way.
const runInPlace = (words) => `trap - EXIT ERR DEBUG; set +euxv -- ${words.map(wireQuote).join(' ')}\n${RUN_SCRIPT}`;

// THE WHOLE COMMAND STRING OF A TERMINAL ON A WINDOWS HOST. It finds a Git Bash as
// `CMD_STARTER` does, which says it is there with a title (`findMarker`'s `command`)
// and reads the real command from the terminal, as base64 (`typedCommand`). One
// string for every shell that may read it:
// - cmd.exe reads the first line only. `eval$IFS$1` is an unknown command to it, and
//   then it runs the first Git Bash it finds.
// - Git Bash started by sshd gets the first WORD as its script and the next ones as
//   `$0` and `$1`: `eval$IFS$1` runs `$1`.
// - A POSIX shell given the whole string (WSL's own sshd) has an empty `eval` and a
//   comment on line 1, and runs line 2.
//
// THE CONSOLE HOST TAKES THE LINE APART AND PUTS IT TOGETHER AGAIN, with quotes only
// round an argument that holds a space, before cmd.exe expands a `%NAME%`; and Git
// Bash's runtime expands `{ } * ? [` in an unquoted one. So:
// - every quoted argument on line 1 holds a space, for which `\ \..` is there: it
//   names the same folder;
// - each search stands in parentheses of its own, or what follows belongs to its `if`,
//   and a parenthesis has a space on both sides;
// - the first word has no brace, and `terminalReader`'s text has no `"`, `%`, `!`,
//   brace, `*`, `?`, `[` and no backslash at its end.
// Nothing of a caller's is in it. EVERY CHARACTER WAS RUN ON A REAL HOST:
// tests/windowsSsh.mjs has it spelled out.
function terminalStarter(nonce, bytes) {
  const read = terminalReader(nonce, bytes);
  const onPath = '%~dp$PATH:I..\\ \\..\\bin\\bash.exe';
  return `eval$IFS$1 # "${read}" & ( for %I in ( "%LOCALAPPDATA%\\ \\..\\Programs\\Git\\bin\\bash.exe"`
    + ` "%ProgramFiles%\\ \\..\\Git\\bin\\bash.exe" ) do @if exist %I ( %I -c "${read}" & exit ) )`
    + ` & ( for %I in ( git.exe ) do @if not "%~$PATH:I " == " " if exist "${onPath}" ( "${onPath}" -c "${read}" & exit ) )`
    + ` & echo ${NO_GIT_BASH_MARKER}\n${remoteCommand([POSIX_SHELL, '-c', read])}`;
}

// The terminal is raw and silent before anything is typed, as for the environment.
const terminalReader = (nonce, bytes) => `g=$(stty -g); stty raw -echo; echo -ne '\\033]0;${nonce} COMMAND\\007';`
  + ` s=$(head -c ${bytes} | base64 -d); stty $g; IFS=; set -f; eval $s`;

// What it reads. The braces and `SHELL` are `starterHead`'s, for the same reasons. A cut
// that takes only the closing newline, or the padding, still leaves the whole group: then
// the trampoline runs, and no program starts, as it waits for the environment and the go.
function typedCommand(plain) {
  const typed = Buffer.from(Buffer.from(`{ export SHELL="\${BASH:-$SHELL}"\nexec${plain}\n}\n`).toString('base64'));
  if (typed.length > PTY_INPUT_WINDOW_BYTES) {
    throw new Error(`the terminal's command is ${typed.length} bytes long once encoded, and at most`
      + ` ${PTY_INPUT_WINDOW_BYTES} can be typed into a terminal on a Windows host`);
  }
  return typed;
}

/** Whether `loginShell` rules cmd.exe and the Windows limits out. */
const notWindows = (loginShell) => loginShell === 'posix';
const fitsCommandLine = (remote) => CMD_GUARD.length + remote.length <= WINDOWS_COMMAND_MAX;

function onStdin(text) {
  // Bash drops a NUL, which would run a different command. Node refuses one on
  // the command line.
  if (text.includes('\0')) throw new Error('a command cannot contain a NUL byte');
  const stdinHead = Buffer.from(text);
  if (stdinHead.length > LONG_COMMAND_MAX) {
    throw new Error(`the command is ${stdinHead.length} bytes long, and at most ${LONG_COMMAND_MAX} bytes can be`
      + ' sent to an ssh host that is, or may be, Windows. Put the data in a file or on stdin instead');
  }
  return stdinHead;
}

/**
 * How `remote` reaches the far shell that parses it, by the stored
 * `baseline.loginShell`. EVERY COMMAND STRING GOES THROUGH HERE, a terminal's
 * excepted (`ptyPlan`), so that cmd.exe is never given a caller's text.
 *
 * | `loginShell` | sent |
 * |---|---|
 * | `posix` | `remote` as it is |
 * | `cmd` | the starter, `remote` on stdin (an exec's: `execDelivery`) |
 * | any other, or none | the guard and `remote`; when it could be cut there, the guard and a short fixed command that reads `remote` from stdin |
 *
 * That fixed command reads exactly its bytes and leaves the rest of stdin to it:
 * - `/bin/sh -c` PARSES IT, not the login shell, which need not be a POSIX one
 *   (fish) and is asked for no more than any other command asks of it. So
 *   the script holds no `'`, `!`, backslash or newline. No `exec` in front:
 *   other commands have none.
 * - THE TOKEN AT THE END, a shell comment, is the proof it arrived whole: a
 *   client killed mid-send leaves a prefix, and a prefix runs nothing.
 * - `exec` puts the command in that `/bin/sh`'s place, so the far process tree
 *   is the one a command-line exec leaves.
 * - `head` comes from the login shell's PATH. The check for a missing one is a
 *   builtin on the failing branch, so it starts no process. BusyBox's reads past
 *   its count, so a payload behind a long command is lost there; the write script
 *   checks its size and refuses.
 * - No shell variables, for the reason given at `CHDIR_SCRIPT`.
 *
 * @returns {{command:string, stdinHead?:Buffer}}
 */
function commandDelivery(remote, { loginShell, token }) {
  if (notWindows(loginShell)) return { command: remote };
  if (loginShell === 'cmd') return { command: CMD_STARTER, stdinHead: onStdin(starterHead(`exec${remote}`)) };
  if (fitsCommandLine(remote)) return { command: CMD_GUARD + remote };
  const stdinHead = onStdin(`${remote} #${token}`);
  return {
    command: CMD_GUARD + remoteCommand([POSIX_SHELL, '-c',
      `set -- "$(head -c ${stdinHead.length})"; case $1 in *" #${token}") eval "exec $1";; esac; `
      + 'if command -v head >/dev/null; then echo "code-system: the command did not arrive whole";'
      + ' else echo "code-system: a command this long needs head on the PATH of the login shell"; fi >&2;'
      + ` exit ${COMMAND_CUT_EXIT}`]),
    stdinHead,
  };
}

/** The same for `RUN_SCRIPT` with these parameters. Git Bash ignores a CR in a script. */
function execDelivery(words, req) {
  if (req.loginShell === 'cmd' && !words.some(w => String(w).includes('\r'))) {
    return { command: CMD_STARTER, stdinHead: onStdin(starterHead(runInPlace(words))) };
  }
  return commandDelivery(remoteCommand([CHDIR_SHELL, '-c', RUN_SCRIPT, 'sh', ...words]), req);
}

// THE OPERATOR SEAM for a host where the ssh invocation needs to differ (a
// pinned config file, a wrapper). A WHOLE ARGV, JSON — not a path — because the
// thing that varies is the invocation, not the binary.
//
// The rationale for an env var rather than a store field or a launch flag is
// docker's, unchanged, and single-homed at docs/architecture.md → "Why the
// docker CLI is an env var rather than a store field or a launch flag".
export const SSH_ENV = 'CODE_SYSTEM_SSH';

// WHAT THE CARD UI RENDERS FOR THIS KIND, and the one home for its human label
// — see the same block in kinds/docker.mjs.
export const KIND_META = {
  label: 'SSH hosts',
  identityField: 'host',
  // A mirror of the whole host is the useful default, as for a container. Applied AT
  // REGISTRATION ONLY (`mirrorsByDefault`).
  mirrorByDefault: true,
  // THIS KIND OFFERS `channelPlan`, so its card carries a channel cap
  // (`hasChannelPool`). tests/kindmeta.test.mjs pins the flag to the method.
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
// Inside session.mjs's REAP_DEADLINE_MS (1500), itself inside cc's
// DEFAULT_SHUTDOWN_GRACE_MS (2000).
const REAP_TIMEOUT_MS = 1_200;
// The same on a Windows host, where every process start costs and several reaps at once
// slow each other down. Room for a login and for all of `winreap.mjs`'s own limits, so
// that the script gives up first and says why. Nothing waits this long:
// `Session.shutdown` has its own deadline.
const WINDOWS_REAP_TIMEOUT_MS = 15_000;
// What a reap's own delivery may add to the age of the command it looks for.
const REAP_DELIVERY_MS = 10_000;

// Seconds, for ssh's own ConnectTimeout. Half of criterion 10: nothing waits on
// TCP past this, so an unreachable host answers ENOREMOTE in seconds rather
// than hanging past cc's deadline.
const CONNECT_TIMEOUT_S = 5;

// A FINITE idle expiry, so a master orphaned by a crashed launcher reaps
// itself. `yes` or `0` would persist for ever.
const CONTROL_PERSIST = '600';

// For the file shells' connection alone: nothing else notices that its remote is gone.
const FILE_KEEPALIVE = ['-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3'];

// Linux `sun_path` is 108 bytes including the NUL, so 107 are usable. We refuse
// well inside it: a truncated socket path is a DIFFERENT socket for the
// launcher than for the backend, which is the one thing the no-IPC design
// cannot tolerate.
export const CONTROL_PATH_MAX = 100;

// ABSOLUTE, all of them. One layer of resolution is unavoidable and is stated
// rather than hidden — ssh hands our single string to the remote user's LOGIN
// shell, which tokenizes it — but everything after that point depends on
// neither side's PATH. `/bin/bash` is also exactly what our baseline probe
// requires (`[ -x /bin/bash ]`, src/baseline.mjs), so two kinds cannot answer
// the same probe with different interpreters.
//
// `/bin/sh` ENTERS THE CWD and `env` COMPOSES THE ENVIRONMENT. `env --chdir` is
// GNU coreutils >= 8.28 only, so BusyBox, BSD and older GNU targets would fail
// every exec; `RUN_SCRIPT` and `CHDIR_SCRIPT` need only a POSIX `/bin/sh` and an
// `env` that honours `-i` and `--`.
const SHELL_INTERPRETER = '/bin/bash';
const ENV_BIN = '/usr/bin/env';
// `/bin/sh` (not the login shell) for the reason fileops uses it: no profile
// output ahead of the script's first line. Also the reap relay's shell.
const REAP_SHELL = '/bin/sh';
const CHDIR_SHELL = '/bin/sh';

// Our exit code and the opening bytes of stderr when the cwd cannot be entered.
// The marker is OURS and opens stderr at byte 0, so it survives the 512-byte
// head `classifyFailure` is handed however long the cwd is; the login shell's
// own `cd` wording (which varies by shell) only ever follows it.
const CHDIR_EXIT = 125;
const CHDIR_REFUSED = 'code-system: cannot change directory to ';
// `env`'s own exit for a command it could not exec (a missing binary).
const ENV_EXEC_EXIT = 127;

// THE HELD SHELL. The one shell every op already needs: `dash` is no faster and
// the tooling baseline does not guarantee it.
const CHANNEL_SHELL = '/bin/sh';

// THE LARGEST PAYLOAD A CHANNEL CARRIES. The channel's watchdog counts the bytes
// this side has handed over, and an ssh client takes about 2 MiB before the far
// side reads them: the rest of a large upload then looks silent and a healthy
// write is killed. This much stays inside the watchdog down to about 26 kB/s.
const CHANNEL_MAX_PAYLOAD_BYTES = 256 * 1024;

// ENTERS THE HELD CHANNEL'S CWD and becomes its shell, which frames every operation
// itself. The positional parameters are `<dir> [-i] -- <assignments…> <command…>`.
// - `-P`: physical resolution, as chdir(2) does through `symlink/..`.
// - The first `cd` has stderr discarded and the marker is printed FIRST. The
//   second `cd` runs inside `$( )`, so it changes no state; it only borrows the
//   shell's own diagnostic for the message.
// - NO shell variables: one already exported by the far side's environment
//   would be changed here and inherited by the command.
// - `$1` is positional after `-c <string> <$0>`: sh parses no options there.
// - No `'`, `!` or newline, so the login shell's single tokenization is the only
//   transformation the script undergoes.
const CHDIR_SCRIPT = '[ -n "$1" ] && cd -P -- "$1" 2>/dev/null || { printf "'
  + `${CHDIR_REFUSED}%s: %s\\n" "$1" "$(cd -P -- "$1" 2>&1)" >&2; exit ${CHDIR_EXIT}; }; shift; `
  + `exec ${ENV_BIN} "$@"`;

// RUNS AN EXEC'S COMMAND, stays its parent, and prints the marks of completion.mjs
// round it, because ssh's own exit status does not prove how the command ended: 255 is
// also ssh's for a connection that is gone, and Win32-OpenSSH answers 0 for a shell that
// was killed. The positional parameters are `<nonce>` and then `CHDIR_SCRIPT`'s, whose
// rules for the text and for `cd` hold here too.
// - The command runs in a SUBSHELL that `exec`s it, so its signals and open files are
//   what they are without this script. Its stderr goes round the group through fd 3; the
//   group's own is discarded, as a shell prints `Killed` and the whole command line there,
//   token included.
// - `trap :` keeps this shell alive through a command's `kill 0`. A subshell puts a
//   trapped signal back, so the command inherits nothing.
// - `command cd`: a function named `cd` that the environment brings is not `cd`.
// - Each mark is one short write with no newline, so nothing lands inside it. The end
//   mark on stdout may fail, when that is closed; the client then reports a loss.
const RUN_SCRIPT = 'trap : HUP INT QUIT TERM; printf "\\001CC%s+" "$1" >&2; '
  + '{ if [ -n "$2" ] && command cd -P -- "$2" 2>/dev/null; then '
  + `(shift 2; exec ${ENV_BIN} "$@") 2>&3 3>&-; `
  + `else printf "${CHDIR_REFUSED}%s: %s\\n" "$2" "$(command cd -P -- "$2" 2>&1)" >&3; (exit ${CHDIR_EXIT}); fi; `
  + 'set -- "$1" "$?"; } 3>&2 2>/dev/null; '
  + 'printf "\\001CC%s-%s;" "$1" "$2" 2>/dev/null; printf "\\001CC%s-%s;" "$1" "$2" >&2; exit "$2"';

/**
 * The per-uid directory the ControlPath sockets live in. NOT a bare /tmp entry —
 * see `ensureControlDir` for what the directory's ownership and mode buy.
 */
export function controlDir() {
  return path.join(os.tmpdir(), `code-system-ssh-${process.getuid()}`);
}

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

/** The 20-hex identity of a connection target, and the whole of what keys it. */
function identityHash(config) {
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

function requireFits(p) {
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

const first = (s) => String(s ?? '').split('\n')[0].trim();
// The WHOLE diagnostic, for the `stderr` a transport row reports to cc. ssh's
// host-key refusal spans TWO lines and writes them with CRLF (measured), and the
// first line alone is the less useful half — so these rows report all of it,
// normalised. The streams reaching classifyFailure are already capped at 512
// bytes by session.mjs and run.mjs, so there is no bound to add here.
const allOf = (s) => String(s ?? '').replace(/\r/g, '').trim();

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

function destFor(config) {
  const host = String(config?.host ?? '');
  const user = String(config?.user ?? '');
  return user ? `${user}@${host}` : host;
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
function runSsh(cli, args, { timeoutMs, env, abort, input }) {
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
function checkMaster(cli, controlPath, config, env, { timeoutMs = CHECK_TIMEOUT_MS, abort } = {}) {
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
const CONNECT_FAILED = 'ssh: connect to host ';
const NO_RESOLVE = 'ssh: Could not resolve hostname ';
const BAD_HOSTNAME = 'hostname contains invalid characters';
// NEITHER OF THESE TWO OPENS THE STREAM (measured), which is what makes them
// the awkward pair. ssh prefixes the auth refusal with `<dest>: ` on its own
// line, and prefixes the host-key refusal with a whole extra LINE when strict
// checking is requested explicitly. Either may also follow the known_hosts
// notice a first connect writes (`KEY_RECORDED`).
//
// So they are matched PER LINE, and only within ssh's own opening — see
// `sshOwnLine`. An unanchored `includes` was the only thing that accepted both
// measured shapes, and it also accepted a NESTED ssh inside a caller's own
// command: a submodule fetch or a jump host printing these exact bytes to its
// own stderr, exiting non-zero with an empty stdout. Reporting that as OUR
// transport failing swallows the command's own exit status and sends the
// operator to fix their `~/.ssh/config` for somebody else's failure.
const AUTH_DENIED = /^(\S+: )?Permission denied \([a-z,-]+\)/;
const HOSTKEY_FAILED = /^Host key verification failed/;
const PTY_REFUSED = /^PTY allocation request failed/;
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

// The lead-in lines measured in front of the pair above: strict checking's
// unknown-key line, and the known_hosts notice. Deliberately not a general
// "lines ssh might write" list: every entry here is a line a command's own
// output is allowed to have in front of a match, so an unmeasured one is a hole
// rather than robustness.
const SSH_PREAMBLE = [/^No \S+ host key is known for .* strict checking\.$/, KEY_RECORDED];

// ssh's refusal of a host key that differs from the recorded one OPENS with
// these two lines (measured, CRLF). Its `Host key verification failed.` is the
// last line of ~900 bytes — past the 512-byte head session.mjs and run.mjs hand
// `classifyFailure` — so the banner's opening is the only anchor that reaches it.
const CHANGED_BANNER = [/^@+$/, /^@\s+WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\s+@$/];

function hostKeyChanged(stderr) {
  const [a = '', b = ''] = allOf(stderr).split('\n');
  return CHANGED_BANNER[0].test(a) && CHANGED_BANNER[1].test(b);
}

// ONE wording for a changed key, so `connect`'s throw and the exec path's
// EUNKNOWN cannot drift. The banner's own `ssh-keygen -R` line names the exact
// entry, but it falls past the classified head — so this names the shape.
function changedKeyMessage(config) {
  const host = String(config?.host ?? '');
  const entry = config?.port !== undefined ? `'[${host}]:${config.port}'` : host;
  return `ssh refused '${destFor(config)}': its host key has CHANGED since it was recorded in known_hosts,`
    + ' which can mean a man-in-the-middle. Verify the new key out of band, then remove the stale entry'
    + ` from the operator's own known_hosts (ssh-keygen -R ${entry}, using the name ssh dials) and retry`;
}

// The line worth quoting from a failed dial's stderr: its first, past the
// known_hosts notice, which is never the failure.
function failureLine(stderr) {
  return allOf(stderr).split('\n').find(line => !KEY_RECORDED.test(line)) ?? '';
}

/**
 * The matched line, iff it is one of ssh's OWN opening lines — i.e. every line
 * before it is itself a line ssh wrote. Null once a command's own output has
 * got there first.
 *
 * This is the ANCHOR-THEN-REFINE shape `docker.mjs` uses, generalised over that
 * one preamble.
 *
 * WHAT IT GUARANTEES, exactly: the wording must be part of ssh's own OPENING.
 * That stops a CHATTY command from reaching these rows, and stops a mid-line or
 * mid-stream occurrence — which was the reachable half of the hazard.
 *
 * A nested `ssh`/`scp`/git-over-ssh inside a caller's own command prints these exact
 * bytes too. For an exec, `started` keeps it out: the rows below read only what came
 * before the command. A held channel has no such mark, but no caller's command has run
 * when its open fails.
 *
 * @returns {string|null} the matched line, normalised (no CR)
 */
function sshOwnLine(stderr, pattern) {
  for (const line of allOf(stderr).split('\n')) {
    if (pattern.test(line)) return line;
    if (!SSH_PREAMBLE.some(p => p.test(line))) return null;
  }
  return null;
}
// A LOGIN REFUSED, on any line of a failed channel open's stderr: a server's own
// banner may come first there, and no command of a caller's has run, so no
// nested ssh can be speaking. The second is measured against OpenSSH_10.0p2 with
// `MaxAuthTries` exceeded, which `classifyFailure` does not name.
const LOGIN_REFUSED = [
  /^(\S+: )?Permission denied \([a-z,-]+\)/m,
  /^Received disconnect from .*: Too many authentication failures/m,
];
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

const authRefusedText = (config, line) => `ssh could not authenticate to '${destFor(config)}' — the host is reachable`
  + ` but this provider was refused. ${authAdvice(config)}: ${line}`;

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
async function openMaster(cli, config, controlPath, { env, extra = [], signal } = {}) {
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
    const why = hostKeyChanged(res.stderr) ? changedKeyMessage(config)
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
  // memory (see this file's header), and a lock would not cover two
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
async function closeMaster(cli, config, controlPath, env) {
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
const refusedPath = (config) => path.join(controlDir(), `${identityHash(config)}.refused`);

async function readRefused(config) {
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

export function createSshTransport({ cli, env = process.env, checkTimeoutMs } = {}) {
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

    mayBeWindows: true,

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

    // PURE, like `spawnPlan`. THE HELD SHELL OF src/launcher/channel.mjs, on a
    // CONNECTION OF ITS OWN and never a session on the shared master:
    // `MaxSessions` counts sessions per connection, so a channel can take none
    // from an exec or terminal, and it works with no live master. An op sees the
    // environment the per-op path gives it, at `/`. No `CC_EXEC_TOKEN` here: it
    // rides on each op.
    channelPlan(config, { remoteId = null, loginShell } = {}) {
      const auth = sshAuth(config, env);
      const { command: remote, stdinHead } = commandDelivery(remoteCommand([
        CHDIR_SHELL, '-c', CHDIR_SCRIPT, 'sh', '/', '--',
        ...(remoteId !== null ? [`CC_REMOTE=${remoteId}`] : []),
        CHANNEL_SHELL,
      ]), { loginShell });
      const dial = [
        ...argv0.slice(1),
        ...sshBaseArgs('none', { master: 'no', config }),
        ...auth.args,
        '--', destFor(config),
      ];
      return {
        file: argv0[0],
        args: [...dial, remote],
        env: auth.env,
        ...(stdinHead ? { stdinHead } : {}),
        // WHAT A REFUSAL IS OF: how this account is dialled and with what
        // credential, whichever card asks. No remote id, and no password in
        // clear.
        login: createHash('sha256')
          .update(JSON.stringify([argv0[0], dial, config?.password ?? null])).digest('hex'),
        maxPayloadBytes: CHANNEL_MAX_PAYLOAD_BYTES,
        // A lost network or a suspended host leaves an idle connection looking
        // healthy.
        probeIdle: true,
        // Each open is a login: one at a time.
        serialOpen: true,
        // WHAT A FAILED OPEN MEANS. Exit 255 is ssh failing to connect, whatever
        // it says. `hold`: the login was refused, so it is not tried again for a
        // while. `final`: there is no master to carry a call of this remote's
        // own, which would fail the same way, so the ops waiting are answered
        // with this failure. A check that does not answer is not "no master".
        // Null: any other exit.
        openFailed: async ({ code, stderr, signal }) => {
          if (code !== 255) return null;
          const hold = LOGIN_REFUSED.some(p => p.test(stderr));
          let final = false;
          try {
            const check = await checkMaster(argv0, controlPathFor(config), config, env,
              { timeoutMs: checkTimeoutMs, abort: signal });
            final = !check.error && !check.signal && check.code !== 0;
          } catch { /* no control path: the per-op path says why */ }
          return { hold, final };
        },
      };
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
        const line = LOGIN_REFUSED.map((p) => p.exec(allOf(e.stderr))?.[0]).find(Boolean);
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
        },
        plan: (token) => {
          const { command, stdinHead } = commandDelivery(remoteCommand([
            CHDIR_SHELL, '-c', CHDIR_SCRIPT, 'sh', '/', '--',
            ...(remoteId !== null ? [`CC_REMOTE=${remoteId}`] : []),
            `${TOKEN_VAR}=${token}`,
            CHANNEL_SHELL,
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
    // ON A WINDOWS HOST the command goes in-band too, as `typed`: the string ssh is
    // given is `terminalStarter`'s, whichever of its two shells answers.
    // `ControlMaster=no` also means a master with no room for another session costs
    // one more login and nothing else.
    ptyPlan(config, req) {
      const auth = sshAuth(config, env);
      const plain = remoteCommand([
        PTY_ENV_BIN, '--',
        ...(req.remoteId !== null ? [`CC_REMOTE=${req.remoteId}`] : []),
        `${TOKEN_VAR}=${req.token}`,
        ...req.command,
      ]);
      const typed = isWindows(req.loginShell) ? typedCommand(plain) : null;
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
        ...(typed ? { typed } : {}),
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
        ? [SHELL_INTERPRETER, '-c', buildWindowsReapScript(handle, { ageMs: Date.now() - (handle.startedAt ?? 0) + REAP_DELIVERY_MS })]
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
      const { ended = null, doubt = null } = (windows ? readWindowsReap(res.stdout) : { ended: reapedCount(res.stdout) }) ?? {};
      if ((res.code === 0 || res.timedOut) && ended !== null) {
        if (doubt === null) return ended;
        throw new Error(`the reap on '${dest}' ended ${ended}, but ${doubt} — a remote process may have survived`);
      }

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
        : res.timedOut ? `no answer within ${timeoutMs} ms`
          : first(res.error?.message || res.stdout || res.stderr) || `exit ${res.code}`;
      throw new Error(
        `reap could not be proved to have run on '${dest}': ${why}`
        + ' — a remote process may have survived');
    },

    // THE TRANSPORT'S OWN ERROR VOCABULARY, read once. An unreachable host
    // cannot be caught by remotes.mjs — the store record exists, so the lookup
    // succeeds and the failure appears only as a non-zero exit of ssh.
    //
    // EVERY ROW IS GUARDED ON AN EMPTY STDOUT PLUS ssh's OWN WORDING, ANCHORED,
    // because EXIT 255 ON ITS OWN CLASSIFIES NOTHING: ssh forwards a remote
    // command's exit status verbatim, so a command may itself exit 255
    // (measured). Two anchors are in use — `startsWith` on the stream where the
    // wording opens it, `sshOwnLine` for the two that do not; see its doc above
    // for what that guarantees and what it cannot. The measurements live in
    // .wiki/gotchas/ssh-controlmaster-transport.md, the contract and the
    // residual limitation in docs/protocol.md.
    classifyFailure(config, { code, stdout = '', stderr = '', stderrTail = '', terminal = false, started }) {
      const host = String(config?.host ?? '');
      const dest = destFor(config);

      // A TERMINAL THAT ENDED BEFORE ANYTHING OF OURS SPOKE, on a host that may be
      // Windows. No command of a caller's has run, so the words may stand anywhere,
      // and the exit code says nothing: under a tty that host's is 0 for whatever ran.
      if (terminal) {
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
        const ptyLine = sshOwnLine(stderr, PTY_REFUSED);
        if (ptyLine) {
          return { code: 'EPTY', message: `'${dest}' refused this provider a terminal: ${ptyLine}`, stderr: allOf(stderr) };
        }
        // OUR ACCESS FAILING IS NOT THE REMOTE BEING ABSENT, so never
        // ENOREMOTE: that would send a user to rebuild a host that is fine.
        const authLine = sshOwnLine(stderr, AUTH_DENIED);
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
        if (hostKeyChanged(stderr)) {
          return { code: 'EUNKNOWN', message: changedKeyMessage(config), stderr: allOf(stderr) };
        }
        // An UNKNOWN key refused: strict checking the operator forced through
        // CODE_SYSTEM_SSH (their options precede ours, and ssh keeps the first
        // value). Both measured shapes are accepted: `Host key verification
        // failed.` alone (`ask`), and the same line preceded by `No ED25519
        // host key is known for <ip> and you have requested strict checking.`
        // with both lines in CRLF (`yes`). The MATCHED line is what the message
        // quotes — stderr's first line is the less diagnostic half here.
        const hostkeyLine = sshOwnLine(stderr, HOSTKEY_FAILED);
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
    },
  };
}
