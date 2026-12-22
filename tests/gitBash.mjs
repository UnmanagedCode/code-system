// A STAND-IN FOR A HELD-OPEN GIT BASH: this machine's bash, told it is Cygwin's. Bash
// keeps an `OSTYPE` it inherits, and that is what the short forms of a file operation
// ask. Programs the test puts in `bin` come first on its PATH.

import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChannelPool } from '../src/launcher/channel.mjs';
import { makeRunner } from '../src/launcher/run.mjs';

export const realTool = (name) => execFileSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();

/**
 * A fresh folder, and a pool of one channel whose shell is the stand-in.
 *
 * `run` is `makeRunner`'s runner over that pool, and `offered` what each of its calls
 * was given as `short`. `lost` counts the ops the channel died under. `shim(name,
 * script)` puts a program ahead of the real one, whose path is `$REAL` in the script.
 */
export async function gitBash(t, { shell = ['/bin/bash', '--posix'], ostype = 'cygwin', PATH = process.env.PATH, ...pool } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-gitbash-'));
  const dir = path.join(root, 'work');
  const bin = path.join(root, 'bin');
  await fs.mkdir(dir);
  await fs.mkdir(bin);
  const env = { ...process.env, PATH: `${bin}:${PATH}`, OSTYPE: ostype };
  const transport = {
    kind: 'fake',
    channelPlan: () => ({ file: shell[0], args: shell.slice(1), env }),
    spawnPlan: (_config, req) => ({ file: req.argv[0], args: req.argv.slice(1), env }),
  };
  const p = new ChannelPool({ transport, maxPerTarget: 1, ...pool });
  const out = {
    root, dir, transport, pool: p, offered: [], lost: 0,
    at: (name) => path.join(dir, name),
    shim: (name, script) => fs.writeFile(path.join(bin, name), `#!/bin/sh\nREAL=${realTool(name)}\n${script}\n`, { mode: 0o755 }),
    unshim: (name) => fs.rm(path.join(bin, name)),
    env,
  };
  const runner = makeRunner(transport, {}, null, { channels: p, onLost: () => { out.lost += 1; } });
  out.run = (req) => { out.offered.push(req.short ?? null); return runner(req); };
  t.after(async () => {
    p.close();
    await fs.chmod(dir, 0o755);
    await fs.rm(root, { recursive: true, force: true });
  });
  return out;
}

/** Everything in a folder: each entry's type, mode and content or target. */
export async function treeOf(dir) {
  const rows = [];
  for (const name of (await fs.readdir(dir)).sort()) {
    const st = await fs.lstat(path.join(dir, name));
    const what = st.isSymbolicLink() ? await fs.readlink(path.join(dir, name))
      : st.isDirectory() ? await treeOf(path.join(dir, name)) : (await fs.readFile(path.join(dir, name))).toString('latin1');
    rows.push([name, (st.mode & 0o177777).toString(8), what]);
  }
  return rows;
}

/** Bounded poll: no sleeps, no timing luck. */
export async function until(pred, ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await new Promise(r => setTimeout(r, 10));
  }
}
