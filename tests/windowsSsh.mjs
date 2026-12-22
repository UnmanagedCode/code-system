// WHAT A WINDOWS HOST'S LOGIN SHELL, Git Bash or cmd.exe, DOES TO AN SSH COMMAND
// STRING, as pure functions, and a stand-in `ssh` that applies them. No tests of
// its own:
// tests/ssh-windows.test.mjs pins the rule and drives the provider through the
// stub, tests/ssh-windows-live.test.mjs checks the provider on a real host.
//
// Git Bash's rule was measured by comparing the string sent with its own
// `$BASH_EXECUTION_STRING`, cmd.exe's by what it ran. Both are in
// .wiki/gotchas/ssh-controlmaster-transport.md, "Windows".

import { spawn } from 'node:child_process';
import { appendFileSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

/** `line` cut as cmd.exe cuts it: at `&`, `|`, `<` and `>` outside double quotes. */
export function cmdPieces(line) {
  return (line.match(/(?:"[^"]*"?|[^"&|<>])+/g) ?? []).filter(piece => piece.trim() !== '');
}

/**
 * What `cmd.exe /c` makes of the command string `s`, of which it reads the first
 * line only: `guard` or `starter` for the two lines above, else the pieces it
 * runs as commands of their own.
 * @returns {{guard?:true, starter?:true, ran:string[]}}
 */
export function cmdReads(s) {
  const line = s.split('\n', 1)[0];
  if (line === CMD_GUARD_LINE) return { guard: true, ran: [] };
  if (line === CMD_STARTER_LINE) return { starter: true, ran: [] };
  return { ran: cmdPieces(line) };
}

/**
 * An executable `ssh` that runs its last argument in /bin/bash on this machine,
 * stdin passed through, and logs every argv. `windows: false` hands the string
 * over unchanged, as a Linux host's sshd does. `cmd: true` makes cmd.exe the login
 * shell: the starter line runs a real bash on stdin, with `home` as its HOME, or
 * reports none when `gitBash` is false. `ownConnections: false` refuses every login
 * outside the shared connection, so no held channel can open. Killing it leaves the command running, as
 * killing a real client does.
 */
export async function stubWindowsSsh(t, { windows = true, cmd = false, gitBash = true, ownConnections = true } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-winssh-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'ssh');
  const log = path.join(dir, 'argv.ndjson');
  const ranLog = path.join(dir, 'ran.ndjson');
  const home = path.join(dir, 'home');
  await fs.mkdir(home);
  await fs.writeFile(bin, `#!${process.execPath}\n`
    + `import(${JSON.stringify(import.meta.url)}).then(m => m.sshMain(process.argv.slice(2),`
    + ` ${JSON.stringify({ log, ranLog, windows, cmd, gitBash, ownConnections, home })}));\n`);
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
    /** The remote command strings ssh was given, in order. */
    async commands() {
      const text = await fs.readFile(log, 'utf8').catch(() => '');
      return text.split('\n').filter(Boolean).map(line => JSON.parse(line).at(-1));
    },
  };
}

export function sshMain(argv, { log, ranLog, windows, cmd, gitBash, ownConnections, home }) {
  appendFileSync(log, `${JSON.stringify(argv)}\n`);
  if (!ownConnections && argv.includes('ControlPath=none')) { process.exitCode = 1; return; }
  if (cmd) { cmdMain(argv.at(-1), { ranLog, gitBash, home }); return; }
  const command = windows ? windowsParses(argv.at(-1)) : argv.at(-1);
  if (command === null) {
    process.stderr.write('error launching git: The filename or extension is too long.\n');
    process.exitCode = 1;
    return;
  }
  follow(spawn('/bin/bash', ['-c', command], { stdio: 'inherit' }));
}

function cmdMain(command, { ranLog, gitBash, home }) {
  const { guard, starter, ran } = cmdReads(command);
  const stop = (text, code) => { process.stderr.write(`${text}\r\n`); process.exitCode = code; };
  if (guard) { stop('code-system: this login shell is cmd.exe', 125); return; }
  if (starter && !gitBash) { stop('code-system: Git Bash was not found', 125); return; }
  if (starter) {
    follow(spawn('/bin/bash', [], {
      stdio: 'inherit', env: { ...process.env, HOME: home, SHELL: 'C:\\WINDOWS\\system32\\cmd.exe' },
    }));
    return;
  }
  for (const piece of ran) appendFileSync(ranLog, `${JSON.stringify(piece)}\n`);
  stop(`'${ran[0] ?? ''}' is not recognized as an internal or external command,`, 1);
}

function follow(child) {
  child.on('error', (e) => { process.stderr.write(`${e.message}\n`); process.exitCode = 255; });
  child.on('close', (code) => { process.exitCode = code ?? 255; });
}
