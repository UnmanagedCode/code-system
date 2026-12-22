#!/usr/bin/env node
// WHAT THE HELD-OPEN CHANNEL IS WORTH, re-derived on the reader's own host
// rather than quoted from someone's terminal.
//
//   node tests/bench-channel.mjs                       # docker; skips loudly with no daemon
//   CODE_SYSTEM_DOCKER='["sudo","-n","docker"]' node tests/bench-channel.mjs
//   node tests/bench-channel.mjs --kind ssh            # against a fixture sshd container
//   node tests/bench-channel.mjs --kind ssh --check    # and the channel's behaviour there
//   CODE_SYSTEM_BENCH_SSH_CONFIG=<file> node tests/bench-channel.mjs --kind ssh
//     # an existing host instead: <file> holds a remote's `config` object. It is
//     # copied into a temporary store and never printed.
//
// It drives the SHIPPED launcher — the same argv a cc System row carries —
// replaying the frames cc sends, once per arm. Nothing here is a
// micro-benchmark of the framing: every number is a full frame round trip
// through main.mjs, the store lookup, the session and the transport. Exit 1 if
// the arms answer differently; over ssh also if a warm op is not faster on the
// channel than in both arms without it, or if `--check` fails.
//
// NEVER PART OF `npm test`: it needs a daemon or a host.
//
// THE FIXTURE CREATES AND DESTROYS A CONTAINER; THE PROVIDER NEVER DOES. On the
// target it writes only inside `/tmp/cc-bench-<random>`, which it removes. It
// kills only its own launchers' ssh clients.

import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHANNEL_ENV } from '../src/launcher/channel.mjs';
import { shellQuote } from '../src/launcher/fileops.mjs';
import { createSshTransport } from '../src/launcher/kinds/ssh.mjs';
import { makeRunner } from '../src/launcher/run.mjs';
import { SCHEMA } from '../src/store.mjs';
import { readDirsArgv } from './ccReadDirs.mjs';
import { Launcher } from './helpers.mjs';
import { SKIP_REASON, resolveDockerCli, withContainer } from './dockerFixture.mjs';
import * as sshFixture from './sshFixture.mjs';

const SCRIPT = 'bench-channel';
const SSH_CONFIG_ENV = 'CODE_SYSTEM_BENCH_SSH_CONFIG';
const REPS = 20;
// Frames run per op before the clock starts: they pay the channel's lazy open.
const WARMUP = 3;
const EXTRA_REPS = 3;
// Past the pool's idle-probe threshold.
const IDLE_MS = 6_000;
const CHECK_RUNS = 25;
const KILL_RUNS = 5;
const BIG_BYTES = 30 * 1024 * 1024;
const MANY_FILES = 5_000;
const FRAME_TIMEOUT_MS = 60_000;

const cleanups = [];
const lifecycle = { after: (fn) => cleanups.push(fn) };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const E = ['env', 'LC_ALL=C'];
const FIND_FIELDS = '%y\\t%m\\t%s\\t%T@\\t%l';
// The chain cc revalidates before a file tool: every directory from the root
// down to the file's parent, each listed. These paths exist on a Linux image and
// under Git Bash alike.
const CHAIN = ['/', '/usr', '/usr/bin', '/usr/lib', '/etc'];
const KB = Buffer.from('0123456789abcdef'.repeat(64));

const exec = (remoteId, id, argv) => ({ type: 'exec', id, remoteId, cwd: '/', stdin: 'ignore', argv });
const readDir = (remoteId, id, dir) => exec(remoteId, id,
  [...E, 'find', `${dir}/.`, '-mindepth', '1', '-maxdepth', '1', '-printf', `${FIND_FIELDS}\\t%f\\n`]);
const writeFrames = (remoteId, id, file) => [
  { type: 'writeFile', id, remoteId, path: file, atomic: true },
  { type: 'data', id, seq: 0, dataB64: KB.toString('base64') },
  { type: 'end', id },
];

