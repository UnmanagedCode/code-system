// PINS that a write whose payload does not fully arrive changes nothing: the far
// side knows the size it should receive and checks it before the target is
// touched. Real shells on a temp dir, with the transfer cut by byte count.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { buildWrite, writeFileOp } from '../src/launcher/fileops.mjs';
import { cutTransport } from './cutTransport.mjs';
import { tempStore } from './helpers.mjs';
import { SHELLS, localKind, localShells, poolRunner, until } from './shellFixture.mjs';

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
];
// Past the end of either form of payload.
const NOWHERE = LEN + 100;

const MODES = {
  atomic: { atomic: true },
  exclusive: { exclusive: true },
  plain: {},
};

const cutAt = (t, shell, n) => poolRunner(t, cutTransport(localShells(shell), n));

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
// whole payload succeeds. The code is truthful: `ETRANSPORT` for a cut the
// decoder cannot see, and never `EEXIST` about the write's own partial file.
for (const shell of SHELLS) {
  for (const mode of Object.keys(MODES)) {
    for (const [where, n] of CUTS) {
      test(`${shell}: ${mode} write, payload cut ${where}`, async (t) => {
        const res = await attempt(t, mode, cutAt(t, shell, n));
        const codes = n % 4 === 0 ? ['ETRANSPORT'] : ['ETRANSPORT', 'EUNKNOWN'];
        assert.ok(codes.includes(res.error?.code), `${res.error?.code}: ${res.error?.message}`);
        await assertUntouched(res, mode);
      });
    }
    test(`${shell}: ${mode} write, whole payload through the same client`, async (t) => {
      await assertWritten(await attempt(t, mode, cutAt(t, shell, NOWHERE)));
    });
  }
}

// ── the check does not trust the decoder, or any other step ──────────

const realBase64 = execFileSync('/bin/sh', ['-c', 'command -v base64'], { encoding: 'utf8' }).trim();

/** A runner whose `PATH` finds `body` under `tool` before the real one. */
async function shimmed(t, tool, body) {
  const store = await tempStore();
  t.after(() => store.cleanup());
  await fs.writeFile(path.join(store.dir, tool), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return poolRunner(t, localShells('/bin/sh', { PATH: `${store.dir}:${process.env.PATH}` }));
}

const SHIMS = [
  ['base64 emits half and exits 0', 'base64', `${realBase64} "$@" | head -c ${PAYLOAD.length / 2}`, ['atomic', 'exclusive', 'plain']],
  ['base64 is killed', 'base64', `${realBase64} "$@" | head -c 1000\nkill -9 $$`, ['atomic', 'exclusive', 'plain']],
  ['stat fails', 'stat', 'exit 1', ['exclusive', 'plain']],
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
        // 0644 starts no `chmod`.
        path: target, data: PAYLOAD, mode: tool === 'chmod' ? 0o100755 : 0o100644, ...MODES[mode],
      }));
      await assertUntouched({ dir: store.dir, target, staged: rec.staged }, mode);
    });
  }
}

// ── a kill between the steps ─────────────────────────────────────────

const plainRun = poolRunner({ after }, localShells());

const size = (p) => fs.stat(p).then(s => s.size, () => 0);

