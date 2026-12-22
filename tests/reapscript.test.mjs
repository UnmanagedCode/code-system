// PINS the SESSION-SCOPED reap a closed terminal is relayed with: cc's §5 close
// contract is "hang the terminal up (SIGHUP to its session), then SIGKILL what is
// left … A job that left the session (`setsid`) survives". Run against THIS
// machine's own /proc, which is exactly what the script reads on a far side.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { REAP_TAG, TOKEN_VAR, buildReapScript, buildSessionReapScript, reapedCount } from '../src/launcher/kinds/reapscript.mjs';
import { settle } from './dockerFixture.mjs';
import { safeKill } from './helpers.mjs';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const state = (pid) => { try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0]; } catch { return null; } };
const gone = (pid) => !alive(pid) || state(pid) === 'Z';

// A session leader (node's `detached` is setsid) carrying the token, with a
// background job in its session and a `setsid` job outside it — both inheriting
// the token. Prints the three pids.
function session(token) {
  const child = spawn('/bin/sh', ['-c',
    'sleep 1000 & echo BG=$!; setsid sleep 1000 & echo SS=$!; echo LEAD=$$; wait'], {
    detached: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, [TOKEN_VAR]: token },
  });
  let out = '';
  child.stdout.on('data', (b) => { out += b; });
  return {
    child,
    pids: () => settle(() => /LEAD=\d+/.test(out), 5_000).then(() => ({
      bg: Number(/BG=(\d+)/.exec(out)[1]), ss: Number(/SS=(\d+)/.exec(out)[1]), lead: Number(/LEAD=(\d+)/.exec(out)[1]),
    })),
  };
}

test('the session reap kills the token holders in the session and spares one that called setsid', async (t) => {
  const token = randomBytes(12).toString('hex');
  const s = session(token);
  const { bg, ss, lead } = await s.pids();
  t.after(() => { for (const p of [bg, ss, lead]) safeKill(p); });
  // The negative control: everything is alive before the reap.
  assert.ok(alive(bg) && alive(ss) && alive(lead), 'all three run before the reap');

  const r = spawnSync('/bin/sh', ['-c', buildSessionReapScript(token, lead)], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^${REAP_TAG} ok \\d+ \\d+\\n$`));
  assert.ok(await settle(() => gone(lead) && gone(bg), 3_000), 'the session leader and its background job are gone');
  assert.ok(alive(ss) && state(ss) !== 'Z', 'the job that left the session survives');
});

test('the session reap ignores a token holder in that session it was not asked about, and a session without the token', async (t) => {
  const mine = randomBytes(12).toString('hex');
  const other = randomBytes(12).toString('hex');
  const a = session(mine);
  const b = session(other);
  const pa = await a.pids();
  const pb = await b.pids();
  t.after(() => { for (const p of [...Object.values(pa), ...Object.values(pb)]) safeKill(p); });
  // `mine`'s token, but the OTHER session's sid: nothing carries both.
  const r = spawnSync('/bin/sh', ['-c', buildSessionReapScript(mine, pb.lead)], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  for (const p of [...Object.values(pa), ...Object.values(pb)]) assert.ok(alive(p) && state(p) !== 'Z', `${p} survives`);
});

test('the session reap answers blind, exit 3, when it can read no environ at all', () => {
  // No `tr` on the PATH is the measured way the scan goes blind.
  const r = spawnSync('/bin/sh', ['-c', buildSessionReapScript('t'.repeat(24), 1)],
    { encoding: 'utf8', env: { PATH: '/nonexistent' } });
  assert.equal(r.status, 3);
  assert.equal(r.stdout, `${REAP_TAG} blind\n`);
});

// PINS: only a whole success line counts as an answer, and its first number is how many
// processes were ended. A cut or blind answer proves nothing, which is not "none".
test('reapedCount reads a whole success line and nothing else', () => {
  for (const [stdout, want] of [
    [`${REAP_TAG} ok 0 7\n`, 0], [`${REAP_TAG} ok 12 40\n`, 12],
    [`${REAP_TAG} ok 1`, null], [`${REAP_TAG} ok 1 4`, null], [`${REAP_TAG} blind\n`, null], ['', null], [`x${REAP_TAG} ok 1 4\n`, null],
  ]) assert.equal(reapedCount(stdout), want, JSON.stringify(stdout));
});

// PINS the exact bytes a Linux ssh host, a container and an agent are sent.
test('the scripts every other target gets do not change by accident', () => {
  const sum = (s) => createHash('sha256').update(s).digest('hex');
  assert.equal(sum(buildReapScript('0123456789abcdef01234567')), '06beb849a8828ae108b4bc9d092e16bf4d48577c7af798f8a9e83b942ce44b68');
  assert.equal(sum(buildSessionReapScript('0123456789abcdef01234567', '42')), '75b9df775f81a327337fa923d3edf4582ea21f4e20d0beba7716b812152ff896');
});
