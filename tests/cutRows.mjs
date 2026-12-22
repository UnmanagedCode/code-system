// THE LIVE ROW for a payload cut mid-transfer, shared by the kinds that reach a
// far side through a real client. Everything goes through the fileops entry
// points, so it needs nothing from the far side but the runners.

import assert from 'node:assert/strict';
import { readFileOp, shellQuote, writeFileOp } from '../src/launcher/fileops.mjs';

const ORIGINAL = Buffer.from('the original contents\n');
const PAYLOAD = Buffer.alloc(30_000, 'replacement ');
const LEN = PAYLOAD.toString('base64').length;
const HALF = LEN / 2; // on a 4-character boundary: `base64 -d` sees nothing wrong

/**
 * @param {Function} run  an uncut runner on the target
 * @param {(n:number) => Function} cut  a runner whose payload ends after `n` bytes
 */
export async function assertCutWritesLeaveTarget(run, cut) {
  const made = await run({ script: 'mktemp -d' });
  assert.equal(made.code, 0, made.stderr);
  const dir = made.stdout.toString('utf8').trim();
  // Removed here, not in `t.after`: the fixture's own teardown runs first and
  // takes the way to the far side with it.
  try { await rows(dir, run, cut); }
  finally { await run({ script: `rm -rf -- ${shellQuote(dir)}` }); }
}

async function rows(dir, run, cut) {
  const list = async () => (await run({ script: `ls -A -- ${shellQuote(dir)}` }))
    .stdout.toString('utf8').split('\n').filter(Boolean).sort();

  // THE CONTROL: the whole payload passes through the cutting runner.
  await writeFileOp(cut(LEN), { path: `${dir}/whole`, data: PAYLOAD });
  assert.deepEqual((await readFileOp(run, { path: `${dir}/whole` })).data, PAYLOAD);

  const kept = ['whole'];
  for (const [mode, flags] of [['atomic', { atomic: true }], ['exclusive', { exclusive: true }], ['plain', {}]]) {
    const path = `${dir}/${mode}`;
    if (mode !== 'exclusive') {
      await writeFileOp(run, { path, data: ORIGINAL, mode: 0o100751 });
      kept.push(mode);
    }
    await assert.rejects(
      writeFileOp(cut(HALF), { path, data: PAYLOAD, ...flags }),
      (e) => { assert.equal(e.code, 'ETRANSPORT', `${mode}: ${e.message}`); return true; });
    if (mode === 'exclusive') continue;
    const after = await readFileOp(run, { path });
    assert.deepEqual(after.data, ORIGINAL, `${mode}: the target's bytes are unchanged`);
    assert.equal(after.mode & 0o7777, 0o751, `${mode}: and so is its mode`);
  }
  assert.deepEqual(await list(), kept.sort(), 'no exclusive file and no temp file is left');
}