// INVARIANT: `atomic` and plain targets survive the script being killed before
// it publishes (a stray temp file is allowed), and the plain staging file, which
// sits in a shared directory, is readable by its owner alone.
for (const mode of ['atomic', 'plain']) {
  test(`${mode} write killed with a prefix landed leaves the target`, async (t) => {
    const store = await tempStore();
    t.after(() => store.cleanup());
    const target = path.join(store.dir, 'target');
    await fs.writeFile(target, ORIGINAL);
    await fs.chmod(target, ORIGINAL_MODE);
    const ac = new AbortController();
    // Delivers a prefix, and the script waits for the rest.
    const rec = recording((op) => plainRun({ ...op, payload: op.payload.subarray(0, MID), signal: ac.signal }));
    const outcome = writeFileOp(rec.run, { path: target, data: PAYLOAD, ...MODES[mode] })
      .then(() => null, e => e);
    await until(() => rec.staged.length > 0, 'the script');
    const [temp] = rec.staged;
    t.after(() => fs.rm(temp, { force: true }));
    await until(async () => await size(temp) > 0, 'the prefix');
    if (mode === 'plain') assert.equal((await fs.stat(temp)).mode & 0o7777, 0o600);
    ac.abort();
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
  const { script, payload } = buildWrite({ path: target, data: PAYLOAD, exclusive: true, nonce: 'n0' });
  const lines = script.split('\n');
  const unguarded = lines.filter(l => !(l.startsWith('if [ -e "$p" ]') && l.includes('printf')));
  assert.equal(unguarded.length, lines.length - 1, 'exactly the pre-check was removed');
  const res = await plainRun({ script: unguarded.join('\n'), payload });
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /CCERR-n0 EEXIST/);
  assert.equal(await fs.readFile(target, 'utf8'), ORIGINAL);
});

// ── correct writes ───────────────────────────────────────────────────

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

// PINS that an atomic write gives exactly the mode asked for, whatever umask the file shell
// has, and leaves that umask as it was.
for (const shell of SHELLS) {
  for (const umask of ['0077', '0000']) {
    test(`an atomic write under ${shell} with umask ${umask} gives the exact mode`, async (t) => {
      const dir = await freshDir(t);
      const kind = localKind(dir, { shell, before: `umask ${umask}` });
      const run = poolRunner(t, kind.transport, { remoteId: 'alpha' });
      for (const mode of [0o644, 0o600, 0o444, 0o755]) {
        const target = path.join(dir, mode.toString(8));
        await writeFileOp(run, { path: target, data: PAYLOAD, mode: 0o100000 | mode, atomic: true });
        assert.equal(((await fs.stat(target)).mode & 0o7777).toString(8), mode.toString(8));
        assert.ok((await fs.readFile(target)).equals(PAYLOAD));
        assert.equal((await run({ script: 'umask' })).stdout.toString().trim(), umask);
      }
      assert.equal(await kind.opened(), 1, 'one shell served all of it');
    });
  }
}

// ── no completion line, no success ───────────────────────────────────

/** An existing target (none for `exclusive`), removed with its directory. */
async function targetFor(t, mode) {
  const dir = await freshDir(t);
  const target = path.join(dir, 'target');
  if (mode !== 'exclusive') {
    await fs.writeFile(target, ORIGINAL);
    await fs.chmod(target, ORIGINAL_MODE);
  }
  return { dir, target };
}

// INVARIANT: only this write's own completion line counts; anything else on
// stdout does not.
test('exit 0 with unrelated stdout is refused', async () => {
  const chatty = async () => ({ code: 0, stdout: Buffer.from('Welcome\nCCDONE-000000000000\n'), stderr: '' });
  await assert.rejects(writeFileOp(chatty, { path: '/x', data: Buffer.from('x') }),
    (e) => e.code === 'ETRANSPORT');
});

// ── the staging path, and a dangling target ──────────────────────────

/** Puts an entry at the staging path a plain write names, before it runs. */
function planting(run, plant) {
  const staged = [];
  return {
    staged,
    run: async (req) => {
      const t = /^t='(.*)'$/m.exec(req.script)[1];
      staged.push(t);
      await plant(t);
      return run(req);
    },
  };
}

const PLANTS = [
  ['a symlink to the target', (entry, target) => fs.symlink(target, entry),
    async (entry, target) => assert.equal(await fs.readlink(entry), target)],
  ['a symlink to a device', (entry) => fs.symlink('/dev/null', entry),
    async (entry) => assert.equal(await fs.readlink(entry), '/dev/null')],
  ['a regular file', (entry) => fs.writeFile(entry, 'theirs'),
    async (entry) => assert.equal(await fs.readFile(entry, 'utf8'), 'theirs')],
];

