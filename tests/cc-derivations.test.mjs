// THE DRIFT GUARD: does cc still send the commands the admission table admits?
//
// The table fails closed, so a command cc changes or adds costs a spawn per op
// and nothing goes red. This drives cc's REAL `ProviderSystem` against a
// recording provider and puts every frame it sends through `admits`. V8 block
// coverage catches what driving alone would miss: a derived command, or a branch
// that builds one, that no call here reaches.
//
// It needs a code-conductor checkout (see `derivationsCheckout`), imports from it
// only, and needs a Node that strips types. The ungated half runs anywhere.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { Session } from 'node:inspector/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { admits } from '../src/launcher/admission.mjs';
import { DERIVATIONS_SKIP, PROVIDER_SYSTEM_REL, derivationsCheckout } from './ccCheckout.mjs';
import { readDirsArgv } from './ccReadDirs.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RECORDER = path.join(HERE, 'fixtures', 'recordingProvider.mjs');
const NOTICE = path.join(HERE, 'derivationsNotice.mjs');
const found = derivationsCheckout();

// Every member of `ProviderSystem` that sends a derived command, with the calls
// that reach each shape of it. `frames: 0` marks a call that sends none.
const DRIVE = {
  stat: [(s) => s.stat('/a')],
  lstat: [(s) => s.lstat('/a')],
  readDir: [(s) => s.readDir('/a')],
  readlink: [(s) => s.readlink('/a')],
  realpath: [(s) => s.realpath('/a')],
  removeTree: [(s) => s.removeTree('/a')],
  unlink: [(s) => s.unlink('/a')],
  removeEntry: [(s) => s.removeEntry('/a')],
  symlink: [(s) => s.symlink('t', '/a')],
  mkdir: [(s) => s.mkdir('/a'), (s) => s.mkdir('/a', { recursive: true })],
  chmod: [(s) => s.chmod('/a', 0o100644)],
  readDirs: [
    Object.assign((s) => s.readDirs([]), { frames: 0 }),
    (s) => s.readDirs([{ path: '/' }, { path: '/a/f', statOnly: true }]),
  ],
  assertRemoteKnown: [(s) => s.assertRemoteKnown()],
};

/** The failure text for a frame cc sends that the table does not know, else null. */
function driftFailure({ checkout, member, frame }) {
  const v = admits(frame);
  if (v.ok || v.reason === 'excluded') return null;
  return [
    'cc\'s derived commands moved. Unless your diff touches src/launcher/admission.mjs, your change did not cause this.',
    `cc at ${checkout} sends, for ProviderSystem.${member}: ${JSON.stringify(frame.argv)}`,
    'No row in src/launcher/admission.mjs matches it, so on docker and agent remotes it pays a spawn per op'
      + ' instead of riding the held-open channel.',
    'To fix: edit ROWS in src/launcher/admission.mjs (or EXCLUDED, to refuse it by name), then the table in'
      + ' docs/protocol.md "Which frames ride it" and the copies in tests/admission.test.mjs and'
      + ' tests/ccReadDirs.mjs. If you are not doing that now, file a card.',
  ].join('\n');
}

const DERIVE_CALL = /this\.#derive(?:Ok)?\(/g;

/**
 * Every derived command in `source` that `functions` (V8 coverage) says the
 * calls did not reach: a zero-count range starting between a deriving function's
 * start and the end of its last derive statement.
 */
function undriven(source, functions) {
  const zero = functions.flatMap(f => f.ranges.filter(r => r.count === 0)
    .map(r => ({ ...r, name: f.functionName })));
  const misses = [];
  let sites = 0;
  for (const f of functions) {
    if (!f.functionName || f.functionName === 'ProviderSystem') continue;
    const { startOffset, endOffset } = f.ranges[0];
    const calls = [...source.slice(startOffset, endOffset).matchAll(DERIVE_CALL)];
    if (calls.length === 0) continue;
    sites += calls.length;
    const cut = source.indexOf(';', startOffset + calls.at(-1).index);
    for (const r of zero) {
      if (r.startOffset < startOffset || r.startOffset > cut) continue;
      misses.push(`\`${f.functionName}\`: \`${source.slice(r.startOffset, Math.min(r.endOffset, r.startOffset + 120))}\``);
    }
  }
  return { sites, misses };
}

// The name of the innermost function containing `offset`.
function enclosing(functions, offset) {
  return functions
    .filter(f => f.functionName && f.ranges[0].startOffset <= offset && offset < f.ranges[0].endOffset)
    .sort((a, b) => (a.ranges[0].endOffset - a.ranges[0].startOffset) - (b.ranges[0].endOffset - b.ranges[0].startOffset))[0]
    ?.functionName;
}

