// COMMANDS REACH A WINDOWS SSH TARGET BYTE FOR BYTE, and a Linux one as before.
//
// The target is tests/windowsSsh.mjs: the measured rules for what Git Bash and
// cmd.exe behind Win32-OpenSSH do to a command string, in front of a real bash. No
// ssh and no docker. tests/ssh-windows-live.test.mjs asks a real host the same questions.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROBE_SCRIPT } from '../src/baseline.mjs';
import { makeNonce, shellQuote } from '../src/launcher/fileops.mjs';
import { ptyTrampolineArgv } from '../src/launcher/kinds/ptyscript.mjs';
import { reapScriptFor } from '../src/launcher/kinds/reapscript.mjs';
import { createSshTransport } from '../src/launcher/kinds/ssh.mjs';
import { FS_ERROR_CODES, PTY_INPUT_WINDOW_BYTES, PTY_WINDOW_BYTES } from '../src/launcher/protocol.mjs';
import { probePtyHelper, spawnPty } from '../src/launcher/ptyhost.mjs';
import { FIND_FUNCTION } from '../src/launcher/rootlisting.mjs';
import { readDirsArgv } from './ccReadDirs.mjs';
import { settle } from './dockerFixture.mjs';
import { creditedOf, framesOf, until } from './ptyLiveRows.mjs';
import { Launcher, record, safeKill, tempStore, unmarked, writeRecord } from './helpers.mjs';
import { HOSTILE, batches, randomWords, tracingWords } from './hostileWords.mjs';
import {
  CMD_GUARD_LINE, CMD_STARTER_LINE, WINDOWS_KEEPS, cmdPieces, cmdReads, cmdTerminalLine, conhostArgs, conhostLine,
  gitBashTerminalArgs, stubWindowsSsh, windowsParses, windowsReceives,
} from './windowsSsh.mjs';

const CONFIG = { host: 'box', user: 'me' };
const TOKEN = 'a'.repeat(24);
// As long as a real one: some lengths below are of a whole command string.
const NONCE = 'b'.repeat(makeNonce().length);
const PRINTF = ['/usr/bin/printf', '%s\\0'];

const planOf = (over = {}, cli = ['ssh']) => createSshTransport({ cli }).spawnPlan(CONFIG, {
  argv: ['true'], shell: null, cwd: '/', env: null, stdinMode: 'ignore', remoteId: 'r1', token: TOKEN, nonce: NONCE, ...over,
});

// How each kind of host runs a command string. The first three are sent what a host
// with no stored fact is sent; `cmd` is a host known to answer with cmd.exe.
const HOSTS = {
  windows: (s) => ['/bin/bash', '-c', windowsParses(s)],
  sh: (s) => ['/bin/sh', '-c', s],
  bash: (s) => ['/bin/bash', '-c', s],
  cmd: (s) => (cmdReads(s).starter ? ['/bin/bash'] : [null]),
};
const planFor = (host, over = {}) => planOf({ ...(host === 'cmd' ? { loginShell: 'cmd' } : {}), ...over });

function runOn(host, plan, input = plan.stdinHead ?? '', env = { ...process.env, HOME: '/nonexistent' }) {
  const [shell, ...args] = HOSTS[host](plan.args.at(-1));
  assert.ok(shell !== null && !args.includes(null), 'the host refused the command');
  return unmarked(spawnSync(shell, args, { input, maxBuffer: 1 << 28, env }), NONCE);
}

// A short command travels on the command line, except where cmd.exe would read it.
const assertDelivery = (host, plan) => assert.equal(plan.stdinHead !== undefined, host === 'cmd', host);

const nulls = (buf) => buf.toString('utf8').split('\0').slice(0, -1);

// ── the stand-in ─────────────────────────────────────────────────────

// Invariant: a login shell that is itself killed gives what each kind of server gives.
test('the stand-in answers 0 for a killed login shell on Windows, and 255 on Linux', async (t) => {
  for (const [over, command, input, code] of [
    [{}, 'kill -9 $$', '', 0],
    [{ cmd: true }, CMD_STARTER_LINE, 'kill -9 $$\n', 0],
    [{ windows: false }, 'kill -9 $$', '', 255],
  ]) {
    const stub = await stubWindowsSsh(t, over);
    const res = spawnSync(stub.cli[0], ['me@box', command], { input });
    assert.deepEqual([res.status, res.signal], [code, null], JSON.stringify(over));
  }
});

test('the stand-in reproduces each measured row', () => {
  const rows = [
    // A run of n becomes n/2 rounded up, whatever follows.
    ['a\\b', 'a\\b'], ['a\\\\b', 'a\\b'], ['a\\\\\\b', 'a\\\\b'], ['a\\\\\\\\b', 'a\\\\b'],
    ['a\\\\ b', 'a\\ b'], ["a\\\\'b", "a\\'b"], ['a\\\\\nb', 'a\\\nb'],
    // Directly before `"` it is unchanged.
    ['a\\"b', 'a\\"b'], ['a\\\\"b', 'a\\\\"b'], ['a\\\\\\"b', 'a\\\\\\"b'],
    // At the very end: rounded down, and a stray `"` when odd.
    ['a\\', 'a"'], ['a\\\\', 'a\\'], ['a\\\\\\', 'a\\"'],
    // A string that begins with `'` loses its arguments.
    ["'/bin/echo' A B", "'/bin/echo'"], [" '/bin/echo' A B", " '/bin/echo' A B"],
    // Everything else arrives.
    ...['"', "'", '$', '`', '*', '?', '%', '^', '&', '!', '\t', '\n', '  ', 'é', '😀', '/c/x', 'C:\\x', '//x', '\r']
      .map(s => [`a${s}b`, `a${s}b`]),
    ['a  ', 'a  '],
  ];
  for (const [sent, received] of rows) assert.equal(windowsReceives(sent), received, JSON.stringify(sent));
  // The cut: after the collapse, by character and not by byte.
  assert.equal(windowsReceives('x'.repeat(8186)), 'x'.repeat(8186));
  assert.equal(windowsReceives('x'.repeat(8187)), 'x'.repeat(8186));
  assert.equal(windowsReceives('é'.repeat(8187)), 'é'.repeat(8186));
  assert.equal(windowsReceives('😀'.repeat(8187)), '😀'.repeat(8186));
  assert.equal(windowsReceives(`${'\\\\x'.repeat(5000)}`), '\\x'.repeat(4093));
  assert.equal(windowsReceives('x'.repeat(32_701)), null, 'and past this it is refused');
  // The shell ignores a CR it did receive.
  assert.equal(windowsParses('a\rb'), 'ab');
});

// The spelling of a backslash rests on this row of the rule and on no other: a
// run directly in front of a `"` arrives as it was sent, however it is mixed with
// runs that do not.
test('the stand-in leaves a backslash run alone directly before a double quote, and only there', () => {
  for (let n = 1; n <= 20; n++) {
    const run = '\\'.repeat(n);
    const half = '\\'.repeat(Math.ceil(n / 2));
    assert.equal(windowsReceives(`a${run}"b`), `a${run}"b`, `${n} before a quote`);
    assert.equal(windowsReceives(`"${run}"${run}"`), `"${run}"${run}"`, `${n}, twice`);
    assert.equal(windowsReceives(`a${run}'"b${run}"`), `a${half}'"b${run}"`, `${n}, with a single quote between`);
    assert.equal(windowsReceives(`"${run} "`), `"${half} "`, `${n}, with a space between`);
  }
});

// The split that makes cmd.exe unsafe, as measured: it does not know `'`.
test('the cmd.exe stand-in cuts a line where cmd.exe does, and reads one line', () => {
  assert.deepEqual(cmdPieces(" '/bin/sh' '-c' 'x & echo FRAG & echo made > frag.txt'"),
    [" '/bin/sh' '-c' 'x ", ' echo FRAG ', ' echo made ', " frag.txt'"]);
  assert.deepEqual(cmdPieces('a "b & c | d" e|f'), ['a "b & c | d" e', 'f'], 'a double quote protects');
  assert.deepEqual(cmdReads('echo one\necho two & echo three').ran, ['echo one']);
  assert.deepEqual(cmdReads(`${CMD_GUARD_LINE}\n${"'x' & y"}`), { guard: true, ran: [] });
  assert.deepEqual(cmdReads(`${CMD_STARTER_LINE}\nx`), { starter: true, ran: [] });
  assert.ok(cmdReads(`${CMD_GUARD_LINE} `).ran.length > 0, 'nothing but the exact line passes');
});

// As measured with what cmd.exe was given and what a C program was started with.
test('the console stand-in quotes an argument only when it holds a space, and all of it', () => {
  assert.equal(conhostLine('echo [%CMDCMDLINE%] "a b" "d"'), 'echo [%CMDCMDLINE%] "a b" d');
  assert.equal(conhostLine('("a b" c)'), '"(a b" c)');
  assert.equal(conhostLine('"%ProgramFiles%\\Git\\bin\\bash.exe"'), '%ProgramFiles%\\Git\\bin\\bash.exe', 'the quotes are lost');
  assert.deepEqual(conhostArgs('a\\b "c\\ d" "e\\\\" f\\"g'), ['a\\b', 'c\\ d', 'e\\', 'f"g']);
  assert.deepEqual(gitBashTerminalArgs('a{b} "c {d}"'), ['ab', 'c {d}'], 'an unquoted argument is expanded');
});

// ── one spelling ─────────────────────────────────────────────────────

test('hostile words arrive byte-exact as argv, on every kind of host', () => {
  for (const host of Object.keys(HOSTS)) {
    for (const words of batches(HOSTILE)) {
      const plan = planFor(host, { argv: [...PRINTF, ...words] });
      assertDelivery(host, plan);
      const r = runOn(host, plan);
      assert.equal(r.status, 0, `${host}: ${r.stderr}`);
      assert.deepEqual(nulls(r.stdout), words, host);
    }
  }
});

