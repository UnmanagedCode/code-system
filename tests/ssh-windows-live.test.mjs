// A REAL WINDOWS HOST (Win32-OpenSSH with Git for Windows), whichever login shell it
// has.
//
// Runs only when CODE_SYSTEM_WINDOWS_SSH names one:
//
//   CODE_SYSTEM_WINDOWS_SSH='{"host":"…","user":"…","identityFile":"/abs/key","expect":"cmd"}'
//
// `expect` is what the host is set up as, and the run fails when the probe finds
// anything else: `cmd` (no DefaultShell value, Git Bash installed), `git-bash`
// (DefaultShell is Git's bash.exe) or `none` (no DefaultShell value and no Git Bash
// this user can reach, which is only asked how it is refused).
//
// GIVE IT A PRIVATE, SHORT TMPDIR, e.g. TMPDIR=$(mktemp -d /tmp/w.XXXX). The
// ControlPath is made from TMPDIR and the connection's identity, so otherwise this
// shares the connection of a live remote with the same host, user and key, and
// closes it.
//
// Every check compares bytes or a checksum taken on the far side: that host can
// report exit 0 for a command that never finished. Logins go one at a time.
//
// It writes only inside a folder of its own under `cc-ssh-baseline/` in the
// login directory, and removes it. What it leaves there is read back through a login
// of its own.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, promises as fs, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeBaseline } from '../src/baseline.mjs';
import { shortRead, shortWrite } from '../src/launcher/fileforms.mjs';
import { readFileOp, shellQuote, writeFileOp } from '../src/launcher/fileops.mjs';
import { ChannelPool } from '../src/launcher/channel.mjs';
import { createSshTransport } from '../src/launcher/kinds/ssh.mjs';
import { buildWindowsReapScript, readWindowsReap } from '../src/launcher/kinds/winreap.mjs';
import { makeRunner } from '../src/launcher/run.mjs';
import { readDirsArgv } from './ccReadDirs.mjs';
import { settle, tempDir } from './dockerFixture.mjs';
import { HOSTILE, batches, randomWords, tracingWords } from './hostileWords.mjs';
import { Launcher, record, safeKill, tempStore, writeRecord } from './helpers.mjs';
import { framesOf, outOf, until } from './ptyLiveRows.mjs';

const ENV = 'CODE_SYSTEM_WINDOWS_SSH';
const raw = process.env[ENV]?.trim();
const SKIP = raw ? false
  : `needs a Windows host: set ${ENV} to {"host","user","identityFile","expect"} as JSON`;
const { expect: EXPECT, ...CONFIG } = raw ? JSON.parse(raw) : {};
if (raw && !['cmd', 'git-bash', 'none'].includes(EXPECT)) {
  throw new Error(`${ENV} needs "expect": "cmd", "git-bash" or "none" (got ${JSON.stringify(EXPECT)})`);
}

const sha = (b) => createHash('sha256').update(b).digest('hex');
const GROUPS = batches(HOSTILE);

// Everything one run needs: the host probed, and found to be what `expect` says.
async function probed(t) {
  const dir = await tempDir(t);
  const cli = ['ssh', '-F', '/dev/null', '-o', `UserKnownHostsFile=${path.join(dir, 'known_hosts')}`, '-o', 'IdentityAgent=none'];
  const store = await tempStore();
  t.after(() => store.cleanup());
  const tr = createSshTransport({ cli });
  await tr.connect(CONFIG);
  t.after(() => tr.disconnect(CONFIG).catch(() => {}));
  const baseline = await probeBaseline(tr, { config: CONFIG, remoteId: 'known' }, 'f');
  assert.ok(baseline, 'the probe ran');
  assert.deepEqual([baseline.loginShell, baseline.state],
    { cmd: ['cmd', 'ok'], 'git-bash': ['git-bash', 'ok'], none: ['cmd', 'unsupported'] }[EXPECT], JSON.stringify(baseline));
  return { cli, store, tr, baseline };
}

function launch(t, { cli, store }, channel) {
  const l = new Launcher(['--kind', 'ssh'], {
    CODE_SYSTEM_STORE: store.dir, CODE_SYSTEM_SSH: JSON.stringify(cli), CODE_SYSTEM_CHANNEL: channel,
  });
  t.after(async () => { l.closeStdin(); await l.exited; });
  return l;
}

// Runs a script over a login of its own, and answers what it printed: it depends on
// neither the launcher nor the connection under test.
function looker({ tr, baseline }) {
  const alone = makeRunner({
    ...tr,
    spawnPlan: (...args) => {
      const plan = tr.spawnPlan(...args);
      return { ...plan, args: plan.args.map(a => (a.startsWith('ControlPath=') ? 'ControlPath=none' : a)) };
    },
  }, CONFIG, 'known', { loginShell: baseline.loginShell });
  return async (script) => {
    const res = await alone({ script });
    assert.equal(res.code, 0, res.stderr);
    return res.stdout.toString();
  };
}

async function removed(seen, dir) {
  const q = shellQuote(dir);
  assert.equal(await seen(`rm -rf -- ${q}; [ -e ${q} ] && echo LEFT || echo GONE`), 'GONE\n', 'the scratch folder is removed');
}

const NOT = (state) => (EXPECT === state ? false : `the host is set up as '${EXPECT}'`);

test('a host with no Git Bash is refused in the same words everywhere', { skip: SKIP || NOT('none'), timeout: 60_000 }, async (t) => {
  const rig = await probed(t);
  const [{ capability, probe, detail }, ...more] = rig.baseline.missing;
  assert.deepEqual([capability, probe, more], ['default ssh shell', 'cmd.exe', []]);
  assert.match(detail, /Git Bash was not found/);
  t.diagnostic(`the card says: ${detail}`);
  // As the card leaves it, and as a launcher that only knows the login shell sees it.
  await writeRecord(rig.store.dir, record('known', { kind: 'ssh', config: CONFIG, baseline: rig.baseline }));
  await writeRecord(rig.store.dir, record('served', { kind: 'ssh', config: CONFIG, baseline: { ...rig.baseline, state: 'ok', missing: [] } }));
  const l = launch(t, rig, '1');
  await l.hello();
  for (const remoteId of ['known', 'served']) {
    l.send({ type: 'exec', id: `e-${remoteId}`, remoteId, cwd: '/', argv: ['true'], stdin: 'ignore' });
    l.send({ type: 'readFile', id: `r-${remoteId}`, remoteId, path: '/etc/profile' });
    for (const id of [`e-${remoteId}`, `r-${remoteId}`]) {
      const end = await l.waitFor(f => f.id === id && ['error', 'exit', 'end'].includes(f.type), { timeoutMs: 20_000 });
      assert.deepEqual([end.type, end.message], ['error', detail], id);
    }
  }
  l.send({ type: 'exec', id: 't', remoteId: 'served', cwd: '/', pty: { cols: 80, rows: 24, term: 'xterm-256color' } });
  const end = await l.waitFor(f => f.id === 't' && ['error', 'ptyStarted'].includes(f.type), { timeoutMs: 20_000 });
  assert.deepEqual([end.type, end.message], ['error', detail], 'and a terminal');
});

