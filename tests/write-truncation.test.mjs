// PINS that a write whose payload does not fully arrive changes nothing: the far
// side knows the size it should receive and checks it before the target is
// touched. Real shells on a temp dir, both ways an op reaches one (a spawn per
// op, and the held-open channel), with the transfer cut by byte count.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChannelPool } from '../src/launcher/channel.mjs';
import { buildWriteScript, writeFileOp } from '../src/launcher/fileops.mjs';
import { createHostTransport } from '../src/launcher/kinds/host.mjs';
import { makeRunner } from '../src/launcher/run.mjs';
import { cutTransport } from './cutTransport.mjs';
import { tempStore } from './helpers.mjs';

const RELAY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cutRelay.mjs');
const host = createHostTransport({});

const ORIGINAL = 'the original contents\n';
const ORIGINAL_MODE = 0o751;

// Divisible by three, so the base64 carries no padding and its length is a
// multiple of four.
const PAYLOAD = (() => {
  const b = Buffer.alloc(300_000);
  for (let i = 0; i < b.length; i++) b[i] = (i * 7) % 251;
  return b;
})();
const LEN = PAYLOAD.toString('base64').length;
const MID = LEN / 2;

const CUTS = [
  ['at 0', 0],
  ['at 4', 4],
  ['at the middle, on a boundary', MID],
  ['1 past the middle', MID + 1],
  ['2 past the middle', MID + 2],
  ['3 past the middle', MID + 3],
  ['4 short of the end', LEN - 4],
  ['1 short of the end', LEN - 1],
  ['nowhere (the whole payload)', LEN],
];

const MODES = {
  atomic: { atomic: true },
  exclusive: { exclusive: true },
  plain: {},
};

// The two ways an op reaches the far side, each losing the payload after `n`
// bytes.
const PATHS = {
  'per-op': (t, n) => makeRunner(cutTransport(host, n), {}, null),
  channel: (t, n) => {
    const transport = {
      ...host,
      channelPlan: () => ({ file: process.execPath, args: [RELAY, String(n), '/bin/sh'] }),
    };
    const pool = new ChannelPool({ transport });
    t.after(() => pool.close());
    // The spawn path is cut too, so a released op cannot pass uncut.
    return makeRunner(cutTransport(transport, n), {}, null, { channels: pool });
  },
};

// The staging file a script names, so a leftover is looked for BY THAT NAME:
// other test files write to /tmp in parallel.
function recording(run) {
  const staged = [];
  const wrapped = (req) => {
    const m = /^t='(.*)'$/m.exec(req.script);
    if (m) staged.push(m[1]);
    return run(req);
  };
  return { run: wrapped, staged };
}

const exists = (p) => fs.lstat(p).then(() => true, () => false);

/**
 * One write of PAYLOAD over `run`, against a target that already exists (except
 * for `exclusive`, which needs it absent).
 */
async function attempt(t, mode, run) {
  const store = await tempStore();
  t.after(() => store.cleanup());
  const target = path.join(store.dir, 'target');
  if (mode !== 'exclusive') {
    await fs.writeFile(target, ORIGINAL);
    await fs.chmod(target, ORIGINAL_MODE);
  }
  const rec = recording(run);
  const error = await writeFileOp(rec.run, { path: target, data: PAYLOAD, ...MODES[mode] })
    .then(() => null, e => e);
  return { dir: store.dir, target, error, staged: rec.staged };
}

async function assertUntouched({ dir, target, staged }, mode) {
  if (mode === 'exclusive') {
    assert.deepEqual(await fs.readdir(dir), [], 'the file does not exist, and nothing else does');
  } else {
    assert.deepEqual(await fs.readdir(dir), ['target'], 'no temp file is left beside the target');
    assert.equal(await fs.readFile(target, 'utf8'), ORIGINAL, "the target's bytes are unchanged");
    assert.equal((await fs.stat(target)).mode & 0o7777, ORIGINAL_MODE, 'and so is its mode');
  }
  for (const s of staged) assert.equal(await exists(s), false, `${s} was left behind`);
}

async function assertWritten({ dir, target, error, staged }) {
  assert.equal(error, null, String(error?.message));
  assert.deepEqual(await fs.readFile(target), PAYLOAD);
  assert.deepEqual(await fs.readdir(dir), ['target'], 'no temp file is left beside the target');
  for (const s of staged) assert.equal(await exists(s), false, `${s} was left behind`);
}

// INVARIANT: a payload that did not fully arrive never succeeds and never
// changes the target (`exclusive`: never creates it) or leaves a temp file; the
// whole payload succeeds.
for (const [via, runner] of Object.entries(PATHS)) {
  for (const mode of Object.keys(MODES)) {
    for (const [where, n] of CUTS) {
      test(`${via} ${mode} write, payload cut ${where}`, async (t) => {
        const res = await attempt(t, mode, runner(t, n));
        if (n === LEN) { await assertWritten(res); return; }
        assert.ok(res.error, 'a partial payload was reported as success');
        await assertUntouched(res, mode);
      });
    }
  }
}

