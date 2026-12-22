// COMMANDS REACH A WINDOWS SSH TARGET BYTE FOR BYTE, and a Linux one as before.
//
// The target is tests/windowsSsh.mjs: the measured rule for what Git Bash behind
// Win32-OpenSSH does to a command string, in front of a real bash. No ssh and no
// docker. tests/ssh-windows-live.test.mjs asks a real host the same questions.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROBE_SCRIPT } from '../src/baseline.mjs';
import { shellQuote } from '../src/launcher/fileops.mjs';
import { createSshTransport } from '../src/launcher/kinds/ssh.mjs';
import { FS_ERROR_CODES } from '../src/launcher/protocol.mjs';
import { probePtyHelper } from '../src/launcher/ptyhost.mjs';
import { settle } from './dockerFixture.mjs';
import { Launcher, record, safeKill, tempStore, writeRecord } from './helpers.mjs';
import { HOSTILE, batches, randomWords, tracingWords } from './hostileWords.mjs';
import { WINDOWS_KEEPS, stubWindowsSsh, windowsParses, windowsReceives } from './windowsSsh.mjs';

const CONFIG = { host: 'box', user: 'me' };
const TOKEN = 'a'.repeat(24);
const PRINTF = ['/usr/bin/printf', '%s\\0'];

const planOf = (over = {}, cli = ['ssh']) => createSshTransport({ cli }).spawnPlan(CONFIG, {
  argv: ['true'], shell: null, cwd: '/', env: null, stdinMode: 'ignore', remoteId: 'r1', token: TOKEN, ...over,
});

// How each kind of host runs a command string.
const HOSTS = {
  windows: (s) => ['/bin/bash', windowsParses(s)],
  sh: (s) => ['/bin/sh', s],
  bash: (s) => ['/bin/bash', s],
};

function runOn(host, plan, input = plan.stdinHead ?? '') {
  const [shell, command] = HOSTS[host](plan.args.at(-1));
  assert.notEqual(command, null, 'the host refused the command');
  return spawnSync(shell, ['-c', command], { input, maxBuffer: 1 << 28 });
}

const nulls = (buf) => buf.toString('utf8').split('\0').slice(0, -1);

// ── the stand-in ─────────────────────────────────────────────────────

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

// ── one spelling ─────────────────────────────────────────────────────

test('hostile words arrive byte-exact as argv, on every kind of host', () => {
  for (const host of Object.keys(HOSTS)) {
    for (const words of batches(HOSTILE)) {
      const plan = planOf({ argv: [...PRINTF, ...words] });
      assert.equal(plan.stdinHead, undefined, 'short enough for the command line');
      const r = runOn(host, plan);
      assert.equal(r.status, 0, `${host}: ${r.stderr}`);
      assert.deepEqual(nulls(r.stdout), words, host);
    }
  }
});

test('hostile script text arrives byte-exact through the shell form', () => {
  // A literal CR in script text is dropped by Git Bash itself, as it is locally.
  const words = HOSTILE.filter(w => !w.includes('\r'));
  for (const group of batches(words)) {
    const r = runOn('windows', planOf({ argv: null, shell: `printf '%s\\0' ${group.map(shellQuote).join(' ')}` }));
    assert.equal(r.status, 0, String(r.stderr));
    assert.deepEqual(nulls(r.stdout), group);
  }
  const heredoc = "cat <<'EOF'\nC:\\\\dir\\\\\nregex \\\\d+\\\\\\\\\n\"\\\\\"\nEOF\n";
  assert.equal(runOn('windows', planOf({ argv: null, shell: heredoc })).stdout.toString(),
    'C:\\\\dir\\\\\nregex \\\\d+\\\\\\\\\n"\\\\"\n');
  const sed = "printf '%s\\n' 'a\\b' | sed 's/\\\\/\\\\\\\\/g'";
  assert.equal(runOn('windows', planOf({ argv: null, shell: sed })).stdout.toString(), 'a\\\\b\n');
});

test('hostile environment values arrive byte-exact', () => {
  for (const group of batches(HOSTILE)) {
    const env = Object.fromEntries(group.map((v, i) => [`V${i}`, v]));
    const r = runOn('windows', planOf({ argv: ['/usr/bin/env', '-0'], env }));
    assert.equal(r.status, 0, String(r.stderr));
    assert.deepEqual(nulls(r.stdout).filter(e => /^V\d+=/.test(e)), group.map((v, i) => `V${i}=${v}`));
  }
});

