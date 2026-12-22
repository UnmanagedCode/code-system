// Shared test fixtures. Nothing here touches docker, ssh or the network, and
// every store is a fresh mkdtemp so tests pass in any order.

import { Completion } from '../src/launcher/completion.mjs';
import { spawn } from 'node:child_process';
import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createApi } from '../src/api.mjs';
import { createApp } from '../src/http.mjs';
import { NdjsonDecoder, encodeFrame } from '../src/launcher/protocol.mjs';
import { SCHEMA } from '../src/store.mjs';

export const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const LAUNCHER = path.join(REPO, 'src', 'launcher', 'main.mjs');
export const FAKE_TRANSPORT = path.join(REPO, 'tests', 'fakeTransport.mjs');

// The Content-Security-Policy every backend response must carry, PINNED AS A
// LITERAL and deliberately not imported from src/http.mjs: a header compared
// with the constant it was set from proves nothing about what the policy says.
// plugin-ui.md Part 2's minimum, plus `style-src 'unsafe-inline'` for Radix
// Dialog's injected <style>.
export const PINNED_CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self';"
  + " connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'";

/**
 * SIGNAL A PID THAT CAME FROM DATA — a pid file, a command's output, a frame —
 * only if it cannot be one that takes the machine down: never pid 0/1 (or a
 * negative pgid of them, `kill(-1)` being every process this user owns), never
 * this test process or any of its ancestors (the test runner, cc), and, when
 * `expect` is given, only a process whose command line contains it. Answers
 * whether it signalled. A pid this code spawned itself needs none of this.
 * @param {number} target  a pid, or a negative pgid
 * @param {string} [sig]
 * @param {{expect?:string}} [o]
 */
export function safeKill(target, sig = 'SIGKILL', { expect } = {}) {
  const pid = Math.abs(Number(target));
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  const lineage = new Set([process.pid]);
  for (let p = process.pid, i = 0; i < 64 && p > 1; i++) {
    try {
      const st = readFileSync(`/proc/${p}/stat`, 'latin1');
      p = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
    } catch { break; }
    lineage.add(p);
  }
  if (lineage.has(pid)) return false;
  if (expect !== undefined) {
    let cmd;
    try { cmd = readFileSync(`/proc/${pid}/cmdline`, 'latin1').replaceAll('\0', ' '); } catch { return false; }
    if (!cmd.includes(expect)) return false;
  }
  try { process.kill(target, sig); return true; } catch { return false; }
}

/**
 * What `spawnSync` answered for a command string that prints the completion marks, with
 * them taken out as the launcher takes them out. `own` is the command's code, null when
 * it did not report one.
 */
export function unmarked(r, nonce) {
  const marks = new Completion(nonce);
  const text = typeof r.stdout === 'string';
  const of = (stream) => {
    const out = Buffer.concat([marks.push(stream, Buffer.from(r[stream] ?? '')), marks.flush(stream)]);
    return text ? out.toString('utf8') : out;
  };
  const [stderr, stdout] = [of('stderr'), of('stdout')];
  return { ...r, stdout, stderr, own: marks.code, started: marks.started, before: marks.before };
}

export async function tempStore() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-test-'));
  return { dir, async cleanup() { await fs.rm(dir, { recursive: true, force: true }); } };
}

// Drives the real launcher as a child over pipes, HOLDING STDIN OPEN — which is
// what cc does, and without which MUST 3 would fire before an async operation
// could answer.
export class Launcher {
  #child;
  #decoder = new NdjsonDecoder();
  #frames = [];
  #waiters = [];
  stderr = '';
  exited = null;

