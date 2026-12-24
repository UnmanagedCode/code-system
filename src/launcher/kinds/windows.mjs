// WHAT IS SPECIAL ABOUT A WINDOWS HOST reached over ssh: which login shell answers there,
// how a command gets through it, and the words for one that cannot be used.

import { NOT_STARTED } from '../completion.mjs';
import { PTY_INPUT_WINDOW_BYTES } from '../protocol.mjs';
import { CHDIR_SHELL, POSIX_SHELL, RUN_SCRIPT, remoteCommand, wireQuote } from './sshcommand.mjs';

export const HOST_LINE = `printf 'HOST\\t%s\\n' "$(uname -sr 2>/dev/null)"`;

// The value of the LAST HOST line, or undefined when there is none: `HOST_LINE`
// runs after anything else in its script, so a login banner that starts with `HOST`
// cannot decide.
function hostValue(stdout) {
  let found;
  for (const line of String(stdout ?? '').split('\n')) {
    const [tag, value = ''] = line.split('\t');
    if (tag === 'HOST') found = value;
  }
  return found;
}

/**
 * Which kind of login shell a POSIX shell's answer came through.
 * `posix` LIFTS EVERY PROTECTION against cmd.exe, so it is said only of a machine
 * that is not Windows. Cygwin and WSL (a Linux whose release names Microsoft) are
 * Windows machines: their sshd may answer with cmd.exe tomorrow. An empty answer
 * says nothing, and neither does output with no HOST line.
 * @param {Buffer|string} stdout  output carrying `HOST_LINE`'s line
 * @returns {'posix'|'git-bash'|undefined}
 */
export function loginShellFrom(stdout) {
  const value = hostValue(stdout)?.trim();
  if (!value) return undefined;
  return /^(MINGW|MSYS|CYGWIN)|microsoft/i.test(value) ? 'git-bash' : 'posix';
}

/** Whether a stored `baseline.loginShell` says the host is a Windows machine. */
export const isWindows = (loginShell) => loginShell === 'git-bash' || loginShell === 'cmd';

// ── a login shell that cannot be used ────────────────────────────────

// `ProtocolError.reason` of the two answers cmd.exe gives, which `askHost` acts on
// (`classifyFailure` in sshfailure.mjs).
export const CMD_SHELL = 'cmd-shell';
export const NO_GIT_BASH = 'no-git-bash';

// The `capability` of the one `baseline.missing` entry whose `detail` is a whole
// message, which `baselineRefusal` (remotes.mjs) therefore repeats as it stands.
export const LOGIN_SHELL_CAPABILITY = 'default ssh shell';

// The words, once for the card and for every refused operation. NO ERRNO WORD in
// any of them: cc reads one as the command's own failure
// (.wiki/gotchas/refusal-message-errno-tokens.md).
export const NO_GIT_BASH_TEXT = 'Git Bash was not found on this Windows host. Looked for'
  + ' bin\\bash.exe in %LOCALAPPDATA%\\Programs\\Git, in %ProgramFiles%\\Git, and in the folder above the one'
  + ' that holds the git.exe on PATH.'
  + ' Install Git for Windows (https://gitforwindows.org), for all users or for this user, or, if it is in'
  + ' another folder, put its cmd folder on PATH. Then Disconnect and Connect this remote on its card.';

export const POWERSHELL_TEXT = "this host's default ssh shell is PowerShell, which code-system does not support."
  + ' Remove the DefaultShell value under HKLM\\SOFTWARE\\OpenSSH (that gives cmd.exe) or set it to'
  + " Git's bin\\bash.exe, then Disconnect and Connect.";

export const cmdShellText = (dest) => `the default ssh shell on '${dest}' is cmd.exe, which this remote's last check`
  + ' did not find. Nothing was run. Disconnect and Connect it on its card.';

export const changedShellText = (dest) => `'${dest}' is a Windows host, and its default ssh shell is not the one this`
  + " remote's last check found. Nothing was run. Disconnect and Connect it on its card.";

// PowerShell refusing a script: its category for text it cannot parse, a word that is
// the same in every Windows language.
const POWERSHELL_REFUSED = /\bParserError\b/;

const wrongShell = (probe, detail) => [{ capability: LOGIN_SHELL_CAPABILITY, probe, detail }];

/**
 * Run `script` on a host that may be Windows, and find out which login shell answers.
 *
 * IT ASKS AS IF NOTHING WERE STORED: what is stored is what it is there to correct.
 * A string sent that way runs nothing under cmd.exe, which says so (`CMD_SHELL`), and
 * only then is the script sent the way cmd.exe needs.
 *
 * @param {(req:{script:string, loginShell?:string}) => Promise<{code:number, stdout:Buffer|string, stderr:string}>} run
 * @param {string} script
 * @returns {Promise<{res?:object, missing?:object[], loginShell?:string}|null>}
 *   `missing` in place of `res` for a login shell that cannot be used; null when nobody
 *   answered
 */