// EXACTLY the argv cc's `#derive` catalogue sends, so what is measured is what a
// worker actually pays.
function opList(remoteId, dir) {
  const on = (argv) => (id) => [exec(remoteId, id, argv)];
  const read = (file) => (id) => [{ type: 'readFile', id, remoteId, path: file }];
  return [
    { name: 'stat', frames: on([...E, 'stat', '-L', '-c', '%f %s %.3Y', '--', '/usr/lib']) },
    { name: 'lstat', frames: on([...E, 'find', '/usr/lib', '-maxdepth', '0', '-printf', `${FIND_FIELDS}\\n`]) },
    { name: 'readDir', frames: (id) => [readDir(remoteId, id, '/usr/lib')] },
    { name: 'realpath', frames: on([...E, 'realpath', '-e', '--', '/usr/lib']) },
    { name: 'readDirs', frames: on(readDirsArgv(...CHAIN.map(p => `L${p}`))), comparable: withoutMtimes },
    { name: 'liveness', frames: on(['true']) },
    { name: 'readFile', frames: read('/etc/profile') },
    { name: 'read 1 KB', frames: read(`${dir}/kb`) },
    { name: 'write 1 KB', frames: (id) => writeFrames(remoteId, id, `${dir}/written`) },
  ];
}

const TERMINAL = ['exit', 'error', 'end', 'writeFileResult'];
const terminal = (l, id) => l.waitFor(f => f.id === id && TERMINAL.includes(f.type), { timeoutMs: FRAME_TIMEOUT_MS });
const bytes = (l, id, type) => Buffer.concat(l.frames.filter(f => f.id === id && f.type === type)
  .map(f => Buffer.from(f.dataB64, 'base64')));

// A live host's directories change under the run, so a `readDirs` record's mtime
// (the field ahead of its first NUL) is left out of the comparison.
const withoutMtimes = (b) => b.toString('latin1').replace(/\t\d+\.\d+\0/g, '\t\0');

// What cc would see of an op, as one comparable string.
function answerOf(l, id, f, comparable = (b) => b) {
  const hash = (b) => createHash('sha256').update(b).digest('hex').slice(0, 16);
  return `${f.type} ${f.code ?? ''} out=${hash(comparable(bytes(l, id, 'stdout')))} err=${hash(bytes(l, id, 'stderr'))}`
    + ` data=${hash(bytes(l, id, 'data'))}`;
}

let seq = 0;
async function timed(l, op) {
  const id = `q${seq++}`;
  const frames = op.frames(id);
  const started = process.hrtime.bigint();
  for (const f of frames) l.send(f);
  const f = await terminal(l, id);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  if (f.type === 'error') throw new Error(`${op.name} failed: ${JSON.stringify(f)}`);
  return { ms, answer: answerOf(l, id, f, op.comparable) };
}

function stats(ms) {
  const s = [...ms].sort((a, b) => a - b);
  const at = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
  return { min: s[0], median: at(0.5), p90: at(0.9) };
}

async function writeStore(remotes, kind, config) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-bench-'));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'remotes'), { recursive: true });
  for (const remoteId of remotes) {
    await fs.writeFile(path.join(dir, 'remotes', `${remoteId}.json`), `${JSON.stringify({
      schema: SCHEMA, remoteId, kind, label: remoteId, config, enabled: true, mirror: null,
      baseline: { state: 'ok', fingerprint: null, missing: [], checkedAt: null },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }, null, 2)}\n`, { mode: 0o600 });
  }
  return dir;
}

async function launch(side, channel) {
  const l = new Launcher(['--kind', side.kind], { ...side.env, [CHANNEL_ENV]: channel ? '1' : '0' });
  cleanups.push(() => l.kill());
  await l.hello();
  return l;
}

async function end(l) {
  l.closeStdin();
  await l.exited;
}

/** One arm: fresh launchers with the channel on or off, timed op by op. */
async function runArm(side, ops, arm) {
  if (side.transport) {
    if (arm.master) await side.transport.connect(side.config);
    else await side.transport.disconnect(side.config);
  }
  const results = new Map();
  const answers = new Map();
  const note = (name, answer) => answers.set(name, (answers.get(name) ?? new Set()).add(answer));
  const l = await launch(side, arm.channel);
  for (const op of ops) {
    for (let i = 0; i < WARMUP; i++) await timed(l, op);
    const samples = [];
    for (let i = 0; i < REPS; i++) {
      const r = await timed(l, op);
      samples.push(r.ms);
      note(op.name, r.answer);
    }
    results.set(op.name, stats(samples));
  }
  // The write's content, read back.
  const readBack = `q${seq++}`;
  l.send({ type: 'readFile', id: readBack, remoteId: side.remoteId, path: `${side.dir}/written` });
  await terminal(l, readBack);
  if (!bytes(l, readBack, 'data').equals(KB)) throw new Error(`${arm.name}: the written file does not read back`);

  const lstat = ops.find(o => o.name === 'lstat');
  const idle = [];
  for (let i = 0; i < EXTRA_REPS; i++) {
    await sleep(IDLE_MS);
    idle.push((await timed(l, lstat)).ms);
  }
  const stderr = () => l.stderr;
  await end(l);
  const first = [];
  for (let i = 0; i < EXTRA_REPS; i++) {
    const fresh = await launch(side, arm.channel);
    first.push((await timed(fresh, lstat)).ms);
    await end(fresh);
  }
  const extra = new Map([['first op', stats(first)], [`after ${IDLE_MS / 1000} s idle`, stats(idle)]]);
  return { results, extra, answers, stderr: stderr() };
}

