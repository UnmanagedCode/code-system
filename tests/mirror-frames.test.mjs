// PINS THE `describeRemote` FRAME for a store-backed kind — the wire half of
// the mirror advertisement, where the PER-REMOTE answer lives.
//
// The CAPABILITY is constant per kind (tests/capabilities.test.mjs); everything
// per remote is here. Driven through the real launcher as a child, against a
// temp store, with the docker CLI pointed at a stub. For docker `describeRemote`
// never touches the transport, and the one exec below only has to prove the
// advertisement is inert on that path. ssh is the exception: the last section
// drives its host check against a stub ssh.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Launcher, record, stubDockerCli, tempStore, writeRecord } from './helpers.mjs';

const MIRROR = { root: '/srv/app', exclude: ['/srv/app/tmp', '/proc'] };

const dockerRecord = (id, over = {}) =>
  record(id, { kind: 'docker', config: { container: 'app' }, ...over });

// One launcher, one store, the docker CLI stubbed so nothing here can reach a
// daemon. Returns the stub too, for the exec row.
async function launcher(t, records, { stub = null } = {}) {
  const store = await tempStore();
  t.after(() => store.cleanup());
  for (const r of records) await writeRecord(store.dir, r);
  const cli = stub ?? await stubDockerCli(t);
  const l = new Launcher(['--kind', 'docker'], {
    CODE_SYSTEM_STORE: store.dir,
    CODE_SYSTEM_DOCKER: JSON.stringify(cli.cli),
  });
  t.after(() => l.kill());
  await l.hello();
  return { l, cli, store };
}

// PINS: what the operator stored is what cc is told — the same root, the same
// entries, IN THE STORED ORDER, and no other field on the frame.
test('describeRemote answers the stored advertisement verbatim', async (t) => {
  const { l } = await launcher(t, [dockerRecord('app', { mirror: MIRROR })]);
  l.send({ type: 'describeRemote', id: 'd1', remoteId: 'app' });
  const d = await l.waitFor(f => f.type === 'remoteDescriptor' && f.id === 'd1');

  assert.deepEqual(d, { type: 'remoteDescriptor', id: 'd1', mirrorRoot: MIRROR.root, exclude: MIRROR.exclude });
  assert.deepEqual(d.exclude, MIRROR.exclude, 'in the stored order — the operator typed this list');
});

// PINS THE "UNCHECKED BEHAVES AS BEFORE" HALF, and it is the sharpest row here.
// A remote the operator did not opt in must answer a descriptor with NEITHER
// field — §2.1's valid "I advertise nothing", which cc takes down exactly the
// NO_ADVERTISEMENT path — and specifically NOT an EUNSUPPORTED error frame,
// which is what the capability being false would produce.
test('a remote with no mirror answers an EMPTY descriptor, not EUNSUPPORTED', async (t) => {
  const { l } = await launcher(t, [dockerRecord('plain', { mirror: null })]);
  l.send({ type: 'describeRemote', id: 'd1', remoteId: 'plain' });
  const d = await l.waitFor(f => f.type === 'remoteDescriptor' && f.id === 'd1');

  assert.deepEqual(d, { type: 'remoteDescriptor', id: 'd1' },
    'neither mirrorRoot nor exclude — an empty descriptor is a valid answer');
  assert.equal(l.frames.some(f => f.type === 'error'), false,
    'and no error frame: the capability is advertised, so the frame is supported');
});

// PINS THE GATE'S PLACE: `lookup` runs before the frame's own handler for all
// four request frames, so a switched-off remote is an ENOREMOTE naming the
// operator's own action — NOT a descriptor. With `remoteDescriptors` now true,
// an ungated describeRemote would answer a frame, so this row is discriminating
// in a way it could not be while the capability was false.
test('describeRemote for a switched-off remote is an id-addressed ENOREMOTE', async (t) => {
  const { l } = await launcher(t, [dockerRecord('off', { enabled: false, mirror: MIRROR })]);
  l.send({ type: 'describeRemote', id: 'd1', remoteId: 'off' });
  const err = await l.waitFor(f => f.type === 'error' && f.id === 'd1');

  assert.equal(err.code, 'ENOREMOTE');
  assert.match(err.message, /switched OFF/);
  assert.equal(err.id, 'd1', 'ID-ADDRESSED — an id-less error frame is connection-level');
  assert.equal(l.frames.some(f => f.type === 'remoteDescriptor'), false,
    'and the advertisement of a switched-off remote is never disclosed');
});

