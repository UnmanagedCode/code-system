// The `docker` kind: `exec` over `docker exec`, reachability over
// `docker inspect`, and the MUST-3 kill relay a `docker exec` child needs
// because it lives in the container and does NOT die when this provider does
// (measured — see .wiki/gotchas/docker-exec-transport.md).
//
// It builds argv and nothing else. Frames, ids, chunking, error codes,
// timeouts and file semantics belong to session.mjs and fileops.mjs, once, for
// every kind — and `readFile`/`writeFile` are inherited from fileops.mjs, so
// there is no docker-specific file-transfer code here and never should be.

import { spawn } from 'node:child_process';
import { asObject, execEnv, operand, operatorError } from './config.mjs';
// The kill relay's far-side script is SHARED with `ssh`: identical mechanism,
// identical reason (a far-side child is not this process's OS descendant).
import { REAP_TAG, TOKEN_VAR, reapScriptFor, reapedCount } from './reapscript.mjs';
// WHICH docker INVOCATION to use is decided in dockerCli.mjs: the operator's
// CODE_SYSTEM_DOCKER override, else bare `docker`, else `sudo -n docker` when
// bare docker is denied the socket. This module only reads the answer.
import {
  DOCKER_ENV, createDockerCliResolver, dockerOverrideArgv, isSocketDenied, isSudoRefusal,
} from './dockerCli.mjs';

export { DOCKER_ENV };

// WHAT THE CARD UI RENDERS FOR THIS KIND, and the one home for its human label
// — src/registration.mjs reads it for the cc System row's label too, so the
// name a user sees in cc and on a card cannot drift apart.
//
// `configFields` is the form, and it must stay exactly what `validateConfig`
// below accepts; tests/kindmeta.test.mjs pins the two together.
export const KIND_META = {
  label: 'Docker containers',
  // WHICH FIELD NAMES THE TARGET. One field per kind, read by
  // `identityFieldFor` so a surface that has to say what a remote points AT
  // resolves it from the kind rather than from a docker-shaped branch.
  identityField: 'container',
  // A container's filesystem belongs to the workload, so imaging all of it is
  // the useful default. Applied AT REGISTRATION ONLY (`mirrorsByDefault`).
  mirrorByDefault: true,
  // THIS KIND OFFERS `channelPlan`, so its card carries a channel cap
  // (`hasChannelPool`). tests/kindmeta.test.mjs pins the flag to the method.
  channelPool: true,
  configFields: [
    {
      name: 'container',
      label: 'Container',
      required: true,
      placeholder: 'my-app',
      hint: 'The container name or id, as `docker ps` shows it. It must already be running — code-system never starts one.',
    },
    {
      name: 'user',
      label: 'Run as',
      required: false,
      // THE ONLY RENDERING FLAG in a descriptor field, and it changes rendering
      // ONLY: this is an ordinary config field the kind validates and the store
      // keeps, so changing it resets the gate like any other config change.
      // frontend/src/components/RemoteForm.tsx draws a flagged field inside the
      // card's Advanced group.
      advanced: true,
      placeholder: 'node, 1000, or 1000:1000',
      hint: 'The identity every docker action on this remote runs as, passed to `docker exec -u`.'
        + ' A name, a uid, or either with a `:group`. Leave empty to use the image\'s default user.',
    },
  ],
};

// cc's placeholder cwd — the one every derivation carries, and the one the
// held-open channel runs at. Not a location (systems-protocol.md §7).
const PLACEHOLDER_CWD = '/';

// What `docker exec -u` accepts: a name or uid, optionally `:group`.
// Deliberately a WHITELIST rather than a metacharacter blacklist — every real
// POSIX user/group name and every uid fits, and the value becomes one argv
// element, so the rule is about keeping it a plausible identity rather than
// about escaping. `_` leads because `_apt` and friends are real Debian system
// accounts.
//
// Measured: `docker exec -u 'no such'` is refused by the daemon anyway (exit 1,
// `unable to find user`), so this only moves that refusal into the operator's
// form, where it is a 400 they can see rather than a failed operation later.
const IDENTITY_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*(:[A-Za-z0-9_][A-Za-z0-9._-]*)?$/;