function report(arms, runs, ops) {
  const pad = (s, n) => String(s).padEnd(n);
  const cell = (s) => `${s.median.toFixed(1)} ms (min ${s.min.toFixed(1)}, p90 ${s.p90.toFixed(1)})`;
  console.log(`${pad('op (median)', 16)}${arms.map(a => pad(a.name, 36)).join('')}speed-up`);
  const row = (name, pick) => {
    const stat = runs.map(r => pick(r).get(name));
    const gain = stat.slice(0, -1).map(s => `${(s.median / stat.at(-1).median).toFixed(1)}x`).join(' / ');
    console.log(`${pad(name, 16)}${stat.map(s => pad(cell(s), 36)).join('')}${gain}`);
    return stat;
  };
  const failures = [];
  for (const { name } of ops) {
    const stat = row(name, r => r.results);
    const seen = new Set(runs.flatMap(r => [...r.answers.get(name)]));
    if (seen.size !== 1) failures.push(`${name}: the arms answer differently: ${[...seen].join(' | ')}`);
    if (ops.requireFaster && stat.slice(0, -1).some(s => stat.at(-1).median >= s.median)) {
      failures.push(`${name}: not faster on the channel`);
    }
  }
  console.log('(the two rows below carry no threshold)');
  for (const name of runs[0].extra.keys()) row(name, r => r.extra);
  return failures;
}

// ── --check: the channel's behaviour on this target ──────────────────