for (const channel of ['1', '0']) {
  test(`a session's work lands on a Windows host (channel ${channel === '1' ? 'on' : 'off'})`, { skip: SKIP || (EXPECT === 'none' && NOT('cmd')), timeout: 120_000 }, async (t) => {
    const rig = await probed(t);
    for (const id of ['known', 'other']) await writeRecord(rig.store.dir, record(id, { kind: 'ssh', config: CONFIG, baseline: rig.baseline }));
    const l = launch(t, rig, channel);
    await l.hello();
    let seq = 0;
    const run = async (frame, more = []) => {
      const id = `w${seq++}`;
      l.send({ id, remoteId: 'known', ...frame });
      for (const m of more) l.send({ id, ...m });
      const end = await l.waitFor(f => f.id === id && ['exit', 'error', 'end', 'writeFileResult'].includes(f.type), { timeoutMs: 30_000 });
      const of = (type) => Buffer.concat(l.frames.filter(f => f.id === id && f.type === type).map(f => Buffer.from(f.dataB64, 'base64')));
      assert.ok(end.type !== 'error' && (end.type !== 'exit' || end.code === 0), `${JSON.stringify(end)} ${of('stderr')}`);
      return of(end.type === 'end' ? 'data' : 'stdout');
    };
    const sh = (shell, over = {}) => run({ type: 'exec', shell, cwd: '/', stdin: 'ignore', ...over });
    const write = (file, data) => run({ type: 'writeFile', path: file, atomic: true },
      [{ type: 'data', seq: 0, dataB64: data.toString('base64') }, { type: 'end' }]);
    const read = (file) => run({ type: 'readFile', path: file });

    const seen = looker(rig);
    const home = (await sh('cd && pwd')).toString().trim();
    const repo = `${home}/cc-ssh-baseline/work-${randomBytes(6).toString('hex')}`;
    const q = shellQuote(repo);
    t.after(() => removed(seen, repo));
    await sh(`mkdir -p -- ${q}`);

    const binary = randomBytes(70_000);
    await write(`${repo}/b in.dat`, binary);
    assert.deepEqual(await read(`${repo}/b in.dat`), binary);
    const text = 'one\r\ntwo\\\\\nthree %PATH% & "x"\n';
    await write(`${repo}/t.txt`, Buffer.from(text));
    const edited = (await read(`${repo}/t.txt`)).toString().replace('two', 'TWO');
    await write(`${repo}/t.txt`, Buffer.from(edited));
    await sh('git init -q . && git -c core.autocrlf=false add . && git -c user.name=t -c user.email=t@example.invalid commit -qm "it\'s & %PATH% done"',
      { cwd: repo });

    assert.equal(await seen(`cd ${q} && sha256sum < "b in.dat" | cut -c1-64; sha256sum < t.txt | cut -c1-64`), `${sha(binary)}\n${sha(edited)}\n`);
    assert.equal(await seen(`cd ${q} && git log --format=%s`), "it's & %PATH% done\n");
    assert.equal(await seen(`cd ${q} && git show HEAD:t.txt | sha256sum | cut -c1-64`), `${sha(edited)}\n`);
    assert.equal(await seen(`cd ${q} && git status --porcelain | wc -l | tr -d ' '`), '0\n');

    const where = (await sh('cygpath -w /; cygpath -w "$(command -v git)"')).toString().trim().split('\n');
    t.diagnostic(`login shell ${rig.baseline.loginShell}, Git Bash at ${where[0]}, git is ${where[1]}`);
    for (const remoteId of ['known', 'other', 'known']) {
      assert.equal((await sh('echo "$CC_REMOTE"', { remoteId })).toString(), `${remoteId}\n`);
    }
    if (channel === '1') {
      // Both cards on held shells at once, on one login.
      const pool = new ChannelPool({ transport: rig.tr });
      try {
        for (const remoteId of ['known', 'other', 'known']) {
          const res = await pool.tryRun({
            config: CONFIG, remoteId, loginShell: rig.baseline.loginShell, token: 'tok', script: 'printf %s "$CC_REMOTE"',
          });
          assert.equal(res?.stdout.toString(), remoteId);
        }
        // Both forms of a write and of a read, side by side.
        const run = makeRunner(rig.tr, CONFIG, 'known', { channels: pool, loginShell: rig.baseline.loginShell });
        const data = Buffer.from(Array.from({ length: 1_000 }, (_, i) => i % 256));
        const onFellBack = () => assert.fail('a short form fell back');
        for (const [name, short] of [['short', shortWrite], ['today', null]]) {
          await writeFileOp(run, { path: `${repo}/it's ${name}`, data, mode: 0o755, atomic: true, short, onFellBack });
        }
        const about = (name) => seen(`cd ${q} && stat -c %a "it's ${name}" && sha256sum < "it's ${name}"`);
        assert.equal(await about('short'), await about('today'));
        assert.equal(await seen(`cd ${q} && ls -A | grep -c '\\.tmp$'; :`), '0\n', 'no temp file stays');
        for (const name of ['short', 'b in.dat']) {
          const file = `${repo}/${name === 'short' ? "it's short" : name}`;
          const [a, b] = [await readFileOp(run, { path: file, short: shortRead, onFellBack }), await readFileOp(run, { path: file })];
          assert.deepEqual(a, b, name);
        }
      } finally { pool.close(); }
    }
    l.closeStdin();
    await l.exited;
    if (channel === '1') assert.match(l.stderr, /channel carried 5 of 5 admitted ops.* fell_back=0/);
    else assert.doesNotMatch(l.stderr, /channel carried/);
    assert.doesNotMatch(l.stderr, /reap failed/);
  });
}

// The names `/` must list: every top-level folder something is mounted on.
const MOUNTED = `while read -r _ m _; do case $m in /|/*/*) ;; *) printf '%s\\n' "\${m#/}" ;; esac; done < /proc/mounts`;