// THE ONLY SUBCOMMANDS THIS PROVIDER MAY EVER RUN. `version` is a daemon query
// that touches no container (the invocation resolver's probe); attach-only is
// about container lifecycle. Attach-only is a locked
// decision (.wiki/decisions/architecture-shape.md): connecting never starts or
// stops a container. Enforced rather than remembered — every docker invocation
// this module makes goes through `runDocker`, which asserts membership, so a
// future edit reaching for `docker start` throws instead of shipping.
export const ALLOWED_SUBCOMMANDS = ['exec', 'inspect', 'version'];

// Throws for anything else. Not a defensive check against hostile input — the
// argv is built right here — it is the attach-only decision made unforgettable.
export function assertAttachOnly(subcommand) {
  if (ALLOWED_SUBCOMMANDS.includes(subcommand)) return;
  throw new Error(
    `the docker provider is ATTACH-ONLY and may only run ${ALLOWED_SUBCOMMANDS.join('/')},`
    + ` never '${subcommand}' — it must not start, stop, create or remove a container`);
}

// `docker inspect` is on every card render (GET /api/remotes → reachability), and
// an operator's override could be a `sudo` WITHOUT `-n` that blocks on a password
// prompt. Both docker calls are therefore bounded.
const INSPECT_TIMEOUT_MS = 5_000;
// Inside session.mjs's REAP_DEADLINE_MS (1500), which is itself inside cc's
// DEFAULT_SHUTDOWN_GRACE_MS (2000). Measured cost of the reap script: ~121 ms.
const REAP_TIMEOUT_MS = 1_200;
// How long `ready()` may hold the hello. Well under cc's 10 s handshake deadline
// (see `ready`), leaving the rest to the pty probe and process start.
const READY_BUDGET_MS = 1_500;

// Image id + State.StartedAt, from ONE call the card render is already making.
// A restarted container gets a new StartedAt, which is what makes the cached
// baseline verdict re-probe (src/baseline.mjs → needsProbe).
const INSPECT_FORMAT = '{{.State.Running}} {{.Image}} {{.State.StartedAt}}';

/**
 * The single funnel for every docker invocation this module makes. Bounded, and
 * never rejects for a non-zero exit: the caller reads `code`/`stderr`.
 * @returns {Promise<{code:number|null, stdout:string, stderr:string, error:Error|null}>}
 */
function runDocker(cli, args, { timeoutMs }) {
  assertAttachOnly(args[0]);
  return new Promise((resolve) => {
    let child;
    try {
      // detached so the timeout can kill the whole group: a `sudo` prompting for
      // a password is a grandchild of ours.
      child = spawn(cli[0], [...cli.slice(1), ...args], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (e) { resolve({ code: null, stdout: '', stderr: '', error: e }); return; }
    const out = [];
    const err = [];
    let settled = false;
    // Reported on the result so a probe can tell a timeout from a command that
    // exited 1 (a signal-killed child closes as `code ?? 1`).
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }
    }, timeoutMs);
    timer.unref?.();
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    child.stdout?.on('data', b => out.push(b));
    child.stderr?.on('data', b => err.push(b));
    child.on('error', e => done({ code: null, stdout: '', stderr: '', error: e }));
    child.on('close', code => done({
      code: code ?? 1,
      stdout: Buffer.concat(out).toString('utf8'),
      stderr: Buffer.concat(err).toString('utf8'),
      error: null,
      timedOut,
    }));
  });
}

// ONE RESOLVER PER PROCESS, shared by every transport built in it, so the
// concurrent card renders of the backend share one probe and each launcher
// resolves once.
export const sharedDockerCli = createDockerCliResolver({ run: runDocker, timeoutMs: INSPECT_TIMEOUT_MS });

// A never-started `docker exec` puts its diagnostic on STDOUT with exit 127 or
// 128 (measured), where a daemon-level refusal puts it on stderr with exit 1.
// The longest stem SHARED by every measured never-started message. The
// `unable to start container process: ` segment that follows it on two of the
// three is absent from `Cwd must be an absolute path`, so anchoring on the
// longer string would report a non-absolute `-w` as the command having run and
// exited 128.
const OCI_PREFIX = 'OCI runtime exec failed: exec failed: ';
const DAEMON_PREFIX = 'Error response from daemon: ';

const first = (s) => String(s ?? '').split('\n')[0].trim();

