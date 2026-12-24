# Architecture

Internals: the two processes, the seam a provider kind plugs into, the on-disk
store and its startup pass, the shutdown contract, and the test patterns.

## Two processes, one ownership split

| | Owns | Does not |
|---|---|---|
| **Backend** (`server.mjs`) | config storage, the REST API, the card UI, auto-registration, the tooling-baseline probe | never speaks the System protocol, never proxies a frame |
| **Launcher** (`src/launcher/main.mjs`) | the System protocol: frames, ids, routing, chunking, error codes, timeouts, killing children | never writes to the store, never talks to the backend |

They share **no in-memory state**. The launcher reads the store fresh on every
request frame; the backend is the only writer. A frame-forwarding proxy through
the backend was rejected because the conductor kills and restarts a plugin
backend at any time (`docs/plugins.md` compliance item 7) — a live provider
connection must not die with it.

cc spawns the launcher with `spawn(argv[0], argv.slice(1))`, **no shell**,
carrying the **orchestrator's** environment and no reliable cwd
(the provider spawn in `src/systems/providerConnection.ts`; `SystemRecord` carries no `env` or
`cwd`). Everything the launcher needs is therefore on its argv or computed from
an absolute path — which is what forces the store location below.

## Component layout

| Path | Owns |
|---|---|
| `src/paths.mjs` | the store root, the launcher entry path and the agent kind's files (`agent.py`, the broker and bridge entries, the agent directory, socket, error file and log) — the only place each is spelled |
| `src/store.mjs` | the per-`remoteId` record: read fresh, atomic write, charset |
| `src/migrate.mjs` | the one-shot idempotent startup migration |
| `src/registration.mjs` | auto-registration of one cc System row per registered kind |
| `src/baseline.mjs` | the tooling-baseline probe and its fingerprint cache |
| `src/cards.mjs` | the card view — a record plus a live reachability, composed once for both read surfaces |
| `src/http.mjs` | the HTTP app: headers, the API mount, the built UI or its 503, the plain-text 404/500 tail ("Serving and headers" below) |
| `src/api.mjs` | the REST surface (`docs/protocol.md` has the routes) |
| `src/mcp.mjs` | the MCP tool catalog and `list_remotes`'s two views, text and typed JSON |
| `src/launcher/protocol.mjs` | NDJSON codec, spec-fixed constants, stderr→code table |
| `src/launcher/session.mjs` | the frame loop: handshake, routing, ids, deadlines, one reap per command, shutdown |
| `src/launcher/terminal.mjs` | every pty exec: the marker, output and input credit, held input, the resize relay, close and reap — composed into the session |
| `src/launcher/ptyhost.mjs` | the host pty: the python3 probe and a driver for the vendored `ptyHelper.py` (a byte-for-byte copy of cc's) |
| `src/launcher/shell.mjs` | one shell held open on a target: a script in, its output and status back |
| `src/launcher/pool.mjs` | each remote's file shells: the queue, how many, what happens when one is lost ("The file shells" below) |
| `src/launcher/fileops.mjs` | `readFile`/`writeFile` as scripts, once for every kind |
| `src/launcher/list.mjs` | `listEntries` as one script around one `find`, and the drives of a Windows host |
| `src/launcher/run.mjs` | one command as a process of its own, from its request to its end (`startCommand`): every `exec` that is no file operation, and the baseline probe (`makeRunner`) |
| `src/launcher/completion.mjs` | how a spawned command ended: the completion marks and the verdict |
| `src/launcher/remotes.mjs` | `RemoteSource`: store-backed (production) and flag-backed (conformance) — `lookup` resolves a named target, `list` answers its configured set (`listRemotes`), both from one configuration predicate |
| `src/launcher/kinds/` | one file per kind, plus the registry, the kill-relay script (`reapscript.mjs`) shared by `docker`, `ssh` and `agent`, the one for a Windows ssh host (`winreap.mjs`), and the terminal trampoline (`ptyscript.mjs`) shared by every kind |
| `src/launcher/kinds/sshclient.mjs` | how the `ssh` kind connects: the ssh invocation, the credential, the control directory, opening and closing a connection, and the one function that logs in (`logIn`) |
| `src/launcher/kinds/sshfailure.mjs` | what ssh's own words mean, as an error for cc (`classifyFailure`) |
| `src/launcher/kinds/sshcommand.mjs` | how words become the one string the far shell reads (`remoteCommand`, `wireQuote`), and the scripts in front of a command (`RUN_SCRIPT`, `CHDIR_SCRIPT`) |
| `src/launcher/kinds/windows.mjs` | what is special about a Windows login shell: finding it (`askHost`), getting a command through it (`commandDelivery`), and the words for one that cannot be used |
| `agent/agent.py` | the dial-in agent, one stdlib-only Python file; its `PROTOCOL` block is the agent wire's single source of truth |
| `src/agent/protocol.mjs` | that block, read from `agent.py`; the codec, MACs, key ids, the timings seam, the build id, the bridge's outcome tags |
| `src/agent/broker.mjs` | the broker process: bind order, signals, the tick ("The agent broker" below) |
| `src/agent/listener.mjs` | the broker's TCP port before authentication: pre-auth caps, the `GET /agent.py` sniff, the handshake |
| `src/agent/session.mjs` | one authenticated agent: stream mux, keepalive, replace / stale-key / lost |
| `src/agent/control.mjs` | the broker's unix socket: a bridge's stream, and `status`/`ping`/`stop`/`refusals` |
| `src/agent/bridge.mjs` | one far-side command as a host process the launcher spawns |
| `src/agent/client.mjs` | asking the broker (`queryBroker`), its error file, the agent directory check |
| `src/agent/supervisor.mjs` | the backend's starter: `ensureBroker`, `stopBroker`, `brokerStatus`, `initAgentBroker` |

## The `Transport` seam

A Transport answers only **"how do I reach this target from cc's host"**. It
never touches frames, ids, chunking, error codes, timeouts or file semantics.
The JSDoc typedef is the contract: `src/launcher/kinds/index.mjs`.

Two properties earn their keep:

- **`spawnPlan` is a pure function.** It builds argv and returns; the core
  spawns it. That makes every kind's command assertable in a unit test with no
  docker and no ssh (`tests/capabilities.test.mjs`).
- **`reachability` reads a host-side artifact only** — a `docker inspect` daemon
  query, an ssh ControlPath socket's existence, the agent broker's answer on its
  socket — never in-memory state, so the backend and the launcher can each ask
  independently and get the same answer. It returns a `fingerprint` the
  baseline cache keys on. Its second argument, `{remoteId}`, is passed at its one
  call site (`src/cards.mjs`): `agent` needs it, because its config names
  nothing about its target; `docker` and `ssh` ignore it.

`SpawnPlan.stdinHead` (ssh only) is bytes the far side takes off stdin before the
command starts: a command that cannot be on a Windows host's command line, because
it is too long or because `cmd.exe` reads that line. The core
always gives such a child a pipe, whatever the request's `stdinMode`, and sends
the head first (`startCommand` in `src/launcher/run.mjs`), then the end, unless the
command itself is to have an open stdin. A file shell's is written once, right after
its client starts (`src/launcher/shell.mjs`), and a reap's is its client's input.
`loginShell`, the stored `baseline.loginShell`, tells the kind which form to use.
It is in the `ExecRequest`, in `fileShells`' and `ptyPlan`'s request and in
`reap`'s handle; a caller that omits it gets the form that is safe on any host.
Wire form: `docs/protocol.md` →
"`ssh` — what goes on the wire".

Two more `SpawnPlan` fields say what the child's end proves:

| Field | Meaning | Effect |
|---|---|---|
| `client` | the child is a transport's client, not the command (`docker`, `ssh`, `agent`) | killed by a signal the launcher did not send: a lost connection |
| `marked` | the far side prints the completion marks with `ExecRequest.nonce` | the marks give the answer, not the child's exit status |

See "How a spawned command's end is known" below.

Two optional members are ssh's only, for a host that may be Windows. `askHost(run, script)`
runs the baseline probe and finds the `loginShell` to store. `hasDrives(loginShell)` has the
session add the drives to a listing of `/` (`src/launcher/list.mjs`), unless it is `posix`.

Two more are ssh's only, for the connection its commands share. `ensureConnected(config)`
opens it when it is not up; `refused(config)` answers with the refusal that is on file. See
"The login rule".

**The route of an `exec`**:

1. `Session.handle`: which remote, is it switched on, was its login refused.
2. `Session.#exec` registers the id and arms the deadline.
3. `Session.#whenConnected` waits for the shared connection, outside the chain that keeps
   frames in order. A kind without `ensureConnected` goes on in the same tick.
4. `startCommand` spawns the plan and says how it ended.
5. `Session.#ended` writes one frame, and reaps if the command was lost.

A `signal`, `close`, `detach`, `timeoutMs` or shutdown before step 4 means the command never
starts: no process, no reap, and the answer it would have given a running one. A terminal
takes the same step 3 (`Terminals.open`); `input` is held, and a `resize` is the size it
opens at.

**Adding a kind is one file under `kinds/` plus one line in `kinds/index.mjs`.**
Nothing in `registration.mjs` or `store.mjs` changes.

`reap(config, handle)` is where protocol MUST 3 lives for a kind whose children
are not its OS descendants. `handle` carries the host child's pid and the
per-exec `token` — the core generates the token and passes it in the
`ExecRequest`, but never injects it into the environment itself, so a
frame-supplied `env` (which **replaces** the environment) is never polluted; a
kind that needs it puts it on the far side inside its own `spawnPlan`.

`reap` may **throw**, and that is part of the contract: a kind that cannot prove
its relay reached the far side must say so rather than return quietly. The core
reports it and carries on. It resolves to how many processes it ended, which decides
whether a later trigger sends another ("Shutdown and reaping"). For a caller's own command `handle`
also carries `anyProgram`; the typedef says what for.

`connect(config)` / `disconnect(config)` are **required on every registered
kind** — they are the operator gate's per-kind side effect, not a multiplexing
feature, so a kind with nothing to open still implements them. Nothing in the
frame loop calls them; the backend's two gate routes and the live fixtures do.
**The typedef at `src/launcher/kinds/index.mjs` is the single home** for what
they govern, what may throw, and what the backend does when one does — read it
there rather than here.

`fileShells(config, {remoteId, loginShell})` is **pure** and required on every kind. It
says how one pool gets its shells on the target: `plan(token)`, the argv of one
long-lived `/bin/sh`, with the token in its environment; and, for `ssh` alone, `open` and
`close` for the connection they share. See "The file shells" below.

`classifyFailure(config, {code, stdout, stderr, stderrTail, terminal, loginShell, started})` is **optional** and reads the
*transport's* own error vocabulary — a docker daemon response — turning a
non-zero exit into a named protocol failure instead of an `exit` frame. Only the
kind can own it: for a stopped container the store record exists, so
`remotes.mjs` resolves the target happily and the failure appears solely as a
non-zero exit of the docker CLI. It is consulted wherever a client can fail, so one
implementation covers `exec`, a file shell that does not open and the baseline probe:
`startCommand` in `run.mjs` (which keeps a bounded head of each stream for it, and a
bounded TAIL of stderr) and `openFailure` in `shell.mjs`. The tail exists for `agent`, whose own diagnostic (a session lost
mid-command) comes AFTER the command's output; the other kinds ignore it, except that
ssh reads it for a terminal that ended before it started (`terminal: true`, with the
remote's `loginShell`) on a host that may be Windows. Returning `null` — the common
case, and every kind without the member — leaves behaviour exactly as it was.

`ptyPlan(config, req)` is **optional** and **pure**, with
`ptyMode` (`'exec'`/`'child'`) and `ptyResizeRelay`. `req` is the terminal as asked for
(`PtyRequest` in `kinds/index.mjs`), with `nonce`, its marker secret. The kind gets the
far-side command and its `answers` from the shared `trampoline` (`kinds/ptyscript.mjs`)
and wraps the command in its client, which the pty helper then runs under a host pty.
`answers` says what `src/launcher/terminal.mjs` types when the far side prints each
marker: the environment on `OVERLAY`, and for ssh to a Windows host also the command on
`COMMAND` and a go on `STARTED`. A kind without
it never advertises `pty`. See "Terminals" below.

**`ExecRequest.env` is THE FRAME'S OWN `env`**, with `null` meaning "inherit the
**far side's**". The core never substitutes its own `process.env` for an absent
field: cc sends no `env` on **any** `exec` it issues — its own plumbing and a
caller's command alike (§7) — so every command runs in the provider's own
environment, and collapsing the two would run every derivation inside a
container with cc's host PATH. Each kind composes with the shared `execEnv`
(`kinds/config.mjs`), which is also where `CC_REMOTE` is overlaid — **after** the replacement, so the provider's binding beats a
frame-supplied value.

## The `host` kind

`kinds/host.mjs` execs directly on cc's own machine. It is **not** one of
`REGISTERED_KINDS` and never gets a cc System row.

**Why it exists.** Two reasons, each load-bearing on its own:

1. **It is the only far side that reaches the test process's own filesystem.**
   cc's suite "builds its fixtures with node's own `fs` and then asks the
   provider about them, so it verifies a provider that reaches **the same
   filesystem as the test process**" (`systems-protocol.md` §10). A docker or
   ssh target does not. `CC_CONFORMANCE_REMOTE_ID` fixes *addressing*, not
   *filesystem identity*, so binding a docker target to a named handle does not
   substitute. The same requirement makes `host` the far side for two of our own
   suites: `tests/fileops.test.mjs` (the only real-shell proof the generated
   read/write scripts are correct rather than just the host-side parse) and
   `tests/baseline.test.mjs` (the only proof `PROBE_SCRIPT` is valid POSIX sh).
   Both are deterministic, with no docker and no network.
2. **`npm run conformance` drives the battery through the SHIPPED launcher** —
   `tests/conformance.mjs` runs `[node, src/launcher/main.mjs, --kind, host]` —
   so it exercises arg parsing, kind dispatch, the frame loop, routing and the
   shutdown path. A transport exercised directly would prove none of that.

**The rejected fourth option, recorded so nobody re-litigates it.** Demoting
`host` to a *test-only* provider entry point (not a shipped `--kind`) is
launchable — `CC_CONFORMANCE_PROVIDER` takes an argv, never a registered cc
kind — but it fails reason 2: it would prove the transport speaks the protocol,
not that the shipped launcher does. Recovering that means importing `main.mjs`
from the entry point, which is `--kind host` with extra steps and a second code
path to keep correct.

**The old justification was FALSE and has been deleted.** It held that an
always-`remotes:true` kind was permanently barred from the suite's core
capability configurations. Three measurements at cc `8b7b10bf` refute it: `IS_REFERENCE_PROVIDER` is an
*identity* gate (`!process.env[PROVIDER_ARGV_ENV]?.trim()`), not a shape gate;
`assertNegotiatedCapabilities` deep-equals the whole object only for the
reference provider and otherwise loops `TOGGLED_CAPABILITIES`, which derives to
`processGroupSignal` alone, tolerating `remotes`/`remoteDescriptors` as a
superset; and `CAPABILITY_CONFIGS` is **two** configurations, not three. `host`
unlocks **zero** rows a bound `docker` would not — see the skips below.

**The guard, and a DEVIATION FROM THE PLAN.** The plan required **two**
conditions: an env seam **and** at least one mandatory
`--remote <id>=<absolute root>` fence. The mandatory fence is unimplementable,
and the reason is on **our** side of the wire, not cc's: `CAPABILITY_CONFIGS`
pass no flags at all, so no `--remote` reaches us in the core battery, so
`hostUnfencedRefusal()` fires and the launcher exits 2 **before any frame**.
Every core configuration would die at the launch, not at an assertion — killing
reason 2 above.

What ships is two seams that split along the *risk* instead:

| Launch | Needs |
|---|---|
| `--kind host --remote a=/some/root` | `CODE_SYSTEM_ALLOW_HOST_KIND=1` |
| `--kind host` (serves unfenced) | that **plus** `CODE_SYSTEM_ALLOW_HOST_KIND_UNFENCED=1` |

**No shipped code path sets the second one** — only tests do (`conformance.mjs`,
`hostkind.test.mjs`, `capabilities.test.mjs`). That property, not the number of
setters, is what to preserve when adding a test. So a hand-registered row needs
someone to have deliberately exported a variable **with `UNFENCED` in its name**
into the orchestrator's environment.

**What the seams actually buy — the weaker, true claim.** A cc System row's
`launch` is a `string[]` cc validates only for **shape** and **reachability**:
`validateLaunch` (`appSettings.ts`) checks it is a non-empty array of non-empty
strings, and `verifySystemLaunch` proves it works by *spawning it and
handshaking*. `getSystems()` then reads it back with no content check and
`resolveSystem` spawns it. There is **no allow-list and no path check anywhere**
— nothing constrains *which* executable an argv names. So anyone able to
register a System row can already have cc spawn an arbitrary argv on cc's host,
and these seams are **not** what stands between an attacker and host execution.

What `--kind host` genuinely adds over "some arbitrary argv" is narrower: it
turns a one-shot argv into a **standing, documented, protocol-speaking exec
service** any cc project can be pointed at via its *Remote* field. The two env
seams are **defence-in-depth against our own auto-registration bug** — a `host`
row escaping `desiredRows()` — and against a user hand-registering `--kind host`
without understanding it. They stop a **misconfiguration** becoming that
service; they do not stop a **compromise**. The `REGISTERED_KINDS` omission is
the separate half: it is what stops *us* ever creating such a row. Neither is a
capability check. (`kinds/host.mjs`'s header says the same thing; the two used
to contradict each other and no longer do.)

Failure is **stderr + exit 2 before any frame**, so cc's registration answers 502
quoting it, which `registration.mjs` surfaces verbatim. Both seams are pinned by
`tests/hostkind.test.mjs`, which carries a note saying the single-condition guard
is deliberate — so an attempt to "restore" the plan's version reads the reasoning
instead of just a red test.

**The `--remote` fence is LEXICAL, not containment.** It is `path.relative`
against the root with no `realpath`, so a symlink inside the root points wherever
it likes and is not refused. This is deliberate and not worth fixing: on `host`,
`exec` is arbitrary by design (`cat` reads the same file), and the fence exists
only for the test vehicle — production `docker`/`ssh` remotes carry no root at
all. **Neither `docker` nor `ssh` treats it as a containment primitive, and a
future kind must not either.**

**Its capabilities are DERIVED FROM ITS FLAGS, and that is load-bearing.**

| Capability | `host` |
|---|---|
| `processGroupSignal` | `true` unless `--no-process-group-signal` |
| `remotes` | at least one `--remote` given |
| `remoteDescriptors` | at least one `--mirror` or `--exclude` given |
| `remoteListing` | follows `remotes` — derived in `src/launcher/main.mjs`, since `FlagRemoteSource` lists exactly the `--remote` ids it routes |

This is the shape cc's own reference provider uses (`remotes:
this.#opts.remotes.size > 0`, the hello capabilities block in
`referenceProvider.ts`), and the suite's assertion message states the intent:
*"the flags the provider was launched with are what it advertises"*. Bare `host`
equals `CAPABILITY_CONFIGS[0].caps` verbatim and `--no-process-group-signal`
equals `CAPABILITY_CONFIGS[1].caps` verbatim — because they are derived, not
hardcoded. A kind that hardcoded any of them would fail the deep-equal the
reference-provider path makes.

### The launch surface the suite appends

`systems-protocol.md` §10 → **"The launch surface — what the suite sends beyond
the wire contract"** is now the authority, and it is complete: cc card 2026-0313
landed and closed the gap this section used to record as pending. Do not
re-derive the list from cc's `referenceProvider.ts`; read §10's table.

What it obliges a provider being verified to do:

| Flag / variable | The provider must |
|---|---|
| `--no-process-group-signal` | signal the direct child only |
| `--remote <id>=<absolute root>` | **serve that target** — the id is its whole address; an unknown or absent id is an id-addressed `ENOREMOTE`. Advertising `remoteListing`, its `remoteList` is exactly the `--remote` ids. An id failing cc's `remoteIdDefect` is refused at launch (exit 2) |
| `--mirror <[id=]absolute root>` | answer `describeRemote` with that `mirrorRoot` |
| `--exclude <[id=]absolute path>` | add that path to the same descriptor's `exclude` |
| `CC_REMOTE=<id>` | be in the environment of **every child an `exec` starts** |

Each capability is advertised **iff** at least one of its flags is given, which
is why ours are derived rather than declared. A provider that accepts a flag and
ignores it fails the rows the flag toggles; one that exits on an unknown flag
fails that whole configuration at the handshake. Neither is skipped.

**THE `--remote` ROOT IS NOT A FENCE THE SUITE ASKS YOU TO ENFORCE.** §10's table
says so in the row itself — *"the root is where the suite places that target's
fixtures, **not a fence it asks you to enforce**"* — and cc's own architecture
doc says the reference provider's root fence is *"this provider's property, not
a protocol obligation"*, exercised by no row in the suite. **`docker` implements
no root fencing, and neither does `ssh`.** Our
`host` kind fences because a test vehicle on cc's own machine needs a misroute to
be *refusable*, not because the battery demands it — and production
`docker`/`ssh` remotes carry no root at all.

### What a third-party run does NOT verify

These rows skip for **any** third-party provider, all gated on
`IS_REFERENCE_PROVIDER`. They are identical for `host` and for a bound `docker`,
and their printed reasons are the list of what the run does not check:

| Test | Printed reason |
|---|---|
| `a provider that does not advertise remotes is never handed a remoteId` | `cc-side fixture, pinned to the reference provider: asserts what CC does, not what a provider does` |
| `a provider without the capability advertises no mirror` | same |
| `CC_CONFORMANCE_REMOTE_ID binds the fixture handle, and an explicit remoteId still wins` | `asserts the unset default` |
| `every code in the taxonomy is produced by a real failure somewhere in this suite` | `counts producers across rows a third-party run skips` |
| `a provider without remoteListing refuses listRemotes EUNSUPPORTED, id-addressed` | `a provider that does not advertise a capability may ignore its frame (§2); the reference provider refuses it` — `tests/hostkind.test.mjs` pins our absent behaviour instead |

A skip not in this table, or a different reason string, means the harness
changed and this section needs re-checking. The two `listRemotes` enumeration
rows are **not** skipped on `host`: it advertises `remoteListing` whenever it is
given `--remote`, which those rows pass.

### The bound conformance run

`docker` and `ssh` always advertise `remotes`, `remoteDescriptors` and
`remoteListing`. That does not bar them from the battery: `CC_CONFORMANCE_REMOTE_ID` binds every
fixture handle to one named target, and the third-party capability assertion
tolerates `remotes`/`remoteDescriptors`/`remoteListing` as a **superset**. Card 2026-0014 landed
the rig — `npm run conformance:docker` — so the shipped `docker` transport is
**measured** under the battery's own fixtures rather than generalised to from
`host`. Every measurement behind this section is in
`.wiki/gotchas/bound-conformance.md`; the design is here.

**What the rig is.** `tests/conformance-docker.mjs` establishes filesystem
identity by measurement, starts one container, probes the tooling baseline,
seeds one store record, runs cc's suite, parses the reporter's output and
compares it against a manifest. `tests/ccCheckout.mjs` holds everything it
shares with the `host` runner: the `CC_CHECKOUT` gate, the drift check, the
spawn, and the parse. `tests/boundConformanceFixture.mjs` owns identity;
`tests/boundConformanceExpectations.mjs` owns the manifest;
`tests/boundconformance.test.mjs` covers the pure halves of all three in
`npm test`, with no docker.

**The `TMPDIR` seam is what makes it possible.** cc's suite builds its fixtures
with node's own `fs`, rooting every one at `os.tmpdir()` — which reads `TMPDIR`
on every call. Pointing it at a directory the container also sees redirects the
fixtures with **no edit to cc**, and it survives cc's own run isolation because
`tests/safeStoreRoot.mjs` derives its `REAL_TMP` from `os.tmpdir()` too.

**The container's shape, and why each argument is there.** `--user
<uid>:<gid>` — the suite's `EACCES` row chmods a file to `000` and requires the
refusal, and a default `node:24-slim` runs as root, which reads it. `-v <host
path>:<container path>` of the repo's gitignored `.conformance-tmp` — **a `-v`
source path is resolved by the daemon, on the host**, so only paths that exist
on the host are bindable; `/tmp` in this container is its own overlay and is
not, while the workspace bind is. Both halves of that pair are measured and
cross-checked (`docker inspect .Mounts` against `/proc/self/mountinfo`), never
literals. `--pid=container:<self>` — cc's suite records a grandchild's pid from a
command the **far side** ran and then SIGKILLs that number in **its own**
namespace; sharing the namespace is what makes those the same pid. **A daemon
that refuses it aborts the run**, because an unoccupied low pid range is luck and
not a guard; `CODE_SYSTEM_ALLOW_UNSHARED_PID=1` is the deliberate override. The
runner prints the observed far-side pid and what this namespace called it either
way, so a killed-something-else event is attributable.

**The manifest is one table doing both jobs.** Anything not listed must PASS;
anything listed must produce exactly its listed outcome, verbatim skip reason
included; and a listed row that starts passing is **red**, because a manifest
that only catches regressions has stopped discriminating. Every entry carries a
mandatory `cause` that must **cite** a file or a spec section, and the module
throws at import without one — a length floor alone is gameable, which would make
"a bare 'expected to fail' cannot be added" untrue.

**Three independent guards, catching three different things.** `compareOutcomes`
is per-row; `checkTally` cross-checks the parse against the reporter's own
arithmetic, catching a corrupt or empty parse; and `checkTotal` pins the
battery's **absolute size**. The third is not redundant: the first two are both
relative to what the run reported, so a row VANISHING from cc's suite moves the
parse and the tally together and is invisible to both — the gate would simply
cover one row less and stay green. `checkTotal` is red in both directions,
because a vanished row and a new row are the same event.

**Interruption is handled, `kill -9` is not.** SIGINT/SIGTERM/SIGHUP tear down
and re-raise; a `kill -9` of the runner leaks the container and the scratch, and
the sweep is `docker ps -a --filter name=code-system-test-boundconf` plus
`rm -rf <repo>/.conformance-tmp`.

**The two structural non-coverages, with their causes.**

1. **`processGroupSignal`.** `src/launcher/kinds/docker.mjs` hardcodes `false` —
   a locked decision, argued below under "The `host` kind" and in
   `.wiki/gotchas/docker-exec-transport.md`. `CAPABILITY_CONFIGS[0]` passes no
   flags and requires `true`, and §10's third-party relaxation covers
   `remotes`/`remoteDescriptors`/`remoteListing` only, so **two rows of that configuration fail
   and neither is skipped**. §10 names our exact shape — a provider that accepts
   `--no-process-group-signal` and ignores it — as failing rather than skipping.
2. **The `--remote`/`--mirror`/`--exclude` rows** — the two `listRemotes`
   enumeration rows included, since they launch with `--remote`.
   `src/launcher/main.mjs` refuses those flags for a store-backed kind with exit
   2 before any frame, so the rows that launch their own provider with them never
   handshake. Deliberate, and not a gap to close: a flag-backed target source on
   a shipped store-backed kind would be a **second remote path around the single
   `ENOREMOTE` chokepoint** in `StoreRemoteSource.lookup`. The refusal stands now
   that `docker`/`ssh` do answer `describeRemote`: their advertisements come from
   `record.mirror` in the store, not from argv.

Related, and off-spec but legitimate: §10 says `CC_CONFORMANCE_REMOTE_ID`
presupposes `--remote`, and this run passes none. It clears the harness's
bound-run precondition only because `StoreRemoteSource.hasRemotes()` is constant
`true` — the constant is the reason it is legitimate.

**`ssh` does not inherit the result, and needs its own card** — the two kinds'
residues differ in exactly the axis the battery stresses hardest. The argument is
in `.wiki/gotchas/bound-conformance.md` → "`ssh` does NOT inherit this result".

**What the seam carries, and what it does not.** `protocol.mjs`, `session.mjs`
and `fileops.mjs` are kind-agnostic and `spawnPlan` is pure, so **`host` passing
the core suite proves the core's LOGIC for every kind.** The per-kind residue is
argv construction, `reap` and `classifyFailure` — covered for `docker` by unit
tests on the pure `spawnPlan`, `tests/docker-live.test.mjs` against a real
container, and now the bound run; and for `ssh` by `tests/sshkind.test.mjs` plus
`tests/ssh-live.test.mjs` against a real sshd.

**It does not carry the core's ASSUMPTIONS ABOUT WHEN A TRANSPORT MAY SPEAK, and
the bound run proved that with a real defect.** Card 2026-0016's hole is inside
the supposedly kind-agnostic `session.mjs` — it streams a child's stdout before
the exit code lets `classifyFailure` see it — but it is TRIGGERED by a per-kind
property the seam does not describe: where a wrapper CLI puts its own
diagnostic. `host` cannot reach it, and not by luck: node raises `ENOENT` inside
the spawn itself, so a `host` exec that never starts emits zero stream frames and
lands exactly in the "the error fires before any data" case cc's collector
assumes. Read the seam as covering logic, not as covering every interaction
between kind-agnostic code and a kind's own timing.

**Run cc's suite against a CLONE of the pin, never against a live cc worktree.**
Both conformance runners run cc's own test runner with `cwd: <checkout>`
(`tests/ccCheckout.mjs`), so `CC_CHECKOUT` must not point at a checkout somebody
else is working in:

```sh
git clone --no-hardlinks <cc-checkout> /tmp/cc-pin && git -C /tmp/cc-pin checkout <pin>
ln -s <cc-checkout>/node_modules /tmp/cc-pin/node_modules   # or: npm install in the clone
CC_CHECKOUT=/tmp/cc-pin npm run conformance
```

**Do not add a flag to docker or ssh to fake `remotes:false`.** That would be a
test-only divergence in the one field cc negotiates on, and cc's own harness
says so (`referenceProviderHarness.mjs`, the `assertNegotiatedCapabilities`
note). It is also unnecessary — a bound run needs no such lie.

**Two standing obligations for any kind, both now discharged by both
transports:**

1. **Every config field that becomes an argv OPERAND must reject a leading `-`**
   (`operand()` in `src/launcher/kinds/config.mjs`). `docker`'s `container` and
   `ssh`'s `host` and `user` do, and both `spawnPlan`s really do place their
   operand after a `--`. A leading dash turns an operand into an option —
   `container: "-v /:/host"` is argument injection against `docker`, and
   `host: "-oProxyCommand=…"` against `ssh` — and the refusal belongs in
   `validateConfig`, not in `spawnPlan`, so a bad value never reaches the store.
   **`ssh` needs a second terminator as well**, for `env`'s option section;
   see `docs/protocol.md`.

   **A field that becomes a FLAG'S ARGUMENT is the other case, and must not use
   `operand()`** — `docker`'s `user` (the card's **Run as** → `docker exec -u
   <value>`) is the one today, and is a different field from `ssh`'s `user`. A
   flag consumes the next argv element whatever it begins with, so `operand()`'s
   refusal would tell the operator two untrue things about their field. Such a
   field is still validated — by the kind, to that field's own shape
   (`IDENTITY_RE`), which refuses a leading `-` among much else — and `spawnPlan`
   emits the flag and its value as **two** argv elements, left of the `--`. The
   rule a kind author needs is therefore: decide which of the two a new field is,
   and take the matching treatment; `docs/protocol.md` → *Config values that
   become argv* is the full statement.
2. **`exclusive`'s remaining gap is a check-then-act race on a target shell that
   ignores `noclobber`** — not a routine truncation, because the script's
   `[ -e ]` pre-check is a plain `test` no shell can ignore. Scoped, measured
   against both live targets, and accepted rather than hardened: see
   `docs/protocol.md` → "What `exclusive` does and does not guarantee".

#### The agent bound run

```sh
CC_CHECKOUT=/path/to/code-conductor npm run conformance:agent
```

`tests/conformance-agent.mjs` starts a broker on `127.0.0.1:0` over a scratch
store, a real `agent.py` on this machine, seeds an enabled `agent` record, waits
for it to read connected, probes the tooling baseline through it, then runs
cc's suite through `--kind agent`. Because the agent runs
locally, filesystem identity and the PID namespace are shared **by
construction** — nothing to prove, unlike the docker rig. It **refuses to run
as root** (cc's EACCES rows) and fails if the agent session did not survive the
whole run.

Its manifest, `tests/agentConformanceExpectations.mjs`, was **filled from a
measured run**: each entry quotes the assertion that failed and cites the code
forcing it, checked by the same `validateExpectations` / `compareOutcomes` /
`checkTotal` as docker's, and `tests/boundconformance.test.mjs` pins it against
the captured report (`tests/fixtures/agentSpecReport.txt`). Against docker's manifest it differs by passing
rows alone, each the kind's own doing: the terminal's exit signal (`ptyMode: 'exec'`),
`exec NEVER rejects` (the never-started message is the streamed stderr) and
input credit (`PROTOCOL.ptyInputWindowBytes`).

## The config store

**Location:** `$CODE_SYSTEM_STORE`, else `<os.homedir()>/.code-system`.
Resolved in `src/paths.mjs` and nowhere else.

Not under cc's store because the launcher's environment carries no
`PROJECTS_ROOT` and its cwd is cc's — a home-relative absolute path is the only
thing both processes compute identically from nothing. It is also right on the
merits: a container or an ssh host is a fact about the *host machine*, not about
one cc store, so two cc servers on the same box see the same remotes.
`CODE_SYSTEM_STORE` exists for test isolation.

```
<store>/remotes/<remoteId>.json      one file per remote
<store>/quarantine/<id>.<stamp>.json what the migration could not read
```

One file per remote, not one catalog: a per-frame lookup is one small read
instead of a parse of every remote, two concurrent writes cannot clobber each
other, and delete is an `unlink`. The record's fields are in
`makeRecord` (`src/store.mjs`); `config` is **opaque** to the store and owned by
the kind's `validateConfig`.

**`readRemote` is the single read validator**, and a refusal is a named
`reason`, never a guess:

| `reason` | When | Moved aside at startup |
|---|---|---|
| `invalid-id` | the requested id fails `REMOTE_ID_RE` | — |
| `absent` | no `<id>.json` | — |
| `unreadable` | the file exists but cannot be read (permissions, I/O) | no: a host problem |
| `malformed` | not JSON, or not a JSON object | yes |
| `too-deep` | parses, but nests past `MAX_RECORD_DEPTH`. A record far deeper (measured at 5 000 levels) still parses but cannot be re-serialised, which would fail every surface that serves it — the whole listing, not one card — and `writeRemote` | yes |
| `schema` | `schema` is not `SCHEMA` | yes |
| `id-mismatch` | the record's `remoteId` is not its filename stem. The file is addressed by its name, so a copy of `a.json` saved as `b.json` would otherwise serve a second card for `a` whose Delete removes the real `a` | yes |

A refused record is still listed, as `{remoteId: <stem>, broken: {reason,
message}}`: one broken card on REST and one `not readable` line on MCP.

**`mirror` sits beside `enabled`, not inside `config`**, and for the same reason:
it is **kind-agnostic operator policy**, not connection details the kind owns.
`null` means the remote advertises nothing. Keeping it out of `config` also keeps
it out of `sameConfig` (`src/api.mjs`), so editing a mirror — which names the
same target — does not reset the gate and the baseline the way a config change
does. Validated once, at the API's front door, by `src/mirror.mjs`.

**`baseline.loginShell`** (ssh only) is how a command string has to be sent to
this host; its values are the `LoginShell` typedef in
`src/launcher/kinds/index.mjs`. Absent is the one spelling of "not determined", and
a record without it is served, so none needs migrating. It is reset with the rest of
the baseline by a config change. Only `posix` lifts the protections against
`cmd.exe` and has cc's listing of `/` sent as it came.

**`maxChannels` sits beside `mirror`**, for the same reasons: the remote's
number of file shells (see "The file shells") is kind-agnostic operator policy, and
it is outside `sameConfig`, so changing it resets neither the gate nor the
baseline. It is **written only when set** — absent is the one spelling of "the
default", so no record needs migrating and no `null` form is ever stored. Only a
kind flagged for it (`hasChannelPool`) accepts a non-null value. Validated at
the API's front door by `validateMaxChannels` (`src/launcher/pool.mjs`).

**"Read fresh per operation" is achieved by having no cache at all.**
`readRemote` is `readFile` + `JSON.parse` on every call, with no memoisation and
no `fs.watch`. That absence is the mechanism: the launcher holds no remote state
between frames, so there is nothing for the backend to invalidate. Pinned by
`tests/store.test.mjs` → *"there is no cache"*.

**Writes are backend-only and atomic**: a unique temp beside the target
(`<id>.json.<pid>.<seq>.tmp`), `fsync`, `rename` over, unlink on any failure.

### The operator gate (`record.enabled`)

**Where it lives, and why the store rather than memory.** The backend and the
launcher are different processes — cc spawns the launcher per System row — so a
gate in backend memory would never reach it. As a store field it inherits the
no-cache property above: `readRemote` is `readFile` + `JSON.parse` per call and
`lookup` runs on every request frame, so **a toggle flipped in the UI is visible
to the very next frame**, with no restart, no IPC and nothing to invalidate. The
absence of a cache *is* the mechanism. `tests/gate.test.mjs` pins it end to end
in one launcher process, both directions.

**Where it is enforced: exactly one site.** `gateRefusal(rec)` inside
`StoreRemoteSource`'s private configuration predicate `#configured`
(`src/launcher/remotes.mjs`), reached through `lookup()`, which `session.mjs`
calls once for all four routed REQUEST frames and nowhere else. The same
predicate is what `list()` filters with, so `listRemotes` **reports** the gate —
a switched-off remote is out of the configured set — but never enforces it on
an operation. Follow-on frames
(`data`, `end`, `signal`, `close`) are addressed by an id already bound to a
remote, so nothing slips past — a `writeFile` was gated when it opened. The wire
shape and the `ENOREMOTE` argument are in `docs/protocol.md` → `remoteId`
routing; they are not restated here.

**It runs before `baselineRefusal`.** A switched-off remote must say *switched
off*, not *fails the tooling baseline*.

**Three things are deliberately NOT gated**, each for its own reason:

| Not gated | Why |
|---|---|
| `Transport.reachability` | it queries a host-side artifact only (`docker inspect`, the ControlPath socket) and never the target, and it is how a disabled card still shows probed reality |
| `Transport.reap` | it does not pass through `lookup`, and gating it would abandon far-side processes at shutdown — the MUST 3 leak. An operator disabling a remote *over live work* is the reachable form of that hazard, and is what the test drives |
| `FlagRemoteSource` | it reads no store, so it has no record to carry a gate. That is why cc's conformance suite (`--kind host`) is unaffected **by construction** rather than by luck — proven twice: a unit test, and an actual suite run |

**The backend has one path that must be gated separately.** The tooling-baseline
probe execs INTO the target but runs in the backend, bypassing `lookup`
entirely, so `enabled` is part of `refreshBaseline`'s condition
(`src/baseline.mjs`). A disabled remote is never probed.

### The card UI

A React + Vite + Tailwind v4 + shadcn/Radix page under `frontend/`, following
cc's reference setup (`docs/plugin-ui.md` Part 3 in a code-conductor checkout).
`npm install` builds it into `frontend/dist` (the `prepare` script); the backend
serves that build ("Serving and headers" below).

| Path (under `frontend/`) | Owns |
|---|---|
| `index.html` | the shell. `<head>` order: `../../pluginBridge.js` (blocking, first), `../../pluginTheme.css`, `theme-init.js`, `./src/main.tsx`. The two host links are relative (page served at `/plugins/<id>/`), so they resolve under any URL prefix cc is served from |
| `public/theme-init.js` | standalone only: follow the OS theme. Returns at once when the bridge has set `data-cc-theme` |
| `src/index.css` | Tailwind, cc's `@theme inline` block verbatim, the safe-area padding, and the identity-stripe set (`--cs-stripe-N`, `.stripe-N`) |
| `src/cc-theme-fallback.css` | a one-time snapshot of cc's `web/src/themeTokens.css` inside `@layer base`, so the page is legible standalone. Embedded, cc's unlayered `/pluginTheme.css` wins. Never re-synced |
| `src/lib/cardState.mjs` | **pure, DOM-free, plain JS with JSDoc**: every decision a card or form makes — the gate/probe vocabulary, the alerts, the drafts (`createDraft`, `editDraft`, `switchKind`, `mirrorDraft`), the request bodies (`submitRequest`, `remotePath`), `registrationView`, `stripeClass`, the routing, the mirror form↔wire conversion and the channel-cap payload (`maxChannelsPayload`) |
| `src/lib/api.ts` | `api(path, init)` + `ApiError` + `json(method, body)`. Throws on a `/`-led path; every request is `cache: 'no-store'` |
| `src/lib/useRemotes.ts` | the polled data (`GET api/remotes` + `GET api/registration` in parallel) and `refresh()`; `POLL_MS` |
| `src/lib/tone.ts` | the status palette: `TONE`, `DOT`, `GATE_ON_BUTTON`, `DANGER_BUTTON` |
| `src/lib/types.ts` | the wire shapes the UI reads |
| `src/App.tsx` | the state owner: route, draft, notice, busy map, in-form error, pending delete; `go`, `runAction`, `gateAction`, `submitForm` |
| `src/components/` | `AppHeader`, `RegistrationPanel` (notices + registration banner), `RemoteCard` / `BrokenCard`, `CardBoundary`, `CredRow`, `RemoteForm`, `HintTip`, `DeleteDialog` — wiring only |
| `src/components/ui/` | components copied from cc's `web/src/components/ui/`, plus `src/lib/{utils,modalFocus,textEntry}.ts`. A copy is ours; nothing syncs it |

**`cardState.mjs` is the test seam.** It stays plain JS so `node --test` runs it
with no build (`tests/cardstate.test.mjs`); TypeScript imports it through
`allowJs` (`checkJs` off), reading its JSDoc types. `tests/frontend.test.mjs`
asserts it touches no browser global — the moment it does, the seam is gone.

**One record costs at most one card.** Every table lookup keyed by a record field
(the kind's probe words, disagreement text and gate note in `cardState.mjs`; the
kind icon and baseline badge in `RemoteCard`) goes through `cardState.mjs` →
`own`, so a prototype-named kind reads as an unknown one. And each card renders
inside a `CardBoundary` (`src/components/CardBoundary.tsx`): a record that still
throws while rendering is drawn as a broken card — its id, *"This card could not
be shown: <reason>"*, and Delete — and is tried again when the record or its open
form changes. `App` has no page-level boundary because nothing above the cards
renders record content.

**Colour roles** (`src/lib/tone.ts`, pinned by `src/palette.test.tsx`): status is
`success` / `warning` / `destructive` and never `primary`; the `primary` fill
(Button `variant="default"`) is a form's Create/Save only. A card's Connect is an
outline button tinted `success`, Disconnect and Delete outline tinted
`destructive`. The kind badge is `outline` plus a lucide icon (`BoxIcon` docker,
`TerminalIcon` ssh).

**The identity stripe.** Each working card has a 6px left border whose colour is
`stripeClass(remoteId)` — the id's hash reduced to one of `STRIPE_COUNT` fixed
classes, `stripe-0`…`stripe-N`. Each class reads one named property
`--cs-stripe-N`, declared in `index.css` for `:root` (light) and `.dark` — the
plugin's only custom properties, categorical hues with no host equivalent. No
content reaches a class or a `style`. A broken card's stripe is
`border-l-destructive`, the add tile's `border-l-muted-foreground`.

**Field explanations are tooltips** (`HintTip`, `src/components/HintTip.tsx`).
The form prints no hint paragraph: each descriptor `hint`, the Remote id text, the
mirror texts and the edit note's detail are a `role="tooltip"` body behind a "?"
button.

- **Linking:** the "?" and the field's own control carry `aria-describedby`
  (`<inputId>-tip`; `f-note-tip` for the edit note; `f-mirror-on-tip` on the
  mirror checkbox). The body is always in the DOM, `hidden` until shown.
- **Visibility is derived in JS:** `!dismissed && (open || kbd || (hovered && hoverCapable))`.
  `open` is the tap/click toggle; `kbd` is a focus no `pointerdown` preceded;
  hover counts only where `matchMedia('(hover: hover)')` matches.
- **Escape or a click on the body** sets `dismissed`. It holds until focus leaves,
  a `mouseenter` while unfocused, a fresh focus, or a click on the "?".
- **Not Radix Tooltip:** it unmounts its content while closed (breaking the
  input's `aria-describedby`) and does not open on tap.
- The tip is absolutely positioned under its `relative` label row; cards do not
  clip overflow.

**The Advanced group** (`RemoteForm`) is a native `<details>`, and it holds **three
kinds of member**:

- an **advanced config field** — a `configFields` entry flagged `advanced: true`
  (docker's `user`; ssh's `port`, `password`, `identityFile`). One `configField(f)`
  builder renders every config field; flagged ones go here instead of into the
  connection block. Validated and stored like any connection field, so
  **changing it resets the gate and the baseline** (`sameConfig`, `src/api.mjs`).
- the **mirror form** — a Radix checkbox (`f-mirror-on`) gating a root input and an
  exclude textarea. The draft holds **form state** — `{on, root, exclude}` with
  `exclude` as raw newline-separated text — and `mirrorPayload` / `mirrorSummary`
  convert to the wire shape and the card badge. **Changing it resets neither**.
- the **channel cap** (`f-max-channels`, "Max parallel channels") — rendered only
  when the kind's descriptor serves a `channelCap`. The draft holds the raw text
  (`''` is the default); `maxChannelsPayload` omits it on create, sends `null` on
  edit, a number for digits and the trimmed text otherwise, so the backend is the
  only validator. Placeholder and hint are built from the served `channelCap`.
  **Changing it resets neither**.

**Open state lives in the draft, not in the checkbox.** `draft.advancedOpen` is
`false` from `createDraft` and `advancedOpenOnEdit(remote, configFields,
mirrorDefaults)` from `editDraft`; the `<details>` writes it back on `toggle`. A
derived state would collapse the group under the cursor when the checkbox
changes. `advancedOpenOnEdit` is true for a stored advanced config value (or a
name in `storedSecrets`), a stored `maxChannels`, or a mirror that is not exactly
`mirrorDefaults`. The
summary's state span is `advancedSummary(draft.mirror)`, recomputed as the
operator types. `advancedOpen` is never sent.

The mirror prefill comes from the `mirrorDefaults` on `GET /api/remotes`, kept
once served (a later response without it does not clear it), so the frontend
holds no second copy of the default list — and the **mirror half alone** is
absent until that answer lands. With no mirror half, `mirrorPayload` returns
`undefined` and `submitRequest` omits the key: a POST takes the backend's kind
default (`mirrorsByDefault`, `src/launcher/kinds/index.mjs`) and a PATCH keeps
what is stored. The group itself is not gated on the defaults: an advanced config
field has nothing to prefill from.

**Forms.** Create renders in a trailing "New remote" tile, Edit inside its own
card; one open draft at a time, and Add or Edit replaces it. Each is a real
`<form>`: Enter in a single-line field submits (every other button is
`type="button"`; Enter in the exclude textarea is a newline). A secret field's
value is dropped from the edit draft, so it is never prefilled or re-sent unless
typed. **A refused Create/Save shows `error.message` inside the form**, above its
actions, and the form stays open with its values; card actions report through the
page's notice banner instead. The validator's messages quote the offending value
and an entry's index for that reason.

**Card actions are not optimistic.** `runAction` marks the card busy (its buttons
disabled, `aria-busy`), runs the request, puts a failure in the notice banner,
then refreshes. A gate route's or a delete's `warning` becomes a Warning notice.
Delete asks first in a Radix `Dialog`.

**The poll** (`useRemotes`) re-reads every `POLL_MS` (10 s), only while
`document.visibilityState === 'visible'`: each refresh costs one `docker inspect`
/ `ssh -O check` **per remote**, each bounded at 5 s. The manual refresh and the
refresh after every action are unconditional. The poll **keeps rendering under an
open form**: the draft is separate state, so cards update and typed values stay.
Overlapping refreshes land newest-first only (a sequence counter), so a slow
earlier answer cannot put back a gate the operator just moved.

**Routing** is query-string only (`?add`, `?edit=<id>`), written with
`history.replaceState` — never `pushState` (cc's bridge demotes it anyway) and
never the hash (a hash change adds a joint history entry). The document stays at
the plugin root, so relative URLs keep resolving. A `popstate` (cc's `navigate`)
re-reads the route and drops the draft. **Deep links are deliberately not
honoured:** a loaded `?add` or `?edit=<id>` reads the route but opens no form,
because a form needs a draft and only Add and Edit build one; the URL is left as
it was.

### Serving and headers

`src/http.mjs` → `createApp({api, distDir, log})` builds the Express app;
`server.mjs` only migrates, calls it, and listens on **`127.0.0.1`** (never
`0.0.0.0`: the API has no authentication). In order:

1. `x-powered-by` off;
2. `Content-Security-Policy: CSP` and `X-Content-Type-Options: nosniff` on every
   response — set first, so the API, the 404, the 503 and the error tail carry
   them too;
3. the API router at `/api`;
4. if `distDir/index.html` exists, `express.static(distDir, {redirect: false})`;
   otherwise log `UI not built: <path> is missing — run npm install` once and
   answer every remaining path `503 text/plain` `NOT_BUILT`;
5. terminal `404 text/plain` `Not found` — **no SPA fallback**, so the two host
   URLs 404 standalone;
6. error tail: `text/plain`, `Internal error` for a 500 (the cause is logged),
   else the error's message.

`CSP` adds `style-src 'unsafe-inline'` to plugin-ui.md's minimum because Radix
Dialog's scroll lock injects a `<style>` element. Nothing of ours writes a
`style` attribute or element (`tests/frontend.test.mjs`). The built check runs
once, at `createApp`.

### `KIND_META` and `kindDescriptors()`

Each kind exports a `KIND_META` — its human label and the `configFields` the
card's form is generated from — and `kindDescriptors()`
(`src/launcher/kinds/index.mjs`) collects them, **throwing** for a registered
kind that has none rather than serving a card with an empty form. `host` has no
meta deliberately: it is never registered and never gets a card.

The label lives there and nowhere else: `src/registration.mjs` reads it for the
cc System row, so the name in cc and the name on a card cannot drift.
`tests/kindmeta.test.mjs` pins `configFields` against what each kind's
`validateConfig` actually accepts — same field names, and every `required` flag
really required — because that drift would fail only in a browser.

`KIND_META` also names the kind's **`identityField`** — the config field that
identifies its *target* (`container` for docker, `host` for ssh) — read through
`identityFieldFor()` beside `kindDescriptors()`, and throwing the same way for a
kind that lacks one. `src/mcp.mjs`'s listing resolves what a remote points at
through it, so that rendering has no per-kind branch. It is **deliberately not**
on `kindDescriptors()`'s return value: `kindDescriptors()` is the
`GET /api/kinds` wire shape, and `KIND_META` carries more than that shape
serves. `kindDescriptors` builds its own object field by field rather than
spreading the meta, which is what keeps a new `KIND_META` key off the wire by
construction.

A field may carry **`secret: true`** (withheld from every response) or
**`credential: true`** (a path naming a credential: served by REST, withheld
from MCP). `withheldFieldsFor(kind)` is the single funnel for both flags.
`exposedConfig(kind, config)` is the allowlist projection every MCP view reads
config through: declared, non-withheld keys in `config`; every other own key
named in `withheld`.

A field may carry **`advanced: true`** (docker's `user`; ssh's `port`, `password`,
`identityFile`). It is a **rendering flag only** —
`kindDescriptors()` passes `configFields` through by reference, the card form
draws a flagged field inside its Advanced `<details>`, and the kind validates,
stores and resets it exactly like any other config field.
`tests/kindmeta.test.mjs` pins that last part, so the flag cannot become a
second, weaker class of field.

`KIND_META.channelPool: true` says a record's `maxChannels` means something for the
kind; `host`, which has no cards, has file shells without it. `hasChannelPool(kind)`
reads it — a flag rather than building a transport, because `kindDescriptors()`
runs on every card poll and a transport factory may throw on a malformed host env.
`tests/kindmeta.test.mjs` pins the flag to `typeof createTransport(k).fileShells`.
`kindDescriptors()` serves `channelCap`: `CHANNEL_CAP` for such a kind, `null`
otherwise.

**Every lookup by kind name is an own-property lookup** (`own` in
`src/launcher/kinds/index.mjs`: `createTransport`, `secretFieldsFor`,
`mirrorsByDefault`, `hasChannelPool`, `identityFieldFor`, `kindDescriptors`). A record's `kind` is
whatever its file says, and a plain object inherits `constructor`, `__proto__`
and the rest from `Object.prototype`, so `createTransport` answers `null` for
those and `cardFor` takes its `unknown kind` path. The routes that act through a
transport answer the same `unknownKindMessage(kind)`: connect and a config PATCH
refuse **409** `{error: "unknown kind '<k>'"}`, and disconnect still switches the
gate off and returns it as its `warning`. `tests/api.test.mjs` pins it over the
prototype names.

### The environment seams

Every variable this plugin reads, in one place. **The list is a swept one** — a
row added without re-sweeping is how the claim above stops being true, and it has
already failed twice that way (`CONDUCTOR_URL`/`PORT` were missing when `TMPDIR`
was added; `CODE_SYSTEM_FAKE_REAP_LOG` when the sweep was first written).
Re-derive it, don't extend it — **three probes, and all three are needed**:

```sh
# 1. named reads. tests/ is IN SCOPE: four rows below are read only there.
grep -rhoE 'process\.env\.[A-Z][A-Z0-9_]*' src/ tests/ server.mjs frontend/ \
  | sed 's/process\.env\.//' | sort -u
# 2. names held in a constant, so probe 1 never sees them.
grep -rhoE "'[A-Z][A-Z0-9_]*'" --include='*.mjs' src/ tests/ \
  | grep -E 'CODE_SYSTEM|^.CC_' | tr -d "'" | sort -u
# 3. the ones nothing names. `os.tmpdir()` reads TMPDIR, and no grep for the
#    string would ever find it.
grep -rn 'os\.tmpdir()' src/
```

**Three kinds of hit the probes surface that are NOT rows**, and the reason is
the same each time — they are not how this plugin is configured. `PATH` is read
only to *compose a child's* environment; `CC_REMOTE` and `CC_EXEC_TOKEN` are
variables we *write into the far side's*, and `CODE_SYSTEM_SSH_PASSWORD` one we
write into ssh's askpass child's; `CC_TEST_FILE_KILL_MS` is cc's, named
here only to say we never set it. Separately, and not a named read either:
`execEnv`'s `base` defaults to `process.env`, which is the REPLACE branch's
baseline — see "`exec` env across a boundary" in the wiki.

Two rows are **conductor-set** (`CONDUCTOR_URL`, `PORT`) and the rest are
**operator-set**: cc spawns the launcher with the *orchestrator's* environment,
and the backend reads the same names in-process, so one function serves both
surfaces.

| Variable | Read by | Effect |
|---|---|---|
| `CODE_SYSTEM_STORE` | `src/paths.mjs` | store root; else `<homedir>/.code-system`. Test isolation. The agent broker's directory lives under it, so its socket path must stay within `SOCKET_PATH_MAX` |
| `CODE_SYSTEM_AGENT_LISTEN` | `src/agent/protocol.mjs` → `desiredListen`, read by the supervisor and `brokerStatus` | the agent listener's `host:port`. Default `DEFAULT_LISTEN` (loopback). A malformed value is reported as the broker's error, and no broker starts |
| `CODE_SYSTEM_AGENT_TIMINGS` | `src/agent/protocol.mjs` → `timings` (the broker), and `agent/agent.py` → `timings` | JSON overriding any `PROTOCOL.timings` key, for the broker and the agent alike (the bridge has no deadline). Tests only |
| `CODE_SYSTEM_AGENT_SECRET` | `agent/agent.py` | the agent side only: the remote's secret, removed from the agent's environment before any command starts. Never read on cc's host |
| `CONDUCTOR_URL` | `src/registration.mjs` → `register`, `src/api.mjs` → `projectsNaming` | cc's base URL. **Unset is a normal state, not a failure**: registration reports `skipped` and `projectsNaming` answers `[]`, because standalone-runnable is a plugin-compliance requirement |
| `PORT` | `server.mjs` | the backend's listen port, conductor-allocated. Default `4310`, for the same standalone-runnable reason |
| `PLUGIN_BACKEND` | `frontend/vite.config.ts` | `npm run dev` only: the backend the Vite dev server proxies `/api` to. Default `http://127.0.0.1:4310` |
| `CODE_SYSTEM_DOCKER` | `kinds/dockerCli.mjs` → `dockerOverrideArgv` / `createDockerCliResolver` | the **whole docker invocation** as a JSON array, e.g. `["sudo","-n","docker"]`. Unset → the resolver decides (bare `docker`, else `sudo -n docker` on a socket denial). Malformed → throws an `operatorError` naming the variable, its expected shape and the value → launcher exit 2 before any frame; the backend answers 500 with that message verbatim |
| `CODE_SYSTEM_SSH` | `kinds/sshclient.mjs` → `sshCliArgv` | the **whole ssh invocation** as a JSON array, e.g. `["ssh","-F","/path/ssh_config"]`. Default `["ssh"]` — the operator's own `~/.ssh/config` and agent. Malformed → throws an `operatorError` naming the variable, its expected shape and the value → launcher exit 2 before any frame; the backend answers 500 with that message verbatim |
| `CODE_SYSTEM_ALLOW_HOST_KIND` | `kinds/host.mjs` | permits `--kind host` at all |
| `CODE_SYSTEM_ALLOW_HOST_KIND_UNFENCED` | `kinds/host.mjs` | permits `--kind host` with no `--remote` fence. **No shipped path sets it** |
| `CODE_SYSTEM_FAKE_TRANSPORT` | `main.mjs` | module path for `--kind fake`. Tests only |
| `CODE_SYSTEM_FAKE_REAP_LOG` | `tests/fakeTransport.mjs` | file the fake transport appends each `reap` to, so the shutdown tests can prove the relay ran. Tests only |
| `CODE_SYSTEM_FAKE_SHELL_OPENS` | `tests/fakeTransport.mjs` | directory in which each file shell of the fake transport leaves one file as it opens, so a test can count them. Tests only |
| `CODE_SYSTEM_FAKE_PTY` | `tests/fakeTransport.mjs` | `=1` gives `--kind fake` a `ptyPlan`, so terminals are drivable with no docker. Tests only |
| `CODE_SYSTEM_FAKE_PTY_MODE` / `CODE_SYSTEM_FAKE_PTY_GATE` / `CODE_SYSTEM_FAKE_PTY_RELAY` | `tests/fakeTransport.mjs` | the fake terminal's seams: its `ptyMode`; hold the trampoline until a file exists; turn on the resize relay. Tests only |
| `CODE_SYSTEM_FAKE_STDIN_CUT` | `tests/fakeTransport.mjs` | `=<n>` ends the first payload in each file shell after `n` bytes (`tests/cutTransport.mjs`), so a transfer cut mid-way is drivable through the launcher. Tests only |
| `CODE_SYSTEM_WINDOWS_SSH` | `tests/ssh-windows-live.test.mjs` | a real Windows ssh host as JSON, `{"host","user","identityFile","expect"}`. `expect` is how the host is set up: `cmd` or `git-bash` for its default shell, or `none` for `cmd.exe` with no Git Bash to find; the tests that need another setup skip, naming it. Unset, the test skips naming it. Tests only |
| `CC_CHECKOUT` | `tests/ccCheckout.mjs` | gates every conformance run |
| `CODE_SYSTEM_PYTHON` | `launcher/ptyhost.mjs` → `pythonName`; `tests/agentFixture.mjs`, `tests/conformance-agent.mjs` | the python3 that runs the pty helper; in tests, also the one that runs `agent.py` (the agent suites skip loudly, naming it, without a Python ≥ 3.9) |
| `CODE_SYSTEM_ALLOW_UNSHARED_PID` | `tests/conformance-docker.mjs` | `=1` permits the bound run when the daemon refuses `--pid=container:`. **Refused by default**: cc's suite SIGKILLs a far-side pid in this namespace, and an unoccupied low pid range is luck, not a guard |
| `TMPDIR` | `kinds/sshclient.mjs` → `controlDir`, via `os.tmpdir()` | the ControlPath's parent directory; `controlPathFor` refuses rather than truncates past the ceiling. Also **set** by `tests/conformance-docker.mjs`, to redirect cc's own fixture roots |

**Why the docker and ssh CLIs are env vars rather than store fields or launch
flags.** One argument, and it covers both.
A store field would be an **HTTP-writable executable argv** on cc's host — the
REST surface writes remote records, so a card-UI field taking an argv is remote
code execution by design, and `kinds/config.mjs` can keep a stored value from
becoming an *option* but not from becoming an *executable*. A launch flag would
have to get its value from somewhere anyway and changing it would force
re-registration, because `src/registration.mjs` makes the launch argv a function
of **(install path, kind) only** — which is what holds cc's connection cache
while remotes come and go.

### The startup pass

`src/migrate.mjs` runs once at backend start, before anything serves, and has
**two jobs, in this order**: **upgrade** a record at the immediately previous
schema in place, then **quarantine** a record the current readers still cannot
understand — moved aside, never deleted. Its "already applied" self-check is the
store's own contents, so it needs no marker file.

**Schema 1 → 2** (card 2026-0017) added `mirror` as a top-level field. A
schema-1 record advertised nothing, so `upgradeToSchema2` rewrites it as
`{...raw, schema: 2, mirror: null}` — the same "I advertise nothing" it already
had, and every other field deep-equal. It is **exact-version** (`raw.schema !== 1`
falls straight through), which is what makes a second run rewrite no bytes with
no marker file. Unparsable JSON, a non-object, or a record whose `remoteId` does
not match its filename all answer `'skip'` and fall into the quarantine branch,
which moves aside every record `readRemote` refuses as `malformed`, `too-deep`,
`schema` or `id-mismatch` (`QUARANTINE_REASONS`).
That last one matters — `writeRemote` addresses the file *by* the record's
`remoteId`, so rewriting a mismatched record would write the wrong file.

**No single record may take the pass down**, because `server.mjs` awaits it
before `listen` and the backend is the operator's only repair tool. The upgrade
**write** and the quarantine **move** are each caught: the failure is logged
naming the record, and the loop continues. A write that failed answers `'failed'`
and **skips the rest of that record's iteration** — it is still at schema 1,
which `readRemote` refuses with a quarantine reason, so falling through would
move aside a healthy record over a transient disk error, and the upgrader only
ever scans `remotes/`. Deliberately **not** guarded: creating the remotes
directory itself, at the top of `migrate`. That is not one record's problem, and
a backend that cannot make its own store should fail loudly.

**The upgrade runs BEFORE the quarantine branch and reads the raw JSON itself**,
and this stays the standing constraint for schema 3: `readRemote` refuses an
unrecognised schema with reason `'schema'`, and `'schema'` is in
`QUARANTINE_REASONS`, so an upgrade ordered after it would move every existing
remote aside instead of upgrading it.

Application code still assumes the **current schema only** — no read-time
dual-shape parsing, no legacy key aliases, no back-compat defaults. A record at a
schema this version does not recognise is from the future or is corrupt, and
quarantining it is the honest answer rather than a guess.

**Known transient:** a launcher spawned against a schema-1 record *before* the
backend's first run refuses that remote with `ENOREMOTE`, whose message already
names the repair. The window is "plugin updated, backend not yet started".

A launcher that meets a record at another schema refuses **that remote** with
`ENOREMOTE`, quoting the schema it found and naming the backend as the repair.
It does not attempt a read-time upgrade and it does not fail the connection — a
launcher can legitimately be spawned before the backend has ever run.

## The agent broker

The `agent` kind's far side dials IN, so something on cc's host must hold a TCP
listener and every agent's session for longer than any launcher lives. That is
the **broker** (`src/agent/broker.mjs`), a separate detached process — the same
reason an ssh ControlMaster is one. The locked ownership split holds: the
launcher still owns the System protocol, the broker carries bytes for one
transport (as the docker daemon or an ssh master does), and the backend never
proxies a frame. Decision record: `.wiki/decisions/agent-broker.md`.

```
cc ──stdio──▶ launcher (--kind agent) ──spawn per exec──▶ bridge.mjs ─┐ unix socket <store>/agent/broker.sock
backend ──ensureBroker / status ─────────────────────────────────────▶ broker.mjs (detached)
                                                                       │ TCP CODE_SYSTEM_AGENT_LISTEN (sessions + GET /agent.py)
                                                        target:  agent.py ──▶ far-side commands (own session/pgid each)
```

**Lifetime.**

| Event | What happens |
|---|---|
| start | ONLY the backend starts it (`ensureBroker`, `src/agent/supervisor.mjs`): at startup, on a tick, and from the kind's `connect` — and only while the store holds an `agent` record. Spawned `detached` (its own process group: cc kills a plugin backend by process group) as `node broker.mjs --listen <addr> --store <root>`, with its stdout/stderr appended to `<store>/agent/broker.log`. The launcher never starts one: its plans are pure |
| adopt | a broker answering `ping` with the wanted `listen` and `build` is left alone — a restarted backend adopts it |
| replace | a different `listen` or `build` (sha256 over `agent.py` and `src/agent/*.mjs`, `buildId`): `retire` it — `stop`, then SIGTERM, then SIGKILL, each waited out — and start ours ONLY once it is confirmed gone (a zombie counts as gone); one that will not go is reported, not doubled. **The pid comes from the broker's own `pong`, i.e. DATA, so nothing is signalled until `brokerPidDefect` proves it**: pid > 1, not this process or any ancestor, and `/proc/<pid>/cmdline` is `node <BROKER_MAIN> … --store <this store>` — re-proved before every signal. A pid that fails is neither stopped, signalled nor replaced, and the error names it — including on a host with no `/proc`, or a command line that cannot be read, each named as such |
| bind | **TCP first, then the unix socket**: the port is the mutex, so whoever holds it may remove a stale socket file. No pid or lock file |
| startup files | writes `<store>/agent/handshake-dummy.json` (a record-sized dummy) and removes `handshake-absent.json`, so every handshake check costs one successful and one failing read whether or not the remote exists |
| cannot start | writes `<store>/agent/broker-error.json` `{at, message}` and exits 1; read ONLY when the socket does not answer (card probe, bridge, `GET /api/agent/broker`, Connect's 502). The next successful start deletes it. A broker that loses the port to a LIVE broker answering on the same socket exits 0 and writes nothing, and the supervisor re-pings before it reports a failed start |
| tick (`timings.brokerTickMs`) | re-reads the store: drops a session whose record is gone or whose secret changed (`bye stale-key`); **exits** once no `agent` record remains. A record that cannot be read right now may be an agent's: it keeps its session and the broker |
| stop | `stop` on the socket, SIGTERM or SIGINT: `bye shutdown` to every agent, close, unlink the socket only if its inode is still ours, exit 0 |

**Why `reachability` asks the socket rather than reading a file**: a status file
written by a broker later SIGKILLed would still say "connected"; a socket that
answers cannot outlive its listener.

**The agent directory** (`<store>/agent`) is 0700 and **refused, not repaired**,
when its owner or mode is wrong (`ensureAgentDir`): it is where a socket
impersonating the broker would be planted.

**Killing.** `processGroupSignal: false`: a signal reaches the bridge only, and a
bridge dying kills nothing far-side (`close` closes the command's stdin and
keeps draining). The kill is `reap` — `kinds/reapscript.mjs` over a new bridge —
as on docker. Separately, **an agent ends every process group of a session that
ends** (TCP loss, keepalive, replacement, rotation, broker stop, its own
SIGTERM), which is what makes `reap`'s `not-connected` verdict benign and an
in-flight op's `ETRANSPORT` honest.

**Terminals.** The core's pty helper runs a `--pty` bridge on a host pty; the
bridge makes that tty raw (input and output), opens a far pty through the agent
and reads the live window size before forwarding each input chunk and on
SIGWINCH, so a resize precedes the input that follows it with no `stty -F`
relay (`ptyResizeRelay: false`). The agent is the program's far parent, so
`ptyMode: 'exec'` gives exact exit codes and signals. A terminal bridge keeps
`PROTOCOL.ptyInputWindowBytes` of stdin in flight, not a full window, because cc
credits terminal input as it reaches the host pty.

## The file shells

cc's short file operations run in **shells held open on the target**, a few per remote, so
that each does not pay for a process, a `docker exec` or an ssh session of its own.
`shell.mjs` is one shell and the conversation with it; `pool.mjs` is the queue in front of
a remote's shells; the kind says how a shell is reached (`Transport.fileShells`). What
goes over the wire is in `docs/protocol.md` → "The file shells".

| Runs in a file shell | Runs as a process of its own |
|---|---|
| an `exec` cc marked `fileOp: true`, `listEntries`, `readFile`, `writeFile`, a terminal's resize relay | every other `exec`, terminals, the kill relay, the baseline probe |

**The mark is trusted.** Nothing looks at a marked command, so there is no list of
commands to keep in step with cc. cc marks only what runs at `/`, reads no stdin, ends by
itself and leaves nothing running (`systems-protocol.md` §5).

**The pool's rules** (`Pool` in `pool.mjs`; its header has them as a table):

- One operation at a time per shell, first come first served. An operation takes a free
  shell; without one, a shell is opened if the remote may have another.
- **The first open goes alone.** On ssh it makes the connection that the others share, and
  a target that cannot be reached is asked once: its failure is the answer of every
  operation that waits. An open that fails while another shell is there or on its way
  fails nobody.
- **Nothing runs twice.** An operation whose shell is lost fails `ETRANSPORT`, whatever it
  was: it may have taken effect.
- **A shell is given up** after a cancel of its operation, after `SILENCE_MS` without a
  byte in either direction, after a status of `SIGNAL_EXIT_BASE` or more (something may
  have been left that writes into the next operation's output), and after a failed
  operation with a payload (what it left unread would be taken for commands).
- **Cancelling is `close` on the shell plus a reap**: the shell's token is in the
  environment of everything it started, so the kind's ordinary `reap` finds it. An
  operation that still waits is only taken out of the queue.
- After `IDLE_CLOSE_MS` with nothing to do all of a remote's shells close, and on ssh their
  connection. The next operation pays for opening one.
- **A pool belongs to a remote as it is configured now** (`createPools`): a changed setting
  or login shell is another pool, and the old one idles out.

**How many** is the record's `maxChannels`, else `CHANNEL_CAP.default`. It is read on every
request frame, so a change applies from the next operation. Raised, more shells open as
operations wait; lowered, free shells above it close at once and busy ones after their
operation. A stored value that `validateMaxChannels` refuses, which only a hand edit can
leave, counts as the default. A terminal's resize relay goes by the value read when the
terminal opened.

**The scripts run in the held shell itself.** One that exits, exports or changes directory
brings a subshell of its own; a marked command always gets one.

**ssh: one connection for all file shells of a pool**, and never the one commands and
terminals share, because the server's `MaxSessions` counts sessions per connection.

- Its ControlPath is `f<nonce>` in the directory of the others, new for every pool. It is
  opened by `logIn`, as the shared one is, closed with the pool, and ended by
  `ControlPersist` if the launcher is killed.
- `FILE_KEEPALIVE` ends the connection of a remote that went silent: ssh gives up one
  interval after the last of its unanswered keep-alives, 60 s after the last byte it
  received, so 45 to 60 s after the remote fell silent.
  An operation started before that can also wait `SILENCE_MS` and fail.
- `ProxyCommand=false` on every file shell: when the server refuses another session, ssh
  would log in by itself; with this it fails at once. So a cap above `MaxSessions` gives
  fewer shells, not more logins.
- A refused login is remembered for the whole remote: see "The login rule".

**Limits**

- A remote that goes silent fails its operations after `SILENCE_MS`.
- The first operation after `IDLE_CLOSE_MS` without one pays for opening a shell, and on ssh
  for a login.
- ssh takes about 2 MiB ahead of the far side, so an upload slower than about 70 kB/s can
  reach that limit too.
- With every shell busy at the server's `MaxSessions`, an operation that arrives starts one
  ssh client that fails at once.
- `CODE_SYSTEM_SSH` options come first on ssh's command line, so a `-J` or `ProxyCommand`
  there takes the place of `ProxyCommand=false`.

**Tests:** `tests/shell.test.mjs`, `tests/pool.test.mjs` and `tests/list.test.mjs` on local
shells; `tests/file-session.test.mjs` through the launcher; `tests/ssh-files.test.mjs` with a
stand-in ssh; real targets in the live suites.

## Terminals

`docs/protocol.md` → "Terminals — the pty exec" has the wire contract; this is
how it is built. Measurements: `.wiki/gotchas/pty-transport.md`.

**Three pieces, each with one job:**

| Module | Owns | Does not |
|---|---|---|
| `src/launcher/ptyhost.mjs` | the probe, and driving `ptyHelper.py` over its stdio protocol: `v` first (always `{}`), `d`/`r` in, `S`/`o`/`w`/`x`/`e` out, with `pause`/`resume`/`close` | know about frames, kinds or the far side |
| `src/launcher/kinds/ptyscript.mjs` | the far-side trampoline, its console form for a Windows host, its markers (`findMarker`, `ExitTitle`), the in-band environment it reads (`overlayBlob`, `typedBlob` — never argv), what is typed at each marker (`trampoline`), and the resize relay's script | spawn anything |
| `src/launcher/terminal.mjs` | `Terminals`: validation, the plan, the marker, credit, held input, the relay, close/shutdown | build argv (the kind does) |

`Session` only routes: an `exec` with `pty` to `Terminals.open` (after the
routing gate and the root fence, like any exec), `input`/`resize`/`ack` to it,
`close` to it first, and `shutdown()` adds its reaps to the MUST-3 race.

**The vendored helper.** `src/launcher/ptyHelper.py` is a byte-for-byte copy of
cc's `src/systems/ptyHelper.py`, never edited: its stdio protocol — including the
`w` drain report every `inputAck` is granted from — is cc's contract. The gated
half of `tests/protocol-constants.test.mjs` compares its sha256 to
`$CC_CHECKOUT/src/systems/ptyHelper.py`, so drift aborts both conformance runners
as constant drift does. To move the pin, re-copy the file from the new checkout.

`src/launcher/ptyhost.mjs` is a port of cc's `src/systems/ptyHost.ts` with two
differences: no cwd check (the frame's cwd is far-side) and no start timeout (cc
bounds the open).

**The host pty is the terminal device the provider owns.** Its master is what
the helper writes input into and reads output from. The docker or ssh client on
its other side puts it in raw mode and carries bytes to the far tty, so output
needs no fix-up, and input credit is counted here — not at the far tty, which
nothing on cc's host can see.

**Tests:** `tests/ptyscript.test.mjs` (the trampoline under the real helper),
`tests/terminal.test.mjs` (the core over the wire, through `--kind fake` with
`CODE_SYSTEM_FAKE_PTY=1`), `tests/reapscript.test.mjs` (the session reap against
local `/proc`), the `ptyPlan` rows in each kind's unit file, and the shared live
rows `tests/ptyLiveRows.mjs` run by `tests/docker-live.test.mjs` and
`tests/ssh-live.test.mjs` (ssh on both arms: mux and direct). All but the kind
rows skip without python3, naming `CODE_SYSTEM_PYTHON`.

## Shutdown and reaping — protocol MUST 3

`stdin` `end`/`close`, `SIGTERM` and `SIGINT` all run one path
(`Session.shutdown`):

1. for every live exec, SIGKILL the host-side child — its **process group**
   where the kind detached it;
2. then `await` each kind's `reap(config, handle)` under a **1500 ms** hard
   deadline;
3. `process.exit(0)`.

**1500 ms is chosen against cc's own number.** cc closes our stdin and SIGKILLs
us after `DEFAULT_SHUTDOWN_GRACE_MS = 2000`
(`src/systems/providerConnection.ts`, :75 at the pin). Reaping must finish inside that window
or cc kills us mid-reap and the orphans survive anyway.

`close` on one id takes the same kill-then-reap path for that id alone and emits
**no further frames** for it. It also **cancels an in-flight derived file
operation, and reaps it**: its shell is given up and the kind's `reap` ends what ran
in it. §5 is explicit that close means "kill the command (hard)", and cc's
`readFile`/`writeFile` backstop works *by* sending close, so this is the one place
its kill instruction could have been ignored.

**A DETACHED exec is not reaped either, and that is MUST 3's own carve-out.**
A detached command, and anything it backgrounded, is outside the loop above *by
construction* rather than by an exception inside it. The obligation, the
citations and the mechanism that puts it outside are in `docs/protocol.md` →
"`detach` — the frame `close` cannot substitute for". Pinned by
`tests/launcher-shutdown.test.mjs` → *"a detached exec is OUT of MUST 3's exit
reap"*.

**A command that exited on its own is NOT reaped, and that is deliberate.** §5
gives `exit` as a terminal frame with no cleanup obligation attached; MUST 3
binds at *provider exit*, not at operation completion; and cc's own reference
provider behaves identically. Reaping every finished exec would cost a round
trip into the container per command, buying nothing. (Reviewed twice; do not
re-litigate. Fenced by `tests/docker-live.test.mjs` → *"five commands that exit
on their own cost exactly five docker invocations"*.)

**A command WE TERMINATED is reaped, and the reap goes out WITH THE KILL.**
`reap` exists for the case where the host-side proxy was **killed** while the far
side kept running: a **`timeoutMs` expiry**, a **`signal` frame**, `close` and
shutdown. For the first three, `Session.#terminate` signals the host child and
sends the reap in the same turn. Without it the launcher emits
`{code:124, timedOut:true}`, cc's own "the provider killed it", for a command
still running on the target. The reap cannot wait for the child's `close` event:
an ssh master holds a copy of its client's stderr, so `close` may not fire until
the remote command ends, and the reap is what ends it.

**ONE REAP PER COMMAND** (`Session.#reap`). A deadline, a signal, `close`, a lost
connection and shutdown can all ask for the same command's reap:

| State of its last reap | What the next trigger does |
|---|---|
| under way | joins it, and shutdown waits for it. If it then fails or ends nothing, one more goes out for all who joined |
| ended at least one process | nothing: a reap SIGKILLs everything there is |
| failed, or ended nothing | sends another. The last one may not have connected, or have looked before the command had started, as the token exists only once `env` has run |

A terminal ends once per id, so it sends one. Pinned by `tests/exec-termination.test.mjs`.

**A target that never lets go is answered at a bound.** After SIGTERM or SIGKILL,
if `close` has not fired within `killGraceMs` (`DEFAULT_KILL_GRACE_MS` unless the
frame carries one) plus `REAP_DEADLINE_MS`, the exec gets its terminal frame
anyway, with `descendantsMaySurvive`, and nothing follows it. The grace is part
of the delay because answering cancels the pending SIGKILL. Other signals arm no
bound: a command may handle one and carry on, and must stay open. The same
constraint applies to the other waits on a killed child: a cancelled file operation
is answered at the cancel, and `runSsh` (`kinds/sshclient.mjs`) settles at its own timeout.

**An operation in a file shell is reaped by the shell's token.** It has no process of its
own on this side; what the launcher can kill is the shell's client, and that ends nothing
on the target that is already running. The token is in the shell's environment, so the
reap ends the shell and everything it started, and nothing of another shell's. It goes
out for every shell that is lost with an operation in it: a cancel, silence, a dropped
connection, a killed client, shutdown. A shell that is given up between operations has
nothing running and ends with its input, so it costs no reap. Pinned by the live suites'
rows on a cancelled operation.

**Shutdown closes the pools inside the same window.** The reaps and the disconnects that
`createPools(…).close()` answers join the ones above, under one deadline.

**How a spawned command's end is known** (`src/launcher/completion.mjs`). A client's
exit status can be the command's or the client's own. `verdict` decides, for an `exec`
frame and for the probe alike (`startCommand` in `run.mjs`). A file shell needs none of it: a
status is only ever read from the shell's own end mark.

| What arrived | Answer | Reaped |
|---|---|---|
| unmarked, the child ended by itself | `classifyFailure`, else its code | no |
| unmarked `client`, killed by a signal the launcher did not send | lost | once |
| marked, an end mark on **both** streams | `classifyFailure` with `started: true`, else the mark's code | no |
| marked, started, not both ends | lost | once |
| marked, no start mark, a wording `classifyFailure` knows (`started: false`) | its code | no |
| marked, no start mark, but stdout arrived; the client ended 0, 255 or by a signal | lost | once |
| marked, no start mark, no stdout; the client ended 0, 255 or by a signal | `ETRANSPORT` with the client's last line, reason `NOT_STARTED` | no |
| marked, no start mark, any other end | `EUNKNOWN` with that line, reason `NOT_STARTED` | no |

- **Lost** is `ETRANSPORT` with no `exitCode`: the command may have run in part and may
  still run.
- A command that never started is not reaped: that is one more login on a host that just
  refused one.
- An exec the launcher timed out or terminated never gets here, nor does one that was
  detached or closed.
- `Completion` takes the marks out of the output. It holds back only bytes that may still
  become a mark, keeps stderr from before the start mark apart (never forwarded), and lets
  everything after an end mark through: a background child may still write.
- Pinned by `tests/completion.test.mjs` and `tests/exec-termination.test.mjs`.

**How `docker` reaps: a token scan, not a pgid.** Every `docker exec` carries
`CC_EXEC_TOKEN=<per-exec nonce>` in the container process's environment; `reap`
sends one bounded `docker exec … /bin/sh -c` that SIGKILLs every process whose
`/proc/<pid>/environ` contains it. Children inherit an environment, so one pass
reaches the whole subtree with **no discovery step**, and it survives a
descendant that called `setsid` — which a group kill does not. It uses only `tr`
and shell built-ins (no `ps`: `node:24-slim` has none), and the reap exec itself
carries no token, so it cannot kill itself. Measured cost **~121 ms** per handle,
run in parallel across handles, comfortably inside the 1500 ms deadline.

**A REAP MUST PROVE IT RAN, and a failed one is REPORTED.** Without `tr`, or on a
target whose `/proc/<pid>/environ` is unreadable, every match simply fails and an
unconditional `exit 0` would report a clean shutdown while the container-side
subtree survived — the MUST-3 hazard made invisible, and `baselineRefusal` gates
exec and fileops but never `reap`. So the script counts the environs it could
read and answers `CCREAP blind` / exit 3 when that count is zero (the scanning
process can always read its own, so zero is unambiguous); `Transport.reap` throws
unless it sees a `CCREAP ok` line; and `Session.#reap` writes that to **stderr**
through the session's `warn` seam instead of swallowing it. It still does not
take the connection down — one target's leftovers are not a dead session. The one
benign failure is the container being gone or stopped, recognised through the
same `classifyFailure` the exec path uses so the two cannot drift.

## The ssh ControlMaster transport

Every measurement behind this section is in
`.wiki/gotchas/ssh-controlmaster-transport.md`; the wire contract is in
`docs/protocol.md`. What lives here is the **design**.

**One OpenSSH ControlMaster per target, and connect state lives in the socket.**
Not in a process and not in memory — which is what lets the launcher and the
backend agree with **no IPC**. It is `src/store.mjs`'s "there is no cache"
argument applied to connection state instead of config, and it has a
user-visible payoff: an `ssh -O exit` issued *outside* this plugin is reflected
on the next card render with nothing restarted, because every `reachability`
re-asks the socket.

**The ControlPath formula**, the one source of truth both processes compute
independently (`kinds/sshclient.mjs`):

```
controlPathFor(config) → <os.tmpdir()>/code-system-ssh-<uid>/<sha256(user \0 host [\0port:<port>] [\0password | \0key:<identityFile>])[0..20]>
```

- **Keyed on the resolved connection identity (user, host, port, credential), not on
  `remoteId`.** Two remoteIds naming the same target share one master — which is
  what "one master per remote" means once the remote is understood as the
  *target* rather than the record. More importantly, editing a remote's `host`
  yields a **different** socket, so a live master is never silently reused
  against a host it was not opened to; the old one expires on `ControlPersist`.
  The separator is a NUL because it is the one byte neither field can contain:
  with a joinable one, `('ab','c')` and `('a','bc')` would collide onto one
  master.
- **A credential is part of the identity.** `identityHash` appends `\0password`
  or `\0key:<path>` when the card carries one, so an ambient master is never
  reused to "prove" a password or key; with no credentials the hash — and every
  existing socket path — is unchanged. The password value is never hashed.
- **A port is part of the identity.** `identityHash` appends `\0port:<n>` only
  when the card sets one, so the same user and host on two ports get two
  masters, an explicit `22` is distinct from unset, and a remote with no port
  keeps every existing socket path.
- **Credentials ride one funnel, `sshAuth(config, baseEnv)`.** It returns the
  extra argv and the child environment for a call; every ssh invocation
  (`spawnPlan`, `ptyPlan`, `fileShells`, `checkMaster`, `connect`, `disconnect`,
  `reap`) takes both. The
  password is carried by `SSH_ASKPASS` → `kinds/askpass.sh` (shipped, 0755,
  resolved from `import.meta.url`) reading `CODE_SYSTEM_SSH_PASSWORD` from the
  child environment. The factory takes `{cli, env}` so tests inject the base
  environment. `sshpass` is not used: it adds a dependency and its own exit codes
  would bypass `classifyFailure`.
- **Secrecy is declared once**, as `secret: true` on a `KIND_META.configFields`
  entry. `secretFieldsFor`, `redactConfig` and `mergeSecrets` in
  `kinds/index.mjs` read it; `publicRecord` in `src/cards.mjs` is what every API
  response passes through, while internal writes keep the full record.
- **A 0700 per-uid directory, not a bare `/tmp` entry.** `/tmp` is
  world-writable and the path is derivable, so another local user could
  pre-create a socket there and have a slave attach *our* commands to *their*
  master. An existing directory with the wrong owner or mode is **refused, not
  repaired** — chmod-ing it would paper over exactly that.
- **It refuses past 100 bytes rather than truncating**, naming `TMPDIR`. Linux
  caps a unix socket path at 107 usable bytes, and a truncated path is a
  *different* socket for the launcher than for the backend — the one thing the
  no-IPC agreement cannot tolerate. Never a fallback to a second formula, which
  would break it invisibly.

**Who carries which `ControlMaster`, and why it is not `auto`.** This is the
design's load-bearing detail, and it was forced by measurement:

| surface | invocation | may do I/O |
|---|---|---|
| `spawnPlan` (every `exec` with a process of its own, the probe) | `-o ControlMaster=no` | **no — pure** |
| `reachability` | `-o ControlMaster=no -O check` | yes |
| `reap` | `-o ControlMaster=no`, and `-o ProxyCommand=false` while a refused login is on file | yes |
| `disconnect` | `-o ControlMaster=no -O exit` | yes |
| `connect` | `-o ControlMaster=no -O check`, then `-o ControlMaster=yes -N -f` **only if that says no**, then `-O check` again | yes, and it creates the control directory |
| `ensureConnected` (before every command and terminal) | connects to the socket and closes it again, no ssh; the steps of `connect` **only if nothing answers** | yes, the same |
| `fileShells().open` | the steps of `connect`, on a ControlPath of its own | yes, the same |
| `fileShells().plan` | `-o ControlMaster=no -o ProxyCommand=false`, on that ControlPath | **no — pure** |

`ControlMaster=no` is not "don't multiplex": it means **use a master if one
exists, never create one**. Measured, it multiplexes onto a live master at zero
further authentications and runs fine with **no directory at all** — whereas
`auto` must *bind*, and with the directory absent it exits 255. Since
`spawnPlan` must stay pure (`kinds/index.mjs`) and the handshake must do no I/O
(`.wiki/gotchas/active-registration.md`), no plan may create that directory.
`no` makes the pure path total: it multiplexes when it can and connects
normally when it cannot, as a command past the server's `MaxSessions` does.

**`connect` is IDEMPOTENT, and the pre-check is the only way it can be.** A
`ControlMaster=yes` over a **live** ControlPath does not fail: ssh prints
`ControlSocket … already exists, disabling multiplexing`, connects normally and
**exits 0**, so the far side authenticates again and the backgrounded `ssh -N`
owns no socket — while the proving `-O check` inspects the *original* master and
reports success. Since nothing after the spawn can undo it, `connect` asks first
and returns without spawning anything when a master already answers. Pressing
Connect on a connected remote therefore costs one 5 s-bounded `-O check` and no
authentication.

**A pre-check that did not COMPLETE is not a "no".** Every non-zero exit
licenses the reclaim below, so a check killed before it answered — which is
exactly how its own 5 s bound arrives, as a group SIGKILL — must be told apart
from one that answered "no master". `runSsh` collapses a signal death to
`code: 1` for its other callers, where reading it as their ordinary negative is
the safe choice; `connect` is the one caller that reads the `signal` and
refuses, leaving the ControlPath untouched.

What the proving check asks changed with it: not "does *a* master answer at this
path" — that is what let a degraded call launder the original's health — but
"did **this call** put one there", as two facts. ssh did not announce the
degrade, and a socket exists now that did not exist a moment ago. The residual
bound is a **concurrent login from another process** binding between the
unlink and the spawn; nothing in `-O check`'s output identifies a master's
owner, so the loser is caught only by ssh's degrade **wording** — good enough
for stock ssh, and what the fixture measures, but not a proof: rewrite that
stderr and the loser reports an unearned success. The orphan it leaves is
**not** bounded by `ControlPersist`, which governs an idle *master*; a degraded
survivor is an ordinary client and lives until its connection drops (measured:
it outlives both `ControlPersist` and `-O exit`). No lock is taken between
processes; what each order of events leaves is in "The login rule".

**A stale ControlPath is RECLAIMED, not refused.** ssh unlinks its socket on
`-O exit` but not when the master dies, so a SIGKILL or a reboot leaves the file
behind. Opening a connection unlinks it first, and that is the **only** path out:
`disconnect` reads every cold shape as "already disconnected" and clearing stray
files is explicitly not its job. Refusing would leave the remote permanently
unconnectable with no in-product remedy. It is safe because the path is ours and
nothing else's — inside the 0700 directory `ensureControlDir` has just created
or refused — and because the pre-check has just proved nothing is listening.
Three deliberate consequences: **any** non-zero `-O check` counts as "no master"
(the same reading `reachability` gives the same command, so the two cannot
disagree); a check that could not **run at all** is a throw, never a reclaim,
because unlinking then could orphan a healthy master; and a directory at the
ControlPath fails `unlink` with `EISDIR` and is reported with its errno. It also
makes failure self-healing — a `connect` that dies after the spawn leaves a
socket the next one reclaims.

### The login rule

**Every login that opens a connection goes through `logIn`** (`kinds/sshclient.mjs`), and
after a refused one nothing logs in to that account again until somebody presses Connect.

| Caller | Opens | |
|---|---|---|
| `connect` (backend) | the shared connection | `asked`: tries whatever was refused, and clears the refusal once a connection is up |
| `ensureConnected` (launcher) | the shared connection, when nothing answers at its socket | all who wait share one opening, its failure included |
| `fileShells().open` (launcher) | a pool's own connection | |

- **Whether the connection is up** is asked of the local socket (`masterAnswers`): no
  process, nothing sent to the remote, and the master is left alone.
- **The logins of one account run one after another in a process** (`inTurn`). The next one
  finds the refusal of the one before it and does not log in.
- **The refusal is a file beside the sockets**, as the launcher and the backend are two
  processes: `<identityHash>.refused`, mode 0600, with the error's code and message.
- **Only the words of the login's own ssh are remembered**, which runs no command of
  anybody's. A `git push` that prints the same words changes nothing. Unreachable, a timeout
  and a host key failure are the answer of whoever waited, and are kept nowhere.
- **`Session.handle` answers every request frame with a refusal on file**, right after
  `lookup`. A command that is running goes on. Its kill relay uses the connection while it is
  up, with `ProxyCommand=false`, so that it never logs in: with no connection, or no room on
  it, the reap is reported as not proved, with the refusal.
- **A Disconnect during an opening**: the route switches the remote off before it closes the
  socket. Whoever waited looks the remote up again (`Session.#connected`), closes the
  connection if it is off, and answers so.

**Two processes at the same moment** can each make one attempt: a second launcher, or
Connect on another remote with the same account. There is no lock. File connections cannot
collide, as each has a path of its own. For the shared one:

| The later process | Then | What stays behind |
|---|---|---|
| checks after the first has opened | finds it up and does not log in | nothing |
| logs in while the first does, and finds the socket taken (`SOCKET_TAKEN`) | has logged in once for nothing. `ensureConnected` sees the socket answer and goes on; a Connect reports the error and works when pressed again | an idle `ssh -N` that owns no socket, until its connection drops or it is killed. It runs nothing and cannot cause a login |
| checks before the first has opened, and unlinks after | removes the first's live socket and opens its own | the first connection, out of reach of Disconnect, until `ControlPersist` ends it. Ending, it may remove the second's socket; the next command then opens another |

**Outside the rule**: past `MaxSessions` a command or terminal logs in by itself, and a
refusal of that login is its own error, not remembered. A kill relay whose connection is gone
does too, unless a refusal is on file. The baseline probe opens nothing.

**`reachability` never connects.** It is `-O check` against the socket, bounded
at 5 s, mirroring docker's "a daemon query, never a round trip INTO the target,
because this runs on every card render". Its `fingerprint` is
`ssh:<identity-hash>:<socket ino>:<socket ctimeMs>` — the recipe already locked
in `.wiki/gotchas/baseline-probe-two-tier.md`, and a new master means a new
socket means a new inode, which is exactly what makes `needsProbe` re-probe —
qualified by the idempotence above: a connect that **reused** a master moves no
inode, so the re-probe after it is correctly a cache hit rather than a repeat of
work whose answer cannot have changed. It
is `null` on every non-connected answer, including "`-O check` said yes but the
socket cannot be stat-ed": a fingerprint keyed on nothing would cache a verdict
we cannot justify. `detail` names the ControlPath verbatim, which is what makes
an out-of-band `ssh -O exit -o ControlPath=<that>` issuable by an operator.

**The master deliberately SURVIVES launcher shutdown.** Shutdown SIGKILLs the
launcher's ssh slaves — they are OS descendants, so `Session.shutdown`'s existing
kill reaches them — and leaves the master running. That is the point of state
living in the socket: cc restarts launchers, and tearing the connection down on
every restart would make the multiplexing worthless. `ControlPersist=600` is
what stops a master orphaned by a crashed launcher living for ever. File operations do not
renew its persist timer, being on a connection of their own; whatever goes over the
master does, a reap included. `reap` still
has work to do, because killing the local slave does **not** kill the remote
command (measured). The master also keeps a killed slave's stderr open until the
remote command ends, so node's `close` on that child waits that long, while
`exit` does not.

**How `ssh` reaps: the same token scan `docker` uses.** Extracted to
`kinds/reapscript.mjs` when this kind landed — identical mechanism, identical
reason (a far-side child is not the client's OS descendant), so it is shared
rather than copied. A host known to be Windows gets a script of its own (below). The relay
runs `/bin/sh -c <script>` over a new slave bounded at `REAP_TIMEOUT_MS`, carries **no** token in its own environment so it cannot
kill itself, and must answer `CCREAP ok` or `Transport.reap` throws. Its one
benign failure — the host being unreachable — is recognised through the same
`classifyFailure` the exec path uses, so the two cannot drift. An answer that arrived
counts even if the client was still open at the limit; without one, the warning says
`no answer within <n> ms`.

**How a Windows host is reaped** (`src/launcher/kinds/winreap.mjs`, when `isWindows`
says so of the stored `loginShell`; a host not determined gets the shared script).

| | First look | Second look |
|---|---|---|
| Finds | Git Bash's own processes and the native programs they started, in `/proc` | every native program of the same user |
| When | always | only with `handle.anyProgram` (set in `Session.#exec`) and on Git Bash, not WSL |
| How | one loop of bash builtins | PowerShell compiles a small class (`NATIVE_CLASS`) |
| Match | one entry of `/proc/<pid>/environ` equal to `CC_EXEC_TOKEN=<token>` | the same entry in the start-up environment block |
| Ends it with | `kill -9`; a terminal's session gets HUP first | `TerminateProcess` through the handle it was read with, so a reused pid cannot be hit |

- **The second look ended something:** the first is taken once more, as a native program
  can have started a shell.
- **The script has no limit of its own:** `WINDOWS_REAP_TIMEOUT_MS` bounds the client.
  Nothing waits for it except shutdown, which stays at `REAP_DEADLINE_MS`; a script whose
  client has gone still finishes.
- **Known limit:** reading the `/proc` entry of a stuck Windows process may never return.
  The reap then ends with `no answer within <n> ms`, and what is listed after that entry
  stays.
- **The count may include a program's console host**, which has the same environment.

| The script answers | Result |
|---|---|
| `CCREAP ok <ended> <read>` | success |
| `CCREAP blind`, exit 3 | warning: no environment could be read |
| `CCREAP partial <ended> <read> <why>` | warning that quotes the line: native programs could not be looked for, or not ended |

A `partial` counts as a failed reap for the rule above, pinned by the
`tests/sshkind.test.mjs` test "reap: every doubt in a Windows host's answer fails it, in
the script's own words". What the script itself finds, ends and answers is pinned by
`tests/winreap.test.mjs`, and on a real host by `tests/ssh-windows-live.test.mjs`.

## Test patterns

`npm test` is deterministic and needs no docker, no ssh and no network. Every
test gets its own `fs.mkdtemp` store via `CODE_SYSTEM_STORE`; nothing shares a
global.

- **Drive the real launcher over pipes** (`tests/helpers.mjs` → `Launcher`),
  holding stdin open — cc does, and without it MUST 3 fires before an async
  operation can answer.
- **Inject a fake kind** with `--kind fake` + `CODE_SYSTEM_FAKE_TRANSPORT`
  (`tests/fakeTransport.mjs`). It reaches the local machine like `host` does;
  what makes it a fake is that it **records its `reap` calls** to a file, which
  is how MUST 3 is asserted for a kind whose children are not our OS
  descendants.
- **Every MCP reply is contract-checked.** `tests/_jsonSchemaSubset.mjs` is a
  test-only port of cc's `checkSchema`/`validate` (pinned to a cc commit in its
  header, for diffing), and `tests/_mcpContract.mjs`'s `checkReply` runs on every
  contract-shaped `POST /mcp` reply in `tests/mcp.test.mjs` and
  `tests/mcp-json.test.mjs` (the router-tail 400s are exempt) against the manifest's `outputSchema`. `src/` never imports either.
- **Barrier, not sleep.** Frames are handled in arrival order, so a short `exec`
  whose `exit` you await proves the earlier frames were processed.

  That ordering comes from a promise chain in `Session.deliver`, and its cost was
  **measured, not assumed**: only the routing-and-registration phase is
  serialised, so the chain is at most one frame deep in flight, and both file-op
  bodies run detached (MUST 4 is honoured). A review additionally failed to break
  it with 20 000 frames queued at EOF. It is needed because resolving a remote is
  an `await` and a follow-on frame — a `signal` for an id — can arrive in the
  same chunk as the `exec` that opened it; without the chain that follow-on
  frame is processed first and dropped as unknown.
- **A grandchild under test redirects its own stdout to `/dev/null`**, or it
  holds the command's pipes open after the direct child dies and the `exit`
  frame never arrives. cc's own suite does the same
  (`systems-protocol-conformance.test.mjs` → "process-group signalling").
- **Scripted fake cc** (`tests/helpers.mjs` → `fakeConductor`) for registration,
  asserted on the recorded request log, never on timing.
- **The backend over HTTP** (`tests/helpers.mjs` → `withApi`): a real ephemeral
  port over a fresh temp store, with `CODE_SYSTEM_DOCKER`/`CODE_SYSTEM_SSH`
  pinned to invocations that cannot exist, so a card render answers the same on
  a machine with docker and on one without. Both HTTP surfaces drive it.
- **Real docker, self-skipping** (`tests/dockerFixture.mjs`,
  `tests/docker-live.test.mjs`). Every such test calls `skipUnlessDocker(t)` and
  returns, so `npm test` stays green with no daemon and each skip prints a reason
  naming both invocations tried and `CODE_SYSTEM_DOCKER`.

  **The fixture's fallback is separate from, and broader than, the provider's own** (`kinds/dockerCli.mjs`): it tries `sudo` after any non-answer and hands an explicit `cli` to everything it drives, so the live suites do not exercise the provider's fallback (`tests/docker-sudo-fallback.test.mjs` and `tests/dockercli.test.mjs` do, with stubs).

  **`candidates()` TRIES TWO INVOCATIONS: the `CODE_SYSTEM_DOCKER` one (default
  `["docker"]`), then `["sudo","-n","docker"]` as a fallback.** That fallback is
  deliberate — it is what lets the live suites run on a host whose docker socket
  is root-owned — but it means **a green live run does not tell you which
  invocation answered**, and in particular is not evidence that bare `docker`
  reaches the daemon. Anything asserted about a host has to name the invocation
  and show it (`resolveDockerCli()` reports the resolved argv), and a gate claim
  needs both arms by count: the roster running with the gate open, and the same
  roster skipping with `docker` and `sudo` off `PATH`.

  **The gate is a daemon probe, not a `which`**: `docker version --format '{{.Server.Version}}'`, because
  a host can have the CLI installed and the socket unreadable — measured here,
  unprivileged `docker version` prints its whole Client block to stdout and exits
  1. That distinction is itself pinned, docker-free, in
  `tests/dockerkind.test.mjs`.
- **Shared stub CLIs** (`tests/helpers.mjs` → `stubDockerCli` / `stubSshCli`) —
  a real executable on disk that logs its argv one element per line and answers
  on a branch of what it was asked, so the **real** spawn path (argv, exit code,
  stream separation) is part of what is under test. `argv()` answers `[]` when
  the stub was never run at all, which is what makes "zero invocations"
  assertable. They live in `helpers.mjs` because the kind suites and the API
  suite all drive them; a second copy would be a second place for the argv
  contract to drift.
- **A stand-in ssh that counts logins** (`tests/fakeSsh.mjs` → `sshRig`): the real
  kind, `Session` and pools over it. A login can be held (`hang`) or refused
  (`fail`). Its connections, like those of the stand-in below, listen on a real
  unix socket (`tests/fakeMaster.mjs`), because the provider connects to it.
- **A stand-in Windows ssh host** (`tests/windowsSsh.mjs`): `windowsReceives` is
  the measured rule for what Git Bash behind Win32-OpenSSH does to a command
  string, and `stubWindowsSsh` is an `ssh` that applies it and runs the result in
  a local bash. With `cmd: true` it is a host whose shell is `cmd.exe`: `cmdReads`
  stops at the first newline and accepts only the guard, the starter and the terminal's
  starter, spelled out there and not imported, and `gitBash: false` leaves none to find. A shell killed by a signal makes the client
  exit 0, as the real server does, and 255 with `windows: false`. Under `-tt` it has a
  console: `conhostLine` is the measured rule for what a console host does to the line,
  the far tty is `/dev/cons0` unless `tty` names another, and the client exits 0 for
  any command that ran, once nothing of its session is left; a login that fails gives 255. `relays: false` runs nothing but terminals.
  `sessions` makes the shared connection full. `tests/ssh-windows.test.mjs` drives the builders and the real
  launcher through it. A change to the rule starts with a measurement on a real
  host; `tests/ssh-windows-live.test.mjs` runs there, gated by
  `CODE_SYSTEM_WINDOWS_SSH`. It writes only in a folder of its own that it
  removes.
- **A test file that runs the ssh kind imports `tests/privateTmp.mjs`**, or sets a
  `TMPDIR` of its own per test: the control directory is under `TMPDIR`, and is
  otherwise the one a running cc uses.
- **To cut a live connection from the test's side, kill its `ProxyCommand`**
  (`tests/cutProxy.mjs`, with `ControlPath=none`): the server is not touched, so it
  also works against a host whose sshd a test may not kill.
- **The answers-file stub mode** (`answers: {...}` on either stub) models an
  **out-of-band change** deterministically: the reachability branch reads its
  stdout/stderr/exit from files a test rewrites BETWEEN two calls to the same
  server. That is the only way to model `docker stop` / `ssh -O exit` happening
  behind the plugin's back without a daemon, and it is what proves the probe
  re-asks rather than serving a cached verdict.
- **The whole HTTP app** (`tests/helpers.mjs` → `withHttpApp`): `createApp` on
  an ephemeral loopback port over a temp store, with an injectable `distDir`,
  `api` and `log`. `tests/http.test.mjs` drives it over a fixture dist;
  `tests/dist.test.mjs` over the real build. `pinTestEnv` is the env pinning
  both helpers share.
- **The UI under vitest** (`frontend/src/**/*.test.{ts,tsx}`, happy-dom +
  Testing Library + user-event). `src/test/fixtures.ts` → `stubFetch` installs a
  recording `fetch` that answers from fixtures, with a `reply` hook to script any
  route; `renderApp` renders `<App />` and waits for the first answer. The
  backend's own kind descriptors reach the tests through `vitest.config.ts`'s
  `provide` (`src/test/backend.ts` → `inject`): under the test environment's web
  transform the backend module itself does not load. Poll tests fake only
  `setInterval`/`clearInterval`. `src/test/setup.ts` unmounts, unstubs globals,
  restores spies and resets the URL after each test.
- **Static reads of the UI sources** (`tests/frontend.test.mjs`,
  `tests/frontend-theme.test.mjs`, walking `tests/_frontendFiles.mjs`): head
  order, relative URLs, banned sinks and style writes, the token contract, the
  stripe set and its contrast.
- **In-container assertions read `/proc`, never `ps`** — `node:24-slim` has no
  `ps`. The marker being counted is passed to the scanning shell **in its
  environment**, so the scanner's own `/proc/<pid>/cmdline` cannot match and
  count itself.
- **A counting CLI shim** (`countingShim`) — an executable that logs its argv and
  then `exec`s the real docker CLI. It is how "a natural exit costs exactly one
  docker invocation" and "the overridden argv is really what runs" are asserted;
  no pure test can show either.
- **A NEGATIVE CONTROL for every relay test.** `tests/docker-live.test.mjs` first
  proves that SIGKILLing a `docker exec` host client leaves the container process
  running. Without it, every reap assertion would pass even if `reap` did
  nothing — a kind whose children die with their proxy needs no relay at all.
- **A real sshd, self-skipping, with the roster proved to have RUN**
  (`tests/sshFixture.mjs`, `tests/ssh-live.test.mjs`,
  `tests/fixtures/sshbox/Dockerfile`). Five things about it are deliberate:
  - **The gate is composed of two probes** — a Docker daemon (to host the sshd)
    *and* a runnable `ssh`. Either missing skips. Note `ssh -V` writes its
    banner to **stderr**: a stdout-only probe would skip on a machine with a
    perfectly good client.
  - **The roster is proved in BOTH directions by count.** Live tests are
    registered from a module-level roster, each incrementing a counter, and a
    final test (which never skips itself) asserts `ran === roster.length` when
    the gate is open and `ran === 0` with a **non-empty** roster when it is
    closed. This is the gap the docker suite states outright that it leaves: a
    live suite that silently skips everything while `npm test` stays green is
    indistinguishable from one that passes.
  - **The image is built in-tree with NO build context** (`docker build -`, the
    Dockerfile on stdin). It is `debian:13-slim`, not Alpine: busybox fails our tooling
    baseline in four capabilities, which would gate `fileops` off and make the
    live suite vacuous — so one test asserts the image *passes* the baseline.
  - **A throwaway keypair per target, and the operator's agent is walled off.**
    An agent with real keys is forwarded into this environment, so every
    generated `ssh_config` sets `IdentitiesOnly yes` and `IdentityAgent none`.
    The target's host key is read **out of band** with `docker exec` into a real
    `known_hosts`, so every test starts from a known key; the tests of the
    provider's trust-on-first-use and changed-key refusal empty or rewrite that
    file themselves. The fixture deliberately does **not** set
    `StrictHostKeyChecking`: the provider's policy is the `accept-new` on its own
    command line, and pinning it in the fixture would test the fixture instead.
  - **Aliases are unique per target.** `controlPathFor` keys on the whole connection identity (user, host, port, credential),
    so two targets sharing an alias would share one master and a test could
    silently multiplex onto the previous test's container.
- **Multiplexing is asserted on sshd's OWN authentication count**, never on "the
  command worked" — which is what an unmultiplexed run also looks like. The
  target runs `sshd -D -e`, so `docker logs` carries one `Accepted publickey`
  per real connection, and the test includes the unmultiplexed **control**
  (`ControlPath=none` → one authentication each) so the flat count is a
  measurement rather than a fixture that cannot tell the difference.
- **Real `/bin/sh` for the far-side scripts.** `tests/fileops.test.mjs` runs the
  generated scripts against a real shell on a temp dir — deterministic and
  local, and the only thing that proves the *scripts* are right rather than just
  the host-side parse.
- **A local `/bin/sh` and `bash` as the file shell, for the same reason**
  (`tests/shellFixture.mjs`): `localShells` is what a kind's `fileShells` gives, minus the
  container, so the whole conversation with a shell and all of the pool are covered with no
  docker. `poolRunner` puts a transport's file shells in front of a script the way the
  session does. `kill -9 $PPID` in an operation loses its shell, as a dead container does.
- **What the live suites share about file shells** is in `tests/liveShells.mjs`, the row
  every one of them has included: cancel a running read, write, list and marked command,
  then find no process on the target that holds a token of the remote's.

### The agent suites

Real `python3 agent/agent.py` and real `broker.mjs` subprocesses on loopback,
over a fresh store each, with every deadline shrunk through
`CODE_SYSTEM_AGENT_TIMINGS` (`tests/agentFixture.mjs`). Without a Python ≥ 3.9
they skip loudly, naming `CODE_SYSTEM_PYTHON`; `tests/agent-python.test.mjs`
proves by count that the Python unit tests (`tests/python/test_agent.py`) ran.

- **Auth from outside src/** — `tests/broker-auth.test.mjs` drives the broker
  with a protocol peer written in the test (labels and MAC restated on purpose)
  and captures a whole real session through a proxy to prove the secret never
  crosses the wire.
- **Kill semantics with a negative control** — `tests/agent-e2e.test.mjs` first
  shows SIGKILL on a bridge leaves the far process alive, so every "reaped"
  after it is the reap's doing; a link cut through an in-test TCP proxy proves
  `ETRANSPORT` and the dead far group together.
- **Survival as cc kills** — `tests/broker-survival.test.mjs` SIGKILLs a real
  `server.mjs`'s whole process group and checks the broker pid and session id.
- **The fixture stops agents with SIGTERM first**: a SIGKILLed agent strands its
  commands (the documented hole).

### The gated conformance run

```sh
CC_CHECKOUT=/path/to/code-conductor npm run conformance
```

Runs cc's own `tests/systems-protocol-conformance.test.mjs` against
`--kind host`, with **no test edits** — editing that suite is how a provider
fakes conformance. It skips cleanly when `CC_CHECKOUT` is unset, so `npm test`
needs nothing but Node.

**It runs `tests/protocol-constants.test.mjs` first**, with `CC_CHECKOUT` in its
environment, and aborts before launching the battery if it fails. The gated half
of that file parses cc's `src/systems/protocol.ts` and catches a constant that
differs; the ungated half pins the values as literals, so a changed mirror reds a
plain `npm test` with no checkout at all.

```sh
CC_CHECKOUT=/path/to/code-conductor \
  CODE_SYSTEM_DOCKER='["sudo","-n","docker"]' npm run conformance:docker
```

The **bound** run: the same battery, unedited, against `--kind docker` over a
container that shares this process's filesystem.

Four inputs, all required:
`CC_CHECKOUT` (a clone of the pin), a reachable daemon, `CODE_SYSTEM_DOCKER`
naming the invocation explicitly, and a writable `<repo>/.conformance-tmp`
inside a host bind. It skips cleanly and loudly without the first two, and it is
**never part of `npm test`**. It seeds its own store and remote and removes both.

**What it proves:** every row that passes and launches a provider of ours
reached the shipped `docker` transport under the battery's own fixtures. The
rows that pass without exercising any provider of ours are named in
`.wiki/gotchas/bound-conformance.md`; the run's own summary line gives the split.

**What the launchers wrote to stderr** is printed after the battery, each line
once, as `launcher said — …`: cc shows it only inside an `ETRANSPORT` message. It is
there to read and decides nothing.

**The rows that do not pass, in buckets** — each row is an `EXPECTED` entry in
`tests/boundConformanceExpectations.mjs`, with its cause:

1. **Skips**, the `IS_REFERENCE_PROVIDER` set every third-party run skips, the
   absent-behaviour rows of `remoteListing` and `listEntries` among them.
2. **Structural failures** — the capability rows and the flag rows above, whose
   causes are in the section that names them. These are the price of decisions
   this tree has locked.
3. **DEFECT failures**, and they are not a structural limit: both
   `exec NEVER rejects — a command that cannot start is a spawnError, not a
   throw` rows, which the bound run FOUND (card 2026-0016) and `host` cannot
   reach. They go away when that card lands.
4. **1 close-reach failure**: `[processGroupSignal:false] detach ends the
   operation and kills nothing; close kills as far as it reaches`. Its `detach`
   half passes; `#close`'s far-side reap is subtree-wide while the advertised
   `processGroupSignal: false` promises it is not (card 2026-0019). Measured
   unsatisfiable in both capability configurations — see
   `.wiki/gotchas/bound-conformance.md`.
5. **Frame-path DEFECT failures**, shared with `host`: both `a path that cannot
   resolve is ENAMETOOLONG or ELOOP, on the derived and the frame path` rows.
   `stat` passes (cc classifies the far side's own stderr), but `readFile`'s
   script in `src/launcher/fileops.mjs` refuses `[ ! -e "$p" ]` as `ENOENT`,
   which cannot tell a missing path from one that is too long or loops.

All of them are enforced by `tests/boundConformanceExpectations.mjs` — anything not
listed there must pass, a listed row that starts passing is red, and the run's
total is pinned absolutely so a row vanishing from the suite is red too.

## The docker invocation resolver

`src/launcher/kinds/dockerCli.mjs` (`createDockerCliResolver`) decides how the docker CLI is invoked; `kinds/docker.mjs` owns the process-wide instance `sharedDockerCli`, built over its bounded `runDocker`.

- **One instance per process.** The backend has one, each launcher its own; both run the same code. Concurrent resolves share one in-flight probe.
- **Order:** non-empty `CODE_SYSTEM_DOCKER` → used, no probe. Else `docker version` → exit 0 with a server version = `direct`. Else a socket denial → `sudo -n docker version` = `sudo`; both failing is `{ok:false, detail}` (not cached). Anything else is bare `docker`, unsettled.
- **Cache key = the raw override string**, re-read on every `resolve()`/`current()`, so setting the override later takes effect at once and a cached `sudo` cannot outlive it. Failures and unsettled answers are never cached.
- **Invalidation by observation:** `invalidate()` clears the settled mode and re-resolves in the background (no-op when a resolve is in flight or an override is set). `docker.mjs` calls it on a socket denial and, in `sudo` mode, on a `sudo:` refusal.
- **`createDockerTransport({cli})` pins** the invocation (resolver never consulted); otherwise plans read `resolver.current()` per call, so a changed mode reaches the next command and the next file shell. A shell that is open keeps its client until it closes.
- **`Transport.ready()`** (optional) is awaited once by `main.mjs` `resolveTransport` before stdin is read, so the first exec already uses the resolved invocation. It is **bounded** (`READY_BUDGET_MS` in `kinds/docker.mjs`) because it runs before the hello and cc arms `DEFAULT_HANDSHAKE_TIMEOUT_MS` = 10 s (code-conductor `src/systems/providerConnection.ts`), which the pty-helper probe also draws on. When the budget expires the hello goes anyway; the memoised resolve keeps running and `reachability` and the first op pick it up. A direct-probe timeout never reaches the sudo probe, so the resolve itself is at most one probe timeout unless the direct probe is denied. `runDocker` reports `timedOut` on its result so a probe can tell a timeout from an exit 1.
- **Tests:** `tests/dockercli.test.mjs` (resolver, scripted fake), `tests/dockerkind.test.mjs` (plans/classifier/reachability via a stub resolver), `tests/docker-sudo-fallback.test.mjs` (real launcher, stub `docker`/`sudo` on `PATH`). The `Launcher` test helper pins `CODE_SYSTEM_DOCKER` to a nonexistent binary unless a test passes its own.
