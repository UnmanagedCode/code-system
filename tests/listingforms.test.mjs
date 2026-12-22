// THE SHORT FORMS OF cc's LISTINGS (src/launcher/listingforms.mjs), run by real
// shells beside today's command and held to its bytes. The listing of `/` with drives
// is in tests/rootlisting.test.mjs, which runs both. Every test names the invariant it
// pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shortReadDirs, shortRootReadDir } from '../src/launcher/listingforms.mjs';
import { completeRootListing } from '../src/launcher/rootlisting.mjs';
import { readDirsArgv } from './ccReadDirs.mjs';

const SHELLS = ['/bin/dash', '/bin/bash'];
const ROOT = process.getuid?.() === 0;

async function scratch(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-short-'));
  t.after(async () => {
    await fs.chmod(path.join(dir, 'closed'), 0o700).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function run(shell, argv, env = process.env) {
  const r = spawnSync(argv[0], argv.slice(1).map(a => (a === 'sh' ? shell : a)), { maxBuffer: 1 << 28, env });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr.toString() };
}

// Runs both forms and requires one answer; says whether the short one fell back.
function same(shell, argv, { drives = false, env = process.env } = {}) {
  const today = run(shell, argv, env);
  const form = shortReadDirs(argv, { drives });
  const ran = run(shell, form.argv, env);
  const { fellBack, out } = form.parse(ran.stdout);
  assert.deepEqual([ran.code, ran.stderr], [today.code, today.stderr]);
  // Other tests write in `/tmp` between the two runs, which moves its mtime.
  const comparable = (b) => b?.toString('latin1').replace(/\t[\d.]+(?=\0\0tmp\0)/g, '');
  assert.equal(comparable(out), comparable(today.stdout));
  return fellBack;
}

// A PATH whose `find` logs each start and runs `body` first, `$*` being its words.
async function findShim(dir, body = '') {
  const real = spawnSync('/bin/sh', ['-c', 'command -v find'], { encoding: 'utf8' }).stdout.trim();
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'log');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'find'), `#!/bin/sh\necho x >> '${log}'\n${body}\nexec ${real} "$@"\n`, { mode: 0o755 });
  return {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    starts: async () => {
      const n = (await fs.readFile(log, 'utf8').catch(() => '')).split('x').length - 1;
      await fs.rm(log, { force: true });
      return n;
    },
  };
}
// The short form's own `find` asks for the depth.
const FAILS_SHORT = 'case "$*" in *%d*) echo "find: boom" >&2; exit 1 ;; esac';

const NAMES = ["it's", '"q"', '-dash', 'a\nb', '*', '?', ' blank ', '.hidden', '..odd', '...', 'back\\slash', '#l0', '%d', 'é'];

