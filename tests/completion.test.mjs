// THE COMPLETION MARKS (src/launcher/completion.mjs): what they take out of a
// command's output, and what they prove about how it ended. No process here; the
// script that prints them is run for real in tests/sshkind.test.mjs.
//
// Every test names the invariant it pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Completion, NOT_STARTED, verdict } from '../src/launcher/completion.mjs';

const N = 'abc123';
const START = `\x01CC${N}+`;
const end = (code) => `\x01CC${N}-${code};`;
const bytes = (s) => Buffer.from(s, 'latin1');

/** Feeds each stream's chunks and answers what came out, with the filter itself. */
function feed({ stdout = [], stderr = [] }) {
  const marks = new Completion(N);
  const out = {};
  for (const [stream, chunks] of Object.entries({ stderr, stdout })) {
    const got = chunks.map(c => marks.push(stream, bytes(c)));
    out[stream] = Buffer.concat([...got, marks.flush(stream)]).toString('latin1');
  }
  return { ...out, marks };
}

// Output that looks like a mark for as long as it can, each ahead of a real one.
const BODIES = {
  'plain text': 'hello\n',
  'no final newline': 'hello',
  nothing: '',
  'every byte value': Buffer.from(Array.from({ length: 256 }, (_, i) => i)).toString('latin1'),
  'lone opening bytes': '\x01\x01C\x01CC',
  'another nonce': '\x01CCabc124-0;\x01CCabc124+',
  'our nonce, no code': `\x01CC${N}-;\x01CC${N}x`,
  'our nonce, too many digits': `\x01CC${N}-1234;`,
  'our nonce, no terminator': `\x01CC${N}-12 `,
};

// PINS: the command's bytes come out exactly, wherever a read splits them.
for (const [name, body] of Object.entries(BODIES)) {
  test(`output is byte-exact with the marks split at every offset: ${name}`, () => {
    const wire = { stdout: `${body}${end(7)}`, stderr: `${START}${body}${end(7)}` };
    for (const stream of ['stdout', 'stderr']) {
      const other = stream === 'stdout' ? 'stderr' : 'stdout';
      for (let at = 0; at <= wire[stream].length; at++) {
        const r = feed({ [other]: [wire[other]], [stream]: [wire[stream].slice(0, at), wire[stream].slice(at)] });
        assert.equal(r[stream], body, `${stream} split at ${at}`);
        assert.equal(r.marks.code, 7, `${stream} split at ${at}`);
      }
      const r = feed({ [other]: [wire[other]], [stream]: [...wire[stream]] });
      assert.equal(r[stream], body, `${stream}, one byte at a time`);
      assert.equal(r.marks.code, 7);
    }
  });
}

// PINS: a background child's output after the command ended is not lost, and nothing
// in it is taken for a mark.
test('output after the end mark passes through untouched', () => {
  const late = `late ${end(9)}\x01CC`;
  const r = feed({ stdout: [`a${end(0)}${late}`, 'more'], stderr: [`${START}b${end(0)}`, late] });
  assert.equal(r.stdout, `a${late}more`);
  assert.equal(r.stderr, `b${late}`);
  assert.equal(r.marks.code, 0);
});

// PINS: bytes are held only while they may still become a mark.
test('output that cannot be a mark is forwarded at once', () => {
  const marks = new Completion(N);
  assert.equal(marks.push('stdout', bytes('prompt> ')).toString(), 'prompt> ');
  assert.equal(marks.push('stdout', bytes('x\x01C')).toString(), 'x');
  assert.equal(marks.push('stdout', bytes('!')).toString('latin1'), '\x01C!');
});

// PINS: one stream's end proves nothing about the other.
test('one end mark alone is not an end', () => {
  assert.equal(feed({ stdout: [end(0)], stderr: [START] }).marks.code, null);
  assert.equal(feed({ stdout: ['x'], stderr: [`${START}${end(0)}`] }).marks.code, null);
});

// PINS: a cut behind a mark's whole opening leaves no piece of it in the output. One
// ahead of that gives back what came, since it may be the command's own; so does a
// look-alike. None of them is an end.
test('what is held at the end is dropped only when it has a mark\'s whole opening', () => {
  const cut = (tail) => {
    const { stdout, marks } = feed({ stdout: [`x${tail}`], stderr: [`${START}${end(0)}`] });
    assert.equal(marks.code, null);
    return stdout;
  };
  for (const piece of ['', '-', '-1']) assert.equal(cut(`\x01CC${N}${piece}`), 'x', piece);
  for (let n = 1; n < `\x01CC${N}`.length; n++) {
    const prefix = `\x01CC${N}`.slice(0, n);
    assert.equal(cut(prefix), `x${prefix}`, 'a short true prefix');
  }
  assert.equal(cut('\x01CCabX'), 'x\x01CCabX', 'a look-alike');
});