for (const channel of ['1', '0']) {
  test(`/ is advertised, and both listings of it name every drive (channel ${channel === '1' ? 'on' : 'off'})`, { skip: SKIP || (EXPECT === 'none' && NOT('cmd')), timeout: 60_000 }, async (t) => {
    const rig = await probed(t);
    const mirror = { root: '/', exclude: ['/proc'] };
    await writeRecord(rig.store.dir, record('known', { kind: 'ssh', config: CONFIG, baseline: rig.baseline, mirror }));
    const l = launch(t, rig, channel);
    await l.hello();
    l.send({ type: 'describeRemote', id: 'd', remoteId: 'known' });
    assert.deepEqual(await l.waitFor(f => f.id === 'd'), { type: 'remoteDescriptor', id: 'd', mirrorRoot: '/', exclude: ['/proc'] });

    const out = async (id, argv, from = l) => {
      from.send({ type: 'exec', id, remoteId: 'known', cwd: '/', argv, stdin: 'ignore' });
      const end = await from.waitFor(f => f.id === id && ['exit', 'error'].includes(f.type), { timeoutMs: 20_000 });
      const of = (type) => Buffer.concat(from.frames.filter(f => f.id === id && f.type === type).map(f => Buffer.from(f.dataB64, 'base64'))).toString();
      assert.deepEqual([end.type, end.code, of('stderr')], ['exit', 0, ''], JSON.stringify(end));
      return of('stdout');
    };
    const mounted = (await out('m', ['/bin/sh', '-c', MOUNTED])).split('\n').filter(Boolean);
    assert.ok(mounted.includes('c'), JSON.stringify(mounted));

    const readDir = ['env', 'LC_ALL=C', 'find', '/./.', '-mindepth', '1', '-maxdepth', '1', '-printf', '%y\\t%m\\t%s\\t%T@\\t%l\\t%f\\n'];
    const one = (await out('one', readDir))
      .split('\n').filter(Boolean).map(line => line.split('\t')).map(f => [f[0], f.at(-1)]);
    // `#r`, the folder itself, `#s0` and its text, then three records an entry.
    const records = (await out('many', readDirsArgv('L/.'))).split('\0');
    const end = records.indexOf('#l0');
    assert.ok(end > 6, JSON.stringify(records));
    if (channel === '1') {
      // Today's commands, which a launcher with no channel is left with. Without size
      // and time, which are another moment's.
      const today = launch(t, rig, '0');
      await today.hello();
      const kept = (text) => text.split('\n').map(line => line.split('\t')).map(f => [f[0], f[1], ...f.slice(4)].join('\t')).sort();
      assert.deepEqual(kept(await out('one-more', readDir)), kept(await out('one', readDir, today)));
      const keptRecords = (all) => all.map(r => (/^[a-z]\t/.test(r) ? r.split('\t').slice(0, 2).join('\t') : r)).sort();
      assert.deepEqual(keptRecords(records), keptRecords((await out('many', readDirsArgv('L/.'), today)).split('\0')));
    }
    const many = [];
    for (let i = 6; i < end; i += 3) many.push([records[i][0], records[i + 2]]);
    assert.deepEqual(many.sort(), one.sort(), 'the two commands agree');
    const names = many.map(([, name]) => name);
    assert.equal(new Set(names).size, names.length, 'no name twice');
    for (const name of mounted) assert.ok(many.some(([kind, n]) => kind === 'd' && n === name), `${name} in ${names}`);
    l.closeStdin();
    await l.exited;
    if (channel === '1') assert.match(l.stderr, /channel carried .* fell_back=0/);
  });
}