test('a cwd with backslash runs and a CR is entered exactly', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-wincwd-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const name of ['a\\\\b', 'a\\\\\\\\ b\\\\', "it's\\\\'", 'cr\rhere', '"\\\\"']) {
    const cwd = path.join(root, name);
    await fs.mkdir(cwd);
    const r = runOn('windows', planOf({ argv: ['/bin/pwd', '-P'], cwd }));
    assert.equal(r.status, 0, String(r.stderr));
    assert.equal(r.stdout.toString(), `${cwd}\n`);
  }
});

test('3,000 seeded random words arrive byte-exact on every kind of host', () => {
  const words = randomWords(3000);
  for (const host of Object.keys(HOSTS)) {
    for (const group of batches(words)) {
      const plan = planOf({ argv: [...PRINTF, ...group] });
      assert.equal(plan.stdinHead, undefined, 'short enough for the command line');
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
      const r = runOn(host, planOf({ argv: [...PRINTF, ...words] }));
      assert.equal(r.status, 0, `${host}: ${r.stderr}`);
      assert.deepEqual(nulls(r.stdout), words, host);
      await assert.rejects(fs.stat(trace), { code: 'ENOENT' }, `${host} ran a word's text`);
    }
  }
});

// The property the arrival tests rest on, over every builder: nothing in the
// string is a shape the runtime rewrites.
test('every builder keeps backslash runs in front of a double quote, and emits no CR and no backslash at the end', async (t) => {
  const stub = await stubWindowsSsh(t);
  const tr = createSshTransport({ cli: stub.cli });
  const nasty = 'a\\\\b\rc\\\\\\';
  const noCr = nasty.replace('\r', '');
  await tr.reap(CONFIG, { pid: null, token: TOKEN, remoteId: 'r1' });
  await tr.reap(CONFIG, { pid: null, token: TOKEN, remoteId: 'r1', sid: '999999999' });
  const relays = await stub.commands();
  assert.equal(relays.length, 2);
  const strings = {
    argv: planOf({ argv: ['x', nasty] }).args.at(-1),
    noCr: planOf({ argv: ['x', noCr] }).args.at(-1),
    shell: planOf({ argv: null, shell: nasty }).args.at(-1),
    env: planOf({ env: { K: nasty } }).args.at(-1),
    cwd: planOf({ cwd: `/${nasty}` }).args.at(-1),
    terminal: tr.ptyPlan(CONFIG, { command: ['x', nasty], token: TOKEN, remoteId: 'r1' }).args.at(-1),
    channel: tr.channelPlan(CONFIG, { remoteId: 'r1' }).args.at(-1),
    reap: relays[0],
    sessionReap: relays[1],
  };
  for (const [name, s] of Object.entries(strings)) {
    assert.equal(/\\{2,}(?!["\\])|\r|\\$/.test(s), false, `${name}: ${JSON.stringify(s)}`);
    assert.equal(windowsParses(s), s, name);
  }
  // Fixed commands never need the way round the command line.
  const probe = planOf({ argv: ['/bin/sh', '-c', PROBE_SCRIPT] });
  assert.equal(probe.stdinHead, undefined);
  for (const s of [probe.args.at(-1), strings.channel, ...relays]) assert.ok(s.length < WINDOWS_KEEPS, `${s.length}`);
});

// ── long commands, through the shipped launcher ──────────────────────

const sshRecord = (id, windowsHost) => record(id, {
  kind: 'ssh',
  config: CONFIG,
  baseline: {
    state: 'ok', fingerprint: 'f', missing: [], checkedAt: null, ...(windowsHost === undefined ? {} : { windowsHost }),
  },
});

// Three remotes on one stub: known Windows, not known, known not to be.
async function rig(t, { windows = true, env = {} } = {}) {
  const store = await tempStore();
  const stub = await stubWindowsSsh(t, { windows });
  await writeRecord(store.dir, sshRecord('yes', true));
  await writeRecord(store.dir, sshRecord('unset', undefined));
  await writeRecord(store.dir, sshRecord('no', false));
  const l = new Launcher(['--kind', 'ssh'], { CODE_SYSTEM_STORE: store.dir, CODE_SYSTEM_SSH: stub.env, ...env });
  t.after(async () => { l.closeStdin(); await l.exited; await store.cleanup(); });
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
  const size = (argv) => planOf({ argv, remoteId, windowsHost: false }).args.at(-1).length;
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

for (const remoteId of ['yes', 'unset']) {
  test(`long commands arrive whole on a Windows host (windowsHost ${remoteId})`, async (t) => {
    const { l, stub } = await rig(t);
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

// PINS that Linux is untouched and that the stored verdict reaches the builder on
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

test('a long command that reads stdin sees what a short one does: EOF, or an open pipe', async (t) => {
  const { l } = await rig(t);
  const sh = (script) => argvOfLength(20_000, 'yes', ['/bin/bash', '-c', script, 'sh']);
  l.send({ type: 'exec', id: 'eof', remoteId: 'yes', cwd: '/', argv: sh('cat; echo END'), stdin: 'ignore' });
  assert.equal((await ended(l, 'eof')).code, 0);
  assert.equal(outOf(l, 'eof').toString(), 'END\n', 'end of input, and none of the command left in it');
  // `read -t` answers above 128 when it ran out of time and 1 at end of input.
  l.send({ type: 'exec', id: 'open', remoteId: 'yes', cwd: '/', argv: sh('read -r -t 0.3 x; echo "$?:$x"'), stdin: 'pipe' });
  assert.equal((await ended(l, 'open')).code, 0);
  assert.match(outOf(l, 'open').toString(), /^1[2-9]\d:\n$/);
});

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

test('a long file-operation script still gets its payload', async (t) => {
  const { l, stub, store } = await rig(t, { env: { CODE_SYSTEM_CHANNEL: '0' } });
  const file = path.join(await deepDir(store.dir), 'f');
  const data = randomBytes(60_000);
  for (const remoteId of ['yes', 'unset']) {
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
    argv: argvOfLength(20_000, 'r1', ['/bin/sh', '-c', 'touch "$0"', made]), windowsHost: true,
  });
  const head = plan.stdinHead;
  assert.ok(Buffer.isBuffer(head), 'the command travels on stdin');
  for (const n of [0, 1, 200, head.length - 30, head.length - 25, head.length - 1]) {
    const r = runOn('windows', plan, head.subarray(0, n));
    assert.equal(r.status, 125, `${n} of ${head.length}: ${r.stderr}`);
    assert.match(r.stderr.toString(), /did not arrive whole/);
    await assert.rejects(fs.stat(made), { code: 'ENOENT' }, `${n} of ${head.length} ran the command`);
  }
  assert.equal(runOn('windows', plan).status, 0);
  await fs.stat(made);
});

// PINS that the login shell is asked for nothing but single quotes, as for every
// other command: fish and csh are login shells too. Nothing inside the quotes is
// a character one of them treats as special there.
test('the fixed command in front of a long one needs only single quotes of the login shell', () => {
  const plan = planOf({ argv: argvOfLength(20_000, 'r1') });
  assert.ok(plan.stdinHead);
  const m = /^ '\/bin\/sh' '-c' '([^']*)'$/.exec(plan.args.at(-1));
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

test('past the limit a command is refused by name and ssh is never started', async (t) => {
  const { l, stub } = await rig(t);
  const argv = ['/bin/echo', ...Array.from({ length: 11 }, () => 'x'.repeat(100_000))];
  for (const remoteId of ['yes', 'unset']) {
    l.send({ type: 'exec', id: remoteId, remoteId, cwd: '/', argv, stdin: 'ignore' });
    assertRefused(await ended(l, remoteId), [/\b11\d{5}\b/, /\b1048576\b/]);
  }
  // A NUL cannot be an argument. On stdin the shell would drop it and run
  // something else, so it is refused as it is on the command line.
  l.send({ type: 'exec', id: 'nul', remoteId: 'yes', cwd: '/', argv: ['/bin/echo', `a\0b${'x'.repeat(20_000)}`], stdin: 'ignore' });
  assert.equal((await ended(l, 'nul')).type, 'error');
  assert.deepEqual(await stub.commands(), []);
});

const PYTHON = process.env.CODE_SYSTEM_PYTHON?.trim() || 'python3';
const pty = await probePtyHelper({ python: PYTHON });
const NO_PTY = pty.ok ? false : `the pty helper cannot run here (${pty.reason})`;

test('a long terminal command is refused and ssh is never started, unless the host is known not to be Windows', { skip: NO_PTY }, async (t) => {
  const { l, stub } = await rig(t, { windows: false });
  const open = (id) => l.send({
    type: 'exec', id, remoteId: id, cwd: '/', argv: ['/bin/echo', 'x'.repeat(20_000)],
    pty: { cols: 80, rows: 24, term: 'xterm' },
  });
  for (const id of ['yes', 'unset']) {
    open(id);
    assertRefused(await ended(l, id), [/terminal/]);
  }
  assert.deepEqual(await stub.commands(), []);
  open('no');
  await ended(l, 'no');
  assert.ok((await stub.commands())[0].includes('x'.repeat(20_000)), 'the terminal was started');
});

// ── the kill relay ───────────────────────────────────────────────────

const holding = (needle) => readdirSync('/proc').filter(p => /^\d+$/.test(p)).filter((p) => {
  try { return readFileSync(`/proc/${p}/cmdline`, 'latin1').includes(needle); } catch { return false; }
}).map(Number);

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
