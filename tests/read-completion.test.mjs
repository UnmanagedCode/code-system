// PINS that a read which failed or was cut short is refused, never answered: the
// host checks the marks and the byte count of the payload. Real shells on a temp
// dir, with failures injected by `PATH` shims and by rewriting the output.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { ChannelPool } from '../src/launcher/channel.mjs';
import { readFileOp } from '../src/launcher/fileops.mjs';
import { createHostTransport } from '../src/launcher/kinds/host.mjs';
import { makeRunner } from '../src/launcher/run.mjs';
import { tempStore } from './helpers.mjs';

const host = createHostTransport({});

const bashHost = {
  ...host,
  spawnPlan: (config, req) => host.spawnPlan(config, { ...req, argv: ['/bin/bash', ...req.argv.slice(1)] }),
};

const SHELLS = [['sh', host], ...(existsSync('/bin/bash') ? [['bash', bashHost]] : [])];

const realTool = (name) => execFileSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
const TAIL = realTool('tail');
const HEAD = realTool('head');
const BASE64 = realTool('base64');

// No NUL-free or text assumption: every byte value below 251.
function bytes(n) {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = (i * 7) % 251;
  return b;
}
const CONTENT = bytes(30_000);

async function freshDir(t) {
  const store = await tempStore();
  t.after(() => store.cleanup());
  return store.dir;
}

async function fileOf(t, data) {
  const p = path.join(await freshDir(t), 'f');
  await fs.writeFile(p, data);
  return p;
}