test('describeRemote for an unknown remote is an id-addressed ENOREMOTE, and the connection survives', async (t) => {
  const { l } = await launcher(t, [dockerRecord('app', { mirror: MIRROR })]);
  l.send({ type: 'describeRemote', id: 'ghost', remoteId: 'nope' });
  const err = await l.waitFor(f => f.type === 'error' && f.id === 'ghost');
  assert.equal(err.code, 'ENOREMOTE');
  assert.equal(err.id, 'ghost');

  // The next frame on the SAME connection is still served.
  l.send({ type: 'describeRemote', id: 'd1', remoteId: 'app' });
  const d = await l.waitFor(f => f.type === 'remoteDescriptor' && f.id === 'd1');
  assert.equal(d.mirrorRoot, MIRROR.root);
});

// PINS: THE ADVERTISEMENT IS INERT ON THE EXEC PATH. It is a claim cc consumes
// for path arithmetic on its own side — never argv, never a shell string — so
// no part of it may reach the far-side command line.
test('a mirror changes nothing about the argv an exec runs', async (t) => {
  const stub = await stubDockerCli(t);
  const { l } = await launcher(t, [dockerRecord('app', { mirror: MIRROR })], { stub });
  l.send({ type: 'exec', id: 'e', remoteId: 'app', cwd: '/tmp', argv: ['printf', 'ran'] });
  await l.waitFor(f => f.type === 'exit' && f.id === 'e');

  const argv = await stub.argv();
  assert.ok(argv.length > 0, 'the stub really ran');
  assert.equal(argv.some(a => a.includes('/srv/app')), false,
    'the mirror root reaches no argument');
  assert.equal(argv.some(a => a.includes('/proc')), false,
    'and neither does an exclude entry');
});

// PINS: A HAND-EDITED RECORD IS FORWARDED, NEVER LAUNDERED. Only the backend
// writes `mirror`, but the store is a directory of JSON files an operator can
// edit. Coercing a bad shape to the empty advertisement here would turn cc's
// MIRROR_ADVERTISEMENT_INVALID (502) into a silently DIFFERENT, working session
// on the project root — the one failure mode a validator at the front door
// cannot catch, because it never saw this value.
test('an invalid stored mirror reaches cc verbatim, for cc to refuse', async (t) => {
  const { l } = await launcher(t, [
    dockerRecord('wrong-types', { mirror: { root: 123, exclude: 'not-an-array' } }),
    dockerRecord('empty-root', { mirror: { root: '', exclude: ['/proc'] } }),
  ]);

  l.send({ type: 'describeRemote', id: 'd1', remoteId: 'wrong-types' });
  const d1 = await l.waitFor(f => f.type === 'remoteDescriptor' && f.id === 'd1');
  assert.deepEqual(d1, { type: 'remoteDescriptor', id: 'd1', mirrorRoot: 123, exclude: 'not-an-array' },
    'the stored values, unconverted — cc owns the verdict on them');

  // A FALSY-BUT-PRESENT root is the sharp case: it is an INVALID claim, not an
  // absent one, and an emit that spread on truthiness would swallow it into the
  // legal empty descriptor.
  l.send({ type: 'describeRemote', id: 'd2', remoteId: 'empty-root' });
  const d2 = await l.waitFor(f => f.type === 'remoteDescriptor' && f.id === 'd2');
  assert.equal(d2.mirrorRoot, '', 'an empty root is on the wire, not dropped');
  assert.deepEqual(d2.exclude, ['/proc']);
});

// PINS THE SAME RULE FOR A NON-OBJECT `mirror`, which is its own input class:
// property access on a primitive yields `undefined`, so a projection that only
// read `.root`/`.exclude` would drop the value entirely and emit the legal empty
// descriptor — the exact laundering the row above exists to prevent, surviving
// in the one shape that has no fields to read. An ARRAY is here too because
// `typeof [] === 'object'` puts it on the object path unless it is excluded
// deliberately.
test('a non-object mirror is forwarded, not silently dropped', async (t) => {
  const cases = [
    ['prim-string', 'oops'],
    ['prim-number', 42],
    ['prim-bool', true],
    ['arr', ['/proc', '/dev']],
  ];
  const { l } = await launcher(t, cases.map(([id, mirror]) => dockerRecord(id, { mirror })));

  for (const [id, mirror] of cases) {
    l.send({ type: 'describeRemote', id: `d-${id}`, remoteId: id });
    const d = await l.waitFor(f => f.type === 'remoteDescriptor' && f.id === `d-${id}`);
    assert.deepEqual(d, { type: 'remoteDescriptor', id: `d-${id}`, mirrorRoot: mirror },
      `${id}: the stored value is on the wire for cc to refuse, not swallowed`);
    // The failure this guards against is indistinguishable from success unless
    // stated: an empty descriptor is what cc reads as a VALID "advertise
    // nothing", so dropping the value runs a working session on the wrong root.
    assert.notDeepEqual(d, { type: 'remoteDescriptor', id: `d-${id}` },
      `${id}: must NOT be the legal empty descriptor`);
  }
});

