// THE POOL OF FILE SHELLS (src/launcher/pool.mjs), over shells of this machine. Each
// title names the invariant it pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { CHANNEL_CAP, channelCapOf, createPools, validateMaxChannels } from '../src/launcher/pool.mjs';
import { alive, held, localKind, quote, running, scratch, until } from './shellFixture.mjs';

async function rig(t, { kind = {}, reap = async () => {}, ...o } = {}) {
  const dir = await scratch(t);
  const { transport, opened } = localKind(dir, kind);
  const reaped = [];
  const pools = createPools({ transport, reap: (lost) => { reaped.push(lost); return reap(lost); }, silenceMs: 6_000, ...o });
  t.after(() => pools.close());
  const at = (name) => path.join(dir, name);
  const run = (script, { cap, signal, payload, remoteId = 'alpha', config = {} } = {}) => pools.run(
    { remoteId, config, maxChannels: cap }, { script, signal, payload });
  const out = (script, over) => run(script, over).then((r) => r.stdout.toString(), (e) => e.code ?? e.message);
  return { dir, at, pools, reaped, opened, run, out, set: (name) => fs.writeFile(at(name), '') };
}

const times = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const pause = (ms) => new Promise((res) => setTimeout(res, ms));

test('operations start in the order they came', async (t) => {
  const r = await rig(t);
  await Promise.all(times(12, (i) => r.out(`echo ${i} >> ${quote(r.at('log'))}`, { cap: 1 })));
  assert.deepEqual((await fs.readFile(r.at('log'), 'utf8')).trim().split('\n'), times(12, String));
  assert.equal(await r.opened(), 1);
});

test('shells are added while operations wait, never past the cap', async (t) => {
  const r = await rig(t);
  const ops = times(9, () => r.out(held(r.at('gate'), 'echo ok'), { cap: 3 }));
  await until(async () => await running(r.at('gate')) === 3, 'three to run');
  await pause(100);
  assert.deepEqual([await running(r.at('gate')), await r.opened()], [3, 3]);
  await r.set('gate');
  assert.deepEqual(await Promise.all(ops), times(9, () => 'ok\n'));
  assert.equal(await r.opened(), 3);
});

test('the first open goes alone', async (t) => {
  const dir = await scratch(t);
  const r = await rig(t, { kind: { before: `while [ ! -e ${quote(path.join(dir, 'go'))} ]; do sleep 0.01; done` } });
  const ops = times(4, () => r.out('echo ok'));
  await until(async () => await r.opened() === 1, 'the first open');
  await pause(100);
  assert.equal(await r.opened(), 1);
  await fs.writeFile(path.join(dir, 'go'), '');
  assert.deepEqual(await Promise.all(ops), times(4, () => 'ok\n'));
});

test('a failed first open answers everything waiting, after one attempt', async (t) => {
  const r = await rig(t, { kind: { before: 'echo DOWN >&2; exit 9' } });
  assert.deepEqual(await Promise.all(times(6, () => r.out('echo ok'))), times(6, () => 'ENOREMOTE'));
  assert.equal(await r.opened(), 1);
  assert.equal(await r.out('echo ok'), 'ENOREMOTE');
  assert.equal(await r.opened(), 2, 'the next operation tries again');
  assert.deepEqual(r.reaped, [], 'and nothing is reaped where nothing opened');
});

// Opens fail while `<dir>/full` exists.
const fullRig = async (t) => {
  const dir = await scratch(t);
  const r = await rig(t, { kind: { before: `[ -e ${quote(path.join(dir, 'full'))} ] && exit 9` } });
  return { ...r, fill: () => fs.writeFile(path.join(dir, 'full'), ''), drain: () => fs.rm(path.join(dir, 'full')) };
};

test('a failed extra open fails nobody, and none follows until an operation arrives', async (t) => {
  const r = await fullRig(t);
  assert.equal(await r.out('echo ok'), 'ok\n');
  await r.fill();
  const ops = [r.out(held(r.at('gate'), 'echo ok')), r.out('echo ok')];
  await until(async () => await r.opened() === 2, 'the extra open');
  await pause(150);
  assert.equal(await r.opened(), 2, 'the failure started nothing');
  ops.push(r.out('echo ok'));
  await until(async () => await r.opened() > 2, 'another try');
  await r.set('gate');
  assert.deepEqual(await Promise.all(ops), times(3, () => 'ok\n'));
});

