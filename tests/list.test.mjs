// `listEntries` (src/launcher/list.mjs), its script run by held shells of this machine.
// Each title names the invariant it pins. What `lstat` says is the reference.
//
// This machine's `/` lists every mount. The tests that need one it lacks get stand-ins:
// a mounts file, a `find` that hides names from the listing of `/`, and the shell's own
// look at `/`, which must not see those names either.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs, readdirSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { listEntries } from '../src/launcher/list.mjs';
import { createPools } from '../src/launcher/pool.mjs';
import { SHELLS, localKind, quote, scratch } from './shellFixture.mjs';

const FIND = execFileSync('/bin/sh', ['-c', 'command -v find'], { encoding: 'utf8' }).trim();
const asRoot = process.getuid() === 0;

/**
 * @param {string} [o.find]  a script that stands in for `find`; `$FIND` is the real one
 * @param {boolean} [o.alone]  the shell finds that stand-in and no other program
 */
async function rig(t, shell, { find, alone = false } = {}) {
  const dir = await scratch(t);
  const bin = path.join(dir, 'bin');
  const root = path.join(dir, 'root');
  await fs.mkdir(bin);
  await fs.mkdir(root);
  if (find) await fs.writeFile(path.join(bin, 'find'), `#!/bin/sh\nFIND=${FIND}\n${find}\n`, { mode: 0o755 });
  const { transport } = localKind(dir, { shell, before: `PATH=${quote(bin)}${alone ? '' : ':$PATH'}; export PATH` });
  const pools = createPools({ transport, reap: async () => {}, silenceMs: 6_000 });
  t.after(() => pools.close());
  const run = (op) => pools.run({ remoteId: 'alpha', config: {}, maxChannels: 1 }, op);
  // Not `path.join`, which drops a trailing `/.`.
  return { root, at: (name) => `${root}/${name}`, run, list: (paths, o = {}) => listEntries(o.run ?? run, { paths, ...o }) };
}

const bothShells = (title, f, options = {}) => {
  for (const shell of SHELLS) test(`${title} (${path.basename(shell)})`, options, (t) => f(t, shell));
};

const nameOf = ({ nameB64 }) => Buffer.from(nameB64, 'base64').toString('latin1');
const names = (answer) => answer.children.map(nameOf).sort();
const brief = (answer) => answer.code ?? (answer.over ? 'over' : names(answer));

async function lstat(p) {
  const s = await fs.lstat(p, { bigint: true });
  return {
    mode: Number(s.mode), size: Number(s.size),
    mtimeSec: Number(s.mtimeNs / 1_000_000_000n), mtimeNsec: Number(s.mtimeNs % 1_000_000_000n),
    ...(s.isSymbolicLink() ? { targetB64: (await fs.readlink(p, { encoding: 'buffer' })).toString('base64') } : {}),
  };
}

bothShells('an entry of any type is what lstat says of it, looked up or listed', async (t, shell) => {
  const r = await rig(t, shell);
  await fs.writeFile(r.at('file'), 'four', { mode: 0o640 });
  await fs.mkdir(r.at('dir'));
  await fs.chmod(r.at('dir'), 0o1770);
  await fs.symlink('file', r.at('link'));
  await fs.symlink('no such thing', r.at('dangling'));
  execFileSync('mkfifo', [r.at('fifo')]);
  const server = net.createServer().listen(r.at('socket'));
  await new Promise((res) => server.once('listening', res));
  t.after(() => server.close());

  const all = ['dangling', 'dir', 'fifo', 'file', 'link', 'socket'];
  const [folder, ...single] = await r.list([{ path: r.root, list: true }, ...all.map((n) => ({ path: r.at(n) }))]);
  assert.deepEqual(folder.entry, await lstat(r.root));
  assert.deepEqual(names(folder), all);
  for (const [i, n] of all.entries()) {
    assert.deepEqual(single[i], { entry: await lstat(r.at(n)), children: [] }, n);
    assert.deepEqual(folder.children.find((c) => nameOf(c) === n), { nameB64: Buffer.from(n).toString('base64'), ...single[i].entry }, n);
  }
  const block = readdirSync('/dev', { withFileTypes: true }).find((e) => e.isBlockDevice());
  for (const dev of ['/dev/null', ...(block ? [`/dev/${block.name}`] : [])]) {
    assert.deepEqual((await r.list([{ path: dev }]))[0].entry, await lstat(dev), dev);
  }
});

