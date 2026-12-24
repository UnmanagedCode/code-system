// FILE SHELLS ON THIS MACHINE, for the tests of shell.mjs, pool.mjs and list.mjs. No
// tests of its own.

import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPools } from '../src/launcher/pool.mjs';

export const SHELLS = ['/bin/dash', '/bin/bash'];

export const quote = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;

export async function until(pred, what, ms = 8_000) {
  const deadline = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((res) => setTimeout(res, 10));
  }
}

export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

export async function scratch(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-shell-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** The part of a kind that starts `shell` on this machine, with `env` added to its environment. */
export const localShells = (shell = '/bin/sh', env = {}) => ({
  fileShells: () => ({
    plan: (token) => ({ file: shell, args: [], cwd: '/', env: { ...process.env, ...env, CC_EXEC_TOKEN: token } }),
  }),
});

/**
 * How the launcher runs a script on `remote`: in its file shells, which end with the test.
 * `t` is anything with an `after`, so node:test's own for a runner a whole file shares.
 */
export function poolRunner(t, transport, remote = null, limits = {}) {
  const pools = createPools({
    transport, reap: async ({ config, handle }) => transport.reap?.(config, handle), ...limits,
  });
  t.after(() => Promise.all(pools.close()));
  return (op) => pools.run(remote, op);
}

/** A script that says it runs by creating `<gate>.<n>`, and goes on when `gate` exists. */
export const held = (gate, then = ':') => `: > ${quote(gate)}.$$; while [ ! -e ${quote(gate)} ]; do sleep 0.01; done; ${then}`;

/** How many scripts held at `gate` have started. */
export async function running(gate) {
  const names = await fs.readdir(path.dirname(gate));
  return names.filter((n) => n.startsWith(`${path.basename(gate)}.`)).length;
}

/**
 * A kind whose target is this machine. Each open runs `before` first, in a shell where
 * `$OPENS` is the folder that holds one file per open; `before` may exit.
 */
export function localKind(dir, { shell = '/bin/sh', before = ':', ...over } = {}) {
  const opens = path.join(dir, 'opens');
  return {
    opened: async () => (existsSync(opens) ? (await fs.readdir(opens)).length : 0),
    transport: {
      kind: 'local',
      fileShells: (_config, { remoteId }) => ({
        plan: (token) => ({
          file: '/bin/sh',
          args: ['-c', `mkdir -p "$OPENS"; : > "$OPENS/$$"; ${before}\nexec ${shell}`],
          cwd: '/',
          env: { ...process.env, OPENS: opens, CC_EXEC_TOKEN: token, ...(remoteId ? { CC_REMOTE: remoteId } : {}) },
        }),
      }),
      classifyFailure: (_config, { code, stderr }) => (code === 9 && stderr.startsWith('DOWN')
        ? { code: 'ENOREMOTE', message: 'the target is down' } : null),
      ...over,
    },
  };
}
