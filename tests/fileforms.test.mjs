// THE SHORT FORMS OF A FILE OPERATION against today's command: the same answer, or
// today's command itself. Both run through the production `readFileOp`/`writeFileOp`
// on a held shell that stands in for Git Bash (gitBash.mjs).
//
// Every test names the invariant it pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { buildOpCommand } from '../src/launcher/channel.mjs';
import { NOT_GIT_BASH, SHORT_WRITE_MAX_BYTES, shortWrite } from '../src/launcher/fileforms.mjs';
import { writeFileOp } from '../src/launcher/fileops.mjs';
import { gitBash, treeOf } from './gitBash.mjs';

const isRoot = process.getuid?.() === 0;
const SHELLS = { 'bash as sh': ['/bin/bash', '--posix'], bash: ['/bin/bash'] };

// One write, both ways, each in a folder of its own that `arrange` filled: the answer,
// the folder afterwards, whether the form was offered, and the status it fell back with.
async function bothWays(t, { shell, name = 'f', arrange = async () => {}, shims = {}, form = shortWrite, ...req }) {
  const one = async (short) => {
    const g = await gitBash(t, { shell });
    await arrange(g.dir);
    for (const [tool, script] of Object.entries(shims)) await g.shim(tool, script);
    const fell = [];
    const error = await writeFileOp(g.run, {
      path: g.at(name), mode: null, atomic: true, ...req, short, onFellBack: (code) => fell.push(code),
    }).then(() => null, e => e);
    const text = (s) => String(s).replaceAll(g.root, 'ROOT').replace(/\.\d+\.\d+\.tmp/g, '.TMP');
    return {
      answer: error && { code: error.code, message: text(error.message), stderr: text(error.stderr), exitCode: error.exitCode },
      tree: await treeOf(g.dir), offered: g.offered.some(Boolean), fell,
    };
  };
  const [short, today] = [await one(form), await one(null)];
  assert.equal(today.offered, false);
  return { short, today };
}

const same = ({ short, today }, what) => {
  assert.deepEqual(short.answer, today.answer, `${what}: the answer`);
  assert.deepEqual(short.tree, today.tree, `${what}: the folder afterwards`);
};

// ── the short write ──────────────────────────────────────────────────

const ALL_BYTES = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

for (const [title, shell] of Object.entries(SHELLS)) {
  // PINS that a short write is today's atomic write: the same bytes, mode, and link
  // behaviour, with nothing left beside the target and no second op.
  test(`a short write leaves what today's leaves (${title})`, async (t) => {
    const existing = async (dir) => fs.writeFile(path.join(dir, 'f'), 'old', { mode: 0o600 });
    const cases = {
      'every byte value': { data: ALL_BYTES },
      'every byte value, first': { data: Buffer.concat([ALL_BYTES.subarray(0x2d), ALL_BYTES]) },
      empty: { data: Buffer.alloc(0) },
      'percent and backslash': { data: Buffer.from("%s %d%% \\n \\055 \\\\ '%'") },
      'a leading dash': { data: Buffer.from('-v x') },
      'a line that reads as the framing': { data: Buffer.from("go\nno\nCCRDY-1\n'; exit 9\n") },
      'over an existing file, no mode': { data: Buffer.from('new'), arrange: existing },
      'over an existing file, with a mode': { data: Buffer.from('new'), arrange: existing, mode: 0o100755 },
      'with a special mode': { data: Buffer.from('new'), mode: 0o4711 },
      'over a link': {
        data: Buffer.from('new'), arrange: async (dir) => { await fs.writeFile(path.join(dir, 'g'), 'g'); await fs.symlink('g', path.join(dir, 'f')); },
      },
      'a hostile name': { data: Buffer.from('new'), name: "-n '$(x)' * é", mode: 0o644 },
    };
    for (const [what, c] of Object.entries(cases)) {
      const both = await bothWays(t, { shell, ...c });
      assert.equal(both.today.answer, null, what);
      same(both, what);
      assert.equal(both.short.offered, true, what);
      assert.deepEqual(both.short.fell, [], what);
    }
  });
}

// PINS the bound: the largest body goes as the short form and arrives whole, and one
// over it, or a write the form does not know, is sent today's command.
test('a short write is offered only for what it can do', async (t) => {
  const most = Buffer.alloc(SHORT_WRITE_MAX_BYTES, 'a');
  const offered = {
    'the largest body': { data: most },
    'the largest body in octal': { data: Buffer.alloc(Math.floor(SHORT_WRITE_MAX_BYTES / 4), 0xff) },
  };
  const not = {
    'one byte over': { data: Buffer.concat([most, Buffer.from('a')]) },
    'one byte over in octal': { data: Buffer.alloc(Math.floor(SHORT_WRITE_MAX_BYTES / 4) + 1, 0xff) },
    exclusive: { data: Buffer.from('x'), atomic: false, exclusive: true },
    plain: { data: Buffer.from('x'), atomic: false },
    'a path that is not normal': { data: Buffer.from('x'), name: './f' },
    'a newline in the path': { data: Buffer.from('x'), name: 'a\nb' },
  };
  for (const [what, c] of Object.entries({ ...offered, ...not })) {
    // `path.join` would tidy the name.
    const req = c.name === './f' ? { ...c, form: (o) => shortWrite({ ...o, path: o.path.replace(/\/f$/, '/./f') }) } : c;
    const both = await bothWays(t, req);
    assert.equal(both.today.answer, null, what);
    same(both, what);
    assert.equal(both.short.offered, what in offered, what);
    assert.deepEqual(both.short.fell, [], what);
  }
});

