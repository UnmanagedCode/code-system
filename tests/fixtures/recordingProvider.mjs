// A provider that only records: every `exec` frame is appended to the file named
// in argv[2] and answered with exit 1. tests/cc-derivations.test.mjs points cc's
// real `ProviderSystem` at it to read what cc puts on the wire.

import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const send = (f) => process.stdout.write(`${JSON.stringify(f)}\n`);

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.type === 'hello') {
    send({ type: 'hello', protocol: 1, provider: 'recorder', capabilities: { remotes: true } });
  } else if (f.type === 'exec') {
    appendFileSync(process.argv[2], `${line}\n`);
    send({ type: 'exit', id: f.id, code: 1, signal: null, timedOut: false });
  }
});
