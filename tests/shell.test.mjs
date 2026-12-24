// ONE HELD SHELL (src/launcher/shell.mjs), over the real shells of this machine. Each
// title names the invariant it pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Scan, openFailure, openShell } from '../src/launcher/shell.mjs';
import { SHELLS, alive, quote, scratch, until } from './shellFixture.mjs';

async function open(t, file, { args = [], ...o } = {}) {
  const shell = await openShell({ plan: { file, args, cwd: '/' }, token: 'tok', ...o });
  t.after(() => shell.kill('the test is over'));
  return shell;
}

const text = ({ code, stdout, stderr }) => ({ code, stdout: stdout.toString('latin1'), stderr });

for (const file of SHELLS) {
  test(`an operation answers its exact stdout, stderr and status (${file})`, async (t) => {
    const shell = await open(t, file);
    for (const [script, want] of [
      [':', { code: 0, stdout: '', stderr: '' }],
      ['printf a', { code: 0, stdout: 'a', stderr: '' }],
      ['echo a', { code: 0, stdout: 'a\n', stderr: '' }],
      ["printf '\\na\\n\\n'; printf '\\nb\\n\\n' >&2; (exit 3)", { code: 3, stdout: '\na\n\n', stderr: '\nb\n\n' }],
      ["printf 'a\\0\\377\\001'", { code: 0, stdout: 'a\0\xff\x01', stderr: '' }],
      ['echo CCEND-000000000000 0; echo CCRDY >&2; (exit 1)', { code: 1, stdout: 'CCEND-000000000000 0\n', stderr: 'CCRDY\n' }],
      ['cat', { code: 0, stdout: '', stderr: '' }],
      ['( exit 127 )', { code: 127, stdout: '', stderr: '' }],
    ]) assert.deepEqual(text(await shell.run({ script })), want, script);
    const big = await shell.run({ script: 'head -c 3000000 /dev/zero; head -c 300000 /dev/zero >&2' });
    assert.deepEqual([big.stdout.length, big.stderr.length], [3_000_000, 300_000]);
    assert.equal(shell.ended, false);
  });

  test(`a subshell's cd, export and exit do not reach the next operation (${file})`, async (t) => {
    const shell = await open(t, file);
    assert.equal((await shell.run({ script: '( cd /usr; export LEAK=1; exit 4 )' })).code, 4);
    assert.deepEqual(text(await shell.run({ script: 'pwd; echo "[$LEAK]"' })), { code: 0, stdout: '/\n[]\n', stderr: '' });
  });

  test(`a payload arrives byte for byte, and the next operation is read whole (${file})`, async (t) => {
    const shell = await open(t, file);
    for (const size of [0, 1, 4095, 65_536, 200_001, 5_000_000]) {
      const payload = Buffer.alloc(size, 'echo no; \n\0\xff', 'latin1');
      const back = await shell.run({ script: `head -c ${size}`, payload });
      assert.ok(back.stdout.equals(payload), `${size} bytes`);
      assert.equal((await shell.run({ script: 'echo next' })).stdout.toString(), 'next\n');
    }
  });

  test(`nothing of a payload that a failed operation left unread is run (${file})`, async (t) => {
    const proof = path.join(await scratch(t), 'ran');
    for (const size of [1, 40_000]) {
      const shell = await open(t, file);
      const ended = new Promise((res) => { shell.onEnd = res; });
      const payload = Buffer.from(`\n: > ${quote(proof)}\n`.repeat(size));
      assert.equal((await shell.run({ script: '(exit 5)', payload })).code, 5);
      assert.equal(await ended, false, 'its operation was answered');
      assert.ok(shell.ended);
    }
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(existsSync(proof), false);
  });

  test(`an operation ended by a signal is answered, and its shell is not used again (${file})`, async (t) => {
    const shell = await open(t, file);
    assert.equal((await shell.run({ script: 'sh -c "kill -9 \\$\\$"' })).code, 137);
    assert.ok(shell.ended);
  });
}

test('a script holding a NUL byte is refused, and the shell goes on', async (t) => {
  const shell = await open(t, '/bin/sh');
  await assert.rejects(shell.run({ script: 'echo a\0b' }), { code: 'EUNKNOWN', message: /NUL.*nothing was run/ });
  assert.equal((await shell.run({ script: 'echo ok' })).stdout.toString(), 'ok\n');
});