// PINS that a short write that cannot be done answers as today's does, error text
// included, with the target unchanged and no temp file, and that today's command was
// asked exactly once.
test("a short write that fails gives today's answer", async (t) => {
  const old = async (dir) => fs.writeFile(path.join(dir, 'f'), 'old');
  const data = Buffer.from('new');
  const cases = {
    'the parent is missing': { name: 'a/b/f', done: true },
    'the parent is a file': { name: 'f/x', arrange: old },
    'the target is a folder': { arrange: (dir) => fs.mkdir(path.join(dir, 'f')) },
    'the target is a link to a folder': {
      arrange: async (dir) => { await fs.mkdir(path.join(dir, 'd')); await fs.symlink('d', path.join(dir, 'f')); },
    },
    'the temp name is too long': { name: 'n'.repeat(250) },
    'chmod fails': { arrange: old, mode: 0o644, shims: { chmod: 'echo "chmod: no" >&2; exit 1' } },
    'mv fails': { arrange: old, mode: 0o644, shims: { mv: 'echo "mv: cannot move: Device or resource busy" >&2; exit 1' } },
    ...(isRoot ? {} : {
      'the parent is not writable': { arrange: async (dir) => { await old(dir); await fs.chmod(dir, 0o555); } },
    }),
  };
  for (const [what, { done = false, ...c }] of Object.entries(cases)) {
    const both = await bothWays(t, { data, ...c });
    assert.equal(both.today.answer === null, done, what);
    same(both, what);
    assert.equal(both.short.offered, true, what);
    assert.equal(both.short.fell.length, 1, `${what}: it fell back once`);
    assert.doesNotMatch(JSON.stringify(both.short.tree), /\.tmp/, `${what}: no temp file`);
  }
});

// PINS that a body `printf` could not write whole is never installed.
test('a short write to a full disk does not reach the target', async (t) => {
  const g = await gitBash(t);
  await fs.writeFile(g.at('f'), 'old');
  await fs.symlink('/dev/full', g.at('full'));
  const seen = [];
  await writeFileOp(async (req) => {
    if (!req.short) seen.push((await fs.readFile(g.at('f'))).toString());
    return g.run(req);
  }, {
    path: g.at('f'), data: Buffer.from('new'), mode: 0o644, atomic: true,
    short: (o) => shortWrite({ ...o, tmpPath: g.at('full') }), onFellBack: (code) => seen.push(code),
  });
  assert.equal(seen.length, 2, 'it fell back, and once');
  assert.equal(seen[1], 'old', 'the target was unchanged when today\'s command was asked');
  assert.deepEqual((await treeOf(g.dir)).map(([name, , what]) => [name, what]), [['f', 'new']]);
});

// PINS that the status which says "not Git Bash" is that alone, and that the write is
// then today's.
test('a shell that is not Git Bash declines the short write', async (t) => {
  for (const [ostype, fell] of [['cygwin', []], ['msys', []], ['linux-gnu', [NOT_GIT_BASH]]]) {
    const g = await gitBash(t, { ostype });
    const codes = [];
    await writeFileOp(g.run, { path: g.at('f'), data: Buffer.from('new'), atomic: true, short: shortWrite, onFellBack: (c) => codes.push(c) });
    assert.deepEqual(codes, fell, ostype);
    assert.deepEqual((await treeOf(g.dir)).map(([name, , what]) => [name, what]), [['f', 'new']], ostype);
  }
});

// PINS that a connection cut inside the command, or before the commit, changes nothing:
// the target is never short or mixed, and no temp file stays.
test('a short write cut anywhere changes nothing', async (t) => {
  const g = await gitBash(t);
  const data = Buffer.from('new contents\n'.repeat(500));
  const form = shortWrite({ path: g.at('f'), tmpPath: g.at('f.tmp'), mode: 0o644, data, mark: 'DONE' });
  const text = buildOpCommand({ nonce: 'n', token: 'tok', steps: form.steps });
  const eighths = Array.from({ length: 9 }, (_, i) => text.slice(0, Math.floor((text.length * i) / 8)));
  for (const [sent, expected] of [
    ...eighths.map(cut => [cut, 'old']), [`${text}no\n`, 'old'], [`${text}go\n`, data.toString()],
  ]) {
    await fs.writeFile(g.at('f'), 'old');
    spawnSync('/bin/bash', ['--posix'], { input: sent, env: g.env });
    assert.deepEqual((await treeOf(g.dir)).map(([name, , what]) => [name, what]), [['f', expected]], `${sent.length} of ${text.length} bytes`);
  }
});