// INVARIANT: the caller gets a truthful code — `ETRANSPORT` for a cut the
// decoder cannot see, and never `EEXIST` about the write's own partial file.
for (const [via, runner] of Object.entries(PATHS)) {
  for (const mode of Object.keys(MODES)) {
    test(`${via} ${mode} write answers a truthful code for a cut payload`, async (t) => {
      for (const [where, n] of CUTS) {
        if (n === LEN) continue;
        const { error } = await attempt(t, mode, runner(t, n));
        if (n % 4 === 0) assert.equal(error?.code, 'ETRANSPORT', `cut ${where}: ${error?.message}`);
        else assert.ok(['ETRANSPORT', 'EUNKNOWN'].includes(error?.code), `cut ${where}: ${error?.code} ${error?.message}`);
      }
    });
  }
}

// ── the check does not trust the decoder, or any other step ──────────

const realBase64 = execFileSync('/bin/sh', ['-c', 'command -v base64'], { encoding: 'utf8' }).trim();

/** A spawn runner whose `PATH` finds `body` under `tool` before the real one. */
async function shimmed(t, tool, body) {
  const store = await tempStore();
  t.after(() => store.cleanup());
  await fs.writeFile(path.join(store.dir, tool), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return makeRunner({
    ...host,
    spawnPlan: (config, req) => ({
      ...host.spawnPlan(config, req),
      env: { ...process.env, PATH: `${store.dir}:${process.env.PATH}` },
    }),
  }, {}, null);
}

const SHIMS = [
  ['base64 emits half and exits 0', 'base64', `${realBase64} "$@" | head -c ${PAYLOAD.length / 2}`, ['atomic', 'exclusive', 'plain']],
  ['base64 is killed', 'base64', `${realBase64} "$@" | head -c 1000\nkill -9 $$`, ['atomic', 'exclusive', 'plain']],
  ['stat fails', 'stat', 'exit 1', ['atomic', 'exclusive', 'plain']],
  ['chmod fails', 'chmod', 'exit 1', ['atomic']],
  ['mv fails', 'mv', 'exit 1', ['atomic']],
];

// INVARIANT: verification fails closed, whatever the decoder's exit status, and
// a failing step leaves the target as it was.
for (const [name, tool, body, modes] of SHIMS) {
  for (const mode of modes) {
    test(`${mode} write fails closed when ${name}`, async (t) => {
      const run = await shimmed(t, tool, body);
      const store = await tempStore();
      t.after(() => store.cleanup());
      const target = path.join(store.dir, 'target');
      if (mode !== 'exclusive') {
        await fs.writeFile(target, ORIGINAL);
        await fs.chmod(target, ORIGINAL_MODE);
      }
      const rec = recording(run);
      await assert.rejects(writeFileOp(rec.run, {
        path: target, data: PAYLOAD, mode: 0o100644, ...MODES[mode],
      }));
      await assertUntouched({ dir: store.dir, target, staged: rec.staged }, mode);
    });
  }
}

// ── a kill between the steps ─────────────────────────────────────────

const size = (p) => fs.stat(p).then(s => s.size, () => 0);

// Bounded poll, no fixed sleeps.
async function until(pred) {
  const deadline = Date.now() + 10_000;
  while (!await pred()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 5));
  }
}

// INVARIANT: `atomic` and plain targets survive the script being killed before
// it publishes. A stray temp file is allowed.
for (const mode of ['atomic', 'plain']) {
  test(`${mode} write killed with a prefix landed leaves the target`, async (t) => {
    const store = await tempStore();
    t.after(() => store.cleanup());
    const target = path.join(store.dir, 'target');
    await fs.writeFile(target, ORIGINAL);
    await fs.chmod(target, ORIGINAL_MODE);
    // Delivers a prefix, then holds the stream open.
    const stall = {
      ...host,
      spawnPlan(config, req) {
        const plan = host.spawnPlan(config, req);
        return {
          ...plan,
          file: '/bin/sh',
          args: ['-c', '{ head -c "$1"; sleep 30; } | { shift; "$@"; }', 'sh', String(MID), plan.file, ...plan.args],
        };
      },
    };
    let child;
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
    t.after(() => { if (child) kill(); });
    const rec = recording(makeRunner(stall, {}, null, { onSpawn: (c) => { child = c; } }));
    const outcome = writeFileOp(rec.run, { path: target, data: PAYLOAD, ...MODES[mode] })
      .then(() => null, e => e);
    await until(() => rec.staged.length > 0);
    const [temp] = rec.staged;
    t.after(() => fs.rm(temp, { force: true }));
    await until(async () => await size(temp) > 0);
    kill();
    assert.ok(await outcome, 'a killed write is not a success');
    assert.equal(await fs.readFile(target, 'utf8'), ORIGINAL);
    assert.equal((await fs.stat(target)).mode & 0o7777, ORIGINAL_MODE);
  });
}

