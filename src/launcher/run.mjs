// Run ONE script on a target and collect its result. The single implementation
// behind both surfaces that need it — the launcher's file operations
// (src/launcher/fileops.mjs) and the backend's tooling-baseline probe
// (src/baseline.mjs) — so the two can never disagree about how a command
// reaches a remote.
//
// NOT the `shell` exec form. cc's `shell` form is defined as a LOGIN shell
// (`bash -lc`, systems-protocol.md §5), which sources profile files whose
// output would arrive before the script's own — and our readers parse the first
// line. `/bin/sh -c` through the argv form keeps the channel clean.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { ProtocolError } from './protocol.mjs';

const PLACEHOLDER_CWD = '/';

// A POSIX shell reports a child killed by signal n as 128+n.
export const SIGNAL_EXIT_BASE = 128;

const connectionLost = () => new ProtocolError('ETRANSPORT',
  'the connection to the target ended before the command reported how it ended; it may have run in part');

// Bytes of each stream shown to a kind's `classifyFailure`. Same bound
// session.mjs uses, for the same reason.
const CLASSIFY_HEAD_BYTES = 512;

/**
 * THE TRANSPORT'S OWN FAILURE, not the script's — read once, so the two paths
 * below cannot answer differently. A stopped or missing container is a non-zero
 * exit of the docker CLI carrying a daemon message; the script never ran at all,
 * so reporting it as the script's result would surface a bare EUNKNOWN with a
 * parse failure behind it. A null verdict (the common case, and every kind
 * without the hook) resolves as before.
 */
function settleResult(transport, config, { code, stdout, stderr }, resolve, reject) {
  const verdict = code !== 0
    ? transport.classifyFailure?.(config ?? {}, {
        // A bounded HEAD, matching session.mjs: the transport diagnostics this
        // reads are one short line, and a failed multi-megabyte read must not be
        // re-materialised as a string to look at its first 60 bytes.
        code: code ?? 1,
        stdout: stdout.subarray(0, CLASSIFY_HEAD_BYTES).toString('utf8'),
        stderr: stderr.slice(0, CLASSIFY_HEAD_BYTES),
        stderrTail: stderr.slice(-CLASSIFY_HEAD_BYTES),
      })
    : null;
  if (verdict) {
    reject(new ProtocolError(verdict.code, verdict.message, {
      exitCode: code ?? 1, stderr: verdict.stderr ?? stderr, reason: verdict.reason ?? null,
    }));
    return;
  }
  resolve({ code: code ?? 1, stdout, stderr });
}

/**
 * @param {import('./kinds/index.mjs').Transport} transport
 * @param {object} config      the remote's kind-specific config
 * @param {string|null} remoteId
 * @param {{token?:string|null, onSpawn?:Function|null,
 *          channels?:import('./channel.mjs').ChannelPool|null, maxChannels?:unknown,
 *          onLost?:Function|null, loginShell?:string}} opts
 *   `channels` is the held-open channel pool, when the launcher has one. It is
 *   consulted FIRST: an op it carries may wait briefly in its bucket's queue for
 *   a free channel (a wait that expires rejects `ETIMEDOUT` and the op never
 *   ran), and an op it RELEASES (`null`, at once or after queueing) takes the
 *   spawn below, whose failure the transport classifies. The backend's baseline
 *   probe (src/baseline.mjs) passes none: it is a one-off call with no shutdown
 *   path to close a channel on. `maxChannels` is the remote's raw channel cap,
 *   forwarded to the pool, which sanitises it, as is `onLost` (channel.mjs →
 *   `tryRun`). `loginShell` is the remote's stored fact, for `spawnPlan` and
 *   `channelPlan`; one on the request beats it.
 * @returns {(req:{script:string, stdinData?:Buffer|null, signal?:AbortSignal|null, loginShell?:string, short?:object|null})
 *            => Promise<{code:number, stdout:Buffer, stderr:string, short?:true}>}
 *
 * `short` is a short form of `script` (fallback.mjs), as the op `tryRun` is to carry
 * instead of `script` and `stdinData`. Only a channel carries it: an op the pool does
 * not take, or releases, runs `script`. `short: true` on the result says it is the
 * short form's.
 *
 * `signal` is how `close` reaches a derived operation. §5 says close means "cc
 * has stopped listening: kill the command (hard)", and cc's readFile/writeFile
 * backstop works BY sending close — so without a kill handle here that
 * instruction would be the one this launcher ignores, leaving a far-side
 * process nobody reaps.
 */