bothShells('names and link targets come back as the bytes they are', async (t, shell) => {
  const r = await rig(t, shell);
  const odd = ['-n', '..x', '.hidden', 'a\nb', 'a\tb', ' ', '*', "it's", '\\', '$(x)', 'caf\xc3\xa9', 'bad\xff\xfe'].sort();
  for (const n of odd) {
    const p = Buffer.concat([Buffer.from(`${r.root}/`), Buffer.from(n, 'latin1')]);
    await fs.symlink(Buffer.from(`to ${n}`, 'latin1'), p);
  }
  const [folder, one] = await r.list([{ path: r.root, list: true }, { path: r.at('café') }]);
  assert.deepEqual(names(folder), odd);
  for (const c of folder.children) assert.equal(Buffer.from(c.targetB64, 'base64').toString('latin1'), `to ${nameOf(c)}`);
  assert.equal(Buffer.from(one.entry.targetB64, 'base64').toString(), 'to café');
});

bothShells('a trailing /. follows a link, and only a folder is listed', async (t, shell) => {
  const r = await rig(t, shell);
  await fs.mkdir(r.at('dir'));
  await fs.writeFile(r.at('dir/child'), '');
  await fs.symlink('dir', r.at('link'));
  await fs.writeFile(r.at('file'), '');
  const ask = async (p, list) => (await r.list([{ path: r.at(p), list }]))[0];
  const dir = await lstat(r.at('dir'));
  for (const p of ['dir', 'dir/', 'dir/.', 'link/.']) {
    assert.deepEqual(await ask(p, false), { entry: dir, children: [] }, p);
    assert.deepEqual([(await ask(p, true)).entry, names(await ask(p, true))], [dir, ['child']], p);
  }
  for (const list of [false, true]) {
    assert.deepEqual(await ask('link', list), { entry: await lstat(r.at('link')), children: [] });
    assert.deepEqual(await ask('file', list), { entry: await lstat(r.at('file')), children: [] });
    assert.equal((await ask('file/.', list)).code, 'ENOTDIR');
  }
});

bothShells('what is absent is answered with a code and no entry, in its place among the others', async (t, shell) => {
  const r = await rig(t, shell);
  await fs.writeFile(r.at('file'), '');
  await fs.mkdir(r.at('empty'));
  // The path must not decide the code.
  const misleading = r.at('x: Permission denied');
  const got = await r.list([
    { path: r.at('gone') }, { path: r.at('empty'), list: true }, { path: misleading, list: true },
    { path: r.at('file/below') }, { path: r.at('file') }, { path: r.at('gone/below/.'), list: true },
  ]);
  assert.deepEqual(got.map(brief), ['ENOENT', [], 'ENOENT', 'ENOTDIR', [], 'ENOENT']);
  assert.deepEqual(got.map((a) => a.entry !== undefined), [false, true, false, false, true, false]);
  assert.ok(got[0].message.includes(r.at('gone')));
});

bothShells('a path asked for twice is answered twice', async (t, shell) => {
  const r = await rig(t, shell);
  await fs.writeFile(r.at('child'), '');
  const [a, b, c] = await r.list([{ path: r.root, list: true }, { path: r.root }, { path: r.root, list: true }]);
  assert.deepEqual([brief(a), brief(b), brief(c)], [['child'], [], ['child']]);
  assert.deepEqual([b.entry, c], [a.entry, a]);
});