// PINS THE BOUNDARY THE ROW ABOVE MUST NOT OVERSHOOT: an EMPTY OBJECT is not a
// bad claim. cc's own validateAdvertisement reads `{}` as "advertise nothing" —
// absent, null and `{}` all build the identical advertisement — so forwarding it
// as an empty descriptor is agreement with cc, not laundering.
test('an empty object mirror is the empty descriptor, matching cc\'s own reading', async (t) => {
  const { l } = await launcher(t, [dockerRecord('blank', { mirror: {} })]);
  l.send({ type: 'describeRemote', id: 'd1', remoteId: 'blank' });
  const d = await l.waitFor(f => f.type === 'remoteDescriptor' && f.id === 'd1');
  assert.deepEqual(d, { type: 'remoteDescriptor', id: 'd1' });
});

// PINS THE OTHER SIDE OF THAT LINE: an empty exclude LIST really is the same as
// none (§2.1's "advertise nothing"), so it is omitted rather than sent as `[]`.
// Without this, loosening the emit to `!= null` would silently start putting an
// empty array on every unmirrored remote's descriptor.
test('an empty exclude list is omitted, not sent as []', async (t) => {
  const { l } = await launcher(t, [dockerRecord('bare', { mirror: { root: '/srv', exclude: [] } })]);
  l.send({ type: 'describeRemote', id: 'd1', remoteId: 'bare' });
  const d = await l.waitFor(f => f.type === 'remoteDescriptor' && f.id === 'd1');
  assert.deepEqual(d, { type: 'remoteDescriptor', id: 'd1', mirrorRoot: '/srv' });
});

// ── a stored `/` on a Windows host ───────────────────────────────────
//
// Driven through the ssh launcher against a stub ssh whose answers are files, so
// a test can change what the host says between two asks on ONE connection.

const DEFAULT = { root: '/', exclude: ['/proc', '/dev', '/sys'] };
const storedFrame = (id) => ({ type: 'remoteDescriptor', id, mirrorRoot: DEFAULT.root, exclude: DEFAULT.exclude });
const emptyFrame = (id) => ({ type: 'remoteDescriptor', id });
const verdict = (windowsHost) => ({ state: 'ok', fingerprint: 'f', missing: [], checkedAt: 'x', windowsHost });

const sshRecord = (id, over = {}) =>
  record(id, { kind: 'ssh', config: { host: id }, mirror: DEFAULT, ...over });

// A dial for a held-open channel fails without dialling (not 255, which is a
// failed connection), so the check takes the per-op path
// (tests/ssh-channel.test.mjs has it on a channel). A reap is answered as proved;
// a `held` destination blocks until `gate` is gone; everything else answers what
// `answer()` last wrote.
async function hostStub(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-hoststub-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const at = (name) => path.join(dir, name);
  const q = JSON.stringify;
  const answer = async ({ stdout = '', stderr = '', exitCode = 0 } = {}) => {
    await fs.writeFile(at('out'), stdout);
    await fs.writeFile(at('err'), stderr);
    await fs.writeFile(at('code'), String(exitCode));
  };
  await answer();
  await fs.writeFile(at('ssh'), [
    '#!/bin/sh',
    'case "$*" in *ControlPath=none*) exit 1 ;; esac',
    `case "$*" in *CCREAP*) echo reap >> ${q(at('reaps'))}; printf 'CCREAP ok 0 7\\n'; exit 0 ;; esac`,
    // One line per run, whatever newlines the command holds.
    `{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> ${q(at('runs'))}`,
    `case " $* " in *" -- held "*) echo $$ > ${q(at('pid'))}; while [ -e ${q(at('gate'))} ]; do sleep 0.02; done ;; esac`,
    `cat ${q(at('out'))}; cat ${q(at('err'))} >&2; exit "$(cat ${q(at('code'))})"`,
  ].join('\n'), { mode: 0o755 });
  const lines = async (name) => {
    try { return (await fs.readFile(at(name), 'utf8')).split('\n').filter(Boolean); }
    catch { return []; }
  };
  return { cli: [at('ssh')], answer, at, runs: () => lines('runs'), reaps: () => lines('reaps'), lines };
}

