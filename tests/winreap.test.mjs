// THE KILL RELAY'S SCRIPT FOR A WINDOWS HOST, run by this machine's own bash over a folder
// that stands in for `/proc`: an entry there names one of the test's own children, or a
// process that cannot be read. What only a real Windows host can show is in
// tests/ssh-windows-live.test.mjs.
//
// ONLY A CHILD OF THE TEST'S EVER GETS AN ENTRY THAT HOLDS THE TOKEN, because the script
// signals the pid an entry is named after.
//
// Every test names the invariant it pins.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, promises as fs, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOKEN_VAR } from '../src/launcher/kinds/reapscript.mjs';
import { buildWindowsReapScript, readWindowsReap } from '../src/launcher/kinds/winreap.mjs';
import { settle } from './dockerFixture.mjs';
import { safeKill } from './helpers.mjs';

// Gone, or a zombie its parent has yet to collect.
const dead = (pid) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'latin1');
    return stat[stat.lastIndexOf(')') + 2] === 'Z';
  } catch { return true; }
};
const sessionOf = (pid) => {
  const stat = readFileSync(`/proc/${pid}/stat`, 'latin1');
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[3]);
};
const TICKS = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }));
const uptimeMs = () => Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * 1000;

async function rig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-winreap-'));
  const proc = path.join(dir, 'proc');
  await fs.mkdir(proc);
  const token = randomBytes(12).toString('hex');
  const children = [];
  t.after(async () => {
    for (const c of children) c.kill('SIGKILL');
    await fs.rm(dir, { recursive: true, force: true });
  });
  const entry = async (pid) => { await fs.mkdir(path.join(proc, String(pid))); return path.join(proc, String(pid)); };
  const list = async (pid, env) => {
    const at = await entry(pid);
    await fs.writeFile(path.join(at, 'environ'), env.map(e => `${e}\0`).join(''));
    await fs.symlink(`/proc/${pid}/stat`, path.join(at, 'stat'));
  };
  return {
    dir, proc, token,
    at: (name) => path.join(dir, name),
    /** Lists the process `pid` with the environment `env` and its own `stat`. */
    list,
    /** A child of the test's, listed the same way. */
    async child(env, { script = 'exec sleep 60', ...opts } = {}) {
      const c = spawn('/bin/sh', ['-c', script, 'sh', dir], { stdio: 'ignore', ...opts });
      children.push(c);
      await list(c.pid, env);
      return c.pid;
    },
    /** A process whose environment cannot be read, `ageMs` old. Its number is no pid of ours. */
    async stuck(n, ageMs, { stat = true } = {}) {
      const at = await entry(n);
      execFileSync('mkfifo', [path.join(at, 'environ')]);
      if (!stat) { execFileSync('mkfifo', [path.join(at, 'stat')]); return; }
      const start = Math.round((uptimeMs() - ageMs) * TICKS / 1000);
      await fs.writeFile(path.join(at, 'stat'), `${n} (a) b) S 1 1 1 0 -1 0 1 1 0 0 1 1 1 1 20 0 0 0 ${start} 1 1 1\n`);
    },
    async run(handle = {}, { ageMs = 10_000, env = {} } = {}) {
      const script = buildWindowsReapScript({ token, ...handle }, { ageMs, proc });
      const c = spawn('/bin/bash', ['-c', script], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...env } });
      let stdout = '';
      c.stdout.on('data', b => { stdout += b; });
      const code = await new Promise(r => c.on('close', r));
      return { code, stdout, answer: readWindowsReap(stdout) };
    },
    /** Processes that still hold something of the stand-in open or on their command line. */
    readers: () => readdirSync('/proc').filter(p => /^\d+$/.test(p)).filter((p) => {
      try { return !dead(p) && readFileSync(`/proc/${p}/cmdline`, 'latin1').includes(`proc=${proc}`); } catch { return false; }
    }),
  };
}

// PINS that the token alone decides, and exactly: anywhere in the environment, and no
// longer or shorter one, nor the same text under another name.
test('it ends the processes that carry the token, and no other', async (t) => {
  const r = await rig(t);
  const its = `${TOKEN_VAR}=${r.token}`;
  const mine = await Promise.all([[its], [its, 'A=1'], ['A=1', 'B=x y\nz', its]].map(env => r.child(env)));
  const others = await Promise.all([
    ['A=1'], [`X${its}`], [`${its}0`], [its.slice(0, -1)], [`A=${its}`], [`${TOKEN_VAR}=${'0'.repeat(24)}`],
  ].map(env => r.child(env)));
  const { code, answer } = await r.run();
  assert.deepEqual([code, answer], [0, { ended: mine.length, doubt: null }]);
  assert.ok(await settle(() => mine.every(dead), 5_000));
  assert.deepEqual(others.filter(dead), []);
});