bothShells('a folder of exactly maxEntries is listed, and one more is over', async (t, shell) => {
  const r = await rig(t, shell);
  await fs.mkdir(r.at('empty'));
  const kinds = { plain: (i) => `n${i}`, hidden: (i) => `.n${i}`, dots: (i) => `..n${i}`, mixed: (i) => ['a', '.b', '..c'][i % 3] + i };
  for (const [kind, name] of Object.entries(kinds)) {
    await fs.mkdir(r.at(kind));
    for (let i = 0; i < 7; i++) await fs.writeFile(r.at(`${kind}/${name(i)}`), '');
  }
  const paths = ['empty', ...Object.keys(kinds)].map((n) => ({ path: r.at(n), list: true }));
  const counts = async (maxEntries) => (await r.list(paths, { maxEntries })).map((a) => (a.over ? 'over' : a.children.length));
  for (const few of [0, 1, 3, 6]) assert.deepEqual(await counts(few), [0, 'over', 'over', 'over', 'over'], `${few}`);
  for (const enough of [7, 8, undefined]) assert.deepEqual(await counts(enough), [0, 7, 7, 7, 7], `${enough}`);
  const [over] = await r.list([paths[1]], { maxEntries: 1 });
  assert.deepEqual(over, { entry: await lstat(r.at('plain')), children: [], over: true });
});

bothShells('a folder that cannot be opened keeps its entry and says why', async (t, shell) => {
  const r = await rig(t, shell);
  await fs.mkdir(r.at('fine'));
  await fs.writeFile(r.at('fine/child'), '');
  const modes = { none: 0o000, 'no-search': 0o444, 'no-read': 0o111 };
  for (const [n, mode] of Object.entries(modes)) {
    await fs.mkdir(r.at(n));
    await fs.writeFile(r.at(`${n}/child`), '');
    await fs.chmod(r.at(n), mode);
  }
  const all = ['fine', ...Object.keys(modes)];
  const got = await r.list(all.map((n) => ({ path: r.at(n), list: true })));
  const want = await Promise.all(all.map((n) => lstat(r.at(n))));
  // Before the fixture's own removal, which has to open them.
  for (const n of all) await fs.chmod(r.at(n), 0o700);
  assert.deepEqual(got.map(brief), [['child'], 'EACCES', 'EACCES', 'EACCES']);
  assert.deepEqual(got.map((a) => a.entry), want);
}, { skip: asRoot && 'root opens every folder' });

// What the stand-in adds to the one `find` that answers, and to its repeat for errors.
const complains = (error) => `"$FIND" "$@"; r=$?\ncase " $* " in *" -printf "*) echo "find: '/x/child': ${error}" >&2; exit 1 ;; esac\nexit $r`;

bothShells('a child that vanished meanwhile is left out, and any other error fails its folder', async (t, shell) => {
  for (const [error, want] of [['No such file or directory', ['child']], ['Permission denied', 'EACCES'], ['Input/output error', 'EUNKNOWN']]) {
    const r = await rig(t, shell, { find: complains(error) });
    await fs.writeFile(r.at('child'), '');
    const [listed, looked] = await r.list([{ path: r.root, list: true }, { path: r.at('child') }]);
    assert.deepEqual([brief(listed), listed.entry !== undefined, brief(looked)], [want, true, []], error);
  }
});

bothShells('no tool but find is needed to tell a listing error from vanished children', async (t, shell) => {
  const gone = 'No such file or directory';
  for (const [errors, want] of [
    [[gone, gone], ['child']], [['Permission denied'], 'EACCES'],
    [['Permission denied', gone], 'EACCES'], [[gone, 'Permission denied'], 'EACCES'],
  ]) {
    const find = complains(errors.join("\nfind: '/x/other': "));
    const r = await rig(t, shell, { find, alone: true });
    await fs.writeFile(r.at('child'), '');
    const [listed] = await r.list([{ path: r.root, list: true }]);
    assert.deepEqual([brief(listed), listed.entry !== undefined], [want, true], errors.join());
  }
});