for (const shell of SHELLS) {
  // PINS that every kind of request is answered with today's bytes, by the short form.
  test(`the short readDirs answers as cc's script does (${shell})`, async (t) => {
    const dir = await scratch(t);
    const at = (name) => path.join(dir, name);
    await fs.mkdir(at('empty'));
    await fs.mkdir(at('many names'));
    for (const n of NAMES) await fs.writeFile(path.join(at('many names'), n), n);
    await fs.writeFile(Buffer.concat([Buffer.from(`${at('many names')}/`), Buffer.from([0xff, 0xfe, 0x80])]), '');
    await fs.symlink('../empty', path.join(at('many names'), 'a link'));
    await fs.writeFile(at('file'), 'x');
    await fs.symlink('empty', at('to-folder'));
    await fs.symlink('nowhere', at('broken'));
    await fs.mkdir(at("it's *"));
    await fs.writeFile(at("it's */in"), '');
    const paths = [
      ...['empty', 'many names', 'file', 'to-folder', 'broken', "it's *", 'missing', 'missing/below', 'file/below'].map(at),
      '/', '/.', '/usr/lib',
    ];
    const each = paths.flatMap(p => [`L${p}`, `S${p}`]);
    for (const request of each) assert.equal(same(shell, readDirsArgv(request)), false, request);
    assert.equal(same(shell, readDirsArgv(...each)), false, 'all in one call');
    assert.equal(same(shell, readDirsArgv(...Array(64).fill(`L${at('many names')}`))), false, '64 requests');
    assert.equal(same(shell, readDirsArgv(`L${at('missing')}`)), false, 'nothing to list');
  });

  // PINS that cc's fence is held against the exact number of entries.
  test(`the fence is exact around 1000 entries (${shell})`, async (t) => {
    const dir = await scratch(t);
    const requests = [];
    // With one hidden entry of each spelling, all three patterns match in some
    // folders, and only one does in others.
    for (const [kind, odd] of [['plain', []], ['odd', ['.a', '..b']]]) {
      for (const n of [999, 1000, 1001, 1002, 1003, 1004]) {
        const folder = path.join(dir, `${kind}${n}`);
        await fs.mkdir(folder);
        const names = [...odd, ...Array.from({ length: n - odd.length }, (_, i) => `f${i}`)];
        await Promise.all(names.map(name => fs.writeFile(path.join(folder, name), '')));
        requests.push(`L${folder}`);
      }
    }
    assert.equal(same(shell, readDirsArgv(...requests)), false);
  });

  // PINS the fallbacks: today's answer, and it is today's command that gave it.
  test(`a folder that cannot be read or searched falls back (${shell})`, { skip: ROOT && 'root reads every folder' }, async (t) => {
    const dir = await scratch(t);
    const closed = path.join(dir, 'closed');
    await fs.mkdir(closed);
    await fs.writeFile(path.join(closed, 'f'), '');
    const { env, starts } = await findShim(dir);
    for (const mode of [0o000, 0o300, 0o600]) {
      await fs.chmod(closed, mode);
      const argv = readDirsArgv('L/usr', `L${closed}`);
      assert.equal(same(shell, argv, { env }), true, mode.toString(8));
      // PINS that it costs no `find` more than today's command alone.
      await starts();
      run(shell, argv, env);
      const today = await starts();
      run(shell, shortReadDirs(argv, { drives: false }).argv, env);
      assert.equal(await starts(), today);
    }
  });

  // The completed listing of `/` globs, so it answers wrongly if the short form
  // leaves `set -f` on. This machine's `/` has mounts of its own to get wrong.
  test(`a failing find falls back, and leaves the shell as today's script needs it (${shell})`, async (t) => {
    const { env } = await findShim(await scratch(t), FAILS_SHORT);
    assert.equal(same(shell, readDirsArgv('L/usr', 'S/nope', 'S/etc'), { env }), true);
    const argv = readDirsArgv('L/.', 'L/usr');
    assert.equal(same(shell, completeRootListing('readDirs', argv), { env, drives: true }), true);
  });

  // PINS the same for the listing of `/` alone, which has a `find` and a glob of its own.
  test(`a failing find of / with its drives falls back (${shell})`, async (t) => {
    const { env } = await findShim(await scratch(t), 'case "$*" in *-prune*) echo "find: boom" >&2; exit 1 ;; esac');
    const argv = completeRootListing('readDir', ['env', 'LC_ALL=C', 'find', '/./.', '-mindepth', '1', '-maxdepth', '1', '-printf', '%y\\t%f\\n']);
    const today = run(shell, argv, env);
    const form = shortRootReadDir(argv);
    const ran = run(shell, form.argv, env);
    assert.deepEqual([ran.code, ran.stderr], [0, '']);
    assert.deepEqual(form.parse(ran.stdout), { fellBack: true, out: today.stdout });
  });

  // PINS the point of it: one `find` for any number of folders that exist.
  test(`find is started once (${shell})`, async (t) => {
    const { env, starts } = await findShim(await scratch(t));
    for (const requests of [['L/usr'], ['L/', 'L/usr', 'L/usr/bin', 'S/etc', 'L/usr/lib', 'L/etc']]) {
      const { code } = run(shell, shortReadDirs(readDirsArgv(...requests), { drives: false }).argv, env);
      assert.deepEqual([code, await starts()], [0, 1]);
    }
    const root = completeRootListing('readDir', ['env', 'LC_ALL=C', 'find', '/./.', '-mindepth', '1', '-maxdepth', '1', '-printf', '%f\\n']);
    assert.deepEqual([run(shell, shortRootReadDir(root).argv, env).code, await starts()], [0, 1]);
  });
}

// PINS which paths the form is never given: the host names an entry from its path.
test('a path that is not plain is not offered the short form', () => {
  for (const p of ['/a/', '/a//b', '//a', '/a/.', '/a/./b', '/a/..', '/../a', '/a\nb', '/./.']) {
    assert.equal(shortReadDirs(readDirsArgv('L/usr', `S${p}`), { drives: false }), null, JSON.stringify(p));
  }
});

// PINS that what is not the form's own output is never read as a listing.
test('an unreadable answer parses to nothing', () => {
  const { parse } = shortReadDirs(readDirsArgv('L/usr', 'S/etc'), { drives: false });
  const self = '0d\t755\t1\t1.0\0\0';
  const good = `l\0s\0r\0${self}.\0${'1f'}\t644\t1\t1.0\0\0x\0${self}etc\0`;
  assert.ok(parse(Buffer.from(good)).out, 'the control');
  for (const [what, text] of Object.entries({
    'nothing at all': '',
    'cut in a record': good.slice(0, -1),
    'cut between fields': `l\0s\0r\0${self}`,
    'a group too few': `l\0s\0r\0${self}.\0`,
    'a group too many, with no drives asked for': `${good}${self}c\0`,
    'an entry before any group': `l\0s\0r\0${self.replace('0d', '1d')}x\0${self}.\0${self}etc\0`,
    'an entry under one that is not listed': `${good}${self.replace('0d', '1d')}x\0`,
    'a head too few': `l\0r\0${self}.\0`,
    'an unknown head': good.replace('s', 'z'),
    'a listing nobody asked for': good.replace('s', 'l'),
  })) assert.deepEqual(parse(Buffer.from(text)), { fellBack: false, out: null }, what);
});
