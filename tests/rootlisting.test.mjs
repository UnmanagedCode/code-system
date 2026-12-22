// THE COMPLETED LISTING OF `/` (src/launcher/rootlisting.mjs), run by real shells.
//
// This machine's `/` lists every mount, so the runs that need one it lacks are given
// stand-ins: a mounts file, a `find` that hides names from the listing of `/`, the
// shell's own look at `/`, which must not see those names either, and one name in `/`
// that only the stand-in `find` and the function's own check can see. The rest of the
// function, and cc's script behind it, run as sent.
// tests/ssh-windows-live.test.mjs asks a real Windows host.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChannelPool } from '../src/launcher/channel.mjs';
import { REGISTERED_KINDS, createTransport } from '../src/launcher/kinds/index.mjs';
import { shortReadDirs, shortRootReadDir } from '../src/launcher/listingforms.mjs';
import { FIND_FUNCTION, MOUNTS_FUNCTION, completeRootListing } from '../src/launcher/rootlisting.mjs';
import { Session } from '../src/launcher/session.mjs';
import { readDirsArgv } from './ccReadDirs.mjs';

const SHELLS = ['/bin/dash', '/bin/bash'];
const readDirArgv = (operand) => [
  'env', 'LC_ALL=C', 'find', operand, '-mindepth', '1', '-maxdepth', '1', '-printf', '%y\\t%m\\t%s\\t%T@\\t%l\\t%f\\n',
];
const HIDDEN = ['etc', 'usr'];
const FENCE = '1000';

// Two mounts that EXIST exactly as `/proc/mounts` spells them, so that only the rule
// for their spelling keeps them out: a name with a real backslash in `/`, and a path
// relative to the directory the script runs in.
const ESCAPED = '/two\\040words';
const RELATIVE = 'Files/Git';

const names = () => readdirSync('/').sort();

// The names a `readDir` answer lists.
const listed = (out) => out.split('\n').filter(Boolean).map(line => line.split('\t').at(-1)).sort();

// A `readDirs` answer for one listed folder: its names, its fence and its end marker.
function readDirsAnswer(out) {
  const records = out.split('\0');
  const start = records.findIndex(r => r.startsWith('#s')) + 2;
  if (records[start] === '#o') return { over: true };
  const end = records.findIndex(r => r.startsWith('#l'));
  const found = [];
  for (let i = start; i < end; i += 3) found.push(records[i + 2]);
  return { over: false, names: found.sort(), code: Number(records[end].slice(2)), stderr: records[end + 1] };
}

function replaceAll(text, from, to) {
  assert.ok(text.includes(from), `the command has ${from}`);
  return text.replaceAll(from, () => to);
}

// The two commands a listing of `/` may go as. `parse` is the host's half of the
// short one, and says whether it ended in today's.
const FORMS = {
  today: (op, argv) => ({ argv: completeRootListing(op, argv), parse: (out) => ({ fellBack: false, out }) }),
  short: (op, argv) => SHORT[op](completeRootListing(op, argv)),
};
const SHORT = { readDirs: (argv) => shortReadDirs(argv, { drives: true }), readDir: shortRootReadDir };
const LISTINGS = Object.keys(FORMS).flatMap(form => SHELLS.map(shell => ({ form, shell, what: `${form}, ${shell}` })));