test('hostile script text arrives byte-exact through the shell form', () => {
  // A literal CR in script text is dropped by Git Bash itself, as it is locally.
  const words = HOSTILE.filter(w => !w.includes('\r'));
  for (const host of ['windows', 'cmd']) {
    for (const group of batches(words)) {
      const r = runOn(host, planFor(host, { argv: null, shell: `printf '%s\\0' ${group.map(shellQuote).join(' ')}` }));
      assert.equal(r.status, 0, String(r.stderr));
      assert.deepEqual(nulls(r.stdout), group, host);
    }
  }
  const heredoc = "cat <<'EOF'\nC:\\\\dir\\\\\nregex \\\\d+\\\\\\\\\n\"\\\\\"\nEOF\n";
  for (const host of ['windows', 'cmd']) {
    assert.equal(runOn(host, planFor(host, { argv: null, shell: heredoc })).stdout.toString(),
      'C:\\\\dir\\\\\nregex \\\\d+\\\\\\\\\n"\\\\"\n', host);
  }
  const sed = "printf '%s\\n' 'a\\b' | sed 's/\\\\/\\\\\\\\/g'";
  for (const host of ['windows', 'cmd']) {
    assert.equal(runOn(host, planFor(host, { argv: null, shell: sed })).stdout.toString(), 'a\\\\b\n', host);
  }
});

test('hostile environment values arrive byte-exact', () => {
  for (const host of ['windows', 'cmd']) {
    for (const group of batches(HOSTILE)) {
      const env = Object.fromEntries(group.map((v, i) => [`V${i}`, v]));
      const r = runOn(host, planFor(host, { argv: ['/usr/bin/env', '-0'], env }));
      assert.equal(r.status, 0, String(r.stderr));
      assert.deepEqual(nulls(r.stdout).filter(e => /^V\d+=/.test(e)), group.map((v, i) => `V${i}=${v}`), host);
    }
  }
});

test('a cwd with backslash runs and a CR is entered exactly', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-wincwd-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const name of ['a\\\\b', 'a\\\\\\\\ b\\\\', "it's\\\\'", 'cr\rhere', '"\\\\"']) {
    const cwd = path.join(root, name);
    await fs.mkdir(cwd);
    for (const host of ['windows', 'cmd']) {
      const r = runOn(host, planFor(host, { argv: ['/bin/pwd', '-P'], cwd }));
      assert.equal(r.status, 0, String(r.stderr));
      assert.equal(r.stdout.toString(), `${cwd}\n`, host);
    }
  }
});

test('3,000 seeded random words arrive byte-exact on every kind of host', () => {
  const words = randomWords(3000);
  for (const host of Object.keys(HOSTS)) {
    for (const group of batches(words)) {
      const plan = planFor(host, { argv: [...PRINTF, ...group] });
      assertDelivery(host, plan);
      const r = runOn(host, plan);
      assert.equal(r.status, 0, `${host}: ${r.stderr}`);
      assert.deepEqual(nulls(r.stdout), group, host);
    }
  }
});

// PINS that no text of a word is ever a command to the login shell, on every kind
// of host: words that would each leave a file behind if it were.
test('no text from a word is evaluated by the login shell', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-wintrace-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const trace = path.join(dir, 'evaluated');
  for (const host of Object.keys(HOSTS)) {
    for (const words of batches(tracingWords(trace))) {
      const r = runOn(host, planFor(host, { argv: [...PRINTF, ...words] }));
      assert.equal(r.status, 0, `${host}: ${r.stderr}`);
      assert.deepEqual(nulls(r.stdout), words, host);
      await assert.rejects(fs.stat(trace), { code: 'ENOENT' }, `${host} ran a word's text`);
    }
  }
});

// Every command string this kind can send, for one stored fact.
async function everyString(t, loginShell, nasty) {
  const stub = await stubWindowsSsh(t, { windows: false });
  const tr = createSshTransport({ cli: stub.cli });
  await tr.reap(CONFIG, { pid: null, token: TOKEN, remoteId: 'r1', loginShell, anyProgram: true });
  await tr.reap(CONFIG, { pid: null, token: TOKEN, remoteId: 'r1', sid: '999999999', loginShell });
  const [reap, sessionReap] = await stub.commands();
  return {
    argv: planOf({ argv: ['x', nasty], loginShell }).args.at(-1),
    long: planOf({ argv: ['x', nasty, 'y'.repeat(9_000)], loginShell }).args.at(-1),
    shell: planOf({ argv: null, shell: nasty, loginShell }).args.at(-1),
    env: planOf({ env: { K: nasty }, loginShell }).args.at(-1),
    cwd: planOf({ cwd: `/${nasty}`, loginShell }).args.at(-1),
    fileShell: tr.fileShells(CONFIG, { remoteId: 'r1', loginShell }).plan(TOKEN).args.at(-1),
    terminal: tr.ptyPlan(CONFIG, { command: ['x', nasty], token: TOKEN, nonce: TOKEN, remoteId: 'r1', loginShell }).args.at(-1),
    reap,
    sessionReap,
  };
}

// PINS the safety property: whatever a host's record says, short of `posix`, no
// piece of a command string is ever a command to cmd.exe. `posix` is the control.
test('cmd.exe never runs a piece of any builder\'s string, unless the host is known not to be Windows', async (t) => {
  const hostile = [
    'x & echo FRAG & echo made > frag.txt', '" & echo FRAG & "', "' & echo FRAG & '", '%PATH% | more', '^& echo FRAG',
    'a\n& echo FRAG', '\r& echo FRAG', '&&', '||', '<in >out',
  ];
  for (const loginShell of ['git-bash', undefined, 'cmd']) {
    for (const words of hostile) {
      for (const [name, s] of Object.entries(await everyString(t, loginShell, words))) {
        const terminal = name === 'terminal';
        const read = cmdReads(terminal ? conhostLine(s) : s);
        assert.deepEqual(read.ran, [], `${loginShell} ${name}`);
        const as = terminal && loginShell ? 'terminal' : loginShell === 'cmd' ? 'starter' : 'guard';
        assert.ok(read[as], `${loginShell} ${name}`);
        if (as === 'terminal') assert.ok(!s.includes(words), 'nothing of the caller\'s is in it');
      }
    }
  }
  for (const [name, s] of Object.entries(await everyString(t, 'posix', hostile[0]))) {
    assert.ok(cmdReads(s).ran.length > 0, name);
    assert.doesNotMatch(s, /code_system/, `${name}: a host that is not Windows is sent no guard`);
  }
});

// PINS that the guard costs a POSIX login shell nothing a command can see: no
// output, no new environment name, no process between it and the shell.
test('the guard is silent and leaves no trace in bash and dash', () => {
  const plain = { loginShell: 'posix' };
  const see = ['/bin/sh', '-c', 'cat "/proc/$PPID/comm"; env | cut -d= -f1 | sort', 'sh'];
  for (const shell of ['/bin/bash', '/bin/dash', '/bin/sh']) {
    const run = (over) => unmarked(spawnSync(shell, ['-c', planOf(over).args.at(-1)], { encoding: 'utf8' }), NONCE);
    const guarded = run({ argv: see });
    const bare = run({ argv: see, ...plain });
    assert.equal(guarded.stderr, '', shell);
    assert.equal(guarded.status, 0, shell);
    assert.equal(guarded.stdout, bare.stdout, shell);
    assert.match(guarded.stdout, /^CC_REMOTE$/m, shell);
  }
});