// ── the noclobber branch itself ──────────────────────────────────────

// INVARIANT: with the pre-check gone, the noclobber refusal answers `EEXIST`
// and never deletes a file the write did not create.
test('the exclusive noclobber branch refuses without deleting the file it found', async (t) => {
  const store = await tempStore();
  t.after(() => store.cleanup());
  const target = path.join(store.dir, 'theirs');
  await fs.writeFile(target, ORIGINAL);
  const script = buildWriteScript({ path: target, bytes: PAYLOAD.length, exclusive: true, nonce: 'n0' });
  const lines = script.split('\n');
  const unguarded = lines.filter(l => !l.startsWith('if [ -e "$p" ]; then printf'));
  assert.equal(unguarded.length, lines.length - 1, 'exactly the pre-check was removed');
  const res = await makeRunner(host, {}, null)({
    script: unguarded.join('\n'), stdinData: Buffer.from(PAYLOAD.toString('base64')),
  });
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /CCERR-n0 EEXIST/);
  assert.equal(await fs.readFile(target, 'utf8'), ORIGINAL);
});

// ── correct writes ───────────────────────────────────────────────────

const plainRun = makeRunner(host, {}, null);

async function freshDir(t) {
  const store = await tempStore();
  t.after(() => store.cleanup());
  return store.dir;
}

// INVARIANT for the rest of this section: a write that does arrive behaves as
// fs.writeFile would.
for (const mode of Object.keys(MODES)) {
  test(`${mode} write of an empty payload succeeds`, async (t) => {
    const target = path.join(await freshDir(t), 'empty');
    await writeFileOp(plainRun, { path: target, data: Buffer.alloc(0), ...MODES[mode] });
    assert.equal((await fs.stat(target)).size, 0);
  });
}

test('a plain write goes through a symlink and keeps it a symlink', async (t) => {
  const dir = await freshDir(t);
  await fs.writeFile(path.join(dir, 'real'), ORIGINAL);
  await fs.symlink(path.join(dir, 'real'), path.join(dir, 'link'));
  await writeFileOp(plainRun, { path: path.join(dir, 'link'), data: PAYLOAD });
  assert.equal((await fs.lstat(path.join(dir, 'link'))).isSymbolicLink(), true);
  assert.deepEqual(await fs.readFile(path.join(dir, 'real')), PAYLOAD);
});

test('a plain write reaches a writable file in an unwritable directory',
  { skip: process.getuid?.() === 0 && 'root ignores the directory mode' }, async (t) => {
    const dir = path.join(await freshDir(t), 'locked');
    await fs.mkdir(dir);
    const target = path.join(dir, 'f');
    await fs.writeFile(target, ORIGINAL);
    await fs.chmod(dir, 0o555);
    try {
      await writeFileOp(plainRun, { path: target, data: PAYLOAD });
      assert.deepEqual(await fs.readFile(target), PAYLOAD);
    } finally { await fs.chmod(dir, 0o755); }
  });

for (const mode of ['plain', 'exclusive']) {
  test(`${mode} write reaches a 250-character filename`, async (t) => {
    const target = path.join(await freshDir(t), 'n'.repeat(250));
    await writeFileOp(plainRun, { path: target, data: PAYLOAD, ...MODES[mode] });
    assert.deepEqual(await fs.readFile(target), PAYLOAD);
  });
}

test('a plain write keeps an existing mode, and a new file gets the normal umask', async (t) => {
  const dir = await freshDir(t);
  const kept = path.join(dir, 'kept');
  await fs.writeFile(kept, ORIGINAL);
  await fs.chmod(kept, ORIGINAL_MODE);
  await writeFileOp(plainRun, { path: kept, data: PAYLOAD });
  assert.equal((await fs.stat(kept)).mode & 0o7777, ORIGINAL_MODE);

  const control = path.join(dir, 'control');
  await fs.writeFile(control, '');
  const made = path.join(dir, 'made');
  await writeFileOp(plainRun, { path: made, data: PAYLOAD });
  assert.equal((await fs.stat(made)).mode, (await fs.stat(control)).mode);
});

// ── the same cuts under bash ─────────────────────────────────────────

const bashHost = {
  ...host,
  spawnPlan: (config, req) => host.spawnPlan(config, { ...req, argv: ['/bin/bash', ...req.argv.slice(1)] }),
};

// INVARIANT: the same result across shells.
for (const mode of Object.keys(MODES)) {
  test(`${mode} write under bash: every cut leaves the target, the whole payload lands`,
    { skip: !existsSync('/bin/bash') && 'no /bin/bash' }, async (t) => {
      for (const [where, n] of CUTS) {
        const res = await attempt(t, mode, makeRunner(cutTransport(bashHost, n), {}, null));
        if (n === LEN) { await assertWritten(res); continue; }
        assert.ok(res.error, `cut ${where}: a partial payload was reported as success`);
        await assertUntouched(res, mode);
      }
    });
}
