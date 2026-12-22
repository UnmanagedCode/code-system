// THE PURE HALF of the ssh transport: argv construction, the ControlPath
// formula, the CLI seam, the failure classifier, reachability and the
// connect/disconnect/reap seams. Runs in plain `npm test` with NO SSH AND NO
// DOCKER ANYWHERE — `spawnPlan` is a pure function, and everything that would
// invoke ssh is driven through a stub `ssh` written to a temp dir.
//
// Every string quoted here as ssh's own output was MEASURED against
// OpenSSH_10.0p2 (see .wiki/gotchas/ssh-controlmaster-transport.md).
// Paraphrasing one would make the classifier pass a test and fail in
// production — every transport row is guarded on ssh's exact wording, because
// exit 255 on its own classifies nothing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONTROL_PATH_MAX, SSH_ENV, controlDir, controlPathFor, createSshTransport, sshBaseArgs,
  sshCliArgv,
} from '../src/launcher/kinds/ssh.mjs';
import { shellQuote } from '../src/launcher/fileops.mjs';
import { safeKill, stubSshCli as stubSsh, unmarked } from './helpers.mjs';
import { stubWindowsSsh } from './windowsSsh.mjs';
import { PROBE_SCRIPT, probeBaseline } from '../src/baseline.mjs';
import { readFileOp, writeFileOp } from '../src/launcher/fileops.mjs';
import { makeRunner } from '../src/launcher/run.mjs';
import { ptyTrampolineArgv } from '../src/launcher/kinds/ptyscript.mjs';
import { reapScriptFor } from '../src/launcher/kinds/reapscript.mjs';
import { buildWindowsReapScript } from '../src/launcher/kinds/winreap.mjs';

const CONFIG = { host: 'box', user: 'me' };
const DEST = 'me@box';

// A frame as session.mjs builds it. `env: null` is the INHERIT case — which is
// what cc sends on EVERY `exec` it issues, and what run.mjs sends for every
// fileops script and the baseline probe.
function req(over = {}) {
  return {
    argv: ['git', 'status'],
    shell: null,
    cwd: '/w',
    env: null,
    stdinMode: 'ignore',
    remoteId: 'r1',
    token: 'tok',
    nonce: 'ab12',
    loginShell: 'posix',
    ...over,
  };
}

const transport = (cli = ['ssh']) => createSshTransport({ cli });
const plan = (over = {}, config = CONFIG) => transport().spawnPlan(config, req(over));

// Is `needle` present as a CONTIGUOUS run of `hay`?
function runIndex(hay, needle) {
  for (let i = 0; i + needle.length <= hay.length; i++) {
    if (needle.every((v, j) => hay[i + j] === v)) return i;
  }
  return -1;
}

// The single remote command string ssh is handed. Everything after the
// destination is ONE argv element, so this is `args.at(-1)`.
const remoteOf = (p) => p.args.at(-1);

// The script an exec runs in, byte for byte, and hard-coded for the reason below.
const RUN_SCRIPT = 'trap : HUP INT QUIT TERM; printf "\\001CC%s+" "$1" >&2; { if [ -n "$2" ] && command cd -P'
  + ' -- "$2" 2>/dev/null; then (shift 2; exec /usr/bin/env "$@") 2>&3 3>&-; else printf "code-system: cannot'
  + ' change directory to %s: %s\\n" "$2" "$(command cd -P -- "$2" 2>&1)" >&3; (exit 125); fi; set -- "$1" "$?"; }'
  + ' 3>&2 2>/dev/null; printf "\\001CC%s-%s;" "$1" "$2" 2>/dev/null; printf "\\001CC%s-%s;" "$1" "$2" >&2; exit "$2"';
const runWire = (dir, rest) => ` ${['/bin/sh', '-c', RUN_SCRIPT, 'sh', 'ab12', dir, ...rest].map(shellQuote).join(' ')}`;

// The held channel's cwd trampoline, byte for byte. Hard-coded rather than imported so
// any drift in the shipped script reds the whole-argv test.
const CHDIR_SCRIPT = '[ -n "$1" ] && cd -P -- "$1" 2>/dev/null || { printf "code-system: cannot change'
  + ' directory to %s: %s\\n" "$1" "$(cd -P -- "$1" 2>&1)" >&2; exit 125; }; shift; exec /usr/bin/env "$@"';

// The wire string for `/bin/sh -c <script> sh <dir> …rest`, quoted word by word.
// The leading space is the contract: the string never begins with `'`.
const wire = (dir, rest) => ` ${['/bin/sh', '-c', CHDIR_SCRIPT, 'sh', dir, ...rest].map(shellQuote).join(' ')}`;

// What the far login shell does to the single remote string: split it into
// words, honouring only POSIX single quotes (`'…'` and the `'\''` splice) —
// which is all `shellQuote` emits. Asserting on the parsed argv instead of
// `split(' ')` is what lets a script containing spaces be checked.
function shellWords(line) {
  const words = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === ' ') { i++; continue; }
    let w = '';
    while (i < line.length && line[i] !== ' ') {
      if (line[i] === "'") {
        const end = line.indexOf("'", i + 1);
        assert.notEqual(end, -1, `unterminated quote in ${line}`);
        w += line.slice(i + 1, end);
        i = end + 1;
      } else if (line[i] === '\\' && line[i + 1] === "'") { w += "'"; i += 2; }
      else assert.fail(`unquoted byte ${JSON.stringify(line[i])} at ${i} in ${line}`);
    }
    words.push(w);
  }
  return words;
}