// INVARIANT: a plain write never writes to, or deletes, an entry already at its
// staging path, and leaves the target alone.
for (const shell of SHELLS) {
  const run = poolRunner({ after }, localShells(shell));
  for (const [what, plant, intact] of PLANTS) {
    test(`plain write under ${shell} refuses a staging path that is ${what}`, async (t) => {
      const { target } = await targetFor(t, 'plain');
      const planted = planting(run, (entry) => plant(entry, target));
      t.after(async () => { for (const s of planted.staged) await fs.rm(s, { force: true }); });
      await assert.rejects(writeFileOp(planted.run, { path: target, data: PAYLOAD }),
        (e) => { assert.equal(e.code, 'EUNKNOWN', e.message); return true; });
      await intact(planted.staged[0], target);
      assert.equal(await fs.readFile(target, 'utf8'), ORIGINAL);
    });
  }

  // INVARIANT: the open itself is exclusive, so an entry that appears after the
  // existence test is still not followed.
  test(`plain write under ${shell}: noclobber alone refuses a planted symlink`, async (t) => {
    const { target } = await targetFor(t, 'plain');
    const guard = '[ ! -e "$t" ] && [ ! -L "$t" ] && ';
    // Checked outside the runner: thrown in there, it would pass as the
    // rejection this test expects.
    let removed = false;
    const planted = planting((req) => {
      removed = req.script.includes(guard);
      return run({ ...req, script: req.script.replace(guard, '') });
    }, (entry) => fs.symlink(target, entry));
    t.after(async () => { for (const s of planted.staged) await fs.rm(s, { force: true }); });
    await assert.rejects(writeFileOp(planted.run, { path: target, data: PAYLOAD }),
      (e) => { assert.equal(e.code, 'EUNKNOWN', e.message); return true; });
    assert.equal(removed, true, 'the existence test was there to remove');
    assert.equal(await fs.readlink(planted.staged[0]), target);
    assert.equal(await fs.readFile(target, 'utf8'), ORIGINAL);
  });

  // INVARIANT: `exclusive` treats a dangling symlink as existing — `EEXIST`,
  // the link left alone and nothing created through it — both at the pre-check
  // and at the noclobber refusal behind it.
  for (const guarded of [true, false]) {
    test(`exclusive write under ${shell} over a dangling symlink, ${guarded ? 'whole script' : 'pre-check removed'}`,
      async (t) => {
        const dir = await freshDir(t);
        const link = path.join(dir, 'link');
        await fs.symlink(path.join(dir, 'gone'), link);
        let removed = 0;
        const unguard = (req) => {
          if (guarded) return run(req);
          const lines = req.script.split('\n');
          const kept = lines.filter(l => !(l.startsWith('if [ -e "$p" ]') && l.includes('printf')));
          removed = lines.length - kept.length;
          return run({ ...req, script: kept.join('\n') });
        };
        await assert.rejects(writeFileOp(unguard, { path: link, data: PAYLOAD, exclusive: true }),
          (e) => { assert.equal(e.code, 'EEXIST', e.message); return true; });
        assert.equal(removed, guarded ? 0 : 1);
        assert.deepEqual(await fs.readdir(dir), ['link']);
        assert.equal(await fs.readlink(link), path.join(dir, 'gone'));
      });
  }
}

// ── the rest of the write's contract ─────────────────────────────────

// INVARIANT: a copy that fails is reported, removes the staging file, and never
// removes or replaces the target. Its bytes are not asserted: the redirect has
// truncated it before `cat` runs.
test('plain write with a failing cat removes the staging file and keeps the target entry', async (t) => {
  const run = await shimmed(t, 'cat', 'exit 1');
  const { dir, target } = await targetFor(t, 'plain');
  const before = await fs.stat(target);
  const rec = recording(run);
  await assert.rejects(writeFileOp(rec.run, { path: target, data: PAYLOAD }));
  assert.equal(rec.staged.length, 1);
  assert.equal(await exists(rec.staged[0]), false, 'the staging file was left behind');
  assert.deepEqual(await fs.readdir(dir), ['target']);
  const after = await fs.stat(target);
  assert.deepEqual([after.ino, after.mode], [before.ino, before.mode]);
});

