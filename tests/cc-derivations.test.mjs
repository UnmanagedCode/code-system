// THE DRIFT GUARD: does cc still send the commands the admission table admits?
//
// The table fails closed, so a command cc changes or adds costs a spawn per op
// and nothing goes red. This drives cc's REAL `ProviderSystem` against a
// recording provider and puts every frame it sends through `admits`. Two checks
// catch what driving alone would miss: V8 block coverage, for a derived command
// or a branch that no call here reaches, and a reviewed copy of each deriving
// function's parameters, for a new input that shapes the argv without a branch
// (`??`, a spread, `?.`).
//
// It needs a code-conductor checkout (see `derivationsCheckout`), imports from it
// only, and needs a Node that strips types. The ungated half runs anywhere.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs, realpathSync } from 'node:fs';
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

// The functions whose inputs shape a derived command, and the parameter text of
// each as reviewed. Update an entry only after DRIVE covers what it now takes.
const REVIEWED_INPUTS = {
  assertRemoteKnown: '',
  '#derive': "what: string, argv: string[], cwd = '/', maxBufferBytes?: number",
  '#deriveOk': 'what: string, argv: string[]',
  stat: 'p: string',
  lstat: 'p: string',
  readDir: 'p: string',
  readDirs: 'reqs: readonly ReadDirsRequest[]',
  readlink: 'p: string',
  symlink: 'target: string, p: string',
  '#symlink': 'target: string, p: string',
  removeEntry: 'p: string',
  '#removeEntry': 'p: string',
  realpath: 'p: string',
  mkdir: 'p: string, { recursive = false }: { recursive?: boolean } = {}',
  removeTree: 'p: string',
  unlink: 'p: string',
  chmod: 'p: string, mode: number',
};

// The named types in those parameters, whose fields are inputs too: the members
// of each as reviewed, from cc's src/systems/system.ts.
const REVIEWED_TYPES = { ReadDirsRequest: 'path: string; statOnly?: boolean;' };

function typeFailures(source, reviewed) {
  return Object.entries(reviewed).flatMap(([name, members]) => {
    const body = new RegExp(`interface ${name} \\{([^}]*)\\}`).exec(source)?.[1];
    const found = body?.replace(/\/\/.*$/gm, '').replace(/\s+/g, ' ').trim();
    return found === members ? [] : [`the members of ${name} changed: reviewed ${JSON.stringify(members)}, cc has`
      + ` ${JSON.stringify(found)}. Drive the new field in DRIVE, admit or exclude what it sends, then update`
      + ' REVIEWED_TYPES in tests/cc-derivations.test.mjs.'];
  });
}

// The text between the parentheses of the function starting at `start`.
function parameters(source, start) {
  const open = source.indexOf('(', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '(') depth++;
    else if (source[i] === ')' && --depth === 0) return source.slice(open + 1, i).replace(/\s+/g, ' ').trim();
  }
  return null;
}

// name → parameter text, of `#derive`, of every function that calls it, and of
// every member DRIVE calls (a public wrapper of a private deriving function).
function derivingInputs(source, functions) {
  const inputs = {};
  for (const f of functions) {
    const { startOffset, endOffset } = f.ranges[0];
    const name = f.functionName;
    if (!name || name === 'ProviderSystem') continue;
    const derives = name === '#derive' || source.slice(startOffset, endOffset).match(DERIVE_CALL);
    if (!derives && !Object.hasOwn(DRIVE, name)) continue;
    inputs[name] = [inputs[name], parameters(source, startOffset)].filter(v => v !== undefined).join(' | ');
  }
  return inputs;
}