// Point TMPDIR at a fresh directory for the duration of one test, so the
// ControlPath formula is exercised without depending on — or polluting — the
// real /tmp. `os.tmpdir()` reads TMPDIR on every call, which is what makes this
// work; it is restored however the test ends.
async function withTmpdir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-sshtmp-'));
  const before = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(async () => {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

// ── U10: the ControlPath formula ─────────────────────────────────────

// PINS the property the whole no-IPC design rests on: the launcher and the
// backend compute the SAME path from the same config with no message between
// them, so connect state can live in the socket. Keyed on the resolved
// connection identity (user, host) rather than on remoteId, so editing a
// remote's host yields a DIFFERENT socket and a live master is never silently
// reused against a host it was not opened to.
//
// A mutant keying on remoteId, or salting with anything per-process, reds the
// stability half; a mutant ignoring `user` reds the third.
test('controlPathFor is a stable function of (user, host) and of nothing else', async (t) => {
  await withTmpdir(t);
  const a = controlPathFor({ host: 'box', user: 'me' });
  assert.equal(controlPathFor({ host: 'box', user: 'me' }), a, 'stable across calls');
  assert.notEqual(controlPathFor({ host: 'box2', user: 'me' }), a, 'a different host is a different socket');
  assert.notEqual(controlPathFor({ host: 'box', user: 'you' }), a, 'a different user is a different socket');
  assert.notEqual(controlPathFor({ host: 'box' }), a, 'no user at all is a different socket');
  // The separator must be a byte no hostname or username can contain, or
  // ('ab','c') and ('a','bc') would collide onto one master.
  assert.notEqual(controlPathFor({ user: 'ab', host: 'c' }), controlPathFor({ user: 'a', host: 'bc' }));
  // It lives under the per-uid control directory, not loose in a shared /tmp.
  assert.equal(path.dirname(a), controlDir());
  assert.match(path.basename(controlDir()), new RegExp(`code-system-ssh-${process.getuid()}$`));
});

// PINS the sun_path ceiling. Linux allows 107 usable bytes in a unix socket
// path (108 including the NUL) and TMPDIR is caller-controlled, so a long one
// silently truncates the socket name — and a truncated path is a DIFFERENT
// socket for the launcher than for the backend, which is the one thing this
// design cannot tolerate. It refuses instead, naming TMPDIR.
//
// A mutant that falls back to a second, shorter formula reds here: that would
// give the two processes two paths and break the no-IPC agreement silently.
test('controlPathFor REFUSES a path past the socket ceiling rather than truncating', async (t) => {
  const dir = await withTmpdir(t);
  // Comfortably inside the ceiling: the real formula is ~45 bytes.
  assert.ok(Buffer.byteLength(controlPathFor(CONFIG)) <= CONTROL_PATH_MAX);
  assert.ok(CONTROL_PATH_MAX < 108, 'the ceiling must sit under Linux sun_path (108 incl. NUL)');

  const deep = path.join(dir, 'x'.repeat(120));
  await fs.mkdir(deep, { recursive: true });
  process.env.TMPDIR = deep;
  assert.throws(() => controlPathFor(CONFIG), /TMPDIR/,
    'a path past the ceiling must refuse loudly and name the variable that caused it');
  assert.throws(() => controlPathFor(CONFIG), new RegExp(String(CONTROL_PATH_MAX)));
});

// ── U11: the CLI seam ────────────────────────────────────────────────

// PINS the same contract CODE_SYSTEM_DOCKER has: the shipped default is bare
// `ssh` — the operator's OWN ~/.ssh/config and agent, which is what makes a
// remote a Host alias — the override is a WHOLE ARGV rather than a path, and a
// malformed value refuses LOUDLY instead of silently falling back. A silent
// fallback would make a typo look like a working default and fail every
// operation with an auth error naming nothing.
test('the ssh invocation is overridable, and the shipped default is bare ssh', () => {
  assert.deepEqual(sshCliArgv({}), ['ssh']);
  assert.deepEqual(sshCliArgv({ [SSH_ENV]: '   ' }), ['ssh']);
  assert.deepEqual(sshCliArgv({ [SSH_ENV]: '["ssh","-F","/tmp/x/ssh_config"]' }), ['ssh', '-F', '/tmp/x/ssh_config']);

  for (const bad of ['ssh', '[]', '["a",1]', '["a",""]', '{', '{"a":1}', 'null']) {
    assert.throws(() => sshCliArgv({ [SSH_ENV]: bad }), /CODE_SYSTEM_SSH/,
      `${JSON.stringify(bad)} must refuse loudly, not fall back to bare ssh`);
  }

  // A multi-token override lands as `file` plus LEADING args, before our own
  // option block — so `-F <config>` is in force for every invocation.
  const p = createSshTransport({ cli: ['ssh', '-F', '/tmp/x/ssh_config'] }).spawnPlan(CONFIG, req());
  assert.equal(p.file, 'ssh');
  assert.deepEqual(p.args.slice(0, 2), ['-F', '/tmp/x/ssh_config']);
  assert.equal(p.args[2], '-T', "our own block follows the operator's leading args");
});

// ── U1/U2: the argv shape ────────────────────────────────────────────

// PINS the exact wire shape, deep-equal, for the INHERIT form — including the
// trampoline script's bytes, so any drift in the script reds this one assertion. The option block, the
// terminator, the destination and the single command element are all fixed
// here, so any drift in any of them reds one assertion with a readable diff.
test('spawnPlan: the whole argv, with the remote command as ONE element', async (t) => {
  await withTmpdir(t);
  const cp = controlPathFor(CONFIG);
  const p = plan();
  assert.equal(p.file, 'ssh');
  assert.deepEqual(p.args, [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=5',
    '-o', `ControlPath=${cp}`,
    '-o', 'ControlMaster=no',
    '-o', 'ControlPersist=600',
    '--', DEST,
    ` '/bin/sh' '-c' '${RUN_SCRIPT}' 'sh' 'ab12' '/w' '--' 'CC_REMOTE=r1' 'CC_EXEC_TOKEN=tok' 'git' 'status'`,
  ]);
  assert.equal(p.cwd, undefined, "the frame's cwd rides in the remote command, never as the host child's cwd");
  assert.equal(p.env, undefined, 'the host-side ssh client gets no env of its own');
  assert.notEqual(p.detached, true);
});

// PINS the two structural facts a deep-equal alone would not survive a
// refactor of: `--` ends ssh's option section immediately before the
// destination, and the remote command is a SINGLE argv element.
//
// THE TERMINATOR IS THE FIX FOR A MEASURED HIJACK. With it, a leading-dash host
// is refused by ssh itself (`hostname contains invalid characters`, exit 255);
// WITHOUT it, `-badhost true` makes ssh read `-b` as an option, swallow
// `adhost`, and take the COMMAND as the hostname
// (`ssh: Could not resolve hostname true`). Both exit 255, which is exactly why
// this is asserted on the pure plan's argv and not on runtime stderr.
//
// The single-element rule is the other measured half: ssh JOINS everything
// after the destination with spaces and the remote login shell re-parses it, so
// a command split across argv elements loses its quoting. Measured — passing
// `/bin/sh -c 'pwd; echo $CC_REMOTE'` as separate elements ran `/bin/sh -c pwd`
// and then evaluated `echo $CC_REMOTE` in the LOGIN shell, where it was unset.
test('spawnPlan: `--` ends ssh\'s options right before the destination', async (t) => {
  await withTmpdir(t);
  for (const over of [{}, { env: { PATH: '/p' } }, { shell: 'x', argv: null }, { stdinMode: 'pipe' }]) {
    const p = plan(over);
    const i = p.args.indexOf('--');
    assert.equal(i, p.args.length - 3, `the terminator is third from the end: ${JSON.stringify(over)}`);
    assert.equal(p.args[i + 1], DEST);
    assert.equal(p.args.length - (i + 2), 1, 'exactly ONE element carries the whole remote command');
    // Every `-o` is an option, i.e. before the boundary.
    for (const [k, a] of p.args.entries()) {
      if (a === '-o') assert.ok(k < i, `an -o after the terminator would be read as a command`);
    }
  }
});

// PINS the option block itself, one option at a time, against the DEFAULTS this
// ssh actually has — measured with `ssh -G`: batchmode no, connecttimeout none,
// controlpersist no, requesttty auto, stricthostkeychecking ask. Every option
// here therefore changes something; a mutant dropping any one of them reds.
//
// `-T` IS LOAD-BEARING, NOT COSMETIC, and it is measured: we honour the
// operator's own ssh config, so a `RequestTTY force` in it gives us a pty, and a
// pty applies CR translation. Against the live fixture, `printf 'CCSTAT …\n'`
// came back `CCSTAT 81a4 12\r\n` without `-T` and `…\n` with it — the `\r`
// corrupts fileops' header parse. (`RequestTTY yes` alone does NOT reproduce it:
// ssh declines a pty when stdin is not a terminal, which ours never is.)
//
// `StrictHostKeyChecking=accept-new` IS THE known_hosts POLICY: an unknown key
// is recorded on first use, a changed one is refused. NO `UserKnownHostsFile`
// is set, so the key lands in the operator's own known_hosts — see the
// host-key tests below and tests/ssh-live.test.mjs for what it produces.
test('sshBaseArgs: every option earns its place, and none is a config value', () => {
  const args = sshBaseArgs('/tmp/cs/sock', { master: 'no' });
  assert.deepEqual(args, [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=5',
    '-o', 'ControlPath=/tmp/cs/sock',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPersist=600',
  ]);
  // ControlPersist must be FINITE, so a master orphaned by a crashed launcher
  // reaps itself. `yes` or `0` persist for ever.
  const persist = args[args.indexOf('-o', args.indexOf('-o') + 1)];
  assert.ok(args.includes('ControlPersist=600'));
  assert.equal(/^ControlPersist=(yes|0)$/.test(String(persist)), false);
  // THE POLICY: trust on first use, exactly once, and never a known_hosts of
  // the provider's own.
  assert.deepEqual(args.filter(a => a.startsWith('StrictHostKeyChecking')), ['StrictHostKeyChecking=accept-new']);
  assert.equal(args.some(a => a.startsWith('UserKnownHostsFile')), false);
  // The master mode is the ONLY thing that varies between call sites.
  assert.ok(sshBaseArgs('/tmp/cs/sock', { master: 'yes' }).includes('ControlMaster=yes'));
  assert.ok(sshBaseArgs('/tmp/cs/sock', { master: 'no' }).includes('ControlMaster=no'));
});

// PINS criterion 3: NO config value ever becomes an `-o`. Every `-o` value is a
// provider-owned constant or the provider-computed ControlPath, so a stored
// remote cannot inject an ssh option even if `operand()` were bypassed.
test('spawnPlan: no `-o` value is ever derived from stored config', async (t) => {
  await withTmpdir(t);
  const cp = controlPathFor({ host: 'evil', user: 'nasty' });
  const p = plan({}, { host: 'evil', user: 'nasty' });
  const oValues = p.args.flatMap((a, i) => (a === '-o' ? [p.args[i + 1]] : []));
  assert.deepEqual(oValues, [
    'BatchMode=yes', 'StrictHostKeyChecking=accept-new', 'ConnectTimeout=5', `ControlPath=${cp}`,
    'ControlMaster=no', 'ControlPersist=600',
  ]);
  for (const v of oValues) {
    if (!v.startsWith('ControlPath=')) {
      assert.equal(/evil|nasty/.test(v), false, `${v} must not carry a config value`);
    }
  }
});

// ── U3: the SECOND terminator, `env`'s ───────────────────────────────

// PINS: nothing `env` could read as an option of its own precedes its `--`
// except our own `-i`, so a frame-supplied env KEY or argv[0] shaped like an
// option cannot reach `env`'s option section. `env -i '--chdir=/tmp' PATH=… pwd`
// relocates the command and `--argv0=` spoofs `$0` (measured for docker,
// .wiki/gotchas/docker-exec-transport.md §4).
//
// Between the `sh <dir>` operands and the first `--` the parsed argv is exactly
// `[]` (inherit) or `['-i']` (replace). IT IS NEEDED IN BOTH ENV BRANCHES: on the
// inherit branch the assignments are ours but `command[0]` is the FRAME's argv[0].
// A mutant that drops `--`, emits it only under `env -i`, or restores a GNU-only
// `--chdir=` before it reds.
test('spawnPlan: `env --` closes the option-injection window, in BOTH env branches', async (t) => {
  await withTmpdir(t);
  for (const over of [
    { env: null },
    { env: {} },
    { env: { '--chdir=/evil': '', PATH: '/p' } },
    { shell: 'x', argv: null },
    { argv: ['-evilcmd', 'x'] },
  ]) {
    const words = shellWords(remoteOf(plan(over)));
    const boundary = words.indexOf('--');
    assert.notEqual(boundary, -1, `expected a -- after env's options: ${words}`);
    assert.deepEqual(words.slice(6, boundary), over.env === undefined || over.env === null ? [] : ['-i'],
      `only our own -i may precede the boundary: ${JSON.stringify(over)}`);
    for (const needle of ['--chdir=/evil=', '-evilcmd']) {
      const at = words.indexOf(needle);
      if (at !== -1) assert.ok(at > boundary, `${needle} must sit after env's -- boundary`);
    }
  }
});

// ── U4/U5/U6: env ───────────────────────────────────────────────────

// PINS §5's `env` row — a supplied env REPLACES rather than overlays — and that
// the provider's binding beats a frame-supplied CC_REMOTE.
//
// THE FIXTURE MUST COLLIDE ON CC_REMOTE OR THIS PINS NOTHING: `{...frameEnv,
// CC_REMOTE}` and `{CC_REMOTE, ...frameEnv}` are byte-identical unless the
// frame's own env names one.
test('spawnPlan: a frame env REPLACES via `env -i`, with CC_REMOTE overlaid last', async (t) => {
  await withTmpdir(t);
  const remote = remoteOf(plan({ env: { PATH: '/p', CC_REMOTE: 'frame-supplied' } }));
  assert.equal(remote,
    runWire('/w', ['-i', '--', 'PATH=/p', 'CC_REMOTE=r1', 'CC_EXEC_TOKEN=tok', 'git', 'status']));
  assert.equal(remote.includes('frame-supplied'), false,
    'a frame-supplied CC_REMOTE must not survive — that is the routing lie CC_REMOTE exists to prevent');
});

// PINS §7's promise, and a trap that is invisible to an outcome-shaped test.
// `execEnv`'s signature is `(frameEnv, remoteId, base = process.env)`
// (kinds/config.mjs). This kind is ALWAYS `remotes:true`, so `remoteId` is
// always set, so `execEnv(null, id)` returns `{...process.env, CC_REMOTE}` — it
// would ship THE LAUNCHER's whole environment across the wire, destroying the
// promise that an absent `env` means the far side's own PATH and toolchain, and
// breaking every fileops script and the baseline probe.
//
// So the assertion is on a value that exists ONLY in this process's
// environment: if `execEnv` were called on the inherit branch with its default
// `base`, that value would appear in the plan. Nothing about the command's
// OUTCOME could show this.
test('spawnPlan: an absent frame env never ships the LAUNCHER\'s environment', async (t) => {
  await withTmpdir(t);
  const key = `CODE_SYSTEM_SSH_CANARY_${process.pid}`;
  const value = `canary-${Math.random().toString(36).slice(2)}`;
  process.env[key] = value;
  t.after(() => { delete process.env[key]; });

  const p = plan({ env: null });
  const whole = JSON.stringify(p);
  assert.equal(whole.includes(value), false,
    'the launcher\'s own environment must not cross the wire on the inherit branch');
  assert.equal(whole.includes(key), false);
  // And structurally: no `env -i`, so the far side keeps its own environment.
  const remote = remoteOf(p);
  assert.equal(remote.includes("'-i'"), false, 'no `env -i` on the inherit branch');
  assert.equal(remote,
    runWire('/w', ['--', 'CC_REMOTE=r1', 'CC_EXEC_TOKEN=tok', 'git', 'status']));
});

test('spawnPlan: an unrouted exec carries the token but no CC_REMOTE', async (t) => {
  await withTmpdir(t);
  const remote = remoteOf(plan({ remoteId: null }));
  assert.equal(remote.includes('CC_REMOTE'), false);
  assert.ok(remote.includes("'CC_EXEC_TOKEN=tok'"), 'reap still needs to find its own processes');
});

// ── U7/U8: the interpreters, the cwd, the operand guard ──────────────

// PINS criterion 7: every interpreter is named ABSOLUTELY, so neither side's
// PATH resolves anything. ONE layer of resolution is unavoidable — ssh hands our
// single string to the remote user's LOGIN shell — and everything after it is
// absolute: `/bin/sh` enters the cwd and starts `/usr/bin/env`, which composes the
// environment. A bare `sh`/`env`/`bash` as the program word reds (the recorded
// `host.mjs` defect is a bare `bash`).
test('spawnPlan: every interpreter is named ABSOLUTELY, in either env branch', async (t) => {
  await withTmpdir(t);
  for (const over of [{ shell: 'echo hi', argv: null }, { shell: 'echo hi', argv: null, env: { PATH: '/nowhere' } }, {}]) {
    const words = shellWords(remoteOf(plan(over)));
    assert.equal(words[0], '/bin/sh', JSON.stringify(over));
    assert.equal(words[2], RUN_SCRIPT);
  }
  const shellForm = shellWords(remoteOf(plan({ shell: 'echo hi', argv: null })));
  assert.deepEqual(shellForm.slice(-3), ['/bin/bash', '-lc', 'echo hi']);
});

// PINS that `shellQuote` is applied ONCE and nothing re-splits: the login shell's
// single tokenization of the remote string yields exactly the intended argv, for
// every cwd that could break a hand-rolled quote (spaces, quotes, globs, a
// newline, option-shaped words, empty). A double-quote, or an unquoted script,
// reds.
test('spawnPlan: the login shell\'s one tokenization round-trips every cwd', async (t) => {
  await withTmpdir(t);
  const table = [
    ['/', '/'],
    ["/a b/c'd*?[x]", "/a b/c'd*?[x]"],
    ['/x\ny', '/x\ny'],
    ['-', './-'],
    ['-evil', './-evil'],
    ['rel', './rel'],
    ['', ''],
  ];
  for (const [cwd, operand] of table) {
    const p = plan({ cwd });
    assert.equal(p.args.at(-2), DEST);
    assert.deepEqual(shellWords(remoteOf(p)), [
      '/bin/sh', '-c', RUN_SCRIPT, 'sh', 'ab12', operand, '--', 'CC_REMOTE=r1', 'CC_EXEC_TOKEN=tok', 'git', 'status',
    ], `cwd ${JSON.stringify(cwd)}`);
  }
});

// PINS the `<dir>` operand rule: an absolute cwd goes through verbatim
// (including `/`, which every cc derivation carries as a placeholder, so fencing
// it would refuse all seven); a relative one is anchored with `./`; empty stays
// empty (the script refuses it, as chdir("") was). Without the anchor `cd -`
// means $OLDPWD and a relative name is searched on $CDPATH — both silently
// relocate the command and print on stdout — so a mutant dropping `./` reds here
// and in the real-shell test.
test('spawnPlan: `<dir>` is verbatim when absolute, `./`-anchored when relative, empty stays empty', async (t) => {
  await withTmpdir(t);
  const dirOf = (cwd) => shellWords(remoteOf(plan({ cwd })))[5];
  assert.equal(dirOf('/'), '/');
  assert.equal(dirOf('/tmp/x'), '/tmp/x');
  assert.equal(dirOf('-'), './-');
  assert.equal(dirOf('sub/dir'), './sub/dir');
  assert.equal(dirOf(''), '');
});

// PINS the operand guard at the store's front door: an option-shaped host or
// user is refused outright, so neither can become an ssh option. (Unchanged by
// the cwd move; kept as its own test so it is not buried in a cwd test.)
test('validateConfig: an option-shaped host or user is refused; a bare host is a bare destination', async (t) => {
  await withTmpdir(t);
  const tr = transport();
  assert.equal(tr.validateConfig({ host: '-oProxyCommand=x' }).ok, false);
  assert.equal(tr.validateConfig({ host: 'box', user: '-oProxyCommand=x' }).ok, false);
  assert.equal(tr.validateConfig({ host: 'box' }).ok, true);
  assert.equal(plan({}, { host: 'box' }).args.at(-2), 'box');
});

// PINS the trampoline's SEMANTICS by running the real remote string through a
// real `/bin/sh -c`, exactly as the far login shell would, with no ssh: the
// physical cwd, the two silent-relocation hazards, and the refusal's shape. Each
// case is one assertion on what the command observed:
//  (a) odd absolute dirs and a `lnk/..` symlink land on the exact PHYSICAL path
//      (reds without `-P`);
//  (b) relative `-` with OLDPWD set runs in `<home>/-`, with one stdout line
//      (reds without the `./` anchor);
//  (c) relative `rel` with CDPATH naming a decoy runs in the login dir's `rel`
//      (reds without the anchor);
//  (d) a missing dir and a file-as-dir both exit 125 with stdout empty and
//      stderr OPENING with our marker, which the classifier reads as ENOENT
//      (reds without `2>/dev/null` on the first `cd`, or with the marker later);
//  (e) a missing binary is the real `env` 127 line, read as ENOENT;
//  (f) an empty cwd is refused the same way as (d).
test('the trampoline, run through a real /bin/sh: physical cwd, no OLDPWD/CDPATH relocation, marker-first refusal', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-tramp-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const odd = path.join(root, "a b'c*");
  const decoy = path.join(root, 'decoy');
  const other = path.join(root, 'other');
  for (const d of [home, odd, decoy, other, path.join(home, '-'), path.join(home, 'rel'),
    path.join(decoy, 'rel'), path.join(root, 'real', 'child')]) await fs.mkdir(d, { recursive: true });
  await fs.symlink(path.join(root, 'real', 'child'), path.join(root, 'lnk'));
  await fs.writeFile(path.join(root, 'afile'), '');

  const exec = (cwd, { argv = ['/bin/pwd'], env = {} } = {}) => {
    const r = unmarked(spawnSync('/bin/sh', ['-c', remoteOf(plan({ cwd, argv }))], {
      cwd: home, env: { PATH: '/usr/bin:/bin', ...env }, encoding: 'utf8',
    }), 'ab12');
    assert.equal(r.own, r.status, 'the marks and the exit status agree');
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  // (a)
  assert.equal(exec(odd).stdout, `${odd}\n`);
  assert.equal(exec('/').stdout, '/\n');
  assert.equal(exec(`${root}/lnk/..`).stdout, `${path.join(root, 'real')}\n`, 'physical, as chdir(2) resolves it');
  // (b)
  const dash = exec('-', { env: { OLDPWD: other } });
  assert.deepEqual([dash.code, dash.stdout], [0, `${path.join(home, '-')}\n`]);
  // (c)
  const cdp = exec('rel', { env: { CDPATH: decoy } });
  assert.deepEqual([cdp.code, cdp.stdout], [0, `${path.join(home, 'rel')}\n`]);
  // (d)
  for (const bad of [path.join(root, 'nope'), path.join(root, 'afile')]) {
    const r = exec(bad);
    assert.equal(r.code, 125, bad);
    assert.equal(r.stdout, '');
    assert.ok(r.stderr.startsWith('code-system: cannot change directory to '), JSON.stringify(r.stderr));
    assert.equal(classify(r)?.code, 'ENOENT');
  }
  // (f) an empty cwd is refused as chdir("") was, not treated as "stay here"
  const empty = exec('');
  assert.equal(empty.code, 125);
  assert.equal(empty.stdout, '');
  assert.ok(empty.stderr.startsWith('code-system: cannot change directory to '), JSON.stringify(empty.stderr));
  assert.equal(classify(empty)?.code, 'ENOENT');
  // (e)
  const missing = exec('/', { argv: ['/nonexistent-bin-xyz'] });
  assert.equal(missing.code, 127);
  assert.equal(classify(missing)?.code, 'ENOENT', JSON.stringify(missing));
});

// ── the script an exec runs in, for real ─────────────────────────────

// Each shell a far `/bin/sh` may be, and the Git Bash that runs the script itself on a
// host that answers with cmd.exe.
const RUNS = {
  dash: (over, opts) => spawnSync('/bin/dash', shellWords(remoteOf(plan(over))).slice(1), opts),
  bash: (over, opts) => spawnSync('/bin/bash', shellWords(remoteOf(plan(over))).slice(1), opts),
  'in place': (over, opts) => {
    const p = plan({ ...over, loginShell: 'cmd' });
    return spawnSync('/bin/bash', [], { ...opts, input: p.stdinHead });
  },
};
const FAR = { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' }, timeout: 20_000 };
const script = (text) => ({ argv: ['/bin/sh', '-c', text], cwd: '/' });

for (const [name, run] of Object.entries(RUNS)) {
  // PINS: whatever way a command ends, its own code is reported on both streams, its
  // output is exactly its own, and no shell adds a word (a `Killed` line shows the token).
  test(`RUN_SCRIPT (${name}): each way to end gives the command's code and only its output`, () => {
    const rows = [
      ['echo out; echo err >&2', 0, 'out\n', 'err\n'],
      ['printf no-newline; exit 255', 255, 'no-newline', ''],
      ['echo x; kill -9 $$', 137, 'x\n', ''],
      ['kill -TERM $$', 143, '', ''],
      ['exec /bin/sh -c "echo y; exit 7"', 7, 'y\n', ''],
      ['trap "echo bye" EXIT; exit 4', 4, 'bye\n', ''],
      ['exec >&- 2>&-; exit 5', 5, '', ''],
      ['(sleep 0.2; echo late; echo later >&2) & echo now; exit 6', 6, 'now\nlate\n', 'later\n'],
    ];
    for (const [text, code, stdout, stderr] of rows) {
      const r = unmarked(run(script(text), FAR), 'ab12');
      assert.deepEqual([r.own, r.status, r.stdout, r.stderr, r.before], [code, code, stdout, stderr, ''], text);
    }
    const missing = unmarked(run({ argv: ['/no/such/bin'], cwd: '/' }, FAR), 'ab12');
    assert.deepEqual([missing.own, missing.stdout], [127, '']);
    assert.match(missing.stderr, /^env: /);
    const nowhere = unmarked(run({ argv: ['true'], cwd: '/no/such/dir' }, FAR), 'ab12');
    assert.deepEqual([nowhere.own, nowhere.stdout], [125, '']);
    assert.match(nowhere.stderr, /^code-system: cannot change directory to \/no\/such\/dir: /);
  });

  // PINS: a command that signals its whole process group is still reported. In a group of
  // its own here, as under sshd, so this process is not in it.
  test(`RUN_SCRIPT (${name}): a command that kills its own group is reported`, () => {
    const r = unmarked(run(script('echo x; kill 0; sleep 5'), { ...FAR, detached: true }), 'ab12');
    assert.deepEqual([r.own, r.stdout, r.stderr], [143, 'x\n', '']);
  });

  // PINS: the command cannot tell that the script is there: signals, umask, open files
  // and environment are the ones a plain `exec env` gives it. SHLVL alone may differ.
  test(`RUN_SCRIPT (${name}): the command sees what it would without it`, () => {
    const see = script('grep -E "Sig(Blk|Ign)" /proc/self/status; umask; (: >&3) 2>/dev/null && echo open; env | sort | grep -v ^SHLVL=');
    const r = unmarked(run(see, FAR), 'ab12');
    const bare = spawnSync('/usr/bin/env', ['CC_REMOTE=r1', 'CC_EXEC_TOKEN=tok', ...see.argv], { ...FAR, cwd: '/' });
    const sorted = (text) => text.split('\n').filter(l => !/^(_|OLDPWD|SHELL)=/.test(l)).join('\n');
    assert.equal(sorted(r.stdout), sorted(bare.stdout));
    assert.equal(r.stderr, '');
  });

  // PINS: a function the environment brings into the shell does not stand in for `cd`.
  test(`RUN_SCRIPT (${name}): a cd function in the environment is not used`, () => {
    const env = { ...FAR.env, 'BASH_FUNC_cd%%': '() {  echo HOOKED; }' };
    const r = unmarked(run({ argv: ['/bin/pwd'], cwd: '/usr' }, { ...FAR, env }), 'ab12');
    assert.deepEqual([r.own, r.stdout], [0, '/usr\n']);
  });
}

// PINS: what `~/.bashrc` leaves in the Git Bash that runs the script itself changes
// neither how the command runs nor how its end is told.
test('RUN_SCRIPT (in place): options, traps and functions from ~/.bashrc do not reach it', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-runrc-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.writeFile(path.join(home, '.bashrc'),
    'cd() { echo HOOKED; }\ntrap "echo BYE" EXIT\ntrap "echo DBG" DEBUG\ntrap "echo ERR" ERR\nset -eux\n');
  const opts = { ...FAR, env: { ...FAR.env, HOME: home } };
  const r = unmarked(RUNS['in place']({ argv: ['/bin/sh', '-c', 'pwd; exit 3'], cwd: '/usr' }, opts), 'ab12');
  assert.equal(r.own, 3);
  assert.match(r.stdout, /\/usr\n$/);
  assert.doesNotMatch(r.stdout, /HOOKED|BYE|ERR/);
  assert.equal(r.stderr, '');
});

// PINS: once the command has started, ssh's own words are the command's: a nested ssh
// that is refused is its exit code and its stderr. The same words before the start are
// this provider's own refusal.
test('a nested ssh that is refused is the command\'s own exit; our own refusal is still named', async (t) => {
  await withTmpdir(t);
  const refusal = 'me@inner: Permission denied (publickey).';
  const far = await stubWindowsSsh(t, { windows: false });
  const run = (cli) => makeRunner(createSshTransport({ cli }), CONFIG, 'r1', { loginShell: 'posix' });
  const nested = await run(far.cli)({ script: `echo '${refusal}' >&2; exit 255` });
  assert.deepEqual([nested.code, nested.stderr], [255, `${refusal}\n`]);

  const refused = await stubSsh(t, { execStdout: '', execExit: 255, execStderr: `${refusal}\n` });
  const own = await run(refused.cli)({ script: 'true' }).catch(e => e);
  assert.equal(own.code, 'EUNKNOWN');
  assert.match(own.message, /could not authenticate/);
});

// PINS: each row of the classifier is read on its own side of the start mark only, and on
// both where nobody knows (a channel's open, the relay, a terminal).
test('classifyFailure: a row is read only on its own side of the start', () => {
  const before = [
    { code: 255, stderr: 'ssh: Could not resolve hostname x: Name or service not known\n' },
    { code: 255, stderr: 'me@box: Permission denied (publickey).\n' },
    { code: 255, stderr: 'Host key verification failed.\n' },
    { code: 125, stderr: 'code-system: this login shell is cmd.exe\r\n' },
    { code: 125, stderr: 'code-system: Git Bash was not found\r\n' },
  ];
  const after = [
    { code: 125, stderr: 'code-system: cannot change directory to /x: no\n' },
    { code: 127, stderr: "env: 'x': No such file or directory\n" },
  ];
  for (const [rows, side] of [[before, false], [after, true]]) {
    for (const row of rows) {
      assert.ok(classify({ stdout: '', ...row }), row.stderr);
      assert.ok(classify({ stdout: '', ...row, started: side }), row.stderr);
      assert.equal(classify({ stdout: '', ...row, started: !side }), null, row.stderr);
    }
  }
});

// PINS that a leading-dash argv[0] lands after env's terminator, so the frame's
// first word is a command and never an `env` option.
test('spawnPlan: a leading-dash argv[0] lands after env\'s terminator', async (t) => {
  await withTmpdir(t);
  const words = shellWords(remoteOf(plan({ argv: ['-evilcmd', 'x'] })));
  assert.deepEqual(words.slice(-2), ['-evilcmd', 'x']);
  assert.ok(words.indexOf('--') < words.indexOf('-evilcmd'));
});

// ── U9: the `exclusive` guards, both of them ─────────────────────────

// PINS that BOTH guards survive. The `[ -e "$p" ]` pre-check is a plain `test`
// that no shell can ignore, so it already prevents the routine truncating-write
// outcome; what `set -C` uniquely buys is the CHECK-THEN-ACT RACE — a file
// created between the pre-check and the redirect. Dropping either leaves the
// other looking sufficient, which is why both are asserted here.
//
// This is `fileops.mjs`'s shared code, inherited by this kind unchanged; the
// residual exposure (that race, on a target shell ignoring noclobber) is
// documented in docs/protocol.md → "What `exclusive` does and does not
// guarantee".
test('the inherited exclusive write keeps BOTH its pre-check and its `set -C`', async () => {
  const { buildWriteScript } = await import('../src/launcher/fileops.mjs');
  const script = buildWriteScript({ bytes: 1, path: '/tmp/x', exclusive: true, nonce: 'abc123' });
  assert.match(script, /if \[ -e "\$p" \]/, 'the pre-check no shell can ignore');
  assert.match(script, /^set -C$/m, 'and the noclobber guard that closes the race');
  assert.ok(script.indexOf('set -C') < script.indexOf('} > "$p"'),
    'the guard must precede the redirect it protects');
  // Not shell-wide in the plain branch, or every plain write would refuse.
  assert.doesNotMatch(buildWriteScript({ bytes: 1, path: '/tmp/x', nonce: 'abc123' }), /^set -C$/m);
});

// ── U12: classifyFailure ─────────────────────────────────────────────

const classify = (res) => transport().classifyFailure(CONFIG, res);

// PINS the ENOREMOTE rows. All three were measured, and all three are exit 255
// with an EMPTY stdout and ssh's own wording opening stderr — because exit 255
// on its own means nothing at all (a missing control socket, an unreachable
// host, a bad hostname and a remote command that itself exits 255 are
// indistinguishable by code).
test('classifyFailure: a host that is not there is ENOREMOTE, naming the configured host', () => {
  const rows = [
    'ssh: connect to host 172.17.0.99 port 22: No route to host\n',
    'ssh: connect to host 127.0.0.1 port 1: Connection refused\n',
    'ssh: connect to host 172.17.0.99 port 22: Connection timed out\n',
    'ssh: Could not resolve hostname no-such-host-xyz.invalid: Name or service not known\n',
    'hostname contains invalid characters\n',
  ];
  for (const stderr of rows) {
    const v = classify({ code: 255, stdout: '', stderr });
    assert.equal(v?.code, 'ENOREMOTE', stderr);
    assert.match(v.message, /'box'/, 'the message names the CONFIGURED host');
    assert.equal(v.stderr, stderr.trim());
  }
});

// PINS docker's rule, applied here: OUR ACCESS FAILING IS NOT THE REMOTE BEING
// ABSENT. `ENOREMOTE` for an auth or host-key failure would send a user to
// rebuild a host that is perfectly fine.
//
// The `Host key verification failed` row is what an UNKNOWN key produces once
// strict checking is in force — which our own `accept-new` never is, so it is
// the operator's `CODE_SYSTEM_SSH` forcing `StrictHostKeyChecking=yes` (their
// options precede ours, and ssh keeps the first value). The message names the
// out-of-band fix and where the strictness came from. A CHANGED key is a
// different shape with its own row — see the test after this one.
test('classifyFailure: an auth or host-key failure is EUNKNOWN, never ENOREMOTE', () => {
  const denied = classify({
    code: 255, stdout: '',
    stderr: 'root@172.17.0.5: Permission denied (publickey).\n',
  });
  assert.equal(denied.code, 'EUNKNOWN', 'we cannot authenticate — the host is not absent');
  assert.notEqual(denied.code, 'ENOREMOTE');
  assert.match(denied.message, /ssh config|agent/i, 'and the message names where the fix lives');

  // TWO MEASURED SHAPES, and the second is why the guard is `includes` rather
  // than `startsWith`. With StrictHostKeyChecking `ask` the refusal is that line
  // alone; with an explicit `StrictHostKeyChecking yes` ssh PREFIXES it, and
  // writes both lines with CRLF. A `startsWith` guard misses the
  // prefixed shape and reports a host-key refusal as the command's own exit 255
  // — which is exactly what the live test caught before this fixture existed.
  for (const stderr of [
    'Host key verification failed.\n',
    'No ED25519 host key is known for 172.17.0.6 and you have requested strict checking.\r\n'
      + 'Host key verification failed.\r\n',
  ]) {
    const v = classify({ code: 255, stdout: '', stderr });
    assert.equal(v?.code, 'EUNKNOWN', JSON.stringify(stderr));
    assert.match(v.stderr, /Host key verification failed/,
      'the reported stderr must carry the whole diagnostic, not just its first line');
    assert.equal(v.stderr.includes('\r'), false, 'and normalised — ssh writes these with CRLF');
    // THE MESSAGE QUOTES THE MATCHED LINE, not stderr's first line. In the
    // prefixed shape the first line is `No ED25519 host key is known …`, which
    // is the LESS diagnostic half and carries a stray CR.
    assert.match(v.message, /Host key verification failed/,
      'the message must quote the line that actually matched');
    assert.equal(v.message.includes('\r'), false, 'and it must not carry a stray CR');
    assert.equal(/No \S+ host key is known/.test(v.message), false,
      'the preamble is not the line worth quoting');
  }
  const hostkey = classify({ code: 255, stdout: '', stderr: 'Host key verification failed.\n' });
  assert.equal(hostkey.code, 'EUNKNOWN');
  assert.notEqual(hostkey.code, 'ENOREMOTE');
  assert.match(hostkey.message, /known_hosts/,
    'the fix is adding the key out of band, and the message must say where');
  assert.match(hostkey.message, /CODE_SYSTEM_SSH/,
    'strict checking is only ever the operator\'s own override, and the message says so');
  assert.equal(/never trusts|first use/i.test(hostkey.message), false,
    'this provider DOES trust a key on first use, so the message must not claim otherwise');
});

// ssh's changed-host-key refusal, the MEASURED bytes (OpenSSH_10.0p2, against
// the live fixture with a wrong ed25519 key on file): 903 bytes, CRLF lines with
// one bare LF inside. `Host key verification failed.` is the LAST line, past the
// 512-byte head that session.mjs and run.mjs hand the classifier — so the row is
// anchored on the banner's first two lines, and this test feeds the head only.
const CHANGED_KEY_STDERR = '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\r\n'
  + '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\r\n'
  + '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\r\n'
  + 'IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!\r\n'
  + 'Someone could be eavesdropping on you right now (man-in-the-middle attack)!\r\n'
  + 'It is also possible that a host key has just been changed.\r\n'
  + 'The fingerprint for the ED25519 key sent by the remote host is\n'
  + 'SHA256:XxQgEuxKa9hP5gNMckj54V8E8jqOfdOqqVIQ2TaJnbo.\r\n'
  + 'Please contact your system administrator.\r\n'
  + 'Add correct host key in /tmp/code-system-docker-wsWJwS/known_hosts to get rid of this message.\r\n'
  + 'Offending ED25519 key in /tmp/code-system-docker-wsWJwS/known_hosts:1\r\n'
  + '  remove with:\r\n'
  + "  ssh-keygen -f '/tmp/code-system-docker-wsWJwS/known_hosts' -R '172.17.0.4'\r\n"
  + 'Host key for 172.17.0.4 has changed and you have requested strict checking.\r\n'
  + 'Host key verification failed.\r\n';
// The first-connect notice `accept-new` writes BEFORE anything else (measured,
// CRLF), including before an authentication refusal.
const KEY_RECORDED_LINE = "Warning: Permanently added '172.17.0.4' (ED25519) to the list of known hosts.\r\n";

// PINS the changed-key row. Under `accept-new` this is the one host-key refusal
// left on the provider's own policy, and it must read as what it is — a key
// that differs from the recorded one — not as the command's own exit 255.
test('classifyFailure: a CHANGED host key is EUNKNOWN naming the change, from the 512-byte head', () => {
  const head = CHANGED_KEY_STDERR.slice(0, 512);
  assert.equal(head.includes('Host key verification failed'), false,
    'the premise: the classic wording is NOT in what the classifier receives');
  const v = classify({ code: 255, stdout: '', stderr: head });
  assert.equal(v?.code, 'EUNKNOWN');
  assert.match(v.message, /CHANGED/);
  assert.match(v.message, /known_hosts/, 'and the message says where the stale entry lives');
  assert.match(v.message, /ssh-keygen -R/);
  assert.equal(v.message.includes('\r'), false);
  assert.equal(v.stderr.includes('\r'), false, 'the reported stderr is normalised');
  // The guards every row shares.
  assert.equal(classify({ code: 255, stdout: 'out', stderr: head }), null, 'stdout means a command ran');
  assert.equal(classify({ code: 1, stdout: '', stderr: head }), null, 'ssh refuses with 255 only');
  assert.equal(classify({ code: 255, stdout: '', stderr: `my own line\n${head}` }), null,
    'the banner must OPEN stderr, or a command\'s own output got there first');
});

// PINS the first-connect lead-in. `accept-new` writes `Warning: Permanently
// added …` before an authentication refusal, so without it among the measured
// lead-in lines a first connect with a bad credential reads as the command's
// own exit 255.
test('classifyFailure: the known_hosts "Permanently added" lead-in does not hide an auth refusal', () => {
  const v = classify({
    code: 255, stdout: '',
    stderr: `${KEY_RECORDED_LINE}root@172.17.0.4: Permission denied (publickey,password).\r\n`,
  });
  assert.equal(v?.code, 'EUNKNOWN');
  assert.match(v.message, /Permission denied/, 'the message quotes the refusal, not the notice');
  assert.equal(classify({ code: 255, stdout: '', stderr: KEY_RECORDED_LINE }), null,
    'the notice alone classifies nothing');
});

// PINS §5's "a command that never started is an `error` frame, not an `exit`
// frame" for BOTH arms, which differ in who speaks: exit 125 + OUR marker
// `code-system: cannot change directory to …` opening stderr (the trampoline's
// refusal, whose tail is the login `/bin/sh`'s own `cd` wording — dash, BusyBox
// ash and bash all fed), and exit 127 + a single line opening `env: ` (`env`
// failing to exec, GNU and BusyBox wordings). A classifier that knows one arm
// reports the other as a command that ran and exited with that code.
test('classifyFailure: a command that never started is ENOENT, on both arms and every measured wording', () => {
  for (const tail of [
    "sh: 1: cd: can't cd to /nope-xyz",
    'sh: cd: /nope-xyz: No such file or directory',
    'sh: line 0: cd: /nope-xyz: No such file or directory',
  ]) {
    const badCwd = classify({
      code: 125, stdout: '', stderr: `code-system: cannot change directory to /nope-xyz: ${tail}\n`,
    });
    assert.equal(badCwd?.code, 'ENOENT', tail);
    assert.match(badCwd.message, /cannot change directory to \/nope-xyz/);
  }
  for (const stderr of [
    "env: 'nosuchbinary-xyz': No such file or directory\n",
    "env: can't execute 'nosuchbinary-xyz': No such file or directory\n",
  ]) {
    const noBinary = classify({ code: 127, stdout: '', stderr });
    assert.equal(noBinary?.code, 'ENOENT', stderr);
    assert.match(noBinary.message, /nosuchbinary-xyz/);
  }
});

// PINS THE GUARDS. Without them a command's own output forges a transport
// verdict — and ssh forwards a remote command's exit status VERBATIM, so a
// command CAN exit 255 (measured). Forging a row therefore requires exiting
// exactly 255 (or 127 / 125 with those rows' bytes), printing nothing at all to stdout, and
// opening stderr with ssh's exact bytes. That is a bound on plausibility, and
// the outcome of forging it is a named refusal, never a wrong answer.
test('classifyFailure: a command cannot forge a transport verdict', () => {
  // The overwhelmingly common case: the failure is the command's own.
  assert.equal(classify({ code: 1, stdout: '', stderr: 'fatal: not a git repository' }), null);
  assert.equal(classify({ code: 2, stdout: 'usage: git ...', stderr: '' }), null);
  // A remote command that itself exits 255 — measured to pass through verbatim.
  assert.equal(classify({ code: 255, stdout: 'my own output', stderr: 'my own error' }), null);
  assert.equal(classify({ code: 255, stdout: '', stderr: 'my own error' }), null);
  // ssh's wording present but NOT opening stderr.
  assert.equal(classify({
    code: 255, stdout: '',
    stderr: 'warning: something first\nssh: connect to host box port 22: No route to host',
  }), null);
  // ssh's wording with the command's own stdout alongside it.
  assert.equal(classify({
    code: 255, stdout: 'real output',
    stderr: 'ssh: connect to host box port 22: No route to host',
  }), null);
  // Host key wording at an exit code ssh never produces for it.
  assert.equal(classify({ code: 1, stdout: '', stderr: 'Host key verification failed.\n' }), null);
  // env's wording at the WRONG exit code — the command's own failure.
  assert.equal(classify({ code: 1, stdout: '', stderr: "env: 'x': No such file or directory\n" }), null);
  assert.equal(classify({ code: 126, stdout: '', stderr: "env: 'x': No such file or directory\n" }), null);

  // A CALLER'S COMMAND THAT RUNS ssh ITSELF — a nested hop, a submodule fetch —
  // prints ssh's EXACT auth and host-key wording to its own stderr, exits
  // non-zero with an empty stdout, and (since ssh forwards a remote command's
  // status verbatim) can exit 255 doing it. Reporting OUR transport as broken
  // there swallows the command's own exit status and points the operator at
  // their own ~/.ssh/config to fix somebody else's failure.
  //
  // These bytes are INDISTINGUISHABLE from our own refusal by content — the
  // discriminator is position: when OUR authentication fails the command never
  // ran, so ssh's diagnostic OPENS stderr. A command that ran has its own
  // output in front of it.
  for (const stderr of [
    "Cloning into 'dep'...\nroot@inner: Permission denied (publickey).\nfatal: Could not read from remote repository.\n",
    "Cloning into 'dep'...\nHost key verification failed.\nfatal: Could not read from remote repository.\n",
    "Submodule 'x' (git@h:x) registered\nHost key verification failed.\n",
    "warning: something\nroot@inner: Permission denied (publickey).\n",
  ]) {
    assert.equal(classify({ code: 255, stdout: '', stderr }), null,
      `a nested ssh inside the command must stay the COMMAND's failure: ${JSON.stringify(stderr)}`);
  }
  // …and the same wording buried mid-LINE rather than mid-stream.
  assert.equal(classify({
    code: 255, stdout: '',
    stderr: 'ssh-probe: got "Permission denied (publickey)." from the inner hop\n',
  }), null);
  assert.equal(classify({
    code: 255, stdout: '',
    stderr: 'checking: Host key verification failed. was expected here\n',
  }), null);
});

// PINS that GNU `env`'s own two-line refusal of a command name containing
// whitespace is still ENOENT: the real bytes (measured on debian:13-slim,
// `env -- "/tmp/no such binary"`, exit 127) are the `env: ` line plus the
// `use -[v]S` hint, and that hint is the ONE second line the 127 arm permits.
// Any other second line is still the command's own failure.
test('classifyFailure: GNU env\'s whitespace hint line is the one permitted second line', () => {
  const hint = 'env: use -[v]S to pass options in shebang lines\n';
  const two = `env: '/tmp/no such binary': No such file or directory\n${hint}`;
  const v = classify({ code: 127, stdout: '', stderr: two });
  assert.equal(v?.code, 'ENOENT');
  assert.match(v.message, /no such binary/);
  assert.equal(classify({ code: 127, stdout: '', stderr: `${two}more\n` }), null);
  assert.equal(classify({ code: 127, stdout: '', stderr: `env: 'x': No such file or directory\nenv: something else\n` }), null);
});

// PINS that each never-started arm accepts ONLY its own bytes at its own exit
// code, so a command's own failure is never read as ours: a verdict needs the
// code AND the opening bytes AND an empty stdout (and, for 127, a single line).
//  - 125 + GNU `env: cannot change directory…` is a nested `env`'s, not ours —
//    our own `env` can no longer emit 125;
//  - 127 + our marker, and 125 + an `env: ` line, are crossed arms;
//  - the marker must OPEN stderr;
//  - 127 + `env: …` followed by a second stderr line is a chatty command's own;
//  - 126 `Permission denied` stays unclassified.
// The 125+`env:` and chatty-127 cases are what a shared-prefix, either-code
// classifier gets wrong; the two controls at the end keep the nulls honest.
test('classifyFailure: the never-started arms cannot be crossed or forged', () => {
  const marker = 'code-system: cannot change directory to /x: sh: 1: cd: can\'t cd to /x\n';
  const envLine = "env: 'x': No such file or directory\n";
  assert.equal(classify({ code: 125, stdout: '', stderr: "env: cannot change directory to '/x': No such file or directory\n" }), null);
  assert.equal(classify({ code: 125, stdout: '', stderr: envLine }), null);
  assert.equal(classify({ code: 127, stdout: '', stderr: marker }), null);
  assert.equal(classify({ code: 125, stdout: 'some output', stderr: marker }), null);
  assert.equal(classify({ code: 125, stdout: '', stderr: `warning: first\n${marker}` }), null);
  assert.equal(classify({ code: 127, stdout: '', stderr: `${envLine}more\n` }), null);
  assert.equal(classify({ code: 127, stdout: 'out', stderr: envLine }), null);
  assert.equal(classify({ code: 126, stdout: '', stderr: "env: '/bin/x': Permission denied\n" }), null);
  assert.equal(classify({ code: 1, stdout: '', stderr: marker }), null);
  // The prefix is the full `env: `, and the hint must match exactly, not as a prefix.
  assert.equal(classify({ code: 127, stdout: '', stderr: 'envious: could not run\n' }), null);
  assert.equal(classify({
    code: 127, stdout: '',
    stderr: `${envLine}env: use -[v]S to pass options in shebang lines and more\n`,
  }), null);
  // The prefixes must be whole and at byte 0, not merely present or partial.
  assert.equal(classify({ code: 127, stdout: '', stderr: 'wrapper: env: could not run\n' }), null);
  assert.equal(classify({ code: 125, stdout: '', stderr: 'code-system: some other message\n' }), null);
  assert.equal(classify({ code: 125, stdout: '', stderr: marker })?.code, 'ENOENT');
  assert.equal(classify({ code: 127, stdout: '', stderr: envLine })?.code, 'ENOENT');
});

// PINS THE BLANK-LINE BOUNDARY, in both directions, because the two differ and
// nothing else fixes where the line falls. `allOf` trims the whole stream
// before `sshOwnLine` splits it, so:
//
//  - a LEADING blank is normalised away and the wording still classifies. The
//    wrong implementation this catches is an `allOf` that stopped trimming (or
//    trimmed only `\r`): a genuine refusal arriving with a leading newline
//    would then stop being classified at all.
//  - an INTERIOR blank TERMINATES the walk. The wrong implementation this
//    catches is the plausible "robustness" edit of SKIPPING blank lines instead
//    of stopping at them — which re-opens the mid-stream hole for any command
//    whose own output ends in a blank line before a nested ssh's message.
//
// The asymmetry is deliberate: ssh's own diagnostic has no interior blank line
// (measured — the prefixed shape is two adjacent CRLF lines), so refusing a
// shape ssh does not produce is the conservative direction, while a leading
// newline changes nothing about who wrote the message.
test('classifyFailure: a LEADING blank is normalised away; an INTERIOR one stops the walk', () => {
  // Leading — still ours.
  assert.equal(classify({ code: 255, stdout: '', stderr: '\nHost key verification failed.\n' })?.code,
    'EUNKNOWN');
  assert.equal(classify({ code: 255, stdout: '', stderr: '\r\n  \nroot@h: Permission denied (publickey).\n' })?.code,
    'EUNKNOWN');

  // Interior — between ssh's OWN preamble and the match, which is the only
  // place a blank-skipping mutant differs from the shipped walk. ssh does not
  // emit this, so refusing it is correct rather than merely safe.
  assert.equal(classify({
    code: 255, stdout: '',
    stderr: 'No ED25519 host key is known for 1.2.3.4 and you have requested strict checking.\n'
      + '\nHost key verification failed.\n',
  }), null, 'a blank line is not one of ssh\'s own opening lines — the walk must stop, not skip');
});

// ── U13-U16: the async seams, driven through a stub ssh ──────────────

/**
 * A stub `ssh` on disk: it logs its argv one element per line and answers on a
 * branch of what it was asked. A real executable is the cheapest way to make
 * the real spawn path — argv, exit code, stream separation — part of what is
 * under test.
 *
 * `socket: true` makes it CREATE a file at the requested ControlPath, so
 * `reachability`'s fingerprint has a real inode and ctime to read.
 */

// PINS tier 1 of the two-tier baseline probe for this kind: reachability reads a
// HOST-SIDE artifact — the ControlPath socket — and never makes a round trip
// INTO the target, because it runs on every card render. The fingerprint recipe
// is the one already locked in .wiki/gotchas/baseline-probe-two-tier.md: the
// config hash plus the socket's inode and ctime. A new master means a new
// socket means a new inode, which is exactly what makes `needsProbe` re-probe.
//
// A mutant that connects here side-effects every card render; a mutant with a
// constant fingerprint caches a stale baseline verdict across a reconnect.
test('reachability: a live master gives connected + a fingerprint tied to the socket', async (t) => {
  await withTmpdir(t);
  // A LIVE MASTER IMPLIES `connect` ALREADY RAN, and `connect` is what creates
  // the control directory — so the fixture creates it here rather than
  // pretending reachability would.
  await fs.mkdir(controlDir(), { recursive: true, mode: 0o700 });
  const stub = await stubSsh(t, { checkExit: 0, socket: true });
  const r = await createSshTransport({ cli: stub.cli }).reachability(CONFIG);
  assert.equal(r.connected, true, r.detail);
  assert.match(r.fingerprint, /^ssh:[0-9a-f]{20}:\d+:\d+$/, r.fingerprint);
  assert.match(r.detail, new RegExp(controlPathFor(CONFIG).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    'the detail names the ControlPath, so an operator can issue `ssh -O exit` out of band');

  const argv = await stub.argv();
  assert.ok(runIndex(argv, ['-O', 'check']) !== -1, 'a control-socket query, not a round trip');
  assert.equal(argv.at(-1), DEST);
  assert.equal(argv.at(-2), '--');
  assert.equal(argv.includes('-N'), false, 'reachability must never START a master');
  assert.ok(argv.includes('ControlMaster=no'), 'nor become one');
});

// PINS the rule baseline.mjs's `needsProbe` depends on: a falsy fingerprint
// means "probe again", so a non-null one on a host we could not reach would
// cache a verdict against it.
test('reachability: every non-connected answer has a NULL fingerprint', async (t) => {
  await withTmpdir(t);
  const noMaster = await stubSsh(t, {
    checkExit: 255, checkStderr: 'Control socket connect(/tmp/x): No such file or directory\n',
  });
  const a = await createSshTransport({ cli: noMaster.cli }).reachability(CONFIG);
  assert.equal(a.connected, false);
  assert.equal(a.fingerprint, null);
  assert.match(a.detail, /no multiplexed connection|not connected/i);

  // Exit 0 but no socket on disk: we cannot fingerprint what we cannot stat, and
  // claiming connected without one would cache a verdict keyed on nothing.
  const noFile = await stubSsh(t, { checkExit: 0, socket: false });
  const b = await createSshTransport({ cli: noFile.cli }).reachability(CONFIG);
  assert.equal(b.fingerprint, null);

  // The ssh CLI itself cannot be spawned at all.
  const c = await createSshTransport({ cli: ['/definitely-not-ssh-xyz'] }).reachability(CONFIG);
  assert.equal(c.connected, false);
  assert.equal(c.fingerprint, null);
  assert.match(c.detail, /CODE_SYSTEM_SSH/, 'and it names the seam that fixes it');
});

// PINS THE MECHANISM criterion 1's out-of-band clause depends on: this
// transport holds NO connection state. Every call re-asks the socket, so an
// `ssh -O exit` issued outside the plugin is reflected immediately with nothing
// restarted. A memoised answer would report a master that is gone.
// (Same argument as store.mjs's "there is no cache", applied to connect state.)
test('reachability: there is no cached connect state — every call re-asks the socket', async (t) => {
  await withTmpdir(t);
  const stub = await stubSsh(t, { checkExit: 0, socket: true });
  const tr = createSshTransport({ cli: stub.cli });
  await tr.reachability(CONFIG);
  const after1 = (await stub.argv()).filter(a => a === 'check').length;
  await tr.reachability(CONFIG);
  const after2 = (await stub.argv()).filter(a => a === 'check').length;
  assert.equal(after1, 1);
  assert.equal(after2, 2, 'a second call must really re-query, not answer from memory');
});

// PINS the dedicated master criterion 1 names, and the idempotence the fixture's
// own teardown depends on.
//
// THERE IS NO `-M`, DELIBERATELY, and it is measured. `ssh -G` on this client:
// `-o ControlMaster=yes` → `controlmaster true`; `-M` → `true`; but
// `-o ControlMaster=yes -M` (our option block precedes any appended flag) →
// `controlmaster ASK` — and `ask` cannot be answered under `BatchMode=yes`, so
// `connect` would hang or fail. One mechanism only, from the one builder.
test('connect starts ONE master with no doubled ControlMaster, and disconnect is idempotent', async (t) => {
  await withTmpdir(t);
  // A COLD START — `master: true` with nothing live yet — because that is the
  // only shape that still reaches the master start: against a live master
  // `connect` returns without spawning anything at all (the test above).
  const stub = await stubSsh(t, { master: true });
  const tr = createSshTransport({ cli: stub.cli });
  await tr.connect(CONFIG);

  const argv = await stub.argv();
  assert.ok(argv.includes('-N'), 'no remote command: this is a master, not an exec');
  assert.ok(argv.includes('-f'), 'backgrounded only AFTER authentication succeeds');
  assert.ok(argv.includes('ControlMaster=yes'));
  assert.ok(argv.some(a => a.startsWith('ControlPersist=')));
  assert.equal(argv.includes('-M'), false,
    '`-M` alongside `-o ControlMaster=yes` measures as `ask`, which BatchMode cannot answer');
  assert.equal(argv.filter(a => a.startsWith('ControlMaster=')).length, 3,
    'the pre-check that finds no master, the master start, then the -O check that proves it'
    + ' — one ControlMaster each, and the pre-check is what makes a second connect a no-op');
  assert.ok(argv.includes('check'), 'connect proves itself rather than trusting exit 0');

  // A connect whose master never came up must not report success.
  const dead = await stubSsh(t, {
    master: true, connectExit: 255, connectStderr: 'Permission denied (publickey).\n',
  });
  await assert.rejects(() => createSshTransport({ cli: dead.cli }).connect(CONFIG), /ssh/i);

  // DISCONNECT IS IDEMPOTENT ON EVERY COLD SHAPE THERE IS, and the four were
  // measured rather than reasoned about — the cold path is exactly where
  // fixture teardown and card 2026-0005's buttons must stay quiet, so a shape
  // that threw would make both flaky. All four differ only in the strerror
  // TAIL, which the guard never reads:
  //   directory absent          → `Control socket connect(<p>): No such file or directory`
  //   directory present, no sock→ the same
  //   ControlPath a regular file→ `Control socket connect(<p>): Connection refused`
  //   ControlPath a directory   → the same
  // (`-O exit` never dials, so none of this depends on the host being up.)
  for (const exitStderr of [
    'Control socket connect(/tmp/x/absent-dir/sock): No such file or directory\n',
    'Control socket connect(/tmp/x/sock-absent): No such file or directory\n',
    'Control socket connect(/tmp/x/regular): Connection refused\n',
    'Control socket connect(/tmp/x/isdir): Connection refused\n',
  ]) {
    const gone = await stubSsh(t, { exitExit: 255, exitStderr });
    await createSshTransport({ cli: gone.cli }).disconnect(CONFIG);
    assert.ok((await gone.argv()).includes('exit'), exitStderr);
  }
  // THE PREFIX IS THE CONTRACT, the four tails above are an enumeration. An
  // UNSEEN tail after the same prefix must still resolve, or a future OpenSSH
  // rewording of the tail would silently un-idempotent teardown; conversely the
  // negative below is what pins that the PREFIX is doing the work.
  const unseenTail = await stubSsh(t, {
    exitExit: 255, exitStderr: 'Control socket connect(/tmp/x/sock): Some future errno wording\n',
  });
  await createSshTransport({ cli: unseenTail.cli }).disconnect(CONFIG);

  // But a disconnect that failed for any OTHER reason is reported.
  const broken = await stubSsh(t, { exitExit: 255, exitStderr: 'something else entirely\n' });
  await assert.rejects(() => createSshTransport({ cli: broken.cli }).disconnect(CONFIG), /disconnect|something else/i);
});

// PINS IDEMPOTENCE — the property card 2026-0013 exists for. MEASURED against a
// real sshd first: a second `ControlMaster=yes` over a live ControlPath does NOT
// fail. ssh prints `ControlSocket … already exists, disabling multiplexing`,
// connects normally and EXITS 0, so the far side authenticates AGAIN and the
// backgrounded `ssh -N` owns no socket and is never reaped by us. The trailing
// `-O check` then inspects the ORIGINAL master and reports success.
//
// So the discriminator cannot be "did connect resolve": it is the argv. Exactly
// ONE master start may ever be issued for a target that already has one.
// The stub reproduces the degrade on its own, so a mutant that drops the
// pre-check reds here rather than passing quietly.
test('connect is IDEMPOTENT: a second call opens no second master', async (t) => {
  await withTmpdir(t);
  const stub = await stubSsh(t, { master: true });
  const tr = createSshTransport({ cli: stub.cli });

  const a = await tr.connect(CONFIG);
  const checksAfterFirst = (await stub.argv()).filter(x => x === 'check').length;

  const b = await tr.connect(CONFIG);
  const argv = await stub.argv();
  assert.equal(argv.filter(x => x === '-N').length, 1,
    'a second connect against a live master must start NO second master');
  assert.ok(argv.filter(x => x === 'check').length > checksAfterFirst,
    'and it must really re-ask the socket, not answer from memory');
  assert.equal(a.controlPath, controlPathFor(CONFIG));
  assert.equal(b.controlPath, a.controlPath, 'both calls report the same socket');
  assert.equal(typeof b.detail, 'string');
});

// PINS THE THIRD LEG of the same defect on its own, with no lifecycle model in
// the way: exit 0 plus a healthy `-O check` is NOT enough to report success,
// because the check is addressed at the PATH and answers for whatever master
// owns it. If ssh announced the degrade, this call did not open the master it
// is about to claim — and the redundant `ssh -N` it left behind is invisible to
// every other signal we have.
test('connect refuses to report success when ssh says it degraded to no multiplexing', async (t) => {
  await withTmpdir(t);
  // THE SCENARIO IS BUILT, NOT STIPULATED, and it is the surviving cross-process
  // race: the pre-check finds nothing, and by the time `-N` runs SOMEONE ELSE
  // owns the path. So this call sees the real leg-3 shape —
  //   ssh EXITS 0, a master IS live at the ControlPath, and the proving
  //   `-O check` therefore PASSES —
  // and must still refuse, because the master answering is not the one it
  // opened. `master: true` with a cold start plus a degrade wording on stderr
  // is exactly that: the stub creates the socket and marks a master live while
  // announcing the degrade. Delete the guard and this call reports success.
  const stub = await stubSsh(t, {
    master: true, connectExit: 0,
    // THE MEASURED BYTES, CRLF and all, so the guard is fed what ssh really
    // writes rather than a convenient LF. (It is line-anchored and JS treats
    // `\r` as a line terminator, so this is not what makes the match work — it
    // is what stops the suite from only ever proving the easy case.)
    connectStderr: 'ControlSocket /tmp/x/s already exists, disabling multiplexing\r\n',
  });
  const tr = createSshTransport({ cli: stub.cli });

  await assert.rejects(() => tr.connect(CONFIG),
    /disabling multiplexing|already exists/,
    'exit 0 and a passing -O check must not launder a master this call did not open');

  // THE OTHER HALF OF THE PREMISE, asserted rather than assumed: a master really
  // IS live at that path now, so the `-O check` this call declined to trust
  // would have said yes. Without that, the rejection above could be coming from
  // a failing check rather than from the degrade guard.
  assert.equal((await tr.reachability(CONFIG)).connected, true,
    'the premise: the check that connect refused to trust would have PASSED');
});

// PINS what a failed master open QUOTES. ssh's first stderr line is the wrong
// one to quote in two measured shapes: a first connect writes the known_hosts
// notice before an auth refusal, and a changed key opens with a row of `@`.
test('connect quotes the refusal past the known_hosts notice, and names a CHANGED key', async (t) => {
  await withTmpdir(t);
  const denied = await stubSsh(t, {
    master: true, connectExit: 255,
    connectStderr: `${KEY_RECORDED_LINE}me@box: Permission denied (publickey).\r\n`,
  });
  await assert.rejects(() => createSshTransport({ cli: denied.cli }).connect(CONFIG), (e) => {
    assert.match(e.message, /Permission denied/);
    assert.equal(/Permanently added/.test(e.message), false, 'the notice is not the failure');
    return true;
  });

  const changed = await stubSsh(t, { master: true, connectExit: 255, connectStderr: CHANGED_KEY_STDERR });
  await assert.rejects(() => createSshTransport({ cli: changed.cli }).connect(CONFIG), (e) => {
    assert.match(e.message, /CHANGED/);
    assert.match(e.message, /known_hosts/);
    assert.equal(/@@@/.test(e.message), false, 'a row of @ tells the operator nothing');
    return true;
  });
});

// PINS THE RULING on a ControlPath whose master is DEAD (SIGKILLed, or the box
// rebooted): ssh unlinks the socket on `-O exit` but not on death, so the file
// outlives its master. `connect` RECLAIMS it — unlinks and opens fresh.
//
// It is the only path out: `disconnect` deliberately reads every cold shape as
// "already disconnected" and never clears stray files
// (.wiki/gotchas/ssh-controlmaster-transport.md §9), so a refusal here would
// leave the remote permanently unconnectable with no in-product remedy. The
// path is ours and nothing else's — inside a 0700 directory `ensureControlDir`
// has just created or refused — and `-O check` has just proved nothing is
// listening on it.
test('connect RECLAIMS a stale ControlPath rather than degrading against it', async (t) => {
  await withTmpdir(t);
  const stub = await stubSsh(t, { master: true });
  // A socket file with NO live master behind it: exactly what a SIGKILLed
  // master leaves. The directory is made at the mode `ensureControlDir` demands
  // so the reclaim, not the guard, is what the test measures.
  await fs.mkdir(controlDir(), { recursive: true, mode: 0o700 });
  const cp = controlPathFor(CONFIG);
  // DISTINCTIVE BYTES, not an inode: this filesystem hands the just-freed inode
  // straight back, so an unlink-and-recreate can land on the SAME ino. Content
  // that could only have survived a degrade is a deterministic proof and needs
  // no clock.
  await fs.writeFile(cp, 'the-dead-masters-socket');
  assert.equal((await createSshTransport({ cli: stub.cli }).reachability(CONFIG)).connected, false,
    'the premise: a socket file with no master behind it reads as NOT connected');

  await createSshTransport({ cli: stub.cli }).connect(CONFIG);

  const argv = await stub.argv();
  assert.equal(argv.filter(x => x === '-N').length, 1, 'exactly one master start');
  assert.equal(await fs.readFile(cp, 'utf8'), '',
    'the dead socket must be replaced, not degraded against — the stale bytes are gone');
  await fs.stat(stub.marker);   // throws unless a LIVE master now stands behind the path
});

// PINS THE SHARPEST EDGE ON THE RECLAIM, and it is the one a plain
// "could it spawn" guard misses. Every non-zero `-O check` licenses the unlink
// at (b) — so a check that was KILLED BEFORE IT ANSWERED must never be read as
// one, or `connect` unlinks a LIVE master's socket and then re-authenticates,
// which is both legs of the defect this method exists to prevent.
//
// THIS IS THE TIMEOUT'S OWN PATH, asserted on the outcome rather than waited
// out. `runSsh` bounds every invocation by SIGKILLing the process group, and a
// child that dies by signal reports `code === null` — which `runSsh` collapses
// to `code: 1` for its other callers. So a timed-out check against a healthy
// master arrives at `connect` byte-identical to a clean "no master" unless the
// SIGNAL is read, and the stub reproduces that observable with `kill -9 $$`.
test('connect: a control-socket check KILLED before it answered is a throw, never a reclaim', async (t) => {
  await withTmpdir(t);
  await fs.mkdir(controlDir(), { recursive: true, mode: 0o700 });
  const cp = controlPathFor(CONFIG);
  const bytes = 'a LIVE master owns this socket';
  await fs.writeFile(cp, bytes);
  const stub = await stubSsh(t, { checkKilled: true });

  await assert.rejects(() => createSshTransport({ cli: stub.cli }).connect(CONFIG), (e) => {
    assert.match(e.message, /SIGKILL/, e.message);
    assert.match(e.message, /refusing to touch/, e.message);
    return true;
  });
  assert.equal(await fs.readFile(cp, 'utf8'), bytes,
    'the control socket must be EXACTLY as it was found — no unlink on a check that never answered');
  assert.equal((await stub.argv()).includes('-N'), false,
    'and nothing was spawned, so nothing re-authenticated');
});

// PINS: `runSsh`'s OWN timeout settles with a non-null `signal`. With null,
// `connect` reads the timed-out check as "no master" and unlinks a live master's
// socket. The stub hangs for real, so this takes the check's whole bound.
test('connect: a control-socket check that TIMES OUT is a throw, never a reclaim', async (t) => {
  const tmp = await withTmpdir(t);
  await fs.mkdir(controlDir(), { recursive: true, mode: 0o700 });
  const cp = controlPathFor(CONFIG);
  const bytes = 'a LIVE master owns this socket';
  await fs.writeFile(cp, bytes);
  const dir = await fs.mkdtemp(path.join(tmp, 'hang-'));
  const clientFile = path.join(dir, 'client.pid');
  const argvFile = path.join(dir, 'argv');
  const stub = path.join(dir, 'ssh');
  await fs.writeFile(stub, `#!/bin/sh
printf '%s\\n' "$@" >> ${shellQuote(argvFile)}
case "$*" in *'-O check'*) echo $$ > ${shellQuote(clientFile)}; exec sleep 20 ;; esac
`, { mode: 0o755 });
  t.after(async () => { safeKill(Number(await fs.readFile(clientFile, 'utf8').catch(() => 0))); });

  await assert.rejects(() => createSshTransport({ cli: [stub] }).connect(CONFIG), /refusing to touch/);
  assert.equal(await fs.readFile(cp, 'utf8'), bytes, 'the control socket is untouched');
  assert.equal((await fs.readFile(argvFile, 'utf8')).split('\n').includes('-N'), false,
    'and no master was started');
});

// PINS THE ONE LIMIT ON THAT RECLAIM. Any non-zero `-O check` counts as "no
// master", which is the same reading `reachability` gives the same command — but
// a check that could not RUN AT ALL is a different thing entirely: we do not
// know whether a master is live, and unlinking on that would orphan a healthy
// one. So it throws, naming the seam that fixes it, and leaves the path alone.
test('connect: a control-socket check that could not RUN is a throw, never a reclaim', async (t) => {
  await withTmpdir(t);
  await fs.mkdir(controlDir(), { recursive: true, mode: 0o700 });
  const cp = controlPathFor(CONFIG);
  await fs.writeFile(cp, '');

  await assert.rejects(() => createSshTransport({ cli: ['/definitely-not-ssh-xyz'] }).connect(CONFIG),
    /CODE_SYSTEM_SSH/, 'an unrunnable ssh must name the seam that overrides the invocation');
  await fs.stat(cp);   // throws if the file was unlinked — which it must not be
});

// PINS the relay's proof obligation, which is the whole reason `reap` may
// throw: from the caller's side a blind scan and a clean one are identical
// ("no kills, exit 0") and only one of them is a leak.
test('reap proves it ran, stays quiet when the host is gone, and carries no token itself', async (t) => {
  await withTmpdir(t);
  const handle = { pid: null, token: 'tok', remoteId: 'r1' };

  const good = await stubSsh(t, { execStdout: 'CCREAP ok 2 9\n' });
  await createSshTransport({ cli: good.cli }).reap(CONFIG, handle);
  const argv = await good.argv();
  assert.ok(argv.some(a => a.includes('CC_EXEC_TOKEN=tok')), 'the reap scans for this token');
  assert.equal(argv.some(a => a === 'CC_EXEC_TOKEN=tok'), false,
    'but never as an assignment in its OWN environment, or it would kill itself');
  assert.ok(argv.some(a => a.includes('/bin/sh')), 'the relay runs under a POSIX shell');

  // BLIND: the script ran and said it could see nothing.
  const blind = await stubSsh(t, { execStdout: 'CCREAP blind\n', execExit: 3 });
  await assert.rejects(() => createSshTransport({ cli: blind.cli }).reap(CONFIG, handle),
    /may have survived/);

  // SILENT: exit 0 with no CCREAP line at all — a shell that did nothing.
  const silent = await stubSsh(t, { execStdout: '', execExit: 0 });
  await assert.rejects(() => createSshTransport({ cli: silent.cli }).reap(CONFIG, handle),
    /may have survived/);

  // BENIGN: the host is not there, so its processes went with it. Recognised
  // through the SAME classifier the exec path uses, so the two cannot drift —
  // and crying wolf on every shutdown would train the warning away.
  const gone = await stubSsh(t, {
    execStdout: '', execExit: 255,
    execStderr: 'ssh: connect to host 172.17.0.99 port 22: No route to host\n',
  });
  await createSshTransport({ cli: gone.cli }).reap(CONFIG, handle);

  // …but OUR ACCESS failing is not benign: nothing was reaped and the host may
  // well still be running it.
  const denied = await stubSsh(t, {
    execStdout: '', execExit: 255,
    execStderr: 'root@box: Permission denied (publickey).\n',
  });
  await assert.rejects(() => createSshTransport({ cli: denied.cli }).reap(CONFIG, handle),
    /may have survived/);
});

// PINS: the relay's own bound holds when something else keeps the client's
// stderr open (an ssh master does), so `close` never fires: the failure is
// reported at the bound, not when the holder lets go.
test('reap reports a stuck relay while its stderr is still held', async (t) => {
  const tmp = await withTmpdir(t);
  const dir = await fs.mkdtemp(path.join(tmp, 'stuck-'));
  const pidFile = path.join(dir, 'pid');
  const clientFile = path.join(dir, 'client.pid');
  const stub = path.join(dir, 'ssh');
  await fs.writeFile(stub, `#!/bin/sh
echo $$ > ${shellQuote(clientFile)}
setsid sh -c 'echo $$ > "$1"; exec sleep 20' sh ${shellQuote(pidFile)} >/dev/null &
exec sleep 20
`, { mode: 0o755 });
  const pidIn = async (file) => Number(await fs.readFile(file, 'utf8').catch(() => 0));
  const holder = () => pidIn(pidFile);
  t.after(async () => { safeKill(await pidIn(clientFile)); safeKill(await holder()); });

  let failure = null;
  createSshTransport({ cli: [stub] }).reap(CONFIG, { pid: null, token: 'tok', remoteId: 'r1' })
    .catch((e) => { failure = e; });
  // Past the relay's own bound, well inside the holder's sleep.
  const deadline = Date.now() + 5_000;
  while (!failure && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
  assert.match(failure?.message ?? '', /could not be proved/);
  const pid = await holder();
  assert.ok(pid > 1);
  assert.doesNotThrow(() => process.kill(pid, 0), 'the holder was still alive');
});

// An `ssh` that runs `script` for whatever it is asked.
async function scriptedSsh(t, script) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-sshscript-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'ssh');
  await fs.writeFile(bin, `#!/bin/sh\ncat >/dev/null &\n${script}\n`, { mode: 0o755 });
  return createSshTransport({ cli: [bin] });
}
const reapOn = (tr, loginShell) => tr.reap(CONFIG, { pid: null, token: 'tok', remoteId: 'r1', loginShell })
  .then(n => n, e => e.message);

// PINS: a relay that ran out of time says that, and not whatever the far side happened to
// have written to stderr; one whose answer did arrive is believed, though its client is
// still there at the limit.
test('reap: a timeout names itself, and an answer that arrived before it counts', async (t) => {
  await withTmpdir(t);
  const [silent, answered] = await Promise.all([
    scriptedSsh(t, 'echo "/proc/7/environ: No such file or directory" >&2; exec sleep 20'),
    scriptedSsh(t, 'echo "CCREAP ok 3 4"; exec sleep 20'),
  ].map(async (tr) => reapOn(await tr, 'posix')));
  assert.match(silent, /no answer within \d+ ms/);
  assert.doesNotMatch(silent, /No such file/);
  assert.equal(answered, 3);
});

// PINS: only a host known to be Windows gets the long limit. A slow answer is a failure
// anywhere else, as shutdown leaves no time for it.
test('reap: a Windows host gets longer to answer than any other', async (t) => {
  await withTmpdir(t);
  const tr = await scriptedSsh(t, 'sleep 1.7; echo "CCREAP ok 1 4"');
  const [posix, unset, cmd, gitBash] = await Promise.all(['posix', undefined, 'cmd', 'git-bash'].map(s => reapOn(tr, s)));
  assert.match(posix, /no answer within/);
  assert.match(unset, /no answer within/);
  assert.deepEqual([cmd, gitBash], [1, 1]);
});

// PINS what a Windows host is asked to do: its own script, whichever shell answers there,
// built from the handle's own `anyProgram`, `sid` and age. A flag or a start time lost on
// the way would leave native programs running, or put nothing or everything in doubt.
test('reap: a Windows host is sent its own script, with what the handle says', async (t) => {
  const dir = await withTmpdir(t);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const sent = path.join(dir, 'sent');
  const tr = await scriptedSsh(t, `for a; do last=$a; done; { printf '%s' "$last"; cat; } > '${sent}'; echo 'CCREAP ok 2 3'`);
  const scriptFor = async (handle) => {
    assert.equal(await tr.reap(CONFIG, handle), 2);
    const text = await fs.readFile(sent, 'utf8');
    const words = text.slice(text.indexOf(" '/bin/bash' '-c' ")).replace(/( #\w+|\n\}\n)$/, '');
    const [shell, flag, script, ...more] = shellTokens(words);
    assert.deepEqual([shell, flag, more], ['/bin/bash', '-c', []]);
    return script;
  };
  const ageOf = (script) => Number(/^since=.*\*10-(\d+)\)\)/m.exec(script)[1]);
  for (const loginShell of ['git-bash', 'cmd']) {
    const base = { pid: null, token: 'tok', remoteId: 'r1', loginShell, startedAt: now };
    const youngest = ageOf(await scriptFor(base));
    assert.ok(youngest > 0, 'never younger than the command, as the reap takes time to arrive');
    for (const over of [{}, { anyProgram: true }, { sid: '77' }]) {
      const handle = { ...base, ...over, startedAt: now - 3_600_000 };
      assert.equal(await scriptFor(handle), buildWindowsReapScript(handle, { ageMs: youngest + 3_600_000 }),
        `${loginShell} ${JSON.stringify(over)}`);
    }
  }
});

// PINS that a Windows host's answer with a doubt in it is a failed reap, which says how
// many it ended, what is in doubt, and that something may be left. `ok` is the control.
test('reap: every doubt in a Windows host\'s answer fails it, by name', async (t) => {
  await withTmpdir(t);
  const answer = async (line) => reapOn(await scriptedSsh(t, `echo '${line}'`), 'git-bash');
  assert.equal(await answer('CCREAP ok 2 5'), 2);
  await Promise.all([
    ['unread=41,42', [/could not be checked: 41, 42\b/]],
    ['skipped=7', [/\b7 more processes were not checked/]],
    ['native=none', [/native Windows programs could not be looked for/]],
    ['left=3', [/\b3 native Windows programs could not be ended/]],
    ['unread=41 skipped=7 left=3', [/checked: 41\b/, /\b7 more/, /\b3 native/]],
  ].map(async ([why, says]) => {
    const failed = await answer(`CCREAP partial 2 5 ${why}`);
    assert.equal(typeof failed, 'string', `${why}: it must reject`);
    for (const say of [/ended 2\b/, /may have survived/, ...says]) assert.match(failed, say, why);
  }));
});

// ── U18: where the control directory is created, and where it is NOT ──

// PINS A DESIGN CONSTRAINT THAT WAS MEASURED, and the measurement contradicts
// the obvious reading of ssh_config(5)'s "will fall back to connecting normally
// if the control socket does not exist". That sentence is about a missing
// SOCKET. With the control DIRECTORY missing, `ControlMaster=auto` must still
// BIND one, and the bind fails. Four measurements, two of them controls:
//
//   ControlMaster=auto, dir absent          → exit 255, `unix_listener: cannot bind to path …`
//   ControlMaster=no,   dir absent          → exit 0, the command runs, nothing created
//   ControlMaster=no,   master live, 5 execs→ 0 further authentications, socket inode unchanged
//   ControlPath=none,   5 execs (control)   → 5 authentications
//
// So EVERY OPERATION CARRIES `ControlMaster=no`: it multiplexes onto a master
// when one exists and connects normally when none does, and it never needs a
// directory. That is what lets `spawnPlan` stay pure and the factory stay
// I/O-free while a first `exec` against a fresh remote still works — an
// `auto` mutant would need the directory that nothing on the pure exec path may
// create, and would exit 255 instead.
test('no operation carries ControlMaster=auto, and none needs the control directory', async (t) => {
  const dir = await withTmpdir(t);
  process.env.TMPDIR = dir;
  const expected = controlDir();
  const stub = await stubSsh(t, { checkExit: 0, socket: true });
  const tr = createSshTransport({ cli: stub.cli });

  // The factory does no I/O at all: nothing has been created by constructing it.
  await assert.rejects(() => fs.stat(expected), /ENOENT/, 'the factory must not touch the disk');

  // Nor does spawnPlan, however many plans are built.
  for (let i = 0; i < 5; i++) tr.spawnPlan(CONFIG, req());
  await assert.rejects(() => fs.stat(expected), /ENOENT/,
    'spawnPlan must stay pure — the handshake and the plan are I/O-free');

  // And no operation asks to become a master except `connect`.
  for (const over of [{}, { env: { A: '1' } }, { shell: 'x', argv: null }]) {
    const args = tr.spawnPlan(CONFIG, req(over)).args;
    assert.ok(args.includes('ControlMaster=no'), JSON.stringify(over));
    assert.equal(args.includes('ControlMaster=auto'), false,
      '`auto` would have to bind a socket, in a directory nothing pure may create');
    assert.equal(args.includes('ControlMaster=yes'), false);
  }
  await createSshTransport({ cli: stub.cli }).reachability(CONFIG);
  await createSshTransport({ cli: stub.cli }).reap(CONFIG, { pid: null, token: 'tok', remoteId: 'r1' });
  const argv = await stub.argv();
  assert.equal(argv.includes('ControlMaster=auto'), false, 'nor reachability, nor reap');
  assert.equal(argv.includes('ControlMaster=yes'), false);
  // reachability answered without the directory existing, which is the point.
  await assert.rejects(() => fs.stat(expected), /ENOENT/);
});

// PINS where the I/O actually lives: `connect` is the ONE operation that binds
// a socket, so it is the one that creates the directory — and being async it is
// allowed the I/O `spawnPlan` and the factory are not. A mutant that moved this
// into the factory reds the test above; one that dropped it entirely reds here.
test('connect creates the control directory, at 0700 and owned by us', async (t) => {
  const dir = await withTmpdir(t);
  process.env.TMPDIR = dir;
  const expected = controlDir();
  const stub = await stubSsh(t, { connectExit: 0, checkExit: 0, socket: true });

  await createSshTransport({ cli: stub.cli }).connect(CONFIG);
  const st = await fs.stat(expected);
  assert.ok(st.isDirectory());
  assert.equal(st.mode & 0o7777, 0o700, 'ssh_config(5) requires it not be group/world accessible');
  assert.equal(st.uid, process.getuid());
});

// PINS that a control directory we cannot trust is REFUSED rather than reused —
// and not repaired either. /tmp is world-writable, so a directory at our path
// owned by someone else, or group/world accessible, could let another local user
// pre-create a socket at our (derivable) ControlPath and attach OUR commands to
// THEIR master. chmod-ing it would paper over exactly that, so an existing
// directory with the wrong mode is a refusal naming the mode it found.
test('connect refuses a control directory that is group- or world-accessible', async (t) => {
  const dir = await withTmpdir(t);
  process.env.TMPDIR = dir;
  const target = controlDir();
  await fs.mkdir(target, { recursive: true });
  await fs.chmod(target, 0o777);
  const stub = await stubSsh(t, { connectExit: 0, checkExit: 0, socket: true });

  await assert.rejects(() => createSshTransport({ cli: stub.cli }).connect(CONFIG), (e) => {
    assert.match(e.message, /0777/, e.message);
    assert.match(e.message, new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    return true;
  });
  // Refused, NOT repaired: the mode we found is still the mode on disk.
  assert.equal((await fs.stat(target)).mode & 0o7777, 0o777,
    'a suspicious directory must not be silently chmod-ed into acceptability');
  assert.deepEqual(await stub.argv(), [], 'and no ssh was invoked at all');
});

// ── the live suite's skip gate, tested WITHOUT docker and WITHOUT ssh ──

// The DOCKER half of this gate is `dockerFixture.mjs`'s, and its four
// properties — a daemon probe rather than a `which`, the candidate
// composition, the fall-through, and the per-override memo — are already owned
// by tests/dockerkind.test.mjs. Re-asserting them here would be a second home
// for one claim, so what these tests pin is the part that is NEW: the ssh
// client probe, and the COMPOSITION of the two halves.

/** A stub `ssh -V`-alike: a real executable, so the real spawn path is tested. */
async function stubClient(t, { exitCode = 0, stdout = '', stderr = '' } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-sshclient-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'ssh');
  await fs.writeFile(bin, [
    '#!/bin/sh',
    stdout ? `printf '%b' ${JSON.stringify(stdout)}` : ':',
    stderr ? `printf '%b' ${JSON.stringify(stderr)} >&2` : ':',
    `exit ${exitCode}`,
  ].join('\n'));
  await fs.chmod(bin, 0o755);
  return [bin];
}

// PINS a gate bug that would reject every working host. `ssh -V` writes its
// banner to STDERR and exits 0 — measured on OpenSSH_10.0p2 — so a probe
// reading stdout only, or one requiring stdout to be non-empty, skips the whole
// live suite on a machine that has a perfectly good client.
test('the live-ssh gate accepts a client that prints its version on STDERR', async (t) => {
  const { probeSshClient } = await import('./sshFixture.mjs');

  assert.equal(await probeSshClient(['/definitely-not-ssh-xyz']), null, 'a client that does not exist');

  const broken = await stubClient(t, { exitCode: 1, stderr: 'ssh: illegal option\n' });
  assert.equal(await probeSshClient(broken), null, 'installed but unrunnable');

  // The real shape: banner on stderr, nothing on stdout, exit 0.
  const real = await stubClient(t, { stderr: 'OpenSSH_10.0p2 Debian-7+deb13u4, OpenSSL 3.5.6 7 Apr 2026\n' });
  const found = await probeSshClient(real);
  assert.ok(found, 'a client whose banner is on stderr must be ACCEPTED, not skipped');
  assert.match(found.version, /^OpenSSH_10\.0p2/);

  // And a gate that is simply "always skip" would make every live test vacuous.
  assert.notEqual(await probeSshClient(real), null);
});

// PINS THE COMPOSITION. Either half missing must SKIP; only both answering may
// run. A mutant that ignores the ssh half runs the whole live suite on a host
// with no ssh client and fails every test with a spawn error instead of
// skipping; one that ignores the docker half does the same with no daemon.
test('the live-ssh gate needs BOTH a daemon and a client, and says so when it skips', async () => {
  const { sshGate, SKIP_REASON } = await import('./sshFixture.mjs');
  const daemon = async () => ({ cli: ['docker'], serverVersion: '29.7.2' });
  const client = async () => ({ cli: ['ssh'], version: 'OpenSSH_10.0p2' });
  const none = async () => null;

  assert.equal(await sshGate({ docker: none, ssh: client }), null, 'no daemon → skip');
  assert.equal(await sshGate({ docker: daemon, ssh: none }), null, 'no ssh client → skip');
  const both = await sshGate({ docker: daemon, ssh: client });
  assert.ok(both, 'both present → run');
  assert.deepEqual(both, {
    cli: ['docker'], serverVersion: '29.7.2', ssh: ['ssh'], sshVersion: 'OpenSSH_10.0p2',
  });

  // LOUD: the skip names what was tried and the override that fixes it.
  assert.match(SKIP_REASON, /CODE_SYSTEM_DOCKER/);
  assert.match(SKIP_REASON, /sudo -n docker/);
  assert.match(SKIP_REASON, /ssh -V/);
  // …and is explicit that CODE_SYSTEM_SSH is NOT the gate, so nobody sets it
  // expecting the live tests to start running.
  assert.match(SKIP_REASON, /CODE_SYSTEM_SSH/);
});

// ── terminals: ptyPlan ───────────────────────────────────────────────

const PTY_REQ = {
  command: ['/bin/sh', '-c', 'TRAMPOLINE', 'sh', 'nonce', '/w'], token: 'tok', remoteId: 'r1', loginShell: 'posix',
};

// PINS the terminal's ssh argv: `-tt` in place of `-T` (a tty forced even with
// no local one); `LogLevel=ERROR`, without which ssh writes "Connection to …
// closed." INTO the terminal at exit (measured, mux and direct); escape char
// `none`, without which `\n~.` in a paste disconnects; and the remote as ONE
// element in which the plumbing rides `env` ahead of the trampoline — on the
// trampoline itself, so the reap finds it, and never in the client's own env.
test('ptyPlan: -tt not -T, LogLevel=ERROR, no escape char, plumbing on the trampoline, one remote element', async (t) => {
  await withTmpdir(t);
  const p = transport().ptyPlan(CONFIG, PTY_REQ);
  assert.equal(p.file, 'ssh');
  assert.equal(p.args[0], '-tt');
  assert.equal(p.args.includes('-T'), false);
  assert.ok(runIndex(p.args, ['-o', 'LogLevel=ERROR']) !== -1);
  assert.ok(runIndex(p.args, ['-e', 'none']) !== -1);
  assert.ok(runIndex(p.args, ['-o', 'ControlMaster=no']) !== -1, 'it multiplexes when a master exists');
  assert.deepEqual(p.args.slice(-3), ['--', DEST,
    ` ${['/usr/bin/env', '--', 'CC_REMOTE=r1', 'CC_EXEC_TOKEN=tok', ...PTY_REQ.command].map(shellQuote).join(' ')}`]);
  assert.equal(p.env, undefined, 'no credential, no client env of its own');
  const pw = transport().ptyPlan({ ...CONFIG, password: 'pw' }, PTY_REQ);
  assert.equal(pw.env?.CODE_SYSTEM_SSH_PASSWORD, 'pw', 'a password remote still carries it in the client env');
});

// PINS THE WIRE STRING of a terminal, whole, for a host known not to be Windows and
// for one with no stored fact: a deliberate change of it changes these values, and
// nothing else may. Neither has anything typed into it but the environment.
test('ptyPlan: a Linux host, and one not checked yet, are sent exactly this string and nothing more', async (t) => {
  await withTmpdir(t);
  const command = ptyTrampolineArgv({ nonce: 'n', cwd: '/w', cols: 80, rows: 24, mode: 'child', blobBytes: 3, argv: ['x'] });
  for (const [loginShell, sum] of [
    ['posix', '6c40b45034de2c7a1a45f0294598f7c03b905b25308dc0dd4bd65cbb238d4e55'],
    [undefined, '547047bd832ccb0dd3ee4fa7202a13c57b43ff7e1dfd8d4d461d1a0873b27317'],
  ]) {
    const p = transport().ptyPlan(CONFIG, { command, nonce: 'n', token: 'tok', remoteId: 'r1', loginShell });
    assert.equal(createHash('sha256').update(p.args.at(-1)).digest('hex'), sum, String(loginShell));
    assert.equal(p.typed, undefined, String(loginShell));
  }
});

test('ptyMode is child and the resize relay is on: a far signal reads 255 under exec, and the mux loses resizes', () => {
  assert.equal(transport().ptyMode, 'child');
  assert.equal(transport().ptyResizeRelay, true);
});

// EVERY NON-TERMINAL INVOCATION KEEPS `-T`: a tty's CR translation corrupts
// fileops' header parse, and an operator's `RequestTTY force` would otherwise
// give one.
test('spawnPlan, reap, connect, disconnect and the check keep -T; only ptyPlan says -tt', async (t) => {
  await withTmpdir(t);
  assert.equal(plan().args[0], '-T');
  assert.equal(sshBaseArgs('/cp', { master: 'no', config: CONFIG })[0], '-T');
  assert.equal(sshBaseArgs('/cp', { master: 'yes', config: CONFIG })[0], '-T');
  assert.equal(sshBaseArgs('/cp', { master: 'no', config: CONFIG, tty: true })[0], '-tt');
  const stub = await stubSsh(t, {});
  const tr = createSshTransport({ cli: stub.cli });
  await tr.reap(CONFIG, { token: 'tok', sid: '7', remoteId: 'r1' }).catch(() => {});
  await tr.disconnect(CONFIG).catch(() => {});
  await tr.reachability(CONFIG).catch(() => {});
  const argv = await stub.argv();
  assert.equal(argv.filter(a => a === '-T').length, 3, 'one -T per invocation');
  assert.equal(argv.includes('-tt'), false);
});

// THE QUOTING SURFACE. ssh hands the far login shell ONE string, so every argv
// word and overlay value must come out of that shell's single tokenization
// byte-exact. Re-parsed here by a real /bin/sh with a printer in the
// trampoline's place.
test('ptyPlan: the remote string hands the far side every word byte-exact', async (t) => {
  await withTmpdir(t);
  const values = ['a file with spaces', 'two\nlines', 'hello — héllo', "it's", '$HOME', '*', 'A=b c'];
  const p = transport().ptyPlan(CONFIG, { ...PTY_REQ, command: ['/usr/bin/printf', '%s\\0', ...values] });
  const r = spawnSync('/bin/sh', ['-c', p.args.at(-1)], { cwd: os.tmpdir(), env: { PATH: '/usr/bin:/bin', HOME: '/nowhere' } });
  assert.equal(r.status, 0, String(r.stderr));
  assert.deepEqual(r.stdout.toString('utf8').split('\0').slice(0, -1), values);
  assert.notEqual(p.args.at(-1)[0], "'", 'the remote string never begins with a single quote');
});

// `PermitTTY no` on a DIRECT connection: ssh refuses the tty itself, exit 255,
// and never runs the command (measured, OpenSSH 10). Through a multiplexed
// master it runs it tty-less instead, which the trampoline answers.
test('classifyFailure: a refused pty request is EPTY', () => {
  const v = transport().classifyFailure(CONFIG,
    { code: 255, stdout: '', stderr: 'PTY allocation request failed on channel 0\n' });
  assert.equal(v?.code, 'EPTY');
  assert.equal(transport().classifyFailure(CONFIG,
    { code: 255, stdout: 'x', stderr: 'PTY allocation request failed on channel 0\n' }), null, 'a command\'s own output disowns it');
});

// PINS what a terminal that ended before anything of ours spoke is answered with, on a
// host that may be Windows: by words anywhere in what came last, whatever the exit
// code, because no command of a caller's has run. Without `terminal` the same bytes
// are a command's own.
test('classifyFailure: a terminal that never started is named by what came last, and only a terminal', () => {
  const title = '\x1b[2J\x1b]0;C:\\WINDOWS\\system32\\conhost.exe\x07';
  const full = 'mux_client_request_session: session request failed: Session open refused by peer\n';
  const denied = `${DEST}: Permission denied (publickey,password).`;
  for (const [code, stderrTail, message] of [
    [0, `${title}'eval$IFS$1' is not recognized\ncode-system: Git Bash was not found\n`, /Git Bash was not found on this Windows host/],
    [0, `${title}code-system: this login shell is cmd.exe\n`, /me@box.*cmd\.exe.*Nothing was run/],
    [0, `${title}ParserError\n`, /me@box.*Windows host.*not the one.*Nothing was run.*Disconnect and Connect/],
    [255, `${full}${denied}\n`, /me@box.*no room for another session.*Permission denied \(publickey,password\)\.$/],
  ]) {
    const res = { code, stdout: '', stderr: stderrTail, stderrTail };
    const v = transport().classifyFailure(CONFIG, { ...res, terminal: true });
    assert.equal(v?.code, 'EUNKNOWN', stderrTail);
    assert.match(v.message, message);
    assert.equal(transport().classifyFailure(CONFIG, res), null, 'a command that printed it keeps its own result');
  }
  // The refused session is a failure only when the login that followed failed too.
  assert.equal(transport().classifyFailure(CONFIG, { code: 0, stderr: '', stderrTail: full, terminal: true }), null);
  // Any other end of a terminal is read as before.
  const down = { code: 255, stdout: '', stderr: 'ssh: connect to host box port 22: Connection refused\n' };
  assert.deepEqual(transport().classifyFailure(CONFIG, { ...down, stderrTail: down.stderr, terminal: true }),
    transport().classifyFailure(CONFIG, down));
});

// ── the remote string never begins with a single quote ───────────────

// What a POSIX shell makes of the exact wire string, without running it: the
// words, NUL-split, as the far login shell would hand them to the command.
function shellTokens(remote) {
  const r = spawnSync('/bin/sh', ['-c', `set -- ${remote}; printf "%s\\0" "$@"`],
    { env: { PATH: '/usr/bin:/bin' } });
  assert.equal(r.status, 0, String(r.stderr));
  return r.stdout.toString('utf8').split('\0').slice(0, -1);
}

// A stub `ssh` that appends its LAST argument (the remote string), NUL-ended,
// to a file and prints nothing.
async function captureSsh(t, { out = '' } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-sshcap-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'last.bin');
  const bin = path.join(dir, 'ssh');
  await fs.writeFile(bin, [
    '#!/bin/sh',
    'for a; do last=$a; done',
    `printf '%s\\0' "$last" >> '${log}'`,
    `printf '%s' '${out}'`,
    '',
  ].join('\n'), { mode: 0o755 });
  const captured = async () => {
    const raw = await fs.readFile(log, 'utf8').catch(() => '');
    return raw.split('\0').slice(0, -1);
  };
  return { cli: [bin], captured };
}

// PINS the leading-character invariant on every builder and request shape: a
// remote command beginning with `'` has its arguments dropped by Win32-OpenSSH
// with Git Bash as DefaultShell.
test('ssh remote command: never begins with a single quote, on every builder', async (t) => {
  await withTmpdir(t);
  const shapes = [
    req(),
    req({ argv: null, shell: 'echo hi' }),
    req({ env: { PATH: '/p' } }),
    req({ remoteId: null }),
    req({ cwd: '/' }),
    req({ cwd: 'rel' }),
    req({ cwd: '' }),
    req({ argv: ['', 'x'] }),
    req({ argv: ['-x'] }),
    req({ argv: ['/bin/sh', '-c', 'true'], shell: null, cwd: '/', env: null, stdinMode: 'pipe' }),
    req({ argv: ['/bin/sh', '-c', 'true'], shell: null, cwd: '/', env: null, stdinMode: 'ignore' }),
  ];
  for (const r of shapes) {
    const remote = remoteOf(plan(r));
    assert.notEqual(remote[0], "'", `spawnPlan ${JSON.stringify(r)}`);
  }
  for (const remoteId of ['r1', null]) {
    const remote = remoteOf(transport().ptyPlan(CONFIG, { ...PTY_REQ, remoteId }));
    assert.notEqual(remote[0], "'", `ptyPlan remoteId=${remoteId}`);
  }
});

// PINS the invariant AND the POSIX round trip on the reap path, which no plan
// exposes: the captured string splits back to exactly shell, -c, script.
test('reap: its remote command does not begin with a single quote and round-trips', async (t) => {
  await withTmpdir(t);
  for (const handle of [{ token: 'tok', remoteId: 'r1', loginShell: 'posix' }, { token: 'tok', remoteId: 'r1', sid: '7', loginShell: 'posix' }]) {
    const stub = await captureSsh(t, { out: 'CCREAP ok 0 1\n' });
    await createSshTransport({ cli: stub.cli }).reap(CONFIG, handle);
    const [s] = await stub.captured();
    assert.notEqual(s[0], "'");
    assert.deepEqual(shellTokens(s), ['/bin/sh', '-c', reapScriptFor(handle)]);
  }
});

// PINS that file ops and the baseline probe reach ssh through spawnPlan (via
// run.mjs) and so inherit the invariant, with the words they intend.
test('file ops and the baseline probe reach ssh through the same builder', async (t) => {
  await withTmpdir(t);
  const stub = await captureSsh(t);
  const tr = createSshTransport({ cli: stub.cli });
  await probeBaseline(tr, { remoteId: 'r1', config: CONFIG }, null);
  const run = makeRunner(tr, CONFIG, 'r1', { loginShell: 'posix' });
  await readFileOp(run, { path: '/x' }).catch(() => {});
  await writeFileOp(run, { path: '/x', data: Buffer.from('hi') }).catch(() => {});
  const all = await stub.captured();
  assert.equal(all.length, 3, 'one ssh invocation per op');
  const head = ['/bin/sh', '-c', RUN_SCRIPT, 'sh'];
  all.forEach((s, i) => {
    assert.notEqual(s[0], "'");
    // The probe always asks as if nothing were known, behind the cmd.exe guard.
    const w = shellTokens(i === 0 ? s.slice(s.indexOf('\n') + 1) : s);
    assert.deepEqual(w.slice(0, 4), head);
    assert.deepEqual(w.slice(5, 8), ['/', '--', 'CC_REMOTE=r1']);
    assert.match(w[8], /^CC_EXEC_TOKEN=./);
    // The command can read its token, and must not be able to print a mark with it.
    assert.ok(w[4].length > 0 && !w[8].includes(w[4]));
    assert.deepEqual(w.slice(9, 11), ['/bin/sh', '-c']);
    if (i === 0) assert.equal(w[11], PROBE_SCRIPT);
  });
  assert.equal(new Set(all.map((s, i) => shellTokens(i === 0 ? s.slice(s.indexOf('\n') + 1) : s)[4])).size, 3, 'a nonce per op');
});

// PINS quoting safety on the exec path: hostile argv survives the real
// trampoline and `env` byte-exact, and the string splits to the intended words.
test('spawnPlan: arbitrary argv round-trips byte-exact through a real POSIX shell', async (t) => {
  await withTmpdir(t);
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-sshcwd-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const values = ['a file with spaces', 'two\nlines', 'hello — héllo', "it's", '$HOME', '*', 'A=b c', '-n', ''];
  const argv = ['/usr/bin/printf', '%s\\0', ...values];
  const remote = remoteOf(plan({ argv, cwd }));
  assert.notEqual(remote[0], "'");
  assert.deepEqual(shellTokens(remote),
    ['/bin/sh', '-c', RUN_SCRIPT, 'sh', 'ab12', cwd, '--', 'CC_REMOTE=r1', 'CC_EXEC_TOKEN=tok', ...argv]);
  const r = unmarked(spawnSync('/bin/sh', ['-c', remote], { cwd, env: { PATH: '/usr/bin:/bin' } }), 'ab12');
  assert.equal(r.status, 0, String(r.stderr));
  assert.deepEqual(r.stdout.toString('utf8').split('\0').slice(0, -1), values);
});

// PINS that a host known not to be Windows is dialled as if Windows did not exist,
// whatever the length, and that a short command to any POSIX login shell never
// takes the way round the limit: it is the same bytes behind the guard line.
test('spawnPlan: a long command to a host known not to be Windows is the plain argv, with no stdinHead', async (t) => {
  await withTmpdir(t);
  const argv = ['/bin/echo', 'x'.repeat(50_000)];
  const p = plan({ argv, loginShell: 'posix' });
  assert.equal(remoteOf(p), runWire('/w', ['--', 'CC_REMOTE=r1', 'CC_EXEC_TOKEN=tok', ...argv]));
  assert.equal(p.stdinHead, undefined);
  for (const loginShell of ['git-bash', undefined]) {
    const guarded = plan({ loginShell });
    assert.equal(guarded.stdinHead, undefined);
    const [guard, ...rest] = remoteOf(guarded).split('\n');
    assert.match(guard, /^set "code_system"/);
    assert.equal(rest.join('\n'), remoteOf(plan()), `loginShell ${loginShell}`);
  }
});

// ── the held-open channel: channelPlan ───────────────────────────────

const channelPlan = (config = CONFIG, ctx = { remoteId: 'r1' }, env) =>
  createSshTransport({ cli: ['ssh', '-F', '/cfg'], ...(env ? { env } : {}) }).channelPlan(config, { loginShell: 'posix', ...ctx });

// The channel's remote command: the trampoline at `/`, then the held shell.
const heldShell = (...assignments) => wire('/', ['--', ...assignments, '/bin/sh']);

// PINS the whole channel argv: a connection of its own (never a session on the
// master), no tty, one remote element that starts with a space, CC_REMOTE and no
// per-op token, and nothing per-op that would split the pool's buckets.
test('channelPlan: the whole argv, its own connection, CC_REMOTE and no token', () => {
  const p = channelPlan();
  assert.equal(p.file, 'ssh');
  assert.deepEqual(p.args, [
    '-F', '/cfg', '-T',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=5',
    '-o', 'ControlPath=none',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPersist=600',
    '--', DEST, heldShell('CC_REMOTE=r1'),
  ]);
  assert.equal(p.env, undefined);
  assert.equal(p.probeIdle, true);
  assert.equal(p.serialOpen, true);
  assert.ok(Number.isInteger(p.maxPayloadBytes) && p.maxPayloadBytes > 0);
  assert.equal(channelPlan(CONFIG, { remoteId: null }).args.at(-1), heldShell(), 'unrouted');
  assert.equal(JSON.stringify(p).includes('CC_EXEC_TOKEN'), false);
});

// PINS that each credential reaches a channel as it reaches every other
// invocation, and that a password is only ever in the client's environment.
test('channelPlan: password, key and port remotes', () => {
  const env = { PATH: '/usr/bin' };
  const pw = channelPlan({ ...CONFIG, password: 'pw with $x' }, { remoteId: 'r1' }, env);
  assert.equal(pw.env.CODE_SYSTEM_SSH_PASSWORD, 'pw with $x');
  assert.equal(pw.env.SSH_ASKPASS_REQUIRE, 'force');
  assert.ok(pw.args.includes('BatchMode=no'));
  assert.ok(pw.args.includes('NumberOfPasswordPrompts=1'));
  assert.equal(JSON.stringify(pw.args).includes('pw with'), false);
  const key = channelPlan({ ...CONFIG, identityFile: '/k/id' });
  assert.ok(runIndex(key.args, ['-i', '/k/id']) !== -1);
  assert.ok(key.args.includes('IdentitiesOnly=yes'));
  const port = channelPlan({ ...CONFIG, port: 2222 });
  assert.ok(runIndex(port.args, ['-p', '2222']) !== -1);
});

// PINS what the far login shell makes of the remote string: the held shell
// starts at `/`, knows its remote, and reads commands from its stdin.
test('channelPlan: the remote string, through a real shell, holds a shell at / that knows its remote', () => {
  const run = spawnSync('/bin/sh', ['-c', channelPlan().args.at(-1)],
    { input: 'pwd; printf "%s\\n" "$CC_REMOTE"\n', encoding: 'utf8', cwd: os.tmpdir() });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '/\nr1\n');
});

// PINS what a refused login is held for: the account and how it is dialled,
// never the remote's id, and no password in clear.
test('channelPlan: login names the account and credential, not the card', () => {
  const of = (over = {}, remoteId = 'r1') => channelPlan({ ...CONFIG, ...over }, { remoteId }, {}).login;
  assert.equal(of(), of({}, 'another'));
  const others = [{ host: 'other' }, { user: 'other' }, { port: 2222 }, { identityFile: '/k/id' }, { password: 'one' }, { password: 'two' }];
  assert.equal(new Set([of(), ...others.map(o => of(o))]).size, others.length + 1);
  assert.doesNotMatch(of({ password: 'hunter2' }), /hunter2/);
});