test('commands reach a Windows host byte for byte', { skip: SKIP || (EXPECT === 'none' && NOT('cmd')), timeout: 600_000 }, async (t) => {
  const config = CONFIG;
  const rig = await probed(t);
  const { store, tr } = rig;
  await tr.disconnect(config);
  const unset = { ...rig.baseline };
  delete unset.loginShell;
  await writeRecord(store.dir, record('known', { kind: 'ssh', config, baseline: rig.baseline }));
  await writeRecord(store.dir, record('unset', { kind: 'ssh', config, baseline: unset }));
  const l = launch(t, rig, '0');
  let seq = 0;
  const exec = async (over, { remoteId = 'known' } = {}) => {
    const id = `x${seq++}`;
    l.send({ type: 'exec', id, remoteId, cwd: '/', stdin: 'ignore', ...over });
    const end = await l.waitFor(f => f.id === id && (f.type === 'exit' || f.type === 'error'), { timeoutMs: 60_000 });
    const out = (type) => Buffer.concat(l.frames.filter(f => f.id === id && f.type === type).map(f => Buffer.from(f.dataB64, 'base64')));
    return { end, out: out('stdout'), err: out('stderr').toString() };
  };
  const ok = async (over, o) => {
    const r = await exec(over, o);
    assert.equal(r.end.type, 'exit', JSON.stringify(r.end));
    assert.equal(r.end.code, 0, r.err);
    return r.out;
  };

  await l.hello();
  const home = (await ok({ argv: ['/bin/sh', '-c', 'cd && pwd'] })).toString().trim();
  const scratch = `${home}/cc-ssh-baseline/wire-${randomBytes(6).toString('hex')}`;
  t.after(() => removed(looker(rig), scratch));
  await ok({ argv: ['/bin/mkdir', '-p', '--', scratch] });

  const summed = 'printf "%s\\0" "$@" | sha256sum | cut -c1-64';
  const digest = (words) => `${sha(words.map(w => `${w}\0`).join(''))}\n`;

  for (const arm of ['direct', 'over a master']) {
    if (arm !== 'direct') await tr.connect(config);
    await t.test(`hostile argv, script text, environment and cwd, ${arm}`, async () => {
      for (const words of GROUPS) {
        assert.equal((await ok({ argv: ['/bin/sh', '-c', summed, 'sh', ...words] })).toString(), digest(words));
        // Git Bash ignores a literal CR in script text, as it does locally.
        const noCr = words.filter(w => !w.includes('\r'));
        assert.equal((await ok({ shell: `set -- ${noCr.map(shellQuote).join(' ')}; ${summed}` })).toString(), digest(noCr));
        const names = words.map((_, i) => `V${i}`);
        const env = { PATH: '/usr/bin:/bin', ...Object.fromEntries(words.map((w, i) => [names[i], w])) };
        const script = `set -- ${names.map(n => `"$${n}"`).join(' ')}; ${summed}`;
        assert.equal((await ok({ argv: ['/bin/sh', '-c', script], env })).toString(), digest(words));
      }
      // Windows allows no backslash in a name, so the cwd is one that is not
      // there: the refusal names the path that arrived.
      const cwd = `${scratch}/a\\\\b\\\\\\c`;
      const r = await exec({ argv: ['/bin/true'], cwd });
      assert.equal(r.end.type, 'error', JSON.stringify(r.end));
      assert.ok(r.end.message.includes(`${cwd}:`), r.end.message);
    });
  }

  await t.test('random words arrive exact, and no text of a word is evaluated', async () => {
    const trace = `${scratch}/evaluated`;
    for (const words of batches([...tracingWords(trace), ...randomWords(3000)])) {
      assert.equal((await ok({ argv: ['/bin/sh', '-c', summed, 'sh', ...words] })).toString(), digest(words));
    }
    assert.equal((await ok({ argv: ['/bin/sh', '-c', '[ -e "$1" ] && echo RAN || echo CLEAN', 'sh', trace] })).toString(), 'CLEAN\n');
  });
  await tr.disconnect(config);

  await t.test('a heredoc writes its exact text, and sed gets its exact expression', async () => {
    const text = 'C:\\\\dir\\\\\nregex \\\\d+\\\\\\\\\n"\\\\"\n';
    await ok({ shell: `cat > ${shellQuote(`${scratch}/h`)} <<'EOF'\n${text}EOF`, cwd: scratch });
    assert.equal((await ok({ argv: ['/bin/sh', '-c', 'sha256sum < h | cut -c1-64'], cwd: scratch })).toString(), `${sha(text)}\n`);
    assert.equal((await ok({ shell: "printf '%s\\n' 'a\\b' | sed 's/\\\\/\\\\\\\\/g'" })).toString(), 'a\\\\b\n');
  });

  // A first contact with cmd.exe runs nothing: no text of the command, whatever it is.
  if (EXPECT === 'cmd') {
    await t.test('without the stored fact nothing runs, and the error says what to do', async () => {
      const trace = `${scratch}/frag`;
      for (const argv of [['x', `& echo FRAG & echo made > "%USERPROFILE%\\frag-${path.basename(scratch)}"`], ['x'.repeat(20_000), `& touch ${trace}`]]) {
        const { end, out } = await exec({ argv }, { remoteId: 'unset' });
        assert.equal(end.type, 'error', JSON.stringify(end));
        assert.match(end.message, /cmd\.exe.*Nothing was run/);
        assert.equal(out.length, 0);
      }
      const look = `ls -d ${shellQuote(home)}/frag* ${shellQuote(trace)} 2>/dev/null | wc -l | tr -d " "`;
      assert.equal((await ok({ argv: ['/bin/sh', '-c', look] })).toString(), '0\n');
    });
  }

  await t.test('long commands arrive whole, with the stored fact and without', async () => {
    for (const size of [9_000, 40_000, 1_000_000]) {
      const words = Array.from({ length: Math.ceil(size / 1_000) }, (_, i) => `${i}é\\\\\r:`.padEnd(990, 'x'));
      for (const remoteId of EXPECT === 'cmd' ? ['known'] : ['known', 'unset']) {
        const out = await ok({ argv: ['/bin/sh', '-c', `cat; ${summed}`, 'sh', ...words] }, { remoteId });
        assert.equal(out.toString(), digest(words), `${size} characters, ${remoteId}`);
      }
    }
  });

  await t.test('a long command stopped by its timeout is gone from the far side', async () => {
    const secs = `7${Date.now() % 1e8}`;
    const listed = async () => (await ok({
      argv: ['/bin/sh', '-c', 'for d in /proc/[0-9]*; do tr "\\0" " " < "$d/cmdline" 2>/dev/null; echo; done | grep -c "^[^ ]*sleep $1 *$"; :', 'sh', secs],
    })).toString().trim();
    const id = `x${seq++}`;
    l.send({
      type: 'exec', id, remoteId: 'known', cwd: '/', stdin: 'ignore', timeoutMs: 6_000,
      argv: ['/bin/sh', '-c', `sleep ${secs}; :`, 'sh', ...Array.from({ length: 20 }, () => 'x'.repeat(1_000))],
    });
    assert.ok(await settle(async () => (await listed()) === '1', 5_000), 'it runs');
    const end = await l.waitFor(f => f.id === id && f.type === 'exit', { timeoutMs: 30_000 });
    assert.equal(end.timedOut, true);
    assert.ok(await settle(async () => (await listed()) === '0', 10_000), l.stderr);
  });
});

// ── how a command ended ──────────────────────────────────────────────

