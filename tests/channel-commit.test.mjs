// THE COMMIT STEP of an op the held shell runs itself: until the pool says `go`, a write
// that was cancelled or whose channel is gone cannot reach its target, however late the
// far side carries on. Driven through the production `writeFileOp` and `Session`, on a
// held shell that stands in for Git Bash (gitBash.mjs); a step is held back by a
// program that waits for a file, or for its folder to go.
//
// Every test names the invariant it pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import { shortWrite } from '../src/launcher/fileforms.mjs';
import { writeFileOp } from '../src/launcher/fileops.mjs';
import { buildReapScript } from '../src/launcher/kinds/reapscript.mjs';
import { Session } from '../src/launcher/session.mjs';
import { gitBash, treeOf, until } from './gitBash.mjs';

const NEW = 'new contents\n';
const names = async (g) => (await treeOf(g.dir)).map(([name, , what]) => [name, what]);

// A write whose `tool` step has started and waits until `go()`.
async function heldAt(t, tool, opts = {}) {
  const g = await gitBash(t, opts);
  await fs.writeFile(g.at('f'), 'old');
  const [started, gate] = [`${g.root}/started`, `${g.root}/gate`];
  await g.shim(tool, `: > '${started}'; while [ -e '${started}' ] && [ ! -e '${gate}' ]; do sleep 0.01; done; exec "$REAL" "$@"`);
  const ac = new AbortController();
  const fell = [];
  const done = writeFileOp(g.run, {
    path: g.at('f'), data: Buffer.from(NEW), mode: 0o644, atomic: true, signal: ac.signal,
    short: shortWrite, onFellBack: (c) => fell.push(c),
  }).then(() => null, e => e);
  assert.ok(await until(() => existsSync(started)), `${tool} was started`);
  return { g, ac, fell, done, go: () => fs.writeFile(gate, '') };
}

const nextOp = (g) => g.pool.tryRun({ config: {}, token: 'tok', argv: ['echo', 'next'] });

// PINS that a write cancelled before its commit never happens, and that its channel is
// left clean for the next op.
test('a write cancelled before the commit leaves the target alone', async (t) => {
  const { g, ac, done, go } = await heldAt(t, 'chmod');
  ac.abort();
  assert.match((await done).message, /closed by the client/);
  await go();
  const res = await nextOp(g);
  assert.deepEqual([res.code, res.stdout.toString()], [0, 'next\n']);
  assert.deepEqual(await names(g), [['f', 'old']]);
  assert.equal(g.pool.stats().channels, 1, 'on the channel the write was on');
});

// PINS the reason for the step: a far side that carries on after its channel was given up
// for dead changes nothing.
test('a write whose channel is lost before the commit cannot land late', async (t) => {
  const { g, done, go } = await heldAt(t, 'chmod', { idleMs: 200 });
  const e = await done;
  assert.equal(e?.code, 'ETRANSPORT');
  assert.equal(g.lost, 1, 'and its owner is told, to reap it');
  assert.equal(g.offered.length, 1, 'and it is not tried again');
  // The channel was killed by exact pid, and the shell with it; the one step left is
  // released to do its worst.
  await go();
  assert.ok(await until(async () => (await nextOp(g))?.stdout.toString() === 'next\n'));
  assert.equal((await fs.readFile(g.at('f'))).toString(), 'old');
});

// PINS the same for a far shell that outlives the client, as it does over ssh, and that
// it takes its temp file with it.
test('a far shell that outlives its channel drops the write', async (t) => {
  const pidFile = 'far-pid';
  // The client the pool kills is only a relay: the shell behind it lives on.
  const { g, done, go } = await heldAt(t, 'chmod', {
    idleMs: 200,
    shell: [process.execPath, '-e', `
      const c = require('child_process').spawn('/bin/bash', ['--posix'], { detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      require('fs').writeFileSync(process.env.PATH.split(':')[0] + '/../${pidFile}', String(c.pid));
      process.stdin.pipe(c.stdin); c.stdout.pipe(process.stdout); c.stderr.pipe(process.stderr);
      c.on('exit', () => process.exit());`],
  });
  const pid = Number(await fs.readFile(`${g.root}/${pidFile}`, 'utf8'));
  assert.equal((await done)?.code, 'ETRANSPORT');
  assert.doesNotThrow(() => process.kill(pid, 0), 'the far shell is still there');
  await go();
  assert.ok(await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }), 'it ends by itself');
  assert.deepEqual(await names(g), [['f', 'old']]);
});

// PINS that a cancel after the commit is what it is for any write: the target is the old
// file or the new one, whole.
test('a write cancelled after the commit is old or new', async (t) => {
  const { g, ac, done, go } = await heldAt(t, 'mv');
  ac.abort();
  assert.match((await done).message, /closed by the client/);
  assert.equal((await fs.readFile(g.at('f'))).toString(), 'old');
  await go();
  assert.equal((await nextOp(g)).stdout.toString(), 'next\n');
  assert.deepEqual(await names(g), [['f', NEW]]);
});

// PINS that a write which could not be done keeps its channel, and leaves nothing on it
// that the next op reads.
test('a declined short write keeps its channel', async (t) => {
  const g = await gitBash(t);
  await fs.mkdir(g.at('f'));
  const steps = shortWrite({ path: g.at('f'), tmpPath: g.at('t'), mode: null, data: Buffer.from(NEW), mark: 'DONE' });
  const res = await g.pool.tryRun({ config: {}, token: 'tok', ...steps });
  assert.ok(res.code > 0 && res.code < 128, `declined with ${res.code}`);
  assert.equal(res.stdout.toString(), '');
  assert.equal((await nextOp(g)).stdout.toString(), 'next\n');
  assert.equal(g.pool.stats().channels, 1);
});