// PINS: the client's and the login shell's own words never reach the command's stderr,
// and both ends of a long text are kept for the diagnosis.
test('stderr from before the start mark is kept apart, both its ends', () => {
  const r = feed({ stderr: ['mux_client: no\r\n', `Warning: x\n${START}mine${end(0)}`], stdout: [end(0)] });
  assert.equal(r.stderr, 'mine');
  assert.equal(r.marks.before, 'mux_client: no\r\nWarning: x\n');

  const { marks, stderr } = feed({ stderr: ['FIRST', ...Array(40).fill('.'.repeat(1000)), 'LAST'] });
  assert.equal(stderr, '');
  assert.equal(marks.started, false);
  assert.match(marks.before, /^FIRST[^]*LAST$/);
  assert.ok(marks.before.length < 10_000, 'bounded');
});

// ── the answer ─────────────────────────────────────────────────────────

const judge = ({ wire, ...over }) => {
  const marks = wire ? feed(wire).marks : null;
  return verdict({ marks, client: true, code: 0, signal: null, stdout: '', stderr: '', stderrTail: '', ...over });
};
const whole = (code) => ({ stdout: [end(code)], stderr: [`${START}${end(code)}`] });

// PINS: with both end marks the command's own code is the answer, whatever the client says.
test('the marks beat the client\'s exit status', () => {
  for (const own of [0, 1, 137, 255]) {
    for (const client of [{ code: 0 }, { code: 255 }, { code: null, signal: 'SIGKILL' }]) {
      assert.deepEqual(judge({ wire: whole(own), ...client }), { code: own, signal: null });
    }
  }
});

// PINS: a command that started and did not report is lost, never a code.
test('a start with no end is lost, whatever the client says', () => {
  for (const code of [0, 1, 137, 255]) {
    const r = judge({ wire: { stderr: [START], stdout: ['x'] }, code });
    assert.deepEqual([r.error.code, r.lost, r.error.exitCode], ['ETRANSPORT', true, null], `client ${code}`);
    assert.notEqual(r.error.reason, NOT_STARTED);
  }
});

// PINS: no start mark and nothing on stdout: it never ran, is not reaped, and the
// client's last line says why, with no errno word cc would read as a file's.
test('a command that never started quotes the client\'s last line', () => {
  for (const client of [{ code: 255 }, { code: 0 }, { code: null, signal: 'SIGTERM' }]) {
    const r = judge({ wire: { stderr: ['noise\r\nkex: ENOENT reset\r\n'] }, ...client });
    assert.deepEqual([r.error.code, r.lost, r.error.reason], ['ETRANSPORT', false, NOT_STARTED]);
    assert.match(r.error.message, /before the command started/);
    assert.match(r.error.message, /kex: enoent reset$/);
  }
  const shell = judge({ wire: { stderr: ['ParserError'] }, code: 1 });
  assert.deepEqual([shell.error.code, shell.lost, shell.error.reason, shell.error.exitCode], ['EUNKNOWN', false, NOT_STARTED, 1]);
});

// PINS: output without a start mark is not proof of "never started": a cut can take the
// mark, which travels on the other stream.
test('stdout without a start mark is lost when the client was cut off', () => {
  for (const client of [{ code: 255 }, { code: 0 }, { code: null, signal: 'SIGKILL' }]) {
    const r = judge({ wire: { stdout: ['partial'], stderr: ['Connection closed'] }, ...client });
    assert.deepEqual([r.error.code, r.lost, r.error.reason], ['ETRANSPORT', true, null]);
    assert.doesNotMatch(r.error.message, /started/);
  }
});

// PINS: the kind is told which side of the start its text is from.
test('the classifier is told whether the command started', () => {
  const seen = [];
  const classify = (res) => { seen.push(res); return { code: 'ENOREMOTE', message: 'named' }; };
  const before = judge({ wire: { stderr: ['refused'] }, code: 255, classify });
  assert.deepEqual([before.error.code, before.lost], ['ENOREMOTE', false]);
  judge({ wire: whole(127), classify, stderr: 'env: x' });
  judge({ code: 1, classify });
  assert.deepEqual(seen.map(s => [s.code, s.started, s.stderr]),
    [[255, false, 'refused'], [127, true, 'env: x'], [1, undefined, '']]);
});

// PINS: without marks, a client killed by somebody else is lost; a child that IS the
// command keeps its signal.
test('an unmarked child killed by a signal is lost only when it is a client', () => {
  assert.equal(judge({ code: null, signal: 'SIGKILL' }).lost, true);
  assert.deepEqual(judge({ code: null, signal: 'SIGKILL', client: false }), { code: 1, signal: 'SIGKILL' });
  assert.deepEqual(judge({ code: 255 }), { code: 255, signal: null });
});