// The property the arrival tests rest on, over every builder: nothing in the
// string is a shape the runtime rewrites.
test('every builder keeps backslash runs in front of a double quote, and emits no CR and no backslash at the end', async (t) => {
  const nasty = 'a\\\\b\rc\\\\\\';
  const strings = {
    ...await everyString(t, undefined, nasty),
    ...Object.fromEntries(Object.entries(await everyString(t, 'git-bash', nasty))
      .filter(([name]) => /reap/i.test(name)).map(([name, s]) => [`windows ${name}`, s])),
    noCr: planOf({ argv: ['x', nasty.replace('\r', '')] }).args.at(-1),
    starter: planOf({ loginShell: 'cmd' }).args.at(-1),
  };
  for (const [name, s] of Object.entries(strings)) {
    assert.equal(/\\{2,}(?!["\\])|\r|\\$/.test(s), false, `${name}: ${JSON.stringify(s)}`);
    assert.equal(windowsParses(s), s, name);
  }
  // Fixed commands never need the way round the command line.
  const probe = planOf({ argv: ['/bin/sh', '-c', PROBE_SCRIPT] });
  assert.equal(probe.stdinHead, undefined);
  for (const s of [probe.args.at(-1), strings.fileShell, strings.reap, strings.sessionReap, strings['windows reap'], strings['windows sessionReap']]) assert.ok(s.length < WINDOWS_KEEPS, `${s.length}`);
});

// PINS that the Windows relay is for a host known to be Windows and for no other: one that
// is not gets the shared script and nothing else, byte for byte, and one not known gets it
// behind the guard.
test('a host that is not Windows is sent the shared kill relay, unchanged', async (t) => {
  const { reap, sessionReap } = await everyString(t, 'posix', 'x');
  const unset = await everyString(t, undefined, 'x');
  for (const [sent, guarded, sid] of [[reap, unset.reap, undefined], [sessionReap, unset.sessionReap, '999999999']]) {
    const want = ` '/bin/sh' '-c' ${shellQuote(reapScriptFor({ token: TOKEN, sid }))}`;
    assert.equal(sent, want);
    assert.equal(guarded, `${CMD_GUARD_LINE}\n${want}`);
  }
});

// ── long commands, through the shipped launcher ──────────────────────

const sshRecord = (id, loginShell) => record(id, {
  kind: 'ssh',
  config: CONFIG,
  baseline: {
    state: 'ok', fingerprint: 'f', missing: [], checkedAt: null, ...(loginShell === undefined ? {} : { loginShell }),
  },
});

// Four remotes on one stub: a Windows host answering with Git Bash, one with no
// stored fact, one that is not Windows, and a Windows host answering with cmd.exe.
async function rig(t, { env = {}, ...host } = {}) {
  const store = await tempStore();
  let l = null;
  // Ahead of the stub's own, which removes the folder this launcher's ssh writes in.
  t.after(async () => { l?.closeStdin(); await l?.exited; await store.cleanup(); });
  const stub = await stubWindowsSsh(t, host);
  await writeRecord(store.dir, sshRecord('yes', 'git-bash'));
  await writeRecord(store.dir, sshRecord('unset', undefined));
  await writeRecord(store.dir, sshRecord('no', 'posix'));
  await writeRecord(store.dir, sshRecord('cmd', 'cmd'));
  l = new Launcher(['--kind', 'ssh'], { CODE_SYSTEM_STORE: store.dir, CODE_SYSTEM_SSH: stub.env, ...env });
  await l.hello();
  return { l, stub, store };
}

const ended = (l, id) => l.waitFor(f => f.id === id && (f.type === 'exit' || f.type === 'error'), { timeoutMs: 30_000 });
const outOf = (l, id, type = 'stdout') => Buffer.concat(l.frames.filter(f => f.id === id && f.type === type)
  .map(f => Buffer.from(f.dataB64, 'base64')));

// An argv whose whole command string, as `spawnPlan` spells it for a host known
// not to be Windows, is exactly `length` characters. Every word is different, so
// a lost or repeated piece shows.
function argvOfLength(length, remoteId, head = PRINTF) {
  const size = (argv) => planOf({ argv, remoteId, loginShell: 'posix' }).args.at(-1).length;
  const argv = [...head];
  let left = length - size(argv);
  for (let i = 0; left > 0; i++) {
    // One space and two quotes around each word.
    const n = Math.min(left - 3, 997);
    const rest = left - 3 - n;
    const take = rest > 0 && rest < 12 ? n - 12 : n;
    argv.push(`${i}:`.padEnd(take, 'x'));
    left -= take + 3;
  }
  assert.equal(size(argv), length, 'the test built the length it names');
  return argv;
}

for (const [remoteId, cmd] of [['yes', false], ['unset', false], ['cmd', true]]) {
  test(`long commands arrive whole on a Windows host (remote ${remoteId})`, async (t) => {
    const { l, stub } = await rig(t, { cmd });
    for (const length of [7_999, 8_001, WINDOWS_KEEPS + 1, 40_000, 200_000, 1_000_000]) {
      const argv = argvOfLength(length, remoteId);
      const id = `n${length}`;
      l.send({ type: 'exec', id, remoteId, cwd: '/', argv, stdin: 'ignore' });
      const end = await ended(l, id);
      assert.equal(end.type, 'exit', JSON.stringify(end));
      assert.equal(end.code, 0, `${length}: ${outOf(l, id, 'stderr')}`);
      assert.deepEqual(nulls(outOf(l, id)), argv.slice(2), `${length} characters`);
    }
    for (const s of await stub.commands()) assert.equal(windowsParses(s), s, 'ssh was given nothing the host would change');
  });
}

// PINS the boundary: the limit counts everything ssh is given, the guard included.
test('the command line is used up to 8,000 characters in all, and stdin from there', () => {
  const guard = CMD_GUARD_LINE.length + 1;
  const at = planOf({ argv: argvOfLength(8_000 - guard, 'r1') });
  assert.equal(at.args.at(-1).length, 8_000);
  assert.equal(at.stdinHead, undefined);
  assert.ok(planOf({ argv: argvOfLength(8_001 - guard, 'r1') }).stdinHead);
});

// PINS that Linux is untouched and that the stored fact reaches the builder on
// all three paths that spawn: an exec, a file operation and a terminal.
test('a host known not to be Windows is sent its long commands on the command line', async (t) => {
  const { l, stub, store } = await rig(t, { windows: false, env: { CODE_SYSTEM_CHANNEL: '0' } });
  const argv = argvOfLength(40_000, 'no');
  l.send({ type: 'exec', id: 'e', remoteId: 'no', cwd: '/', argv, stdin: 'ignore' });
  assert.equal((await ended(l, 'e')).code, 0);
  assert.deepEqual(nulls(outOf(l, 'e')), argv.slice(2));
  assert.equal((await stub.commands()).at(-1).length, 40_000);

  const file = path.join(await deepDir(store.dir), 'f');
  await writeThrough(l, 'no', 'w', file, Buffer.from('payload'));
  assert.ok((await stub.commands()).at(-1).length > WINDOWS_KEEPS, 'the script itself was the command');
  assert.equal(await fs.readFile(file, 'utf8'), 'payload');
});

// ── stdin after a long command ───────────────────────────────────────

for (const [remoteId, cmd, length] of [['yes', false, 20_000], ['cmd', true, 20_000], ['cmd', true, 1_000]]) {
  test(`a command of ${length} characters behind a head sees end of input, or an open pipe (remote ${remoteId})`, async (t) => {
    const { l } = await rig(t, { cmd });
    const sh = (script) => argvOfLength(length, remoteId, ['/bin/bash', '-c', script, 'sh']);
    l.send({ type: 'exec', id: 'eof', remoteId, cwd: '/', argv: sh('cat; echo END'), stdin: 'ignore' });
    assert.equal((await ended(l, 'eof')).code, 0);
    assert.equal(outOf(l, 'eof').toString(), 'END\n', 'end of input, and none of the command left in it');
    // `read -t` answers above 128 when it ran out of time and 1 at end of input.
    l.send({ type: 'exec', id: 'open', remoteId, cwd: '/', argv: sh('read -r -t 0.3 x; echo "$?:$x"'), stdin: 'pipe' });
    assert.equal((await ended(l, 'open')).code, 0);
    assert.match(outOf(l, 'open').toString(), /^1[2-9]\d:\n$/);
  });
}

// A path long enough that a script naming it does not fit on the command line.
async function deepDir(root) {
  let dir = root;
  while (dir.length < 3_500) dir = path.join(dir, "it's ".repeat(48).trim());
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function writeThrough(l, remoteId, id, file, data) {
  l.send({ type: 'writeFile', id, remoteId, path: file, atomic: true });
  l.send({ type: 'data', id, seq: 0, dataB64: data.toString('base64') });
  l.send({ type: 'end', id });
  const end = await l.waitFor(f => f.id === id && (f.type === 'writeFileResult' || f.type === 'error'), { timeoutMs: 20_000 });
  assert.equal(end.type, 'writeFileResult', JSON.stringify(end));
}

for (const cmd of [false, true]) test(`a long file-operation script still gets its payload (${cmd ? 'cmd.exe' : 'Git Bash'})`, async (t) => {
  const { l, stub, store } = await rig(t, { cmd, env: { CODE_SYSTEM_CHANNEL: '0' } });
  const file = path.join(await deepDir(store.dir), 'f');
  const data = randomBytes(60_000);
  for (const remoteId of cmd ? ['cmd'] : ['yes', 'unset']) {
    await writeThrough(l, remoteId, `w-${remoteId}`, file, data);
    assert.deepEqual(await fs.readFile(file), data);
    await fs.rm(file);
  }
  for (const s of await stub.commands()) assert.ok(s.length < WINDOWS_KEEPS, 'the script did not fit on the command line');
});

test('a long command that arrives cut runs nothing and exits 125', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-wincut-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const made = path.join(dir, 'ran');
  const plan = planOf({
    argv: argvOfLength(20_000, 'r1', ['/bin/sh', '-c', 'touch "$0"', made]), loginShell: 'git-bash',
  });
  const head = plan.stdinHead;
  assert.ok(Buffer.isBuffer(head), 'the command travels on stdin');
  for (const n of [0, 1, 200, head.length - 30, head.length - 25, head.length - 1]) {
    const r = runOn('windows', plan, head.subarray(0, n));
    assert.equal(r.status, 125, `${n} of ${head.length}: ${r.stderr}`);
    assert.match(r.before, /did not arrive whole/);
    await assert.rejects(fs.stat(made), { code: 'ENOENT' }, `${n} of ${head.length} ran the command`);
  }
  assert.equal(runOn('windows', plan).status, 0);
  await fs.stat(made);
});

test('a cut head runs nothing on a cmd.exe host', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-wincut-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const made = path.join(dir, 'ran');
  for (const argv of [['/usr/bin/touch', made], ['/usr/bin/touch', made, 'cr\r'.repeat(3)]]) {
    const plan = planFor('cmd', { argv, cwd: dir });
    const head = plan.stdinHead;
    // Without its last newline it is whole.
    const lengths = [...Array(24).keys()].map(i => Math.floor((i * (head.length - 1)) / 24));
    for (const n of [...lengths, ...[2, 3, 4, 5, 6, 10].map(i => head.length - i)]) {
      runOn('cmd', plan, head.subarray(0, n));
      await assert.rejects(fs.stat(made), { code: 'ENOENT' }, `${n} of ${head.length} ran the command`);
    }
    assert.equal(runOn('cmd', plan).status, 0);
    await fs.rm(made);
  }
});

// PINS parity with a Git Bash login shell, which reads `~/.bashrc` for a command:
// it is applied, it cannot take the command off stdin, and it need not be there.
test('a cmd.exe host applies ~/.bashrc, which cannot eat the command', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-winrc-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, SHELL: 'C:\\WINDOWS\\system32\\cmd.exe' };
  const plan = planFor('cmd', { argv: ['/bin/sh', '-c', 'echo "$FROM_RC"; cat; basename "$SHELL"'], stdinMode: 'pipe' });
  const run = () => {
    const r = runOn('cmd', plan, Buffer.concat([plan.stdinHead, Buffer.from('payload\n')]), env);
    assert.equal(r.status, 0, String(r.stderr));
    assert.equal(r.stderr.toString(), '');
    return r.stdout.toString();
  };
  assert.equal(run(), '\npayload\nbash\n', 'no such file');
  await fs.writeFile(path.join(home, '.bashrc'), 'export FROM_RC=set; cat >/dev/null\n');
  assert.equal(run(), 'set\npayload\nbash\n');
});