// INVARIANT: an explicit mode on a plain write is applied, to a new file and
// over an existing one.
test('a plain write honours an explicit mode', async (t) => {
  const { dir, target } = await targetFor(t, 'plain');
  const made = path.join(dir, 'made');
  for (const [p, mode] of [[made, 0o100640], [target, 0o100604]]) {
    await writeFileOp(plainRun, { path: p, data: PAYLOAD, mode });
    assert.equal((await fs.stat(p)).mode & 0o7777, mode & 0o7777);
  }
});

// ── killed at a step ─────────────────────────────────────────────────

const STEPS = [
  ['atomic', 'base64', {}],
  ['plain', 'base64', {}],
  ['exclusive', 'base64', {}],
  ['atomic', 'chmod', { mode: 0o100755 }],
  ['atomic', 'mv', {}],
  ['plain', 'cat', {}],
  ['plain', 'chmod', { mode: 0o100644 }],
  ['exclusive', 'stat', {}],
  ['exclusive', 'chmod', { mode: 0o100644 }],
];

// INVARIANT: a script killed at any step is not a success, and is never a fact about the
// path.
for (const [mode, tool, opts] of STEPS) {
  test(`${mode} write killed at ${tool} is refused`, async (t) => {
    const ran = path.join(await freshDir(t), 'ran');
    const rec = recording(await shimmed(t, tool, `: > '${ran}'\nkill -9 $PPID`));
    const { target } = await targetFor(t, mode);
    t.after(async () => { for (const s of rec.staged) await fs.rm(s, { force: true }); });
    await assert.rejects(writeFileOp(rec.run, { path: target, data: PAYLOAD, ...MODES[mode], ...opts }), (e) => {
      assert.ok(['ETRANSPORT', 'EUNKNOWN'].includes(e.code), `${e.code}: ${e.message}`);
      return true;
    });
    assert.equal(await exists(ran), true, 'the shim ran');
    if (mode === 'atomic') {
      assert.equal(await fs.readFile(target, 'utf8'), ORIGINAL);
      assert.equal((await fs.stat(target)).mode & 0o7777, ORIGINAL_MODE);
    }
  });
}

// INVARIANT: a `chmod` that fails refuses the write in every mode, and a plain
// write has removed its staging file by then.
for (const mode of ['exclusive', 'plain']) {
  test(`${mode} write is refused when chmod fails`, async (t) => {
    const rec = recording(await shimmed(t, 'chmod', 'exit 1'));
    const { target } = await targetFor(t, mode);
    await assert.rejects(writeFileOp(rec.run, { path: target, data: PAYLOAD, mode: 0o100644, ...MODES[mode] }));
    assert.equal(rec.staged.length, mode === 'plain' ? 1 : 0);
    for (const s of rec.staged) assert.equal(await exists(s), false, `${s} was left behind`);
  });
}

// ── exit 0 without the completion line ───────────────────────────────

// INVARIANT: with no refusal of ours on stderr, a missing completion line is
// `ETRANSPORT`, whatever else the far side printed there.
test('exit 0 with untagged stderr and no completion line is ETRANSPORT', async () => {
  const noisy = async () => ({ code: 0, stdout: Buffer.alloc(0), stderr: 'x: File exists\n' });
  await assert.rejects(writeFileOp(noisy, { path: '/x', data: Buffer.from('x') }), (e) => {
    assert.equal(e.code, 'ETRANSPORT', e.message);
    assert.doesNotMatch(`${e.message}\n${e.stderr}`, /CCERR/);
    return true;
  });
});

// INVARIANT: a tagged refusal under exit 0 whose stderr holds nothing but the
// tag line still carries its code, and a message naming the path.
test('a bare tag line reported as exit 0 keeps its code and names the path', async () => {
  const bare = async ({ script }) => ({
    code: 0, stdout: Buffer.alloc(0), stderr: `CCERR-${/CCERR-([0-9a-f]+) /.exec(script)[1]} EACCES\n`,
  });
  await assert.rejects(writeFileOp(bare, { path: '/some/target', data: Buffer.from('x') }), (e) => {
    assert.equal(e.code, 'EACCES', e.message);
    assert.match(e.message, /\/some\/target/);
    return true;
  });
});
