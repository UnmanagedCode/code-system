// WHAT THE LIVE CHANNEL ROWS SHARE, for any kind whose target is a fixture
// container. No tests of its own.

import assert from 'node:assert/strict';
import { inContainer } from './dockerFixture.mjs';

// cc's derivation envelope on the wire, and one of its rows.
export const DERIVE = (id, argv) => ({ type: 'exec', id, remoteId: 'alpha', cwd: '/', stdin: 'ignore', argv });
export const LSTAT = (id, p) => DERIVE(id, ['env', 'LC_ALL=C', 'find', p, '-maxdepth', '0', '-printf', '%y\\t%m\\t%s\\t%T@\\t%l\\n']);

/** Every BARE `/bin/sh` in the container — i.e. every held-open channel. */
export async function bareShellCount(cli, container) {
  const res = await inContainer(cli, container, [
    'n=0',
    'for d in /proc/[0-9]*; do',
    '  c=$(tr \'\\0\' \'|\' < "$d/cmdline" 2>/dev/null)',
    '  [ "$c" = "/bin/sh|" ] && n=$((n+1))',
    'done',
    'printf %s "$n"',
  ].join('\n'));
  if (res.code !== 0) throw new Error(`bareShellCount failed: ${res.stderr || res.stdout}`);
  return Number(res.stdout.trim());
}

/** A named FIFO in the container, and a `readFile` that blocks for ever on it. */
export async function blockingFifo(t, cli, box, marker) {
  const p = `/tmp/ccfifo-${marker}`;
  const res = await inContainer(cli, box, `mkfifo ${p}`);
  assert.equal(res.code, 0, `mkfifo failed: ${res.stderr}`);
  t.after(() => inContainer(cli, box, `rm -f ${p}`));
  return p;
}
