// ONE COMMAND ON A TARGET, as a process of its own: from its request to its end. The
// launcher's session runs every `exec` frame that is no file operation this way, and
// `makeRunner` the backend's tooling-baseline probe (src/baseline.mjs), a one-off call from
// a process with no pool to hold a shell in. File operations go through pool.mjs.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Completion, verdict } from './completion.mjs';
import { makeNonce } from './fileops.mjs';
import { ProtocolError, classifySpawnError } from './protocol.mjs';

const PLACEHOLDER_CWD = '/';

// How much of each stream is kept for `classifyFailure`. The transport's own diagnostics
// are one short line, arriving before anything else, or last from a transport that can
// fail MID-COMMAND (`agent`), which is why stderr also keeps a tail.
const HEAD_BYTES = 512;

/**
 * Start one command, and say how it ended.
 *
 * @param {import('./kinds/index.mjs').Transport} transport
 * @param {object} config  the remote's kind-specific config
 * @param {import('./kinds/index.mjs').ExecRequest} req
 * @param {(stream:'stdout'|'stderr', bytes:Buffer) => void} onOutput
 *   the command's own output, also what still comes after `ended`
 * @returns {{ended:Promise<{code:number, signal:string|null}|{error:Error, lost:boolean}>,
 *            stop:(signal:string, o?:{group?:boolean}) => void, abandon:() => void,
 *            detached:boolean, pid:number|null}}
 *   `ended` never rejects: a command that could not be spawned is an `error` too. `stop`
 *   signals the child, with its group for `group` where it leads one (`detached`); the end
 *   is then ours and no failure of the transport. `abandon` ends it when something still
 *   holds its output
 */
export function startCommand(transport, config, req, onOutput) {
  const failed = (e) => ({ error: new ProtocolError(classifySpawnError(e), e instanceof Error ? e.message : String(e)), lost: false });
  let plan;
  let child;
  try {
    plan = transport.spawnPlan(config, req);
    child = spawn(plan.file, plan.args, {
      cwd: plan.cwd,
      env: plan.env ?? undefined,
      detached: plan.detached === true,
      // A head needs a pipe whatever the command itself gets.
      stdio: [plan.stdinHead ? 'pipe' : req.stdinMode, 'pipe', 'pipe'],
    });
  } catch (e) {
    // `spawn` throws for an invalid argument, such as a NUL in an argv entry.
    return { ended: Promise.resolve(failed(e)), stop() {}, abandon() {}, detached: false, pid: null };
  }

  const marks = plan.marked ? new Completion(req.nonce) : null;
  const heads = { stdout: '', stderr: '' };
  let stderrTail = '';
  const output = (stream, b) => {
    if (b.length === 0) return;
    const text = b.toString('utf8');
    if (heads[stream].length < HEAD_BYTES) heads[stream] = (heads[stream] + text).slice(0, HEAD_BYTES);
    if (stream === 'stderr') stderrTail = (stderrTail + text).slice(-HEAD_BYTES);
    onOutput(stream, b);
  };

  let stopped = false;
  let settle;
  const ended = new Promise((resolve) => {
    settle = (code, signal) => {
      if (marks) for (const stream of ['stdout', 'stderr']) output(stream, marks.flush(stream));
      // One we stopped is not read as a failure of the transport: it could only be mislabelled.
      resolve(stopped ? { code: code ?? 1, signal } : verdict({
        marks,
        client: plan.client === true,
        classify: (res) => transport.classifyFailure?.(config, res),
        code,
        signal,
        ...heads,
        stderrTail,
      }));
    };
    child.on('error', (e) => resolve(failed(e)));
    child.on('close', settle);
  });
  for (const stream of ['stdout', 'stderr']) {
    child[stream]?.on('data', (b) => output(stream, marks ? marks.push(stream, b) : b));
  }

  if (plan.stdinHead) {
    // A far side that exits before draining it is not our error to report: its exit code
    // and stderr already say what happened.
    child.stdin.on('error', () => {});
    child.stdin.write(plan.stdinHead);
    if (req.stdinMode === 'ignore') child.stdin.end();
  }

  return {
    ended,
    stop(signal, { group = false } = {}) {
      stopped = true;
      try {
        if (group && plan.detached && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch { /* already gone */ }
    },
    abandon: () => settle(child.exitCode, child.signalCode),
    detached: plan.detached === true,
    pid: child.pid ?? null,
  };
}

/**
 * NOT the `shell` exec form. cc's `shell` form is defined as a LOGIN shell
 * (`bash -lc`, systems-protocol.md §5), which sources profile files whose
 * output would arrive before the script's own. `/bin/sh -c` through the argv form
 * keeps the output clean.
 *
 * @param {import('./kinds/index.mjs').Transport} transport
 * @param {object} config      the remote's kind-specific config
 * @param {string|null} remoteId
 * @returns {(req:{script:string, loginShell?:import('./kinds/index.mjs').LoginShell})
 *            => Promise<{code:number, stdout:Buffer, stderr:string}>}
 *   rejects when the script did not run to its end: with the transport's own failure
 *   (`classifyFailure`), or as a lost connection
 */
export function makeRunner(transport, config, remoteId = null) {
  return async ({ script, loginShell }) => {
    const got = { stdout: [], stderr: [] };
    const { ended } = startCommand(transport, config ?? {}, {
      argv: ['/bin/sh', '-c', script],
      shell: null,
      cwd: PLACEHOLDER_CWD,
      env: null,
      stdinMode: 'ignore',
      remoteId,
      token: randomBytes(12).toString('hex'),
      nonce: makeNonce(),
      loginShell,
    }, (stream, b) => got[stream].push(b));
    const { code, signal, error } = await ended;
    const stderr = Buffer.concat(got.stderr).toString('utf8');
    if (error) throw Object.assign(error, { stderr: error.stderr ?? stderr });
    // Nothing here signals it, so somebody else did and nobody knows how far it got.
    if (signal) throw new ProtocolError('ETRANSPORT', `the script was ended by ${signal}`, { stderr });
    return { code, stdout: Buffer.concat(got.stdout), stderr };
  };
}
