// THE SHARED BASE OF THE SHORT FORMS (src/launcher/fallback.mjs, and `short` in
// src/launcher/run.mjs). Every test names the invariant it pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeMark, splitAtMark } from '../src/launcher/fallback.mjs';
import { makeRunner } from '../src/launcher/run.mjs';

// PINS that content cannot forge a fallback: the mark is new on every call, and only
// that call's own splits its output.
test('only the mark of this call splits an answer, byte-exact', () => {
  const [mine, other] = [makeMark(), makeMark()];
  assert.notEqual(mine, other);
  const bytes = Buffer.from([0, 0xff, 0x0a]);
  const whole = Buffer.concat([bytes, Buffer.from(other), bytes]);
  assert.deepEqual(splitAtMark(whole, mine), { fellBack: false, out: whole });
  const fell = Buffer.concat([Buffer.from('partial'), Buffer.from(mine), whole]);
  assert.deepEqual(splitAtMark(fell, mine), { fellBack: true, out: whole });
  assert.deepEqual(splitAtMark(Buffer.from(mine), mine), { fellBack: true, out: Buffer.alloc(0) });
});

// A pool that answers `result`, and a transport whose own exec prints `spawned` and
// whose classifier claims every failure it is asked about.
function rig(result) {
  const offered = [];
  const transport = {
    spawnPlan: (_config, req) => ({ file: '/bin/sh', args: ['-c', 'printf "spawned %s" "$1"', 'sh', req.argv[2]] }),
    classifyFailure: (_config, { code }) => ({ code: 'ENOREMOTE', message: `claimed ${code}` }),
  };
  const channels = { tryRun: (op) => { offered.push(op); return result === null ? null : Promise.resolve(result); } };
  return { offered, run: makeRunner(transport, {}, 'r', { channels }) };
}
const answer = (code) => ({ code, stdout: Buffer.from('out'), stderr: '' });
const REQ = { script: 'long', stdinData: Buffer.from('payload'), short: { script: 'short' } };

// PINS that the pool is offered the short form alone, and that its result says so.
test('a channel is given the short form instead of the script and its payload', async () => {
  const { offered, run } = rig(answer(0));
  assert.deepEqual(await run(REQ), { ...answer(0), short: true });
  assert.equal(offered[0].script, 'short');
  assert.equal(offered[0].stdinData ?? null, null);
});

// PINS that only a channel carries a short form: an op the pool does not take, or
// takes and releases, runs today's script, and its result is not called short.
for (const [what, result] of [['refuses', null], ['releases', { then: (f) => f(null) }]]) {
  test(`an op the pool ${what} runs today's script`, async () => {
    const res = await rig(result).run(REQ);
    assert.deepEqual([res.stdout.toString(), res.short], ['spawned long', undefined]);
  });
}

// PINS that a short form's own status is not read as the transport's failure, while a
// signal's still is, and so is every status of today's script.
test('the transport classifies a short form only from 128 up', async () => {
  assert.equal((await rig(answer(75)).run(REQ)).code, 75);
  await assert.rejects(rig(answer(137)).run(REQ), { code: 'ENOREMOTE' });
  await assert.rejects(rig(answer(75)).run({ ...REQ, short: null }), { code: 'ENOREMOTE' });
});
