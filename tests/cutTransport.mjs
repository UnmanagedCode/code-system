// A CONNECTION THAT LOSES ITS TAIL, by byte count and never by timing: `real` with a
// client between its file shells and the pool. Everything else is `real`'s.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RELAY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cutRelay.mjs');

const wrapped = (real, client) => ({
  ...real,
  fileShells(...args) {
    const shells = real.fileShells(...args);
    return {
      ...shells,
      plan(token) {
        const plan = shells.plan(token);
        return { ...plan, ...client([plan.file, ...plan.args]) };
      },
    };
  },
});

/** The first payload ends after `n` bytes, and with it the shell's input. */
export const cutTransport = (real, n) => wrapped(real, (argv) => (
  { file: process.execPath, args: [RELAY, String(n), ...argv] }));

/** The shell's output ends after `n` bytes, with exit status 0. */
export const cutOutputTransport = (real, n) => wrapped(real, (argv) => (
  { file: '/bin/sh', args: ['-c', 'n=$1; shift; "$@" | head -c "$n"', 'sh', String(n), ...argv] }));