/** What the source shows that driving and coverage cannot; empty when nothing. */
function sourceFailures(source, functions, reviewed) {
  const failures = [];
  const inputs = derivingInputs(source, functions);
  for (const name of new Set([...Object.keys(reviewed), ...Object.keys(inputs)])) {
    if (inputs[name] === reviewed[name]) continue;
    failures.push(`the inputs of ProviderSystem.${name} changed: reviewed ${JSON.stringify(reviewed[name])},`
      + ` cc has ${JSON.stringify(inputs[name])}. Drive the new option in DRIVE, admit or exclude what it`
      + ' sends, then update REVIEWED_INPUTS in tests/cc-derivations.test.mjs.');
  }
  // Passed as a value or bound, `#derive` would build commands no check sees.
  for (const m of source.matchAll(/\.\s*#derive(?:Ok)?\b/g)) {
    if (source.slice(m.index - 4, m.index) === 'this' && /^\.#derive(?:Ok)?\(/.test(source.slice(m.index))) continue;
    failures.push(`\`${enclosing(functions, m.index)}\` uses \`#derive\` other than by calling it on \`this\`:`
      + ' teach this test to see it');
  }
  const senders = [...source.matchAll(/this\.#exec\(\{ argv/g)].map(m => enclosing(functions, m.index));
  if (!senders.includes('#derive')) failures.push('no `this.#exec({ argv` was found inside `#derive`: teach this test its new form');
  for (const name of senders.filter(n => n !== '#derive' && n !== 'assertRemoteKnown')) {
    failures.push(`\`${name}\` sends a command without going through \`#derive\`: teach this test to see it`);
  }
  return failures;
}

function loadFailure(checkout, e) {
  const why = e?.code === 'ERR_UNKNOWN_FILE_EXTENSION'
    ? `this Node (${process.version}) cannot strip TypeScript types; run the test with Node 22.18 or later`
    : e?.stack ?? e;
  return `could not load cc's ProviderSystem from ${checkout}: ${why}`;
}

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
    // Coverage names a script by its real path.
    const file = realpathSync(path.join(checkout, PROVIDER_SYSTEM_REL));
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
    catch (e) { assert.fail(loadFailure(checkout, e)); }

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
    const failures = [
      ...sourceFailures(source, functions, REVIEWED_INPUTS),
      ...typeFailures(await fs.readFile(path.join(checkout, 'src', 'systems', 'system.ts'), 'utf8'), REVIEWED_TYPES),
    ];
    assert.equal(failures.length, 0, failures.join('\n'));
    assert.equal(misses.length, 0, misses.map(m => 'cc\'s ProviderSystem has a derived command this test'
      + ` does not drive: ${m}. Add a call to DRIVE in tests/cc-derivations.test.mjs, then admit or`
      + ' exclude what it sends.').join('\n'));
  });

// PINS the lookup: which checkout is read, and that only the absence of one is a
// skip.
test('the guard reads CC_CHECKOUT, else REPO_DIR, else skips; a wrong CC_CHECKOUT throws', async (t) => {
  const root = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-lookup-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cc = path.join(root, 'cc');
  const empty = path.join(root, 'empty');
  await fs.mkdir(path.dirname(path.join(cc, PROVIDER_SYSTEM_REL)), { recursive: true });
  await fs.writeFile(path.join(cc, PROVIDER_SYSTEM_REL), '');
  await fs.mkdir(empty);

  await fs.symlink(cc, path.join(root, 'link'));

  assert.deepEqual(derivationsCheckout({ CC_CHECKOUT: path.join(root, 'link') }), { checkout: cc });
  assert.deepEqual(derivationsCheckout({ REPO_DIR: path.join(root, 'link') }), { checkout: cc });
  assert.deepEqual(derivationsCheckout({ CC_CHECKOUT: cc }), { checkout: cc });
  assert.deepEqual(derivationsCheckout({ CC_CHECKOUT: cc, REPO_DIR: empty }), { checkout: cc });
  assert.deepEqual(derivationsCheckout({ REPO_DIR: cc }), { checkout: cc });
  assert.deepEqual(derivationsCheckout({ REPO_DIR: empty }), { skip: DERIVATIONS_SKIP });
  assert.deepEqual(derivationsCheckout({}), { skip: DERIVATIONS_SKIP });
  assert.throws(() => derivationsCheckout({ CC_CHECKOUT: empty, REPO_DIR: cc }),
    (e) => e.message.includes(empty));
});

function runNotice(over) {
  const env = { ...process.env };
  delete env.CC_CHECKOUT;
  delete env.REPO_DIR;
  const res = spawnSync(process.execPath, [NOTICE], { env: { ...env, ...over }, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout;
}

// PINS that a skipped guard cannot be silent, and a run that checked says
// nothing.
test('the notice prints the skip reason when there is no checkout, and nothing when there is one', async (t) => {
  assert.ok(runNotice({}).includes(DERIVATIONS_SKIP));
  const cc = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-notice-'));
  t.after(() => fs.rm(cc, { recursive: true, force: true }));
  await fs.mkdir(path.dirname(path.join(cc, PROVIDER_SYSTEM_REL)), { recursive: true });
  await fs.writeFile(path.join(cc, PROVIDER_SYSTEM_REL), '');
  assert.equal(runNotice({ CC_CHECKOUT: cc }), '');
  assert.equal(runNotice({ REPO_DIR: cc }), '');
});

// PINS that the notice is the last thing a green `npm test` runs.
test('package.json\'s `test` script ends by running the notice', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(HERE, '..', 'package.json'), 'utf8'));
  assert.ok(pkg.scripts.test.endsWith('&& node tests/derivationsNotice.mjs'), pkg.scripts.test);
});

// A coverage entry for the function written as `text` in `source`.
const covered = (source, functionName, text) => ({
  functionName,
  ranges: [{ startOffset: source.indexOf(text), endOffset: source.indexOf(text) + text.length, count: 1 }],
});

// PINS what the source checks catch: a new input, `#derive` used as a value, and
// an `#exec` site the pattern no longer finds.
test('the source checks red on a new input, an indirect `#derive`, and a reformatted send', () => {
  const derive = 'async #derive(argv) { return this.#exec({ argv }); }';
  const check = (mkdir, send = derive) => {
    const source = `class P { ${send} ${mkdir} }`;
    return sourceFailures(source, [covered(source, '#derive', send), covered(source, 'mkdir', mkdir)],
      { '#derive': 'argv', mkdir: 'p, { recursive = false } = {}' });
  };
  const good = 'async mkdir(p,\n    { recursive = false } = {}) { this.#derive([p]); }';
  assert.deepEqual(check(good), []);
  const wider = check('async mkdir(p, { recursive = false, extra } = {}) { this.#derive([p, ...(extra ?? [])]); }');
  assert.equal(wider.length, 1);
  assert.match(wider[0], /ProviderSystem\.mkdir .*REVIEWED_INPUTS/);
  for (const use of ['this.#derive.bind(this)', 'run(this.#derive)', 'self.#derive(p)']) {
    const got = check(`async mkdir(p, { recursive = false } = {}) { this.#derive([p]); ${use}; }`);
    assert.equal(got.length, 1, use);
    assert.match(got[0], /`mkdir` uses `#derive`/);
  }
  const reformatted = check(good, 'async #derive(argv) { return this.#exec({\n argv }); }');
  assert.equal(reformatted.length, 1);
  assert.match(reformatted[0], /inside `#derive`/);
});

// PINS that a new field on a named input type reds, and a comment does not.
test('the type check reds on a new field of a named input type', () => {
  const check = (body) => typeFailures(`export interface R {${body}}`, { R: 'path: string;' });
  assert.deepEqual(check('\n  // why\n  path: string;\n'), []);
  assert.match(check(' path: string; depth?: number; ')[0], /REVIEWED_TYPES/);
});

// PINS that a Node unable to load cc's TypeScript is told which Node it needs.
test('a load failure for want of type stripping names the Node version needed', () => {
  const e = Object.assign(new TypeError('Unknown file extension ".ts"'), { code: 'ERR_UNKNOWN_FILE_EXTENSION' });
  assert.match(loadFailure('/cc', e), /22\.18 or later/);
  assert.doesNotMatch(loadFailure('/cc', new SyntaxError('broken')), /22\.18/);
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