test('a shell that says nothing for the limit is lost, and what ran under it here is killed', async (t) => {
  const pid = path.join(await scratch(t), 'pid');
  const shell = await open(t, '/bin/sh', { silenceMs: 400 });
  const lost = new Promise((res) => { shell.onEnd = res; });
  await assert.rejects(shell.run({ script: `sh -c 'echo $$; exec sleep 60' > ${quote(pid)}` }), { code: 'ETRANSPORT', message: /nothing was heard/ });
  assert.equal(await lost, true);
  await until(() => !alive(Number(readFileSync(pid, 'utf8'))), 'the sleep to die');
});

test('output and an accepted payload each count as a sign of life', async (t) => {
  const shell = await open(t, '/bin/sh', { silenceMs: 500 });
  assert.equal((await shell.run({ script: 'for i in 1 2 3 4 5; do sleep 0.2; echo $i >&2; done' })).code, 0);
  const size = 16 * 65_536;
  const slow = `n=0; while [ $n -lt 16 ]; do head -c 65536 >/dev/null; sleep 0.07; n=$((n+1)); done`;
  assert.equal((await shell.run({ script: slow, payload: Buffer.alloc(size) })).code, 0);
});

test('a shell that ends under an operation fails it ETRANSPORT, with what it had said', async (t) => {
  const shell = await open(t, '/bin/sh');
  await assert.rejects(shell.run({ script: 'echo half >&2; sleep 0.05; kill -9 $$' }),
    (e) => { assert.deepEqual([e.code, e.stderr, e.signal], ['ETRANSPORT', 'half\n', 'SIGKILL']); return true; });
});

test('what a login prints before the shell answers is no operation\'s output', async (t) => {
  const shell = await open(t, '/bin/sh', { args: ['-c', 'echo hello; echo there >&2; exec /bin/sh'] });
  assert.deepEqual(text(await shell.run({ script: 'printf a' })), { code: 0, stdout: 'a', stderr: '' });
});

test('an open that fails says how its client ended and what it printed', async () => {
  const opening = openShell({ plan: { file: '/bin/sh', args: ['-c', 'echo out; echo why >&2; exit 7'] }, token: 't' });
  await assert.rejects(opening, (e) => {
    assert.deepEqual([e.exitCode, e.signal, e.stdout, e.stderr], [7, null, 'out\n', 'why\n']);
    return true;
  });
});

test('an open that is cancelled leaves no client', async (t) => {
  const pid = path.join(await scratch(t), 'pid');
  const ac = new AbortController();
  const opening = openShell({ plan: { file: '/bin/sh', args: ['-c', `echo $$ > ${quote(pid)}; exec sleep 60`] }, token: 't', signal: ac.signal });
  const read = () => { try { return Number(readFileSync(pid, 'utf8')); } catch { return 0; } };
  await until(read, 'the client');
  ac.abort();
  await assert.rejects(opening, { code: 'ETRANSPORT' });
  await until(() => !alive(read()), 'the client to die');
});

test('a failed open is the kind\'s answer when it knows the words, else ETRANSPORT with the last of them', () => {
  const ended = { exitCode: 1, stdout: 'o', stderr: `${'x'.repeat(600)}\nlast words ENOENT\n`, message: 'm' };
  const seen = [];
  const known = openFailure((res) => { seen.push(res); return { code: 'ENOREMOTE', message: 'gone' }; }, ended);
  assert.deepEqual([known.code, known.message, known.exitCode], ['ENOREMOTE', 'gone', 1]);
  assert.deepEqual([seen[0].code, seen[0].stdout, seen[0].stderr.length, seen[0].stderrTail.length, seen[0].started], [1, 'o', 512, 512, false]);
  const unknown = openFailure(() => null, ended);
  assert.equal(unknown.code, 'ETRANSPORT');
  assert.match(unknown.message, /last words enoent$/, 'no errno token cc would read as the answer');
  assert.equal(openFailure(() => assert.fail('nothing to classify'), new Error('spawn x')).code, 'ETRANSPORT');
});

test('Scan finds a mark wherever its bytes are split, and hands on everything in front of it', () => {
  const stream = Buffer.from('one\nMARtwo\nMARK 7\n');
  for (let at = 0; at <= stream.length; at++) {
    const s = new Scan('MARK ');
    const out = [];
    for (const piece of [stream.subarray(0, at), stream.subarray(at)]) if (!s.seen) out.push(s.push(piece));
    assert.equal(Buffer.concat(out).toString(), 'one\nMARtwo', `split at ${at}`);
    assert.ok(s.seen);
  }
});
