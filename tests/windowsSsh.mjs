// WHAT A WINDOWS HOST'S LOGIN SHELL, Git Bash or cmd.exe, DOES TO AN SSH COMMAND
// STRING, as pure functions, and a stand-in `ssh` that applies them. No tests of
// its own:
// tests/ssh-windows.test.mjs pins the rule and drives the provider through the
// stub, tests/ssh-windows-live.test.mjs checks the provider on a real host.
//
// Git Bash's rule was measured by comparing the string sent with its own
// `$BASH_EXECUTION_STRING`, cmd.exe's by what it ran. Both are in
// .wiki/gotchas/ssh-controlmaster-transport.md, "Windows". The console host's, which
// stands in front of both under a terminal, was measured the same way.

import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, promises as fs, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MASTER } from './fakeMaster.mjs';

// Characters (code points) the runtime keeps of one command string, counted
// after the backslash collapse.
export const WINDOWS_KEEPS = 8186;
// Past about this many the command is refused instead of cut.
export const WINDOWS_REFUSES = 32_700;

/**
 * The string the Windows login shell receives for the string `s` ssh was given,
 * or null when the host refuses to start it.
 */
export function windowsReceives(s) {
  if (s.length > WINDOWS_REFUSES) return null;
  // A string that begins with `'` loses everything after its first word.
  const kept = s.startsWith("'") ? /^'[^']*'\S*/.exec(s)?.[0] ?? s : s;
  const collapsed = kept.replace(/\\+/g, (run, at) => {
    const next = kept[at + run.length];
    if (next === '"') return run;
    if (next === undefined) return '\\'.repeat(Math.floor(run.length / 2)) + (run.length % 2 ? '"' : '');
    return '\\'.repeat(Math.ceil(run.length / 2));
  });
  return [...collapsed].slice(0, WINDOWS_KEEPS).join('');
}

/** What that shell then parses: it ignores a literal CR in its script text. */
export function windowsParses(s) {
  const received = windowsReceives(s);
  return received === null ? null : received.replaceAll('\r', '');
}

// THE TWO LINES cmd.exe IS EVER MEANT TO RUN, spelled out and not imported: each
// was run on a real host exactly as it stands here, so a changed spelling has to
// be run there again before it is changed here.
export const CMD_GUARD_LINE = 'set "code_system" "x=" # & echo code-system: this login shell is cmd.exe>&2& exit 125';
export const CMD_STARTER_LINE = 'set "code_system" "x=" # & (for %I in ("%LOCALAPPDATA%\\Programs\\Git\\bin\\bash.exe"'
  + ' "%ProgramFiles%\\Git\\bin\\bash.exe") do @if exist %I (%I & exit)) & (for %I in (git.exe) do'
  + ' @if not "%~$PATH:I"=="" if exist "%~dp$PATH:I..\\bin\\bash.exe" ("%~dp$PATH:I..\\bin\\bash.exe" & exit))'
  + ' & echo code-system: Git Bash was not found>&2& exit 125';

// WHAT A TERMINAL'S LINE MAY BE, spelled out for the same reason: the text the far bash
// runs, and the line that has cmd.exe start one on it.
const TERMINAL_READER = new RegExp('^g=\\$\\(stty -g\\); stty raw -echo; echo -ne \'\\\\033\\]0;[0-9a-f]+ COMMAND\\\\007\';'
  + ' s=\\$\\(head -c [0-9]+ \\| base64 -d\\); stty \\$g; IFS=; set -f; eval \\$s$');
export const cmdTerminalLine = (reader) => `eval$IFS$1 # "${reader}" & ( for %I in (`
  + ' "%LOCALAPPDATA%\\ \\..\\Programs\\Git\\bin\\bash.exe" "%ProgramFiles%\\ \\..\\Git\\bin\\bash.exe" )'
  + ` do @if exist %I ( %I -c "${reader}" & exit ) ) & ( for %I in ( git.exe ) do @if not "%~$PATH:I " == " "`
  + ` if exist "%~dp$PATH:I..\\ \\..\\bin\\bash.exe" ( "%~dp$PATH:I..\\ \\..\\bin\\bash.exe" -c "${reader}" & exit ) )`
  + ' & echo code-system: Git Bash was not found';