bothShells('a folder that is gone when its errors are asked for is an error, not an empty listing', async (t, shell) => {
  const r = await rig(t, shell, { find: 'case " $* " in *" -prune "*) "$FIND" "$@"; rm -rf "${1%/.}"; exit 1 ;; esac\nexec "$FIND" "$@"' });
  await fs.mkdir(r.at('dir'));
  const [listed] = await r.list([{ path: r.at('dir'), list: true }]);
  assert.deepEqual([listed.code, listed.children, listed.entry !== undefined], ['ENOENT', [], true]);
});

bothShells('a path that vanished meanwhile is absent, and the others are answered', async (t, shell) => {
  const r = await rig(t, shell, { find: 'case " $* " in *" -prune "*) rm -rf "${1%/.}" ;; esac\nexec "$FIND" "$@"' });
  for (const n of ['first', 'second']) { await fs.mkdir(r.at(n)); await fs.writeFile(r.at(`${n}/child`), ''); }
  const got = await r.list(['first', 'second'].map((n) => ({ path: r.at(n), list: true })));
  assert.deepEqual(got.map(brief), ['ENOENT', ['child']]);
});

bothShells('a find that is killed or cannot start fails the whole request', async (t, shell) => {
  for (const find of ['kill -9 $$', 'exit 127', 'case " $* " in *" -prune "*) "$FIND" "$@"; kill -9 $$ ;; esac\nexec "$FIND" "$@"']) {
    const r = await rig(t, shell, { find });
    await fs.writeFile(r.at('file'), '');
    for (const paths of [[{ path: r.at('file') }], [{ path: r.root, list: true }], [{ path: r.at('file') }, { path: r.root, list: true }]]) {
      await assert.rejects(r.list(paths), { code: 'EUNKNOWN' }, find);
    }
  }
  // Asked about what is absent alone, it is the only one that could say so.
  const r = await rig(t, shell, { find: 'kill -9 $$' });
  await assert.rejects(r.list([{ path: r.at('gone') }]), { code: 'EUNKNOWN' });
});

bothShells('an answer cut anywhere fails the request, never a shorter listing', async (t, shell) => {
  const r = await rig(t, shell);
  await fs.mkdir(r.at('dir'));
  for (const n of ['a', 'b']) await fs.writeFile(r.at(`dir/${n}`), '');
  const paths = [{ path: r.at('dir'), list: true }, { path: r.at('gone') }, { path: r.at('dir/a') }];
  let whole;
  await r.list(paths, { run: async (op) => { whole = await r.run(op); return whole; } });
  for (let n = 0; n < whole.stdout.length; n++) {
    await assert.rejects(r.list(paths, { run: async () => ({ ...whole, stdout: whole.stdout.subarray(0, n) }) }), { code: 'EUNKNOWN' }, `cut at ${n}`);
  }
  // Fields lost from the middle, the end mark in place.
  const { stdout } = whole;
  const ends = [...stdout.keys()].filter((i) => stdout[i] === 0);
  for (const [i, end] of ends.entries()) {
    const run = async (op) => {
      const res = await r.run(op);
      const from = i === 0 ? 0 : ends[i - 1] + 1;
      return { ...res, stdout: Buffer.concat([res.stdout.subarray(0, from), res.stdout.subarray(end + 1)]) };
    };
    await assert.rejects(r.list(paths, { run }), { code: 'EUNKNOWN' }, `without field ${i}`);
  }
});

bothShells('a date before 1970 is sent as a negative second', async (t, shell) => {
  const r = await rig(t, shell);
  await fs.writeFile(r.at('old'), '');
  for (const [date, seconds] of [['1969-12-31 23:59:59.5 UTC', -1], ['1960-01-01 00:00:00 UTC', -315619200]]) {
    execFileSync('touch', ['-d', date, r.at('old')]);
    const [{ entry }] = await r.list([{ path: r.at('old') }]);
    assert.deepEqual([entry.mtimeSec, entry.mtimeNsec], [seconds, 0], date);
  }
});