  constructor(args, env = {}) {
    this.#child = spawn(process.execPath, [LAUNCHER, ...args], {
      // The docker CLI is pinned to a nonexistent binary by default: a docker
      // launcher resolves its invocation before serving, and an unpinned one
      // would probe whatever docker the machine running the suite has. A test
      // that wants another passes CODE_SYSTEM_DOCKER (or `undefined` to unset).
      env: { ...process.env, CODE_SYSTEM_DOCKER: '["/definitely-not-docker-xyz"]', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.#child.stdout.on('data', (chunk) => {
      for (const f of this.#decoder.push(chunk)) {
        this.#frames.push(f);
        for (const w of this.#waiters.splice(0)) w();
      }
    });
    this.#child.stderr.on('data', (b) => { this.stderr += b.toString('utf8'); });
    this.exited = new Promise((resolve) => {
      this.#child.on('close', (code, signal) => {
        for (const w of this.#waiters.splice(0)) w();
        resolve({ code, signal });
      });
    });
  }

  get frames() { return this.#frames; }
  get pid() { return this.#child.pid; }

  send(frame) { this.#child.stdin.write(encodeFrame(frame)); }
  sendRaw(text) { this.#child.stdin.write(text); }
  closeStdin() { this.#child.stdin.end(); }
  kill(sig = 'SIGKILL') { try { this.#child.kill(sig); } catch { /* gone */ } }

  async hello() {
    this.send({ type: 'hello', protocol: 1, client: 'code-conductor' });
    return this.waitFor(f => f.type === 'hello');
  }

  // Waits for the first frame matching `pred`. Rejects if the child exits
  // first, so a hang surfaces as a named failure rather than a timeout.
  async waitFor(pred, { timeoutMs = 10_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.#frames.find(pred);
      if (hit) return hit;
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for a frame; saw ${JSON.stringify(this.#frames)} stderr=${this.stderr}`);
      }
      const done = await Promise.race([
        new Promise(r => { this.#waiters.push(() => r('frame')); }),
        this.exited.then(() => 'exited'),
        new Promise(r => setTimeout(() => r('tick'), 50)),
      ]);
      if (done === 'exited' && !this.#frames.find(pred)) {
        throw new Error(`launcher exited before the expected frame; saw ${JSON.stringify(this.#frames)} stderr=${this.stderr}`);
      }
    }
  }
}

// A remote record on disk, at the current schema.
export async function writeRecord(storeDir, record) {
  const dir = path.join(storeDir, 'remotes');
  await fs.mkdir(dir, { recursive: true });
  // ATOMIC (write, then rename), as the store writes: a reader polling the
  // directory — the agent broker's tick — must never see a half-written file.
  const file = path.join(dir, `${record.remoteId}.json`);
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`);
  await fs.rename(tmp, file);
  return record;
}

// `enabled: true` BY DEFAULT, deliberately. This fixture describes a USABLE
// remote, and every launcher-frames / launcher-shutdown / fileops / baseline
// test execs through it — a default of `false` would red the whole suite at
// once and say nothing. A gate test passes `enabled: false` explicitly, which
// is also what makes those tests read as being ABOUT the gate.
export function record(remoteId, over = {}) {
  return {
    schema: SCHEMA,
    remoteId,
    kind: 'fake',
    label: remoteId,
    config: {},
    enabled: true,
    mirror: null,
    baseline: { state: 'unknown', fingerprint: null, missing: [], checkedAt: null },
    createdAt: '2026-09-03T00:00:00.000Z',
    updatedAt: '2026-09-03T00:00:00.000Z',
    ...over,
  };
}

// A scripted cc: an http server that records every request and answers from a
// per-path script. Asserted on the recorded log, never on timing.
export async function fakeConductor(handler) {
  const http = await import('node:http');
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    const entry = { method: req.method, url: req.url, body: body ? JSON.parse(body) : null };
    requests.push(entry);
    const out = handler(entry, requests) ?? { status: 500, body: { error: 'unscripted' } };
    res.writeHead(out.status, { 'content-type': 'application/json' });
    res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body ?? {}));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    async close() { await new Promise(r => server.close(r)); },
  };
}

// A fresh temp store, and the environment every backend test runs under,
// restored by `t.after`. SHARED because every HTTP surface the backend serves
// needs the same isolation, and the same CLI pinning that keeps a card render
// off any real docker or ssh on the machine running the suite.
export async function pinTestEnv(t, env = {}) {
  const store = await tempStore();
  const set = {
    CODE_SYSTEM_STORE: store.dir,
    // A card render asks each remote's kind for LIVE reachability, and `docker`'s
    // now really runs `docker inspect`. Pointed at an invocation that cannot
    // exist, so a suite answers the same on a machine with docker and on one
    // without — and never touches a real container that happens to share a name.
    CODE_SYSTEM_DOCKER: '["/definitely-not-docker-xyz"]',
    // Same for ssh: no test may reach a real host. A test that wants a stub
    // overrides these two through `env`.
    CODE_SYSTEM_SSH: '["/definitely-not-ssh-xyz"]',
    // ssh's ControlPath lives under TMPDIR, and `connect` creates that
    // directory. Per-test so two runs cannot share a socket path.
    TMPDIR: store.dir,
    // UNSET, never inherited: `runRegistration` (POST /registration/retry) and
    // DELETE's `projectsNaming` default to it, and a session that runs the
    // suite inside a live cc has it pointed at that cc — whose System rows a
    // registration would rewrite to this checkout. `undefined` deletes.
    CONDUCTOR_URL: undefined,
    ...env,
  };
  const prior = {};
  for (const [k, v] of Object.entries(set)) {
    prior[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  t.after(async () => {
    for (const [k, v] of Object.entries(prior)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await store.cleanup();
  });
  return store;
}

async function listenLoopback(t, app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(() => new Promise(r => server.close(r)));
  return `http://127.0.0.1:${server.address().port}`;
}

// The backend's API router under test, on a real ephemeral port, over a fresh
// temp store.
export async function withApi(t, deps = {}, env = {}) {
  const store = await pinTestEnv(t, env);
  const app = express();
  app.use('/api', createApi(deps));
  const base = `${await listenLoopback(t, app)}/api`;
  const call = async (method, url, body) => {
    const res = await fetch(`${base}${url}`, {
      method,
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };
  // A raw fetch, for the paths where the point is that the body IS json.
  const raw = (url, init) => fetch(`${base}${url}`, init);
  return { call, raw, store, base };
}

// The WHOLE HTTP app (src/http.mjs: headers, API, static UI, tail) on a real
// ephemeral loopback port, over a fresh temp store. `opts` reaches `createApp`
// (`distDir`, `api`, `log`).
export async function withHttpApp(t, opts = {}) {
  const store = await pinTestEnv(t);
  const base = await listenLoopback(t, createApp(opts));
  return { base, store };
}

// ── The stub CLIs, shared by the kind suites and the API suite ───────
//
// A real executable on disk is the cheapest way to make the REAL spawn path —
// argv, exit code, stream separation — part of what is under test. Both stubs
// log their argv one element per line, so a test can assert on exactly what was
// invoked, and `argv()` answers `[]` when the stub was never run at all.
//
// THE ANSWERS-FILE MODE models an OUT-OF-BAND CHANGE deterministically. Passing
// `answers` makes the reachability branch (docker `inspect`, ssh `-O check`)
// read its stdout/stderr/exit from files instead of baking them in, so a test
// can rewrite them BETWEEN two calls to the SAME server and prove the next
// probe re-asks rather than serving a cached verdict. That is the only way to
// model `docker stop` / `ssh -O exit` happening behind the plugin's back
// without a real daemon.

// Three files rather than one parsed blob: a `sh` stub reads them with `cat`
// and needs no parser, and stderr has to stay a separate stream to be asserted
// separately from stdout.
async function answersFiles(dir, initial) {
  const files = { out: path.join(dir, 'ans.out'), err: path.join(dir, 'ans.err'), code: path.join(dir, 'ans.code') };
  const set = async ({ stdout = '', stderr = '', exitCode = 0 } = {}) => {
    await fs.writeFile(files.out, stdout);
    await fs.writeFile(files.err, stderr);
    await fs.writeFile(files.code, String(exitCode));
  };
  await set(initial);
  return { files, set };
}

export async function stubDockerCli(t, {
  exitCode = 0, stdout = '', stderr = '',
  execStdout = 'CCREAP ok 0 7\n', execStderr = '', execExitCode = 0,
  answers = null,
} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-dockerstub-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const argvLog = path.join(dir, 'argv.txt');
  const bin = path.join(dir, 'docker');
  const ans = answers ? await answersFiles(dir, answers) : null;
  const q = JSON.stringify;
  await fs.writeFile(bin, [
    '#!/bin/sh',
    `printf '%s\\n' "$@" >> ${q(argvLog)}`,
    // `exec` and `inspect` answer differently: a reap that gets an inspect-shaped
    // answer must (and does) report failure, which would otherwise make every
    // stub-driven test that calls reap throw.
    `if [ "$1" = exec ]; then printf '%b' ${q(execStdout)};`
      + ` printf '%b' ${q(execStderr)} >&2; exit ${execExitCode}; fi`,
    ans
      ? `cat ${q(ans.files.out)}; cat ${q(ans.files.err)} >&2; exit "$(cat ${q(ans.files.code)})"`
      : [
        stdout ? `printf '%b' ${q(stdout)}` : ':',
        stderr ? `printf '%b' ${q(stderr)} >&2` : ':',
        `exit ${exitCode}`,
      ].join('\n'),
  ].join('\n'));
  await fs.chmod(bin, 0o755);
  return {
    cli: [bin],
    dir,
    // Rewrite what the next `inspect` answers. Only in answers mode.
    setAnswer: ans ? ans.set : null,
    // Empty when the stub was never invoked at all — every caller passes
    // arguments, so `[]` is unambiguously "never run" rather than "run bare".
    async argv() {
      try { return (await fs.readFile(argvLog, 'utf8')).split('\n').filter(Boolean); }
      catch { return []; }
    },
  };
}

/**
 * A stub `ssh`. `socket: true` makes it CREATE a file at the requested
 * ControlPath, so `reachability`'s fingerprint has a real inode and ctime to
 * read. `answers` puts the `-O check` branch on the answers files.
 *
 * `master: true` REPLACES the canned `-O check` / `-O exit` / `-N` exits with a
 * MODEL OF THE REAL SOCKET LIFECYCLE, which is what an idempotence test needs:
 * canned exits cannot distinguish "a master is already there" from "one was
 * just opened". Liveness is a marker file BESIDE the argv log, kept separate
 * from the ControlPath file so `live`, `stale` (a ControlPath whose master is
 * dead) and `cold` are three distinguishable states:
 *
 *   -O check   marker present → 0, `Master running (pid=4242)`
 *              absent         → 255, the measured cold wording
 *   -N         ControlPath ALREADY EXISTS → the MEASURED DEFECT: print
 *              `ControlSocket <p> already exists, disabling multiplexing`,
 *              EXIT 0, and touch nothing (no socket, no marker)
 *              otherwise → create both, exit `connectExit`
 *   -O exit    marker present → remove both, 0, `Exit request sent.`
 *              absent         → 255, the same cold wording
 *
 * That `-N` branch is what makes a second-connect test discriminating rather
 * than decorative: delete the caller's pre-check and the stub reproduces the
 * degrade on its own.
 */
export async function stubSshCli(t, {
  checkExit = 0, checkStdout = '', checkStderr = 'Master running (pid=4242)\n',
  exitExit = 0, exitStdout = '', exitStderr = 'Exit request sent.\n',
  connectExit = 0, connectStderr = '',
  execStdout = 'CCREAP ok 0 7\n', execStderr = '', execExit = 0,
  socket = false, answers = null, master = false, checkKilled = false,
  version = 'OpenSSH_10.0p2 Debian-7',
} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-system-sshstub-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const argvLog = path.join(dir, 'argv.txt');
  const envLog = path.join(dir, 'env.txt');
  const bin = path.join(dir, 'ssh');
  const marker = path.join(dir, 'master.alive');
  const ans = answers ? await answersFiles(dir, answers) : null;
  const q = JSON.stringify;
  // The one cold wording, measured, shared by both `-O` verbs.
  const cold = `printf 'Control socket connect(%s): No such file or directory\\n' "$cp" >&2; exit 255`;
  // `-O check` DIES BY SIGNAL instead of answering. The stub is spawned
  // detached, so it leads its own process group and `kill -9 $$` reproduces
  // exactly what `runSsh`'s timeout does to it — without waiting one out.
  const killSelf = 'if [ "$verb" = check ]; then kill -9 $$; fi';
  await fs.writeFile(bin, [
    '#!/bin/sh',
    `printf '%s\\n' "$@" >> ${q(argvLog)}`,
    // One line per invocation: what the credential env looked like to ssh.
    `printf 'REQUIRE=%s ASKPASS=%s PW=%s\\n' "$SSH_ASKPASS_REQUIRE" "$SSH_ASKPASS" "$CODE_SYSTEM_SSH_PASSWORD" >> ${q(envLog)}`,
    `if [ "$1" = -V ]; then printf '%s\\n' ${q(version)} >&2; exit 0; fi`,
    // Recover the ControlPath the caller asked for, so the stub can materialise
    // a socket there — reachability's fingerprint is read off that file.
    'cp=""; verb=""; prev=""',
    'for a in "$@"; do',
    '  case "$a" in -o) : ;; ControlPath=*) cp=${a#ControlPath=} ;; esac',
    '  case "$prev" in -O) verb=$a ;; esac',
    '  prev=$a',
    'done',
    // Quiet: with the control directory absent — the normal state for every
    // operation except `connect` — this simply does not happen, and its
    // complaint must not reach the stderr under assertion.
    checkKilled ? killSelf : ':',
    // Quiet: with the control directory absent — the normal state for every
    // operation except `connect` — this simply does not happen, and its
    // complaint must not reach the stderr under assertion. Never in `master`
    // mode, where the -N branch below owns the socket's whole lifecycle.
    socket && !master ? '[ -n "$cp" ] && [ -d "$(dirname "$cp")" ] && : > "$cp"' : ':',
    ...(master ? [
      `if [ "$verb" = check ]; then`
        + ` if [ -e ${q(marker)} ]; then printf 'Master running (pid=4242)\\n' >&2; exit 0; fi; ${cold}; fi`,
      `if [ "$verb" = exit ]; then`
        + ` if [ -e ${q(marker)} ]; then rm -f ${q(marker)} "$cp";`
        + ` printf 'Exit request sent.\\n' >&2; exit 0; fi; ${cold}; fi`,
      // THE MEASURED DEFECT, reproduced: a ControlMaster=yes over an EXISTING
      // ControlPath does not fail. ssh says so, disables multiplexing, and
      // EXITS 0 — owning no socket.
      `case " $* " in *" -N "*)`
        + ` if [ -e "$cp" ]; then`
        // CRLF, because that is what ssh writes (measured with `od -c` against
        // the fixture: the line ends `…multiplexing \r \n`). An LF here would
        // let the suite prove only the easy case — the guard is line-anchored,
        // and a future rewrite to a whole-string anchor would break on the real
        // bytes while staying green against a convenient LF.
        + ` printf 'ControlSocket %s already exists, disabling multiplexing\\r\\n' "$cp" >&2; exit 0; fi;`
        + ` printf '%b' ${q(connectStderr)} >&2;`
        + ` [ ${connectExit} -ne 0 ] && exit ${connectExit};`
        + ` : > "$cp"; : > ${q(marker)}; exit 0 ;; esac`,
    ] : [
      ans
        ? `if [ "$verb" = check ]; then cat ${q(ans.files.out)}; cat ${q(ans.files.err)} >&2;`
          + ` exit "$(cat ${q(ans.files.code)})"; fi`
        : `if [ "$verb" = check ]; then printf '%b' ${q(checkStdout)}; printf '%b' ${q(checkStderr)} >&2; exit ${checkExit}; fi`,
      `if [ "$verb" = exit ]; then printf '%b' ${q(exitStdout)}; printf '%b' ${q(exitStderr)} >&2; exit ${exitExit}; fi`,
      // A master start: -N with no remote command.
      `case " $* " in *" -N "*) printf '%b' ${q(connectStderr)} >&2; exit ${connectExit} ;; esac`,
    ]),
    // An exec carries a nonce, and its far side prints the completion marks with it. 255
    // stands for ssh's own failure, before the far side ran anything.
    `n=$(printf '%s' "$prev" | sed -n "s/.*' 'sh' '\\([0-9a-f]\\{12\\}\\)' .*/\\1/p")`,
    `[ ${execExit} -eq 255 ] && n=`,
    'if [ -n "$n" ]; then printf "\\001CC%s+" "$n" >&2; fi',
    `printf '%b' ${q(execStdout)}; printf '%b' ${q(execStderr)} >&2`,
    `if [ -n "$n" ]; then printf "\\001CC%s-${execExit};" "$n"; printf "\\001CC%s-${execExit};" "$n" >&2; fi`,
    `exit ${execExit}`,
  ].join('\n'));
  await fs.chmod(bin, 0o755);
  return {
    cli: [bin],
    dir,
    // Only meaningful in `master` mode: the file that stands for a LIVE master,
    // so a test can assert on liveness without reading the ControlPath.
    marker,
    setAnswer: ans ? ans.set : null,
    async argv() {
      try { return (await fs.readFile(argvLog, 'utf8')).split('\n').filter(Boolean); }
      catch { return []; }
    },
    // The credential environment each invocation saw, one entry per call.
    async envs() {
      try { return (await fs.readFile(envLog, 'utf8')).split('\n').filter(Boolean); }
      catch { return []; }
    },
  };
}