// PINS that a step killed by a signal is a failed write, not one to try again, and that
// its channel, which may hold a writer, is retired.
test('a write whose mv is killed fails, and its channel is retired', async (t) => {
  const g = await gitBash(t);
  await fs.writeFile(g.at('f'), 'old');
  await g.shim('mv', 'kill -KILL $$');
  const fell = [];
  const e = await writeFileOp(g.run, {
    path: g.at('f'), data: Buffer.from(NEW), atomic: true, short: shortWrite, onFellBack: (c) => fell.push(c),
  }).then(() => null, err => err);
  assert.equal(e?.exitCode, 137);
  assert.match(e.message, /failed with exit 137/);
  assert.deepEqual([fell, g.offered.length], [[], 1]);
  assert.deepEqual(await names(g), [['f', 'old']]);
  assert.equal((await nextOp(g)).stdout.toString(), 'next\n');
  assert.equal(g.pool.stats().channels, 2);
});

// PINS that a step that hangs ends as any lost op does: the answer comes at the idle
// limit, and the step carries the op's token, so the real reap ends it.
test('a short write whose mv hangs answers ETRANSPORT and is reaped by its token', async (t) => {
  const { g, s, frames, reaped } = await session(t, { idleMs: 800 });
  await fs.writeFile(g.at('f'), 'old');
  const pidFile = `${g.root}/pid`;
  await g.shim('mv', `echo $$ > '${pidFile}'; while [ -e '${pidFile}' ]; do sleep 0.01; done`);
  await s.deliver({ type: 'writeFile', id: 'w', remoteId: 'git-bash', path: g.at('f'), atomic: true });
  await s.deliver({ type: 'data', id: 'w', seq: 0, dataB64: Buffer.from(NEW).toString('base64') });
  await s.deliver({ type: 'end', id: 'w' });
  const last = await until(() => frames.find(f => f.id === 'w'));
  assert.deepEqual([last?.type, last?.code], ['error', 'ETRANSPORT']);
  const pid = Number(await fs.readFile(pidFile, 'utf8'));
  assert.ok(await until(() => reaped.length > 0), 'a reap was relayed');
  assert.ok(await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }), 'and it ended the step');
  assert.equal((await fs.readFile(g.at('f'))).toString(), 'old');
});

// ── which remotes are offered it ─────────────────────────────────────

// A session over the stand-in, one remote per login shell, and how many ops each write took.
async function session(t, opts) {
  const g = await gitBash(t, opts);
  const frames = [];
  const reaped = [];
  const s = new Session({
    transport: { ...g.transport, remotes: true, reap: async (_config, { token }) => {
      reaped.push(token);
      execFileSync('/bin/sh', ['-c', buildReapScript(token)]);
    } },
    source: {
      hasRemotes: () => true, list: async () => [], mirrorFor: () => ({}),
      lookup: async (id) => ({ ok: true, remote: { remoteId: id, config: {}, root: null, loginShell: id.split(' ')[0] } }),
    },
    capabilities: { remotes: true },
    write: f => frames.push(f), channels: g.pool, warn: () => {}, onFatal: (m) => { throw new Error(m); },
  });
  t.after(() => s.shutdown());
  await s.deliver({ type: 'hello', protocol: 1 });
  let n = 0;
  const write = async (remoteId, extra = { atomic: true }) => {
    const id = `w${n++}`;
    const before = g.pool.stats().admitted;
    await s.deliver({ type: 'writeFile', id, remoteId, path: g.at(id), ...extra });
    await s.deliver({ type: 'data', id, seq: 0, dataB64: Buffer.from(NEW).toString('base64') });
    await s.deliver({ type: 'end', id });
    const last = await until(() => frames.find(f => f.id === id));
    assert.equal(last?.type, 'writeFileResult', JSON.stringify(last));
    assert.equal((await fs.readFile(g.at(id))).toString(), NEW);
    return g.pool.stats().admitted - before;
  };
  return { g, s, write, frames, reaped };
}

// PINS that a remote whose shell is not Git Bash is asked once, and that this says
// nothing of another remote.
test('a remote that is not Git Bash is offered the short write once', async (t) => {
  const { write } = await session(t, { ostype: 'linux-gnu' });
  assert.equal(await write('git-bash a'), 2, 'the short form, then today\'s command');
  assert.equal(await write('git-bash a'), 1);
  assert.equal(await write('git-bash b'), 2);
});

// PINS who is offered it: a machine known to be Windows, and an atomic write.
test('only a known Windows remote is offered the short write', async (t) => {
  // Only today's command decodes.
  const { g, write } = await session(t);
  const count = `${g.root}/decoded`;
  await g.shim('base64', `echo x >> '${count}'; exec "$REAL" "$@"`);
  const decoded = async () => (existsSync(count) ? (await fs.readFile(count, 'utf8')).split('\n').length - 1 : 0);
  for (const [remote, extra, today] of [
    ['git-bash', undefined, 0], ['cmd', undefined, 0], ['posix', undefined, 1], ['undefined', undefined, 1],
    ['git-bash', {}, 1], ['git-bash', { exclusive: true }, 1],
  ]) {
    const before = await decoded();
    await write(remote, extra);
    assert.equal(await decoded() - before, today, `${remote} ${JSON.stringify(extra)}`);
  }
});
