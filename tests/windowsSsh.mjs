// WHAT GIT BASH BEHIND WIN32-OPENSSH DOES TO AN SSH COMMAND STRING, as a pure
// function, and a stand-in `ssh` that applies it. No tests of its own:
// tests/ssh-windows.test.mjs pins the rule and drives the provider through the
// stub, tests/ssh-windows-live.test.mjs checks the provider on a real host.
//
// The rule was measured by comparing the string sent with the login shell's own
// `$BASH_EXECUTION_STRING`. The table is in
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

/**
 * An executable `ssh` that runs its last argument in /bin/bash on this machine,
 * stdin passed through, and logs every argv. `windows: false` hands the string
 * over unchanged, as a Linux host's sshd does. Killing it leaves the command
 * running, as killing a real client does.
 */
export async function stubWindowsSsh(t, { windows = true } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-winssh-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'ssh');
  const log = path.join(dir, 'argv.ndjson');
  await fs.writeFile(bin, `#!${process.execPath}\n`
    + `import(${JSON.stringify(import.meta.url)}).then(m => m.sshMain(process.argv.slice(2),`
    + ` ${JSON.stringify({ log, windows })}));\n`);
  await fs.chmod(bin, 0o755);
  return {
    cli: [bin],
    env: JSON.stringify([bin]),
    dir,
    /** The remote command strings ssh was given, in order. */
    async commands() {
      const text = await fs.readFile(log, 'utf8').catch(() => '');
      return text.split('\n').filter(Boolean).map(line => JSON.parse(line).at(-1));
    },
  };
}

export function sshMain(argv, { log, windows }) {
  appendFileSync(log, `${JSON.stringify(argv)}\n`);
  const command = windows ? windowsParses(argv.at(-1)) : argv.at(-1);
  if (command === null) {
    process.stderr.write('error launching git: The filename or extension is too long.\n');
    process.exitCode = 1;
    return;
  }
  const child = spawn('/bin/bash', ['-c', command], { stdio: 'inherit' });
  child.on('error', (e) => { process.stderr.write(`${e.message}\n`); process.exitCode = 255; });
  child.on('close', (code) => { process.exitCode = code ?? 255; });
}