// That server answers 0 for a shell that was killed, so only what the far side says counts.
test('a kill, an own 255 and a cut connection are told apart on a Windows host', { skip: SKIP || (EXPECT === 'none' && NOT('cmd')), timeout: 120_000 }, async (t) => {
  const rig = await probed(t);
  const { loginShell } = rig.baseline;
  await writeRecord(rig.store.dir, record('known', { kind: 'ssh', config: CONFIG, baseline: rig.baseline }));
  const seen = looker(rig);
  const home = (await seen('cd && pwd')).trim();
  const scratch = `${home}/cc-ssh-baseline/end-${randomBytes(6).toString('hex')}`;
  t.after(() => removed(seen, scratch));
  await seen(`mkdir -p -- ${shellQuote(scratch)} && printf original > ${shellQuote(`${scratch}/f`)}`);
  const exec = async (l, id, script) => {
    l.send({ type: 'exec', id, remoteId: 'known', cwd: '/', argv: ['/bin/sh', '-c', script], stdin: 'ignore' });
    const end = await l.waitFor(f => f.id === id && ['exit', 'error'].includes(f.type), { timeoutMs: 30_000 });
    const of = (type) => Buffer.concat(l.frames.filter(f => f.id === id && f.type === type).map(f => Buffer.from(f.dataB64, 'base64'))).toString();
    return { end, out: of('stdout'), err: of('stderr') };
  };

  await t.test('a command\'s own end is its exit code', async () => {
    const l = launch(t, rig, '0');
    await l.hello();
    for (const [script, code] of [['echo x; kill -9 $$', 137], ['echo x; exit 255', 255], ['echo x; kill 0; sleep 5', 143]]) {
      const r = await exec(l, `e${code}`, script);
      assert.deepEqual([r.end.type, r.end.code, r.out, r.err], ['exit', code, 'x\n', ''], script);
    }
  });

  await t.test('a payload behind the script arrives exact', async () => {
    const data = randomBytes(300_000);
    const res = await makeRunner(rig.tr, CONFIG, 'known', { loginShell })({ script: 'sha256sum | cut -c1-64', stdinData: data });
    assert.equal(res.stdout.toString(), `${sha(data)}\n`);
  });

  for (const channel of [true, false]) {
    await t.test(`a read and a write killed on the way are refused, channel ${channel ? 'on' : 'off'}`, async () => {
      const pool = channel ? new ChannelPool({ transport: rig.tr }) : null;
      try {
        const run = makeRunner(rig.tr, CONFIG, 'known', { channels: pool, loginShell });
        // The far shell dies where it would encode what it read, or check what it received.
        // A shell killed there cannot remove its staging file, so the test does.
        const dying = (tool) => (req) => {
          for (const [staged] of req.script.matchAll(/\/tmp\/cc-write-[0-9a-f]+/g)) t.after(() => seen(`rm -f -- ${staged}`));
          return run({ ...req, script: `${tool}() { kill -9 $$; }\n${req.script}` });
        };
        const file = `${scratch}/f`;
        for (const op of [() => readFileOp(dying('base64'), { path: file }),
          ...[{}, { atomic: true }].map(mode => () => writeFileOp(dying('stat'), { path: file, data: Buffer.from('new'), ...mode }))]) {
          await assert.rejects(op(), (e) => { assert.ok(['ETRANSPORT', 'EUNKNOWN'].includes(e.code), `${e.code}: ${e.message}`); return true; });
        }
        assert.equal((await readFileOp(run, { path: file })).data.toString(), 'original');
      } finally { pool?.close(); }
    });
  }

  await t.test('a connection cut under a command is ETRANSPORT, and the command goes', async () => {
    const dir = await tempDir(t);
    const throughProxy = (name) => [...rig.cli, '-o', 'ControlPath=none', '-o',
      `ProxyCommand=${process.execPath} ${fileURLToPath(new URL('./cutProxy.mjs', import.meta.url))} %h %p ${path.join(dir, name)}`];
    const cut = (name) => assert.ok(safeKill(Number(readFileSync(path.join(dir, name), 'utf8')), 'SIGKILL', { expect: 'cutProxy' }));
    const [secs, control] = [`7${Date.now() % 1e8}`, `8${Date.now() % 1e8}`];
    // The far pids of a sleep of that length, and with `then` also something done to each.
    const sleeps = async (n, then = ':') => (await seen(`for d in /proc/[0-9]*; do c=$(tr "\\0" " " < "$d/cmdline" 2>/dev/null);`
      + ` case "\${c% }" in *"sleep ${n}") case "$c" in *sh*) ;; *) echo "\${d#/proc/}"; ${then} ;; esac ;; esac; done`)).split('\n').filter(Boolean);
    const running = async (n = secs) => String((await sleeps(n)).length);

    // The control: the same cut of an operation whose loss nobody acts on.
    t.after(() => sleeps(control, 'kill -9 "${d#/proc/}"'));
    const unreaped = makeRunner(createSshTransport({ cli: throughProxy('control') }), CONFIG, 'known', { loginShell })({ script: `sleep ${control}; :` })
      .then(() => null, e => e);
    assert.ok(await settle(async () => (await running(control)) === '1', 15_000), 'the control runs');
    cut('control');
    assert.equal((await unreaped)?.code, 'ETRANSPORT');

    const l = launch(t, { ...rig, cli: throughProxy('proxy') }, '0');
    await l.hello();
    const ending = exec(l, 'cut', `echo up; sleep ${secs}; :`);
    await l.waitFor(f => f.id === 'cut' && f.type === 'stdout', { timeoutMs: 30_000 });
    assert.ok(await settle(async () => (await running()) === '1', 15_000), 'it runs');
    cut('proxy');
    const { end, out } = await ending;
    assert.deepEqual([end.type, end.code, out], ['error', 'ETRANSPORT', 'up\n'], JSON.stringify(end));
    assert.ok(await settle(async () => (await running()) === '0', 15_000), l.stderr);
    assert.equal(await running(control), '1', 'the control: a cut alone does not end it');
  });
});

// ── the kill relay ───────────────────────────────────────────────────

const CMD_SKIP = SKIP || (EXPECT === 'none' && NOT('cmd'));

// A scratch folder with a copy of `ping` under a name only this run has, for each of
// `names`, and `alive`, which counts the processes of every one of them.
async function pings(t, rig, names) {
  const seen = looker(rig);
  const tag = `cc${randomBytes(4).toString('hex')}`;
  const scratch = `${(await seen('cd && pwd')).trim()}/cc-ssh-baseline/reap-${tag}`;
  t.after(() => removed(seen, scratch));
  await seen(`mkdir -p -- ${shellQuote(scratch)} && cd -- ${shellQuote(scratch)} && for n in ${names.join(' ')}; do`
    + ` cp "$(cygpath -u "$SYSTEMROOT")/System32/PING.EXE" ${tag}$n.exe; done`);
  // From PowerShell: the login may be refused `tasklist`, and that reads as none.
  const list = `powershell.exe -NoProfile -Command 'Get-Process | Where-Object { $_.ProcessName -like "${tag}*" }`
    + ` | ForEach-Object { $_.ProcessName }; "END"' </dev/null | tr -d '\\r'`;
  const alive = async () => {
    const lines = (await seen(list)).trim().split('\n');
    assert.equal(lines.pop(), 'END', 'the list is whole');
    return Object.fromEntries(names.map(n => [n, lines.filter(l => l === `${tag}${n}`).length]));
  };
  return { seen, scratch, list, alive, ping: (n) => `${tag}${n} -n 600 127.0.0.1` };
}

// PINS that a cancel ends a native program that another native program started, also one
// whose parent has gone, whichever way the command is cancelled; and that it ends nothing of
// another command's.
test('native programs end with their command on a Windows host, and another command\'s go on', { skip: CMD_SKIP, timeout: 90_000 }, async (t) => {
  const rig = await probed(t);
  await writeRecord(rig.store.dir, record('known', { kind: 'ssh', config: CONFIG, baseline: rig.baseline }));
  const HOWS = ['close', 'timeout', 'eof', 'control'];
  const { scratch, alive, ping } = await pings(t, rig, HOWS);
  const [main, other, leaving] = await Promise.all([0, 1, 2].map(async () => { const l = launch(t, rig, '0'); await l.hello(); return l; }));
  const start = (l, id, over = {}) => {
    const script = `cmd.exe //c "${ping(id)} >nul" & cmd.exe //c "start /b ${ping(id)} >nul" & echo UP; wait; sleep 600`;
    l.send({ type: 'exec', id, remoteId: 'known', cwd: scratch, argv: ['/bin/sh', '-c', script], stdin: 'ignore', ...over });
    return l.waitFor(f => f.id === id && f.type === 'stdout', { timeoutMs: 30_000 });
  };
  await start(other, 'control');
  await Promise.all([
    start(main, 'close'), start(main, 'timeout', { timeoutMs: 12_000 }), start(leaving, 'eof'),
  ]);
  let now;
  assert.ok(await settle(async () => { now = await alive(); return HOWS.every(h => now[h] === 2); }, 9_000), `seen running: ${JSON.stringify(now)}`);
  main.send({ type: 'close', id: 'close' });
  leaving.closeStdin();
  const end = await main.waitFor(f => f.id === 'timeout' && f.type === 'exit', { timeoutMs: 30_000 });
  assert.equal(end.timedOut, true);
  const cancelled = HOWS.filter(h => h !== 'control');
  assert.ok(await settle(async () => { now = await alive(); return cancelled.every(h => now[h] === 0); }, 15_000), JSON.stringify(now));
  assert.equal(now.control, 2, 'the control');
  other.send({ type: 'close', id: 'control' });
  assert.ok(await settle(async () => (await alive()).control === 0, 15_000));
  assert.doesNotMatch(main.stderr + other.stderr, /reap failed/);
});

