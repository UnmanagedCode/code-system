// PINS the one host-OS script and its one parser. The script runs through a real
// /bin/sh; `uname` is replaced by a PATH shim, never by editing the script.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOST_LINE, loginShellFrom } from '../src/launcher/kinds/windows.mjs';

const run = (PATH = process.env.PATH) => execFileSync('/bin/sh', ['-c', HOST_LINE],
  { env: { PATH }, stdio: ['ignore', 'pipe', 'pipe'] });

async function shimmedUname(t, answer) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-uname-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'uname'), `#!/bin/sh\nprintf '%s\\n' '${answer}'\n`, { mode: 0o755 });
  return dir;
}

// Invariant: on this Linux the script answers a HOST line that reads as `posix`.
test('this host is not Windows', () => {
  const out = run();
  assert.match(out.toString('utf8'), /^HOST\tLinux \S+\n$/);
  assert.equal(loginShellFrom(out), 'posix');
});

// Invariant: the script reports the host's own `uname`, and a host without one
// answers a HOST line that determines nothing.
test('the script carries what uname answers, and no uname determines nothing', async (t) => {
  const dir = await shimmedUname(t, 'MINGW64_NT-10.0-26200');
  assert.equal(loginShellFrom(run(`${dir}:${process.env.PATH}`)), 'git-bash');
  const none = run('/nonexistent-xyz');
  assert.match(String(none), /^HOST\t\n$/);
  assert.equal(loginShellFrom(none), undefined);
});

// Invariant: `posix`, which lifts every protection, is said only of a machine that
// is not Windows: WSL's kernel and Cygwin are Windows too. No answer says nothing.
test('loginShellFrom: posix is never said of a Windows machine, nor of no answer', () => {
  for (const [answer, want] of [
    ['MINGW64_NT-10.0-26200 3.6.10-5a1665c8.x86_64', 'git-bash'], ['MSYS_NT-10.0-19045 3.4.9', 'git-bash'],
    ['CYGWIN_NT-10.0 3.5.3', 'git-bash'], ['Linux 5.15.90.1-microsoft-standard-WSL2', 'git-bash'],
    ['Linux 4.4.0-19041-Microsoft', 'git-bash'], ['Linux 6.1.0-18-amd64', 'posix'], ['Darwin 23.4.0', 'posix'],
    ['', undefined],
  ]) assert.equal(loginShellFrom(`HOST\t${answer}\n`), want, answer);
  assert.equal(loginShellFrom('OK\tshell\n'), undefined, 'no HOST line');
  assert.equal(loginShellFrom('HOST\tLinux 6.1\nHOST\tMINGW64_NT-10.0 3.6\n'), 'git-bash', 'a banner does not decide');
});

// Invariant: only a line whose tag is HOST answers, and the LAST one does, so a login
// banner that starts with `HOST` cannot decide it.
test('neither a similar tag nor a banner line decides the answer', () => {
  assert.equal(loginShellFrom(Buffer.from('HOSTNAME\tMINGW\n')), undefined);
  assert.equal(loginShellFrom('HOST\nOK\tshell\nHOST\tMINGW64_NT\n'), 'git-bash', 'a bare HOST banner');
  assert.equal(loginShellFrom('HOST\tMINGW64_NT\nHOST\tLinux 6.1\n'), 'posix', 'a Windows-looking banner on Linux');
});
