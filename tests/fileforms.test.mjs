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
import { NOT_GIT_BASH, SHORT_READ_ARCHIVE_KIB, SHORT_WRITE_MAX_BYTES, shortRead, shortWrite } from '../src/launcher/fileforms.mjs';
import { readFileOp, writeFileOp } from '../src/launcher/fileops.mjs';
import { MAX_FILE_BYTES } from '../src/launcher/protocol.mjs';
import { gitBash, gitBashSession, realTool, treeOf, until } from './gitBash.mjs';
import { readLauncherDiagnostics } from './launcherDiagnostics.mjs';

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

// ── the short read ───────────────────────────────────────────────────

const answerOf = (promise) => promise.then(
  ({ data, ...rest }) => ({ ...rest, data: data.toString('latin1') }),
  e => ({ code: e.code, message: e.message, stderr: e.stderr, exitCode: e.exitCode }),
);

// One read, both ways, and what the short one was: offered, and how often it fell back.
async function readBothWays(g, req, form = shortRead) {
  const before = g.offered.length;
  let fell = 0;
  const short = await answerOf(readFileOp(g.run, { ...req, short: form, onFellBack: () => { fell += 1; } }));
  const offered = g.offered.slice(before);
  const today = await answerOf(readFileOp(g.run, req));
  assert.deepEqual(short, today);
  return { answer: short, offered: offered.some(Boolean), dispatches: offered.length, fell };
}

const KIB = 1024;

for (const [title, shell] of Object.entries(SHELLS)) {
  // PINS that a short read answers what today's does, content, size, mode and binary
  // flag, in one op and without today's script.
  test(`a short read answers what today's does (${title})`, async (t) => {
    const g = await gitBash(t, { shell });
    const files = {
      empty: ['', 0o644], 'every byte value': [ALL_BYTES, 0o600], crlf: ['one\r\ntwo\r\n', 0o4755],
      'a text like the mark': ['CCOLD-000000000000CCDONE-000000000000\n', 0o644],
      'one block': [Buffer.alloc(512, 'x'), 0o644], 'one block and a byte': [Buffer.alloc(513, 'x'), 0o444],
      ['n'.repeat(150)]: ['long name', 0o644], 'back\\slash\\101 \\n': ['escapes', 0o644],
      "-v '$(x)' * é\nnew line": ['hostile', 0o644],
      'just under the bound': [Buffer.alloc(500 * KIB, ALL_BYTES), 0o644],
    };
    for (const [name, [data, mode]] of Object.entries(files)) {
      await fs.writeFile(g.at(name), data);
      await fs.chmod(g.at(name), mode);
      const { answer, ...how } = await readBothWays(g, { path: g.at(name) });
      assert.deepEqual([answer.data, answer.mode], [Buffer.from(data).toString('latin1'), 0o100000 | mode], name);
      assert.deepEqual(how, { offered: true, dispatches: 1, fell: 0 }, name);
    }
    await fs.symlink('crlf', g.at('link'));
    for (const path of [g.at('link'), '/proc/self/status']) {
      const { answer, ...how } = await readBothWays(g, { path });
      assert.equal(answer.mode & 0o170000, 0o100000, path);
      assert.deepEqual(how, { offered: true, dispatches: 1, fell: 0 }, path);
    }
  });
}

// PINS that what the form does not read, today's script reads behind it, in the same op
// and with today's answer and error text.
test("a short read that cannot be done gives today's answer in the same op", async (t) => {
  const g = await gitBash(t);
  await fs.writeFile(g.at('over the bound'), Buffer.alloc(513 * KIB, ALL_BYTES));
  await fs.writeFile(g.at('over the cap'), '');
  await fs.truncate(g.at('over the cap'), MAX_FILE_BYTES + 1);
  await fs.symlink('nowhere', g.at('broken link'));
  const expected = {
    'over the bound': undefined, 'over the cap': 'EFBIG', missing: 'ENOENT', 'broken link': 'ENOENT', '': 'EISDIR',
  };
  if (!isRoot) {
    await fs.writeFile(g.at('unreadable'), 'x', { mode: 0 });
    expected.unreadable = 'EACCES';
  }
  for (const [name, code] of Object.entries(expected)) {
    const { answer, ...how } = await readBothWays(g, { path: g.at(name) });
    assert.equal(answer.code, code, name);
    assert.deepEqual(how, { offered: true, dispatches: 1, fell: 1 }, name);
  }
});