export async function askHost(run, script) {
  const ask = (loginShell) => run({ script: `${script}\n${HOST_LINE}`, loginShell }).then((res) => ({ res }), refusalOf);
  let { res, reason, message } = await ask(undefined);
  const cmd = reason === CMD_SHELL;
  if (cmd) ({ res, reason, message } = await ask('cmd'));

  if (cmd && reason === NO_GIT_BASH) return { missing: wrongShell('cmd.exe', message), loginShell: 'cmd' };
  if (!res) return null;
  const loginShell = cmd ? 'cmd' : loginShellFrom(res.stdout);
  if (String(res.stdout) === '' && POWERSHELL_REFUSED.test(res.stderr)) {
    return { missing: wrongShell('PowerShell', POWERSHELL_TEXT), loginShell };
  }
  return { res, loginShell };
}

// A login shell that ran nothing of ours still answered, with its own words and exit.
// `verdict` (completion.mjs) tells that from a connection that ended first, which is no
// answer, by the code of its error.
function refusalOf(e) {
  if (e?.reason === NOT_STARTED && e.code === 'EUNKNOWN') return { res: { code: e.exitCode, stdout: '', stderr: e.stderr ?? '' } };
  return { reason: e?.reason, message: e?.message };
}

// ── how a command reaches Git Bash there ─────────────────────────────

// THE LONGEST COMMAND STRING SENT ON THE COMMAND LINE to a host that may be
// Windows, everything included. Git Bash's runtime keeps only the first 8,186 characters, reports
// nothing, and may run what is left. `.length` counts at least as many.
export const WINDOWS_COMMAND_MAX = 8000;
// The most bytes sent the other way, over stdin. A multi-megabyte argument can
// leave a process on the target that `kill -9` does not end.
const LONG_COMMAND_MAX = 1024 * 1024;
// That shell's exit code when it could not read the whole command.
const COMMAND_CUT_EXIT = 125;

// WHAT cmd.exe SAYS INSTEAD OF RUNNING ANYTHING, at our own exit code. Each opens
// stderr, which is how `classifyFailure` tells it from a command's own words.
export const LOGIN_SHELL_EXIT = 125;
export const CMD_MARKER = 'code-system: this login shell is cmd.exe';
export const NO_GIT_BASH_MARKER = 'code-system: Git Bash was not found';

// WHAT BOTH FIXED LINES OPEN WITH. To cmd.exe, a `set` that does nothing, and then
// the commands behind the `&`. To every shell we serve, a `set` that does nothing
// and a comment: bash and dash set positional parameters of a shell that has none,
// fish sets a variable of its own.
const CMD_ONLY = 'set "code_system" "x=" # & ';
const cmdSays = (marker) => `echo ${marker}>&2& exit ${LOGIN_SHELL_EXIT}`;

// THE GUARD, in front of a command string for a host that may answer with cmd.exe.
// `cmd.exe /c` stops at the first newline, so it never sees the string itself.
export const CMD_GUARD = `${CMD_ONLY}${cmdSays(CMD_MARKER)}\n`;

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
export function terminalStarter(nonce, bytes) {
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
export function typedCommand(plain) {
  const typed = Buffer.from(Buffer.from(`{ export SHELL="\${BASH:-$SHELL}"\nexec${plain}\n}\n`).toString('base64'));
  if (typed.length > PTY_INPUT_WINDOW_BYTES) {
    throw new Error(`the terminal's command is ${typed.length} bytes long once encoded, and at most`
      + ` ${PTY_INPUT_WINDOW_BYTES} can be typed into a terminal on a Windows host`);
  }
  return typed;
}

/** Whether `loginShell` rules cmd.exe and the Windows limits out. */
export const notWindows = (loginShell) => loginShell === 'posix';
export const fitsCommandLine = (remote) => CMD_GUARD.length + remote.length <= WINDOWS_COMMAND_MAX;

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
export function commandDelivery(remote, { loginShell, token }) {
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
export function execDelivery(words, req) {
  if (req.loginShell === 'cmd' && !words.some(w => String(w).includes('\r'))) {
    return { command: CMD_STARTER, stdinHead: onStdin(starterHead(runInPlace(words))) };
  }
  return commandDelivery(remoteCommand([CHDIR_SHELL, '-c', RUN_SCRIPT, 'sh', ...words]), req);
}
