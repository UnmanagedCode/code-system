// A REMOTE'S CHANNEL CAP, end to end through the SHIPPED launcher: the stored
// `maxChannels` reaches the pool through `lookup()` on every frame, with no
// docker anywhere. `--kind fake` with `CODE_SYSTEM_FAKE_CHANNEL=1` gives a
// channel that is this machine's `/bin/sh`; `CODE_SYSTEM_FAKE_CHANNEL_OPENS`
// makes each one drop a file as it starts, so opens are counted live.
//
// HOLDING A CHANNEL BUSY, DETERMINISTICALLY: a `readFile` of one byte from a
// fresh FIFO blocks in `tail` until the test writes the FIFO. On a channel that
// holds the channel; a read that finds every channel busy queues, and its wait
// is what asks the pool to grow — past the cap it just waits. Every phase
// releases every FIFO well inside `CHANNEL_IDLE_MS`, whose watchdog would
// otherwise reclaim a held channel and reopen it, and inside `CHANNEL_WAIT_MS`,
// past which a queued read would fail ETIMEDOUT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHANNEL_CAP } from '../src/launcher/channel.mjs';
import { FAKE_TRANSPORT, Launcher, record, tempStore, writeRecord } from './helpers.mjs';

// How long one send may take to show an open before the next is sent. An open
// is one local `/bin/sh` start (~ms), so this is generous; it is also what
// keeps a whole fill phase far inside the idle watchdog.
const STEP_MS = 300;

async function rig(t, maxChannels) {
  const store = await tempStore();
  t.after(() => store.cleanup());
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-cap-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const opens = path.join(tmp, 'opens');
  await fs.mkdir(opens);
  await writeRecord(store.dir, record('alpha', maxChannels === undefined ? {} : { maxChannels }));
  const l = new Launcher(['--kind', 'fake'], {
    CODE_SYSTEM_STORE: store.dir,
    CODE_SYSTEM_FAKE_TRANSPORT: FAKE_TRANSPORT,
    CODE_SYSTEM_FAKE_CHANNEL: '1',
    // PINNED, not inherited — see channel-observability.test.mjs.
    CODE_SYSTEM_CHANNEL: '1',
    CODE_SYSTEM_FAKE_CHANNEL_OPENS: opens,
  });
  t.after(() => l.kill());
  await l.hello();
  return { l, store, tmp, opens, held: [], n: 0 };
}

const countOpens = async (r) => (await fs.readdir(r.opens)).length;

async function until(pred, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await pred()) return true;
    if (Date.now() > deadline) return false;
    await new Promise(res => setTimeout(res, 10));
  }
}

// One blocked read, on a fresh FIFO.
function hold(r) {
  const id = `h${r.n++}`;
  const fifo = path.join(r.tmp, `${id}.fifo`);
  execFileSync('mkfifo', [fifo]);
  r.held.push({ id, fifo });
  r.l.send({ type: 'readFile', id, remoteId: 'alpha', path: fifo, length: 1 });
}

// Send blocked reads until the pool has opened `expected` channels in all,
// then three more — which queue — and answer the open count after them: a cap
// that held answers exactly `expected`.
async function fillTo(r, expected) {
  for (let i = 0; i < 4 * CHANNEL_CAP.max && await countOpens(r) < expected; i++) {
    const before = await countOpens(r);
    hold(r);
    await until(async () => (await countOpens(r)) > before, STEP_MS);
  }
  assert.equal(await countOpens(r), expected, `the pool reached ${expected} channels`);
  for (let i = 0; i < 3; i++) {
    hold(r);
    await until(async () => (await countOpens(r)) > expected, STEP_MS);
  }
  return countOpens(r);
}

// Write every held FIFO and wait for each read to answer, so nothing is in
// flight and every channel is idle again.
async function release(r) {
  const held = r.held.splice(0);
  await Promise.all(held.map(h => fs.writeFile(h.fifo, 'x')));
  for (const h of held) {
    const f = await r.l.waitFor(x => x.id === h.id && (x.type === 'readFileResult' || x.type === 'error'));
    assert.equal(f.type, 'readFileResult', `read ${h.id} answered: ${JSON.stringify(f)}`);
  }
}

async function census(r) {
  r.l.closeStdin();
  await r.l.exited;
  const m = /channel carried (\d+) of (\d+) admitted ops on (\d+) channels/.exec(r.l.stderr);
  assert.ok(m, `no census line in stderr: ${r.l.stderr}`);
  return Number(m[3]);
}

// PINS THE PLUMBING, record → `lookup()` → session/`makeRunner` → `tryRun`: a
// cap above the default is reached EXACTLY. Broken anywhere along the way, the
// pool stops at `CHANNEL_CAP.default`; ignored by `#grow`, it overshoots.
test("a remote's stored maxChannels is the cap its pool grows to, above the default", async (t) => {
  const want = CHANNEL_CAP.default + 1;
  const r = await rig(t, want);
  assert.equal(await fillTo(r, want), want, 'no channel opened beyond the cap');
  await release(r);
  assert.equal(await census(r), want, 'and the census counts the same channels');
});

// PINS "live, no relaunch": `lookup` reads the record fresh per frame, so a
// raised cap is obeyed by the SAME launcher process on its next ops.
test('raising maxChannels in the store takes effect on the next frame, without a relaunch', async (t) => {
  const r = await rig(t, CHANNEL_CAP.default + 1);
  assert.equal(await fillTo(r, CHANNEL_CAP.default + 1), CHANNEL_CAP.default + 1);
  await release(r);
  await writeRecord(r.store.dir, record('alpha', { maxChannels: CHANNEL_CAP.default + 2 }));
  assert.equal(await fillTo(r, CHANNEL_CAP.default + 2), CHANNEL_CAP.default + 2,
    'the running launcher grew to the new cap');
  await release(r);
  assert.equal(await census(r), CHANNEL_CAP.default + 2);
});

// PINS `channelCapOf` on the launcher path: a hand-edited value outside the
// bounds serves at the default rather than reaching `#grow` raw.
test('a hand-edited out-of-range maxChannels serves at the default cap', async (t) => {
  const r = await rig(t, CHANNEL_CAP.max * 10);
  assert.equal(await fillTo(r, CHANNEL_CAP.default), CHANNEL_CAP.default);
  await release(r);
});