// PINS where the bound lies: it is the archive's, so the largest file that goes as the
// short form is smaller by its header, the end blocks and, for a long name, that name's
// entry. One byte more is today's.
test('the bound of a short read is that of its archive', async (t) => {
  const g = await gitBash(t);
  const BLOCK = 512;
  for (const name of ['f', 'n'.repeat(150)]) {
    const file = g.at(name);
    const nameBlocks = file.length > 100 ? 1 + Math.ceil((file.length + 1) / BLOCK) : 0;
    const largest = SHORT_READ_ARCHIVE_KIB * KIB - (1 + 2 + nameBlocks) * BLOCK;
    for (const [size, fell] of [[largest, 0], [largest + 1, 1]]) {
      await fs.writeFile(file, Buffer.alloc(size, 'x'));
      const { answer, ...how } = await readBothWays(g, { path: file });
      assert.equal(answer.size, size);
      assert.deepEqual(how, { offered: true, dispatches: 1, fell }, `${name}, ${size} bytes`);
    }
  }
});

// PINS that a file which changes while the real `tar` reads it is not answered from the
// archive, but read again by today's script. The change comes after `tar` has written
// its first record, and an append is repeated until the change time shows it.
test("a short read of a file that changes under it gives today's answer", async (t) => {
  const old = Buffer.alloc(100 * KIB, 'x');
  for (const [what, change] of Object.entries({
    grows: 'c=$(stat -c %z "$F"); while [ "$(stat -c %z "$F")" = "$c" ]; do printf more >> "$F"; done',
    shrinks: 'truncate -s 50000 "$F"',
  })) {
    const g = await gitBash(t);
    await fs.writeFile(g.at('f'), old);
    await fs.writeFile(path.join(g.root, 'change'), `F='${g.at('f')}'\n${change}\n`);
    await g.shim('tar', `exec "$REAL" --checkpoint=1 --checkpoint-action="exec=[ -e '${g.root}/changed' ] || { : > '${g.root}/changed'; sh '${g.root}/change'; }" "$@"`);
    const { answer, ...how } = await readBothWays(g, { path: g.at('f') });
    const now = await fs.readFile(g.at('f'));
    assert.notEqual(now.length, old.length, `it ${what}`);
    assert.equal(answer.data, now.toString('latin1'), what);
    assert.deepEqual(how, { offered: true, dispatches: 1, fell: 1 }, what);
  }
});

// PINS the same for a `tar` that is missing, or fails before, in the middle of or after
// its output.
test('a short read without a working tar is today\'s', async (t) => {
  const tools = await fs.mkdtemp(path.join(process.env.TMPDIR ?? '/tmp', 'code-system-notar-'));
  t.after(() => fs.rm(tools, { recursive: true, force: true }));
  for (const name of ['sh', 'stat', 'tail', 'head', 'base64']) await fs.symlink(realTool(name), path.join(tools, name));
  const data = Buffer.alloc(100 * KIB, ALL_BYTES);
  const shims = {
    missing: null,
    'fails at once': 'echo "tar: unknown option" >&2; exit 64',
    'fails halfway': '"$REAL" "$@" | head -c 40000; exit 2',
    'fails at the end': '"$REAL" "$@"; exit 1',
  };
  for (const [what, shim] of Object.entries(shims)) {
    const g = await gitBash(t, shim === null ? { PATH: tools } : {});
    if (shim !== null) await g.shim('tar', shim);
    await fs.writeFile(g.at('f'), data);
    const { answer, ...how } = await readBothWays(g, { path: g.at('f') });
    assert.equal(answer.data, data.toString('latin1'), what);
    assert.deepEqual(how, { offered: true, dispatches: 1, fell: 1 }, what);
  }
});