// PINS that cc cannot move a derived command without this repo's next test run
// going red.
test('every derived command cc sends is admitted or excluded by name, and none goes undriven',
  { skip: found.skip }, async (t) => {
    const { checkout } = found;
    const file = path.join(checkout, PROVIDER_SYSTEM_REL);
    const url = pathToFileURL(file).href;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-derivations-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));

    // Coverage starts BEFORE the import, so the script is compiled under it.
    const inspector = new Session();
    inspector.connect();
    t.after(() => inspector.disconnect());
    await inspector.post('Profiler.enable');
    await inspector.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });

    let ProviderSystem;
    try { ({ ProviderSystem } = await import(url)); }
    catch (e) { assert.fail(`could not load cc's ProviderSystem from ${checkout}: ${e?.stack ?? e}`); }

    const log = path.join(dir, 'frames');
    await fs.writeFile(log, '');
    const sys = new ProviderSystem({
      id: 'recorder', remoteId: 'r', launch: { argv: [process.execPath, RECORDER, log] },
    });
    t.after(() => sys.dispose());

    const frames = async () => (await fs.readFile(log, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l));
    let seen = 0;
    let readDirsSent;
    for (const [member, calls] of Object.entries(DRIVE)) {
      assert.equal(typeof sys[member], 'function',
        `this cc has no \`${member}\`: the checkout is older than the admission table, or cc removed it`);
      for (const call of calls) {
        // Rejects, since the recorder answers 1; the recorded frame is the point.
        await call(sys).catch(() => {});
        const all = await frames();
        const sent = all.slice(seen);
        seen = all.length;
        assert.equal(sent.length, call.frames ?? 1, `ProviderSystem.${member} sent ${JSON.stringify(sent)}`);
        for (const frame of sent) {
          const failure = driftFailure({ checkout, member, frame });
          if (failure) assert.fail(failure);
          if (member === 'readDirs') readDirsSent = frame.argv;
        }
      }
    }
    assert.deepEqual(readDirsSent, readDirsArgv('L/', 'S/a/f'), 'tests/ccReadDirs.mjs is no longer cc\'s argv');

    const { result } = await inspector.post('Profiler.takePreciseCoverage');
    const functions = result.find(s => s.url === url)?.functions;
    assert.ok(functions, `no coverage was taken for ${url}`);
    const source = await fs.readFile(file, 'utf8');
    const { sites, misses } = undriven(source, functions);
    // Neither check may pass vacuously after a refactor of cc's.
    assert.ok(sites > 0, 'no `this.#derive(` call site was found in cc\'s ProviderSystem');
    assert.ok(functions.some(f => f.ranges[0].count === 0),
      'coverage reports no uncalled function at all, so it cannot show what went undriven');
    for (const m of source.matchAll(/this\.#exec\(\{ argv/g)) {
      const name = enclosing(functions, m.index);
      assert.ok(name === '#derive' || name === 'assertRemoteKnown',
        `\`${name}\` sends a command without going through \`#derive\`: teach this test to see it`);
    }
    assert.equal(misses.length, 0, misses.map(m => 'cc\'s ProviderSystem has a derived command this test'
      + ` does not drive: ${m}. Add a call to DRIVE in tests/cc-derivations.test.mjs, then admit or`
      + ' exclude what it sends.').join('\n'));
  });

// PINS the lookup: which checkout is read, and that only the absence of one is a
// skip.
test('the guard reads CC_CHECKOUT, else REPO_DIR, else skips; a wrong CC_CHECKOUT throws', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-lookup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cc = path.join(root, 'cc');
  const empty = path.join(root, 'empty');
  await fs.mkdir(path.dirname(path.join(cc, PROVIDER_SYSTEM_REL)), { recursive: true });
  await fs.writeFile(path.join(cc, PROVIDER_SYSTEM_REL), '');
  await fs.mkdir(empty);

  assert.deepEqual(derivationsCheckout({ CC_CHECKOUT: cc }), { checkout: cc });
  assert.deepEqual(derivationsCheckout({ CC_CHECKOUT: cc, REPO_DIR: empty }), { checkout: cc });
  assert.deepEqual(derivationsCheckout({ REPO_DIR: cc }), { checkout: cc });
  assert.deepEqual(derivationsCheckout({ REPO_DIR: empty }), { skip: DERIVATIONS_SKIP });
  assert.deepEqual(derivationsCheckout({}), { skip: DERIVATIONS_SKIP });
  assert.throws(() => derivationsCheckout({ CC_CHECKOUT: empty, REPO_DIR: cc }),
    (e) => e.message.includes(empty));
});

// PINS that a skipped guard cannot be silent.
test('the notice prints the skip reason when there is no checkout', () => {
  const env = { ...process.env };
  delete env.CC_CHECKOUT;
  delete env.REPO_DIR;
  const res = spawnSync(process.execPath, [NOTICE], { env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes(DERIVATIONS_SKIP), res.stdout);
});

// PINS that the guard can go red, and that its failure says where to go.
test('a frame one byte off the table yields a failure naming the argv and the files to edit', () => {
  const argv = readDirsArgv('L/a').map((v, i) => (i === 7 ? '1001' : v));
  const frame = { type: 'exec', id: 'x', cwd: '/', stdin: 'ignore', argv };
  const msg = driftFailure({ checkout: '/cc', member: 'readDirs', frame });
  for (const part of [JSON.stringify(argv), 'src/launcher/admission.mjs', 'docs/protocol.md']) {
    assert.ok(msg.includes(part), `${part} in ${msg}`);
  }
  assert.equal(driftFailure({ checkout: '/cc', member: 'readDirs', frame: { ...frame, argv: readDirsArgv('L/a') } }), null);
});