test('after failed extra opens and lost shells the pool grows back to its cap', async (t) => {
  const r = await fullRig(t);
  assert.equal(await r.out('echo ok'), 'ok\n');
  await r.fill();
  await Promise.all(times(4, () => r.out('sleep 0.05')));
  await r.drain();
  for (let i = 0; i < 3; i++) assert.equal(await r.out('kill -9 $$'), 'ETRANSPORT');
  const ops = times(4, () => r.out(held(r.at('gate'), 'echo ok')));
  await until(async () => await running(r.at('gate')) === 4, 'four at once');
  await r.set('gate');
  assert.deepEqual(await Promise.all(ops), times(4, () => 'ok\n'));
});

test('a lowered cap closes shells as they become free and cuts nothing; a raised one works at once', async (t) => {
  const r = await rig(t);
  const first = times(4, () => r.out(held(r.at('one'), 'echo $$'), { cap: 4 }));
  await until(async () => await running(r.at('one')) === 4, 'four at once');
  const queued = times(3, () => r.out(held(r.at('two'), 'echo $$'), { cap: 1 }));
  await r.set('one');
  const shells = (await Promise.all(first)).map(Number);
  assert.equal(new Set(shells).size, 4, 'every running operation finished');
  await until(() => shells.filter(alive).length === 1, 'three to close');
  await until(async () => await running(r.at('two')) === 1, 'one to run');
  await pause(80);
  assert.equal(await running(r.at('two')), 1);
  queued.push(r.out('echo ok', { cap: 3 }));
  await until(async () => await running(r.at('two')) === 3, 'three again');
  await r.set('two');
  assert.equal((await Promise.all(queued)).at(-1), 'ok\n');
  assert.deepEqual(r.reaped, [], 'a closed shell was running nothing');
});

test('a lost shell is one ETRANSPORT and one reap; nothing runs twice, and the next operation works', async (t) => {
  const r = await rig(t);
  assert.equal(await r.out(`echo x >> ${quote(r.at('log'))}; kill -9 $$`), 'ETRANSPORT');
  assert.equal(await r.out('echo ok'), 'ok\n');
  assert.equal(await fs.readFile(r.at('log'), 'utf8'), 'x\n');
  assert.equal(r.reaped.length, 1);
});

test('operations waiting when a shell is lost are served by another', async (t) => {
  const r = await rig(t);
  const dies = r.out(held(r.at('gate'), 'kill -9 $$'), { cap: 1 });
  const waits = times(3, () => r.out('echo ok', { cap: 1 }));
  await until(async () => await running(r.at('gate')) === 1, 'the first');
  await r.set('gate');
  assert.deepEqual([await dies, ...await Promise.all(waits)], ['ETRANSPORT', 'ok\n', 'ok\n', 'ok\n']);
});

test('a cancelled operation that waits never runs, and one that runs takes its shell and is reaped by that shell\'s token', async (t) => {
  const r = await rig(t);
  const [a, b] = [new AbortController(), new AbortController()];
  const runs = r.run(`echo $CC_EXEC_TOKEN $$ > ${quote(r.at('who'))}; ${held(r.at('gate'))}`, { cap: 1, signal: a.signal });
  const waits = r.run(`: > ${quote(r.at('ran'))}`, { cap: 1, signal: b.signal });
  await until(async () => await running(r.at('gate')) === 1, 'the first');
  b.abort();
  await assert.rejects(waits, { started: false });
  assert.deepEqual(r.reaped, []);
  a.abort();
  await assert.rejects(runs, { started: true });
  const [token, pid] = (await fs.readFile(r.at('who'), 'utf8')).trim().split(' ');
  await until(() => !alive(Number(pid)), 'the shell to die');
  assert.equal(r.reaped.length, 1);
  const { config, handle } = r.reaped[0];
  assert.deepEqual([config, handle.token, handle.remoteId, typeof handle.startedAt], [{}, token, 'alpha', 'number']);
  assert.equal(await r.out('echo ok', { cap: 1 }), 'ok\n');
  assert.equal(existsSync(r.at('ran')), false);
  const gone = new AbortController();
  gone.abort();
  await assert.rejects(r.run('echo ok', { signal: gone.signal }), { started: false });
});