// PINS the exact match at the edge of an environment block: a token that opens it is found,
// and the same text as part of a longer name or value is not.
test('a token that opens the environment block of a native program is found, exactly', { skip: CMD_SKIP, timeout: 60_000 }, async (t) => {
  const rig = await probed(t);
  const { seen, scratch, list } = await pings(t, rig, ['first', 'name', 'value']);
  const token = randomBytes(12).toString('hex');
  // .NET builds the block from these entries alone, sorted. `ping` needs the second.
  const start = `foreach ($x in @(@("first","CC_EXEC_TOKEN","${token}"),@("name","ACC_EXEC_TOKEN","${token}"),@("value","CC_EXEC_TOKEN","${token}0"))) {`
    + ' $i = New-Object Diagnostics.ProcessStartInfo (Get-Item ("*" + $x[0] + ".exe")).FullName, "-n 600 127.0.0.1"; $i.UseShellExecute = $false; $i.CreateNoWindow = $true;'
    + ' $i.EnvironmentVariables.Clear(); $i.EnvironmentVariables.Add($x[1], $x[2]); $i.EnvironmentVariables.Add("SYSTEMROOT", $env:SYSTEMROOT);'
    + ' [void][Diagnostics.Process]::Start($i) }';
  // In one login, which does not end while one of them runs.
  const out = await seen([
    `cd -- ${shellQuote(scratch)}`,
    `powershell.exe -NoProfile -Command ${shellQuote(start)} </dev/null >/dev/null 2>&1`,
    list, 'echo --', `/bin/bash -c ${shellQuote(buildWindowsReapScript({ token, anyProgram: true }, { ageMs: 60_000 }))}`, 'echo --', list,
    `powershell.exe -NoProfile -Command 'Get-Process | Where-Object { $_.Path -like "*\\${path.basename(scratch)}\\*" } | Stop-Process -Force' </dev/null`,
  ].join('\n'));
  const [before, answer, after] = out.split('--\n').map(part => part.replaceAll(/cc[0-9a-f]{8}/g, ''));
  assert.deepEqual(before.trim().split('\n').sort(), ['END', 'first', 'name', 'value']);
  const { ended, doubt } = readWindowsReap(answer);
  // Its console host has the same environment, and may be counted with it.
  assert.ok(ended >= 1 && doubt === null, answer);
  assert.deepEqual(after.trim().split('\n').sort(), ['END', 'name', 'value']);
});

// PINS, on a real Git Bash, that a reader stuck on an entry is stepped over and ended, and
// what is listed after it still found. The entry is a FIFO, as no process can be made to
// block its readers on demand.
test('an entry that blocks its reader does not stop a reap on a Windows host', { skip: CMD_SKIP, timeout: 60_000 }, async (t) => {
  const rig = await probed(t);
  const seen = looker(rig);
  const token = randomBytes(12).toString('hex');
  const scratch = `${(await seen('cd && pwd')).trim()}/cc-ssh-baseline/stuck-${token.slice(0, 8)}`;
  t.after(() => removed(seen, scratch));
  const script = buildWindowsReapScript({ token }, { ageMs: 60_000, proc: `${scratch}/proc` });
  const out = await seen(`mkdir -p -- ${scratch}/proc/1; cd -- ${scratch}/proc; mkfifo 1/environ; echo '1 (x) S 1 1 1 0 -1 0 1 1 0 0 1 1 1 1 20 0 0 0 5 1' > 1/stat
CC_EXEC_TOKEN=${token} sleep 60 & p=$!; mkdir $p; printf 'A=1\\0CC_EXEC_TOKEN=${token}\\0' > $p/environ
/bin/bash -c ${shellQuote(script)}
sleep 0.3; kill -0 $p 2>/dev/null && { echo ALIVE; kill -9 $p; }
for d in /proc/[0-9]*; do tr '\\0' ' ' < $d/cmdline 2>/dev/null; echo; done | grep -c '^/bin/bash -c LC_ALL.*proc=${scratch}'; :`);
  const [answer, ...rest] = out.split(/(?<=\n)/);
  assert.deepEqual(readWindowsReap(answer), { ended: 1, doubt: null }, out);
  assert.deepEqual(rest, ['0\n'], 'it is gone, and no reader is left');
});

