// COMMANDS AGAINST A REAL WINDOWS HOST (Win32-OpenSSH, Git Bash as DefaultShell).
//
// Runs only when CODE_SYSTEM_WINDOWS_SSH names one:
//
//   CODE_SYSTEM_WINDOWS_SSH='{"host":"…","user":"…","identityFile":"/abs/key"}'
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
// login directory, and removes it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { shellQuote } from '../src/launcher/fileops.mjs';
import { createSshTransport } from '../src/launcher/kinds/ssh.mjs';
import { settle, tempDir } from './dockerFixture.mjs';
import { HOSTILE, batches, randomWords, tracingWords } from './hostileWords.mjs';
import { Launcher, record, tempStore, writeRecord } from './helpers.mjs';

const ENV = 'CODE_SYSTEM_WINDOWS_SSH';
const raw = process.env[ENV]?.trim();
const SKIP = raw ? false
  : `needs a Windows host: set ${ENV} to {"host","user","identityFile"} as JSON`;

const sha = (b) => createHash('sha256').update(b).digest('hex');
const GROUPS = batches(HOSTILE);

test('commands reach a Windows host byte for byte', { skip: SKIP, timeout: 600_000 }, async (t) => {
  const config = JSON.parse(raw);
  const dir = await tempDir(t);
  const cli = ['ssh', '-F', '/dev/null', '-o', `UserKnownHostsFile=${path.join(dir, 'known_hosts')}`, '-o', 'IdentityAgent=none'];
  const store = await tempStore();
  const tr = createSshTransport({ cli });
  const baseline = { state: 'ok', fingerprint: 'f', missing: [], checkedAt: null };
  await writeRecord(store.dir, record('known', { kind: 'ssh', config, baseline: { ...baseline, windowsHost: true } }));
  await writeRecord(store.dir, record('unset', { kind: 'ssh', config, baseline }));
  const l = new Launcher(['--kind', 'ssh'], {
    CODE_SYSTEM_STORE: store.dir, CODE_SYSTEM_SSH: JSON.stringify(cli), CODE_SYSTEM_CHANNEL: '0',
  });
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
  t.after(async () => {
    await exec({ argv: ['/bin/rm', '-rf', '--', scratch] });
    const left = await exec({ argv: ['/bin/sh', '-c', '[ -e "$1" ] && echo LEFT || echo GONE', 'sh', scratch] });
    await tr.disconnect(config).catch(() => {});
    l.closeStdin();
    await l.exited;
    await store.cleanup();
    assert.equal(left.out.toString(), 'GONE\n', 'the scratch folder is removed');
  });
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

  await t.test('long commands arrive whole, with the verdict and without', async () => {
    for (const size of [9_000, 40_000, 1_000_000]) {
      const words = Array.from({ length: Math.ceil(size / 1_000) }, (_, i) => `${i}é\\\\\r:`.padEnd(990, 'x'));
      for (const remoteId of ['known', 'unset']) {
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