// PINS that the login shell is asked for nothing but single quotes, as for every
// other command: fish and csh are login shells too. Nothing inside the quotes is
// a character one of them treats as special there.
test('the fixed command in front of a long one needs only single quotes of the login shell', () => {
  const plan = planOf({ argv: argvOfLength(20_000, 'r1') });
  assert.ok(plan.stdinHead);
  const [guard, fixed] = plan.args.at(-1).split('\n');
  assert.equal(guard, CMD_GUARD_LINE);
  const m = /^ '\/bin\/sh' '-c' '([^']*)'$/.exec(fixed);
  assert.ok(m, plan.args.at(-1));
  assert.doesNotMatch(m[1], /[\\!\n\r]/);
});

test('a long command on a host with no `head` on PATH says so, and runs nothing', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-winhead-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const made = path.join(dir, 'ran');
  const plan = planOf({ argv: argvOfLength(20_000, 'r1', ['/usr/bin/touch', made]) });
  for (const shell of ['/bin/bash', '/bin/sh']) {
    const r = spawnSync(shell, ['-c', plan.args.at(-1)], { input: plan.stdinHead, env: { PATH: dir } });
    assert.equal(r.status, 125, String(r.stderr));
    assert.match(r.stderr.toString(), /code-system: .*\bhead\b.*PATH/);
    assert.doesNotMatch(r.stderr.toString(), /arrive whole/);
  }
  await assert.rejects(fs.stat(made), { code: 'ENOENT' });
});

// ── refusals ─────────────────────────────────────────────────────────

const ERRNO = new RegExp(`\\b(${FS_ERROR_CODES.filter(c => c !== 'EUNKNOWN').join('|')})\\b`);

function assertRefused(end, needles) {
  assert.equal(end.type, 'error', JSON.stringify(end));
  assert.equal(end.code, 'EUNKNOWN');
  for (const re of needles) assert.match(end.message, re);
  // cc reads an errno word in this text as the command's own failure.
  assert.doesNotMatch(end.message, ERRNO);
}

// PINS the boundary itself, in bytes of what goes over stdin.
test('a command of exactly the limit is sent, and one byte more is refused', () => {
  const LIMIT = 1024 * 1024;
  // What stdin carries besides the command string: ` #` and the token.
  const argv = argvOfLength(LIMIT - TOKEN.length - 2, 'r1');
  const plan = planOf({ argv });
  assert.equal(plan.stdinHead.length, LIMIT);
  const r = runOn('windows', plan);
  assert.equal(r.status, 0, String(r.stderr));
  assert.deepEqual(nulls(r.stdout), argv.slice(2));
  const over = [...argv.slice(0, -1), `${argv.at(-1)}x`];
  assert.throws(() => planOf({ argv: over }), new RegExp(`\\b${LIMIT + 1}\\b.*\\b${LIMIT}\\b`));
});

test('a cmd.exe host takes a head of exactly the limit, and one byte more is refused', () => {
  const LIMIT = 1024 * 1024;
  const spare = LIMIT - planFor('cmd', { argv: [...PRINTF, ''] }).stdinHead.length;
  const fill = (n) => Array.from({ length: 11 }, (_, i) => 'x'.repeat(i < 10 ? 100_000 : n - 1_000_000 - 30));
  const plan = planFor('cmd', { argv: [...PRINTF, ...fill(spare)] });
  assert.equal(plan.stdinHead.length, LIMIT);
  assert.deepEqual(nulls(runOn('cmd', plan).stdout), fill(spare));
  assert.throws(() => planFor('cmd', { argv: [...PRINTF, ...fill(spare + 1)] }), new RegExp(`\\b${LIMIT + 1}\\b.*\\b${LIMIT}\\b`));
});

test('past the limit a command is refused by name and ssh is never started', async (t) => {
  const { l, stub } = await rig(t);
  const argv = ['/bin/echo', ...Array.from({ length: 11 }, () => 'x'.repeat(100_000))];
  for (const remoteId of ['yes', 'unset', 'cmd']) {
    l.send({ type: 'exec', id: remoteId, remoteId, cwd: '/', argv, stdin: 'ignore' });
    assertRefused(await ended(l, remoteId), [/\b11\d{5}\b/, /\b1048576\b/]);
  }
  // A NUL cannot be an argument. On stdin the shell would drop it and run
  // something else, so it is refused as it is on the command line.
  for (const [id, remoteId, fill] of [['nul', 'yes', 20_000], ['nulShort', 'cmd', 1]]) {
    l.send({ type: 'exec', id, remoteId, cwd: '/', argv: ['/bin/echo', `a\0b${'x'.repeat(fill)}`], stdin: 'ignore' });
    assert.equal((await ended(l, id)).type, 'error');
  }
  assert.deepEqual(await stub.commands(), []);
});

const PYTHON = process.env.CODE_SYSTEM_PYTHON?.trim() || 'python3';
const pty = await probePtyHelper({ python: PYTHON });
const NO_PTY = pty.ok ? false : `the pty helper cannot run here (${pty.reason})`;

const openTerminal = (l, id, remoteId, argv, { pty: over = {}, cwd = '/' } = {}) => l.send({
  type: 'exec', id, remoteId, cwd, ...(argv ? { argv } : {}), pty: { cols: 80, rows: 24, term: 'xterm', ...over },
});
const typeInto = (l, id, text) => l.send({ type: 'input', id, dataB64: Buffer.from(text).toString('base64') });

// PINS that a host with no stored fact, which may cut a command line, is never sent one
// it could cut, and that a host known not to be Windows is sent any.
test('a long terminal command is refused on a host not checked yet, and ssh is never started', { skip: NO_PTY }, async (t) => {
  const { l, stub } = await rig(t, { windows: false });
  const argv = ['/bin/echo', 'x'.repeat(20_000)];
  openTerminal(l, 'unset', 'unset', argv);
  assertRefused(await ended(l, 'unset'), [/terminal/]);
  assert.deepEqual(await stub.commands(), []);
  openTerminal(l, 'no', 'no', argv);
  await ended(l, 'no');
  assert.ok((await stub.commands())[0].includes('x'.repeat(20_000)), 'the terminal was started');
});

// ── terminals on a Windows host ──────────────────────────────────────

const WINDOWS = { cmd: { cmd: true }, 'git-bash': {} };
const REMOTE = { cmd: 'cmd', 'git-bash': 'yes' };
const ptyPlanOf = (over = {}) => createSshTransport({ cli: ['ssh'] })
  .ptyPlan(CONFIG, { command: ['x'], token: TOKEN, nonce: 'ab12', remoteId: 'r1', loginShell: 'cmd', ...over });
// The ssh commands that are not a terminal: with no held channel, a kill relay each.
const relays = async (stub) => (await stub.argvs()).filter(argv => !argv.includes('-tt'));
// The parent of `p`, or null once `p` has ended.
const parentOf = (p) => {
  try { return Number(/^PPid:\t(\d+)$/m.exec(readFileSync(`/proc/${p}/status`, 'latin1'))?.[1]); } catch { return null; }
};
const clientsOf = (stub) => holding('LogLevel=ERROR').filter(p => clientOf(stub, p));

// A launcher whose ssh is the shell script `body`, with the terminal's nonce in `$n`.
async function scripted(t, body) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-winsay-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'ssh');
  await fs.writeFile(bin, `#!/bin/bash\ncase " $* " in *" -tt "*) ;; *) exit 0 ;; esac\n`
    + `n=$(printf '%s' "\${@: -1}" | grep -oE '[0-9a-f]{24} COMMAND' | head -n 1 | cut -d' ' -f1)\n${body}\n`, { mode: 0o755 });
  return (await rig(t, { env: { CODE_SYSTEM_SSH: JSON.stringify([bin]) } })).l;
}
const starters = async (stub) => (await stub.commands()).filter(s => s.startsWith('eval$IFS$1 '));