// `run(shell, op, argv, form)` sends `argv` completed, as `form`, against the stand-ins.
async function standIn(t, { mounts, find = '' }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-rootlist-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'mounts');
  if (mounts) await fs.writeFile(file, mounts.map(m => `dev ${m} ntfs binary 1 1\n`).join(''));
  const real = spawnSync('/bin/sh', ['-c', 'command -v find'], { encoding: 'utf8' }).stdout.trim();
  // The names are hidden where `/./.` holds them, never as mounts of their own.
  await fs.writeFile(path.join(dir, 'find'), [
    '#!/bin/sh',
    'last=',
    'for a do',
    '  shift',
    `  if [ "$a" = /./. ]; then :`,
    find,
    '  fi',
    `  [ "$a" = '${ESCAPED}' ] && a='${dir}/root${ESCAPED}'`,
    '  set -- "$@" "$a"',
    `  [ "$last" = -maxdepth ] && set -- "$@" ${HIDDEN.map(n => `! -path /././${n}`).join(' ')}`,
    '  last=$a',
    'done',
    `exec ${real} "$@"`,
  ].join('\n'), { mode: 0o755 });
  const cwd = path.join(dir, 'cwd');
  await fs.mkdir(path.join(cwd, RELATIVE), { recursive: true });
  await fs.mkdir(path.join(dir, 'root', ESCAPED), { recursive: true });
  const exists = `{ [ -e "$m" ] || [ -e '${dir}/root'"$m" ]; }`;
  const options = { cwd, encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}` } };
  // The fixture itself: the check and the `find` that follow the rules see both.
  for (const m of [ESCAPED, RELATIVE]) {
    const r = spawnSync('/bin/sh', ['-c', `m=$1; ${exists} && find "$m" -maxdepth 0 -printf %f`, 'sh', m], options);
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, path.basename(m), ''], m);
  }
  const seen = names().filter(n => !HIDDEN.includes(n)).map(n => `'/${n}'`).join(' ');
  return (shell, op, argv, form) => {
    const { argv: sent, parse } = FORMS[form](op, argv);
    const script = [['/proc/mounts', file], ['/* /.[!.]*', seen], ['[ -e "$m" ]', exists]]
      .reduce((text, [from, to]) => replaceAll(text, from, to), sent[4]);
    const r = spawnSync(sent[0], [sent[1], shell, sent[3], script, ...sent.slice(5)], options);
    const { fellBack, out } = parse(Buffer.from(r.stdout));
    return { code: r.status, stdout: out?.toString(), stderr: r.stderr, fellBack };
  };
}

const withFence = (argv, fence) => argv.map(a => (a === FENCE ? String(fence) : a));

// `/etc` and `/usr` are the mounts the listing lacks; `/tmp` is one it has. The rest
// must add nothing: `/`, nested, escaped, not absolute, and one that is not there.
const MOUNTS = ['/tmp', '/', '/etc', '/usr', '/etc', '/usr/lib', ESCAPED, RELATIVE, '/no-such-drive'];

for (const { form, shell, what } of LISTINGS) {
  const short = form === 'short';

  // PINS what is added and what is not, in both commands' own formats: a name
  // `/proc/mounts` escapes and a word that is no absolute path are skipped although
  // they exist, and a mount that cannot be stat'd is left out without failing the listing.
  test(`missing mounts are added once, and nothing else is (${what})`, async (t) => {
    const run = await standIn(t, { mounts: MOUNTS });
    const one = run(shell, 'readDir', readDirArgv('/./.'), form);
    assert.deepEqual([one.code, one.stderr, one.fellBack], [0, '', false]);
    assert.deepEqual(listed(one.stdout), names());
    const plain = spawnSync('env', readDirArgv('/etc').slice(1).map(a => (a === '-mindepth' ? '-maxdepth' : a === '1' ? '0' : a)), { encoding: 'utf8' });
    assert.ok(one.stdout.split('\n').includes(plain.stdout.trimEnd()), 'an added entry is the one a stat of it gives');

    const many = run(shell, 'readDirs', readDirsArgv('L/.'), form);
    assert.deepEqual([many.code, many.stderr, many.fellBack], [0, '', false]);
    assert.deepEqual(readDirsAnswer(many.stdout), { over: false, names: names(), code: 0, stderr: '' });
  });

  // PINS that cc's count is the number of entries it then lists, a mount that cannot
  // be stat'd included: exactly at the fence it lists, and one below it does not.
  test(`the count equals the entries listed (${what})`, async (t) => {
    const run = await standIn(t, { mounts: MOUNTS });
    const at = (fence) => readDirsAnswer(run(shell, 'readDirs', withFence(readDirsArgv('L/.'), fence), form).stdout);
    for (const more of [0, 1]) assert.deepEqual(at(names().length + more).names, names());
    for (const fewer of [1, 2, 3, 4]) assert.deepEqual(at(names().length - fewer), { over: true });
  });

  // PINS that no failure passes for a listing without drives.
  test(`a failing find and an unreadable mounts file each fail the listing (${what})`, async (t) => {
    const failing = await standIn(t, { mounts: MOUNTS, find: '  echo "find: boom" >&2; exit 3' });
    const one = failing(shell, 'readDir', readDirArgv('/./.'), form);
    assert.deepEqual([one.code, one.stdout, one.stderr, one.fellBack], [3, '', 'find: boom\n', short]);
    const listing = failing(shell, 'readDirs', readDirsArgv('L/.'), form);
    const many = readDirsAnswer(listing.stdout);
    assert.deepEqual([many.code, many.stderr, listing.fellBack], [3, 'find: boom', short]);

    const blind = await standIn(t, { mounts: null });
    const none = blind(shell, 'readDir', readDirArgv('/./.'), form);
    assert.notEqual(none.code, 0);
    assert.notEqual(none.stderr, '');
    assert.equal(none.fellBack, short);
    const unread = blind(shell, 'readDirs', readDirsArgv('L/.'), form);
    const all = readDirsAnswer(unread.stdout);
    assert.notEqual(all.code, 0);
    assert.notEqual(all.stderr, '');
    assert.equal(unread.fellBack, short);
  });
}

// PINS that the two forms agree byte for byte on a `/` with drives, in a call that asks
// for other things too.
for (const shell of SHELLS) {
  test(`both forms list / with its drives alike (${shell})`, async (t) => {
    const run = await standIn(t, { mounts: MOUNTS });
    assert.deepEqual(run(shell, 'readDir', readDirArgv('/./.'), 'short').stdout.replace(/\t[\d.]+\t\ttmp\n/, ''),
      run(shell, 'readDir', readDirArgv('/./.'), 'today').stdout.replace(/\t[\d.]+\t\ttmp\n/, ''));
    const argv = readDirsArgv('S/.', 'L/usr', 'L/.', 'S/nope', 'S/');
    // Without mtimes: other tests write in `/tmp` between the two runs.
    const [a, b] = ['short', 'today'].map((form) => {
      const r = run(shell, 'readDirs', argv, form);
      return { ...r, stdout: r.stdout.replace(/\t\d+\.\d+\0/g, '\t\0') };
    });
    assert.deepEqual(a, b);
  });
}

for (const shell of SHELLS) {
  // PINS that the function, unedited, changes nothing on a host whose listing is
  // complete already.
  test(`on this host the answer is plain find's (${shell})`, () => {
    const lines = (argv) => {
      const r = spawnSync(argv[0], argv.slice(1).map(a => (a === 'sh' ? shell : a)), { encoding: 'utf8' });
      assert.deepEqual([r.status, r.stderr], [0, '']);
      return r.stdout;
    };
    assert.deepEqual(listed(lines(completeRootListing('readDir', readDirArgv('/./.')))), listed(lines(readDirArgv('/./.'))));
    const argv = readDirsArgv('L/.', 'S/tmp');
    assert.deepEqual(readDirsAnswer(lines(completeRootListing('readDirs', argv))), readDirsAnswer(lines(argv)));
  });

  // PINS that another folder in the same call costs no process more: every `find` for
  // it runs no deeper in the process tree than it does without the function.
  test(`a folder other than / is listed with no extra process (${shell})`, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-rootcost-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const real = spawnSync('/bin/sh', ['-c', 'command -v find'], { encoding: 'utf8' }).stdout.trim();
    await fs.writeFile(path.join(dir, 'find'), [
      '#!/bin/sh',
      'p=$$; n=0',
      `while [ "$p" != ${process.pid} ] && [ "$p" -gt 1 ]; do`,
      '  while read -r k v; do [ "$k" = PPid: ] && break; done < "/proc/$p/status"; p=$v; n=$((n + 1))',
      'done',
      `echo "$n $*" >> ${JSON.stringify(path.join(dir, 'log'))}`,
      `exec ${real} "$@"`,
    ].join('\n'), { mode: 0o755 });
    const depths = async (argv) => {
      await fs.writeFile(path.join(dir, 'log'), '');
      const r = spawnSync(argv[0], argv.slice(1).map(a => (a === 'sh' ? shell : a)),
        { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}` } });
      assert.deepEqual([r.status, r.stderr], [0, '']);
      return (await fs.readFile(path.join(dir, 'log'), 'utf8')).split('\n').filter(l => l.includes(` ${dir}`))
        .map((l) => { const [, n, words] = /^(\d+) (.*)$/.exec(l); return { depth: Number(n), words }; });
    };
    const argv = readDirsArgv('L/.', `L${dir}`);
    const without = await depths(argv);
    assert.equal(without.length, 3, 'its stat, its count and its listing');
    const completed = await depths(completeRootListing('readDirs', argv));
    assert.deepEqual(completed.map(c => c.words), without.map(c => c.words));
    for (const [i, { depth, words }] of completed.entries()) assert.ok(depth <= without[i].depth, `${words}: ${depth} > ${without[i].depth}`);
  });
}

// PINS that nothing but cc's listing of `/` is touched.
test('any other command is sent as it came', () => {
  for (const [op, argv] of [
    ['readDir', readDirArgv('/c/.')], ['readDirs', readDirsArgv('L/c', 'S/')], ['readDirs', readDirsArgv('L/.x')],
    ['stat', ['env', 'LC_ALL=C', 'stat', '-L', '-c', '%f %s %.3Y', '--', '/./.']],
    [undefined, ['find', '/./.']], [undefined, ['bash', '-c', 'ls /', 'L/.']],
  ]) assert.equal(completeRootListing(op, argv), argv, JSON.stringify(argv));
});

// PINS that a listing of `/` in a form the admission table does not know is refused,
// never sent without the function.
test('an unknown command of cc\'s that lists / throws', () => {
  for (const argv of [
    ['env', 'LC_ALL=C', 'find', '/./.', '-maxdepth', '1', '-print0'],
    [...readDirsArgv().slice(0, 4), 'some other script', 'sh', 'F', '1000', 'L/.'],
  ]) assert.throws(() => completeRootListing(undefined, argv), { code: 'EUNKNOWN', message: /drives would be missing.*Nothing was run/ });
});

// PINS which kinds are sent the function: every kind but ssh gets cc's exact command,
// whatever the record says of its login shell. ssh is the control.
test('docker, agent and host are sent cc\'s exact listing of /', async () => {
  for (const kind of [...REGISTERED_KINDS, 'host']) {
    for (const loginShell of [undefined, 'git-bash']) {
      const sent = [];
      const session = new Session({
        // The kind itself, with only the process it would start replaced.
        transport: { ...createTransport(kind), spawnPlan: (_config, req) => { sent.push(req.argv); return { file: 'true', args: [] }; } },
        source: { async lookup() { return { ok: true, remote: { remoteId: 'r', config: {}, root: null, loginShell } }; } },
        capabilities: {}, write: () => {}, warn: () => {}, onFatal: (m) => { throw new Error(m); },
      });
      await session.handle({ type: 'hello' });
      const cc = [readDirArgv('/./.'), readDirsArgv('L/.')];
      for (const [i, argv] of cc.entries()) {
        await session.handle({ type: 'exec', id: `x${i}`, remoteId: 'r', cwd: '/', argv, stdin: 'ignore' });
      }
      if (kind === 'ssh') assert.ok(sent.length === 2 && sent.every(a => a[4].startsWith(FIND_FUNCTION)), 'ssh is sent the function');
      else assert.deepEqual(sent, cc, kind);
      await session.shutdown();
    }
  }
});

// PINS the same on a held channel: `readDir` of `/` has a short form, and `readDirs` one
// that looks for drives, only on ssh and only while the host may be Windows.
test('on a held channel only a host that may be Windows is sent a listing of / with drives', async () => {
  for (const kind of [...REGISTERED_KINDS, 'host']) {
    for (const loginShell of [undefined, 'git-bash', 'cmd', 'posix']) {
      const sent = [];
      // The kind itself, with only what it would start replaced.
      const transport = { ...createTransport(kind), channelPlan: () => null, spawnPlan: () => ({ file: 'true', args: [] }) };
      const channels = new ChannelPool({ transport });
      channels.tryRun = (req) => { sent.push(req.argv); return Promise.resolve({ code: 0, stdout: Buffer.alloc(0), stderr: '' }); };
      const session = new Session({
        transport, channels,
        source: { async lookup() { return { ok: true, remote: { remoteId: 'r', config: {}, root: null, loginShell } }; } },
        capabilities: {}, write: () => {}, warn: () => {}, onFatal: (m) => { throw new Error(m); },
      });
      await session.handle({ type: 'hello' });
      for (const [i, argv] of [readDirArgv('/./.'), readDirsArgv('L/.')].entries()) {
        await session.handle({ type: 'exec', id: `x${i}`, remoteId: 'r', cwd: '/', argv, stdin: 'ignore' });
      }
      const [one, many] = sent;
      const what = `${kind} ${loginShell}`;
      if (kind === 'ssh' && loginShell !== 'posix') {
        for (const argv of [one, many]) assert.ok(argv[2].includes(MOUNTS_FUNCTION), what);
      } else {
        assert.deepEqual(one, readDirArgv('/./.').slice(2), what);
        assert.ok(!many.join(' ').includes('/proc/mounts'), what);
      }
      await session.shutdown();
    }
  }
});