// The pids of every ssh client of `pid` that holds a channel.
async function channelClients(pid) {
  const parents = new Map();
  const channel = [];
  for (const d of await fs.readdir('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = await fs.readFile(`/proc/${d}/stat`, 'latin1');
      parents.set(Number(d), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
      const args = (await fs.readFile(`/proc/${d}/cmdline`, 'latin1')).split('\0');
      if (args.includes('ControlPath=none')) channel.push(Number(d));
    } catch { /* gone */ }
  }
  const under = (p) => { for (let q = p; q > 1; q = parents.get(q)) if (q === pid) return true; return false; };
  return channel.filter(under);
}

async function check(side, marker, probe) {
  const failures = [];
  const l = await launch(side, true);
  const kb = { name: 'read 1 KB', frames: (id) => [{ type: 'readFile', id, remoteId: marker, path: `${side.dir}/kb` }] };
  const next = async (what) => {
    const id = `q${seq++}`;
    const started = Date.now();
    for (const f of kb.frames(id)) l.send(f);
    const f = await terminal(l, id);
    const took = Date.now() - started;
    const ok = f.type === 'end' && bytes(l, id, 'data').equals(KB) && took < 10_000;
    if (!ok) failures.push(`${what}: the next op answered ${JSON.stringify(f)} in ${took} ms`);
    return ok;
  };

  const cancelled = [
    ['readDirs', (id) => [exec(marker, id, readDirsArgv(`L${side.dir}/many`, 'L/usr/bin', 'L/usr/lib'))]],
    ['long find', (id) => [readDir(marker, id, `${side.dir}/many`)]],
    ['30 MB read', (id) => [{ type: 'readFile', id, remoteId: marker, path: `${side.dir}/big` }]],
  ];
  // Whether the op ended before it could be interrupted.
  const ended = (id) => l.frames.some(f => f.id === id && ['exit', 'readFileResult'].includes(f.type));
  // How long the fastest of a few warm runs takes; a first run also pays the
  // channel's open.
  const fastest = async (name, frames) => {
    const whole = [];
    for (let i = 0; i <= WARMUP; i++) whole.push((await timed(l, { name, frames })).ms);
    return Math.min(...whole.slice(1));
  };
  let midway = 0;
  for (const [name, frames] of cancelled) {
    let delay = (await fastest(name, frames)) / 2;
    if (name === '30 MB read') midway = delay;
    let landed = 0;
    let bad = 0;
    for (let i = 0; landed < CHECK_RUNS && i < 4 * CHECK_RUNS; i++) {
      const id = `q${seq++}`;
      for (const f of frames(id)) l.send(f);
      await sleep(delay);
      l.send({ type: 'close', id });
      if (!await next(`cancelled ${name} #${i}`)) bad += 1;
      // A close that came too late proves nothing: try sooner.
      if (ended(id)) delay *= 0.8;
      else landed += 1;
    }
    console.log(`check: ${name} closed mid-op ${landed} times (last after ${delay.toFixed(0)} ms) — ${bad} bad next ops`);
    if (landed < CHECK_RUNS) failures.push(`${name}: closed mid-op only ${landed} of ${CHECK_RUNS} times`);
  }

  let killed = 0;
  let delay = midway;
  for (let i = 0; killed < KILL_RUNS && i < 6 * KILL_RUNS; i++) {
    const id = `q${seq++}`;
    l.send({ type: 'readFile', id, remoteId: marker, path: `${side.dir}/big` });
    await sleep(delay);
    const clients = await channelClients(l.pid);
    for (const pid of clients) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    const f = await terminal(l, id);
    if (f.type === 'error' && f.code === 'ETRANSPORT') killed += 1;
    else if (f.type === 'end') delay *= 0.8;
    else failures.push(`killed client #${i} (${clients.length} found): answered ${f.type} ${f.code ?? ''}`);
    // Every channel client was killed: let the launcher see the idle ones go.
    await sleep(200);
    await next(`killed client #${i}`);
  }
  console.log(`check: ssh client killed during a 30 MB read — ${killed} times ETRANSPORT, then a next op`);
  if (killed < KILL_RUNS) failures.push(`killed the client mid-read only ${killed} of ${KILL_RUNS} times`);

  await end(l);
  const reapFailures = (l.stderr.match(/reap failed/g) ?? []).length;
  console.log(`check: ${reapFailures} reap warnings from the launcher`);
  await sleep(5_000);
  // Counted from a second launcher, under another remote id.
  const other = await launch(side, true);
  const id = `q${seq++}`;
  other.send(exec(probe, id, ['/bin/sh', '-c',
    'n=0; for d in /proc/[0-9]*; do if tr \'\\0\' \'\\n\' < "$d/environ" 2>/dev/null | grep -qx "CC_REMOTE=$1";'
    + ' then n=$((n+1)); fi; done; echo "$n"', 'sh', marker]));
  const f = await terminal(other, id);
  const left = bytes(other, id, 'stdout').toString().trim();
  await end(other);
  console.log(`check: processes left with the first launcher's CC_REMOTE: ${left}`);
  if (f.code !== 0 || left !== '0') failures.push(`${left || '?'} processes left after the launcher ended`);
  return failures;
}

// ── the two kinds ────────────────────────────────────────────────────

async function dockerSide() {
  const found = await resolveDockerCli();
  if (!found) return null;
  console.log(`${SCRIPT}: docker ${JSON.stringify(found.cli)} → server ${found.serverVersion}`);
  const container = await withContainer(lifecycle, found.cli, { stem: 'bench' });
  return { kind: 'docker', config: { container }, env: { CODE_SYSTEM_DOCKER: JSON.stringify(found.cli) }, transport: null };
}

async function sshSide() {
  const file = process.env[SSH_CONFIG_ENV];
  if (file) {
    // Control sockets of its own, so no master of anyone else's is touched.
    const tmp = await fs.mkdtemp('/tmp/ccbench-');
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));
    process.env.TMPDIR = tmp;
    const transport = createSshTransport();
    let raw;
    try { raw = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (e) { throw new Error(`${SSH_CONFIG_ENV} could not be read as JSON (${e?.code ?? e?.name})`); }
    const valid = transport.validateConfig(raw);
    if (!valid.ok) throw new Error(valid.error);
    console.log(`${SCRIPT}: the host in ${SSH_CONFIG_ENV}`);
    cleanups.push(() => transport.disconnect(valid.config).catch(() => {}));
    return { kind: 'ssh', config: valid.config, env: {}, transport };
  }
  const gate = await sshFixture.resolveSshGate();
  if (!gate) return null;
  const target = await sshFixture.withSshTarget(lifecycle, gate, { stem: 'bench' });
  console.log(`${SCRIPT}: fixture sshd container ${target.name}`);
  return { kind: 'ssh', config: target.config, env: { CODE_SYSTEM_SSH: target.sshEnv }, transport: target.transport() };
}