for (const [name, host] of Object.entries(WINDOWS)) {
  const remoteId = REMOTE[name];

  // PINS that nothing between cc and the program reads a word: argv, environment and
  // cwd arrive as sent, and what is on ssh's own command line does not depend on them.
  test(`hostile argv, environment and cwd reach a terminal's program exactly (${name})`, { skip: NO_PTY }, async (t) => {
    const { l, stub, store } = await rig(t, host);
    const cwd = path.join(await fs.realpath(store.dir), 'a\\\\b & %PATH% "it\'s" cr\r{x}');
    await fs.mkdir(cwd);
    for (const [i, words] of batches(HOSTILE, 12_000).entries()) {
      const id = `t${i}`;
      const names = words.map((_, k) => `V${k}`);
      openTerminal(l, id, remoteId,
        ['/bin/bash', '-c', 'stty -opost; printf "START"; { pwd -P; echo x; } | tr "\\n" "."; printf "%s\\0" "" "$@" "$CC_REMOTE" "$TERM"; for ((i=0;i<$0;i++)); do n=V$i; printf "%s\\0" "${!n}"; done', String(words.length), ...words],
        { cwd, pty: { envOverlay: Object.fromEntries(words.map((w, k) => [names[k], w])) } });
      const end = await ended(l, id);
      assert.deepEqual([end.type, end.code], ['exit', 0], `${JSON.stringify(end)} ${l.stderr}`);
      const [where, ...seen] = outOf(l, id).toString().split('START')[1].split('\0');
      assert.equal(where, `${cwd}.x.`);
      assert.deepEqual(seen.slice(0, -1), [...words, remoteId, 'xterm', ...words]);
    }
    const sent = await starters(stub);
    assert.ok(sent.length > 1);
    const fixed = sent.map(s => s.replace(/[0-9a-f]{24}/g, 'N').replace(/head -c \d+/g, 'head -c B'));
    assert.equal(new Set(fixed).size, 1, 'two terminals differ in the nonce and the length only');
    assert.deepEqual(await stub.ran(), []);
  });

  // PINS that the program's exit code is told though ssh always says 0.
  test(`a terminal's exit code is the program's, though ssh exits 0 (${name})`, { skip: NO_PTY }, async (t) => {
    const { l } = await rig(t, host);
    for (const [script, code] of [['exit 0', 0], ['exit 3', 3], ['kill -TERM $$', 143]]) {
      openTerminal(l, `c${code}`, remoteId, ['/bin/sh', '-c', `echo LAST; ${script}`]);
      const end = await ended(l, `c${code}`);
      assert.deepEqual([end.type, end.code, end.signal, end.timedOut], ['exit', code, null, false], JSON.stringify(end));
      assert.match(outOf(l, `c${code}`).toString(), /LAST\r\n/);
      assert.doesNotMatch(outOf(l, `c${code}`).toString(), /EXIT|STARTED|COMMAND|eval/, 'nothing of ours reaches the user');
      assert.equal(framesOf(l, `c${code}`)[0].type, 'ptyStarted');
    }
  });

  // PINS that a lost connection is never reported as a program that ended well.
  test(`a client killed under a running terminal is a lost connection, never an exit (${name})`, { skip: NO_PTY }, async (t) => {
    const { l, stub } = await rig(t, host);
    openTerminal(l, 'k', remoteId, ['/bin/sh', '-c', 'echo READY; exec cat']);
    await until(l, 'k', /READY/);
    const [client] = clientsOf(stub);
    safeKill(client, 'SIGKILL', { expect: 'LogLevel=ERROR' });
    const end = await ended(l, 'k');
    assert.deepEqual([end.type, end.code], ['error', 'ETRANSPORT'], JSON.stringify(end));
    assert.equal(framesOf(l, 'k').some(f => f.type === 'exit'), false);
  });

  // PINS each of the two things that clear up after a terminal, apart from the other:
  // the hang-up of its client, on a host where the kill relay does nothing, and the relay.
  test(`a terminal that ends is hung up, and the far side is told to reap it (${name})`, { skip: NO_PTY }, async (t) => {
    const { l, stub } = await rig(t, { ...host, relays: false, env: { CODE_SYSTEM_CHANNEL: '0' } });
    const marker = `7${process.pid}${Date.now() % 1e6}`;
    t.after(() => { for (const p of holding(marker)) safeKill(p, 'SIGKILL', { expect: marker }); });
    openTerminal(l, 'a', remoteId, ['/bin/sh', '-c', `sleep ${marker} & exit 6`]);
    assert.equal((await ended(l, 'a')).code, 6);
    assert.ok(await settle(() => holding(marker).length === 0 && clientsOf(stub).length === 0, 5_000), 'the hang-up ended both');
    assert.ok(await settle(async () => (await relays(stub)).length === 1, 5_000), 'one relay after an exit');
    openTerminal(l, 'k', remoteId, ['/bin/sh', '-c', 'echo READY; exec cat']);
    await until(l, 'k', /READY/);
    safeKill(clientsOf(stub)[0], 'SIGKILL', { expect: 'LogLevel=ERROR' });
    assert.equal((await ended(l, 'k')).code, 'ETRANSPORT');
    assert.ok(await settle(async () => (await relays(stub)).length === 2, 5_000), 'and one after a lost connection');
  });

  // PINS where a terminal ends: on the program's end, not on ssh's, which waits for a
  // job the program left. And that ending it ends its own client and nothing shared.
  test(`a terminal whose program leaves a job behind ends at once, and another one goes on (${name})`, { skip: NO_PTY }, async (t) => {
    const { l, stub } = await rig(t, host);
    const marker = `7${process.pid}${Date.now() % 1e6}`;
    t.after(() => { for (const p of holding(marker)) safeKill(p, 'SIGKILL', { expect: marker }); });
    openTerminal(l, 'b', remoteId, ['/bin/sh', '-c', 'echo READY; while read -r x; do echo "got:$x"; done']);
    await until(l, 'b', /READY/);
    openTerminal(l, 'a', remoteId, ['/bin/sh', '-c', `sleep ${marker} & exit 6`]);
    const end = await l.waitFor(f => f.id === 'a' && (f.type === 'exit' || f.type === 'error'), { timeoutMs: 10_000 });
    assert.deepEqual([end.type, end.code], ['exit', 6], JSON.stringify(end));
    assert.ok(await settle(() => holding(marker).length === 0, 5_000), 'the job went with it');
    assert.ok(await settle(() => clientsOf(stub).length === 1, 5_000), 'and its client');
    typeInto(l, 'b', 'still here\n');
    await until(l, 'b', /got:still here/);
    for (const argv of await stub.argvs()) assert.equal(argv.includes('-O'), false, 'nothing is asked of the shared connection');
    l.send({ type: 'close', id: 'b' });
  });

  // PINS that ssh's own window change is the resize there: the tty is one that no other
  // session can open. So there is nothing to wait for, and no input waits.
  test(`a resize reaches the program with no second ssh command, and holds no input (${name})`, { skip: NO_PTY }, async (t) => {
    const { l, stub } = await rig(t, host);
    openTerminal(l, 'r', remoteId, ['/bin/sh', '-c', 'echo READY; while read -r x; do stty size; done']);
    // Before the start as well.
    l.send({ type: 'resize', id: 'r', cols: 90, rows: 30 });
    await until(l, 'r', /READY/);
    typeInto(l, 'r', '\n');
    await until(l, 'r', /^30 90\r$/m);
    l.send({ type: 'resize', id: 'r', cols: 100, rows: 40 });
    assert.ok(await settle(async () => { typeInto(l, 'r', '\n'); return /^40 100\r$/m.test(outOf(l, 'r')); }, 5_000));
    assert.equal((await stub.commands()).length, 1, 'the terminal, and nothing else');
    assert.doesNotMatch(l.stderr, /could not be relayed/);
    l.send({ type: 'close', id: 'r' });
  });

  // PINS both ends of the input credit: what we type is ours, and what cc typed before
  // the start waits for the program.
  test(`input before the start reaches the program, and only cc's bytes are credited (${name})`, { skip: NO_PTY }, async (t) => {
    const { l } = await rig(t, host);
    openTerminal(l, 'i', remoteId, ['/bin/sh', '-c', 'read -r x; echo "got:$x"; read -r y']);
    typeInto(l, 'i', 'early\n');
    await until(l, 'i', /got:early\r\n/);
    assert.equal(creditedOf(l, 'i'), 6);
    const types = framesOf(l, 'i').map(f => f.type);
    assert.ok(types.indexOf('ptyStarted') < types.indexOf('inputAck'), `${types}`);
    l.send({ type: 'close', id: 'i' });
  });

  // PINS that the end waits for output cc has no room for yet, and loses none of it.
  test(`a program that ends with output still unread exits once it has been read (${name})`, { skip: NO_PTY }, async (t) => {
    const { l } = await rig(t, host);
    const total = PTY_WINDOW_BYTES + 5_000;
    openTerminal(l, 'f', remoteId, ['/bin/sh', '-c', `head -c ${total} /dev/zero | tr '\\0' x; exit 5`]);
    assert.ok(await settle(() => outOf(l, 'f').length === PTY_WINDOW_BYTES, 10_000), `${outOf(l, 'f').length}`);
    await new Promise(r => setTimeout(r, 200));
    assert.equal(framesOf(l, 'f').some(f => f.type === 'exit'), false);
    l.send({ type: 'ack', id: 'f', bytes: PTY_WINDOW_BYTES });
    assert.equal((await ended(l, 'f')).code, 5);
    assert.equal(outOf(l, 'f').toString().replaceAll(/[^x]/g, '').length, total);
  });

  // PINS the same when one read brings the last output and the exit code together: the
  // helper is stopped until the program is gone, so it finds both.
  test(`a program whose last output comes with its exit code still exits, once that is read (${name})`, { skip: NO_PTY }, async (t) => {
    const { l, store } = await rig(t, host);
    const go = path.join(store.dir, 'go');
    const first = PTY_WINDOW_BYTES - 100;
    openTerminal(l, 'f', remoteId, ['/bin/sh', '-c',
      `head -c ${first} /dev/zero | tr '\\0' x; while [ ! -e "$0" ]; do sleep 0.02; done; head -c 200 /dev/zero | tr '\\0' y; exit 5`, go]);
    const count = (c) => outOf(l, 'f').toString().split(c).length - 1;
    assert.ok(await settle(() => count('x') === first, 10_000), `${count('x')}`);
    const [helper] = holding('ptyHelper.py').filter(p => parentOf(p) === l.pid);
    // Only while it is this launcher's child, so never a process that took its number.
    const signal = (sig) => parentOf(helper) === l.pid && safeKill(helper, sig, { expect: 'ptyHelper.py' });
    t.after(() => signal('SIGCONT'));
    assert.equal(signal('SIGSTOP'), true, 'the helper is stopped');
    await fs.writeFile(go, '');
    assert.ok(await settle(() => holding(go).length === 0, 5_000), 'the program is gone');
    await new Promise(r => setTimeout(r, 200));
    assert.equal(signal('SIGCONT'), true, 'and goes on');
    assert.ok(await settle(() => outOf(l, 'f').length === PTY_WINDOW_BYTES, 5_000), `${outOf(l, 'f').length}`);
    assert.ok(count('y') > 0 && count('y') < 200, `the credit ran out inside the last output: ${count('y')}`);
    await new Promise(r => setTimeout(r, 200));
    assert.equal(framesOf(l, 'f').some(f => f.type === 'exit' || f.type === 'error'), false);
    l.send({ type: 'ack', id: 'f', bytes: PTY_WINDOW_BYTES });
    const end = await ended(l, 'f');
    assert.deepEqual([end.type, end.code], ['exit', 5], JSON.stringify(end));
    assert.equal(count('y'), 200);
  });

  // PINS a full shared connection: a client that then gets in is a terminal like any
  // other, and one that does not is named, after one try and no more.
  test(`a shared connection with no room costs one more login, or says so (${name})`, { skip: NO_PTY }, async (t) => {
    const { l } = await rig(t, { ...host, sessions: 'own-login' });
    openTerminal(l, 's', remoteId, ['/bin/sh', '-c', 'echo IN; exit 3']);
    assert.equal((await ended(l, 's')).code, 3);
    assert.match(outOf(l, 's').toString(), /IN\r\n/);
    assert.doesNotMatch(outOf(l, 's').toString(), /refused|mux_client/);
    const full = await rig(t, { ...host, sessions: 'refused' });
    openTerminal(full.l, 's', remoteId, ['/bin/sh', '-c', 'echo IN']);
    assertRefused(await ended(full.l, 's'), [/no room for another session/, /Permission denied/]);
    await new Promise(r => setTimeout(r, 300));
    assert.equal((await starters(full.stub)).length, 1, 'a failed login is not repeated');
  });

  test(`a missing program and a missing cwd are named, and nothing starts (${name})`, { skip: NO_PTY }, async (t) => {
    const { l } = await rig(t, host);
    openTerminal(l, 'p', remoteId, ['/no/such/program']);
    openTerminal(l, 'w', remoteId, ['/bin/true'], { cwd: '/no/such/folder' });
    for (const id of ['p', 'w']) {
      const end = await ended(l, id);
      assert.deepEqual([end.type, end.code], ['error', 'ENOENT'], JSON.stringify(end));
      assert.equal(framesOf(l, id).some(f => f.type === 'ptyStarted'), false);
    }
  });
}