export function makeRunner(transport, config, remoteId = null, {
  token = null, onSpawn = null, channels = null, maxChannels = undefined, onLost = null,
  loginShell: stored = undefined,
} = {}) {
  return ({ script, stdinData = null, signal = null, loginShell = stored, short = null }) => {
    if (signal?.aborted) return Promise.reject(new Error('operation was closed by the client'));
    // ONE TOKEN PER CALL, minted here so BOTH paths reap by the same handle: on
    // the channel it becomes the far-side command's environment prefix, on the
    // spawn path the kind puts it there itself.
    const tok = token ?? randomBytes(12).toString('hex');
    const viaChannel = channels?.tryRun({
      config, remoteId, ...(short ?? { script, stdinData }), token: tok, signal, maxChannels, onLost, loginShell,
    });
    if (viaChannel) {
      return viaChannel.then((res) => {
        if (res === null) {
          if (signal?.aborted) throw new Error('operation was closed by the client');
          return spawnOne(transport, config, remoteId, tok, onSpawn, { script, stdinData, signal, loginShell });
        }
        const answer = short ? { ...res, short: true } : res;
        // A short form's own status, which says nothing of the transport.
        if (short && res.code < SIGNAL_EXIT_BASE) return answer;
        return new Promise((resolve, reject) => {
          settleResult(transport, config, res, () => resolve(answer), reject);
        });
      });
    }
    return spawnOne(transport, config, remoteId, tok, onSpawn, { script, stdinData, signal, loginShell });
  };
}

/** What a plan's child needs as stdin: a head needs a pipe whatever the command gets. */
export const stdinFor = (plan, stdinMode) => (plan.stdinHead ? 'pipe' : stdinMode);

/**
 * Write a child's stdin: a plan's `stdinHead`, then the payload, then the end
 * unless the pipe is to stay open. A far side that exits before draining it is
 * not our error to report: the exit code and stderr already say what happened.
 */
export function feedStdin(child, { head = null, data = null, end }) {
  if (!child.stdin) return;
  child.stdin.on('error', () => {});
  if (head) child.stdin.write(head);
  if (data) child.stdin.write(data);
  if (end) child.stdin.end();
}

function spawnOne(transport, config, remoteId, tok, onSpawn, { script, stdinData, signal, loginShell }) {
  return new Promise((resolve, reject) => {
    const req = {
      argv: ['/bin/sh', '-c', script],
      shell: null,
      cwd: PLACEHOLDER_CWD,
      env: null,
      stdinMode: stdinData ? 'pipe' : 'ignore',
      remoteId,
      token: tok,
      loginShell,
    };
    let plan;
    try { plan = transport.spawnPlan(config ?? {}, req); }
    catch (e) { reject(e); return; }

    let child;
    try {
      child = spawn(plan.file, plan.args, {
        cwd: plan.cwd,
        env: plan.env ?? undefined,
        stdio: [stdinFor(plan, req.stdinMode), 'pipe', 'pipe'],
        // DETACHED, so the child LEADS ITS OWN PROCESS GROUP — and we kill that
        // group by hand rather than using node's `signal` option.
        //
        // node's `signal` kills only the direct pid. The read script's payload
        // stage is a PIPELINE (`{ tail …; } | head | base64`) whose members are
        // processes BELOW the shell: killing `sh` alone reparents them to PID 1
        // still blocked on the far side, forever. Measured — before this, a
        // full `npm test` left two live quartets behind.
        detached: true,
      });
    } catch (e) { reject(e); return; }
    onSpawn?.(child);

    // The whole group, because that is the point of `detached` above.
    const killGroup = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    // Rejects AT THE ABORT, not at `close`, which may not fire until the far-side
    // command ends (an ssh master holds a copy of its client's stderr).
    const onAbort = () => {
      killGroup();
      reject(new Error('operation was closed by the client'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const settle = (fn) => (...args) => {
      signal?.removeEventListener('abort', onAbort);
      fn(...args);
    };

    const out = [];
    const err = [];
    child.stdout?.on('data', b => out.push(b));
    child.stderr?.on('data', b => err.push(b));
    child.on('error', settle(reject));
    child.on('close', settle((code, killedBy) => {
      if (signal?.aborted) { reject(new Error('operation was closed by the client')); return; }
      // Only our abort signals this child, so somebody else ended it and nobody
      // knows how far the script got.
      if (killedBy) { reject(connectionLost()); return; }
      // The SAME funnel the channel path resolves through, so a stopped
      // container reads identically whichever path the op took.
      settleResult(transport, config, {
        code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8'),
      }, resolve, reject);
    }));
    feedStdin(child, { head: plan.stdinHead, data: stdinData, end: true });
  });
}