async function shimEnv(t, tool, body) {
  const dir = await freshDir(t);
  await fs.writeFile(path.join(dir, tool), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return { ...process.env, PATH: `${dir}:${process.env.PATH}` };
}

/** `transport` whose `PATH` finds `body` under `tool` before the real one. */
async function shimmed(t, transport, tool, body) {
  const env = await shimEnv(t, tool, body);
  return { ...transport, spawnPlan: (config, req) => ({ ...transport.spawnPlan(config, req), env }) };
}

const runnerOf = (transport) => makeRunner(transport, {}, null);

/** The refusal a read answers with; fails the test if it answers data instead. */
async function refusal(run, req) {
  let res;
  try { res = await readFileOp(run, req); }
  catch (e) { return e; }
  return assert.fail(`the read was answered with ${res.data.length} bytes`);
}

// INVARIANT: a file that passes the readability check and then fails to read is
// refused. No shim: `/proc/self/mem` is readable and gives an I/O error at
// offset 0.
for (const [shell, transport] of SHELLS) {
  test(`${shell}: a file that is readable and then fails to read is EUNKNOWN`, async () => {
    const e = await refusal(runnerOf(transport), { path: '/proc/self/mem', length: 4096 });
    assert.equal(e.code, 'EUNKNOWN', e.message);
  });
}

// INVARIANT: a failed read command is never answered with empty or partial data.
const TAIL_FAILURES = [
  ['fails to open', `echo "tail: cannot open: Permission denied" >&2; exit 1`, ['EACCES']],
  ['prints part then exits 1',
    `${TAIL} "$@" | ${HEAD} -c 100\necho "tail: error reading: Input/output error" >&2; exit 1`, ['EUNKNOWN']],
  // A shell may or may not report the kill on stderr, which decides the code.
  ['prints part then is killed', `${TAIL} "$@" | ${HEAD} -c 100\nkill -9 $$`, ['ETRANSPORT', 'EUNKNOWN']],
];
for (const [shell, transport] of SHELLS) {
  for (const [what, body, codes] of TAIL_FAILURES) {
    test(`${shell}: a read whose tail ${what} is refused`, async (t) => {
      const run = runnerOf(await shimmed(t, transport, 'tail', body));
      const e = await refusal(run, { path: await fileOf(t, CONTENT) });
      assert.ok(codes.includes(e.code), `${e.code}: ${e.message}`);
    });
  }

  // INVARIANT: an unfinished read never reports the file as absent.
  test(`${shell}: an unfinished read is not ENOENT, whatever stderr says`, async (t) => {
    const run = runnerOf(await shimmed(t, transport, 'tail',
      'echo "tail: x: No such file or directory" >&2; exit 1'));
    const e = await refusal(run, { path: await fileOf(t, CONTENT) });
    assert.notEqual(e.code, 'ENOENT', e.message);
  });
}

// INVARIANT: every stage of the payload is covered, not only `tail`.
const STAGE_FAILURES = [
  ['head is killed after 1000 bytes', 'head', `${HEAD} "$@" | ${HEAD} -c 1000\nkill -9 $$`],
  ['base64 is killed after 1000 bytes', 'base64', `${BASE64} "$@" | ${HEAD} -c 1000\nkill -9 $$`],
  ['base64 emits half and exits 0', 'base64', `${BASE64} "$@" | ${HEAD} -c 20000`],
];
for (const [shell, transport] of SHELLS) {
  for (const [what, tool, body] of STAGE_FAILURES) {
    test(`${shell}: a read is refused when ${what}`, async (t) => {
      const run = runnerOf(await shimmed(t, transport, tool, body));
      await refusal(run, { path: await fileOf(t, CONTENT) });
    });
  }

  // INVARIANT: a read whose script's own shell is killed midway is refused even
  // when the transport reports exit status 0 for it.
  test(`${shell}: a read killed midway and reported as exit 0 is ETRANSPORT`, async (t) => {
    const env = await shimEnv(t, 'base64', `${BASE64} "$@" | ${HEAD} -c 1000\nkill -9 $PPID`);
    const status = path.join(await freshDir(t), 'status');
    const run = runnerOf({
      ...transport,
      spawnPlan(config, req) {
        const plan = transport.spawnPlan(config, req);
        // The wrapping shell's own report of the kill goes nowhere: it is not
        // part of what the far side said.
        return {
          ...plan, file: '/bin/sh',
          // `$?` there is the script's own shell's: 137 only if that was what
          // died.
          args: ['-c', `exec 3>&2 2>/dev/null; "$@" 2>&3 3>&- & wait $!; echo $? > '${status}'; exit 0`,
            'sh', plan.file, ...plan.args],
          env,
        };
      },
    });
    let reported;
    const spying = async (req) => { const res = await run(req); reported = res.code; return res; };
    const e = await refusal(spying, { path: await fileOf(t, CONTENT) });
    assert.equal(reported, 0, 'the refusal did not come from the exit status');
    assert.equal((await fs.readFile(status, 'utf8')).trim(), '137', "it killed the script's own shell");
    assert.equal(e.code, 'ETRANSPORT', e.message);
  });
}

// INVARIANT: an answer cut anywhere is refused, or is the exact file.
for (const [size, step] of [[1, 1], [57, 1], [1000, 17]]) {
  test(`a ${size}-byte read cut at ${step === 1 ? 'every byte' : 'sampled bytes'} is never partial`, async (t) => {
    const data = bytes(size);
    const p = await fileOf(t, data);
    const run = runnerOf(host);
    let full;
    await readFileOp(async (req) => {
      const res = await run(req);
      full = res.stdout.length;
      return res;
    }, { path: p });
    let exact = 0;
    for (let n = 0; n <= full; n += (n >= full - 60 ? 1 : step)) {
      const cut = async (req) => {
        const res = await run(req);
        return { code: 0, stdout: res.stdout.subarray(0, n), stderr: res.stderr };
      };
      const res = await readFileOp(cut, { path: p }).catch(() => null);
      if (!res) continue;
      assert.deepEqual(res.data, data, `cut at ${n}`);
      exact++;
    }
    assert.ok(exact > 0, 'the uncut answer was reached and accepted');
  });
}

// INVARIANT: our own refusal keeps its code when the transport reports exit 0.
test('a tagged refusal reported as exit 0 keeps its code', async () => {
  const canned = async ({ script }) => ({
    code: 0, stdout: Buffer.alloc(0),
    stderr: `CCERR-${/CCERR-([0-9a-f]+) /.exec(script)[1]} ENOENT\n/x: No such file or directory\n`,
  });
  await assert.rejects(readFileOp(canned, { path: '/x' }), (e) => e.code === 'ENOENT');
});

// ── foreign bytes on the script's stdout ─────────────────────────────

/** A runner whose answer had its payload, the text after the header, rewritten. */
function tampered(run, rewrite) {
  return async (req) => {
    const res = await run(req);
    const nl = res.stdout.indexOf(0x0a) + 1;
    const payload = rewrite(res.stdout.subarray(nl).toString('latin1'));
    return { ...res, stdout: Buffer.concat([res.stdout.subarray(0, nl), Buffer.from(payload, 'latin1')]) };
  };
}

const afterHeader = (text) => (payload) => text + payload;

// Appended to what the payload DECODES to: text written behind `base64`'s
// padding is dropped by the decoder and changes nothing.
const appended = (extra) => (payload) =>
  Buffer.concat([Buffer.from(payload, 'base64'), Buffer.from(extra)]).toString('base64');

// INVARIANT: bytes something else wrote to the script's stdout are never
// answered as the file's, whether ahead of the payload or behind it, and also
// when they make up exactly what a short read is short of.
const FOREIGN = [
  ['appended to a short read', Buffer.from('aa'), 10, appended('abcdefghi')],
  ['inserted ahead of a full read', bytes(1000), 1000, afterHeader('abcd')],
  ['inserted ahead of a short read', Buffer.from('abc'), 10, afterHeader('abcd')],
  ['making a short read exactly as long as a full one', Buffer.from('abc'), 10, appended('x'.repeat(7))],
];
for (const [what, data, length, rewrite] of FOREIGN) {
  test(`foreign bytes ${what} are refused`, async (t) => {
    const p = await fileOf(t, data);
    await refusal(tampered(runnerOf(host), rewrite), { path: p, length });
  });
}

// ── canned payloads ──────────────────────────────────────────────────

/** A far side answering a 10-byte request with `decodedOf(nonce)`, encoded. */
const canned = (decodedOf) => async ({ script }) => {
  const payload = Buffer.from(decodedOf(/CCDONE-([0-9a-f]+)/.exec(script)[1])).toString('base64');
  return { code: 0, stdout: Buffer.from(`CCSTAT 81a4 3 10\n${payload}\n`), stderr: '' };
};
const TEN = { path: '/x', length: 10 };

// INVARIANT: only marks carrying this call's nonce prove anything.
test('a payload is accepted only with marks carrying the nonce of the call', async () => {
  const marked = (markOf) => canned((nonce) => `${markOf(nonce)}abc${markOf(nonce)}`);
  const res = await readFileOp(marked((nonce) => `CCDONE-${nonce}`), TEN);
  assert.equal(res.data.toString(), 'abc', 'the control: the right marks are accepted');
  for (const markOf of [() => 'CCDONE', () => 'CCDONE-', () => 'CCDONE-000000000000']) {
    await refusal(marked(markOf), TEN);
  }
});

// INVARIANT: an answer never holds more than the requested range, even between
// valid marks.
test('more than the requested bytes between valid marks are refused', async () => {
  await refusal(canned((n) => `CCDONE-${n}${'x'.repeat(11)}CCDONE-${n}`), TEN);
});

// INVARIANT: without a closing mark the count must match exactly.
test('without a closing mark only the exact count is accepted', async () => {
  const unclosed = (length) => canned((n) => `CCDONE-${n}${'x'.repeat(length)}`);
  const exact = TEN.length + MARK_LENGTH;
  const res = await readFileOp(unclosed(exact), TEN);
  assert.equal(res.data.toString(), 'x'.repeat(10), 'the control: the exact count is accepted');
  await refusal(unclosed(exact + 1), TEN);
});

// INVARIANT: a `length` next to the file's size, in either direction and across
// the mark's own length, answers exactly the file's bytes within it.
const MARK_LENGTH = 'CCDONE-000000000000'.length;
const NEAR = [0, 1, MARK_LENGTH - 1, MARK_LENGTH, MARK_LENGTH + 1,
  2 * MARK_LENGTH - 1, 2 * MARK_LENGTH, 2 * MARK_LENGTH + 1];
for (const [shell, transport] of SHELLS) {
  test(`${shell}: lengths around the file size answer exactly`, async (t) => {
    const data = bytes(100);
    const p = await fileOf(t, data);
    for (const k of NEAR) {
      for (const length of [data.length - k, data.length + k]) {
        const res = await readFileOp(runnerOf(transport), { path: p, length });
        assert.deepEqual(res.data, data.subarray(0, length), `length ${length}`);
      }
    }
  });
}

// INVARIANT: a non-zero exit refuses a read whose payload is complete and valid,
// with the code its stderr calls for.
test('a complete payload under a non-zero exit is refused by what stderr says', async (t) => {
  const p = await fileOf(t, CONTENT);
  const run = runnerOf(host);
  for (const [stderr, code] of [
    ['', 'ETRANSPORT'],
    ['x: Permission denied\n', 'EACCES'],
    ['x: Input/output error\n', 'EUNKNOWN'],
    ['x: No such file or directory\n', 'EUNKNOWN'],
    ['x: No such file or directory\ny: Permission denied\n', 'EUNKNOWN'],
  ]) {
    const failed = async (req) => ({ ...await run(req), code: 1, stderr });
    const e = await refusal(failed, { path: p });
    assert.equal(e.code, code, JSON.stringify(stderr));
  }
});

// ── short reads that are correct ─────────────────────────────────────

async function assertRead(run, req, data, size) {
  const res = await readFileOp(run, req);
  assert.deepEqual(res.data, data);
  assert.equal(res.size, size);
}

// INVARIANT: a read that legitimately returns fewer bytes than asked, or none,
// still succeeds, with the size `stat` answered.
for (const [shell, transport] of SHELLS) {
  const run = runnerOf(transport);
  const none = Buffer.alloc(0);

  test(`${shell}: empty file, zero length, offset past the end and length beyond it`, async (t) => {
    await assertRead(run, { path: await fileOf(t, none) }, none, 0);
    const p = await fileOf(t, CONTENT);
    await assertRead(run, { path: p, length: 0 }, none, CONTENT.length);
    await assertRead(run, { path: p, offset: CONTENT.length + 5 }, none, CONTENT.length);
    await assertRead(run, { path: p, offset: CONTENT.length + 5, length: 10 }, none, CONTENT.length);
    await assertRead(run, { path: p, offset: 29_990, length: 4096 }, CONTENT.subarray(29_990), CONTENT.length);
  });

  test(`${shell}: a file growing during a whole read answers the size stat saw`, async (t) => {
    const p = await fileOf(t, CONTENT);
    const grown = runnerOf(await shimmed(t, transport, 'tail', `printf 'MORE' >> '${p}'\nexec ${TAIL} "$@"`));
    await assertRead(grown, { path: p }, CONTENT, CONTENT.length);
  });

  test(`${shell}: a file shrinking during the read answers the bytes still there`, async (t) => {
    const p = await fileOf(t, CONTENT);
    const shrunk = runnerOf(await shimmed(t, transport, 'tail',
      `${HEAD} -c 100 '${p}' > '${p}.new'; cat '${p}.new' > '${p}'\nexec ${TAIL} "$@"`));
    await assertRead(shrunk, { path: p }, CONTENT.subarray(0, 100), CONTENT.length);
  });

  test(`${shell}: files whose stat size is 0 answer by the requested length`, async () => {
    const version = await fs.readFile('/proc/version');
    await assertRead(run, { path: '/proc/version', length: 4096 }, version, 0);
    await assertRead(run, { path: '/proc/version' }, none, 0);
    await assertRead(run, { path: '/dev/zero', length: 5000 }, Buffer.alloc(5000), 0);
  });
}

// ── the held-open channel ────────────────────────────────────────────

// INVARIANT: the script's shell outlives everything it started, so a failed
// read leaves nothing for the next op on the channel, and costs no reopen.
test('a failed read on a channel keeps its stderr to itself and keeps the channel', async (t) => {
  const armed = path.join(await freshDir(t), 'armed');
  await fs.writeFile(armed, '');
  // Once: kills the shell that ran it, and speaks later.
  const env = await shimEnv(t, 'tail',
    `if [ -e '${armed}' ]; then rm -f '${armed}'; kill -9 $PPID; sleep 0.2; echo LATE >&2; exit 0; fi\n`
    + `exec ${TAIL} "$@"`);
  const transport = { ...host, channelPlan: () => ({ file: '/bin/sh', args: [], env }) };
  const pool = new ChannelPool({ transport, maxPerTarget: 1 });
  t.after(() => pool.close());
  const run = makeRunner(transport, {}, null, { channels: pool });
  const p = await fileOf(t, CONTENT);

  const e = await refusal(run, { path: p });
  assert.match(e.stderr, /LATE/);

  let stderr;
  const spying = async (req) => { const res = await run(req); stderr = res.stderr; return res; };
  await assertRead(spying, { path: p }, CONTENT, CONTENT.length);
  assert.equal(stderr, '');
  assert.equal(pool.stats().channels, 1, 'no channel was reopened');
  assert.equal(pool.stats().carried, 2);
});