/** The arguments a C program is started with for the command line `line`. */
export function conhostArgs(line) {
  const args = [];
  let arg = null;
  let quoted = false;
  // A run of backslashes counts double in front of a quote, and an odd one escapes it.
  for (const [piece, run, escaped] of line.matchAll(/(\\+)("?)|[^\\]/g)) {
    if (run !== undefined) {
      const inFront = escaped === '"';
      arg = (arg ?? '') + '\\'.repeat(inFront ? Math.floor(run.length / 2) : run.length) + (inFront && run.length % 2 ? '"' : '');
      if (inFront && run.length % 2 === 0) quoted = !quoted;
    } else if (piece === '"') {
      quoted = !quoted;
      arg ??= '';
    } else if (!quoted && (piece === ' ' || piece === '\t')) {
      if (arg !== null) args.push(arg);
      arg = null;
    } else arg = (arg ?? '') + piece;
  }
  if (arg !== null) args.push(arg);
  return args;
}

/**
 * The line a login shell gets under a terminal, where a console host starts it: taken
 * apart, and put together with quotes round an argument that holds a space or tab.
 */
export const conhostLine = (line) => conhostArgs(line).map(a => (/[ \t]/.test(a) ? `"${a}"` : a)).join(' ');

/**
 * What Git Bash is given after `-c` under a terminal: the script, `$0`, `$1` and so
 * on. Its runtime expands an unquoted argument that holds one of these characters, so
 * such an argument does not arrive as sent.
 */
export const gitBashTerminalArgs = (line) => conhostArgs(conhostLine(line))
  .map(a => (/[ \t]/.test(a) ? a : a.replace(/[{}*?[]/g, '')));

/** `line` cut as cmd.exe cuts it: at `&`, `|`, `<` and `>` outside double quotes. */
export function cmdPieces(line) {
  return (line.match(/(?:"[^"]*"?|[^"&|<>])+/g) ?? []).filter(piece => piece.trim() !== '');
}

/**
 * What `cmd.exe /c` makes of the command string `s`, of which it reads the first
 * line only: `guard` or `starter` for the two lines above, `terminal`, the text
 * a bash is started on, for a terminal's, else the pieces it runs as commands of
 * their own. Under a terminal `s` is what `conhostLine` leaves.
 * @returns {{guard?:true, starter?:true, terminal?:string, ran:string[]}}
 */
export function cmdReads(s) {
  const line = s.split('\n', 1)[0];
  if (line === CMD_GUARD_LINE || line === conhostLine(CMD_GUARD_LINE)) return { guard: true, ran: [] };
  if (line === CMD_STARTER_LINE) return { starter: true, ran: [] };
  const reader = /^eval\$IFS\$1 # "([^"]*)"/.exec(line)?.[1];
  if (reader && TERMINAL_READER.test(reader) && line === cmdTerminalLine(reader)) return { terminal: reader, ran: [] };
  return { ran: cmdPieces(line) };
}

/**
 * An executable `ssh` that runs its last argument in /bin/bash on this machine,
 * stdin passed through, and logs every argv. `windows: false` hands the string
 * over unchanged, as a Linux host's sshd does. `cmd: true` makes cmd.exe the login
 * shell: the starter line runs a real bash on stdin, with `home` as its HOME, or
 * reports none when `gitBash` is false. Killing it leaves the command running, as
 * killing a real client does.
 *
 * UNDER `-tt` a Windows host is one with a console: its title comes first, the login
 * shell gets what `conhostLine` leaves, the far `tty` is a console's, the client stays
 * until nothing of the session is left, and it exits 0 for any
 * command that ran and 255 for a login that failed. `tty` names that tty.
 * `relays: false` runs nothing but terminals, so a kill relay is logged and does nothing.
 * `sessions` is a shared connection with no room for this one: `own-login` gets in on
 * another, and `refused` does not. `shell` parses the string on a host with `windows: false`.
 */
export async function stubWindowsSsh(t, { windows = true, cmd = false, gitBash = true, sessions = null, shell = '/bin/bash', tty = '/dev/cons0', relays = true } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-winssh-'));
  // Retried: a relay outlives the launcher that sent it, and may still write here.
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const bin = path.join(dir, 'ssh');
  const log = path.join(dir, 'argv.ndjson');
  const ranLog = path.join(dir, 'ran.ndjson');
  const home = path.join(dir, 'home');
  await fs.mkdir(home);
  const farBin = path.join(dir, 'bin');
  await fs.mkdir(farBin);
  await fs.writeFile(path.join(farBin, 'tty'), `#!/bin/sh\necho ${tty}\n`, { mode: 0o755 });
  await fs.writeFile(bin, `#!${process.execPath}\n`
    + `import(${JSON.stringify(import.meta.url)}).then(m => m.sshMain(process.argv.slice(2),`
    + ` ${JSON.stringify({ log, ranLog, windows, cmd, gitBash, sessions, shell, home, farBin, relays })}));\n`);
  await fs.chmod(bin, 0o755);
  return {
    cli: [bin],
    env: JSON.stringify([bin]),
    dir,
    home,
    /** Every piece of a command string cmd.exe ran as a command of its own. */
    async ran() {
      const text = await fs.readFile(ranLog, 'utf8').catch(() => '');
      return text.split('\n').filter(Boolean).map(line => JSON.parse(line));
    },
    /** The arguments of every ssh, in order. */
    async argvs() {
      const text = await fs.readFile(log, 'utf8').catch(() => '');
      return text.split('\n').filter(Boolean).map(line => JSON.parse(line));
    },
    /** The remote command strings ssh was given, in order. */
    async commands() {
      return (await this.argvs()).filter(argv => !argv.includes('-N') && !argv.includes('-O')).map(argv => argv.at(-1));
    },
  };
}

export function sshMain(argv, { log, ranLog, windows, cmd, gitBash, sessions, shell, home, farBin, relays }) {
  appendFileSync(log, `${JSON.stringify(argv)}\n`);
  if (argv.includes('-N') || argv.includes('-O')) { masterMain(argv, path.dirname(log)); return; }
  if (!relays && !argv.includes('-tt')) return;
  if (windows && argv.includes('-tt')) { consoleMain(argv.at(-1), { ranLog, cmd, gitBash, sessions, home, farBin }); return; }
  if (cmd) { cmdMain(argv.at(-1), { ranLog, gitBash, home }); return; }
  const command = windows ? windowsParses(argv.at(-1)) : argv.at(-1);
  if (command === null) {
    process.stderr.write('error launching git: The filename or extension is too long.\n');
    process.exitCode = 1;
    return;
  }
  follow(spawn(shell, ['-c', command], { stdio: 'inherit' }), windows ? 0 : 255);
}

// Opens, asks after and closes a shared connection, whose pid is in the stub's folder.
function masterMain(argv, dir) {
  const file = argv.find(a => a.startsWith('ControlPath=')).slice('ControlPath='.length);
  const pidFile = path.join(dir, `master.${path.basename(file)}`);
  if (argv.includes('-N')) {
    const master = spawn(process.execPath, ['-e', MASTER, file], { stdio: 'ignore', detached: true });
    writeFileSync(pidFile, String(master.pid));
    master.unref();
    const timer = setInterval(() => { if (existsSync(file)) clearInterval(timer); }, 5);
    return;
  }
  if (!existsSync(file)) {
    process.stderr.write(`Control socket connect(${file}): No such file or directory\r\n`);
    process.exitCode = 255;
  } else if (argv.includes('exit')) { process.kill(Number(readFileSync(pidFile, 'utf8'))); rmSync(file); }
}

function consoleMain(command, { ranLog, cmd, gitBash, sessions, home, farBin }) {
  if (sessions) process.stdout.write('mux_client_request_session: session request failed: Session open refused by peer\r\n');
  if (sessions === 'refused') {
    process.stdout.write('me@box: Permission denied (publickey,password,keyboard-interactive).\r\n');
    process.exitCode = 255;
    return;
  }
  process.stdout.write('\x1b[2J\x1b[H\x1b]0;C:\\WINDOWS\\system32\\conhost.exe\x07');
  const env = { ...process.env, HOME: home, SHELL: 'C:\\WINDOWS\\system32\\cmd.exe', PATH: `${farBin}:${process.env.PATH}` };
  const start = (args) => {
    const child = spawn('/bin/bash', ['-c', ...args], { stdio: 'inherit', env });
    child.on('exit', () => {
      const timer = setInterval(() => { if (!sessionHasOthers()) clearInterval(timer); }, 25);
    });
  };
  if (!cmd) { start(gitBashTerminalArgs(command)); return; }
  const { guard, terminal, ran } = cmdReads(conhostLine(command));
  for (const piece of ran) appendFileSync(ranLog, `${JSON.stringify(piece)}\n`);
  if (terminal) process.stdout.write("'eval$IFS$1' is not recognized as an internal or external command,\r\n");
  if (terminal && gitBash) start([terminal]);
  else {
    process.stdout.write(`${guard ? 'code-system: this login shell is cmd.exe'
      : terminal ? 'code-system: Git Bash was not found' : 'not recognized'}\r\n`);
  }
}

// Whether a process of this one's session, itself aside, still runs.
function sessionHasOthers() {
  const session = (pid) => readFileSync(`/proc/${pid}/stat`, 'latin1').split(') ').at(-1).split(' ');
  const own = session(process.pid)[3];
  return readdirSync('/proc').some((pid) => {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) return false;
    try { const f = session(pid); return f[3] === own && f[0] !== 'Z'; } catch { return false; }
  });
}

function cmdMain(command, { ranLog, gitBash, home }) {
  const { guard, starter, ran } = cmdReads(command);
  const stop = (text, code) => { process.stderr.write(`${text}\r\n`); process.exitCode = code; };
  if (guard) { stop('code-system: this login shell is cmd.exe', 125); return; }
  if (starter && !gitBash) { stop('code-system: Git Bash was not found', 125); return; }
  if (starter) {
    follow(spawn('/bin/bash', [], {
      stdio: 'inherit', env: { ...process.env, HOME: home, SHELL: 'C:\\WINDOWS\\system32\\cmd.exe' },
    }), 0);
    return;
  }
  for (const piece of ran) appendFileSync(ranLog, `${JSON.stringify(piece)}\n`);
  stop(`'${ran[0] ?? ''}' is not recognized as an internal or external command,`, 1);
}

// `killed` is the client's exit for a login shell that a signal killed: 0 from a Windows
// server, 255 from a Linux one.
function follow(child, killed) {
  child.on('error', (e) => { process.stderr.write(`${e.message}\n`); process.exitCode = 255; });
  child.on('close', (code) => { process.exitCode = code ?? killed; });
}
