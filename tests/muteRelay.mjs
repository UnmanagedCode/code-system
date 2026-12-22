// A CHANNEL CLIENT THAT CAN GO SILENT, as one does after a lost network or a
// host suspend: `node muteRelay.mjs <dir> <cmd…>` relays to `<cmd>` and, while
// `<dir>/mute.<its pid>` exists, drops both directions and stays up. It adds
// its pid to `<dir>/relays`, and every chunk of input to `<dir>/input`.

import { spawn } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const [dir, file, ...args] = process.argv.slice(2);
const mute = path.join(dir, `mute.${process.pid}`);
appendFileSync(path.join(dir, 'relays'), `${process.pid}\n`);

const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'inherit'] });
child.stdin.on('error', () => {});
child.stdout.on('data', (b) => { if (!existsSync(mute)) process.stdout.write(b); });
process.stdin.on('data', (b) => {
  appendFileSync(path.join(dir, 'input'), b);
  if (!existsSync(mute)) child.stdin.write(b);
});
process.stdin.on('end', () => child.stdin.end());
child.on('close', (code) => process.exit(code ?? 1));