// A TERMINAL'S DETACH SEQUENCE. docker's default `^P^Q` — and
// `--detach-keys=""`, which falls back to it (measured) — ends the client
// mid-stream on those two bytes in any paste, leaving the program running in the
// container; there is no value that turns detaching off. So the sequence is
// eight distinct control keys, which no paste or typist produces. Its cost is
// the FIRST key alone: docker's escape proxy holds a lone `ctrl-\` until the
// next byte decides whether it began the sequence.
export const DETACH_KEYS = 'ctrl-\\,ctrl-],ctrl-^,ctrl-_,ctrl-@,ctrl-y,ctrl-x,ctrl-v';

// An explicit `cli` PINS the invocation and the resolver is never consulted
// (tests, conformance). Otherwise the invocation is read from the resolver at
// EVERY plan or run, never captured here, so a mode change reaches the next
// command — and the channel pool, which keys on the plan argv, moves to a new
// bucket by itself.
export function createDockerTransport({ cli, resolver = sharedDockerCli } = {}) {
  // Validated once, only so a malformed override still throws at construction.
  if (!cli) dockerOverrideArgv(process.env);
  const mode = () => (cli ? { argv: cli, via: 'pinned' } : resolver.current());
  const argv0 = () => mode().argv;

  // Our own docker call showed we cannot reach the daemon. Forget the resolved
  // mode so the next command re-resolves. Only for a resolved (non-pinned,
  // non-override) mode; the resolver itself ignores an override.
  const noteAccessFailure = (stderr) => {
    if (cli) return;
    const via = mode().via;
    if (isSocketDenied(stderr) || (via === 'sudo' && isSudoRefusal(stderr))) resolver.invalidate();
  };

  return {
    kind: 'docker',

    // FINAL, not "until card 2026-0003". It is achievable — measured, a
    // `docker exec`'d process is ALREADY its own process-group and session
    // leader (so §11 item 2's `setsid` prerequisite is unnecessary), and
    // `kill -9 -<pgid>` works inside the container although §11's own
    // `kill -- -<pgid>` is refused by dash's builtin. It stays false because
    // advertising `true` obliges SIGNAL FIDELITY (§5: "delivers exactly that
    // signal"), i.e. a whole `Transport.signal` seam relaying into the
    // container, for a capability whose only consumer at the pin is one call
    // site meaning "kill the command". `false` costs nothing: the core sets
    // `descendantsMaySurvive: true` on every exit it terminated and `reap`
    // SIGKILLs the container-side subtree anyway. Advertising `true` falsely is,
    // in §11's words, "the one lie this protocol cannot detect".
    // See .wiki/gotchas/docker-exec-transport.md for both measurements.
    processGroupSignal: false,

    // ALWAYS TRUE, never derived from store contents: cc memoises the handshake
    // per connection generation, so a capability that flapped as remotes were
    // added would be memoised wrong. One row serves every container
    // (systems-protocol.md §11).
    remotes: true,

    // ALWAYS TRUE, for the SAME reason `remotes` is, and never derived from
    // store contents: cc memoises the handshake per connection generation, so a
    // capability that flapped as remotes gained or lost a mirror would be
    // memoised wrong. The PER-REMOTE answer lives in the `describeRemote`
    // FRAME, from `record.mirror` (src/launcher/remotes.mjs) — and a remote the
    // operator did not opt in answers a descriptor with NEITHER field, which
    // §2.1 calls a valid "I advertise nothing" and cc takes down exactly the
    // path a provider that never heard of the frame takes.
    //
    // WHAT IT COSTS: one extra request/response pair per target per connection
    // generation for an opted-out remote. Everything downstream of the answer is
    // unchanged — cc's NO_ADVERTISEMENT → noMirror(systemPath) is the same
    // geometry, the same walk, the same exec frames.
    remoteDescriptors: true,

    validateConfig(raw) {
      const o = asObject(raw);
      // `container` becomes an ARGV OPERAND (`docker exec <container>`), so a
      // leading `-` would make it an option — see kinds/config.mjs.
      const container = operand(o.container, 'container');
      if (!container.ok) return { ok: false, error: `docker config: ${container.error}` };
      // DELIBERATELY NOT THROUGH `operand`, unlike `container` above. This value
      // is `-u`'s ARGUMENT, not an argv operand: docker consumes the next argv
      // element whatever it begins with, so config.mjs's shared refusal would
      // tell the operator two things that are untrue of this field. A leading
      // `-` is still refused — IDENTITY_RE refuses it — in docker's own terms.
      const user = typeof o.user === 'string' ? o.user.trim() : '';
      if (user !== '' && !IDENTITY_RE.test(user)) {
        return {
          ok: false,
          error: `docker config: 'user' ${JSON.stringify(user)} is not a docker identity`
            + ' — it must be a user name or uid, optionally followed by \':group\' or \':gid\','
            + ' beginning with a letter, digit or underscore and containing no spaces'
            + ' (e.g. node, 1000, node:node, 1000:1000)',
        };
      }
      // AN EMPTY IDENTITY IS DROPPED, never stored as ''. `sameConfig` compares
      // the canonical shapes, so a phantom `user: ''` reads as a changed config
      // and switches the remote off on every save.
      return { ok: true, config: { container: container.value, ...(user ? { user } : {}) } };
    },

    // PURE. No I/O and no spawning — the core spawns what this returns, which is
    // what makes the whole argv assertable with no docker present.
    spawnPlan(config, req) {
      const container = String(config?.container ?? '');
      const command = req.shell !== null
        // ABSOLUTE, not `bash`. Under `env -i` an unqualified interpreter would
        // depend on the FRAME's PATH, and `/bin/bash` is exactly what our
        // baseline probe requires (`[ -x /bin/bash ]`, src/baseline.mjs).
        ? ['/bin/bash', '-lc', req.shell]
        : [String(req.argv?.[0]), ...(req.argv ?? []).slice(1)];

      const args = ['exec'];
      // §5's stdin row: 'pipe' hands the container process our stdin (this is
      // how writeFile's base64 payload arrives, and EOF propagates); 'ignore'
      // gives it an immediately-closed stdin.
      if (req.stdinMode === 'pipe') args.push('-i');
      // The frame's cwd rides in ARGV, never as the host child's cwd. `/` is
      // passed straight through — every cc derivation carries it as a
      // placeholder, so fencing it would refuse them all (§7).
      args.push('-w', req.cwd);
      // THE REMOTE'S CONFIGURED IDENTITY, applied to every exec this provider
      // issues — the frame's own exec, the derived file operations (which ride
      // this same spawnPlan through run.mjs) and the baseline probe. Placed
      // before the env branch so it governs the `env -i` REPLACE form too.
      // Absent ⇒ NO FLAG AT ALL, which is the container's default user.
      const user = String(config?.user ?? '');
      if (user) args.push('-u', user);

      if (req.env === null) {
        // INHERIT: the container keeps its own PATH/HOME/toolchain, which is
        // what §7 promises for every `exec` cc issues, and what every fileops
        // script and the baseline probe need. Only our two plumbing variables
        // are overlaid.
        if (req.remoteId !== null) args.push('-e', `CC_REMOTE=${req.remoteId}`);
        args.push('-e', `${TOKEN_VAR}=${req.token}`);
        args.push('--', container, ...command);
      } else {
        // REPLACE, exactly as posix_spawn does (§5's `env` row). `env -i` is the
        // mechanism: it clears the container's own environment, which an
        // overlay of `-e` flags cannot do. NO `-e` flags here — `env -i` would
        // wipe them.
        //
        // THE `--` AFTER `-i` IS LOAD-BEARING, and its absence is an option
        // injection. Frame-supplied env KEYS are arbitrary, and GNU `env` parses
        // leading-`-` operands as ITS OWN options before the first non-option
        // operand. Measured inside node:24-slim (coreutils 9.1) with `-w /`:
        //   env -i    '--chdir=/tmp' PATH=/usr/bin pwd  → /tmp   (cwd hijacked)
        //   env -i -- '--chdir=/tmp' PATH=/usr/bin pwd  → /      (the -w holds)
        // and on coreutils 9.7 `--argv0=EVIL` spoofs $0, while 9.1 refuses the
        // whole exec with `env: unrecognized option`. One literal closes the
        // class; validating keys would not, because the option set is GNU's.
        const composed = { ...execEnv(req.env, req.remoteId, {}), [TOKEN_VAR]: req.token };
        args.push('--', container, 'env', '-i', '--',
          ...Object.entries(composed).map(([k, v]) => `${k}=${v}`),
          ...command);
      }

      const argv = argv0();
      return {
        file: argv[0],
        args: [...argv.slice(1), ...args],
        // `cwd` UNSET: the frame's cwd is `-w` above, not the host client's
        // working directory (see SpawnPlan's typedef).
        env: undefined,
        // NOT detached. session.#terminate reads `detached` as "a group kill
        // reached the far side"; for docker it did not — the container-side
        // process is not our OS descendant at all — so claiming it would make
        // every terminated exec falsely omit `descendantsMaySurvive`.
        detached: false,
        client: true,
      };
    },

    // A TERMINAL (systems-protocol.md §5, "pty exec"). `child`: under
    // `docker exec -t` the far process's parent is outside the namespace —
    // `$PPID` reads 0 (measured) — so the trampoline stays as the program's
    // parent rather than exec'ing it. And the client relays a resize late or not
    // at all (measured: input sent right after a resize beat it 197/200 times,
    // and one in the first ~0.3 s is lost), so the core relays it itself.
    ptyMode: 'child',
    ptyResizeRelay: true,

    // PURE, like `spawnPlan`. `-i -t` for the tty; NO `-w`, because the
    // trampoline (`req.command`, kinds/ptyscript.mjs) enters the cwd and
    // answers a missing one with its own marker rather than an OCI line on the
    // terminal; the identity; and the two PLUMBING variables as `-e` — on the
    // trampoline itself, where the reap finds them — and nothing else: the
    // caller's env overlay goes in-band over the terminal and reaches only the
    // program. Never `-e KEY` either: that would put it on the trampoline.
    ptyPlan(config, req) {
      const container = String(config?.container ?? '');
      const args = ['exec', '-i', '-t', '--detach-keys', DETACH_KEYS];
      const user = String(config?.user ?? '');
      if (user) args.push('-u', user);
      if (req.remoteId !== null) args.push('-e', `CC_REMOTE=${req.remoteId}`);
      args.push('-e', `${TOKEN_VAR}=${req.token}`, '--', container, ...req.command);
      const argv = argv0();
      return { file: argv[0], args: [...argv.slice(1), ...args], env: undefined };
    },

    // THE HELD-OPEN CHANNEL'S ARGV. PURE, exactly as `spawnPlan` is, and for
    // the same reason: the core spawns what this returns, so the whole argv is
    // assertable with no docker present.
    //
    // ONE ARGV FOR EVERY CANDIDATE OP, which is what makes a channel possible at
    // all: every op that may ride it carries `cwd: '/'` (cc's placeholder), no
    // frame `env`, and `stdin: 'ignore'` — so nothing per-op is left to put on
    // this command line. The core keys its pool on this argv, which is therefore
    // (container, identity, remote) and nothing else.
    //
    // `CC_REMOTE` RIDES THE CHANNEL rather than each op: the ops inherit it from
    // the shell, and it is the POSITIVE ROUTING EVIDENCE cc's conformance suite
    // asserts on — on a host where every target may be the same filesystem,
    // "the command worked" is what a misroute also looks like.
    //
    // `CC_EXEC_TOKEN` IS DELIBERATELY ABSENT. A channel-wide token would mean
    // reaping one op killed the channel and every other op on it; instead each
    // op carries its own as the far-side command's environment prefix
    // (src/launcher/channel.mjs), which reaches that op's whole process tree and
    // nothing else. `reap` and `reapscript.mjs` are unchanged.
    //
    // `-i` ALWAYS, because the channel's stdin IS the command stream.
    channelPlan(config, { remoteId = null } = {}) {
      const container = String(config?.container ?? '');
      const args = ['exec', '-i', '-w', PLACEHOLDER_CWD];
      const user = String(config?.user ?? '');
      if (user) args.push('-u', user);
      if (remoteId !== null) args.push('-e', `CC_REMOTE=${remoteId}`);
      args.push('--', container, '/bin/sh');
      const argv = argv0();
      return { file: argv[0], args: [...argv.slice(1), ...args] };
    },

    // `-i` always: a shell's stdin is where its commands come from.
    fileShells(config, { remoteId = null } = {}) {
      const user = String(config?.user ?? '');
      return {
        plan: (token) => {
          const [file, ...head] = argv0();
          return {
            file,
            args: [
              ...head, 'exec', '-i', '-w', PLACEHOLDER_CWD,
              ...(user ? ['-u', user] : []),
              ...(remoteId !== null ? ['-e', `CC_REMOTE=${remoteId}`] : []),
              '-e', `${TOKEN_VAR}=${token}`,
              '--', String(config?.container ?? ''), '/bin/sh',
            ],
          };
        },
      };
    },

    // TIER 1 of the two-tier baseline probe: a daemon query, never a round trip
    // INTO the target, because this runs on every card render.
    //
    // DELIBERATELY NO `-u`. `config.user` is the identity commands run AS inside
    // the container; this never enters the container at all, and `-u` is not a
    // flag of `docker inspect`. Adding it here would refuse every card render.
    async reachability(config) {
      const container = String(config?.container ?? '');
      // FIRST, resolve the invocation: when neither `docker` nor `sudo -n docker`
      // can reach the socket there is nothing to inspect with, and the resolver's
      // detail already says why.
      if (!cli) {
        const resolved = await resolver.resolve();
        if (!resolved.ok) return { connected: false, detail: resolved.detail, fingerprint: null };
      }
      const res = await runDocker(
        argv0(), ['inspect', '--type', 'container', '--format', INSPECT_FORMAT, '--', container],
        { timeoutMs: INSPECT_TIMEOUT_MS });

      // `fingerprint` MUST be null on every non-running answer: baseline.mjs's
      // needsProbe treats a falsy fingerprint as "probe again", so a
      // non-null one here would cache a stale verdict against a container we
      // could not reach.
      const no = (detail) => ({ connected: false, detail, fingerprint: null });

      if (res.error || res.code === null) {
        return no(`could not run '${argv0().join(' ')}': ${res.error?.message ?? 'no exit status'}`
          + ` (override the docker invocation with ${DOCKER_ENV})`);
      }
      if (res.code !== 0) {
        noteAccessFailure(res.stderr);
        return no(`docker could not inspect container '${container}': `
          + `${first(res.stderr) || `exit ${res.code}`} (${DOCKER_ENV} sets the docker invocation)`);
      }
      const [running, image, startedAt] = res.stdout.trim().split(/\s+/);
      if (!image || !startedAt) {
        // Exit 0 with an answer we cannot read. Saying "stopped" here would name
        // a cause we did not measure.
        return no(`docker inspect answered for '${container}' in a shape this provider`
          + ` cannot read: ${JSON.stringify(res.stdout.trim().slice(0, 120))}`);
      }
      if (running !== 'true') {
        return no(`container '${container}' exists but is not running —`
          + ' this provider is ATTACH-ONLY: code-system never starts a container');
      }
      return {
        connected: true,
        detail: `container '${container}' running (${image}) since ${startedAt}`
          // Root-equivalence is the cost of the fallback, so it is shown where
          // the operator looks (the card and `list_remotes`).
          + (!cli && mode().via === 'sudo' ? ' — via `sudo -n docker` (root-equivalent on this host)' : ''),
        fingerprint: `docker:${image}:${startedAt}`,
      };
    },

    // THE OPERATOR GATE'S PER-KIND SIDE EFFECT — and for docker there is
    // nothing to do. Every `docker exec` is a fresh client, so no channel
    // exists to open or close; the gate itself is a store field the backend
    // writes, and moving it is the whole of what Connect does here.
    //
    // NOT A STUB, and not an omission. A `docker start`/`stop` here is named as
    // possible LATER work and would break attach-only outright — it cannot even
    // be written, because every docker invocation goes through `runDocker` and
    // `assertAttachOnly` refuses any subcommand outside ALLOWED_SUBCOMMANDS.
    // tests/kindmeta.test.mjs asserts ZERO docker invocations for both, which
    // fails for an added `inspect` as well as for a `start`.
    // Resolves the docker invocation once before the launcher reads a frame
    // (main.mjs), so the first exec already uses it. Never throws: an
    // unresolvable invocation is reported by `reachability` and the exec itself.
    //
    // BOUNDED, because this runs BEFORE the hello and cc's handshake deadline is
    // DEFAULT_HANDSHAKE_TIMEOUT_MS = 10 s (code-conductor
    // src/systems/providerConnection.ts), which the pty-helper probe
    // (PROBE_TIMEOUT_MS, 10 s worst case, ptyhost.mjs) also draws on. So this
    // takes at most READY_BUDGET_MS and then lets the hello go: the memoised
    // resolve keeps running and `reachability` and the first op pick it up.
    async ready() {
      if (cli) return;
      let timer;
      const budget = new Promise((r) => { timer = setTimeout(r, READY_BUDGET_MS); });
      await Promise.race([resolver.resolve().catch(() => {}), budget]);
      clearTimeout(timer);
    },

    async connect() { return {}; },
    async disconnect() {},

    // PROTOCOL MUST 3. A `docker exec` child is not the host client's OS
    // descendant: SIGKILLing the client leaves the container process running
    // (measured; the negative control in tests/docker-live.test.mjs pins it).
    // So the kill has to be relayed INTO the container.
    async reap(config, handle) {
      const container = String(config?.container ?? '');
      if (!container || !handle?.token) return 0;
      // THE SAME IDENTITY THE EXEC RAN AS. The relay `kill -9`s by uid
      // ownership, so running it as the image default would silently fail to
      // kill a subtree owned by a different user — the exact MUST-3 leak the
      // relay exists to prevent. Measured: the scan is not blinded by running
      // unprivileged (`CCREAP ok 0 1`), because a process can always read its
      // own /proc/<pid>/environ.
      const user = String(config?.user ?? '');
      const res = await runDocker(
        argv0(),
        ['exec', ...(user ? ['-u', user] : []), '--', container, '/bin/sh', '-c', reapScriptFor(handle)],
        { timeoutMs: REAP_TIMEOUT_MS });

      // A REAP THAT COULD NOT RUN MUST NOT READ AS A REAP THAT FOUND NOTHING.
      // From here the two are identical — no kills, exit 0 — and the difference
      // is a leaked container-side subtree versus a clean shutdown. So this
      // throws, and session.#reap REPORTS it. It still does not take the
      // connection down: a failed reap is not a failed session.
      const ended = reapedCount(res.stdout);
      if (res.code === 0 && ended !== null) return ended;

      // THE ONE BENIGN FAILURE: the container is gone or stopped, so its
      // processes went with it and there is nothing left to reap. Recognised
      // through the same classifier the exec path uses, so the two cannot drift.
      const verdict = this.classifyFailure(config, {
        code: res.code ?? 1, stdout: res.stdout, stderr: res.stderr,
      });
      if (verdict?.code === 'ENOREMOTE') return 0;

      const why = res.stdout.startsWith(`${REAP_TAG} blind`)
        ? 'the target could not read any /proc/<pid>/environ (no `tr`, or no readable /proc)'
        : first(res.error?.message || res.stdout || res.stderr) || `exit ${res.code}`;
      throw new Error(
        `reap could not be proved to have run in container '${container}': ${why}`
        + ' — a container-side process may have survived');
    },

    // THE TRANSPORT'S OWN ERROR VOCABULARY, read once. A stopped or missing
    // container cannot be caught by remotes.mjs — the store record exists, so
    // the lookup succeeds and the failure only appears as a non-zero exit of the
    // docker CLI. Only the kind knows what those exits mean.
    //
    // EVERY ROW IS GUARDED SO A COMMAND CANNOT FORGE A VERDICT. Misclassifying
    // is silent in production and expensive both ways: reading a
    // socket-permission failure as ENOREMOTE sends a user to recreate a
    // container that is fine, and reading a command's own non-zero exit as a
    // protocol error turns every failing `git` into a dead remote.
    classifyFailure(config, { code, stdout = '', stderr = '' }) {
      const container = String(config?.container ?? '');
      const user = String(config?.user ?? '');

      // Rows that arrive on STDERR with exit 1, and with docker's stdout
      // untouched. A command would have to exit 1, print NOTHING at all, and
      // open its stderr with docker's exact wording to reach these.
      if (code === 1 && stdout === '') {
        if (stderr.startsWith(DAEMON_PREFIX)) {
          // docker's own text names the 64-hex container id, not the name the
          // remote was configured with, so the message says both.
          if (stderr.includes('No such container')) {
            return {
              code: 'ENOREMOTE',
              message: `container '${container}' does not exist on this docker daemon`,
              stderr: first(stderr),
            };
          }
          if (stderr.includes('is not running')) {
            return {
              code: 'ENOREMOTE',
              message: `container '${container}' exists but is not running —`
                + ' this provider is ATTACH-ONLY: code-system never starts a container',
              stderr: first(stderr),
            };
          }
          // A REJECTED IDENTITY. Measured: exit 1, empty stdout, and one of
          //   Error response from daemon: unable to find user <u>: no matching entries in passwd file
          //   Error response from daemon: unable to find group <g>: no matching entries in group file
          //
          // NOT ENOREMOTE — the container is fine, and cc's assertRemoteKnown
          // reads ENOREMOTE as "this provider does not serve this remote",
          // which sends the operator to recreate a healthy container instead of
          // to the card's Run-as field. EUNKNOWN is the catch-all surfaced
          // verbatim, the same code the daemon-unreachable row below uses.
          //
          // NO BARE fs-errno TOKEN in the message — cc re-parses the text and a
          // stray ENOENT/EACCES downgrades an administrative refusal
          // (.wiki/gotchas/refusal-message-errno-tokens.md).
          if (stderr.includes('unable to find user') || stderr.includes('unable to find group')) {
            return {
              code: 'EUNKNOWN',
              message: `container '${container}' rejected the identity '${user}' configured for this remote`
                + ' — set Run as, under Advanced on the remote\'s card, to a user that exists in the'
                + ' container (or to a numeric uid[:gid])',
              stderr: first(stderr),
            };
          }
        }
        // OUR ACCESS FAILING IS NOT THE REMOTE BEING ABSENT, so never ENOREMOTE:
        // that would send the user to recreate a container that is fine.
        const denied = isSocketDenied(stderr);
        if (denied || stderr.startsWith('Cannot connect to the Docker daemon')) {
          const { via, argv } = mode();
          if (denied) noteAccessFailure(stderr);
          // In a resolved mode only the constant invocations are named; the
          // override's argv is echoed only when the operator set it.
          if (denied && (via === 'direct' || via === 'sudo')) {
            return {
              code: 'EUNKNOWN',
              message: resolver.lastFailure()
                ?? `the docker daemon socket refused access to '${argv.join(' ')}' (both \`docker\` and`
                + ` \`sudo -n docker\` are tried automatically) — add this user to the docker group,`
                + ` or set ${DOCKER_ENV} to a working docker invocation`,
              stderr: first(stderr),
            };
          }
          return {
            code: 'EUNKNOWN',
            message: `the docker daemon is not reachable as '${argv.join(' ')}'`
              + ` — set ${DOCKER_ENV} to a working docker invocation (e.g. ["sudo","-n","docker"])`,
            stderr: first(stderr),
          };
        }
        // IN `sudo` MODE a sudo refusal means the sudoers grant is gone, so
        // re-resolve — but NEVER classify it: a command can print this line
        // itself (`sudo -n` inside the container), and the op must still read as
        // the command's own exit.
        noteAccessFailure(stderr);
      }

      // §5's "a command that never started is an `error` frame, not an `exit`
      // frame". Three measured shapes, all on STDOUT, all opening with
      // OCI_PREFIX:
      //   exit 127  exec: "<argv0>": executable file not found in $PATH
      //   exit 127  chdir to cwd ("<cwd>") set in config.json failed: …
      //   exit 128  Cwd must be an absolute path        (a non-absolute `-w`)
      //
      // THIS ROW HAS NO DAEMON-SIDE COUNTERWEIGHT — `Error response from daemon`
      // is not in play — so it is guarded on three things: an exit code from the
      // measured pair, an EMPTY stderr, and OCI_PREFIX as the very first bytes
      // of stdout.
      //
      // BE PRECISE ABOUT WHAT THE STDERR GUARD MEANS. It is NOT "docker writes
      // nothing there": on this path `stdout` would be the COMMAND's own output
      // had a command run at all. It is that forging this row requires a command
      // which exits exactly 127 or 128, opens its stdout with the 38 bytes of
      // OCI_PREFIX, and writes not one byte to stderr. That is a
      // bound on plausibility, not a proof — and the outcome of forging it is a
      // named refusal, never a wrong answer.
      if ((code === 127 || code === 128) && stderr === '' && stdout.startsWith(OCI_PREFIX)) {
        return { code: 'ENOENT', message: first(stdout), stderr: '' };
      }

      // The common case by far: the failure is the command's own.
      return null;
    },
  };
}