// PINS that a process which cannot be read stops neither the script nor the kill of those
// listed after it, and that nothing of the script is left waiting on it.
test('a process that cannot be read is stepped over, and no reader stays behind', async (t) => {
  const r = await rig(t);
  await r.stuck(1, 3_600_000);
  const mine = await r.child([`${TOKEN_VAR}=${r.token}`]);
  const { answer } = await r.run();
  assert.equal(answer.ended, 1);
  assert.ok(await settle(() => dead(mine), 5_000));
  assert.ok(await settle(() => r.readers().length === 0, 5_000), `${r.readers()}`);
});

// PINS what an unreadable process means: a possible survivor if it started after the
// command, or if nobody can tell, and nothing at all if it was there before.
test('an unreadable process is in doubt only if it can be the command\'s', async (t) => {
  await Promise.all([
    ['older', 3_600_000, {}, false], ['younger', 2_000, {}, true], ['of an age that cannot be read', 0, { stat: false }, true],
  ].map(async ([name, age, opts, doubted]) => {
    const r = await rig(t);
    await r.stuck(4321, age, opts);
    await r.child(['A=1']);
    const { answer } = await r.run({}, { ageMs: 60_000 });
    assert.equal(answer.doubt !== null, doubted, name);
    if (doubted) assert.match(answer.doubt, /4321/, 'and it is named');
  }));
});

// PINS the way out when many cannot be read: it ends in bounded time, and says that it did
// not look at the rest.
test('after three unreadable processes it gives up on the rest and says so', async (t) => {
  const r = await rig(t);
  for (const n of [1, 2, 3, 4]) await r.stuck(n, 3_600_000);
  const u = await rig(t);
  await fs.mkdir(path.join(u.proc, '0'));
  await fs.writeFile(path.join(u.proc, '0', 'environ'), 'A=1\0');
  for (const n of [1, 2, 3, 4]) await u.stuck(n, 3_600_000);
  const [none, some] = await Promise.all([r.run(), u.run()]);
  assert.deepEqual([none.code, none.answer], [3, null], 'nothing was read');
  assert.match(some.answer.doubt, /1 more processes were not checked/);
});

// PINS a closed terminal's order and scope: its session is hung up first, what ignores that
// is killed, and what stays is a process that left the session, and one in it without the token.
test('a session is hung up before it is killed, and one that left it or has no token is spared', async (t) => {
  const r = await rig(t);
  const its = [`${TOKEN_VAR}=${r.token}`];
  const lead = await r.child(its, {
    detached: true, script: 'sleep 60 & echo $! > "$1/mate"; trap \': > "$1/hung"\' HUP; : > "$1/up"; while :; do sleep 0.05; done',
  });
  const left = await r.child(its, { detached: true });
  assert.ok(await settle(() => existsSync(r.at('up')), 5_000));
  const mate = Number(readFileSync(r.at('mate'), 'utf8'));
  t.after(() => safeKill(mate));
  assert.equal(sessionOf(mate), lead, 'it is in the session');
  await r.list(mate, ['A=1']);
  const { answer } = await r.run({ sid: String(lead) });
  assert.deepEqual(answer, { ended: 1, doubt: null });
  assert.ok(existsSync(r.at('hung')), 'it was hung up');
  assert.ok(await settle(() => dead(lead), 5_000), 'and killed');
  assert.equal(dead(left), false);
  assert.equal(dead(mate), false, 'without the token it is not the command\'s');
  assert.deepEqual((await r.run({ sid: '999999999' })).answer, { ended: 0, doubt: null }, 'a session that has ended is not blindness');
  assert.throws(() => buildWindowsReapScript({ token: r.token, sid: '1; x' }, { ageMs: 0 }), /session id/);
});

// ── the second look ──────────────────────────────────────────────────