// PINS that the string's fixed text keeps the rules that carry it through a console
// host, cmd.exe and Git Bash's runtime, and is the one that was run on a real host.
test('a terminal\'s fixed string goes through a console host unchanged', () => {
  const s = ptyPlanOf().args.at(-1);
  const [first, second, ...more] = s.split('\n');
  assert.deepEqual(more, []);
  assert.equal(conhostLine(first), first, 'every quoted argument holds a space, and only those');
  const { terminal } = cmdReads(s);
  assert.ok(terminal, first);
  assert.equal(first, cmdTerminalLine(terminal));
  assert.doesNotMatch(terminal, /["%!{}*?[]|\\$/);
  const [word, zero, one] = gitBashTerminalArgs(s);
  assert.deepEqual([word, zero, one], ['eval$IFS$1', '#', terminal]);
  assert.equal(second, ` '/bin/sh' '-c' ${shellQuote(terminal)}`);
  assert.equal(ptyPlanOf({ loginShell: 'git-bash' }).args.at(-1), s, 'one string for both shells');
});

// PINS the host that reads the whole string: WSL's own sshd, whose shell is a Linux
// one. Its tty can be opened from elsewhere, so there the resize is relayed.
for (const shell of ['/bin/bash', '/bin/dash']) {
  test(`a POSIX shell given the whole string starts the terminal too (${shell})`, { skip: NO_PTY }, async (t) => {
    const { l, stub } = await rig(t, { windows: false, shell, env: { CODE_SYSTEM_CHANNEL: '0' } });
    openTerminal(l, 'w', 'yes', ['/bin/sh', '-c', 'echo "[$1]"; read -r x; stty size; exit 4', 'sh', "it's & \"%PATH%\""]);
    await until(l, 'w', /\[it's & "%PATH%"\]/);
    l.send({ type: 'resize', id: 'w', cols: 100, rows: 40 });
    typeInto(l, 'w', '\n');
    assert.equal((await ended(l, 'w')).code, 4);
    assert.match(outOf(l, 'w').toString(), /^40 100\r$/m);
    assert.ok((await stub.commands()).some(s => /stty/.test(s) && /-F/.test(s) && /\b100\b/.test(s)), 'relayed');
  });
}

// PINS that only a tty no other session can open goes without the relay.
test('a resize is relayed to a Windows host whose tty is not a numbered console', { skip: NO_PTY }, async (t) => {
  const { l, stub } = await rig(t, { tty: '/dev/console', relays: false, env: { CODE_SYSTEM_CHANNEL: '0' } });
  openTerminal(l, 'r', 'yes', ['/bin/sh', '-c', 'echo READY; exec cat']);
  await until(l, 'r', /READY/);
  l.send({ type: 'resize', id: 'r', cols: 100, rows: 40 });
  assert.ok(await settle(async () => (await stub.commands()).some(s => /stty -F .*\/dev\/console.* cols 100 rows 40/.test(s)), 5_000), 'relayed');
  l.send({ type: 'close', id: 'r' });
});

// PINS that a cut inside the group runs not one command of it. A cut in the last
// characters may leave the group whole, which is the next test's.
test('a typed command cut before its closing brace runs nothing', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-wincut-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const made = path.join(dir, 'ran');
  const { typed } = ptyPlanOf({ command: ['/usr/bin/touch', made] });
  const run = (b) => spawnSync('/bin/bash', ['-c', 's=$(base64 -d 2>/dev/null); IFS=; set -f; eval $s'], { input: b });
  for (let n = 0; n < typed.length - 8; n += 7) {
    run(typed.subarray(0, n));
    await assert.rejects(fs.stat(made), { code: 'ENOENT' }, `${n} of ${typed.length} ran the command`);
  }
  run(typed);
  await fs.stat(made);
});

// PINS that a lost connection inside the command, at any point, never starts the program:
// where the command still decodes whole, the far side asks for the environment, and with
// the connection gone nobody answers.
test('a command cut short by a lost connection never starts its program', { skip: NO_PTY }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-wincut-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const blob = Buffer.from('eval ""\n');
  const nonce = 'ab12';
  // The far bash with only `bytes` of the command ever arriving; `whole` gets the rest too.
  const far = async (n, whole = false) => {
    const made = path.join(dir, `ran${n}`);
    const plan = ptyPlanOf({ nonce, command: ptyTrampolineArgv({
      nonce, cwd: '/', cols: 80, rows: 24, mode: 'child', blobBytes: blob.length, argv: ['/usr/bin/touch', made], viaConsole: true,
    }) });
    const bytes = plan.typed.length + n;
    const reader = cmdReads(plan.args.at(-1)).terminal.replace(/head -c \d+/, `head -c ${bytes}`);
    let out = '';
    let over = false;
    const sent = new Set();
    const p = spawnPty({
      interpreter: pty.interpreter, argv: ['/bin/bash', '-c', reader], env: process.env, programEnv: {}, cwd: '/', cols: 80, rows: 24,
      maxQueuedBytes: 1 << 20,
    }, {
      onStarted() {}, onWritten() {}, onExit() { over = true; }, onFailed() { over = true; },
      onData(b) {
        out += b.toString('latin1');
        for (const [kind, answer] of [['COMMAND', plan.typed.subarray(0, bytes)], ...(whole ? [['OVERLAY', blob], ['STARTED', '\n']] : [])]) {
          if (sent.has(kind) || !new RegExp(`${nonce} ${kind}[^\\x07]*\\x07`).test(out)) continue;
          sent.add(kind);
          p.write(Buffer.from(answer));
        }
      },
    });
    const asked = () => out.includes(`${nonce} OVERLAY`);
    assert.ok(await settle(() => over || (!whole && asked()), 10_000), JSON.stringify(out));
    p.close();
    await new Promise(r => setTimeout(r, 150));
    return { ran: await fs.stat(made).then(() => true, () => false), asked: asked(), length: plan.typed.length };
  };
  const { ran, length } = await far(0, true);
  assert.equal(ran, true, 'uncut, and answered, it starts');
  const cuts = [...Array.from({ length: 12 }, (_, i) => i + 1), ...[1, 2, 3].map(i => Math.floor(length * i / 4)), length];
  const seen = await Promise.all(cuts.map(n => far(-n)));
  for (const [i, { ran: started }] of seen.entries()) assert.equal(started, false, `cut by ${cuts[i]} of ${length}`);
  assert.ok(seen[0].asked, 'a cut of the last character does reach the script');
});

// PINS the limit in bytes typed, and that nothing is started past it.
test('a typed command of exactly the limit is sent, and past it the terminal is refused', { skip: NO_PTY }, async (t) => {
  const textOf = (plan) => Buffer.from(plan.typed.toString(), 'base64').length;
  const room = (PTY_INPUT_WINDOW_BYTES / 4) * 3 - textOf(ptyPlanOf({ command: ['x', ''] }));
  assert.equal(ptyPlanOf({ command: ['x', 'y'.repeat(room)] }).typed.length, PTY_INPUT_WINDOW_BYTES);
  assert.throws(() => ptyPlanOf({ command: ['x', 'y'.repeat(room + 1)] }), new RegExp(`\\b${PTY_INPUT_WINDOW_BYTES + 4}\\b.*\\b${PTY_INPUT_WINDOW_BYTES}\\b`));
  const { l, stub } = await rig(t, { cmd: true });
  for (const id of ['cmd', 'yes']) {
    openTerminal(l, id, id, ['/bin/echo', 'x'.repeat(200_000)]);
    assertRefused(await ended(l, id), [/terminal/, new RegExp(`\\b${PTY_INPUT_WINDOW_BYTES}\\b`)]);
  }
  assert.deepEqual(await stub.commands(), []);
});

// PINS that a terminal which cannot start on a Windows host says why, and that the
// words are the card's.
test('a terminal is refused by name with no Git Bash, and on a host the last check did not find', { skip: NO_PTY }, async (t) => {
  const none = await rig(t, { cmd: true, gitBash: false });
  openTerminal(none.l, 't', 'cmd');
  assertRefused(await ended(none.l, 't'), [/Git Bash was not found on this Windows host/, /gitforwindows\.org/]);
  // bash answers the guard's `set` with every variable it has, however many those are.
  const env = { CODE_SYSTEM_TEST_FILL: 'v'.repeat(20_000) };
  for (const [host, needles] of [[{ cmd: true }, [/cmd\.exe/]], [{}, [/Windows host/, /not the one/]], [{ env }, [/Windows host/, /not the one/]]]) {
    const { l, stub } = await rig(t, host);
    openTerminal(l, 't', 'unset', ['/bin/sh', '-c', 'x & echo made > frag.txt']);
    assertRefused(await ended(l, 't'), [...needles, /Nothing was run/, /Disconnect and Connect/]);
    assert.deepEqual(await stub.ran(), []);
  }
});

// PINS a refusal the console host broke up: it wraps a line while its screen scrolls. The
// bytes are what a real host sent to a terminal of 20 by 5, and to one of 7 by 3.
test('a refusal wrapped on a small screen is still named', { skip: NO_PTY }, async (t) => {
  const opening = '\\e[2J\\e[m\\e[H\\e]0;C:\\\\WINDOWS\\\\system32\\\\conhost.exe\\a\\e[?25h';
  for (const [remoteId, bytes, needle] of [
    ['cmd', 'operable program or \\r\\n\\e[4;20H batch file.\\r\\ncode-system: Git Bas\\r\\n\\e[4;20Hsh was not found     \\r\\e[?9001l\\n', /Git Bash was not found on this Windows host/],
    ['cmd', 'code-sy\\r\\n\\e[2;7Hystem: G\\r\\n\\e[2;7HGit Bash\\r\\n\\e[2;7Hh was no\\r\\n\\e[2;7Hot found\\e[3;1H', /Git Bash was not found on this Windows host/],
    ['unset', 'code-system: this log\\r\\n\\e[2;7Hgin shel\\r\\n\\e[2;7Hll is cm\\r\\n\\e[2;7Hmd.exe  \\r', /is cmd\.exe, which/],
  ]) {
    const l = await scripted(t, `printf '%b' '${opening}${bytes}'`);
    openTerminal(l, 't', remoteId);
    assertRefused(await ended(l, 't'), [needle]);
  }
  // Only the repeated character makes it one line: with another after the move, two texts
  // that would read as a refusal together are not one.
  for (const rest of ['h was not found', 'xh was not found']) {
    const l = await scripted(t, `printf '%b' '${opening}code-system: Git Bas\\r\\n\\e[4;20H${rest}\\r\\n'`);
    openTerminal(l, 't', 'cmd');
    assertRefused(await ended(l, 't'), [/default ssh shell is not the one/]);
  }
});

// PINS that a host known not to be Windows keeps its own reading of a failure, whatever
// words of ours stand in it.
test('a Linux host whose failure holds a refusal of ours is classified as before', { skip: NO_PTY }, async (t) => {
  const down = await scripted(t, "printf 'ssh: connect to host box port 22: Connection refused\\r\\ncode-system: Git Bash was not found\\r\\n'; exit 255");
  openTerminal(down, 't', 'no');
  assert.equal((await ended(down, 't')).code, 'ENOREMOTE');
  const said = await scripted(t, "printf 'code-system: this login shell is cmd.exe\\r\\n'; exit 1");
  openTerminal(said, 't', 'no');
  assert.match((await ended(said, 't')).message, /transport ended \(exit 1\).*: code-system: this login shell is cmd\.exe$/);
});

// PINS that once the far side has asked for the command, nothing it printed is read as a
// reason or repeated to cc.
test('a client that dies after it asked for the command is neither named nor quoted', { skip: NO_PTY }, async (t) => {
  for (const text of ['Git Bash was not found', 'this login shell is cmd.exe']) {
    const l = await scripted(t, `stty raw -echo; printf '\\033]0;%s COMMAND\\007' "$n"; head -c 8 >/dev/null; printf 'code-system: ${text}\\r\\n'; exit 0`);
    openTerminal(l, 't', 'cmd');
    const end = await ended(l, 't');
    assert.equal(end.code, 'EUNKNOWN');
    assert.match(end.message, /^the terminal's transport ended \(exit 0\) before the program started$/);
    assert.equal(end.stderr, undefined);
  }
});

// PINS that every path of the launcher carries the stored fact, over one host that
// is not Windows: exec, file operation, listing of `/`, kill relay, terminal, resize.
test('a host known not to be Windows is never sent the guard, on any path', { skip: NO_PTY }, async (t) => {
  const { l, stub, store } = await rig(t, { windows: false, env: { CODE_SYSTEM_CHANNEL: '0' } });
  const marker = `7${process.pid}${Date.now() % 1e6}`;
  t.after(() => { for (const p of holding(marker)) safeKill(p, 'SIGKILL', { expect: marker }); });
  await writeThrough(l, 'no', 'w', path.join(store.dir, 'f'), Buffer.from('x'));
  l.send({ type: 'exec', id: 'd', remoteId: 'no', cwd: '/', argv: readDirsArgv('L/.'), stdin: 'ignore' });
  assert.equal((await ended(l, 'd')).code, 0);
  l.send({ type: 'exec', id: 's', remoteId: 'no', cwd: '/', argv: ['/bin/sh', '-c', `echo UP; sleep ${marker}; :`], stdin: 'ignore' });
  await l.waitFor(f => f.id === 's' && f.type === 'stdout');
  l.send({ type: 'signal', id: 's', signal: 'SIGKILL', processGroup: true });
  await ended(l, 's');
  assert.ok(await settle(() => holding(marker).length === 0, 5_000), 'the relay ended it');
  l.send({ type: 'exec', id: 't', remoteId: 'no', cwd: '/', argv: ['/bin/cat'], pty: { cols: 80, rows: 24, term: 'xterm' } });
  await l.waitFor(f => f.id === 't' && f.type === 'ptyStarted');
  l.send({ type: 'resize', id: 't', cols: 100, rows: 40 });
  assert.ok(await settle(async () => (await stub.commands()).some(s => /stty/.test(s) && /\b100\b/.test(s)), 5_000), 'the resize was relayed');
  l.send({ type: 'close', id: 't' });
  // write, listing, exec, its relay, terminal, resize, the terminal's relay
  assert.ok(await settle(async () => (await stub.commands()).length >= 7, 5_000), `${(await stub.commands()).length}`);
  for (const s of await stub.commands()) assert.doesNotMatch(s, /code_system/);
});

// ── cc's listing of `/` ──────────────────────────────────────────────

const LIST_ARGS = ['-mindepth', '1', '-maxdepth', '1', '-printf', '%y\\t%m\\t%s\\t%T@\\t%l\\t%f\\n'];
const readDirArgv = (operand) => ['env', 'LC_ALL=C', 'find', operand, ...LIST_ARGS];

// What cc sends, and what the far side runs of it under the function.
const LISTINGS = {
  readDir: [readDirArgv('/./.'), ['sh', '-c', `${FIND_FUNCTION}\nfind "$@"`, 'sh', '/./.', ...LIST_ARGS]],
  ...Object.fromEntries([['readDirs', ['L/.', 'S/tmp']], ['oversize', ['L/.', ...Array(64).fill('S/tmp')]]].map(([name, operands]) => {
    const argv = readDirsArgv(...operands);
    return [name, [argv, ['sh', '-c', `${FIND_FUNCTION}\n${argv[4]}`, ...argv.slice(5)]]];
  })),
};

// A mount only the far side's `/proc/mounts` names, as a drive is.
const DRIVE = 'code-system-drive';

// `sh` and `find` on the far side's PATH, each noting the words it was started with:
// a held channel shows nothing of its commands in ssh's own arguments. `sh` then reads
// a mounts file that names DRIVE, and both take it for a folder that exists.
async function witnesses(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-winwords-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'log');
  const drive = path.join(dir, DRIVE);
  await fs.mkdir(drive);
  await fs.writeFile(path.join(dir, 'mounts'), `C: /${DRIVE} ntfs binary 1 1\n`);
  const stand = {
    sh: `s=$2; s=\${s//\\/proc\\/mounts/${dir}/mounts}; s=\${s//'[ -e "$m" ]'/'[ -e "${dir}$m" ]'}; set -- "$1" "$s" "\${@:3}"`,
    find: `for a do shift; [ "$a" = /${DRIVE} ] && a=${drive}; set -- "$@" "$a"; done`,
  };
  for (const name of ['sh', 'find']) {
    const real = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
    await fs.writeFile(path.join(dir, name),
      `#!/bin/bash\nprintf '%s\\0' ${name} "$@" '' >> ${shellQuote(log)}\n${stand[name]}\nexec ${real} "$@"\n`, { mode: 0o755 });
  }
  return {
    PATH: `${dir}:${process.env.PATH}`,
    // The first command since the last look: what cc's `env LC_ALL=C` started.
    async first() {
      const words = (await fs.readFile(log, 'utf8')).split('\0');
      await fs.rm(log);
      return words.slice(0, words.indexOf(''));
    },
  };
}

// PINS which hosts have their drives listed, for `/` only and also past the channel's
// bounds. An op's own exec is held to the words: the function, or, for a host known not
// to be Windows, cc's exact command. A held channel may be sent another command, so
// there it is the answer that has to name the drive, or not.
for (const [channel, hosts] of [['1', { cmd: true }], ['0', { cmd: true }], ['1', {}], ['0', {}]]) {
  const windows = hosts.cmd ? ['cmd'] : ['yes', 'unset'];
  test(`a listing of / is completed on a host that may be Windows (${windows}, channel ${channel === '1' ? 'on' : 'off'})`, async (t) => {
    const far = await witnesses(t);
    const { l } = await rig(t, { ...hosts, env: { CODE_SYSTEM_CHANNEL: channel, PATH: far.PATH } });
    let n = 0;
    const ran = async (remoteId, argv) => {
      const id = `l${n++}`;
      l.send({ type: 'exec', id, remoteId, cwd: '/', argv, stdin: 'ignore' });
      const end = await ended(l, id);
      assert.deepEqual([end.type, end.code], ['exit', 0], `${JSON.stringify(end)} ${outOf(l, id, 'stderr')}`);
      return { words: await far.first(), drive: outOf(l, id).includes(DRIVE) };
    };
    const elsewhere = [readDirArgv('/usr/.'), readDirsArgv('L/usr', 'S/')];
    const check = async (remoteId, argv, words, drive, exact) => {
      const got = await ran(remoteId, argv);
      assert.equal(got.drive, drive, `${remoteId} ${argv.slice(-1)}`);
      if (exact) assert.deepEqual(got.words, words, remoteId);
    };
    for (const remoteId of windows) {
      for (const [name, [argv, completed]] of Object.entries(LISTINGS)) await check(remoteId, argv, completed, true, channel === '0' || name === 'oversize');
      for (const argv of elsewhere) await check(remoteId, argv, argv.slice(2), false, channel === '0');
    }
    if (hosts.cmd) return;
    for (const [name, [argv]] of Object.entries(LISTINGS)) await check('no', argv, argv.slice(2), false, channel === '0' || name === 'oversize');
    for (const argv of elsewhere) await check('no', argv, argv.slice(2), false, channel === '0');
  });
}

// PINS that a listing of `/` the table does not know never answers without the drives.
test('an unknown listing of / is refused on a host that may be Windows, and runs elsewhere', async (t) => {
  const { l, stub } = await rig(t);
  const argv = ['env', 'LC_ALL=C', 'find', '/./.', '-maxdepth', '0', '-print0'];
  for (const remoteId of ['yes', 'unset', 'cmd']) {
    l.send({ type: 'exec', id: remoteId, remoteId, cwd: '/', argv, stdin: 'ignore' });
    assertRefused(await ended(l, remoteId), [/drives would be missing/, /Nothing was run/]);
  }
  assert.deepEqual(await stub.commands(), []);
  l.send({ type: 'exec', id: 'no', remoteId: 'no', cwd: '/', argv, stdin: 'ignore' });
  assert.equal((await ended(l, 'no')).code, 0);
});

// ── the login shell is not the one expected ──────────────────────────

// PINS that a wrong fact costs the user a clear error and nothing else.
for (const remoteId of ['yes', 'unset']) {
  test(`a host that answers with cmd.exe against its record runs nothing and says so (remote ${remoteId})`, async (t) => {
    const { l, stub, store } = await rig(t, { cmd: true });
    const argv = ['/bin/sh', '-c', 'x & echo FRAG & echo made > frag.txt'];
    l.send({ type: 'exec', id: 'e', remoteId, cwd: '/', argv, stdin: 'ignore' });
    assertRefused(await ended(l, 'e'), [/cmd\.exe/, /Nothing was run/, /Disconnect and Connect/]);
    l.send({ type: 'exec', id: 'long', remoteId, cwd: '/', argv: [...argv, 'x'.repeat(20_000)], stdin: 'ignore' });
    assertRefused(await ended(l, 'long'), [/cmd\.exe/]);
    l.send({ type: 'readFile', id: 'r', remoteId, path: path.join(store.dir, 'x') });
    assertRefused(await ended(l, 'r'), [/cmd\.exe/, /Nothing was run/]);
    assert.deepEqual(await stub.ran(), []);
  });
}

test('a host with no Git Bash says what is missing, where it was looked for, and what to do', async (t) => {
  const { l, stub, store } = await rig(t, { cmd: true, gitBash: false });
  const needles = [/Git Bash was not found/, /%LOCALAPPDATA%\\Programs\\Git/, /%ProgramFiles%\\Git/, /\bPATH\b/, /gitforwindows\.org/];
  l.send({ type: 'exec', id: 'e', remoteId: 'cmd', cwd: '/', argv: ['true'], stdin: 'ignore' });
  assertRefused(await ended(l, 'e'), needles);
  l.send({ type: 'readFile', id: 'r', remoteId: 'cmd', path: path.join(store.dir, 'x') });
  assertRefused(await ended(l, 'r'), needles);
  assert.deepEqual(await stub.ran(), []);
});

// PINS that each marker is read only where ours stands: at the start of stderr,
// with nothing on stdout, at our exit code.
test('a command that prints a marker itself keeps its own result', () => {
  const tr = createSshTransport({ cli: ['ssh'] });
  for (const [marker, reason] of [
    ['code-system: this login shell is cmd.exe\r\n', 'cmd-shell'],
    ['code-system: Git Bash was not found\r\n', 'no-git-bash'],
  ]) {
    assert.equal(tr.classifyFailure(CONFIG, { code: 125, stdout: '', stderr: marker })?.reason, reason);
    for (const res of [
      { code: 1, stdout: '', stderr: marker }, { code: 125, stdout: 'x', stderr: marker },
      { code: 125, stdout: '', stderr: `x\n${marker}` },
    ]) assert.equal(tr.classifyFailure(CONFIG, res), null, JSON.stringify(res));
  }
});

// ── how a command ended, on a server that says 0 for a killed one ────

for (const [remoteId, cmd] of [['cmd', true], ['yes', false]]) {
  // PINS: the command's own end, though this server answers 0 for a killed shell.
  test(`a killed command is 137 and never a success (remote ${remoteId})`, async (t) => {
    const { l } = await rig(t, { cmd });
    for (const [id, text, code] of [['k', 'echo x; kill -9 $$', 137], ['own', 'echo x; exit 255', 255]]) {
      l.send({ type: 'exec', id, remoteId, cwd: '/', argv: ['/bin/sh', '-c', text], stdin: 'ignore' });
      const end = await ended(l, id);
      assert.deepEqual([end.type, end.code], ['exit', code]);
      assert.deepEqual([outOf(l, id).toString(), outOf(l, id, 'stderr').toString()], ['x\n', '']);
    }
  });

  // PINS: a file operation killed on such a server is refused and says neither "absent"
  // nor "done", over a held channel and without one.
  for (const channel of ['1', '0']) {
    test(`a killed read and write are refused (remote ${remoteId}, channel ${channel === '1' ? 'on' : 'off'})`, async (t) => {
      const bin = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-winkill-'));
      t.after(() => fs.rm(bin, { recursive: true, force: true }));
      for (const tool of ['tar', 'tail', 'base64']) {
        await fs.writeFile(path.join(bin, tool), '#!/bin/sh\nkill -9 $PPID\n', { mode: 0o755 });
      }
      const { l, store } = await rig(t, { cmd, env: { CODE_SYSTEM_CHANNEL: channel, PATH: `${bin}:${process.env.PATH}` } });
      const file = path.join(store.dir, 'f');
      await fs.writeFile(file, 'original');
      l.send({ type: 'readFile', id: 'r', remoteId, path: file });
      l.send({ type: 'writeFile', id: 'w', remoteId, path: file, atomic: true });
      l.send({ type: 'data', id: 'w', seq: 0, dataB64: Buffer.from('new').toString('base64') });
      l.send({ type: 'end', id: 'w' });
      for (const id of ['r', 'w']) {
        const end = await l.waitFor(f => f.id === id && ['error', 'end', 'writeFileResult'].includes(f.type), { timeoutMs: 20_000 });
        assert.equal(end.type, 'error', id);
        assert.ok(['ETRANSPORT', 'EUNKNOWN'].includes(end.code), JSON.stringify(end));
      }
      assert.equal(await fs.readFile(file, 'utf8'), 'original');
    });
  }
}

// PINS: on a host that answers with cmd.exe no shell is started besides the Git Bash that
// is there already; a word that bash would lose a CR of keeps the way round.
test('a cmd.exe host runs a command from the Git Bash itself, with no second shell', () => {
  const see = (argv) => runOn('cmd', planFor('cmd', { argv }));
  const ppid = ['/bin/sh', '-c', 'cat "/proc/$PPID/comm"', 'sh'];
  assert.equal(see(ppid).stdout.toString(), 'bash\n');
  assert.equal(see([...ppid, 'a\rb']).own, 0);
});

test('a stored cmd still works when the host is back on Git Bash', async (t) => {
  const { l } = await rig(t);
  l.send({ type: 'exec', id: 'e', remoteId: 'cmd', cwd: '/', argv: [...PRINTF, 'a\\\\b\r', "it's"], stdin: 'ignore' });
  assert.equal((await ended(l, 'e')).code, 0, outOf(l, 'e', 'stderr').toString());
  assert.deepEqual(nulls(outOf(l, 'e')), ['a\\\\b\r', "it's"]);
});

// ── the kill relay ───────────────────────────────────────────────────

const holding = (needle) => readdirSync('/proc').filter(p => /^\d+$/.test(p)).filter((p) => {
  try { return readFileSync(`/proc/${p}/cmdline`, 'latin1').includes(needle); } catch { return false; }
}).map(Number);

// Whether process `p` is a client this stub was started as.
const clientOf = (stub, p) => {
  try { return readFileSync(`/proc/${p}/cmdline`, 'latin1').split('\0')[1] === stub.cli[0]; } catch { return false; }
};

// PINS that the relay reaches a cmd.exe host the way its commands do, whichever
// way a command is stopped.
test('a command stopped or timed out on a cmd.exe host is reaped there', async (t) => {
  const { l, stub } = await rig(t, { cmd: true });
  for (const how of ['signal', 'timeout', 'close']) {
    const marker = `7${process.pid}${Date.now() % 1e6}`;
    t.after(() => { for (const p of holding(marker)) safeKill(p, 'SIGKILL', { expect: marker }); });
    l.send({
      type: 'exec', id: how, remoteId: 'cmd', cwd: '/', argv: ['/bin/sh', '-c', `echo UP; sleep ${marker}; :`], stdin: 'ignore',
      ...(how === 'timeout' ? { timeoutMs: 700 } : {}),
    });
    await l.waitFor(f => f.id === how && f.type === 'stdout');
    if (how === 'signal') l.send({ type: 'signal', id: how, signal: 'SIGKILL', processGroup: true });
    if (how === 'close') l.send({ type: 'close', id: how });
    else await ended(l, how);
    assert.ok(await settle(() => holding(marker).length === 0, 5_000), `${how}: ${l.stderr}`);
  }
  assert.deepEqual(await stub.ran(), []);
  assert.doesNotMatch(l.stderr, /reap failed/);
});

test('a stopped long command is reaped on the far side', async (t) => {
  const { l } = await rig(t);
  const marker = `7${process.pid}${Date.now() % 1e6}`;
  t.after(() => { for (const p of holding(marker)) safeKill(p, 'SIGKILL', { expect: marker }); });
  const argv = argvOfLength(20_000, 'yes', ['/bin/sh', '-c', `echo UP; sleep ${marker}; :`, 'sh']);
  l.send({ type: 'exec', id: 's', remoteId: 'yes', cwd: '/', argv, stdin: 'ignore' });
  await l.waitFor(f => f.id === 's' && f.type === 'stdout');
  assert.ok(await settle(() => holding(`sleep\0${marker}`).length > 0, 5_000), 'it runs');
  l.send({ type: 'signal', id: 's', signal: 'SIGKILL', processGroup: true });
  await ended(l, 's');
  assert.ok(await settle(() => holding(marker).length === 0, 5_000), `survivors: ${holding(marker)}; ${l.stderr}`);
});