async function main() {
  const args = process.argv.slice(2);
  const kind = args.includes('--kind') ? args[args.indexOf('--kind') + 1] : 'docker';
  const checking = args.includes('--check');
  if (!['docker', 'ssh'].includes(kind) || (checking && kind !== 'ssh')) {
    console.error(`${SCRIPT}: use --kind docker|ssh, and --check with --kind ssh only`);
    return 2;
  }
  const side = await (kind === 'ssh' ? sshSide() : dockerSide());
  if (!side) {
    console.log(`${SCRIPT}: SKIPPED — ${kind === 'ssh' ? sshFixture.SKIP_REASON : SKIP_REASON}`);
    return 0;
  }
  const marker = `bench-${randomBytes(6).toString('hex')}`;
  const probe = `probe-${randomBytes(6).toString('hex')}`;
  const store = await writeStore([marker, probe], side.kind, side.config);
  side.env.CODE_SYSTEM_STORE = store;
  side.remoteId = marker;
  side.dir = `/tmp/cc-bench-${randomBytes(8).toString('hex')}`;

  // The fixtures on the target, over a transport of this process's own.
  const env = side.env.CODE_SYSTEM_SSH;
  const transport = side.kind === 'ssh'
    ? createSshTransport(env ? { cli: JSON.parse(env) } : {})
    : (await import('../src/launcher/kinds/docker.mjs'))
      .createDockerTransport({ cli: JSON.parse(side.env.CODE_SYSTEM_DOCKER) });
  const run = makeRunner(transport, side.config, marker);
  const onTarget = async (script, stdinData = null) => {
    const res = await run({ script, stdinData });
    if (res.code !== 0) throw new Error(`preparing the target failed: ${res.stderr}`);
  };
  const d = shellQuote(side.dir);
  cleanups.push(() => onTarget(`rm -rf -- ${d}`));
  await onTarget(`mkdir -- ${d} && cat > ${d}/kb`, KB);
  if (checking) {
    await onTarget(`head -c ${BIG_BYTES} /dev/urandom > ${d}/big && mkdir ${d}/many && cd ${d}/many`
      + ` && seq ${MANY_FILES} | xargs touch`);
  }

  const ops = opList(marker, side.dir);
  ops.requireFaster = side.kind === 'ssh';
  const arms = side.kind === 'ssh'
    ? [
      { name: 'before, no master', channel: false, master: false },
      { name: 'before, master', channel: false, master: true },
      { name: 'after (channel)', channel: true, master: true },
    ]
    : [{ name: 'per-op spawn (off)', channel: false }, { name: 'held-open channel (on)', channel: true }];
  console.log(`${SCRIPT}: ${REPS} samples per op after ${WARMUP} warm-ups, ${EXTRA_REPS} for the last two rows`);
  console.log(`${SCRIPT}: the arms' readDirs answers are compared without mtimes\n`);
  // In turn, so the arms do not disturb each other's timings.
  const runs = [];
  for (const arm of arms) runs.push(await runArm(side, ops, arm));
  const failures = report(arms, runs, ops);

  const census = /channel carried .*\| final .*/.exec(runs.at(-1).stderr);
  console.log(`\n${SCRIPT}: on arm — ${census ? census[0] : 'NO CENSUS LINE: the channel never ran'}`);
  if (!census) failures.push('the channel never ran');
  if (/channel carried/.test(runs[0].stderr)) failures.push('an off arm printed a census line: the switch did not work');

  if (checking) {
    console.log('');
    await side.transport.connect(side.config);
    failures.push(...await check(side, marker, probe));
  }
  for (const f of failures) console.log(`${SCRIPT}: FAIL — ${f}`);
  console.log(`${SCRIPT}: ${failures.length === 0 ? 'PASS' : `${failures.length} failures`}`);
  return failures.length === 0 ? 0 : 1;
}

let code = 1;
try { code = await main(); }
catch (e) { console.error(`\n${SCRIPT}: ABORTED — ${e?.stack ?? e}`); }
finally {
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch (e) { console.error(`${SCRIPT}: cleanup failed: ${e?.message ?? e}`); }
  }
}
process.exitCode = code;
