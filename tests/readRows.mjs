// THE LIVE ROWS for a read that fails or is cut short, shared by the kinds that
// reach a far side through a real client. Everything goes through the fileops
// entry points, so it needs nothing from the far side but the runners.

import assert from 'node:assert/strict';
import { readFileOp, shellQuote, writeFileOp } from '../src/launcher/fileops.mjs';

const DATA = Buffer.alloc(30_000, 'read me back ');
// Half of the base64 the whole file travels as.
const HALF = Math.floor(DATA.length * 4 / 3 / 2);

/**
 * @param {Function} run  an uncut runner on the target
 * @param {((n:number) => Function)|null} cut  a runner whose output is `n` bytes
 *   long under exit 0; null where the answer cannot be cut
 */
export async function assertUnfinishedReadsRefused(run, cut) {
  const made = await run({ script: 'mktemp -d' });
  assert.equal(made.code, 0, made.stderr);
  const dir = made.stdout.toString('utf8').trim();
  // Removed here, not in `t.after`: the fixture's own teardown runs first and
  // takes the way to the far side with it.
  try { await rows(`${dir}/f`, run, cut); }
  finally { await run({ script: `rm -rf -- ${shellQuote(dir)}` }); }
}

async function rows(path, run, cut) {
  await writeFileOp(run, { path, data: DATA });

  // THE CONTROL: what arrives whole is exact.
  assert.deepEqual((await readFileOp(run, { path })).data, DATA);
  assert.deepEqual((await readFileOp(run, { path, offset: 100, length: 5000 })).data, DATA.subarray(100, 5100));

  // Readable, and fails at offset 0 with an I/O error.
  await assert.rejects(readFileOp(run, { path: '/proc/self/mem', length: 4096 }),
    (e) => { assert.equal(e.code, 'EUNKNOWN', e.message); return true; });

  if (cut) {
    await assert.rejects(readFileOp(cut(HALF), { path }),
      (e) => { assert.equal(e.code, 'ETRANSPORT', e.message); return true; });
  }

  assert.deepEqual((await readFileOp(run, { path })).data, DATA);
}
