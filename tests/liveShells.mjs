// WHAT THE LIVE ROWS ABOUT FILE SHELLS SHARE, for any kind. No tests of its own.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { settle, inContainer } from './dockerFixture.mjs';
import { quote } from './shellFixture.mjs';

/** The frame that looks one path up, answered `pathResult` and `end`. */
export const lookup = (id, path, remoteId = 'alpha') => ({ type: 'listEntries', id, remoteId, paths: [{ path }] });

/** How request `id` ended. */
export const answered = (l, id) => l.waitFor(
  (f) => f.id === id && ['exit', 'error', 'end', 'writeFileResult'].includes(f.type), { timeoutMs: 30_000 });

/** Look `/tmp` up, and hold the answer to it. */
export async function lookupOk(l, id) {
  l.send(lookup(id, '/tmp'));
  const end = await answered(l, id);
  assert.equal(end.type, 'end', JSON.stringify(end));
  const results = l.frames.filter((f) => f.id === id && f.type === 'pathResult');
  assert.deepEqual(results.map((f) => f.entry.mode), [0o041777], JSON.stringify(results));
}

/**
 * Shell text setting `$shells` to the pids of the file shells of its machine: every bare
 * `/bin/sh`, but for a shell's own forks, which show the same command line.
 */
export const FIND_SHELLS = [
  'bare() { [ "$(tr "\\0" "|" 2>/dev/null < "/proc/$1/cmdline")" = "/bin/sh|" ]; }',
  'parent() { sed -n "s/^PPid:[^0-9]*//p" "/proc/$1/status" 2>/dev/null; }',
  'shells=',
  'for d in /proc/[0-9]*; do p=${d#/proc/}; bare "$p" && ! bare "$(parent "$p")" && shells="$shells $p"; done',
].join('\n');

/** How many file shells there are in the container. */
export async function bareShellCount(cli, container) {
  const res = await inContainer(cli, container, `${FIND_SHELLS}\nset -- $shells; printf %s "$#"`);
  if (res.code !== 0) throw new Error(`bareShellCount failed: ${res.stderr || res.stdout}`);
  return Number(res.stdout.trim());
}

/**
 * The command lines of what holds a token of the remote's, but for `look`'s own.
 *
 * @param {(script:string) => Promise<string>} look  runs a script on the target beside the launcher
 */
export const holders = async (look, remoteId) => (await look([
  `for e in $(grep -lzxF ${quote(`CC_REMOTE=${remoteId}`)} /proc/[0-9]*/environ 2>/dev/null); do`,
  '  t=$(tr "\\0" "\\n" 2>/dev/null < "$e" | sed -n "s/^CC_EXEC_TOKEN=//p")',
  '  [ -n "$t" ] && [ "$t" != "$CC_EXEC_TOKEN" ] || continue',
  '  c=$(tr "\\0\\n" "  " 2>/dev/null < "${e%environ}cmdline"); [ -z "$c" ] || printf "%s\\n" "$c"',
  'done; :',
].join('\n'))).split('\n').filter(Boolean);

/** A named FIFO in the container, for a `readFile` that blocks for ever on it. */
export async function blockingFifo(t, cli, box, marker) {
  const p = `/tmp/ccfifo-${marker}`;
  const res = await inContainer(cli, box, `mkfifo ${p}`);
  assert.equal(res.code, 0, `mkfifo failed: ${res.stderr}`);
  t.after(() => inContainer(cli, box, `rm -f ${p}`));
  return p;
}

/**
 * THE CANCEL ROW: a running read, write, marked command and list are each closed, and
 * then nothing on the target holds a token of the remote's.
 *
 * @param {import('./helpers.mjs').Launcher} l  greeted, and idle on `remoteId`
 * @param {(script:string) => Promise<string>} look  as in `holders`
 */
export async function assertCancelsLeaveNothing(l, remoteId, look) {
  const text = `cancel-${randomBytes(8).toString('hex')}`;
  const dir = (await look('d=$(mktemp -d) && mkfifo "$d/fifo" && echo "$d"')).trim();
  const path = `${dir}/fifo`;
  const send = (frame) => l.send({ remoteId, ...frame });
  const running = {
    read: () => send({ type: 'readFile', id: 'cancel-read', path, length: 1 }),
    write() {
      send({ type: 'writeFile', id: 'cancel-write', path });
      l.send({ type: 'data', id: 'cancel-write', seq: 0, dataB64: Buffer.from(text).toString('base64') });
      l.send({ type: 'end', id: 'cancel-write' });
    },
    marked: () => send({ type: 'exec', id: 'cancel-marked', cwd: '/', argv: ['sleep', '1000'], stdin: 'ignore', fileOp: true }),
  };
  const framesOf = (id) => l.frames.filter((f) => f.id === id);
  // Whether `id` was found at work, the shell and what runs in it, before it was answered.
  async function atWork(id) {
    let found = false;
    const settled = await settle(async () => {
      found = (await holders(look, remoteId)).length > 1;
      return found || framesOf(id).length > 0;
    }, 20_000);
    assert.ok(settled, `${id} neither runs nor is answered`);
    return found && framesOf(id).length === 0;
  }
  async function cancel(id) {
    l.send({ type: 'close', id });
    let left;
    assert.ok(await settle(async () => { left = await holders(look, remoteId); return left.length === 0; }, 20_000), `${id} left ${JSON.stringify(left)}`);
  }
  // A listing ends by itself, and before its `find` starts the shell sorts the paths, so no
  // one length suits every target: it gets longer until one is cancelled at work.
  async function cancelList() {
    for (const paths of [100, 1_000, 10_000, 100_000]) {
      const id = `cancel-list-${paths}`;
      send({ type: 'listEntries', id, paths: Array(paths).fill({ path: '/usr/bin', list: true }) });
      if (await atWork(id)) await cancel(id);
      if (framesOf(id).length === 0) return;
      assert.equal((await answered(l, id)).type, 'end', id);
    }
    assert.fail('every listing was answered');
  }
  try {
    for (const [name, start] of Object.entries(running)) {
      start();
      assert.ok(await atWork(`cancel-${name}`), `${name} runs`);
      await cancel(`cancel-${name}`);
      assert.deepEqual(framesOf(`cancel-${name}`), [], name);
    }
    await cancelList();
  } finally {
    // A write killed hard leaves its staging file.
    await look(`rm -rf -- ${quote(dir)}; grep -lF ${text} /tmp/cc-write-* 2>/dev/null | while read -r f; do rm -f -- "$f"; done; :`);
  }
}