async function sshLauncher(t, records) {
  const store = await tempStore();
  t.after(() => store.cleanup());
  for (const r of records) await writeRecord(store.dir, r);
  const stub = await hostStub(t);
  const l = new Launcher(['--kind', 'ssh'], {
    CODE_SYSTEM_STORE: store.dir,
    CODE_SYSTEM_SSH: JSON.stringify(stub.cli),
  });
  t.after(() => l.kill());
  await l.hello();
  return { l, stub };
}

async function describe(l, id, remoteId) {
  l.send({ type: 'describeRemote', id, remoteId });
  return l.waitFor(f => f.id === id);
}

const until = async (cond, what) => {
  const deadline = Date.now() + 5_000;
  while (!(await cond())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 10));
  }
};

// Invariant: a stored verdict answers without touching the host: Windows withholds
// `/`, anything else sends the stored value.
test('a stored host verdict decides a stored / with no ssh run', async (t) => {
  const { l, stub } = await sshLauncher(t, [
    sshRecord('win', { baseline: verdict(true) }), sshRecord('nix', { baseline: verdict(false) }),
  ]);
  assert.deepEqual(await describe(l, 'd1', 'win'), emptyFrame('d1'));
  assert.deepEqual(await describe(l, 'd2', 'nix'), storedFrame('d2'));
  assert.deepEqual(await stub.runs(), []);
});

// Invariant: with no stored verdict the host is asked once per describeRemote, and
// only a Git Bash answer withholds `/`.
test('with no verdict, the live check decides a stored /', async (t) => {
  const { l, stub } = await sshLauncher(t, [sshRecord('box')]);
  const rows = [
    ['MINGW64_NT-10.0-26200', emptyFrame], ['MSYS_NT-10.0', emptyFrame],
    ['Linux', storedFrame], ['', storedFrame],
  ];
  for (const [i, [answer, frame]] of rows.entries()) {
    await stub.answer({ stdout: `HOST\t${answer}\n` });
    assert.deepEqual(await describe(l, `d${i}`, 'box'), frame(`d${i}`), JSON.stringify(answer));
  }
  const runs = await stub.runs();
  assert.equal(runs.length, rows.length, 'one round trip each');
  assert.ok(runs.every(r => r.includes('uname -s')), 'and it is the host question');
});

// Invariant: only a stored `/` is ever questioned. A drive path or mirror-off on a
// Windows host is the operator's working choice, sent verbatim and unasked.
test('on Windows, any other stored mirror is sent verbatim and nothing is checked', async (t) => {
  const { l, stub } = await sshLauncher(t, [
    sshRecord('c', { mirror: { root: '/c', exclude: [] } }),
    sshRecord('deep', { mirror: { root: '/c/Users/x', exclude: ['/c/Users/x/tmp'] }, baseline: verdict(true) }),
    sshRecord('off', { mirror: null }),
  ]);
  await stub.answer({ stdout: 'HOST\tMINGW64_NT\n' });
  assert.deepEqual(await describe(l, 'd1', 'c'), { type: 'remoteDescriptor', id: 'd1', mirrorRoot: '/c' });
  assert.deepEqual(await describe(l, 'd2', 'deep'),
    { type: 'remoteDescriptor', id: 'd2', mirrorRoot: '/c/Users/x', exclude: ['/c/Users/x/tmp'] });
  assert.deepEqual(await describe(l, 'd3', 'off'), emptyFrame('d3'));
  assert.deepEqual(await stub.runs(), []);
});

// Invariant: a malformed mirror stays cc's to refuse, even rooted at `/` on Windows.
test('on Windows, / with a malformed exclude is forwarded verbatim', async (t) => {
  const { l, stub } = await sshLauncher(t, [
    sshRecord('bad', { mirror: { root: '/', exclude: 'x' }, baseline: verdict(true) }),
  ]);
  assert.deepEqual(await describe(l, 'd1', 'bad'),
    { type: 'remoteDescriptor', id: 'd1', mirrorRoot: '/', exclude: 'x' });
  assert.deepEqual(await stub.runs(), []);
});

