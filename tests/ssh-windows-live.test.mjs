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
import path from 'node:path';
import { probeBaseline } from '../src/baseline.mjs';
import { shortRead, shortWrite } from '../src/launcher/fileforms.mjs';
import { readFileOp, shellQuote, writeFileOp } from '../src/launcher/fileops.mjs';
import { ChannelPool } from '../src/launcher/channel.mjs';
import { createSshTransport } from '../src/launcher/kinds/ssh.mjs';
import { makeRunner } from '../src/launcher/run.mjs';
import { readDirsArgv } from './ccReadDirs.mjs';
import { settle, tempDir } from './dockerFixture.mjs';
import { HOSTILE, batches, randomWords, tracingWords } from './hostileWords.mjs';
import { Launcher, record, tempStore, writeRecord } from './helpers.mjs';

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
