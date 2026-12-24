// Run ONE script on a target as a process of its own, for the backend's tooling-baseline
// probe (src/baseline.mjs): a one-off call, from a process with no pool to hold a shell
// in. The launcher's file operations go through pool.mjs.
//
// NOT the `shell` exec form. cc's `shell` form is defined as a LOGIN shell
// (`bash -lc`, systems-protocol.md §5), which sources profile files whose
// output would arrive before the script's own. `/bin/sh -c` through the argv form
// keeps the output clean.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Completion, verdict } from './completion.mjs';
import { makeNonce } from './fileops.mjs';

const PLACEHOLDER_CWD = '/';

// Bytes of each stream shown to a kind's `classifyFailure`. Same bound
// session.mjs uses, for the same reason.
const CLASSIFY_HEAD_BYTES = 512;

/** What a plan's child needs as stdin: a head needs a pipe whatever the command gets. */
export const stdinFor = (plan, stdinMode) => (plan.stdinHead ? 'pipe' : stdinMode);

/**
 * Write a plan's `stdinHead` to its child, then the end unless the pipe is to stay open. A
 * far side that exits before draining it is not our error to report: the exit code and
 * stderr already say what happened.
 */
export function feedHead(child, plan, { end }) {
  if (!plan.stdinHead) return;
  child.stdin.on('error', () => {});
  child.stdin.write(plan.stdinHead);
  if (end) child.stdin.end();
}

/**
 * @param {import('./kinds/index.mjs').Transport} transport
 * @param {object} config      the remote's kind-specific config
 * @param {string|null} remoteId
 * @returns {(req:{script:string, loginShell?:import('./kinds/index.mjs').LoginShell})
 *            => Promise<{code:number, stdout:Buffer, stderr:string}>}
 *   rejects when the script did not run to its end: with the transport's own failure
 *   (`classifyFailure`), or as a lost connection
 */
export function makeRunner(transport, config, remoteId = null) {
  return ({ script, loginShell }) => new Promise((resolve, reject) => {
    const req = {
      argv: ['/bin/sh', '-c', script],
      shell: null,
      cwd: PLACEHOLDER_CWD,
      env: null,
      stdinMode: 'ignore',
      remoteId,
      token: randomBytes(12).toString('hex'),
      nonce: makeNonce(),
      loginShell,
    };
    const plan = transport.spawnPlan(config ?? {}, req);
    const child = spawn(plan.file, plan.args, {
      cwd: plan.cwd,
      env: plan.env ?? undefined,
      stdio: [stdinFor(plan, req.stdinMode), 'pipe', 'pipe'],
    });
    const marks = plan.marked ? new Completion(req.nonce) : null;
    const got = { stdout: [], stderr: [] };
    for (const stream of ['stdout', 'stderr']) {
      child[stream].on('data', b => got[stream].push(marks ? marks.push(stream, b) : b));
    }
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (marks) for (const stream of ['stdout', 'stderr']) got[stream].push(marks.flush(stream));
      const stdout = Buffer.concat(got.stdout);
      const stderr = Buffer.concat(got.stderr).toString('utf8');
      const end = verdict({
        marks,
        // For every kind: nothing here signals this child, so somebody else ended it and
        // nobody knows how far the script got.
        client: true,
        classify: (res) => transport.classifyFailure?.(config ?? {}, res),
        code,
        signal,
        stdout: stdout.subarray(0, CLASSIFY_HEAD_BYTES).toString('utf8'),
        stderr: stderr.slice(0, CLASSIFY_HEAD_BYTES),
        stderrTail: stderr.slice(-CLASSIFY_HEAD_BYTES),
      });
      if (!end.error) { resolve({ code: end.code, stdout, stderr }); return; }
      end.error.stderr ??= stderr;
      reject(end.error);
    });
    feedHead(child, plan, { end: true });
  });
}