// Invariant: a check that could not run answers an id-addressed error and no
// descriptor, so cc memoises nothing and the next ask on the same connection is
// decided by the host's real answer.
for (const [name, uname, frame] of [['Windows', 'MINGW64_NT', emptyFrame], ['Linux', 'Linux', storedFrame]]) {
  test(`a failed check is an error, and a later ask on a ${name} host answers`, async (t) => {
    const { l, stub } = await sshLauncher(t, [sshRecord('box')]);
    await stub.answer({ stderr: 'ssh: connect to host box port 22: Connection refused\n', exitCode: 255 });
    const err = await describe(l, 'd1', 'box');
    assert.equal(err.type, 'error');
    assert.notEqual(err.code, 'EUNSUPPORTED', 'cc reads EUNSUPPORTED as "no advertisement"');
    assert.match(err.message, /remote 'box': could not check whether this host runs Windows/);
    assert.match(err.message, /Connection refused/, 'carrying the reason');

    await stub.answer({ stdout: `HOST\t${uname}\n` });
    assert.deepEqual(await describe(l, 'd2', 'box'), frame('d2'));
    // Judged after a later round trip: anything else owed to d1 would be ahead of it.
    assert.deepEqual(l.frames.filter(f => f.id === 'd1'), [err]);
  });
}

// Invariant: a run that answers no HOST line determined nothing, so it too is an error.
test('a check that answers no HOST line is an error, not a descriptor', async (t) => {
  const { l, stub } = await sshLauncher(t, [sshRecord('box')]);
  await stub.answer({ stderr: 'This account is currently not available.\n', exitCode: 1 });
  const err = await describe(l, 'd1', 'box');
  assert.equal(err.type, 'error');
  assert.equal(err.code, 'EUNKNOWN');
  assert.match(err.message, /This account is currently not available/);
  await stub.answer({ stdout: 'HOST\tLinux\n' });
  await describe(l, 'd2', 'box');
  assert.deepEqual(l.frames.filter(f => f.id === 'd1'), [err]);
});

// Invariant: the check is detached from the frame chain, and `close` kills it,
// reaps the far side and silences the id.
test('a held check delays no other remote, and close ends it with no frame', async (t) => {
  const { l, stub } = await sshLauncher(t, [sshRecord('held'), sshRecord('other')]);
  await fs.writeFile(stub.at('gate'), '');
  l.send({ type: 'describeRemote', id: 'd1', remoteId: 'held' });
  await until(async () => (await stub.lines('pid')).length === 1, 'the check to start');
  const pid = Number((await stub.lines('pid'))[0]);

  await stub.answer({ stdout: 'ran' });
  l.send({ type: 'exec', id: 'e', remoteId: 'other', cwd: '/tmp', argv: ['true'] });
  assert.equal((await l.waitFor(f => f.type === 'exit' && f.id === 'e')).code, 0);

  l.send({ type: 'close', id: 'd1' });
  await until(async () => (await stub.reaps()).length >= 1, 'the reap');
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'the check to die');
  // A later round trip on the same stream: anything owed to d1 would be ahead of it.
  await stub.answer({ stdout: 'HOST\tLinux\n' });
  await describe(l, 'd2', 'other');
  assert.deepEqual(l.frames.filter(f => f.id === 'd1'), []);
});

// Invariant: a finished check leaves nothing behind, so a late `close` for its id
// reaps nothing and produces no frame.
for (const [name, answer] of [
  ['successful', { stdout: 'HOST\tLinux\n' }],
  ['failed', { stderr: 'ssh: connect to host box port 22: Connection refused\n', exitCode: 255 }],
]) {
  test(`close after a ${name} check reaps nothing and says nothing`, async (t) => {
    const { l, stub } = await sshLauncher(t, [sshRecord('box'), sshRecord('held')]);
    await stub.answer(answer);
    const first = await describe(l, 'd1', 'box');
    l.send({ type: 'close', id: 'd1' });

    // A later check that IS live when closed: its reap is the yardstick, sent
    // after any that the first close would have started.
    await fs.writeFile(stub.at('gate'), '');
    l.send({ type: 'describeRemote', id: 'd2', remoteId: 'held' });
    await until(async () => (await stub.lines('pid')).length === 1, 'the second check to start');
    l.send({ type: 'close', id: 'd2' });
    await until(async () => (await stub.reaps()).length >= 1, 'its reap');
    await stub.answer({ stdout: 'HOST\tLinux\n' });
    await describe(l, 'd3', 'box');

    assert.equal((await stub.reaps()).length, 1, 'only the live check was reaped');
    assert.deepEqual(l.frames.filter(f => f.id === 'd1'), [first]);
  });
}

// Invariant: a docker remote is never asked: its stored `/` goes out unchanged and
// nothing is run in the container.
test('docker with / and no verdict sends the stored mirror and execs nothing', async (t) => {
  const { l, cli } = await launcher(t, [dockerRecord('app', { mirror: DEFAULT })]);
  assert.deepEqual(await describe(l, 'd1', 'app'), storedFrame('d1'));
  assert.equal((await cli.argv()).includes('exec'), false);
});
