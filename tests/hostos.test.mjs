// PINS the one host-OS script and its one parser. The script runs through a real
// /bin/sh; `uname` is replaced by a PATH shim, never by editing the script.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOST_LINE, loginShellFrom, windowsHostFrom } from '../src/launcher/hostos.mjs';

const run = (PATH = process.env.PATH) => execFileSync('/bin/sh', ['-c', HOST_LINE],
  { env: { PATH }, stdio: ['ignore', 'pipe', 'pipe'] });

async function shimmedUname(t, answer) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-uname-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'uname'), `#!/bin/sh\nprintf '%s\\n' '${answer}'\n`, { mode: 0o755 });
  return dir;
}

// Invariant: on this Linux the script answers a HOST line that reads as not Windows.
test('this host is not Windows', () => {
  const out = run();
  assert.match(out.toString('utf8'), /^HOST\tLinux \S+\n$/);
  assert.equal(windowsHostFrom(out), false);
  assert.equal(loginShellFrom(out), 'posix');
});

// Invariant: Git Bash's two uname prefixes read as Windows, and nothing else does.
test('MINGW and MSYS are Windows; any other value, an empty one included, is not', async (t) => {
  for (const [answer, want] of [
    ['MINGW64_NT-10.0-26200', true], ['MSYS_NT-10.0-19045', true],
    ['CYGWIN_NT-10.0', false], ['Darwin', false], ['not-MINGW', false], ['', false],
  ]) {
    const dir = await shimmedUname(t, answer);
    assert.equal(windowsHostFrom(run(`${dir}:${process.env.PATH}`)), want, JSON.stringify(answer));
  }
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

// Invariant: a host with no `uname` answered, and its answer is "not Windows".
test('no uname is a HOST line that reads as not Windows', () => {
  assert.equal(windowsHostFrom(run('/nonexistent-xyz')), false);
});

// Invariant: with no HOST line at all nothing is determined, which is not `false`.
test('output with no HOST line is undefined', () => {
  for (const out of ['', 'OK\treadDir\n', 'HOSTNAME\tMINGW\n', Buffer.from('boom')]) {
    assert.equal(windowsHostFrom(out), undefined, JSON.stringify(String(out)));
  }
  assert.equal(windowsHostFrom('OK\tshell\nHOST\tMINGW64_NT\n'), true, 'found among other lines');
});

// Invariant: the answer is the LAST HOST line, so a login banner that starts with
// `HOST` cannot decide it.
test('a banner line starting with HOST does not decide the answer', () => {
  assert.equal(windowsHostFrom('HOST\nOK\tshell\nHOST\tMINGW64_NT\n'), true, 'a bare HOST banner');
  assert.equal(windowsHostFrom('HOST\tsomething\nHOST\tMINGW64_NT\n'), true, 'a banner on a Windows host');
  assert.equal(windowsHostFrom('HOST\tMINGW64_NT\nHOST\tLinux\n'), false, 'a Windows-looking banner on Linux');
});
