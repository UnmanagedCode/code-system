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
the backend would not do: the conductor kills and restarts a plugin backend at any
time (`docs/plugins.md` compliance item 7), and a live provider connection must
not die with it.

cc spawns the launcher with `spawn(argv[0], argv.slice(1))`, **no shell**,
carrying the **orchestrator's** environment and no reliable cwd
(cc's `SystemRecord` carries no `env` or `cwd`). Everything the launcher needs is therefore on its argv or computed from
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
| `src/launcher/kinds/config.mjs`, `kinds/dockerCli.mjs` | helpers every kind validates and composes with; how the docker CLI is invoked ("The docker invocation resolver") |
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
2. An `exec` with `pty` goes to `Terminals.open`, one with `fileOp: true` to the file
   shells (`Session.#markedExec`). Any other goes on:
3. `Session.#exec` registers the id and arms the deadline.
4. `Session.#whenConnected` waits for the shared connection, outside the chain that keeps
   frames in order. A kind without `ensureConnected` goes on in the same tick.
5. `startCommand` spawns the plan and says how it ended.
6. `Session.#ended` writes one frame, and reaps if the command was lost.

A `signal`, `close`, `detach`, `timeoutMs` or shutdown before step 5 means the command never
starts: no process, no reap, and the answer it would have given a running one. A terminal
takes the same step 4 (`Terminals.open`); `input` is held, and a `resize` is the size it
opens at.

**Adding a kind is one file under `kinds/` plus one line in `kinds/index.mjs`.**
Nothing in `registration.mjs` or `store.mjs` changes.

`reap(config, handle)` is protocol MUST 3 for a kind whose children are not its OS
descendants. `handle` carries the host child's pid and the per-exec `token`. The core
generates the token and passes it in the `ExecRequest`, but never puts it in an
environment itself, so a frame-supplied `env` (which **replaces** the environment) is not
polluted: the kind places it far-side inside its own `spawnPlan`.

- `reap` may **throw**: a kind that cannot prove its relay reached the far side must say
  so. The core reports it and carries on.
- It resolves to how many processes it ended, which decides whether a later trigger sends
  another ("Shutdown and reaping").
- For a caller's own command `handle` also carries `anyProgram`; the typedef says what for.

`connect(config)` / `disconnect(config)` are **required on every registered kind**: they are
the operator gate's per-kind side effect, so a kind with nothing to open still implements
them. The backend's two gate routes and the live fixtures call them; the frame loop calls
`disconnect` only when a remote was switched off while its connection was being opened
(`Session.#connected`). What they govern, what may throw and what the backend then does is
in the typedef.

`fileShells(config, {remoteId, loginShell})` is **pure** and required on every kind. It says
how one pool gets its shells: `plan(token)`, the argv of one long-lived `/bin/sh` with the
token in its environment; and, for `ssh` alone, `open` and `close` for the connection they
share ("The file shells").

`classifyFailure(config, {code, stdout, stderr, stderrTail, terminal, loginShell, started})`
is **optional** and reads the *transport's* own error vocabulary, turning a non-zero exit
into a named protocol failure instead of an `exit` frame. Only the kind can own it: for a
stopped container the store record exists, so the failure appears solely as a non-zero exit
of the docker CLI.

- Consulted wherever a client can fail, so one implementation covers `exec`
  (`startCommand` in `run.mjs`), a file shell that does not open (`openFailure` in
  `shell.mjs`), the baseline probe and a terminal. `run.mjs` keeps a bounded head of each
  stream and a bounded tail of stderr for it.
- The tail is for `agent`, whose own diagnostic (a session lost mid-command) comes after the
  command's output, and for ssh on a terminal that ended before it started
  (`terminal: true`, with the remote's `loginShell`) on a host that may be Windows.
- `null`, the common case, or no member: the command's own result.

`ptyPlan(config, req)` is **optional** and **pure**, with `ptyMode` (`'exec'`/`'child'`) and
`ptyResizeRelay`. `req` is the terminal as asked for (`PtyRequest` in `kinds/index.mjs`),
with `nonce`, its marker secret. The kind takes the far-side command and its `answers` from
the shared `trampoline` (`kinds/ptyscript.mjs`) and wraps the command in its client, which
the pty helper runs under a host pty. `answers` says what `terminal.mjs` types at each
marker. A kind without it never advertises `pty`. See "Terminals".

**`ExecRequest.env` is the frame's own `env`**, `null` meaning "inherit the far side's",
never the launcher's `process.env`. Each kind composes with the shared `execEnv`
(`kinds/config.mjs`), which also overlays `CC_REMOTE` **after** a replacement. Why, and
what cc sends: `docs/protocol.md` → "`remoteId` routing".

## The `host` kind

`kinds/host.mjs` execs directly on cc's own machine. It is **not** one of
`REGISTERED_KINDS` and never gets a cc System row.

**Why it is a shipped kind:**

1. **It is the only far side that reaches the test process's own filesystem.** cc's suite
   "builds its fixtures with node's own `fs` and then asks the provider about them, so it
   verifies a provider that reaches **the same filesystem as the test process**"
   (`systems-protocol.md` §10). A docker or ssh target does not, and
   `CC_CONFORMANCE_REMOTE_ID` fixes addressing, not filesystem identity. For the same reason
   `tests/fileops.test.mjs` (the read/write scripts in a real shell) and
   `tests/baseline.test.mjs` (`PROBE_SCRIPT` is valid POSIX sh) run on it.
2. **`npm run conformance` drives the suite through the shipped launcher**
   (`[node, src/launcher/main.mjs, --kind, host]`), so it covers arg parsing, kind
   dispatch, the frame loop, routing and shutdown. A test-only entry point would prove only
   that the transport speaks the protocol.

**The guard: two env seams.**

| Launch | Needs |
|---|---|
| `--kind host --remote a=/some/root` | `CODE_SYSTEM_ALLOW_HOST_KIND=1` |
| `--kind host` (serves unfenced) | that **plus** `CODE_SYSTEM_ALLOW_HOST_KIND_UNFENCED=1` |

- **No shipped code path sets the second one**, only tests do. Preserve that property when
  adding a test: a hand-registered row then needs someone to have exported a variable with
  `UNFENCED` in its name into the orchestrator's environment.
- A `--remote` fence cannot be mandatory: `CAPABILITY_CONFIGS` pass no flags, so every core
  configuration would exit 2 at launch.
- Failure is **stderr + exit 2 before any frame**, so cc's registration answers 502 quoting
  it, which `registration.mjs` surfaces verbatim. `tests/hostkind.test.mjs` pins both seams
  and notes why one condition does not suffice.

**What the seams buy is small.** A cc System row's `launch` is a `string[]` cc validates
only for shape and reachability (`validateLaunch`, `verifySystemLaunch`): no allow-list and
no path check. So whoever can register a System row can already have cc spawn any argv on
its host. `--kind host` adds a standing, protocol-speaking exec service any cc project can
point its *Remote* field at. The seams are **defence-in-depth against our own
auto-registration bug** (a `host` row escaping `desiredRows()`) and against a hand
registration made without understanding it: they stop a misconfiguration, not a compromise.
The `REGISTERED_KINDS` omission separately stops us creating such a row.

**The `--remote` fence is lexical, not containment**: `path.relative` against the root with
no `realpath`, so a symlink inside the root can point anywhere. On `host`, `exec` is
arbitrary anyway; the fence only makes a misroute in a test refusable. Production
`docker`/`ssh` remotes carry no root, and **no kind may treat it as a containment
primitive**.

**Its capabilities are derived from its flags**, as in cc's reference provider:

| Capability | `host` |
|---|---|
| `processGroupSignal` | `true` unless `--no-process-group-signal` |
| `remotes` | at least one `--remote` given |
| `remoteDescriptors` | at least one `--mirror` or `--exclude` given |
| `remoteListing` | follows `remotes` — derived in `src/launcher/main.mjs`, since `FlagRemoteSource` lists exactly the `--remote` ids it routes |

Bare `host` equals `CAPABILITY_CONFIGS[0].caps` and `--no-process-group-signal` equals
`CAPABILITY_CONFIGS[1].caps`; a hardcoded value would fail the suite's deep-equal.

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
| `too-deep` | parses, but nests past `MAX_RECORD_DEPTH`: far enough past it, a record cannot be re-serialised, which would fail the whole listing and `writeRemote` | yes |
| `schema` | `schema` is not `SCHEMA` | yes |
| `id-mismatch` | the record's `remoteId` is not its filename stem. The file is addressed by its name, so a copy of `a.json` saved as `b.json` would otherwise serve a second card for `a` whose Delete removes the real `a` | yes |

A refused record is still listed, as `{remoteId: <stem>, broken: {reason,
message}}`: one broken card on REST and one `not readable` line on MCP.

**Operator policy sits beside `enabled`, not inside `config`**, so it is kind-agnostic and
outside `sameConfig` (`src/api.mjs`): editing it resets neither the gate nor the baseline.

- **`mirror`**: `null` means the remote advertises nothing. Validated once, at the API's
  front door, by `src/mirror.mjs`.
- **`maxChannels`** (the number of file shells, "The file shells"): **written only when
  set**, absent being "the default". Only a kind with `hasChannelPool` accepts a value.
  Validated by `validateMaxChannels` (`src/launcher/pool.mjs`).

**`baseline.loginShell`** (ssh only) is how a command string has to be sent to this host;
its values are the `LoginShell` typedef in `src/launcher/kinds/index.mjs`. Absent means "not
determined", and such a record is served. A config change resets it with the rest of the
baseline. Only `posix` lifts the protections against `cmd.exe` and has cc's listing of `/`
sent without drives added.

**"Read fresh per operation" is achieved by having no cache at all**: `readRemote` is
`readFile` + `JSON.parse` on every call, with no memoisation and no `fs.watch`, so the
backend has nothing to invalidate. Pinned by `tests/store.test.mjs` → *"there is no
cache"*.

**Writes are backend-only and atomic**: a unique temp beside the target
(`<id>.json.<pid>.<seq>.tmp`), `fsync`, `rename` over, unlink on any failure.

### The operator gate (`record.enabled`)

It is a store field because the backend and the launcher are different processes, so **a
toggle in the UI is visible to the very next frame**, with no restart and no IPC.
`tests/gate.test.mjs` pins it in one launcher process, both directions.

**Enforced at one site:** `gateRefusal(rec)` inside `StoreRemoteSource`'s `#configured`
(`src/launcher/remotes.mjs`), reached through `lookup()`, which `session.mjs` calls for the
request frames (`REQUEST_FRAMES`) alone. `list()` filters with the same predicate, so
`listRemotes` **reports** the gate. Follow-on frames are addressed by an id already bound
to a remote. It runs before `baselineRefusal`, so a switched-off remote says *switched
off*. Wire shape: `docs/protocol.md` → "`remoteId` routing".

**Three things are deliberately NOT gated**, each for its own reason:

| Not gated | Why |
|---|---|
| `Transport.reachability` | it queries a host-side artifact only (`docker inspect`, the ControlPath socket) and never the target, and it is how a disabled card still shows probed reality |
| `Transport.reap` | it does not pass through `lookup`, and gating it would abandon far-side processes at shutdown — the MUST 3 leak. An operator disabling a remote *over live work* is the reachable form of that hazard, and is what the test drives |
| `FlagRemoteSource` | it reads no store, so it has no record to carry a gate; cc's conformance suite (`--kind host`) is unaffected by construction |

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

**One record costs at most one card.** Every table lookup keyed by a record field (in
`cardState.mjs` and `RemoteCard`) goes through `cardState.mjs` → `own`, so a
prototype-named kind reads as an unknown one. Each card renders inside a `CardBoundary`: a
record that throws while rendering is drawn as a broken card with Delete, and is tried
again when the record or its open form changes. `App` needs no page-level boundary, as
nothing above the cards renders record content.

**Colour roles** (`src/lib/tone.ts`, pinned by `src/palette.test.tsx`): status is
`success` / `warning` / `destructive`, never `primary`; the `primary` fill (Button
`variant="default"`) is a form's Create/Save only. Connect is an outline button tinted
`success`, Disconnect and Delete `destructive`. The kind badge is `outline` plus a lucide
icon.

**The identity stripe**: each working card's left border is `stripeClass(remoteId)`, the
id's hash reduced to one of `STRIPE_COUNT` classes `stripe-N`, each reading `--cs-stripe-N`
(declared in `index.css` for light and dark; the plugin's only custom properties). No
content reaches a class or a `style`. A broken card's stripe is `border-l-destructive`, the
add tile's `border-l-muted-foreground`.

**Field explanations are tooltips** (`HintTip`): a `role="tooltip"` body behind a "?",
always in the DOM and `hidden` until shown; the "?" and the field's control carry
`aria-describedby`. Visibility is `!dismissed && (open || kbd || (hovered && hoverCapable))`:
`open` is the click toggle, `kbd` a focus no `pointerdown` preceded, and hover counts only
under `(hover: hover)`. Escape or a click on the body dismisses until focus or hover starts
afresh or the "?" is clicked. Not Radix Tooltip, which unmounts while closed (breaking
`aria-describedby`) and does not open on tap. Cards must not clip overflow: the tip hangs
below its label row.

**The Advanced group** (`RemoteForm`) is a native `<details>` with three kinds of member:

| Member | Draft holds | Sent |
|---|---|---|
| advanced config fields (`configFields` with `advanced: true`; same `configField(f)` builder as the others) | the config value | like any connection field: a change **resets the gate and the baseline** |
| mirror form (checkbox `f-mirror-on`, root, excludes) | `{on, root, exclude}`, `exclude` as raw text | `mirrorPayload`; `mirrorSummary` is the badge. Resets neither |
| channel cap (`f-max-channels`, only when the kind serves a `channelCap`) | the raw text, `''` = default | `maxChannelsPayload`: an empty field is omitted on create and `null` on edit; otherwise a number for digits, else the trimmed text, so the backend is the only validator. Resets neither |

- **Open state lives in the draft** (`draft.advancedOpen`, written back on `toggle`, never
  sent): a state derived from the checkbox would collapse the group under the cursor.
  `advancedOpenOnEdit` is true for a stored advanced config value (or a name in
  `storedSecrets`), a stored `maxChannels`, or a mirror that is not exactly
  `mirrorDefaults`.
- **The mirror prefill** is `mirrorDefaults` from `GET /api/remotes`, kept once served, so
  the frontend holds no copy of the default list. Until it arrives only the mirror fields
  are absent, `mirrorPayload` returns `undefined` and the key is omitted: a POST takes the
  kind's default (`mirrorsByDefault`), a PATCH keeps what is stored.

**Forms.** Create renders in a trailing "New remote" tile, Edit inside its card; one draft
at a time. Each is a real `<form>` (every other button is `type="button"`). A secret field
is dropped from the edit draft, so it is never prefilled or re-sent unless typed. A refused
Create/Save shows `error.message` inside the form, so the validators' messages quote the
offending value and an entry's index.

**Card actions are not optimistic.** `runAction` marks the card busy, runs the request, puts
a failure in the notice banner, then refreshes. A route's `warning` becomes a Warning
notice. Delete asks first in a Radix `Dialog`.

**The poll** (`useRemotes`) re-reads every `POLL_MS`, only while the page is visible: each
refresh costs one `docker inspect` / `ssh -O check` **per remote**. It keeps rendering under
an open form (the draft is separate state). Overlapping refreshes land newest-first only (a
sequence counter), so a slow earlier answer cannot put back a gate just moved.

**Routing** is query-string only (`?add`, `?edit=<id>`), written with
`history.replaceState`: cc's bridge demotes `pushState`, and a hash change adds a history
entry. A `popstate` (cc's `navigate`) re-reads the route and drops the draft. A loaded
`?add` or `?edit=<id>` opens no form, as only Add and Edit build a draft.

### Serving and headers

`src/http.mjs` → `createApp({api, distDir, log})` builds the Express app; `server.mjs` only
migrates, calls it and listens. Order: headers first (so the API, 404, 503 and error tail
carry them), the API router at `/api`, then `express.static(distDir, {redirect: false})` or
the 503, the 404 and the error tail. What each answers: `docs/protocol.md` → "Static UI and
headers".

### `KIND_META` and `kindDescriptors()`

Each kind exports a `KIND_META` — its human label and the `configFields` the
card's form is generated from — and `kindDescriptors()`
(`src/launcher/kinds/index.mjs`) collects them, **throwing** for a registered
kind that has none rather than serving a card with an empty form. `host` has no
meta deliberately: it is never registered and never gets a card.

The label lives there and nowhere else: `src/registration.mjs` reads it for the cc System
row. `tests/kindmeta.test.mjs` pins `configFields` against what each kind's
`validateConfig` accepts (same names, every `required` flag really required), a drift that
would fail only in a browser.

| `KIND_META` key | Read by |
|---|---|
| `identityField` | the config field naming the *target* (`container`, `host`; `null` for agent), through `identityFieldFor()`, which throws for a kind lacking it. `src/mcp.mjs` renders with it, so has no per-kind branch. Not on `kindDescriptors()`'s value |
| `secret: true` (field) | withheld from every response |
| `credential: true` (field) | a path naming a credential: served by REST, withheld from MCP |
| `advanced: true` (field) | a **rendering flag only**: drawn inside Advanced, validated, stored and reset like any config field (pinned by `tests/kindmeta.test.mjs`) |
| `channelPool: true` | a record's `maxChannels` means something, read by `hasChannelPool(kind)`. A flag, as `kindDescriptors()` runs on every card poll and a transport factory may throw on a malformed host env; the same test pins it to `fileShells`. `kindDescriptors()` then serves `channelCap` = `CHANNEL_CAP`, else `null` |
| `mirrorByDefault` | `mirrorsByDefault(kind)` |

- `kindDescriptors()` is the `GET /api/kinds` wire shape and builds its object field by
  field, so a new `KIND_META` key stays off the wire.
- `withheldFieldsFor(kind)` is the single funnel for `secret` and `credential`;
  `exposedConfig(kind, config)` is the allowlist every MCP view reads config through
  (declared, non-withheld keys in `config`, every other own key named in `withheld`).
- **Every lookup by kind name is an own-property lookup** (`own` in `kinds/index.mjs`): a
  record's `kind` is whatever its file says, and `constructor` or `__proto__` must not
  resolve. `createTransport` answers `null` for them: a card takes its `unknown kind` path,
  connect and a config PATCH refuse **409** `{error: "unknown kind '<k>'"}`, and disconnect
  still switches the gate off, with the same text as its `warning`. `tests/api.test.mjs`
  pins it.

### The environment seams

Every variable this plugin reads, in one place. To check the list after a change, re-derive
it with all three probes:

```sh
# 1. named reads. tests/ is in scope: some rows are read only there.
grep -rhoE 'process\.env\.[A-Z][A-Z0-9_]*' src/ tests/ server.mjs frontend/ \
  | sed 's/process\.env\.//' | sort -u
# 2. names held in a constant, so probe 1 never sees them.
grep -rhoE "'[A-Z][A-Z0-9_]*'" --include='*.mjs' src/ tests/ \
  | grep -E 'CODE_SYSTEM|^.CC_' | tr -d "'" | sort -u
# 3. the ones nothing names: `os.tmpdir()` reads TMPDIR.
grep -rn 'os\.tmpdir()' src/
```

Not rows, as they do not configure the plugin: `HOME` and `PATH` (composing a child's
environment or a test's); `CC_REMOTE`, `CC_EXEC_TOKEN` and `CODE_SYSTEM_SSH_PASSWORD`, which
we write into a child's; `CC_TEST_FILE_KILL_MS`, which is cc's; other `CC_*` names, which
are test fixtures' own. `execEnv`'s `base` defaults to `process.env`, the baseline of a
frame `env` replacement.

`CONDUCTOR_URL` and `PORT` are **conductor-set**, the rest **operator-set**: cc spawns the
launcher with the orchestrator's environment, and the backend reads the same names.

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
| `CODE_SYSTEM_FAKE_CONNECT` | `tests/fakeTransport.mjs` | gives the fake kind a shared connection to open, gated on the named file. Tests only |
| `CODE_SYSTEM_FAKE_PTY` | `tests/fakeTransport.mjs` | `=1` gives `--kind fake` a `ptyPlan`, so terminals are drivable with no docker. Tests only |
| `CODE_SYSTEM_FAKE_PTY_MODE` / `CODE_SYSTEM_FAKE_PTY_GATE` / `CODE_SYSTEM_FAKE_PTY_RELAY` | `tests/fakeTransport.mjs` | the fake terminal's seams: its `ptyMode`; hold the trampoline until a file exists; turn on the resize relay. Tests only |
| `CODE_SYSTEM_FAKE_STDIN_CUT` | `tests/fakeTransport.mjs` | `=<n>` ends the first payload in each file shell after `n` bytes (`tests/cutTransport.mjs`), so a transfer cut mid-way is drivable through the launcher. Tests only |
| `CODE_SYSTEM_WINDOWS_SSH` | `tests/ssh-windows-live.test.mjs` | a real Windows ssh host as JSON, `{"host","user","identityFile","expect"}`. `expect` is how the host is set up: `cmd` or `git-bash` for its default shell, or `none` for `cmd.exe` with no Git Bash to find; the tests that need another setup skip, naming it. Unset, the test skips naming it. Tests only |
| `CC_CHECKOUT` | `tests/ccCheckout.mjs` | gates every conformance run |
| `CODE_SYSTEM_PYTHON` | `launcher/ptyhost.mjs` → `pythonName`; `tests/agentFixture.mjs`, `tests/conformance-agent.mjs` | the python3 that runs the pty helper; in tests, also the one that runs `agent.py` (the agent suites skip loudly, naming it, without a Python ≥ 3.9) |
| `CODE_SYSTEM_ALLOW_UNSHARED_PID` | `tests/conformance-docker.mjs` | `=1` permits the bound run when the daemon refuses `--pid=container:`. **Refused by default**: cc's suite SIGKILLs a far-side pid in this namespace, and an unoccupied low pid range is luck, not a guard |
| `TMPDIR` | `kinds/sshclient.mjs` → `controlDir`, via `os.tmpdir()` | the ControlPath's parent directory; `controlPathFor` refuses rather than truncates past the ceiling. Also **set** by `tests/conformance-docker.mjs`, to redirect cc's own fixture roots |

#### Why the docker and ssh CLIs are env vars rather than store fields or launch flags

A store field would be an **HTTP-writable executable argv** on cc's host: the REST surface
writes remote records, and `kinds/config.mjs` can keep a stored value from becoming an
option, not from becoming an executable. A launch flag would need its value from somewhere
anyway, and changing it would force re-registration: the launch argv is a function of
(install path, kind) only, which holds cc's connection cache while remotes come and go.

### The startup pass

`src/migrate.mjs` runs once at backend start, before anything serves, and has
**two jobs, in this order**: **upgrade** a record at the immediately previous
schema in place, then **quarantine** a record the current readers still cannot
understand — moved aside, never deleted. Its "already applied" self-check is the
store's own contents, so it needs no marker file.

**Schema 1 → 2** adds `mirror`: `upgradeToSchema2` rewrites a schema-1 record as
`{...raw, schema: 2, mirror: null}`, every other field as it was. It is exact-version
(`raw.schema !== 1` falls through), so a second run rewrites no bytes. Unparsable JSON, a
non-object or a `remoteId` that does not match its filename answer `'skip'`, as
`writeRemote` addresses the file by the record's `remoteId`. The quarantine then moves aside
every record `readRemote` refuses for a reason in `QUARANTINE_REASONS`.

- **The upgrade runs before the quarantine and reads the raw JSON itself**, as must any
  later schema step: `readRemote` refuses an old schema with `'schema'`, which quarantines.
- **No single record may take the pass down**, as `server.mjs` awaits it before `listen` and
  the backend is the operator's only repair tool. The upgrade write and the quarantine move
  are each caught and logged by record. A failed write answers `'failed'` and **skips the
  rest of that record**, which would otherwise be quarantined over a transient disk error.
- Creating the remotes directory is deliberately not guarded: a backend that cannot make
  its store fails loudly.
- **A launcher that meets a record at another schema** refuses that remote with `ENOREMOTE`,
  quoting the schema and naming the backend as the repair. It does not upgrade at read
  time: it can be spawned before the backend has ever run.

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
(`src/systems/providerConnection.ts`). Reaping must finish inside that window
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
gives `exit` as a terminal frame with no cleanup obligation; MUST 3 binds at
*provider exit*, not at operation completion; cc's reference provider does the
same. Reaping every finished exec would cost a round trip into the container per
command for nothing. (Fenced by `tests/docker-live.test.mjs` → *"five commands that exit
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

#### How a spawned command's end is known

(`src/launcher/completion.mjs`.) A client's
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
`CC_EXEC_TOKEN=<nonce>` in the container process's environment; `reap` sends one bounded
`docker exec … /bin/sh -c` that SIGKILLs every process whose `/proc/<pid>/environ` holds it.
Children inherit the environment, so one pass reaches the whole subtree with no discovery
step, `setsid` descendants included. It uses only `tr` and shell built-ins (`node:24-slim`
has no `ps`), and carries no token itself. Handles are reaped in parallel, inside the
deadline.

**A reap must prove it ran.** Without `tr`, or with `/proc/<pid>/environ` unreadable, every
match fails, and a bare `exit 0` would report a clean shutdown while the subtree survived
(`baselineRefusal` gates exec and file operations, never `reap`). So the script counts the
environs it read and answers `CCREAP blind`, exit 3, at zero (it can always read its own);
`Transport.reap` throws without a `CCREAP ok` line, and `Session.#reap` writes that to
stderr without taking the connection down. The one benign failure is the container being
gone or stopped, recognised through the same `classifyFailure` the exec path uses.

## The ssh ControlMaster transport

Measurements: `.wiki/gotchas/ssh-controlmaster-transport.md`; wire contract:
`docs/protocol.md`. Here is the **design**.

**One OpenSSH ControlMaster per target, and connect state lives in the socket**, not in a
process or in memory, so the launcher and the backend agree with **no IPC**. An
`ssh -O exit` issued outside the plugin shows on the next card render, as every
`reachability` re-asks the socket.

#### The ControlPath formula

The one source of truth both processes compute independently (`kinds/sshclient.mjs`):

```
controlPathFor(config) → <os.tmpdir()>/code-system-ssh-<uid>/<sha256(user \0 host [\0port:<port>] [\0password | \0key:<identityFile>])[0..20]>
```

- **Keyed on the connection identity (user, host, port, credential), not on `remoteId`.**
  Two remotes naming one target share a master, and editing a remote's `host` yields
  another socket, so a live master is never reused against a host it was not opened to; the
  old one expires on `ControlPersist`. The separator is NUL, the one byte no field holds.
- **A credential is part of the identity** (`\0password` or `\0key:<path>`), so an ambient
  master is never reused to "prove" a password or key. The password value is never hashed.
- **A port is part of it only when the card sets one**, so an explicit `22` is distinct
  from unset.
- **Credentials ride one funnel, `sshAuth(config, baseEnv)`**, which returns the extra argv
  and the child environment of every ssh call. The password goes by `SSH_ASKPASS` →
  `kinds/askpass.sh` (shipped, 0755) reading `CODE_SYSTEM_SSH_PASSWORD`. The factory takes
  `{cli, env}` so tests inject the base environment. No `sshpass`: a dependency whose own
  exit codes would bypass `classifyFailure`.
- **Secrecy is declared once**, as `secret: true` on a `configFields` entry;
  `secretFieldsFor`, `redactConfig` and `mergeSecrets` read it, and every API response
  passes `publicRecord` (`src/cards.mjs`).
- **A 0700 per-uid directory, not a bare `/tmp` entry**: the path is derivable, so another
  user could pre-create a socket there and have our commands go to their master. A
  directory with the wrong owner or mode is **refused, not repaired**.
- **Past `CONTROL_PATH_MAX` bytes it refuses rather than truncates**, naming `TMPDIR`
  (Linux caps a socket path at 107): a truncated path would be a different socket for the
  launcher and the backend. There is no second formula.

#### Who carries which `ControlMaster`

The design's load-bearing detail, forced by measurement:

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

`ControlMaster=no` means **use a master if one exists, never create one**: it multiplexes
onto a live master with no further authentication and runs with no control directory at
all, whereas `auto` must bind and exits 255 without one. `spawnPlan` must stay pure and the
handshake must do no I/O (`.wiki/gotchas/active-registration.md`), so no plan may create
the directory. A command past the server's `MaxSessions` connects on its own.

#### `connect` is IDEMPOTENT

A `ControlMaster=yes` over a **live** ControlPath does not fail: ssh prints `ControlSocket …
already exists, disabling multiplexing`, authenticates again and **exits 0**, leaving a
background `ssh -N` that owns no socket, while a `-O check` inspects the original master and
reports success. Nothing afterwards can undo it, so opening a connection (`openMaster`, for
the shared connection and each pool's own) asks first. Pressing Connect on a connected
remote costs one `-O check` and no authentication.

| # | Step | On what it finds |
|---|---|---|
| 1 | ssh `-o ControlMaster=no -O check` | **exit 0** → done. **Did not complete** (spawn failed, no exit status, or killed by a signal, which is how its own time bound arrives) → throw naming `CODE_SYSTEM_SSH`, touching nothing. Any other non-zero → continue |
| 2 | `unlink(<ControlPath>)` | `ENOENT` is fine; any other errno (`EISDIR` for a directory there) throws naming the path |
| 3 | ssh `-o ControlMaster=yes -N -f` | non-zero → throw. Exit 0 is not enough: a whole stderr line `ControlSocket <p> already exists, disabling multiplexing` (CRLF-ended, measured) throws |
| 4 | `lstat`, then step 1's check | no file, or a check that answers non-zero or not at all → throw |

- **A check that did not complete is not a "no"**, which would license the unlink and orphan
  a live master. `reachability` reads the same non-answer as "not connected", as a card must
  answer; the other non-zero exits both read alike, so they cannot disagree about a master.
- **A stale socket is reclaimed, not refused.** ssh unlinks it on `-O exit` but not when the
  master dies, and `disconnect` never clears one, so refusing would leave the remote
  unconnectable for good. Safe because the path is ours, in the directory just checked, and
  step 1 proved nothing listens. It also heals a `connect` that died after its spawn.
- **Step 4 proves that this call put a master there** (no degrade wording, and a socket
  where step 2 left none), not that some master answers. A login by another process between
  steps 2 and 3 is told by ssh's wording alone, as `-O check` does not say whose master
  answers. The degraded `ssh -N` it leaves is not bounded by `ControlPersist` and lives
  until its connection drops (measured). No lock is taken between processes: "The login
  rule".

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

#### `reachability` never connects

It is `-O check` against the socket, bounded
at `CHECK_TIMEOUT_MS`, as this runs on every card render: never a round trip into the
target. Its `fingerprint` is `ssh:<identity-hash>:<socket ino>:<socket ctimeMs>`: a new
master means a new inode, so `needsProbe` probes again, and a connect that reused a master
moves nothing. It is `null` on every non-connected answer, including "`-O check` said yes but the
socket cannot be stat-ed": a fingerprint keyed on nothing would cache a verdict
we cannot justify. `detail` names the ControlPath verbatim, which is what makes
an out-of-band `ssh -O exit -o ControlPath=<that>` issuable by an operator.

**The master deliberately survives launcher shutdown.** Shutdown SIGKILLs the launcher's
ssh slaves (OS descendants) and leaves the master: cc restarts launchers, and tearing the
connection down each time would make multiplexing worthless. `ControlPersist=600` ends a
master orphaned by a crashed launcher; whatever goes over it, a reap included, renews that
timer, and file operations (on their own connections) do not. `reap` is still needed, as
killing a local slave does **not** kill the remote command (measured). The master keeps a
killed slave's stderr open until the remote command ends, so node's `close` on that child
waits that long, while `exit` does not.

**How `ssh` reaps: the token scan `docker` uses** (`kinds/reapscript.mjs`, shared with
`agent`). A host known to be Windows gets a script of its own (below). The relay
runs `/bin/sh -c <script>` over a new slave bounded at `REAP_TIMEOUT_MS`, carries **no** token in its own environment so it cannot
kill itself, and must answer `CCREAP ok` or `Transport.reap` throws. Its one
benign failure — the host being unreachable — is recognised through the same
`classifyFailure` the exec path uses, so the two cannot drift. An answer that arrived
counts even if the client was still open at the limit; without one, the warning says
`no answer within <n> ms`.

#### How a Windows host is reaped

(`src/launcher/kinds/winreap.mjs`, when `isWindows`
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
- **Every MCP reply is contract-checked**: `tests/_mcpContract.mjs`'s `checkReply` runs the
  manifest's `outputSchema` through `tests/_jsonSchemaSubset.mjs`, a test-only port of cc's
  checker, on every contract-shaped `POST /mcp` reply in `tests/mcp.test.mjs` and
  `tests/mcp-json.test.mjs` (the router-tail 400s are exempt). `src/` imports neither.
- **Barrier, not sleep.** Frames are handled in arrival order (a promise chain in
  `Session.deliver`), so awaiting a short `exec`'s `exit` proves the earlier frames were
  processed. Only routing and registration are serialised; file operations run detached
  (MUST 4). The chain is needed because resolving a remote is an `await`, and a follow-on
  `signal` can arrive in the same chunk as its `exec`.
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
- **Real docker, self-skipping** (`tests/dockerFixture.mjs`, `tests/docker-live.test.mjs`):
  each test calls `skipUnlessDocker(t)` and returns, and each skip names both invocations
  tried and `CODE_SYSTEM_DOCKER`.
  - The fixture tries `CODE_SYSTEM_DOCKER` (default `["docker"]`), then
    `["sudo","-n","docker"]` after **any** non-answer, and hands the result to everything it
    drives. So the live suites do not exercise the provider's own fallback
    (`tests/docker-sudo-fallback.test.mjs` and `tests/dockercli.test.mjs` do, with stubs),
    and a green run is no evidence that bare `docker` works: name the invocation
    (`resolveDockerCli()`).
  - A gate claim needs both arms by count: the roster running, and skipping with `docker`
    and `sudo` off `PATH`.
  - The gate is a daemon probe (`docker version --format '{{.Server.Version}}'`), not a
    `which`: an unreadable socket still prints the client block and exits 1. Pinned in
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
- **A real sshd, self-skipping, with the roster proved to have RUN** (`tests/sshFixture.mjs`,
  `tests/ssh-live.test.mjs`, `tests/fixtures/sshbox/Dockerfile`):
  - Gated on a Docker daemon *and* a runnable `ssh` (`ssh -V` writes to **stderr**).
  - A final test that never skips asserts `ran === roster.length` with the gate open, and
    `ran === 0` with a non-empty roster with it closed.
  - The image is built with no build context (`docker build -`) from `debian:13-slim`:
    busybox fails the tooling baseline, which would make the suite vacuous, so one test
    asserts the image passes it.
  - A throwaway keypair per target, with `IdentitiesOnly yes` and `IdentityAgent none` so a
    forwarded agent is walled off. The host key is read with `docker exec` into a real
    `known_hosts`. `StrictHostKeyChecking` is not set, as that would test the fixture.
  - Aliases are unique per target: two sharing one would share a master.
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

## Conformance

cc's own `tests/systems-protocol-conformance.test.mjs`, unedited (editing it is how a
provider fakes conformance). Three runners; each skips cleanly without `CC_CHECKOUT` and is
never part of `npm test`. `conformance:docker` also skips, with exit 0, when no docker daemon
is reachable:

| Command | Against | Needs besides `CC_CHECKOUT` |
|---|---|---|
| `npm run conformance` | `--kind host` | nothing |
| `npm run conformance:docker` | `--kind docker`, a container sharing this process's filesystem | a daemon (tried through `CODE_SYSTEM_DOCKER`, or `docker` when unset, then `sudo -n docker`), a writable `<repo>/.conformance-tmp` inside a host bind |
| `npm run conformance:agent` | `--kind agent`, a local broker and `agent.py` | Python 3.9+; not as root |

### The gated conformance run

- **Each runner first runs `tests/protocol-constants.test.mjs`** with `CC_CHECKOUT` and
  aborts if it fails: its gated half parses cc's `src/systems/protocol.ts` for a drifted
  constant; its ungated half pins the values as literals, so a changed mirror reds a plain
  `npm test`.
- **Point `CC_CHECKOUT` at a clone of the pin, never at a live cc worktree**: the runners
  run cc's test runner with `cwd: <checkout>` (`tests/ccCheckout.mjs`).

```sh
git clone --no-hardlinks <cc-checkout> /tmp/cc-pin && git -C /tmp/cc-pin checkout <pin>
ln -s <cc-checkout>/node_modules /tmp/cc-pin/node_modules   # or: npm install in the clone
CC_CHECKOUT=/tmp/cc-pin npm run conformance
```

### The launch surface the suite appends

The authority is the table in `systems-protocol.md` §10, "The launch surface — what the suite
sends beyond the wire contract". What it obliges a provider being verified to do:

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

**The suite does not ask you to fence the `--remote` root**: §10 says so in the row
itself. `docker` and `ssh` have no root at all; `host` fences for the reason under "The
`host` kind".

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
| `a provider without listEntries refuses it EUNSUPPORTED, id-addressed` | `a provider that does not advertise a capability may ignore its frame (§2); the reference provider refuses it` |

A skip not in this table, or another reason string, means the harness changed. The two
`listRemotes` enumeration rows run on `host`, which advertises `remoteListing` whenever it
is given `--remote`.

### The bound conformance run

`docker` and `ssh` always advertise `remotes`, `remoteDescriptors` and `remoteListing`,
which does not bar them: `CC_CONFORMANCE_REMOTE_ID` binds every fixture handle to one named
target, and the third-party capability assertion tolerates those as a superset.
Measurements: `.wiki/gotchas/bound-conformance.md`.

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

**The container's arguments:**

| Argument | Why |
|---|---|
| `--user <uid>:<gid>` | the `EACCES` row chmods a file `000`; root would read it |
| `-v` of the gitignored `.conformance-tmp` | a `-v` source is resolved on the **host**, so it must exist there: a container's `/tmp` does not, the workspace bind does. Both halves are measured (`docker inspect .Mounts` against `/proc/self/mountinfo`), never literals |
| `--pid=container:<self>` | cc SIGKILLs, in its own namespace, a pid recorded on the far side. **A daemon that refuses it aborts the run**; `CODE_SYSTEM_ALLOW_UNSHARED_PID=1` overrides. The runner prints the far-side pid and what this namespace called it |

**The manifest is one table doing both jobs.** Anything not listed must PASS;
anything listed must produce exactly its listed outcome, verbatim skip reason
included; and a listed row that starts passing is **red**, because a manifest
that only catches regressions has stopped discriminating. Every entry carries a
mandatory `cause` that must **cite** a file or a spec section, and the module
throws at import without one.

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

**The two structural non-coverages:**

1. **`processGroupSignal`.** `docker` hardcodes `false` (`docs/protocol.md` → "The
   handshake"). `CAPABILITY_CONFIGS[0]` passes no flags and requires `true`, and §10's
   third-party relaxation covers `remotes`/`remoteDescriptors`/`remoteListing` only, so
   rows of that configuration fail and are not skipped.
2. **The `--remote`/`--mirror`/`--exclude` rows.** `main.mjs` refuses those flags for a
   store-backed kind (exit 2), deliberately: a flag-backed target source there would be a
   second remote path around the `ENOREMOTE` chokepoint in `StoreRemoteSource.lookup`.
   Their advertisements come from `record.mirror`.

§10 says `CC_CONFORMANCE_REMOTE_ID` presupposes `--remote`; this run passes none, and clears
the harness's precondition only because `StoreRemoteSource.hasRemotes()` is constant `true`.

**What the run proves:** every row that passes and launches a provider of ours reached the
shipped `docker` transport under the suite's own fixtures; the rows that pass without
exercising any provider of ours are named in the wiki page, and the run's summary gives the
split. What the launchers wrote to stderr is printed after the suite (`launcher said — …`)
and decides nothing.

**The rows that do not pass** are each an `EXPECTED` entry, with its cause, in
`tests/boundConformanceExpectations.mjs`:

| Bucket | Rows |
|---|---|
| Skips | the reference-only rows above |
| Structural | the two non-coverages |
| `close` reach | the `detach … close kills as far as it reaches` row: `#close`'s far-side reap is subtree-wide while `processGroupSignal: false` promises it is not. No capability configuration satisfies it |
| Terminal | exit signal (`child` mode reports 128+n), env overlay (`$PPID` reads 0 under `docker exec`), input credit (docker's attach path buffers past the host pty) |
| Defect | `exec NEVER rejects …`: the docker CLI writes its never-started diagnostic to stdout, which `session.mjs` streams before `classifyFailure` sees the exit. `host` cannot reach it |
| Defect, shared with `host` | `a path that cannot resolve is ENAMETOOLONG or ELOOP …`: the read script in `fileops.mjs` refuses `[ ! -e "$p" ]` as `ENOENT` |

**`ssh` has no bound run**, and the docker result does not carry over
(`.wiki/gotchas/bound-conformance.md`).

**What the seam carries, and what it does not.** `protocol.mjs`, `session.mjs`
and `fileops.mjs` are kind-agnostic and `spawnPlan` is pure, so **`host` passing
the core suite proves the core's LOGIC for every kind.** The per-kind residue is
argv construction, `reap` and `classifyFailure` — covered for `docker` by unit
tests on the pure `spawnPlan`, `tests/docker-live.test.mjs` against a real
container, and the bound run; and for `ssh` by `tests/sshkind.test.mjs` plus
`tests/ssh-live.test.mjs` against a real sshd.

**It does not carry the core's assumptions about when a transport may speak**: the
`exec NEVER rejects` defect ("The bound conformance run") is in kind-agnostic `session.mjs`
but triggered by where a wrapper CLI puts its own diagnostic.

**Do not add a flag to docker or ssh to fake `remotes:false`**: it would be a test-only
divergence in the one field cc negotiates on, and a bound run needs no such lie.

### The agent bound run

`tests/conformance-agent.mjs` starts a broker on `127.0.0.1:0` over a scratch store and a
real `agent.py`, seeds an enabled `agent` record, waits for it to read connected, probes the
baseline through it, then runs the suite through `--kind agent`. A local agent shares the
filesystem and PID namespace by construction. It refuses to run as root (the `EACCES` rows)
and fails if the session did not survive the run.

Its manifest, `tests/agentConformanceExpectations.mjs`, is filled from a measured run, each
entry quoting the failed assertion and citing the code, checked like docker's;
`tests/boundconformance.test.mjs` pins it against `tests/fixtures/agentSpecReport.txt`.
Against docker's it differs by passing rows alone: the terminal's exit signal
(`ptyMode: 'exec'`), `exec NEVER rejects` (the never-started message is the streamed stderr)
and input credit (`PROTOCOL.ptyInputWindowBytes`).

## Rules for a new kind

1. **Every config field that becomes argv** is validated by the kind as an operand or as a
   flag's argument: `docs/protocol.md` → "Config values that become argv".
2. **`exclusive`'s remaining gap** is a check-then-act race on a target shell that ignores
   `noclobber`: `docs/protocol.md` → "What `exclusive` does and does not guarantee".
3. Its shell reports a child's signal death as 128+n, which the file shells rely on
   (`.wiki/decisions/shell-given-up-on-signal-death.md`).

## The docker invocation resolver

`src/launcher/kinds/dockerCli.mjs` (`createDockerCliResolver`) decides how the docker CLI is invoked; `kinds/docker.mjs` owns the process-wide instance `sharedDockerCli`, built over its bounded `runDocker`.

- **One instance per process.** The backend has one, each launcher its own; both run the same code. Concurrent resolves share one in-flight probe.
- **Order:** non-empty `CODE_SYSTEM_DOCKER` → used, no probe. Else `docker version` → exit 0 with a server version = `direct`. Else a socket denial → `sudo -n docker version` = `sudo`; both failing is `{ok:false, detail}` (not cached). Anything else is bare `docker`, unsettled.
- **Cache key = the raw override string**, re-read on every `resolve()`/`current()`, so setting the override later takes effect at once and a cached `sudo` cannot outlive it. Failures and unsettled answers are never cached.
- **Invalidation by observation:** `invalidate()` clears the settled mode and re-resolves in the background (no-op when a resolve is in flight or an override is set). `docker.mjs` calls it on a socket denial and, in `sudo` mode, on a `sudo:` refusal.
- **`createDockerTransport({cli})` pins** the invocation (resolver never consulted); otherwise plans read `resolver.current()` per call, so a changed mode reaches the next command and the next file shell. A shell that is open keeps its client until it closes.
- **`Transport.ready()`** (optional) is awaited once by `main.mjs` `resolveTransport` before stdin is read, so the first exec already uses the resolved invocation. It is **bounded** (`READY_BUDGET_MS` in `kinds/docker.mjs`) because it runs before the hello and cc arms `DEFAULT_HANDSHAKE_TIMEOUT_MS` = 10 s (code-conductor `src/systems/providerConnection.ts`), which the pty-helper probe also draws on. When the budget expires the hello goes anyway; the memoised resolve keeps running and `reachability` and the first op pick it up. A direct-probe timeout never reaches the sudo probe, so the resolve itself is at most one probe timeout unless the direct probe is denied. `runDocker` reports `timedOut` on its result so a probe can tell a timeout from an exit 1.
- **Tests:** `tests/dockercli.test.mjs` (resolver, scripted fake), `tests/dockerkind.test.mjs` (plans/classifier/reachability via a stub resolver), `tests/docker-sudo-fallback.test.mjs` (real launcher, stub `docker`/`sudo` on `PATH`). The `Launcher` test helper pins `CODE_SYSTEM_DOCKER` to a nonexistent binary unless a test passes its own.