// PINS that output which is not one whole file is never an answer: today's command is
// asked, once, as an op of its own.
test('a short read whose archive is not whole is asked again', async (t) => {
  const data = Buffer.alloc(100 * KIB, 'x');
  const shims = {
    'no output': 'exit 0',
    'cut in the header': '"$REAL" "$@" | head -c 300',
    'cut in the file': '"$REAL" "$@" | head -c 40000',
    'cut behind the file': `"$REAL" "$@" | head -c ${512 + 100 * KIB}`,
    'a garbled header': '"$REAL" "$@" | { head -c 124; printf 7; tail -c +2; }',
    'something ahead of it': 'echo hello; "$REAL" "$@"',
    'not a regular file': '"$REAL" --format=gnu -cPf - /dev/null',
  };
  for (const [what, shim] of Object.entries(shims)) {
    const g = await gitBash(t);
    await g.shim('tar', shim);
    await fs.writeFile(g.at('f'), data);
    const { answer, ...how } = await readBothWays(g, { path: g.at('f') });
    assert.equal(answer.data, data.toString('latin1'), what);
    assert.deepEqual(how, { offered: true, dispatches: 2, fell: 1 }, what);
  }
});

// PINS that a killed read is a failed one, never a short file and never "no such file".
test('a short read that is killed is refused', async (t) => {
  for (const [what, shim] of Object.entries({
    'before any output': 'kill -KILL $PPID', 'in the file': '"$REAL" "$@" | head -c 40000; kill -KILL $PPID',
  })) {
    const g = await gitBash(t);
    await g.shim('tar', shim);
    await fs.writeFile(g.at('f'), Buffer.alloc(100 * KIB, 'x'));
    const answer = await answerOf(readFileOp(g.run, { path: g.at('f'), short: shortRead }));
    assert.equal(answer.exitCode, 137, what);
    assert.notEqual(answer.code, 'ENOENT', what);
    assert.equal(g.offered.length, 1, `${what}: not asked again`);
  }
});

// PINS that a ranged read is today's.
test('a ranged read is not offered the short form', async (t) => {
  const g = await gitBash(t);
  await fs.writeFile(g.at('f'), 'some contents');
  assert.equal((await readBothWays(g, { path: g.at('f'), offset: 0 })).offered, true, 'offset 0 is the whole file');
  for (const range of [{ offset: 3 }, { length: 4 }, { offset: 2, length: 3 }, { length: 0 }]) {
    const { offered, dispatches } = await readBothWays(g, { path: g.at('f'), ...range });
    assert.deepEqual([offered, dispatches], [false, 1], JSON.stringify(range));
  }
});

// PINS who is offered it, a machine known to be Windows, and that a fallback is counted
// where an operator can see it.
test('only a known Windows remote is offered the short read, and a fallback is counted', async (t) => {
  const g = await gitBashSession(t);
  const count = path.join(g.root, 'archived');
  await fs.writeFile(count, '');
  await g.shim('tar', `echo x >> '${count}'; exec "$REAL" "$@"`);
  await fs.writeFile(g.at('f'), 'x');
  const archived = async () => (await fs.readFile(count, 'utf8')).length / 2;
  for (const [remoteId, runs] of [['git-bash', 1], ['cmd', 1], ['posix', 0], ['undefined', 0]]) {
    const before = await archived();
    assert.equal((await g.ask({ type: 'readFile', id: remoteId, remoteId, path: g.at('f') }))?.type, 'end');
    assert.equal(await archived() - before, runs, remoteId);
  }
  assert.equal((await g.ask({ type: 'readFile', id: 'none', remoteId: 'cmd', path: g.at('none') }))?.code, 'ENOENT');
  await g.session.shutdown();
  const { fellBack, problems } = readLauncherDiagnostics(g.warnings.join('\n'));
  assert.deepEqual(problems, []);
  assert.equal(fellBack, 1);
});

// PINS that a read that hangs ends as any lost op does: the answer comes at the idle
// limit, and the real reap ends what hangs, by the op's token.
test('a short read whose tar hangs answers ETRANSPORT and is reaped by its token', async (t) => {
  const g = await gitBashSession(t, { idleMs: 800 });
  const pidFile = path.join(g.root, 'pid');
  await g.shim('tar', `echo $$ > '${pidFile}'; while [ -e '${pidFile}' ]; do sleep 0.01; done`);
  await fs.writeFile(g.at('f'), 'x');
  const last = await g.ask({ type: 'readFile', id: 'r', remoteId: 'git-bash', path: g.at('f') });
  assert.deepEqual([last?.type, last?.code], ['error', 'ETRANSPORT']);
  const pid = Number(await fs.readFile(pidFile, 'utf8'));
  assert.ok(await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }), 'it was ended');
  assert.equal(g.reaped.length, 1);
});