bothShells('a listing leaves the shell as it found it', async (t, shell) => {
  const r = await rig(t, shell);
  const state = async () => (await r.run({ script: 'printf "%s|" "$-" "${LC_ALL-unset}" "$PWD" /*; env | grep -v ^_= | sort' })).stdout.toString();
  const before = await state();
  await r.list([{ path: '/', list: true }, { path: r.at('gone') }], { mayBeWindows: true });
  assert.equal(await state(), before);
});

// ---- the listing of `/` on a host that may be Windows

const HIDDEN = ['etc', 'usr'];
const rootNames = () => readdirSync('/').sort();
const visible = () => rootNames().filter((n) => !HIDDEN.includes(n));

/** As on Git Bash: `/etc` and `/usr` are there, and a listing of `/` lacks them. */
async function windowsLike(t, shell, mounts, { find = '' } = {}) {
  const r = await rig(t, shell, {
    find: `${find}
last=
for a do
  shift
  set -- "$@" "$a"
  [ "$last" = -maxdepth ] && set -- "$@" ${HIDDEN.map((n) => `! -path /././${n}`).join(' ')}
  last=$a
done
exec "$FIND" "$@"`,
  });
  const file = r.at('mounts');
  if (mounts) await fs.writeFile(file, mounts.map((m) => `dev ${m} ntfs binary 1 1\n`).join(''));
  const run = (op) => {
    let { script } = op;
    for (const [from, to] of [['/proc/mounts', file], ['/* /.[!.]*', visible().map((n) => quote(`/${n}`)).join(' ')]]) {
      script = script.replaceAll(from, () => to);
    }
    return r.run({ ...op, script });
  };
  return { ...r, list: (paths, o) => r.list(paths, { mayBeWindows: true, run, ...o }) };
}

// The rest must add nothing: listed already, `/` itself, twice, nested, escaped, not
// absolute, not there.
const MOUNTS = ['/tmp', '/', '/etc', '/usr', '/etc', '/usr/lib', '/two\\040words', 'etc', '/no-such-drive'];

bothShells('a listing of / gets the mounts it lacks, once, however / is spelled', async (t, shell) => {
  const r = await windowsLike(t, shell, MOUNTS);
  for (const p of ['/', '/.', '/./.']) {
    const [alone] = await r.list([{ path: p, list: true }]);
    assert.deepEqual(names(alone), rootNames(), p);
    const etc = alone.children.find((c) => nameOf(c) === 'etc');
    assert.deepEqual(etc, { nameB64: Buffer.from('etc').toString('base64'), ...await lstat('/etc') });
    const among = await r.list([{ path: '/etc' }, { path: p, list: true }, { path: '/no-such-drive' }, { path: r.root, list: true }]);
    assert.deepEqual(among.map(brief), [[], rootNames(), 'ENOENT', ['mounts']], p);
  }
});

bothShells('no other request, and no other host, gets the mounts', async (t, shell) => {
  const r = await windowsLike(t, shell, MOUNTS);
  const got = await r.list([{ path: '/' }, { path: '/.' }, { path: r.root, list: true }]);
  assert.deepEqual(got.map(brief), [[], [], ['mounts']]);
  assert.deepEqual(names((await r.list([{ path: '/.', list: true }], { mayBeWindows: false }))[0]), visible());
});

bothShells('the limit counts the mounts too', async (t, shell) => {
  const r = await windowsLike(t, shell, MOUNTS);
  const n = rootNames().length;
  const at = async (maxEntries) => brief((await r.list([{ path: '/.', list: true }], { maxEntries }))[0]);
  assert.deepEqual(await at(n), rootNames());
  for (const fewer of [1, 2, 3, 4]) assert.equal(await at(n - fewer), 'over');
});

bothShells('mounts that cannot be read never pass for a / without drives', async (t, shell) => {
  const r = await windowsLike(t, shell, null);
  await assert.rejects(r.list([{ path: '/.', list: true }]), { code: 'EUNKNOWN', message: /mounts/ });
  assert.deepEqual((await r.list([{ path: '/' }])).map(brief), [[]]);
});