test('cancelling one operation leaves the others running', async (t) => {
  const r = await rig(t);
  const ac = new AbortController();
  const others = times(2, () => r.out(held(r.at('gate'), 'echo ok')));
  await until(async () => await running(r.at('gate')) === 2, 'two');
  const cut = r.run(held(r.at('gate')), { signal: ac.signal });
  await until(async () => await running(r.at('gate')) === 3, 'three');
  ac.abort();
  await assert.rejects(cut, { started: true });
  await r.set('gate');
  assert.deepEqual(await Promise.all(others), ['ok\n', 'ok\n']);
});

test('a pool with nothing to do closes its shells and its connection; the next operation opens both again', async (t) => {
  const log = [];
  const dir = await scratch(t);
  const { transport, opened } = localKind(dir);
  const { fileShells } = transport;
  transport.fileShells = (...args) => ({ ...fileShells(...args), open: async () => { log.push('open'); }, close: async () => { log.push('close'); } });
  const pools = createPools({ transport, reap: () => assert.fail('an idle shell is not reaped'), idleMs: 150 });
  t.after(() => pools.close());
  const pid = async () => Number((await pools.run(null, { script: 'echo $$' })).stdout);
  const first = await pid();
  await pools.run(null, { script: 'sleep 0.4' });
  assert.ok(alive(first), 'a running operation is not idleness');
  await until(() => !alive(first), 'the shell to close');
  assert.deepEqual(log, ['open', 'close']);
  assert.notEqual(await pid(), first);
  assert.deepEqual([log, await opened()], [['open', 'close', 'open'], 2]);
});

test('opens that ask together share one connection, and its failure is the answer as it is', async (t) => {
  const { transport, opened } = localKind(await scratch(t));
  const { fileShells } = transport;
  let dials = 0;
  const refused = Object.assign(new Error('refused; press Connect'), { code: 'EUNKNOWN' });
  transport.fileShells = (...args) => ({ ...fileShells(...args), open: async () => { dials += 1; throw refused; } });
  const pools = createPools({ transport, reap: async () => {} });
  t.after(() => pools.close());
  const answers = await Promise.all(times(5, () => pools.run(null, { script: ':' }).catch((e) => e)));
  assert.ok(answers.every((e) => e === refused));
  assert.deepEqual([dials, await opened()], [1, 0]);
});

test('each remote, and each configuration of one, has shells of its own', async (t) => {
  const r = await rig(t);
  const who = 'echo $$ $CC_REMOTE';
  const [a, again, b, changed] = [await r.out(who), await r.out(who), await r.out(who, { remoteId: 'beta' }), await r.out(who, { config: { user: 'x' } })];
  assert.equal(a, again);
  assert.deepEqual([a, b, changed].map((s) => s.trim().split(' ')[1]), ['alpha', 'beta', 'alpha']);
  assert.equal(new Set([a, b, changed]).size, 3);
});

test('close leaves no process and no timer, refuses what waits, and answers the reaps under way', async (t) => {
  let release;
  const r = await rig(t, { reap: () => new Promise((res) => { release = res; }) });
  const idle = Number(await r.out('echo $$'));
  const ops = [r.out(held(r.at('gate')), { cap: 1 }), r.out('echo ok', { cap: 1 })];
  const other = r.out(`echo $$ > ${quote(r.at('pid'))}; ${held(r.at('gate'))}`, { remoteId: 'beta' });
  await until(async () => await running(r.at('gate')) === 2, 'both to run');
  const busy = Number(await fs.readFile(r.at('pid'), 'utf8'));
  const left = r.pools.close();
  assert.deepEqual(await Promise.all([...ops, other]), times(3, () => 'ETRANSPORT'));
  assert.equal(left.length, 2, 'one reap for each running operation');
  release();
  await until(() => !alive(idle) && !alive(busy), 'the shells to die');
  assert.equal(await r.out('echo ok'), 'ETRANSPORT');
  assert.deepEqual(process.getActiveResourcesInfo().filter((x) => x === 'ProcessWrap'), []);
});

test('a cap is a whole number in range or the default, and only the strict check complains', () => {
  for (const good of [CHANNEL_CAP.min, CHANNEL_CAP.max]) {
    assert.deepEqual(validateMaxChannels(good), { ok: true, value: good });
    assert.equal(channelCapOf(good), good);
  }
  assert.deepEqual(validateMaxChannels(null), { ok: true, value: null });
  for (const bad of ['8', 0, CHANNEL_CAP.max + 1, 2.5, NaN, true, {}, undefined]) {
    assert.equal(validateMaxChannels(bad).ok, false);
    assert.equal(channelCapOf(bad), CHANNEL_CAP.default);
  }
});