// This machine's bash told that it is Git Bash, with `script` as its PowerShell, or none.
async function windowsRig(t, script) {
  const r = await rig(t);
  const bin = r.at('System32/WindowsPowerShell/v1.0');
  await fs.mkdir(bin, { recursive: true });
  if (script !== null) {
    await fs.writeFile(path.join(bin, 'powershell.exe'), `#!/bin/sh\necho $$ > ${r.at('asked')}\n${script(r)}\n`, { mode: 0o755 });
  }
  await r.child(['A=1']);
  const env = { OSTYPE: 'cygwin', SYSTEMROOT: r.dir };
  return {
    ...r,
    asked: () => existsSync(r.at('asked')),
    /** The pid its PowerShell ran as, and keeps through an `exec`. */
    powershell: () => Number(readFileSync(r.at('asked'), 'utf8')),
    look: (handle = { anyProgram: true }, over = {}) => r.run(handle, { env: { ...env, ...over } }),
  };
}

// PINS what each answer of the second look becomes: what it ended is counted, what it could
// not end is said, and no answer it can be trusted on is never "nothing was there". And that
// no PowerShell outlives it, least of all one that never answers.
test('the second look: every way it can answer, or not', async (t) => {
  await Promise.all([
    ['ended two', () => 'printf "CCNATIVE 2 0\\r\\n"', 2, null],
    ['found none', () => 'echo "CCNATIVE 0 0"', 0, null],
    ['could not end one', () => 'echo "CCNATIVE 1 1"', 1, /1 native Windows programs could not be ended/],
    ['is not there', null, 0, /could not be looked for/],
    ['is not allowed to compile', () => 'echo "Add-Type : Cannot add type" >&2; exit 1', 0, /could not be looked for/],
    ['answers something else', () => 'echo "CCNATIVE x"', 0, /could not be looked for/],
    ['never answers', () => 'exec sleep 30', 0, /could not be looked for/],
  ].map(async ([name, script, ended, doubt]) => {
    const r = await windowsRig(t, script);
    const { answer } = await r.look();
    assert.equal(answer?.ended, ended, name);
    if (doubt) assert.match(answer.doubt ?? '', doubt, name);
    else assert.equal(answer.doubt, null, name);
    assert.ok(await settle(() => r.readers().length === 0, 5_000), name);
    if (script === null) return;
    assert.ok(r.powershell() > 1, name);
    assert.ok(await settle(() => dead(r.powershell()), 5_000), `${name}: its PowerShell is gone`);
  }));
});

// PINS who pays for it: a caller's own command on Git Bash, and nobody else.
test('the second look is taken only for a command that can start any program, on Git Bash', async (t) => {
  for (const [handle, over, asked] of [
    [{ anyProgram: true }, {}, true], [{}, {}, false], [{ anyProgram: true }, { OSTYPE: 'linux-gnu' }, false],
  ]) {
    const r = await windowsRig(t, () => 'echo "CCNATIVE 0 0"');
    assert.deepEqual((await r.look(handle, over)).answer, { ended: 0, doubt: null });
    assert.equal(r.asked(), asked, JSON.stringify([handle, over]));
  }
});

// PINS that a shell which a native program started after the first look is still ended.
test('when the second look ended something, the first is taken once more', async (t) => {
  for (const [ended, gone] of [[1, true], [0, false]]) {
    const r = await windowsRig(t, (x) => `mv ${x.at('late')}/* ${x.proc}/; echo "CCNATIVE ${ended} 0"`);
    const late = await r.child([`${TOKEN_VAR}=${r.token}`]);
    await fs.mkdir(r.at('late'));
    await fs.rename(path.join(r.proc, String(late)), path.join(r.at('late'), String(late)));
    assert.equal((await r.look()).answer.ended, gone ? 2 : 0);
    if (gone) assert.ok(await settle(() => dead(late), 5_000));
    else assert.equal(dead(late), false);
  }
});

// PINS that seeing nothing is never reported as having nothing to end.
test('no readable environment at all is blind, exit 3', async (t) => {
  const r = await rig(t);
  await fs.mkdir(path.join(r.proc, '77'));
  assert.deepEqual(await r.run(), { code: 3, stdout: 'CCREAP blind\n', answer: null });
});

// PINS that only a whole answer counts.
test('a cut answer is none', () => {
  for (const s of ['', 'CCREAP ok 1', 'CCREAP ok 1 2', 'CCREAP partial 1 2 unread=4', 'CCREAP blind\n', 'noise\nCCREAP ok 1 2\n']) {
    assert.equal(readWindowsReap(s), null, JSON.stringify(s));
  }
});
