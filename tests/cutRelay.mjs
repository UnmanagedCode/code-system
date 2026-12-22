// A CHANNEL CLIENT THAT LOSES THE PAYLOAD PART-WAY: `node cutRelay.mjs <n>
// <cmd…>` relays stdin and stdout to `<cmd>` and, once the pool's ready marker
// has come back, forwards exactly `n` more stdin bytes and ends the child's
// stdin. The counterpart of cutTransport.mjs for an op carried on a channel.

import { spawn } from 'node:child_process';

const [limit, file, ...args] = process.argv.slice(2);
const MARKER = 'CCRDY-';

const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'inherit'] });

let left = null; // null until the marker has been seen
let ended = false;
let tail = '';

const end = () => {
  if (ended) return;
  ended = true;
  child.stdin.end();
};

child.stdin.on('error', () => {});
child.stdout.on('data', (chunk) => {
  if (left === null) {
    const seen = tail + chunk.toString('latin1');
    if (seen.includes(MARKER)) {
      left = Number(limit);
      if (left === 0) end();
    }
    tail = seen.slice(-(MARKER.length - 1));
  }
  process.stdout.write(chunk);
});

process.stdin.on('data', (chunk) => {
  if (ended) return;
  if (left === null) { child.stdin.write(chunk); return; }
  const part = chunk.subarray(0, left);
  left -= part.length;
  child.stdin.write(part);
  if (left === 0) end();
});
process.stdin.on('end', end);

child.on('close', (code) => { process.stdout.write('', () => process.exit(code ?? 1)); });