// PINS that cancels which follow each other at once are neither reported as failed nor
// leave anything, and that a signal and a close of one command send one reap.
test('back-to-back cancels on a Windows host: no false warning, one reap each', { skip: CMD_SKIP, timeout: 120_000 }, async (t) => {
  const rig = await probed(t);
  await writeRecord(rig.store.dir, record('known', { kind: 'ssh', config: CONFIG, baseline: rig.baseline }));
  const seen = looker(rig);
  const l = launch(t, rig, '1');
  await l.hello();
  for (let i = 0; i < 25; i++) {
    l.send({ type: 'exec', id: `f${i}`, remoteId: 'known', cwd: '/', stdin: 'ignore',
      argv: ['env', 'LC_ALL=C', 'find', '/c/Windows/WinSxS', '-mindepth', '1', '-maxdepth', '1', '-printf', '%y\\t%m\\t%s\\t%T@\\t%l\\t%f\\n'] });
    assert.equal((await l.waitFor(f => f.id === `f${i}`, { timeoutMs: 20_000 })).type, 'stdout', 'it runs');
    l.send({ type: 'close', id: `f${i}` });
  }
  const finds = async () => Number(await seen(`for d in /proc/[0-9]*; do tr '\\0' ' ' < $d/cmdline 2>/dev/null; echo; done | grep -c '^[^ ]*find /c/Windows/WinSxS '; :`));
  assert.ok(await settle(async () => (await finds()) === 0, 15_000), 'no find is left');

  // Every ssh of this launcher leaves a line, so its reaps can be counted.
  const dir = await tempDir(t);
  const [log, counted] = [path.join(dir, 'log'), path.join(dir, 'ssh')];
  await fs.writeFile(counted, `#!/bin/sh\necho x >> ${log}\nexec "$@"\n`, { mode: 0o755 });
  const one = launch(t, { ...rig, cli: [counted, ...rig.cli] }, '0');
  await one.hello();
  one.send({ type: 'exec', id: 'x', remoteId: 'known', cwd: '/', argv: ['/bin/sh', '-c', 'echo UP; sleep 600; :'], stdin: 'ignore' });
  await one.waitFor(f => f.id === 'x' && f.type === 'stdout', { timeoutMs: 20_000 });
  one.send({ type: 'signal', id: 'x', signal: 'SIGTERM' });
  one.send({ type: 'close', id: 'x' });
  await new Promise(r => setTimeout(r, 4_000));
  assert.ok(existsSync(log));
  assert.equal(readFileSync(log, 'utf8'), 'x\nx\n', 'the command and one reap');
  // Every reap has had its whole limit by now, or has answered.
  assert.doesNotMatch(l.stderr + one.stderr, /reap failed/);
});

// ── terminals ────────────────────────────────────────────────────────

for (const arm of ['direct', 'over a master']) {
  test(`terminals on a Windows host, ${arm}`, { skip: SKIP || (EXPECT === 'none' && NOT('cmd')), timeout: 600_000 }, async (t) => {
    const rig = await probed(t);
    const shared = arm !== 'direct';
    if (!shared) await rig.tr.disconnect(CONFIG);
    await writeRecord(rig.store.dir, record('known', { kind: 'ssh', config: CONFIG, baseline: rig.baseline }));
    const launcher = async () => { const x = launch(t, rig, '0'); await x.hello(); return x; };
    const l = await launcher();
    const seen = looker(rig);
    // Programs under names only this run has, so that a list of them is a list of ours.
    const tag = `cc${randomBytes(4).toString('hex')}`;
    const home = (await seen('cd && pwd')).trim();
    const scratch = `${home}/cc-ssh-baseline/term-${tag}`;
    t.after(() => removed(seen, scratch));
    await seen(`mkdir -p -- ${shellQuote(scratch)} && cd -- ${shellQuote(scratch)} && cp /usr/bin/sleep.exe ${tag}s.exe`
      + ` && cp "$(cygpath -u "$SYSTEMROOT")/System32/PING.EXE" ${tag}p.exe`);
    // From PowerShell: the login may be refused `tasklist`, and that reads as none.
    const native = async () => {
      const lines = (await seen(`powershell.exe -NoProfile -Command 'Get-Process | Where-Object { $_.ProcessName -like "${tag}*" }`
        + ` | ForEach-Object { $_.ProcessName + " " + $_.Id }; "END"' | tr -d '\\r'`)).trim().split('\n');
      assert.equal(lines.pop(), 'END', 'the list is whole');
      return lines;
    };
    const SLEEP = `./${tag}s 987`;
    const PING = `${tag}p -n 987 127.0.0.1`;
    let seq = 0;
    const open = (argv, { on = l, cwd = '/', ...pty } = {}) => {
      const id = `t${seq++}`;
      on.send({
        type: 'exec', id, remoteId: 'known', cwd, ...(argv ? { argv } : {}), pty: { cols: 80, rows: 24, term: 'xterm-256color', ...pty },
      });
      return id;
    };
    const type = (id, text) => l.send({ type: 'input', id, dataB64: Buffer.from(text).toString('base64') });
    const ended = (id) => l.waitFor(f => f.id === id && (f.type === 'exit' || f.type === 'error'), { timeoutMs: 30_000 });
    const said = (id) => outOf(l, id).toString();
    const sh = (script, ...words) => ['/bin/sh', '-c', script, 'sh', ...words];
    // Types a command and waits for what it prints, which its own echo does not match.
    const answers = async (id, command, re) => { type(id, `${command}\r`); return until(l, id, re, 20_000); };

    await t.test('hostile argv and environment arrive exact', async () => {
      const summed = 'printf "%s\\0" "$@" | sha256sum | cut -c1-64';
      const digest = (words) => sha(words.map(w => `${w}\0`).join(''));
      // One at a time: several that start at once slow each other down by more than that saves.
      for (const words of GROUPS) {
        const vars = words.map((_, i) => `"$V${i}"`).join(' ');
        const id = open(sh(`echo "A=$(${summed})"; set -- ${vars}; echo "E=$(${summed})"; echo "R=$CC_REMOTE $TERM"`, ...words),
          { envOverlay: Object.fromEntries(words.map((w, i) => [`V${i}`, w])) });
        const end = await ended(id);
        assert.deepEqual([end.type, end.code], ['exit', 0], JSON.stringify(end));
        assert.ok(said(id).includes(`A=${digest(words)}`), said(id));
        assert.ok(said(id).includes(`E=${digest(words)}`), `the environment: ${said(id)}`);
        assert.ok(said(id).includes('R=known xterm-256color'));
        assert.doesNotMatch(said(id), /STARTED|COMMAND|EXIT|eval/, 'nothing of ours reaches the user');
      }
    });

    await t.test('the exit code is the program\'s, native ones and a signal included', async () => {
      for (const [argv, code] of [
        [sh('echo LAST; exit 0'), 0], [sh('echo LAST; exit 3'), 3], [sh('echo LAST; kill -TERM $$'), 143],
        [['cmd.exe', '//c', 'echo LAST& exit 77'], 77],
      ]) {
        const id = open(argv);
        const end = await ended(id);
        assert.deepEqual([end.type, end.code], ['exit', code], JSON.stringify(end));
        assert.match(said(id), /LAST/);
      }
      const narrow = open(sh('echo NARROW; exit 3'), { cols: 20 });
      assert.equal((await ended(narrow)).code, 3, '20 columns');
      assert.match(said(narrow), /NARROW/);
    });

    await t.test('a prompt, ^C, a resize and exit', async () => {
      const id = open();
      await until(l, id, /\$ /, 20_000);
      await answers(id, 'echo "sum:$((6*7))"', /sum:42/);
      type(id, 'echo "wait:$((1+1))"; sleep 1000\r');
      await until(l, id, /wait:2/);
      const prompts = () => said(id).split('$ ').length;
      const n = prompts();
      type(id, '\x03');
      // What is typed in the same instant as ^C is dropped with it.
      assert.ok(await settle(() => prompts() > n, 15_000), said(id).slice(-400));
      await answers(id, 'echo "code:$?"', /code:130/);
      l.send({ type: 'resize', id, cols: 101, rows: 33 });
      const deadline = Date.now() + 15_000;
      while (!/size:33 101/.test(said(id))) {
        assert.ok(Date.now() < deadline, said(id).slice(-400));
        const sizes = () => said(id).match(/size:\d/g)?.length ?? 0;
        const had = sizes();
        type(id, 'echo "size:$(stty size)"\r');
        await settle(() => sizes() > had, 5_000);
      }
      type(id, 'exit 3\r');
      assert.equal((await ended(id)).code, 3);
      assert.doesNotMatch(l.stderr, /could not be relayed/);
    });

    await t.test('less pages', async () => {
      const id = open(sh('seq -f "line %g." 1 500 | less'));
      await until(l, id, /line 20\./, 20_000);
      assert.doesNotMatch(said(id), /line 40\./);
      type(id, ' ');
      await until(l, id, /line 40\./);
      type(id, 'G');
      await until(l, id, /line 500\./);
      type(id, 'q');
      assert.equal((await ended(id)).code, 0);
    });

    await t.test('a missing program and a missing cwd are named before the start', async () => {
      for (const id of [open(['/no/such/program']), open(['/bin/true'], { cwd: '/no/such/folder' })]) {
        const end = await ended(id);
        assert.deepEqual([end.type, end.code], ['error', 'ENOENT'], JSON.stringify(end));
        assert.equal(framesOf(l, id).some(f => f.type === 'ptyStarted'), false);
      }
    });

    // A shell's own job, a native program, and one started by a native program.
    const JOBS = `${SLEEP} & ./${PING} >/dev/null & cmd //c "${PING} >nul" &`;
    const kinds = (list) => ['s', 'p'].map(k => list.filter(x => x.startsWith(`${tag}${k}`)).length);
    for (const how of ['the close', 'a kill of the launcher', 'a kill of the client']) {
      await t.test(`nothing is left after ${how}`, async () => {
        const on = how === 'a kill of the launcher' ? await launcher() : l;
        const id = open(sh(`${JOBS} echo UP; wait`), { on, cwd: scratch });
        await until(on, id, /UP/, 20_000);
        let mine = [];
        assert.ok(await settle(async () => {
          mine = await native();
          return String(kinds(mine)) === '1,2';
        }, 15_000), `seen running: ${mine}`);
        if (how === 'the close') l.send({ type: 'close', id });
        else if (how === 'a kill of the launcher') on.kill();
        else {
          const clients = ourClients(rig);
          assert.equal(clients.length, 1, `${clients}`);
          safeKill(clients[0], 'SIGKILL', { expect: 'LogLevel=ERROR' });
          const end = await ended(id);
          assert.deepEqual([end.type, end.code], ['error', 'ETRANSPORT'], JSON.stringify(end));
        }
        let left = mine;
        assert.ok(await settle(async () => { left = await native(); return left.length === 0; }, 15_000), `left: ${left}`);
        t.diagnostic(`${how}: ${mine.join(', ')} were seen running, and then were gone`);
      });
    }
    if (!shared) return;

    const masterUp = async () => assert.equal((await rig.tr.reachability(CONFIG)).connected, true, 'the master is alive');
    const PORT = 'echo "from:$(echo $SSH_CONNECTION | cut -d" " -f2):"';
    const SERVE = `${PORT}; while read -r x; do echo "got:$((x*7)):"; done`;

    await t.test('one terminal ends, by its program and by a close, and the other goes on', async () => {
      const b = open(sh(SERVE));
      const [, port] = await until(l, b, /from:(\d+):/, 20_000);
      const a = open(sh(`${PORT}; ${SLEEP} & read -r x; exit 6`), { cwd: scratch });
      assert.equal((await until(l, a, /from:(\d+):/, 20_000))[1], port, 'both are on one connection');
      assert.ok(await settle(async () => (await native()).length === 1, 15_000), 'its job is seen running');
      type(a, '\r');
      const end = await ended(a);
      assert.deepEqual([end.type, end.code], ['exit', 6], JSON.stringify(end));
      assert.ok(await settle(async () => (await native()).length === 0, 15_000), 'its job is gone');
      await answers(b, '6', /got:42:/);
      const c = open(sh(SERVE));
      assert.equal((await until(l, c, /from:(\d+):/, 20_000))[1], port);
      l.send({ type: 'close', id: c });
      await new Promise(r => setTimeout(r, 1_500));
      await answers(b, '7', /got:49:/);
      await masterUp();
      l.send({ type: 'close', id: b });
    });

    await t.test('with ten sessions held an eleventh terminal starts, and the ten still answer', async () => {
      const ten = [];
      for (let i = 0; i < 10; i++) {
        const id = open(sh(SERVE));
        ten.push([id, (await until(l, id, /from:(\d+):/, 20_000))[1]]);
      }
      assert.equal(new Set(ten.map(([, port]) => port)).size, 1, 'all ten are on one connection');
      const extra = open(sh(SERVE));
      const [, port] = await until(l, extra, /from:(\d+):/, 20_000);
      assert.notEqual(port, ten[0][1], 'the eleventh is on its own');
      t.diagnostic(`ten sessions from port ${ten[0][1]}, the eleventh from ${port}`);
      assert.doesNotMatch(said(extra), /refused|mux_client/);
      for (const [i, id] of [extra, ...ten.map(([x]) => x)].entries()) await answers(id, String(i + 2), new RegExp(`got:${(i + 2) * 7}:`));
      await masterUp();
      // One at a time, as each is followed by a kill relay.
      for (const id of [extra, ...ten.map(([x]) => x)]) {
        type(id, '\x04');
        assert.equal((await ended(id)).code, 0);
        await new Promise(r => setTimeout(r, 300));
      }
      await masterUp();
    });
  });
}

// The terminal clients of this run: ssh itself, not a wrapper in front of it.
function ourClients({ cli }) {
  const mine = cli.find(a => a.startsWith('UserKnownHostsFile='));
  return readdirSync('/proc').filter(p => /^\d+$/.test(p)).filter((p) => {
    try {
      const argv = readFileSync(`/proc/${p}/cmdline`, 'latin1').split('\0');
      return path.basename(argv[0]) === 'ssh' && argv.includes(mine) && argv.includes('LogLevel=ERROR') && argv.includes('-tt');
    } catch { return false; }
  }).map(Number);
}
