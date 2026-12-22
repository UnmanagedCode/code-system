# Interface contracts

What this plugin puts on the wire: the `hello` each kind sends, the `remoteId`
routing rules, terminals (the pty exec), the derived file-operation scripts, the
auto-registration exchange, and the backend's two HTTP surfaces — REST and MCP.

The wire contract itself is code-conductor's `docs/systems-protocol.md`; this
page records only **our** side of it.

**That file is not in this repo.** Every `systems-protocol.md §N` citation in
`src/`, `docs/`, `tests/` and `.wiki/` points at
`$CC_CHECKOUT/docs/systems-protocol.md` in a code-conductor checkout —
`CC_CHECKOUT` being the same variable `npm run conformance` is gated on.

## The handshake

Sent once, before any other frame, in answer to cc's `hello`.

```json
{"type":"hello","protocol":1,"provider":"code-system-docker/0.1.0",
 "capabilities":{"processGroupSignal":false,"remotes":true,"remoteDescriptors":true,"remoteListing":true,"pty":true}}
```

| Capability | `docker` | `ssh` | `agent` | `host` |
|---|---|---|---|---|
| `processGroupSignal` | **`false`, final** — see below | **`false`, final** — same reason | **`false`, final** — a signal reaches only the bridge | `true` unless `--no-process-group-signal` |
| `remotes` | `true` always | `true` always | `true` always | at least one `--remote` |
| `remoteDescriptors` | `true` always | `true` always | `true` always | at least one `--mirror`/`--exclude` |
| `remoteListing` | `true` always | `true` always | `true` always | at least one `--remote` — derived from `remotes` in `src/launcher/main.mjs` |
| `pty` | the probe, unless `--no-pty` | the probe, unless `--no-pty` | the probe, unless `--no-pty` | the probe, unless `--no-pty` |

**`pty` is a fact about cc's host, not the target**: `true` iff python3 runs the
vendored pty helper there, probed once per launcher (`probePtyHelper`,
`src/launcher/ptyhost.mjs`). The interpreter is `python3`, or
`CODE_SYSTEM_PYTHON`. A failed probe advertises `false`, writes one stderr line
naming the reason (`terminals are off — …`), and the launcher serves everything
else; cc then refuses a terminal `SYSTEM_NO_PTY`, naming the system and
provider. **`--no-pty` is accepted by every kind** — cc's conformance
configuration 2 appends it to every provider — and skips the probe. See
[Terminals](#terminals--the-pty-exec).

**Those keys and no more.** They are cc's `Capabilities` interface
verbatim (`src/systems/protocol.ts`); a missing key reads as `false` and an
unknown key is ignored, so any other key would be a field with no reader.

**There is NO `system` descriptor**, and we send none. cc's
`HelloProviderFrame` is `{type, protocol, provider, capabilities?}`. The
descriptor the hello used to carry (`os`, `pathSep`, `shell`, `home`) is
deleted: `shell` was the only field cc ever read — it opened the long-lived
shell with it — and that shell is gone. **Do not reintroduce a per-kind
`defaultShell`, a per-remote `shell` field, or a probe for either.** That is about
which shell runs a `shell` exec: always `/bin/bash -lc`. The stored
`baseline.loginShell` is another fact, how a command string has to be sent to
reach an ssh host at all (["`ssh` — what goes on the wire"](#ssh--what-goes-on-the-wire)),
and it is never on this wire.

**`docker`'s `false` is a decision, not a placeholder.** It is *achievable*:
measured, a `docker exec`'d process is already its own process-group and session
leader (so §11 item 2's `setsid` prerequisite is unnecessary) and
`kill -9 -<pgid>` works inside the container, although §11's own
`kill -- -<pgid>` is refused by dash's builtin. It stays `false` because `true`
obliges **signal fidelity** — §5's `signal` row is "delivers exactly that signal"
— i.e. a whole `Transport.signal` seam relaying into the container, for a
capability whose only consumer meant "kill the command". `false` costs nothing:
the core sets `descendantsMaySurvive: true` on every exit it terminated, and the
kind's `reap` SIGKILLs the container-side subtree anyway. Both measurements are
in `.wiki/gotchas/docker-exec-transport.md` so a later card can raise it from a
known position.

**`ssh`'s `false` is the same decision, for the same reason** — `true` obliges
signal fidelity, i.e. a `Transport.signal` seam relaying into the far host — and
it is not restated here. `reap` SIGKILLs the far-side subtree either way.

**`agent`'s `false`** has docker's reason and one more: a command runs under a
bridge process on cc's host, so a signal sent here reaches the bridge, and a
bridge dying kills nothing on the far side (see [`agent`](#agent--what-goes-on-the-wire)).

`docker`, `ssh` and `agent` advertise `remotes`, `remoteDescriptors` **and
`remoteListing` as `true` always**, never derived from what is in the store — cc memoises the handshake per
connection generation, so a capability that flapped as remotes were added, or as
one gained or lost a mirror, would be memoised wrong. See
`docs/architecture.md` for what that costs and why it is accepted.

### The mirror advertisement (`describeRemote` → `remoteDescriptor`)

The **capability** is constant per kind; the **per-remote** answer is the frame.
Both come out of `src/launcher/session.mjs`'s single descriptor-shaping site,
fed by `StoreRemoteSource.mirrorFor` (`src/launcher/remotes.mjs`), which reads
`record.mirror` fresh off the store.

| Remote | Answer |
|---|---|
| enabled, `record.mirror` set | `{"type":"remoteDescriptor","id":…,"mirrorRoot":<mirror.root>,"exclude":[…]}` — the stored entries, in the stored order |
| enabled, `record.mirror` null | `{"type":"remoteDescriptor","id":…}` — **neither field**, §2.1's valid "I advertise nothing"; cc takes the `NO_ADVERTISEMENT` → `noMirror(systemPath)` path, identical geometry to before this existed |
| switched **off**, or unknown id | id-addressed `ENOREMOTE` — `lookup` runs before the frame's own handler, for all four request frames |

**Cost of the always-`true` capability:** one extra request/response pair per
target per connection generation for a remote that advertises nothing. Nothing
downstream of the answer changes.

**A mirror edit is not live.** cc re-asks only on a new connection generation, so
a change reaches an already-running session after the System reconnects. The
mirror fields in the card's Advanced group say so (the group's config fields, the descriptors' `advanced`-flagged
entries, are ordinary config and take effect on the next operation).

**Validated at the store's front door, never here.** `src/mirror.mjs`
(`validateMirror`, bounded by `MIRROR_EXCLUDE_MAX` / `MIRROR_PATH_MAX` from
`src/launcher/protocol.mjs`) refuses a bad advertisement with a **400** on
`POST`/`PATCH`, where the operator can see it. The launcher passes what is stored
through unvalidated, exactly as it does `config`, so cc's
`MIRROR_ADVERTISEMENT_INVALID` (502) is reachable only by hand-editing a store
file.

### Remote enumeration (`listRemotes` → `remoteList`)

`systems-protocol.md` §2.2, **configured membership**: the list is exactly the
ids the configuration routes to, read when the answer is composed. Answered by
`Session`'s `#listRemotes` (`src/launcher/session.mjs`) from the source's
`list()` (`src/launcher/remotes.mjs`).

```json
{"type":"listRemotes","id":"l1"}
{"type":"remoteList","id":"l1","remotes":[{"remoteId":"app-ctr"},{"remoteId":"build-box"}]}
```

**One predicate decides both the listing and the configuration refusal.**
`StoreRemoteSource`'s private `#configured` is what `lookup` refuses
`ENOREMOTE` with and what `list` filters with, so an id is listed exactly when a
request naming it passes configuration.

| Record (`docker`/`ssh`, one file under `<store>/remotes/`) | Listed? | A request naming it |
|---|---|---|
| readable, current `SCHEMA`, this launcher's `kind`, `enabled: true` | **yes** | served |
| …and `baseline.state` is `unsupported` | **yes** — the baseline is not configuration | `EUNKNOWN` |
| …and the target is unreachable (container stopped or gone, ssh exit 255) | **yes** — reachability is never consulted | `ENOREMOTE` from the transport (a reachability refusal) |
| `enabled` not `true` | no | `ENOREMOTE` (the gate) |
| another `kind` | no | `ENOREMOTE` |
| another schema, malformed JSON, unreadable | no | `ENOREMOTE` |
| stem that fails `isValidRemoteId` (`src/store.mjs`) | no | `ENOREMOTE` (`invalid-id`) |
| not a `*.json` file (a `.tmp`, anything else) | no | — |

| Situation | Answer |
|---|---|
| `remotes` directory absent, or no record passes | `{"type":"remoteList","id":…,"remotes":[]}` — a valid empty answer |
| `remotes` directory cannot be enumerated (`readdir` fails with anything but `ENOENT`) | `EUNKNOWN`, **id-addressed**, `message` = `could not enumerate the remotes this provider serves: <reason>` — **never a partial list** |
| `host` without `--remote` (no `remoteListing`) | `EUNSUPPORTED`, id-addressed |
| `host` with `--remote` | exactly the `--remote` ids, in flag order |

- **Never routed, never probes.** The frame names no remote, so it does not go
  through `lookup` (which would refuse it `ENOREMOTE`), and composing the list
  runs no transport method — no `docker`, no `ssh`.
- **Each answer is a fresh store read**, so a gate toggle reaches the very next
  `listRemotes` with no restart, exactly as it reaches the next request.
- **Every listed id is one cc accepts as a Remote.** `REMOTE_ID_RE`
  (`src/store.mjs`) is strictly inside cc's `remoteIdDefect` (mirrored in
  `src/launcher/protocol.mjs`), pinned by `tests/store.test.mjs` → "every id
  the store accepts is one cc accepts as a Remote". `host` refuses a `--remote`
  id that fails `remoteIdDefect` at launch: stderr + exit 2, before any frame.
- **The `EUNKNOWN` reason is passed verbatim**, errno token included. The
  errno-token hazard (`.wiki/gotchas/refusal-message-errno-tokens.md`) is cc's
  exec-path re-parsers; cc reports a `listRemotes` error answer as a failed
  enumeration and shows the message as its reason.
- **cc sends it** (`ProviderSystem.listRemotes`) for the `enumerate_remotes` MCP
  tool and the project dialogs' *Remote* dropdown. A listed id is configured,
  not necessarily reachable. The card UI and `list_remotes` list **every**
  record, broken and switched-off ones included, where `remoteList` carries only
  the configured set.

## `remoteId` routing

Carried by the four **request** frames only — `exec`, `readFile`, `writeFile`,
`describeRemote` — and by nothing else. `listRemotes` is a request frame that
carries **none** and is not routed (above). An id is bound to one remote for its
whole lifetime; `signal`, `close`, `detach`, `data` and `end` are addressed by
`id` alone and we never look for a `remoteId` on them
(`systems-protocol.md:329-333` enumerates exactly those five).

**The gate is therefore checked when an id is BOUND, not per chunk.** A
`writeFile` whose opening frame was already routed completes and lands the file
**whole**, even if the operator disables the remote before its `end` arrives;
the next *request* frame is refused. Pinned by `tests/gate.test.mjs`, with a
barrier proving the write really was routed first.

That is structural rather than a gap: `data` and `end` carry **no `remoteId`**,
so there is no second routing point at which a gate could be consulted. And
nothing is left half-written either way — `session.mjs` buffers every chunk
**host-side** and hands the far side the whole payload in **one** script
invocation at `end` (`src/launcher/fileops.mjs`), so refusing mid-stream would
simply leave the target untouched. That property is this launcher's buffering,
**not** a protocol atomicity promise: a non-`atomic` write ends by copying over
the target in place, and `systems-protocol.md` §6 reserves "a reader never sees
a torn write" for `atomic: true`.

| Situation | Answer |
|---|---|
| no `remoteId`, on a kind advertising `remotes` | `ENOREMOTE`, **id-addressed** — we have no default |
| unknown / absent / unreadable record | `ENOREMOTE`, id-addressed |
| record at another schema | `ENOREMOTE`, quoting the schema found, naming the backend as the repair |
| record whose `kind` is not this launcher's | `ENOREMOTE`, naming the kind it actually is |
| record whose `enabled` is not `true` | **`ENOREMOTE`**, id-addressed — the operator gate. Checked BEFORE the baseline gate. See below |
| record whose `baseline.state` is `unsupported` | `EUNKNOWN`, id-addressed, naming the missing capability. The detail rides `message`; a `stderr` field is also set but **no cc reader consumes it** (see the note below the table) |
| record whose `baseline.state` is `unknown` | **served** — absence of evidence is not evidence |
| `docker` record whose container is **stopped** | `ENOREMOTE`, id-addressed, naming the container and that this provider is attach-only |
| `docker` record whose container **does not exist** | `ENOREMOTE`, id-addressed, naming the **configured** container |
| path or non-placeholder `cwd` outside a fenced remote's root | `EACCES`, id-addressed |
| `describeRemote` without `remoteDescriptors` | `EUNSUPPORTED`, id-addressed |
| `listRemotes` | **not routed** — never `ENOREMOTE`; see "Remote enumeration" above |
| `detach` for a live **`exec`** id | the operation ENDS: deadline cancelled, **no further frames** for it (`exit` included), the command and anything it backgrounded **left running**, and **nothing reaped** — here or at shutdown |
| `detach` for a `readFile`/`writeFile` id, or an unknown one | **dropped** — `exec` ids only |
| a frame for an unknown or already-settled id | **dropped**, not an error |
| an unknown frame **type** | **ignored** — the contract's extension point |
| a malformed line, or one past `MAX_LINE_BYTES` | `EPROTO`, **id-less**, then exit non-zero |

### `detach` — the frame `close` cannot substitute for

`close` is normatively *abandon and kill hard*, plus the far-side reap
(`docs/architecture.md` → "Shutdown and reaping"). `detach` is the opposite and
`close` cannot say it: **the operation is over and nothing is to be killed**
(`systems-protocol.md` §5, `:374-388`). We answer it in `Session.#detach`.

- **Where it comes from.** cc settles a **redirected shell command** on its own
  closing sentinel, not on our `exit` frame, and sends `detach` then (§5
  `:437-456`). **The `exit` may arrive later, or never** — which is why we report
  `exit` on the child's `'close'`, and why moving that to process-exit would be a
  regression, not a promptness win (§5 measured up to 64 KB of stdout lost that
  way). The one exception is an exec we ended with **SIGTERM or SIGKILL** (an
  expired `timeoutMs`, or such a `signal` frame): if `'close'` does not come, it
  is answered at a bound (`docs/architecture.md` → "Shutdown and reaping").
  Another signal arms no bound, and a `close` gets no frame at all.
- **The MUST 3 carve-out, and its mechanism.** MUST 3's exit reap covers
  operations still **open**; a detached exec is closed and is deliberately
  outside it (§1 `:40-57`, §11 `:859-866`). Our implementation of that carve-out
  is the `#execs.delete(id)` in `#detach`, because `Session.shutdown()` iterates
  `#execs` — the deletion is the carve-out, not bookkeeping.
- **Streams stay attached**, reading and discarding: §5 measured that pausing
  them blocks a survivor still writing and destroying them kills it with SIGPIPE.
  `state.closed` is what silences the frames.
- **`detach` is not a capability.** It is absent from §2's classification table
  (`:186-198`), no launch flag gates it, and no `capabilities` key toggles it —
  every `exec` provider owes it.
- **It is MUST 5 (`:59-64`) and it is unenforceable at runtime**: §5 `:386-388`
  says a provider that ignores it leaves the operation open with its deadline
  armed and reaps the command when that fires, and **cc cannot detect that**.
  cc's conformance battery *can* — which is the only reason the omission ever
  surfaced. It is implemented, not tolerated.

**Id-addressing is a MUST, not a nicety.** An id-less `error` frame is
connection-level and would fail every *other* target's in-flight work
(`systems-protocol.md §9`).

**Everything a user will read must ride `message`.** Measured at the pin: cc
drops the `error` frame's `stderr` on the exec path (`src/systems/providerSystem.ts:326-334`
keeps the frame's `code` and does not carry its `stderr` at all) and
nothing reads `SystemError.stderr` on the request path. So `stderr` is carried
and unread — a refusal that put its reason there would reach nobody. (Whether
`baselineRefusal` should move the target's own words into `message` is a
behaviour change on a path this card does not otherwise touch, and is filed
rather than made here.)

**Why the gate's code is `ENOREMOTE`, which is not the literal one.** Nothing
503-shaped exists in the taxonomy (`src/launcher/protocol.mjs`), and the choice is
**forced rather than preferred**: cc's `assertRemoteKnown`
(`src/systems/providerSystem.ts` at the pin) sends one probe `exec` and treats **`ENOREMOTE`
as its sole failure** — every other code is a PASS, because "each of them is the
provider answering ABOUT that remote, which is itself proof it serves it". So
`EUNKNOWN`, `EACCES` or an invented code would make cc resolve the project as
**healthy**, and the gate would surface only as unexplained per-operation
failures with no system-level signal. `EUNSUPPORTED` is worse than useless: it
maps to `501 SYSTEM_NO_REMOTES`, whose advice sends the operator to entirely the
wrong repair. `ETRANSPORT` would be a lie — the gate is explicitly not a
transport failure — and `EACCES` already means "a path outside a remote's root".

`ENOREMOTE` maps to `502 REMOTE_NOT_FOUND` and our message is interpolated
verbatim and untruncated, twice nested, into the sidebar system pill's tooltip
and into a session's redirected `Bash`.

**cc's memo of that check is asymmetric, and nothing on our side can flush it.**
`assertRemoteKnown` short-circuits on `#probedAgainst === hs`
(`src/systems/providerSystem.ts:178`) and assigns the memo at `:183`, *after* the
throw — so a refusal is never remembered (**off→on takes effect on the next
resolution**) while a success is (**on→off stays stale** until the handshake
generation changes). Only cc's advisory resolution signal lags; every operation
against a switched-off remote is still refused here, before the target is
contacted.

**Two hard constraints on the gate's message**, both measured, both pinned by
`tests/gate.test.mjs`:

1. It carries **no `stderr`** — see above.
2. It contains **no standalone FS errno token** (`ENOENT`, `EACCES`, `EEXIST`,
   `ENOTDIR`, `EISDIR`, `ENOSPC`, `ENOTEMPTY`, `EINVAL`). cc's `runGit` and
   `ProviderShell` ignore the structured code and re-derive one from the prose
   with `\b<CODE>\b` matching, which silently downgrades an administrative
   refusal into "git answered non-zero". This applies to **every** kind's
   `classifyFailure` message too — see
   `.wiki/gotchas/refusal-message-errno-tokens.md`.

The gate is checked **before** the baseline gate, deliberately: a switched-off
remote must say *switched off*, not *fails the tooling baseline*. The operator's
own action is the more actionable answer, and a disabled remote's stale baseline
verdict is not what they need to hear.

**`cwd: "/"` is accepted and never fenced.** Every derived operation cc sends
(`stat`, `readDir`, `realpath`, `mkdir`, `removeTree`, `unlink`, `chmod`)
carries `/` as a placeholder with its real target in `argv`. A kind that fenced
it would refuse every derivation while `exec` and the file primitives kept
working.

**`CC_REMOTE`** is injected into the remote command's environment whenever a
frame named a remote. It is positive routing evidence: on a host where two
targets may be the same filesystem, "the command worked" is what a misroute also
looks like. It is overlaid **after** a frame's wholesale `env` replacement
(`execEnv`, `src/launcher/kinds/config.mjs`), so the provider's binding beats a
frame-supplied value.

**An `exec` frame with no `env` means "inherit the FAR SIDE's environment"**, and
the launcher passes exactly that — `null` — to the kind. It never substitutes its
own `process.env`: for `docker` the inherit path is the difference between `git`
resolving in the container and `env: 'git': No such file or directory`, exit 127.
At cc `8b7b10bf`, **no `exec` cc issues carries an `env` frame field** — cc's own
plumbing and a caller's command alike (§7) — so every command runs in the
provider's own environment: the far side's PATH and toolchain, not cc's. A
variable a command needs travels in **argv**, through `env(1)`, which ADDS to
that environment rather than replacing it; that is how the derivations ship
`LC_ALL=C`.

**A frame `env` is still REPLACE, and every kind still implements it.** §5's
`env` row is unchanged at the new pin — an object replaces the environment
exactly as `posix_spawn` does — and cc's `ExecOptions.env` still exists. cc
sending none today is not licence to drop the branch: without it a provider
would silently *overlay* where the contract says *replace*. `docker` satisfies it
with `env -i --` (below); pinned by `tests/dockerkind.test.mjs` and, against a
real container, by `tests/docker-live.test.mjs` L7.

## Terminals — the pty exec

An `exec` carrying `pty` (`systems-protocol.md` §5, "pty exec"), answered by
`ptyStarted`, then `stdout` frames and one `exit`; cc sends `input`, `resize`,
`ack` and `close` for it. The same code serves every kind
(`src/launcher/terminal.mjs`); a kind supplies `ptyPlan`, `ptyMode` and
`ptyResizeRelay`.

**The chain**, and which hop sees what:

```
launcher ─ python3 ptyHelper.py (host pty) ─ client ─▶ far side:
  /bin/sh trampoline        (its own env + CC_EXEC_TOKEN + CC_REMOTE)
    └─ exec <argv | login shell -l>   (+ the in-band blob: overlay, then CC_REMOTE, CC_EXEC_TOKEN, TERM)
```

| Kind | Client the helper runs | `ptyMode` | Resize relay |
|---|---|---|---|
| `docker` | `docker exec -i -t --detach-keys <DETACH_KEYS> [-u <user>] -e CC_REMOTE=… -e CC_EXEC_TOKEN=… -- <container> <trampoline>` — no `-w` | `child` | yes |
| `ssh` | `ssh -tt … -o LogLevel=ERROR -e none [auth] -- <dest> '/usr/bin/env' '--' 'CC_REMOTE=…' 'CC_EXEC_TOKEN=…' <trampoline>` (one remote element); `ControlMaster=no`, so it multiplexes when a master exists. **On a Windows host** the remote element is a fixed starter and `'/usr/bin/env' …` is typed in ("A terminal on a Windows host") | `child` | yes, except on a Windows console |
| `host` | `/usr/bin/env -- CC_REMOTE=… CC_EXEC_TOKEN=… <trampoline>` | `exec` | no |

- **The overlay is in no argv and reaches the program only.**
  `/proc/<pid>/cmdline` is world-readable, so no overlay value is ever an argv
  element — not the helper's, the client's (nor ssh's remote string), nor the
  trampoline's. It travels **in-band over the terminal** (below), and is
  applied only where the program inherits it: never by `docker exec -e` (with
  or without a value), the client's environment, the helper's (its `v` frame
  is always `{}`), or the trampoline's own tools. Order: the far side's own
  environment, the overlay, the plumbing (so an overlay cannot unbind
  `CC_REMOTE` or the reap token), then `TERM`.
- **The program is exec'd as given** (`exec "$@"`), with no `env(1)` in front:
  an `argv[0]` containing `=` is a program, never an assignment.
- **`ptyMode`.** `exec`: the trampoline `exec`s the program, which leads the
  session. `child`: the trampoline stays as its parent and session leader, with
  `trap : INT QUIT TERM`, and reports its status (next item). Docker needs it because the
  exec'd process's `$PPID` reads 0; ssh because its own exit status proves nothing. **A signal death is reported as `code: 128+n, signal: null` on
  both** — a shell cannot tell the two apart.
- **`EXIT` is the end of a `child` terminal.** After the program the trampoline prints a
  window title, `ESC ] 0 ; <nonce> EXIT <code> BEL`. `ExitTitle` takes it out of the
  output, wherever its bytes are split, and drops what follows. The `exit` frame goes out
  once every byte before it is acked for, and then this terminal's own client is hung up,
  never the master.
- **The client ends after `STARTED` with no `EXIT`**: `error` `ETRANSPORT`, never an
  `exit`; the far side is reaped. An `exec` terminal (`host`, `agent`) takes its client's
  exit status and signal.
- **No other operation asks for a tty.** `spawnPlan`, `channelPlan`, `reap`,
  `connect`, `disconnect` and the checks keep docker's no-`-t` and ssh's `-T`.

### The trampoline's marker

`src/launcher/kinds/ptyscript.mjs`. Positional parameters: `<nonce> <cwd> <cols>
<rows> <mode> <N> <argv…>`, where `<N>` is the environment blob's byte count. It
prints ONE line through the terminal at each step; the nonce is 24 random hex
characters per terminal.

| Line | When | Frame |
|---|---|---|
| `<nonce> EPTY` | `[ -t 0 ]` fails — ssh through a master opened under `PermitTTY no` runs the command tty-less | `error` `EPTY` |
| `<nonce> EPTY missing-<tool>` | `command -v` finds no `stty`, `tty`, `id` or `head` (`TRAMPOLINE_TOOLS`) — a terminal's own needs, checked here and NOT by the remote-wide baseline probe | `error` `EPTY`, naming the tool |
| `<nonce> EPTY stty` | `stty -g` or `stty raw -echo` fails — refused BEFORE `OVERLAY`, so the blob never meets a cooked, echoing tty | `error` `EPTY` |
| `<nonce> EPTY overlay` | after `OVERLAY`, the bytes `head -c` returned (counted under `LC_ALL=C`) are not exactly `<N>`, or `head` failed — never a start without the environment | `error` `EPTY` |
| `<nonce> ENOENT` / `ENOTDIR` / `EACCES` | `cd -P` fails (empty or missing → `ENOENT`, not a directory → `ENOTDIR`, else `EACCES`) | `error` with that code |
| `<nonce> OVERLAY` | the terminal is now raw and `-echo`; the launcher writes the blob — `export NAME='value'` lines, the overlay then `CC_REMOTE`, `CC_EXEC_TOKEN`, `TERM` — and the trampoline reads exactly `<N>` bytes with `head -c`, then restores the terminal. Its bytes earn no `inputAck` | none |
| `<nonce> ENOENT` / `EACCES` | `argv[0]` fails the pre-check `ARGV_SCRIPT` makes on cc's side: with a `/`, missing → `ENOENT`, a directory or not executable → `EACCES`; a bare name is searched on the overlay's `PATH` (read in a subshell), where a present but not runnable entry → `EACCES` unless a later one runs | `error` with that code |
| `<nonce> STARTED <tty> <sid>` | after `stty cols C rows R`; `sid` is field 4 after the last `)` of `/proc/$$/stat`, empty without `/proc` | `ptyStarted` |

- Everything up to and including the marker is discarded; everything after is
  `stdout`. **There are no `stderr` frames.**
- No argv runs the login shell from `/etc/passwd` for `id -u`, else `$SHELL`,
  else `/bin/sh`, with `-l`.
- **The client exits before `STARTED`**: the far side is reaped by the whole
  token (no session was reported — a client lost mid-open can leave the
  trampoline alive), and the head (≤512 bytes, `\r` stripped, collected only
  until `OVERLAY`: nothing after it is ever quoted, as it could echo the blob)
  goes to the kind's `classifyFailure` as `{code, stdout: '', stderr:
  head}` — docker's missing/stopped/identity rows and ssh's
  unreachable/auth/host-key rows apply unchanged, plus ssh's **`PTY allocation
  request failed` at exit 255 → `EPTY`** (a direct connection under
  `PermitTTY no`). Anything else is `EUNKNOWN` quoting the head with FS errno
  tokens lowercased.
- **The helper fails before the marker**: `EPTY` when the host could not
  allocate a pty; otherwise `EUNKNOWN` ("the terminal's transport could not
  start"), because a missing docker or ssh CLI is not the target's answer.
  Either way the far side is reaped by the whole token.

### The console form, for a Windows host

On a remote whose stored `loginShell` is `cmd` or `git-bash`, a console host stands
between the trampoline and ssh. It sends what a screen shows, not the bytes written,
and ssh's exit status is 0 for any command that ran; a login that fails still gives 255. `ptyTrampolineArgv({…, viaConsole: true})` and
`src/launcher/terminal.mjs` therefore differ from the above in this:

| What | Console form |
|---|---|
| every marker | a window title, `ESC ] 0 ; <marker> BEL`, which comes through whole. `findMarker` takes both endings |
| the command | `<nonce> COMMAND` first: Git Bash is there, raw and `-echo`; the launcher types the plan's `typed` ("`ssh` — what goes on the wire") |
| the environment | on `OVERLAY`, one line of ASCII, `eval "$(echo <base64>\|base64 -d)"` (`typedBlob`), of which `<N>` is the length. A CR in a value is spelled as `$1` of a function, because Git Bash ignores a literal one in script text and a variable could be one the environment sets |
| the size | not set by the trampoline: ssh has set it |
| the start | after `STARTED` the trampoline waits for one byte. The launcher sends `\n`, ahead of any held input; then the terminal's settings come back, the screen is cleared and the program starts |

- ssh is not waited for after `EXIT`: it stays while a job the program left holds the
  console.
- What the launcher types earns no `inputAck`, and nothing is quoted from `COMMAND` on.
- **The client ends before any marker**, on a remote whose `loginShell` is not
  `posix`: `classifyFailure` also gets `terminal: true` and `stderrTail`, the end of
  what was printed. The rows are in "How an ssh failure becomes a code".

### Refusals before anything starts

| Frame | Answer |
|---|---|
| pty exec while `pty` is not advertised | `error` `EUNSUPPORTED` |
| `cols`/`rows` outside `1..PTY_DIM_MAX`, a non-string `term`, a non-object `pty`, `shell`/`env`/`timeoutMs` present, `argv` empty or not strings, an `envOverlay` name outside cc's `ENV_NAME_RE` or a non-string value, a blob larger than `PTY_INPUT_WINDOW_BYTES` | `error` `EPROTO`, id-addressed |
| `signal` or `detach` naming a terminal | ignored (§5 allows it) |

### Credit

- **Output:** at most `PTY_WINDOW_BYTES` unacked `stdout` bytes; a chunk is
  split at the credit edge, the remainder held and the helper paused until an
  `ack`. Pre-marker bytes never count.
- **Input:** `{"type":"inputAck","id":…,"bytes":n}` for exactly the bytes the
  helper's `w` frame reports written into the **host** pty's master — never on
  receipt. Input that arrives before `ptyStarted`, or while a resize relay is in
  flight, is held and earns nothing until written.
- **The launcher holds at most one window of a peer's input**: what was sent
  and not yet reported written (held, queued in the helper, or in flight) past
  `PTY_INPUT_WINDOW_BYTES` ends that terminal `EPROTO`, id-addressed — the
  mirror of cc's own over-grant rule. The helper driver has its own hard cap.
- **The effective input bound for docker and ssh is one window plus the
  transport's own buffer**, which keeps accepting past the host pty while the
  far program reads nothing: docker ~270–300 KiB, ssh ~2 MiB (its channel
  window), measured. Both are fixed; past them credit stops.

### Resize

`resize` resizes the host pty (the client relays it as SIGWINCH). With
`ptyResizeRelay` the core also runs `stty -F <tty> cols C rows R` on the target
through the kind's own exec path (`makeRunner`, the channel when one is idle),
coalesced to the latest size and bounded at 5 s; input is held until it lands.
A failed relay warns once on stderr and releases the input. `close` and
shutdown abort a relay still in flight, so its detached client cannot outlive
the terminal or the launcher.

**No relay on a Windows console**, which is told by the marker's tty,
`/dev/cons<n>`: no other session can open it. ssh's own window change is the resize
there and input is never held for it. A WSL host's tty is an ordinary one and keeps
the relay.

### Close and shutdown

`close`, or the launcher's stdin closing (MUST 3): the helper hangs the host pty
up (ending the client), then the kind's `reap` runs with the handle's `sid`:

- **`buildSessionReapScript`** (`src/launcher/kinds/reapscript.mjs`): SIGHUP to
  every process carrying the token **whose session is `sid`**, then after
  `SESSION_GRACE_S` SIGKILL to what is left. A job that left the session with
  `setsid` survives; the program and its `&` jobs do not. Same `CCREAP ok|blind`
  proof as the whole-token script. A Windows ssh host gets the same meaning from
  `buildWindowsReapScript` (`src/launcher/kinds/winreap.mjs`).
- No `sid` (no marker yet, or no `/proc`): the whole-token `buildReapScript`.
- `host`'s reap is a no-op: the helper's own hang-up and `killpg` are the close.

**The program exiting on its own is reaped too**, after its `exit` frame, with
the same session scope: docker never forwards a hang-up (measured), so a job the
program left in its session — or the program itself, when it was the client
that died — would outlive the `exit`. Reaping an empty session costs one round
trip and kills nothing. No abandon timer runs once `ptyStarted` is sent: the
terminal's life is its owner's.

## `docker` — what goes on the wire

```
<docker-cli> exec [-i] -w <cwd> [-u <user>] [-e CC_REMOTE=<id> -e CC_EXEC_TOKEN=<tok>]
            -- <container> [env -i -- NAME=VALUE…] <command…>
```

**The `--` after `env -i` is load-bearing, not tidiness.** Frame-supplied env
KEYS are arbitrary and GNU `env` reads leading-`-` operands as its own options.
Measured with `-w /`: `env -i '--chdir=/tmp' PATH=/usr/bin pwd` answers `/tmp` —
the command runs somewhere cc did not ask for — while `env -i -- …` answers `/`.
On coreutils 9.7 `--argv0=` spoofs `$0`; on 9.1 it refuses the exec outright.
Validating keys would not close the class, because the option set is GNU's. The
`-e` inherit path is unaffected: `docker exec -e` takes its value as a separate
argv token (measured).

| Element | Rule |
|---|---|
| `<docker-cli>` | `["docker"]`, or the whole argv named by **`CODE_SYSTEM_DOCKER`** (JSON array of non-empty strings). **Unset**, `kinds/dockerCli.mjs` resolves it: probe `docker version --format '{{.Server.Version}}'`; a socket denial (first stderr line starts `permission denied while trying to connect`) falls through to `sudo -n docker version …` and, if that answers, `sudo -n docker` is used. Daemon down / missing binary / timeout never reach `sudo` and are not cached. A **set** value is used verbatim with no probe (so `["docker"]` opts out). The result is cached per process, keyed on the raw override string; an observed access failure invalidates it. A malformed value throws at transport construction → launcher exit 2 before any frame |
| subcommand | `exec` only. `reachability` uses `inspect`; the invocation resolver uses `version` as a daemon-only probe (no container). **Nothing else, ever** — attach-only is enforced in code (`ALLOWED_SUBCOMMANDS`), never `start`/`stop`/`run`/`rm` |
| `-i` | iff the frame's `stdin` is `pipe`. This is how `writeFile`'s base64 payload reaches the container, and EOF propagates through it |
| `-w <cwd>` | the frame's `cwd`, verbatim, **including `/`** — the plan leaves the host client's own `cwd` unset |
| `-u <user>` | the remote's `config.user` (the card's **Run as**), verbatim. **Absent entirely when unset** — no flag, which is the container's default user. Emitted for BOTH env branches, and left of `env -i`. `reap` carries the same flag (it kills by uid ownership); `inspect` never does |
| `--` | always, so the container name is unambiguously an operand |
| `<command…>` | `argv` form: the argv verbatim. `shell` form: `/bin/bash -lc <shell>` — **absolute**, so it resolves under `env -i` regardless of the frame's PATH, and it is the same interpreter the baseline probe requires |
| `env` absent (`null`) | no `env -i`: the container keeps its own PATH/HOME/toolchain. The two plumbing variables ride as `-e` flags |
| `env` supplied | `env -i -- NAME=VALUE…` prefixed to the command — a **replacement**, which `-e` flags cannot express — and **no** `-e` flags, which `env -i` would wipe. `CC_REMOTE` and `CC_EXEC_TOKEN` are the last entries |
| `detached` | never. The container process is not an OS descendant of the host client, so a group kill does not reach it — claiming otherwise would make every terminated exec falsely omit `descendantsMaySurvive` |

`CC_EXEC_TOKEN` is the per-exec nonce `reap` finds this exec's container-side
processes by (`docs/architecture.md` → Shutdown and reaping).

### The held-open channel

Instead of one `docker exec` or ssh session per frame, the provider holds **one
shell per (target, identity, remote)** open and writes framed commands into it.
The timings, the pool's rules (the wait queue, demand growth, idle probe, idle
close, open backoff) and the idle watchdog are in `docs/architecture.md` → "The
held-open channel". `docker`, `ssh` and `agent` do this; `host` does not. `CODE_SYSTEM_CHANNEL=0` removes it entirely.
How many shells one remote's pool may hold is the record's `maxChannels`, else
`CHANNEL_CAP.default` (`src/launcher/channel.mjs`), read per request frame — see
the architecture doc for raising, lowering and an out-of-range value. `ssh`'s
argv is under "`ssh` — what goes on the wire", `agent`'s under its own section;
`docker`'s is:

```
<docker-cli> exec -i -w / [-u <user>] [-e CC_REMOTE=<id>] -- <container> /bin/sh
```

| Element | Rule |
|---|---|
| `-i` | **always** — the channel's stdin *is* the command stream |
| `-w /` | cc's placeholder cwd, the only one an admitted frame may carry |
| `-u <user>` | the remote's `config.user`, exactly as `spawnPlan` emits it; absent entirely when unset |
| `-e CC_REMOTE` | on the **channel**, not per op: ops inherit it from the shell. Absent entirely when the channel is unrouted |
| `CC_EXEC_TOKEN` | **never here.** It rides as each op's own command prefix (below): a channel-wide token would let a late reap kill the op now running on the channel |

The argv is **invariant across every op that may ride it**, which is what makes a
channel possible: a running shell has no per-op command line. That is also the
pool's key.

**One op at a time per channel**, written as a single compound command — the
shell cannot execute any of it before it has parsed all of it, which is what
makes the ready marker's guarantee independent of the shell's input-buffer size:

```sh
{ printf '\nCCRDY-<nonce>\n'; { head -c <n> 2>&3 3>&- | CC_EXEC_TOKEN=<tok> /bin/sh -c '<script>' 2>&3 3>&-; rc=$?; } 3>&2 2>/dev/null; printf '\nCCEND-<nonce> %s\n' "$rc"; printf '\nCCEND-<nonce>\n' >&2; }
```

The idle probe (`ssh`) is the same framing with `:` as the whole op: no token, no
script, no payload.

With no stdin payload there is no `CCRDY` clause, and the inner group is
`{ CC_EXEC_TOKEN=<tok> /bin/sh -c '<script>' < /dev/null 2>&3 3>&-; rc=$?; }` —
matching the spawn path's `stdin: 'ignore'`, and keeping the channel's own
command stream out of reach of the op.

**An admitted `exec` frame is sent without that `sh`, and without cc's `env`**: behind
`env LC_ALL=C` its argv is the program itself, so the shell starts it with both
variables as its prefix, `CC_EXEC_TOKEN=<tok> LC_ALL=C '<word>' … < /dev/null 2>&3 3>&-`.
The scripts of `readFile` and `writeFile`, and the liveness probe `true`, which is a
builtin, keep the `/bin/sh -c` form. cc can tell the difference in two cases:

| Case | On a channel | On its own exec |
|---|---|---|
| the target lacks the program | exit 127 with the shell's `<program>: not found` (or `command not found`), which cc reads as `EUNKNOWN` | exit 127, `env: … No such file or directory`: `ENOENT` |
| one word is longer than the target's limit for an argument, or for a path | the tool's own `File name too long` as long as the word fits an argument | the same words, or exit 126 with `Argument list too long`, because quoting makes the script one longer argument |

| Element | Rule |
|---|---|
| `<nonce>` | **per call**, from `fileops.mjs`'s `makeNonce`. Never a fixed string: a command that echoed one could otherwise settle its own call early |
| leading `\n` on every marker | puts the marker at the start of a line. The scanner matches the marker **without** it and drops at most one newline directly in front: bash writes that newline on its own, so a leftover writer can land between the two. Bytes that land there stay part of the op's output |
| `CCRDY` | emitted **only** when a payload follows. The payload is released when it comes back, and not before — see below |
| `head -c <n>` | the payload is framed by **exact byte count**, known host-side, unspoofable by content. No delimiter anywhere |
| `3>&2 2>/dev/null` with `2>&3 3>&-` | the held shell's own stderr is discarded while the op runs; the op (and `head`) write to the real one, and never see fd 3. A message that a command cannot start still reaches the op's stderr. When an op is killed, bash would otherwise write the whole command there, token and script included, and its "No such file or directory" text would classify the op as `ENOENT`. `dash` writes only `Killed` |
| `CC_EXEC_TOKEN=<tok>` | a **command prefix**, so it reaches that op's whole process tree and nothing else. `reap` and `reapscript.mjs` are unmodified |
| stdout sentinel | carries the exit code; the call settles on the **AND** of both streams' sentinels |
| stderr sentinel | bare |

**The ready marker is load-bearing, not belt-and-braces.** Measured: dash
over-reads its command stream, so writing the command and the payload
back-to-back lets the shell swallow the payload into its own buffer, where it is
parsed as script text while `head` gets nothing
(`.wiki/gotchas/docker-channel.md`).

**What the marker does NOT guarantee is that the op CONSUMES the payload**, and
`head -c <n>` limits how much is read without failing on less. A
`buildWriteScript` refusal that happens before or inside `base64 -d` leaves
`head` to die of EPIPE with the remainder still unread — in the *channel's*
stdin, where the shell reads it as script text. So **a channel whose payload op
exits non-zero is retired** rather than returned to the pool. A successful
payload op provably drained, so exit 0 is the whole condition; no byte threshold
is involved. (A short write has no payload: the line it reads is always read.) A payload that arrives short is caught by the write script's own
size check ("`readFile` / `writeFile`" below).

**A channel whose op exits 128 or more is retired too**, whatever the op: it, or
a child whose status it passed on, died by signal, and may have left a writer on
the channel's output. A lower status keeps the channel.
`docs/architecture.md` → "The held-open channel" has both reasonings.

#### Which frames ride it

**By exact command vector, never by argv FORM** — `project_bash` sends
`{argv:['bash','--noprofile','--norc','-c',…]}` and every `worktrees.ts` git call
is argv-form too, so a form rule would put `git clone` on a shared sequential
shell. A frame rides the channel only if **every** envelope condition holds *and*
its argv matches exactly one row. The table lives in
`src/launcher/admission.mjs`; drift de-admits a row rather than mis-routing it.

**Envelope:** `type: 'exec'`; `argv` present and no `shell`; `cwd` exactly `/`;
no `env`; `stdin: 'ignore'`; no `timeoutMs`; no `killGraceMs`.

**Vector table** (`env LC_ALL=C` is prepended by cc's `#derive` to every
derivation; only the marked operands are free):

| cc op | admitted argv | free operands |
|---|---|---|
| `stat` | `env LC_ALL=C stat -L -c '%f %s %.3Y' -- <p>` | `<p>` |
| `lstat` | `env LC_ALL=C find <p> -maxdepth 0 -printf '%y\t%m\t%s\t%T@\t%l\n'` | `<p>` |
| `readDir` | `env LC_ALL=C find <operand> -mindepth 1 -maxdepth 1 -printf '%y\t%m\t%s\t%T@\t%l\t%f\n'` | `<operand>`: `<p>/.`, and `/./.` for `/` |
| `readlink` | `env LC_ALL=C readlink -v -- <p>` | `<p>` |
| `realpath` | `env LC_ALL=C realpath -e -- <p>` | `<p>` |
| `mkdir` | `env LC_ALL=C mkdir [-p] -- <p>` | `<p>` |
| `chmod` | `env LC_ALL=C chmod <4 octal digits> -- <p>` | the mode, `<p>` |
| `unlink` | `env LC_ALL=C unlink -- <p>` | `<p>` |
| `removeEntry` | `env LC_ALL=C rm -d -- <p>` | `<p>` |
| `symlink` | `env LC_ALL=C ln -sfnT -- <target> <p>` | `<target>`, `<p>` |
| `readDirs` | `env LC_ALL=C sh -c <READ_DIRS_SCRIPT> sh '%y\t%m\t%s\t%T@\0%l\0%f\0' 1000 <request>…` | one or more `<request>`: `L<abs path>` or `S<abs path>`; the request to list `/` is `L/.`. Over the operand-count or byte bound in `admission.mjs` the frame takes its own exec, with no drift line |
| liveness probe | `true` (no prefix, no operands) | — |
| `removeTree` | `env LC_ALL=C rm -rf -- <p>` | **REFUSED — excluded by name** |

The `-printf` formats are **two-character escape sequences** (`find` interprets
them), compared byte-for-byte, as is the `readDirs` script. `removeTree` is
excluded because `rm -rf` recurses, so nothing in the frame bounds its runtime,
and cc fences it with neither `maxBufferBytes` nor `timeoutMs`. `readDirs` output
is fenced by cc (`maxBufferBytes`): past it cc sends `signal`.

#### Short forms

Some operations have a cheaper command, a **short form**, that a held channel is sent
in place of the one described elsewhere in this document (**today's command**). It
answers the same bytes, exit status and error text, or ends in today's command.

| | |
|---|---|
| Where | a held channel only. The per-op exec (`CODE_SYSTEM_CHANNEL=0`, a released op, one over the channel's bounds) is always sent today's command |
| Runs in | the operation's own process tree, which carries its `CC_EXEC_TOKEN`, so a reap ends it. The atomic write alone runs in the held shell, behind a commit step (below) |
| **Fallback** | today's command stands behind the form in the same script. When the form cannot answer, it prints `CCOLD-<nonce>` and today's command runs; only what follows the mark is the answer. The nonce is per call, so no file content or name can forge it |
| Second dispatch | an answer that cannot be read as the form's is discarded, and today's command runs as an op of its own |
| Seen in | the census field `fell_back` (`docs/architecture.md` → "The channel census line") |

| Operation | Form | Not offered | Falls back when |
|---|---|---|---|
| `readDirs` | one `find` for every requested path, translated on the host (`src/launcher/listingforms.mjs`) | a path other than `/` and `/.` that has an empty, `.` or `..` segment, a slash at its end or a newline | a folder cannot be read or searched; `find` fails for any reason; for a listing of `/` with drives, `/proc/mounts` cannot be read |
| `readDir` of `/` on a host whose drives are added | one `find` over `/` and those drives | every other `readDir` | `find` fails for any reason; `/proc/mounts` cannot be read |
| `readFile` of a whole file | one `tar` of that file, unpacked on the host (`src/launcher/fileforms.mjs`, `shortRead`) | a remote whose stored `baseline.loginShell` is not `git-bash` or `cmd`; a frame with a `length`, or an `offset` other than 0 | the path is not a readable regular file; `tar` is missing or fails for any reason, a file that changed while it was read and one whose archive is over `SHORT_READ_ARCHIVE_KIB` included |
| `writeFile` with `atomic` | `printf` to the temp file by the held shell, then `chmod` and `mv` (`src/launcher/fileforms.mjs`, `shortWrite`) | a remote whose stored `baseline.loginShell` is not `git-bash` or `cmd`; `exclusive` and plain writes; a path as in the first row; a body over `SHORT_WRITE_MAX_BYTES` as the shell reads it | always by second dispatch: the parent is missing or not writable, the target is a folder, `printf`, `chmod` or `mv` fails, or the shell is not Git Bash (`NOT_GIT_BASH`; that remote is then not offered it again for the life of the launcher) |

**The short read** answers only from an archive that is whole: a header whose checksum
holds, all of the data, the zero block behind it and exit status 0. The mode is the
archive's, with the type bits of a regular file. `tar` is not a requirement on any host.
The bound is the archive's: the file padded to whole
blocks, its header, the end blocks and a long name's own entry. So the largest file read
this way is a little smaller than the bound. One that does not fit costs the bound
extra, then goes as today. One that was killed is
refused as today's read is, and is not dispatched again.

**The commit step.** The held shell carries no token, so nothing can kill what it runs
itself. A short write is therefore one command in which that shell

1. checks the folder and the target, writes `<path>.<pid>.<seq>.tmp` and sets its mode;
2. prints `CCRDY-<nonce>` and reads one line, whatever came of step 1;
3. only when that line is `go`, runs `mv -f`; otherwise deletes the temp file;
4. prints `CCDONE-<nonce>` when the `mv` succeeded.

The provider answers the marker with `go`, or with `no` when cc has closed the
operation; a lost channel is an end of input. So a write that was given up before its
commit cannot land later, however long a step hung. `chmod`, `mv` and `rm` carry the
token. The body is part of a command that the shell parses whole or not at all, so a
cut connection cannot shorten it, and it needs no size check. A `chmod` or `mv` ended
by a signal fails the write as today's command does, and is not dispatched again.

What cc can see of a short listing: its stdout arrives after the command has ended,
in pieces of `CHUNK_BYTES`, so a killed one forwards none and cc's `maxBufferBytes`
is reached only then. A folder's attributes and its entries come from one `find`, so
they are of one moment; an automount folder answers with the mounted folder's
attributes.

#### The listing of `/` on a Windows host

Git Bash resolves `/c` but does not name it in a listing of `/`, and cc reads a
listing as complete (systems-protocol.md §7). So on a host that may be Windows the
provider completes cc's two listings of `/` (`completeRootListing`,
`src/launcher/rootlisting.mjs`).

| | |
|---|---|
| Hosts | a kind with `Transport.mayBeWindows` (ssh) whose stored `baseline.loginShell` is not `posix`, an absent one included. Every other remote is sent cc's exact command |
| Commands | `readDir` with the operand `/./.`; `readDirs` with a request `L/.`, one over the channel's bounds included. Any other command is sent as it came |
| What is sent | the shell function `FIND_FUNCTION` in front: `env LC_ALL=C sh -c '<function>⏎find "$@"' sh <cc's find arguments>`, or cc's `readDirs` script with the function before it. On a channel both have a short form in front (above), which adds the same mounts in its one `find` |
| What is added | each top-level mount in the host's `/proc/mounts` that the listing lacks, once, in the format cc asked for. cc's count (`-printf .`) includes them |
| Left out | a mount that cannot be stat'd, such as a drive that is not ready; a mount below another folder; a name `/proc/mounts` escapes |
| Failure | a failing `find` keeps its exit code and stderr; an unreadable `/proc/mounts` fails the listing. Neither answers without the drives |
| A command of cc's that lists `/` (an `/./.` or `L/.` word behind `env LC_ALL=C`) and matches no row of the table | `error` `EUNKNOWN`; nothing is run |

`readFile` and `writeFile` ride the channel too, admitted by **provenance**: they
reach it through `makeRunner`, whose only callers are `fileops.mjs` and the
backend's baseline probe, and `fileops.mjs` authors those scripts itself. They
never enter `session.mjs`'s `#execs` map, never emit an `exit` frame and never
accept `detach`.

**Routing is invisible on the wire**: an admitted frame and a refused one produce
the same frame types, the same decoded streams and the same `exit` — with one
addition an admitted frame alone can see:

| Frame | When | Meaning |
|---|---|---|
| `{type:'error', id, code:'ETIMEDOUT', message}` | an admitted `exec`, `readFile` or `writeFile` found every channel of its remote busy and none came free within `CHANNEL_WAIT_MS` (`src/launcher/channel.mjs`) | the operation **never started**. The message holds no FS errno token (`.wiki/gotchas/refusal-message-errno-tokens.md`) |
| `{type:'exit', id, code:1, signal:<sig>, timedOut:false}` | a `signal` frame named an admitted `exec` still **queued** for a channel | withdrawn; it never ran, so no `descendantsMaySurvive` |
| nothing | `close` or `detach` named an admitted `exec` still queued | withdrawn; it never ran |

An admitted op whose remote has no live channel and cannot open one takes the
per-op spawn, so a stopped container still answers `ENOREMOTE` as above.

### How a docker failure becomes a code

Measured against Docker Engine 29.7.2. **Note the channel**: a daemon-level
refusal is on **stderr** with exit 1, but a command that never started is on
**stdout** with exit 127 or 128 — so a stderr-only classifier is blind to it, and
`fileops` finds that text where its header should be.

`reachability` for a running container in `sudo` mode appends ` — via \`sudo -n docker\` (root-equivalent on this host)` to its detail (the card and the `list_remotes` json view; the text view never shows `detail`). When neither `docker` nor `sudo -n docker` can reach the socket, `reachability` answers `connected:false` with the resolver's detail and runs no `inspect`.

| Exit | Stream | Text | Verdict |
|---|---|---|---|
| 1 | stderr | `Error response from daemon: No such container: <name>` | `ENOREMOTE` |
| 1 | stderr | `Error response from daemon: container <64-hex> is not running` | `ENOREMOTE`, saying the provider is attach-only |
| 1 | stderr | `Error response from daemon: unable to find user <u>` / `unable to find group <g>` (the configured **Run as** identity) | `EUNKNOWN` naming the container, the identity and the card's Run-as field — **never `ENOREMOTE`**: the container is fine |
| 1 | stderr | `permission denied while trying to connect…` / `Cannot connect to the Docker daemon…` | `EUNKNOWN` naming `CODE_SYSTEM_DOCKER` — **never `ENOREMOTE`**: our access failing is not the remote being absent. A denial also **invalidates** the resolved invocation (re-resolved in the background); in a resolved (non-override) mode its message names both attempts (`docker`, `sudo -n docker`) and the variable by name only |
| 1 | stderr | `sudo: …` / `Sorry, user …` while in `sudo` mode | **not classified** (`null`) — a command can print this itself (`sudo -n` in the container), so it only **invalidates** the resolved invocation and the op reads as the command's own exit |
| 127 | **stdout** | `OCI runtime exec failed: exec failed: unable to start container process: …` (missing binary, or a `-w` that does not exist) | `ENOENT` — §5's "a command that never started is an `error` frame, not an `exit` frame" |
| **128** | **stdout** | `OCI runtime exec failed: exec failed: Cwd must be an absolute path` (a non-absolute `-w`) | `ENOENT`, same reason. Note the different exit code, and that this message lacks the `unable to start container process: ` segment the other two share |
| anything else | — | — | **not a transport failure**: the command's own `exit` frame |

Every row is guarded so a command cannot forge a verdict: the daemon rows
additionally require an **empty stdout** (docker writes none there), and the
never-started rows require an **empty stderr** plus
`OCI runtime exec failed: exec failed: ` as the very first bytes of stdout — the
longest stem all three share. On that path stdout would be the *command's* own
output had a command run, so the stderr guard is a bound on plausibility rather
than a proof; forging it yields a named refusal, never a wrong answer. This runs on two paths —
`session.mjs`'s exec close handler and `run.mjs`'s single funnel for `fileops`
and the baseline probe — through one optional `Transport.classifyFailure` member.

## `ssh` — what goes on the wire

```
<ssh-cli> -T -o BatchMode=yes -o ConnectTimeout=5 -o ControlPath=<path>
          -o ControlMaster=no -o ControlPersist=600 [-p <port>]
          -- <user>@<host> "<ONE quoted remote command>"
```

**Credential options.** With no credentials the argv is exactly the above. A
card's credentials add, before `--`:

| Credential | `BatchMode` | Added argv | Child env |
|---|---|---|---|
| password | `no` | `-o NumberOfPasswordPrompts=1 -o PreferredAuthentications=password,keyboard-interactive` | `SSH_ASKPASS=<abs path of kinds/askpass.sh>`, `SSH_ASKPASS_REQUIRE=force`, `CODE_SYSTEM_SSH_PASSWORD=<password>` |
| key file | `yes` | `-i <identityFile> -o IdentitiesOnly=yes -o PreferredAuthentications=publickey` | — |

**A key remote does not pin the identity.** `IdentitiesOnly=yes` restricts ssh to explicitly configured keys, which includes any `IdentityFile` in the operator's config for the host: the card's `-i` key is offered first and the config's keys after it (measured, wiki §13). No per-invocation option removes them without discarding the config. A password remote is not affected — `PreferredAuthentications` excludes public-key auth.


`BatchMode=yes` disables askpass, hence `no` for a password remote. The password
is **never** in argv. `kinds/askpass.sh` answers only a prompt matching
`*[Pp]assword*`; every other prompt gets exit 1, so ssh fails instead of
hanging. Every invocation (`connect`, `reachability`, `disconnect`, `reap`,
`spawnPlan`, `ptyPlan`, `channelPlan`) takes both halves from `sshAuth` in `kinds/ssh.mjs`. A password
remote's `connect` first runs `<cli> -V` and refuses below OpenSSH 8.4; a key
remote's `connect` refuses a missing, unreadable or group/world-accessible file.
The ControlPath hash appends `\0password` or `\0key:<path>` when a credential is
set (the password value is never hashed).

The remote command is a **single argv element**: every token below quoted once
with `wireQuote`, joined with spaces, **and prefixed with one space**, so the
string never begins with `'`. Win32-OpenSSH, when Git for Windows' `bash.exe` is
its default shell, drops every argument after the first word of a command that
begins with `'`; a POSIX login shell skips the blank, so Linux targets parse the
same argv. `remoteCommand` in `kinds/ssh.mjs` is the one function that builds
the string, for `spawnPlan`, `ptyPlan`, `channelPlan` and `reap` alike.

**One spelling, exact on every host this provider serves** (`wireQuote` and
`remoteCommand` in `kinds/ssh.mjs`). It is `shellQuote`'s, except for these. A
command with none of them has exactly `shellQuote`'s bytes.

| In a word | Sent as | Why |
|---|---|---|
| a run of two or more backslashes | each one as `"\\"`, outside the single quotes: `a\\b` is `'a'"\\""\\"'b'` | Git Bash on Windows halves a run unless a `"` follows it directly; fish reads `\\` as an escape inside single quotes |
| a backslash before a `'` or at the end of the word | the same | fish reads `\'` as an escape inside single quotes, so the quote would stay open and later text would run as commands |
| a CR in any word | the whole command as one word of `/bin/sh -c 'set -- "$1" "$(printf "\r")"; eval "exec $1"' sh <command>`, in which each CR is `'"$2"'` | Git Bash ignores a literal CR in script text, and fish has no quoted `$( )` before 3.4 and misreads the quotes after one since |

The login shell therefore needs single quotes, `"\\"` and `\'` outside quotes, and
nothing else. bash, dash, BusyBox ash and fish are tested; fish was measured from
2.7.1 to 4.0.2, and the CR form asks nothing of its version. The CR form costs one
`/bin/sh` and one subshell on the target, for commands with a CR only.

**The words of a `reap`:** `/bin/sh -c <script>` with `reapScriptFor`'s script
(`kinds/reapscript.mjs`). To a host whose stored `loginShell` is `git-bash` or `cmd` they are
`/bin/bash -c <script>` with `buildWindowsReapScript`'s (`kinds/winreap.mjs`), which needs
bash and starts `%SYSTEMROOT%\System32\WindowsPowerShell\v1.0\powershell.exe` for a caller's
own command. Its answers: `docs/architecture.md` → "How a Windows host is reaped".

**How that string reaches the host** (`commandDelivery` in `kinds/ssh.mjs`) depends
on the stored `baseline.loginShell`, which the baseline probe records for ssh:

| `loginShell` | Recorded when the shell that answered is |
|---|---|
| `posix` | on a machine that is not Windows |
| `git-bash` | a POSIX shell on a Windows machine: `uname -sr` begins `MINGW`, `MSYS` or `CYGWIN`, or contains `microsoft` (WSL), in any case |
| `cmd` | `cmd.exe` |
| absent | not determined |

| `loginShell` | Command string | Sent |
|---|---|---|
| `posix` | any | as ssh's argument, exactly as built above |
| `git-bash` or absent | up to `WINDOWS_COMMAND_MAX` characters with the guard | **the guard line**, then the string, as ssh's argument |
| `git-bash` or absent | longer | the guard line, then the fixed `head -c` command below; the string on stdin (`SpawnPlan.stdinHead`) |
| `cmd` | any | **the starter**; the string on stdin |
| any but `posix` | over `LONG_COMMAND_MAX` bytes on stdin | nothing: `error` `EUNKNOWN` naming the size and the limit |

Execs, file operations, held channels and the kill relay all go this way. A
**terminal** differs (`ptyPlan`), because its stdin is its keyboard:

| `loginShell` | Command string | Sent |
|---|---|---|
| `posix` | any | as ssh's argument |
| absent | up to `WINDOWS_COMMAND_MAX` characters with the guard | the guard line, then the string, as ssh's argument |
| absent | longer | nothing: `error` `EUNKNOWN` |
| `cmd` or `git-bash` | up to `PTY_INPUT_WINDOW_BYTES` once encoded | **the terminal's starter** as ssh's argument; the string typed into the terminal |
| `cmd` or `git-bash` | longer | nothing: `error` `EUNKNOWN` naming the size and the limit |

**The guard** (`CMD_GUARD`) is one line in front of the string, closed by a newline:

```
set "code_system" "x=" # & echo code-system: this login shell is cmd.exe>&2& exit 125
```

`cmd.exe /c` stops reading at the first newline. So `cmd.exe` never sees any of
the string, whose quotes it does not honour: it prints the marker and exits 125.
To bash, dash, BusyBox ash and fish the line is a `set` with no effect and a comment.

**The starter** (`CMD_STARTER`) is fixed text, and nothing of the caller's is in it:

```
set "code_system" "x=" # & (for %I in ("%LOCALAPPDATA%\Programs\Git\bin\bash.exe" "%ProgramFiles%\Git\bin\bash.exe") do @if exist %I (%I & exit)) & (for %I in (git.exe) do @if not "%~$PATH:I"=="" if exist "%~dp$PATH:I..\bin\bash.exe" ("%~dp$PATH:I..\bin\bash.exe" & exit)) & echo code-system: Git Bash was not found>&2& exit 125
exec /bin/bash
```

- `cmd.exe` runs the first `bash.exe` it finds, by full path. `bash` by name would
  be WSL's. With none it prints its own marker and exits 125.
- A host whose shell has become Git Bash since runs the second line instead.
- That bash reads its script from stdin, which opens with (`starterHead`):

  ```
  { [ -r ~/.bashrc ] && . ~/.bashrc </dev/null
  export SHELL="$BASH"
  exec <the command string>
  }
  ```

  A copy cut short leaves the `{` open: a syntax error, and nothing runs.
  `~/.bashrc` is read because bash also reads it when sshd starts it directly.
  `SHELL` would otherwise name `cmd.exe`. What follows the `}` line is the
  command's own stdin.
- **An exec runs in that bash itself** (`runInPlace`), which saves a process start. In
  place of the `exec` line:

  ```
  trap - EXIT ERR DEBUG; set +euxv -- <RUN_SCRIPT's parameters, quoted as above>
  <RUN_SCRIPT>
  ```

  The first line undoes what `~/.bashrc` may have left that would change how the script
  ends. An exec with a CR in any word goes as the `exec` line, like the kill relay and
  the held channel.

**A terminal on a Windows host** (`terminalStarter`) is given one string, whichever of
the two shells answers. Only the nonce and a byte count change in it:

```
eval$IFS$1 # "<S>" & ( for %I in ( "%LOCALAPPDATA%\ \..\Programs\Git\bin\bash.exe" "%ProgramFiles%\ \..\Git\bin\bash.exe" ) do @if exist %I ( %I -c "<S>" & exit ) ) & ( for %I in ( git.exe ) do @if not "%~$PATH:I " == " " if exist "%~dp$PATH:I..\ \..\bin\bash.exe" ( "%~dp$PATH:I..\ \..\bin\bash.exe" -c "<S>" & exit ) ) & echo code-system: Git Bash was not found
 '/bin/sh' '-c' '<S>'
```

where `<S>` (`terminalReader`) is

```
g=$(stty -g); stty raw -echo; echo -ne '\033]0;<nonce> COMMAND\007'; s=$(head -c <bytes> | base64 -d); stty $g; IFS=; set -f; eval $s
```

| Reader | What it does |
|---|---|
| `cmd.exe` | reads the first line: an unknown command, then the first Git Bash found runs `<S>`. The places are the starter's |
| Git Bash, started by sshd | gets the first word as its script and `<S>` as `$1`, which `eval$IFS$1` runs |
| a POSIX shell given the whole string (WSL's own sshd) | an empty `eval` and a comment, then the second line |

- Under a terminal, sshd starts the shell through a console host, which takes the line
  apart and puts quotes back only round an argument that holds a space or tab. Hence
  the spaces inside every quoted argument, `\ \..` among them, which names the same
  folder. The other rules are at `terminalStarter`.
- What `<S>` reads is the base64 of (`typedCommand`):

  ```
  { export SHELL="${BASH:-$SHELL}"
  exec <the command string>
  }
  ```

  A copy that loses any part of the closing brace or what is before it is a syntax
  error, and nothing runs. One that loses only the last few characters of the base64 can
  still hold the whole group: then the trampoline runs and asks for the environment.
  **No program starts**: a command is cut only when the connection has ended, so nobody
  answers with the environment or the go byte.
- **A master with no room for another session** costs one more login: the client then
  connects on its own, and the terminal does not notice.

**A command too long for a command line.** Git Bash silently keeps only the first
8,186 characters of a command string and may run them, so a longer one goes behind
this fixed command:

```
 '/bin/sh' '-c' 'set -- "$(head -c <bytes>)"; case $1 in *" #<token>") eval "exec $1";; esac; if command -v head >/dev/null; then echo "code-system: the command did not arrive whole"; else echo "code-system: a command this long needs head on the PATH of the login shell"; fi >&2; exit 125'
```

- `<bytes>` is the byte length of the command string plus ` #<token>`, and stdin
  opens with exactly that. The token is `CC_EXEC_TOKEN`'s value.
- A command that arrives cut has no token at its end: nothing runs, and the answer is
  `EUNKNOWN` with this text (exit 125 before the start mark).
- After it the command's stdin is as asked: end of input for `ignore`, the
  payload or the open pipe for `pipe`.
- `/bin/sh` parses the script, so the login shell needs no more than for every
  other command: the fixed command asks no POSIX syntax of it. That does not make
  tcsh supported (below).
- **On a Linux target one argument is at most about 128 KiB** (the kernel's limit),
  and two forms put the whole command text into one: a command with a CR in any
  word, and a `shell` exec, whose text is `bash -lc`'s argument. Past it nothing
  runs: exit 126, `Argument list too long`. An `argv` exec with no CR has the limit
  per word only. With a stored `posix` the command is ssh's own argument, so cc's
  host refuses it first, in every form: `error` `EUNKNOWN`, `spawn E2BIG`.
- **`head` must be on the login shell's `PATH`.** Without it nothing runs, and the
  `EUNKNOWN` names `head`.
- It costs a `/bin/sh`, a subshell and a `head` on the target, for these
  commands only. On a Windows host the `/bin/sh` is one process start more than
  the login shell parsing the script itself (inferred, not measured).
- **BusyBox limit:** its `head -c` reads past its count, so a payload behind a
  long command is lost there. That needs a `writeFile` to a path thousands of
  characters long, off the channel, before the host has a verdict; the write
  changes nothing and answers `ETRANSPORT` when the decoded data comes up short,
  or `EUNKNOWN` with `base64`'s own message when what is left does not decode.

The words, in order (each quoted, then joined; the wire string has the one
leading space in front of the first):

```
/bin/sh -c <RUN_SCRIPT> sh <nonce> <dir> [-i] -- [CC_REMOTE=<id>] CC_EXEC_TOKEN=<tok> <command…>
```

`RUN_SCRIPT` (owned by `kinds/ssh.mjs`) enters the cwd, runs the command as its child and
prints the **completion marks** round it. It is one line; wrapped here for reading:

```
trap : HUP INT QUIT TERM; printf "\001CC%s+" "$1" >&2;
{ if [ -n "$2" ] && command cd -P -- "$2" 2>/dev/null; then (shift 2; exec /usr/bin/env "$@") 2>&3 3>&-;
  else printf "code-system: cannot change directory to %s: %s\n" "$2" "$(command cd -P -- "$2" 2>&1)" >&3; (exit 125); fi;
  set -- "$1" "$?"; } 3>&2 2>/dev/null;
printf "\001CC%s-%s;" "$1" "$2" 2>/dev/null; printf "\001CC%s-%s;" "$1" "$2" >&2; exit "$2"
```

| Mark | Bytes | Stream | Proves |
|---|---|---|---|
| start | `\x01CC<nonce>+` | stderr | the script runs; all stderr ahead of it is ssh's or the login shell's |
| end | `\x01CC<nonce>-<code>;` | stdout **and** stderr | the command ended by itself with `<code>`, and that stream is whole |

- `<nonce>` is `ExecRequest.nonce`, fresh per exec, so a mark cannot appear in the output
  by accident. A command that reads the nonce in its parent's command line can print one;
  it only chooses its own exit code that way. The nonce is not `CC_EXEC_TOKEN`.
- The launcher takes the marks out (`Completion`, `src/launcher/completion.mjs`). What a
  background child writes after them is passed on.
- The command's signals, umask, open files and environment are those of a plain
  `exec env`. `SHLVL` may differ where `/bin/sh` is bash.
- **The command does not lead a process group**: it is a child of the script's shell and in
  that shell's group, whoever leads it. `kill 0` works, and still gives 143; `kill -- -$$` finds no group.
- A command that kills its parent shell is reported as a lost connection.

`CHDIR_SCRIPT`, for the held channel only, which frames each operation itself, is byte for
byte:

```
[ -n "$1" ] && cd -P -- "$1" 2>/dev/null || { printf "code-system: cannot change directory to %s: %s\n" "$1" "$(cd -P -- "$1" 2>&1)" >&2; exit 125; }; shift; exec /usr/bin/env "$@"
```

**`ssh` takes a SHELL STRING, not an argv, and this is the contract sentence a
reader must not have to derive.** Everything after the destination is joined by
ssh and **tokenized by the target's login shell** (under `cmd.exe`, by the Git Bash
the starter runs), which must read the spelling
above as a POSIX shell does. **tcsh is not supported**: it allows no newline inside
quotes, so the baseline probe and the kill relay fail there. On a Windows host the
string is rewritten and cut before that shell sees it, which the spelling and the
stdin form above work around. Everything past the login shell is named
**absolutely**:
`/bin/sh` enters the working directory and starts `/usr/bin/env`, which
composes the environment, and the `shell` form's interpreter is `/bin/bash -lc`.
**Neither side's `PATH` resolves anything on the way to the command,** with one
exception: a long command sent over stdin needs `head` on the login shell's
`PATH`. The target needs a POSIX `/bin/sh`
and an `env` that honours `-i` and `--`; there is no `--chdir`, which is GNU
coreutils ≥ 8.28 only. The measurement behind the rule — a command split across argv
elements losing its quoting and running as two commands — is in
`.wiki/gotchas/ssh-controlmaster-transport.md` §2.

**There are TWO `--` terminators, and each closes a measured hijack.**

| # | Terminator | Ends | Without it |
|---|---|---|---|
| 1 | before `<user>@<host>` | ssh's option section | a leading-dash host is read as an **option** and the *command* slides into the hostname position |
| 2 | after `<dir> [-i]` | `env`'s option section | a frame env **key** like `--chdir=/` or `--argv0=EVIL` hijacks the cwd or spoofs `$0` (GNU `env`'s options; BusyBox's `env` holds the same line, measured) |

Terminator 2 is emitted in **both** env branches, not just `REPLACE`: on the
inherit branch the assignments are ours, but `<command…>[0]` is the frame's own
`argv[0]` and may start with `-`. The nonce and `<dir>` are positional parameters of the
script, which `shift`s them off before `env` runs, and never begin with `-`.

| Element | Rule |
|---|---|
| `<ssh-cli>` | `["ssh"]`, or the whole argv named by **`CODE_SYSTEM_SSH`** (JSON array of non-empty strings). The shipped default is bare `ssh` — **the operator's own `~/.ssh/config` and agent**, which is what makes a remote's `host` a Host *alias*. A malformed value throws at transport construction → launcher exit 2 before any frame |
| `-T` | always. The operator's config may say `RequestTTY force`, and a pty applies CR translation that corrupts `fileops`' `CCSTAT` header parse (measured) |
| `-o BatchMode=yes` | always (`no` only for a password remote, whose askpass it would disable). Nothing may wait on a human for a passphrase |
| `-o StrictHostKeyChecking=accept-new` | always, on both credential paths. An unknown host key is accepted and recorded, a changed one refused — never a prompt. See *The `known_hosts` policy* |
| `-o ConnectTimeout=5` | always. With `BatchMode`, this is what makes an unreachable host answer in seconds rather than hang past cc's deadline |
| `-o ControlPath=<path>` | provider-computed, never configurable — formula in `docs/architecture.md` |
| `-o ControlMaster` | **`no` on every operation**; `yes` only in `connect`, and only after its own `no` pre-check found no master. `no` means "use a master if one exists, never create one", so the exec path needs no directory and `spawnPlan` stays pure. **`-M` is never emitted**: doubled with `-o ControlMaster=yes` it means `ask`, which `BatchMode` cannot answer (measured) |
| `-o ControlPersist=600` | finite, so a master orphaned by a crashed launcher reaps itself |
| `-p <port>` | only when the card sets a `port`, as two argv elements right after `ControlPersist` and before any credential options. Part of the shared option block, so every dial carries it (exec, `-O check`, connect's master, `-O exit`, the kill relay); the `-V` probe does not dial and has none. Unset emits nothing, so ssh's own default (22, or the config's `Port`) applies. Under an explicit `ControlPath`, `-O check`, `-O exit` and a multiplexed exec ignore `-p` (measured); the port separates masters only through the ControlPath |
| `UserKnownHostsFile` | **never set**: keys are recorded in, and checked against, the operator's own `known_hosts`. See below |
| `/bin/sh -c <RUN_SCRIPT> sh` | enters the cwd and reports the command's end, run on **every** exec with no capability probe. Stands in for docker's `-w`, which has no ssh equivalent; `env --chdir` is never sent (GNU-only). `cd -P` resolves physically, as `chdir(2)` does through `symlink/..` |
| `<dir>` | `cdOperand` in `kinds/config.mjs`. An absolute `cwd` verbatim, **including `/`**; a relative one as `./<cwd>` (so `cd -` cannot mean `$OLDPWD` and `$CDPATH` cannot take over — either would relocate the command silently and print on **stdout**); an empty one stays empty and is refused. A relative `cwd` resolves against the login directory. A `cwd` that cannot be entered exits **125** with our marker first on stderr |
| `env` absent (`null`) | no `-i`: the target keeps its own PATH/HOME/toolchain, except that `cd` updates `PWD`/`OLDPWD` and a non-dash `/bin/sh` may change `SHLVL`. The two plumbing variables ride as `env` operands |
| `env` supplied | `-i` — a **replacement**, as §5 requires. `CC_REMOTE` and `CC_EXEC_TOKEN` are the last entries, so the provider's binding beats a frame-supplied one |
| `<command…>` | `argv` form: the argv verbatim. `shell` form: `/bin/bash -lc <shell>` — the same interpreter the baseline probe requires |
| stdin | nothing in argv. `stdin:'ignore'` already gives ssh a closed stdin, and `'pipe'` is how `writeFile`'s payload arrives and EOF propagates. A long command precedes both (above) |
| `detached` | never. The remote command is not an OS descendant of the client, so a group kill does not reach it |

**The held-open channel** ("The held-open channel" above) is one more dial, on a
**connection of its own**:

```
<ssh-cli> -T -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=5
          -o ControlPath=none -o ControlMaster=no -o ControlPersist=600 [-p <port>]
          [<credential options>] -- <user>@<host> "<ONE quoted remote command>"
```

The remote command is built as above, from the words
`/bin/sh -c <CHDIR_SCRIPT> sh / -- [CC_REMOTE=<id>] /bin/sh`.

| Element | Rule |
|---|---|
| `ControlPath=none` | the channel is never a session on the shared master, so it takes none from the server's `MaxSessions` for that connection, and needs no live master. Each channel authenticates once |
| `<dir>` | `/`, the only cwd an admitted frame may carry |
| `CC_REMOTE` | on the channel, not per op; absent when the channel is unrouted |
| `CC_EXEC_TOKEN` | never here; each op carries its own |
| payload | a `writeFile` payload over `CHANNEL_MAX_PAYLOAD_BYTES` (`kinds/ssh.mjs`) takes its own session instead |
| opening | one at a time per login in a launcher, at any cap, whichever remotes share it; remotes waiting for a channel take turns, one with none first |
| refused login | see below: not repeated for `CHANNEL_AUTH_HOLD_MS` |
| client still opening, control check | killed when the launcher ends |
| idle probe | an idle channel unused for `CHANNEL_PROBE_AFTER_MS` answers a round trip within `CHANNEL_PROBE_MS` before it is given an op, else it is closed. All such channels of a remote are probed at once; the op takes the first to answer, or a new channel |

**A channel whose client exits without opening.** Exit 255 is a failure to
connect, whatever stderr says; any other exit is the ordinary failed open
(backoff, per-op path). Where a live channel serves the same remote with the same
credential, waiting ops are served by it. With none:

| Master (`-O check`, asked only now) | Waiting ops |
|---|---|
| live | run over the master |
| none | get this failure, classified as a per-op exec's that never started: the same code and message, and no exit code |
| the check does not answer in `CHECK_TIMEOUT_MS` | take the per-op path |

- **Held**, in addition, when stderr has a refusal on **any** line:
  `Permission denied (…)`, or `Received disconnect from …: Too many
  authentication failures`. No channel is opened for that login for
  `CHANNEL_AUTH_HOLD_MS` (`src/launcher/channel.mjs`) in this launcher; meanwhile
  ops that find no channel open take the per-op path. No other failure holds.
- **A login** is the channel's argv up to the remote command (the ssh
  invocation, its options, port, key file, `<user>@<host>`) and the password,
  hashed. The remote's id is no part of it, so cards on one account share the
  hold.
- A changed connection setting or card password is another login, tried at once.
  A change outside the card (ssh config, agent, key file contents, the server)
  waits the hold out, or a launcher restart.

**`connect` is four steps, in this order, and it is idempotent.** Steps 1, 3 and
4 each spawn ssh — **three spawns**, in two invocation shapes (`-O check` twice,
`-N -f` once); steps 2 and 4 each also do one filesystem operation.

| # | step | on what it finds |
|---|---|---|
| 1 | ssh `-o ControlMaster=no -O check -- <dest>` | **exit 0** → return `{controlPath, detail}` at once; nothing is spawned and nothing authenticates. **Did not complete** — spawn failed, no exit status, or **killed by a signal before answering** (which is how its own 5 s bound arrives) → throw naming `CODE_SYSTEM_SSH`, touching nothing. **Any other non-zero** → no master; continue |
| 2 | `unlink(<ControlPath>)` | `ENOENT` is fine. Any other errno is a throw naming the path, and it does not continue. A socket whose master is dead is **reclaimed**, because `disconnect` never clears one |
| 3 | ssh `-o ControlMaster=yes -N -f -- <dest>` | non-zero → throw. **Exit 0 is not sufficient**: a whole stderr LINE reading `ControlSocket <p> already exists, disabling multiplexing` is a throw, because ssh degrades to an unmultiplexed connection and exits 0, leaving a background `ssh -N` that owns no socket. The line is CRLF-terminated (measured); the match is line-anchored, which is CRLF-safe in JS |
| 4 | `lstat`, then step 1's invocation again | no file, or a check that answered non-zero or did not answer → throw. Together with step 2 leaving the path absent on every route that reaches step 3, this proves the master **this call** opened, not merely that one answers |

Step 1's non-zero reading is deliberately the same one `reachability` gives the
same command — the wording is never consulted — so the probe and the connect
path cannot disagree about one master. The **did-not-complete** case is where
they part: `reachability` reads it as "not connected" (a card must always
answer), while `connect` refuses, because a non-answer there would license
step 2's unlink against a master that may well be alive.



**No config value ever becomes an `-o`.** Every `-o` value is a provider-owned
constant or the provider-computed ControlPath.

### The `known_hosts` policy

**Trust on first use, refusal on change.** Every dial carries
`-o StrictHostKeyChecking=accept-new` and no `UserKnownHostsFile`:

| Host key | Outcome |
|---|---|
| unknown | accepted, and recorded in the operator's default `known_hosts` (whatever their config's `UserKnownHostsFile` names). On a non-22 port the entry is `[host]:port`. Later dials verify against it |
| matches the recorded one | connects |
| **changed** | refused with no prompt, on both credential paths; `known_hosts` is left untouched. Exec: id-addressed `EUNKNOWN` naming the change; `connect`: a throw saying the same. Repairing it (`ssh-keygen -R`, after verifying the new key) is the operator's own out-of-band action |

- **The recording dial writes one line to stderr first**: `Warning: Permanently
  added '<host>' (<TYPE>) to the list of known hosts.` (CRLF). It never reaches a
  command's stderr: `connect` discards it, and on an exec that dials without a master it
  comes before the start mark. It is a measured lead-in for the classifier, so an auth
  refusal behind it still classifies.
- **Precedence.** A command-line `-o` beats `~/.ssh/config`, so `accept-new`
  overrides a `StrictHostKeyChecking` there. Options in `CODE_SYSTEM_SSH` come
  first and ssh keeps the first value, so
  `CODE_SYSTEM_SSH='["ssh","-o","StrictHostKeyChecking=yes"]'` restores strict
  checking (an unknown key is then refused with the `Host key verification
  failed` row below).
- Pinned against a live target by `tests/ssh-live.test.mjs` → *"an unknown host
  key is accepted on first use and recorded in known_hosts"* and *"a CHANGED
  host key is refused, named as a change, and the recorded key is untouched"*;
  the password path by `tests/ssh-auth-live.test.mjs`, the `[host]:port` keying
  by `tests/ssh-port-live.test.mjs`.

### How an ssh failure becomes a code

**The completion marks decide first** (`verdict`, `src/launcher/completion.mjs`; the whole
table is in `docs/architecture.md` → "How a spawned command's end is known"):

| Marks | Answer |
|---|---|
| both ends | `exit` with the command's own code, 255 included, whatever ssh's exit status is (some servers report 0 for a killed command) |
| start, not both ends | **lost**: `error` `ETRANSPORT`, *the connection to the target ended before the command reported how it ended; it may have run in part*, no `exitCode`; reaped by token, once |
| no start | a 255 or `cmd.exe` row below; else `ETRANSPORT` with ssh's last line (ssh ended 255, 0 or by a signal), or `EUNKNOWN` with it (the login shell ended otherwise). No reap. With stdout already received and ssh ended 255, 0 or by a signal: lost, as above |

- Text from before the start mark is never forwarded as the command's stderr: ssh's mux
  warnings, `Permanently added`, a login shell's noise. It is in the error's message or
  `stderr` when nothing started.
- When a running command's connection drops, ssh prints its own line (`Connection to …
  closed by remote host.`) after the start mark. That line is streamed as stderr before the
  `error` frame.
- A mux warning in front of a refusal the table knows gives `ETRANSPORT` with ssh's last
  line and not the named code.
- An op that waits on a channel whose own login failed is answered as "no start".

**Exit 255 on its own classifies nothing**, so every row below is guarded on
ssh's own wording **plus an empty stdout**. For an exec, the 255 rows and the two
`cmd.exe` rows are read only when the command did not start, and the 125 cwd and 127 rows
only when it did (`classifyFailure`'s `started`). The kill relay, a channel's open and a
terminal have no such fact, and every row is read. The measured collision — including
the remote command's own exit status, which ssh forwards verbatim — is tabulated
once, in `.wiki/gotchas/ssh-controlmaster-transport.md` §1.

| Exit | Stream | Text | Verdict |
|---|---|---|---|
| 255 | stderr | `ssh: connect to host …` / `ssh: Could not resolve hostname …` | `ENOREMOTE`, naming the **configured** host |
| 255 | stderr | `hostname contains invalid characters` | `ENOREMOTE`, naming the configured host |
| 255 | stderr | `Permission denied (publickey…` on a line of ssh's own **opening**; ssh prefixes it on that line with `<user>@<host>: ` | `EUNKNOWN` naming `~/.ssh/config`, the agent and `CODE_SYSTEM_SSH` — **never `ENOREMOTE`**: our access failing is not the remote being absent |
| 255 | stderr | `@@@…@` then `@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @` as the **first two lines** — a changed host key. ssh's `Host key verification failed.` closes this ~900-byte banner, past the 512-byte head the classifier receives, so the banner's opening is the anchor | `EUNKNOWN` naming the change and `ssh-keygen -R`, same reason |
| 255 | stderr | `Host key verification failed` on a line of ssh's own **opening** — either the first line, or the second when ssh prefixes it (with CRLF) with `No <type> host key is known for … strict checking.` Reached only when `CODE_SYSTEM_SSH` forces strict checking | `EUNKNOWN` naming `known_hosts` and `CODE_SYSTEM_SSH`, same reason |
| **127** | stderr | one line opening `env: ` — GNU `env: '<argv0>': No such file or directory`, BusyBox `env: can't execute '<argv0>': No such file or directory`. GNU adds a hint line, `env: use -[v]S to pass options in shebang lines`, when the command name contains whitespace; that exact line (`ENV_SHEBANG_HINT`) is the only permitted second line | `ENOENT` — §5's "a command that never started is an `error` frame, not an `exit` frame" |
| **125** | stderr | `code-system: cannot change directory to <dir>: <the login /bin/sh's own cd diagnostic>`, **opening** stderr — our marker, from `RUN_SCRIPT` | `ENOENT`, same reason. **Note the different exit code.** `125` + an `env: ` line is the *command's own* failure (a nested `env`), and `127` + our marker is too |
| **125** | stderr | `code-system: this login shell is cmd.exe`, **opening** stderr: the guard's answer | `EUNKNOWN` (`cmdShellText`, `src/launcher/hostos.mjs`): the shell is not the one last recorded, nothing was run, Disconnect and Connect |
| **125** | stderr | `code-system: Git Bash was not found`, **opening** stderr: the starter's answer | `EUNKNOWN` (`NO_GIT_BASH_TEXT`): the places looked in, and to install Git for Windows |
| anything else | — | — | **not a transport failure**: the command's own `exit` frame |

**A terminal that ended before any marker, on a host that may be Windows**
(`terminal: true`), is read first by these rows, in this order. They look anywhere in
`stderrTail`, because no command has run whose output it could be, and for the console
title in `stderr` too, because a bash prints all its variables after it. They look at
the exit status only where it is named, because it is 0 there for any command that ran.
All are `EUNKNOWN`. For the two `code-system:` rows, a line the console host wrapped
while its screen scrolled is joined again first (`joinWrapped`). The refused-session line
needs none: the local ssh client prints it, and no console host sees it.

| Text | Message |
|---|---|
| `code-system: Git Bash was not found` | `NO_GIT_BASH_TEXT` |
| `code-system: this login shell is cmd.exe` | `cmdShellText` |
| the window title `…conhost.exe` | `changedShellText`: a Windows host whose default shell is not the one last recorded; nothing was run, Disconnect and Connect |
| `Session open refused by peer`, at exit 255 | the shared connection had no room and a connection of its own failed, with ssh's last line. Not retried |

**Two anchors are in use, and the difference is measured rather than stylistic.**
The rows whose wording *opens the stream* are matched with `startsWith` on the
stream — the strictest available; the changed-key banner opens it too, and is
matched as its first two whole lines. The auth and unknown-host-key rows cannot
be: neither
wording opens the stream (ssh prefixes the first on its line and the second with
a whole line). They are matched **per line, within ssh's own opening**: the walk
takes the first line that matches, and stops as soon as a line is neither a
match nor one of the measured lead-in lines (strict checking's `No <type> host
key is known …`, and the `Warning: Permanently added …` notice a first
connect writes). Forging either therefore requires exiting
exactly 255 (or 127 / 125 with those rows' bytes), writing **nothing** to stdout, and putting
ssh's exact bytes at the *start* of stderr. These rows report the **whole**
normalised diagnostic as `stderr` and quote the **matched line** in the message,
because ssh's host-key refusal spans two lines and the first is the less useful
half.

**The baseline probe acts on the two `cmd.exe` answers** (`probeBaseline` in
`src/baseline.mjs`; `ProtocolError.reason`, which is on no wire). It always asks as
if no `loginShell` were stored:

| Answer to the guarded probe | Then |
|---|---|
| the guard's marker | asked again through the starter; `loginShell: 'cmd'` |
| … and the starter's marker | `unsupported`, the card and every operation say `NO_GIT_BASH_TEXT` |
| never started, and ssh ended 0, 255 or by a signal (the connection's end, as in the table of marks above) | nothing is stored: nobody answered |
| nothing on stdout, and PowerShell's `ParserError` on stderr | `unsupported`, both say `POWERSHELL_TEXT`; no `loginShell` |
| anything else | read as the probe's output |

Only the probe recognises PowerShell. An operation sent to it on an older verdict
runs nothing and is `EUNKNOWN`, "the target's login shell never started the command",
with PowerShell's last line; no message of ours names PowerShell until the card has been
reconnected.

**A nested `ssh`, `scp` or git-over-ssh that is refused** prints the same bytes as our own
refusal, but after the start mark, so it is the command's own exit with its text on stderr.

**The `env` row can be forged by the command.** Its bytes come after the start mark in
both cases. A command's own 125 with `env:`
text, or its own 127 followed by other stderr lines, usually gets an `exit` frame,
but the classifier sees only the stderr head (`HEAD_BYTES` in `session.mjs`,
`CLASSIFY_HEAD_BYTES` in `run.mjs`), so these residuals remain:

- **Nested `env`.** A command whose only act is a failing nested `env` exec exits
  127 with a byte-identical `env: ` line and an empty stdout, which
  `(code, stdout, stderr)` cannot separate from ours.
- **Forged hint.** A command that writes an `env: …` line followed by exactly the
  hint line, exits 127 and writes no stdout is read as never-started — the same
  class as the nested `env`.
- **Long first line.** A first `env: …` line at least as long as the head puts its
  newline outside the head, so a command that exits 127 with empty stdout and such
  a line, then more lines, is read as ours.
- **Truncated hint.** When the first `env:` line is long enough that the head cuts
  the hint line short, the hint is not recognised, and a genuine whitespace-path
  never-started case is reported as an `exit 127` frame. A hint prefix is
  deliberately not accepted; this is a known limitation, conditioned on the first
  line's length relative to the head.
- **BusyBox newline.** BusyBox `env` with a newline in the command name prints two
  physical lines for one refusal and is reported as an `exit 127` frame.

## `agent` — what goes on the wire

A dial-in remote: a Python agent on the target dials the **broker** on cc's host
and authenticates with the remote's secret. The broker-agent wire, the bridge's
unix-socket protocol and every constant are in [`agent-wire.md`](agent-wire.md);
this section is what the kind hands the core.

Every plan runs **`node src/agent/bridge.mjs`** (`process.execPath`, absolute):

| Plan | argv after `bridge.mjs` |
|---|---|
| `spawnPlan` | `--socket <store>/agent/broker.sock --remote <id> --key <keyId> --cwd <cwd> [--stdin] [--env CC_REMOTE=<id>] --env CC_EXEC_TOKEN=<token> -- <command>` — `<command>` is `/bin/bash -lc <shell>` for the shell form, argv verbatim otherwise; a frame `env` **replaces** through `env -i -- K=V… <command>` (the `--` stops a key starting `-` becoming an `env` option) |
| `channelPlan` | `… --cwd / --stdin [--env CC_REMOTE=<id>] -- /bin/sh` — invariant per (remote, secret); a channel op carries its token as its env prefix |
| `ptyPlan` | `… --cwd / --pty [--env CC_REMOTE=<id>] --env CC_EXEC_TOKEN=<token> -- <trampoline>`; `ptyMode: 'exec'` (the agent is the far parent, so the program leads its session and its exit status, signal included, is exact); `ptyResizeRelay: false` |

- **The secret is in no plan.** `--key` is its key id (`keyIdOf` in
  `src/agent/protocol.mjs`), which the broker compares with the session's; a
  session on a previous secret is refused `stale-key`.
- **`--env` is an overlay on the AGENT's environment** — a command inherits the
  agent's `PATH`, `HOME` and user, not cc's.
- **`reachability(config, {remoteId})`** asks the broker over its socket
  (`status`), bounded at 2 s. `connected` only for a live session whose key id
  is the current secret's. `detail`: the agent's host, pid, Python and peer
  address and since when; else `no agent connected` plus the last refusal
  (`wrong-secret` from `<peer>` at `<time>`) and how many times the session was
  replaced; else `listener not running: <the broker's startup error>`.
  `fingerprint` is `agent:<remoteId>:<session>`, so a new session re-probes the
  baseline.
- **`connect`** ensures the broker runs (`ensureBroker`) and throws only if it
  cannot — an agent does **not** have to be connected, because the card comes
  first. **`disconnect`** is a no-op pass: the gate refuses in the launcher's
  lookup, and the agent's session stays.
- **`reap`** runs `kinds/reapscript.mjs`'s script as `/bin/sh -c` through a new
  bridge, bounded at 1200 ms, and must see `CCREAP ok`. `not-connected` and
  `broker-down` are **benign**, truthfully: an agent ends every command of a
  session that ends.
- **A bridge killed kills nothing far-side** (`close` closes the command's stdin
  and keeps draining it); the kill is `reap`. **A dropped agent session ends
  every command it started**, background jobs of detached commands included —
  see [`agent-wire.md`](agent-wire.md#when-a-session-ends).

### How an agent failure becomes a code

The bridge writes ONE stderr line, `code-system-agent: <tag> <message>`, as the
last thing it writes and with no trailing newline, and exits 127
(`never-started`) or 255 (any other tag). `classifyFailure` reads it from the
head **or the tail** of stderr (`stderrTail`, the last 512 bytes): a session
lost after much output puts it past the head. The line must be the **last**
line, with **its** exit status; anything else is the command's own result.

| Tag | Exit | Code | Message |
|---|---|---|---|
| `never-started <ERRNO>` | 127 | `<ERRNO>` (`ENOENT`, `EACCES`, `ENOTDIR`, …) | the whole line, which is the whole of stderr — so the streamed stderr and the error message agree, as cc requires of a spawn error |
| `broker-down` | 255 | `ENOREMOTE` | the listener is not running on cc's host; quotes its startup error when there is one |
| `not-connected` | 255 | `ENOREMOTE` | no agent is connected for '<id>'; names the last refusal |
| `stale-key` | 255 | `ENOREMOTE` | the connected agent used a previous secret |
| `too-many-streams` | 255 | `EUNKNOWN` | the per-session cap |
| `lost` | 255 | `ETRANSPORT` | the agent disconnected while the command ran, and ends its commands when that happens |

Admin messages carry no standalone errno token
(`.wiki/gotchas/refusal-message-errno-tokens.md`). A command can forge the line
on its own stderr; that only mislabels its own failure.

## `readFile` / `writeFile` — derived over `exec`

Both are derived from `exec` in `src/launcher/fileops.mjs`, **once for every
kind**. The target must satisfy cc's POSIX/GNU baseline anyway (cc's own derived
operations are `exec` frames against that toolchain), so `base64` is already
required and a `docker cp` / `scp` path would buy no capability — only a second
code path to keep correct.

Each script runs under `/bin/sh -c` through the **argv** form, not the `shell`
form: `bash -lc` is a *login* shell whose profile output would arrive before the
script's own, and the reads parse the first line.

**read** — one round trip, which on a known Windows host has a short form in front
("Short forms" above):

1. exists? (`-e`, which follows symlinks, so a broken link is `ENOENT`) → dir?
   → readable?
2. `stat -L -c '%f %s'` for the **whole file's** raw mode and size
3. compute the requested extent; above `MAX_FILE_BYTES` refuse `EFBIG`
   **before transferring a byte**
4. `CCSTAT <mode-hex> <size> <want>`, then, when `want` is above 0,
   `{ printf <mark>; tail -c +<off+1> && printf <mark>; } | head -c <want + 2 × mark length> | base64`,
   where `<mark>` is `CCDONE-<nonce>`

**A read succeeds only when the payload passes the check below**, whatever
the exit status says (some ssh servers report 0 for a script killed by SIGKILL).
The mark sits in the byte stream ahead of `base64`, before the file's bytes and
again behind them. The nonce is per call, so file content cannot forge it. The
decoded payload must start with the mark; the **body** is what follows.

| Body | Meaning | Answer |
|---|---|---|
| holds the mark, at its very end, with at most `want` bytes before it | `tail` reached the end of the file without an error | the bytes before the mark |
| holds no mark, and is exactly `want` + mark length long | only the count is proven (`head` filling its limit gives this) | the first `want` bytes |
| anything else, or no opening mark | `tail` failed, something was killed or cut, or something else wrote to stdout | **refused** |

A non-zero exit status refuses the read even when the payload passes. A read is
also refused when the file becomes unreadable within the mark's length past the
requested range.

**What this does not prove** is that nothing else wrote into the payload.
**Without a closing mark only the count is proven:**

| Accepted although wrong | Needs |
|---|---|
| foreign bytes inside a short answer | a write by another process partway through a payload, leaving both marks intact and at most `want` bytes between them |
| a body with no closing mark whose content is not the file's | whatever leaves exactly `want` + mark length bytes. One foreign write can be enough: a single character inside the text of a complete payload regroups everything behind it, closing mark included, and the count can still match |

Foreign output that the base64 decoder drops (characters outside both the
standard and the URL-safe alphabet, `-` and `_` being data, or anything behind
its padding) changes no byte of the answer.

| Short read that succeeds | Answer |
|---|---|
| empty file; `length: 0`; offset past the end | empty |
| `length` beyond the end | what the file holds |
| file grows during the read, no `length` | the first `size` bytes, `size` being the earlier `stat` |
| file shrinks during the read | the bytes still there; `size` is the earlier `stat` |
| `/proc` file (`stat` size 0) with a `length` | its content, `size` 0 |
| `/proc` file without a `length` | empty, `size` 0, as cc's reference provider answers |
| device such as `/dev/zero` with a `length` | exactly `length` bytes |

`isBinary` is a NUL within `BINARY_SNIFF_BYTES` of **the returned range**, not
of the file. The payload is then chunked at `CHUNK_BYTES` into `data` frames —
both ends MUST chunk — followed by `end`.

**write** — payload buffered from `data` frames, then one round trip on `end`,
with the base64 riding on the command's **stdin** (never argv). A small atomic write on
a known Windows host has a short form ("Short forms" above):

| Mode | Script |
|---|---|
| `atomic` | `mkdir -p` the parent if missing, decode to `<path>.<pid>.<seq>.tmp`, check the size, `chmod`, `mv -f` over — the rename is what makes `mode` **preserving** |
| `exclusive` | `set -C` (noclobber) around the redirect, so the create is atomic (a pre-check gives the common case a clean `EEXIST` first); check the size; delete the file it created if the decode or the check fails |
| plain | decode to `/tmp/cc-write-<random>` (mode 0600), check the size, `cat` over the target, delete the temp file. Writing over the target keeps its mode, inode and symlink, as `fs.writeFile` does |
| `atomic` + `exclusive` | **refused** — an atomic write ends in a rename, which overwrites by definition |

**Every mode checks that the whole payload arrived** (`stat -c %s` against the
decoded size the host put in the script): `atomic` and plain before they touch
the target, `exclusive` on the new file it received into, which is visible while
it is being received and is deleted if the check fails. A transfer
cut mid-way is an ordinary end of input on the far side, and `base64 -d` exits 0
when the cut falls on a 4-character boundary, so its exit status proves nothing.
The check fails closed: a `stat` that cannot answer refuses the write.

| Incomplete payload | Target afterwards |
|---|---|
| `atomic` | unchanged |
| `exclusive` | absent, as before the write |
| plain | unchanged |

**The last step of a plain write is not atomic.** `cat` over the target is a
local copy that truncates first: a full disk or a kill during it can still
damage the target. The size check protects against an incomplete transfer, not
against that.

**A plain write needs a writable `/tmp` with room for the payload**, and fails
with the target untouched otherwise. It stages there and not beside the target,
whose directory may be unwritable. An entry at the staging path when the write
starts, of any kind, is refused `EUNKNOWN` and neither written to nor deleted.
One swapped in between that test and the open is refused if it is a regular file
or a link to one, but not if it is a link to a device or a FIFO; the random name
is what protects against that.

**A write succeeds only when the script reports completion**: exit status 0 AND
the line `CCDONE-<nonce>`, which the script prints after its last step, matched
anywhere in stdout (a login shell may print a banner). The exit status alone is
not enough, because some ssh servers report 0 for a script killed by SIGKILL.
Exit 0 without the line answers the script's own tagged refusal if stderr
carries one, and otherwise `ETRANSPORT`: the write did not report completion,
and the target may or may not have been written.

### How a failure becomes a code

cc's callers branch on these codes — "create the file unless it already exists"
is written as *catch `EEXIST`* — so getting them right is a MUST, not tidiness.
Two sources, and they are read differently:

| Source | Read by |
|---|---|
| **Our own script's refusals** | a **per-call nonce tag**, `CCERR-<nonce> <CODE>`, on stderr |
| Anything else the far side's tools printed | `classifyStderr`, matching the POSIX `strerror` tail. `ENOENT`, `ENOTDIR` and `EEXIST` are **not** taken from it (`TAGGED_ONLY`, `src/launcher/fileops.mjs`): the answer is `EUNKNOWN` with the text |

**"Absent" and "already there" come from a tag only.** The scripts test for all three
conditions and tag them, so the same words without a tag are something else's: a login
profile's, the transport's, a killed tool's. cc creates a file it is told is absent.

**An operation whose client is killed by a signal the launcher did not send** (`docker`,
`ssh`, the agent bridge) is `ETRANSPORT`, whatever is on stderr: nobody knows how far the
script got. An `exec` over such a client (`SpawnPlan.client`) is the same `error` frame,
without an `exitCode`. Both are then reaped by token, once, unless the marks show that the
command never started: an `ssh` client killed before the start mark, with nothing on
stdout, reaps nothing.

**A read that printed its header and then did not finish** is classified by
what is on stderr:

| stderr | Code |
|---|---|
| `classifyStderr`'s first match is `EACCES`: "Permission denied" without "No such file or directory" | `EACCES` |
| any other text (I/O error, device busy, a shell's "Killed", both messages above) | `EUNKNOWN`, with the text in the message |
| empty (killed, or the output was cut) | `ETRANSPORT` |

It is never `ENOENT`: the script has already seen the file, cc reads `ENOENT` as
"no such file" and may create it, and login-shell noise often contains "No such
file or directory". A tagged refusal of the script's own keeps its code even
under exit status 0.

**An incomplete write payload is `ETRANSPORT`** (tagged), when the cut left nothing
for the decoder to object to. A cut inside a 4-character group is usually
`base64`'s own error first, which classifies as `EUNKNOWN`. When the connection
itself is gone the script's answer cannot arrive, and the transport's own
failure is what is reported.

**The tag exists because matching the tail is spoofable by a path.** The scripts
interpolate the requested path into their own failure text, so a file named
`.../Is a directory` would make a missing-file `ENOENT` classify as `EISDIR`.
Exit codes are no help either: the same noclobber failure is exit 2 on dash and
exit 1 on bash, measured on this host. The tag is matched anywhere in stderr —
so it does not depend on whether the shell printed its own message first — and
is **stripped before the stderr is reported to cc**.

It is unforgeable because of *when* the nonce is made: cc fixes the path in its
request frame, and the nonce is generated **per call, afterwards**, 48 random
bits each time. A pre-existing filename cannot contain a nonce that did not
exist when the file was named. **Reusing a nonce across calls, or hoisting it to
module scope, breaks that** — it is pinned in `tests/fileops.test.mjs`.

Each tagged line still carries the POSIX tail after it, for a human reading the
error, and the scripts still emit those tails explicitly rather than letting the
shell's wording through — shells disagree (a failed redirect says "Directory
nonexistent" on dash and "No such file or directory" on bash).

### What `exclusive` does and does not guarantee

`set -C` is the shell's `O_EXCL`, and it was measured honoured by both dash and
bash on this host. A dangling symlink counts as existing: `EEXIST`, and the
link is left alone. Two gaps are **stated rather than claimed away**:

- **The residual exposure is a RACE, not a routine truncation — now scoped, and
  accepted rather than hardened.** The script's `-e` / `-L` pre-check is a
  plain `test` that **no shell can ignore**, so a file that already exists when
  the write starts is refused whatever the target shell does about `noclobber`.
  That is pinned on the bytes themselves by `tests/ssh-live.test.mjs` →
  *"an exclusive write … leaves the bytes intact"*, which reads the file back
  **out of band** rather than trusting the refusal — asserting only the code
  would pass a build that truncated first and then refused.
  What `set -C` uniquely buys is the **check-then-act window**: a file created
  *between* the pre-check and the redirect. On a target shell that silently
  ignored `noclobber`, that window — and only that window — degrades to a
  truncating write, and nothing this plugin ships can detect it.
  Both kinds that reach a shell which is not ours now exercise `exclusive`
  against a real target (`node:24-slim`'s dash, `debian:13-slim`'s dash) and get
  `EEXIST`; that is two images, not a guarantee. Hardening `fileops.mjs`
  further was rejected: it is shared by every kind, and no measurement here
  calls its write primitive wrong. The tooling-baseline probe is where a
  per-target check would belong.
- **Cleanup and the size check go by name.** If another process replaces the
  file while the write is in flight, a failing write can remove the replacement,
  and a passing size check can accept it.

### What an abandoned write leaves behind

`close` is a hard kill by contract, so a write cancelled mid-flight can leave
residue. These are accepted, not defects. The rows differ by whether the
far-side script outlives the transfer: if it does, its size check cleans up; if
it is SIGKILLed (the `reap` relay winning the race, usual on the channel; a
`host` group kill; an agent ending its session; the container or host dying), it
cannot.

| Mode | Script outlives the transfer | Script SIGKILLed |
|---|---|---|
| `atomic` | target unchanged, no temp file | target unchanged; `<path>.<pid>.<seq>.tmp` left beside it |
| `exclusive` | target absent | a **partial new file** may remain. It is never reported as success |
| plain | target unchanged, no temp file | target unchanged if the kill precedes the copy; the staging file is left in `/tmp`. A kill during the copy can damage the target |

- Temp names are unique per call, so a leftover cannot interfere with anything.
  Adding a SIGTERM grace so a trap could clean up would weaken `close` from a
  hard kill to tidy a file, and a kind's `reap` SIGKILLs processes without
  removing files.
- **A short write** ("Short forms" above) that is cancelled or loses its channel before
  its commit leaves the target unchanged, and its temp file only if the held shell or
  its `rm` is killed. A step stuck on a drive that does not answer keeps that one shell
  on the host until the drive does.
- **An abort landing after the far-side publish completed** reports the write as
  failed although the target was fully written. cc treats `close` as *abandon*,
  so no caller reads that answer.

## Auto-registration

`src/registration.mjs`, once, after `listen`, never blocking startup.

Desired rows — the argv is a function of **(install path, kind) only**, so cc's
per-`(row.id, JSON.stringify(argv))` handle cache holds one connection while
remotes come and go:

| id | label | launch |
|---|---|---|
| `docker` | Docker containers | `[process.execPath, <abs>/src/launcher/main.mjs, "--kind", "docker"]` |
| `ssh` | SSH hosts | `[process.execPath, <abs>/src/launcher/main.mjs, "--kind", "ssh"]` |

`process.execPath` rather than a bare `"node"`: cc spawns without a shell, so a
bare name would depend on the orchestrator's PATH.

1. no `CONDUCTOR_URL` → `skipped` (standalone-runnable is a compliance
   requirement). Stop.
2. `GET {CONDUCTOR_URL}/api/settings/systems`; **404** → `unsupported` (this cc
   predates Systems support); network error or non-2xx → `error`. No retry.
3. per row: absent → `POST`; present with a matching `launch` → **send
   nothing** (a PATCH would make cc re-probe on every backend restart,
   `updateSystem` in `appSettings.ts`); present with a different `launch` → `PATCH {launch}`.

| From cc | State | Shown |
|---|---|---|
| `201` / `200` | `ok` | the row is live |
| `409` | `ok` | already exists — a race with another instance |
| `400` | `blocked` | **cc's message, verbatim** — usually the `.git`-ancestor placement refusal, whose text already names the directory and the fix |
| `502` | `unreachable` | cc's message (it embeds our stderr tail), plus that this is a bug signal in the plugin, not a user error |
| `404` on the collection | `unsupported` | this cc has no Systems support |
| anything else / network | `error` | status and body, verbatim |

**Every refusal body is unwrapped from cc's `{"error":"<message>"}` envelope**
before it is shown. cc's shared router-tail handler answers every
`/api/settings/systems` failure in that shape and strips the `code` its internal
errors carry, so showing the body raw would put a JSON envelope where the rows
above promise cc's own words. The unwrap **falls back to the raw text** in both
directions that matter: a body that is not JSON at all (a proxy, a crash page)
and a JSON body with no `error` key. Pinned by `tests/registration.test.mjs`.

Every one of these is a **recorded state** — never a throw, never an exit, never
a retry loop. "Never crash-loop" is implemented by there being no loop: the one
retry is `POST /api/registration/retry`, driven by a button. State is in memory
only and re-derived at every start.

## Backend REST

| Route | Purpose |
|---|---|
| `GET /api/health` | any response counts as alive |
| `GET /api/registration` | `{state, rows:[{id,state,httpStatus,message}], checkedAt}` — `blocked`/`unreachable` messages are rendered verbatim |
| `POST /api/registration/retry` | the only retry; user-driven |
| `GET /api/agent/broker` | the agent listener: `{listen, dialDefault, running, pid?, address?, error?, refusals:[{remoteId, reason, peer, at}]}`. `listen` is `CODE_SYSTEM_AGENT_LISTEN` (or its default); `dialDefault` is `127.0.0.1:<port>`, the port the broker actually holds when it runs; `error` is why it does not (its `broker-error.json`, or no agent remote exists); `refusals` are agents refused for a remote id no agent card has (`unknown-remote`, `not-an-agent-remote`), the last few. Never a secret |
| `GET /api/kinds` | `{kinds:[{kind,label,configFields,mirrorByDefault,channelCap}], mirrorDefaults:{root,exclude}}` — the card UI's form definition, per registered kind, plus the Advanced group's prefill from `src/mirror.mjs`'s `DEFAULT_MIRROR`. **`mirrorByDefault`** is always a boolean, read from the kind's `KIND_META` (`true` for docker, ssh and agent): whether a new remote's create form starts with the mirror box ticked. **`channelCap`** is `CHANNEL_CAP` (`{min, default, max}`, `src/launcher/channel.mjs`) for a kind with a channel pool (`KIND_META.channelPool`) and `null` otherwise; the cap field's bounds and placeholder come from it. A `configFields` entry may carry **`advanced: true`** (docker's `user`; ssh's `port`, `password`, `identityFile`): render it in the card's Advanced group instead of the connection block. A field may also carry **`credential: true`** (ssh's `identityFile`, additive on the descriptor): REST still serves it, but the MCP views withhold it. It is otherwise an ordinary config field — same validator, same store, same reset-on-change. `GET /api/health` keeps a **plain** kind-name list: a liveness probe has no use for descriptors or defaults |
| `GET /api/remotes` | every stored remote, each with a live `reachability`, a `baseline` and its `mirror`. An ssh remote's `baseline` also carries `loginShell` (`posix`, `git-bash` or `cmd`; absent means not determined), which decides how a command string is sent. A record `readRemote` refuses appears as `{remoteId, broken:{reason,message}}` under its **filename stem**, rather than being hidden; `reason` is one of `unreadable`, `malformed`, `too-deep` (nested past `MAX_RECORD_DEPTH` in `src/store.mjs`), `schema` or `id-mismatch` (the record's `remoteId` is not its filename). A record whose `kind` names no registered kind — including a name inherited from `Object.prototype` such as `constructor` or `__proto__`, which the lookup never falls through to — is listed with `reachability: {connected: false, detail: "unknown kind '<kind>'", fingerprint: null}`, never a 500. Its `kinds` field is the **descriptor array**, the same shape `GET /api/kinds` serves, and it carries the same `mirrorDefaults` |
| `POST /api/remotes` | create — validates the `remoteId` charset, delegates `config` to the kind, and validates `mirror` with `src/mirror.mjs` (**400**, message quoting the offending value and an exclude entry's index). An **absent** `mirror` stores `DEFAULT_MIRROR` for a kind with `mirrorByDefault` (docker, ssh, agent) and `null` otherwise; an explicit `mirror: null` stores `null`. The default applies at creation only: a `PATCH` that omits `mirror` keeps the stored value, and no stored record is re-defaulted. Optional **`maxChannels`**, the remote's channel cap: absent or `null` stores no key (the default applies); otherwise a whole number inside `CHANNEL_CAP`, else **400** quoting the value (`validateMaxChannels`; a numeric string is refused). A non-null value on a kind with no channel pool is **400** `kind '<k>' has no channel pool, so maxChannels does not apply`. Checked before any write. Created **`enabled: false`**. 400 / 409 |
| `PATCH /api/remotes/:id` | edit everything **except** `remoteId`; a changed `config` resets `baseline` to `unknown` **and `enabled` to `false`**; a label-only edit preserves both. **A `mirror` change resets neither** — it names the same target — and an omitted `mirror` preserves the stored one. An invalid `mirror` is a 400 and writes nothing. **`maxChannels`**: absent keeps the stored value, `null` removes the key, a value is checked as on POST (400, writes nothing); it **resets neither the gate nor the baseline**. A `config` on a record whose stored kind no transport answers to is **409** `{error: "unknown kind '<k>'"}` and writes nothing. The Advanced group is **not** uniformly reset-free: an Advanced-rendered *config* field (docker `user`) is a config change and resets both |
| `POST /api/remotes/:id/connect` | 200 `{remote}` — the kind's `connect` **first**, then the gate. 404 absent / 409 unreadable / **409** `{error: "unknown kind '<k>'"}` for a stored kind no transport answers to (gate left off) / **502** `{error, remote}` on a transport refusal |
| `POST /api/remotes/:id/disconnect` | 200 `{remote, warning?}` — the gate **first**, then the kind's `disconnect`. 404 / 409 as above. An unknown stored kind still switches the gate off, with `warning: "unknown kind '<k>'"` |
| `DELETE /api/remotes/:id` | delete, **warning** when any cc project still names this `remoteId` |
| `POST /api/mcp` | the MCP surface — one read-only tool. Its own contract is **MCP surface** below |
| *(router tail)* | every response from a route under `/api` is JSON, including express's own body-parser refusals — the client reads `{error}` off every status. The rule: every **5xx** is logged. A 5xx whose error is **not** marked `expose: true` is answered `{error: "Internal error"}`, so no internal message (a TypeError, a stack overflow) reaches a client. Every other error answers `{error: <its message>}`: a **4xx** is a refusal meant for the client (body-parser's malformed JSON is 400, a body past 256kb is 413), and an exposed 5xx was written for the operator — `operatorError` in `src/launcher/kinds/config.mjs`, used for a malformed `CODE_SYSTEM_SSH` / `CODE_SYSTEM_DOCKER`, which reaches the card UI's "Backend unreachable" banner verbatim |

**Credential config fields (MCP only).** `credential: true` marks a field whose
value names a credential — ssh's `identityFile`, a private-key path. REST serves
it to the card UI; neither MCP view carries it. `withheldFieldsFor` in
`src/launcher/kinds/index.mjs` is the one funnel: every `secret` field is
withheld from MCP too, with no second flag.

**Generated config fields.** `generated: true` (the agent's `secret`, also
`secret: true`) marks a field the card generates and never shows an input for:
32 random bytes as unpadded base64url, made in the browser
(`frontend/src/lib/agentSecret.ts`) and sent like any secret. The agent kind's
`validateConfig` accepts exactly that shape.

**Secret config fields.** A `configFields` entry may carry **`secret: true`**
(ssh's `password`, the agent's `secret`). No response — `GET /remotes`, `POST`, `PATCH`, connect,
disconnect, or the connect-502 card — contains a secret's value; each remote
carries **`storedSecrets: [<field names>]`** instead, and its `config` omits
them. On `POST`, a `null` secret means none. On `PATCH`, per secret field:
**omitted keeps** the stored value, **`null` clears** it, a non-empty string
sets it, and `''` is **400** ("omit it to keep the stored value, or send null to
clear it"). The merge runs before validation, so a kept secret is not a config
change and a new one resets the gate. ssh refuses `password` together with
`identityFile` (400), so switching modes means clearing one with `null`. Other
ssh fields: `port` is optional — a JSON number or a string of ASCII digits
(trimmed) from 1 to 65535, stored as a **number** (so a form re-sending the
stored value as a string is not a change); `undefined`, `null`, `''` and blank
store no key; anything else is **400** `ssh config: 'port' must be a whole
number from 1 to 65535 (got <JSON of the value>)`. An explicit `22` is stored
and emitted as `-p 22`. `identityFile` must be absolute with no `%`, `$` or control
characters (ssh expands them in a key path); `password` is not trimmed and must
be a single line.

**The two gate routes are deliberately asymmetric**, because enabling and
disabling carry different risks:

- **connect** runs the transport first and writes `enabled: true` only if it
  succeeded. On a throw the gate stays **off**: "enabled" must never mean
  "enabled but we could not".
- **disconnect** writes `enabled: false` first and then attempts the transport;
  a failure there is a `warning` on an otherwise-**200**. Disabling is a safety
  action and must not be blockable.

Both answer with a card from a **real re-probe**, so the response *is* the probe
rather than a claim. `refreshBaseline` is additionally gated on `enabled`: the
tooling probe is the one backend path that execs into a target and it bypasses
the launcher's gate entirely, so a disabled remote is never probed.

### Static UI and headers

Owned by `src/http.mjs` (`createApp`); `server.mjs` listens on **`127.0.0.1` only**.

| Request | Answer |
|---|---|
| `GET /` | `frontend/dist/index.html` (`text/html`) |
| `GET /theme-init.js`, `GET /assets/<name>` | the built file; asset names carry a content hash |
| anything else outside `/api` — including `/pluginBridge.js`, `/pluginTheme.css` and a directory such as `/assets` | **404** `text/plain` `Not found`. No SPA fallback, no directory redirect |
| any non-`/api` path while `frontend/dist/index.html` is missing | **503** `text/plain` `UI not built — run npm install` (`NOT_BUILT`); `/api/*` and `/api/health` still answer. Decided once, at backend start |
| an error past the API router | **500** `text/plain` `Internal error` (the cause is logged, not sent); another status → `text/plain` with the error's message |

**Every response** — 200, 404, 503, 500 and API JSON — carries
`X-Content-Type-Options: nosniff` and this `Content-Security-Policy` (`CSP` in
`src/http.mjs`):

```
default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'
```

`style-src 'unsafe-inline'` is there for Radix Dialog, whose scroll lock injects
a `<style>` element. No `X-Powered-By`.

### Config values that become argv

A kind's `validateConfig` owns the shape of its `config`. A config value that
reaches argv is one of **two** things, and the obligation differs:

| The value becomes | Fields today | What the kind owes it |
|---|---|---|
| an argv **operand** | `docker`'s `container`, `ssh`'s `host` and `ssh`'s `user` | **Reject a leading `-` and any control character** (NUL is the ControlPath hash separator), via `operand()` in `src/launcher/kinds/config.mjs`, and place it after a `--` in `spawnPlan` |
| a **flag's argument** | `docker`'s `user` (the card's **Run as** → `docker exec -u <value>`), `ssh`'s `identityFile` (`-i <value>`, validated absolute) and `ssh`'s `port` (`-p <value>`, validated an integer 1–65535) | **Do not use `operand()`.** Validate the value's own shape in the kind, and emit the flag and its value as **two** argv elements |

**Operands: why a leading `-` is refused.** A value like
`container: "-v /:/host"` or `host: "-oProxyCommand=..."` is read by the
far-side binary as an **option**, not an operand, turning a stored remote into
argument injection against `docker` or `ssh`.

**Flag arguments: why the same rule would be wrong.** A flag consumes the next
argv element whatever it begins with — measured: `docker exec -u -rm` answers
`unable to find user -rm`, i.e. `-rm` was the identity, never an option. So
`operand()`'s refusal text ("it becomes a command-line operand, and a leading
dash makes it an option instead") is **false of such a field**, and an operator
following it hunts for an option that is not there. The value is still
constrained — `docker`'s `IDENTITY_RE` refuses a leading `-` among much else —
but by the kind, in that field's own terms.

**Emit the flag and its value as two argv elements.** A house convention
matching the `-w` and `-e` pairs, **not** a defence: measured, docker parses the
joined form identically — `-unode` runs as uid 1000, and `-u-rm` means the
identity `-rm`, exactly as `-u -rm` does.

**Either way the check belongs at the store's front door, not in `spawnPlan`** —
`docker`'s `spawnPlan` interpolates `container` and `user`, `ssh`'s `host` and
`user`, and the rule had to hold before any of them existed. A validator that
accepts a value of the wrong shape is a latent hole even while `spawnPlan`
throws. Any new config field a kind adds gets whichever of the two treatments
matches how it reaches argv.

(It is not a general escaping scheme, and it is precise about where a shell is
in play. For `host` and `docker` nothing validated here reaches a shell at all —
the core spawns argv directly and `fileops.mjs` quotes what it interpolates. For
`ssh` the remote command **is** tokenized by a shell on the target, which is
why `kinds/ssh.mjs` quotes every token it interpolates and hands ssh one argv
element. Either way the operand rule is about the **argv/option boundary**: a
leading `-` in a stored `host`/`user` is an option to the *local* ssh client,
before any remote shell exists.)

**Two config fields are named `user`.** `ssh`'s is part of the destination
(`ssh <user>@<host>`) and is an operand; `docker`'s is the identity commands run
as (`docker exec -u <value>`) and is a flag argument. They are unrelated, and
this document names the kind whenever it means one of them.

### `remoteId`

`remoteId` charset: `^[a-z0-9][a-z0-9._-]{0,63}$`, never `.` or `..`. It is both
a filename stem and the entire hand-off contract to a cc project's *Remote*
field, so it must be human-typable and is **never renamed** once created — which
is why the delete route warns: cc's enumeration lists configured ids, not the
projects that name them, so nothing else would tell the user which projects they
just stranded.

## MCP surface

`POST /api/mcp`, declared by the manifest's `mcp` block. The conductor forwards
a call here and renders what comes back; the tool is `list_remotes`, and it is
**read-only** — it writes nothing to the store and starts, stops and changes
nothing on any target.

### The envelope

Request body: `{tool, arguments, caller, format}`. **`format`** picks the view:
absent or `"text"` is the text view (so a caller that predates the field keeps
working), `"json"` the typed view; anything else — `null`, `"JSON"`, a non-string
— is refused `FORMAT_UNKNOWN`. `caller` is accepted and unused —
nothing scopes a plugin's tools, so there is no caller-dependent answer to give.
`arguments` is ignored by `list_remotes`, which declares no properties; the
conductor's own `validateArgs` refuses an unknown argument before forwarding.

| Outcome | Status | Body |
|---|---|---|
| success, text | 200 | `{text}` |
| success, json | 200 | `{structured}` and no other key |
| unknown tool name | 200 | `{error: "unknown tool: <name>", code: "TOOL_UNKNOWN"}`. **The lookup never falls through to the prototype chain**: a name like `toString`, `constructor` or `hasOwnProperty` is an unknown tool, not a handler to call |
| `format` present and not `text`/`json` | 200 | `{error, code: "FORMAT_UNKNOWN", details: {format: <sent value>, accepted: ["text","json"]}}` — the sent value is in `details`, never in `error` |
| the store cannot be listed | 200 | `{error: <message>, code: "STORE_UNREADABLE", details: {errno}}` — `errno` is the fs error code when there is one |
| anything else thrown | 200 | `{error: <message>, code: "INTERNAL_ERROR"}` — not a normal outcome; e.g. a malformed `CODE_SYSTEM_SSH`/`CODE_SYSTEM_DOCKER` makes transport construction throw |
| `tool` missing or not a string | **400** | `{error, code: "BAD_ENVELOPE"}` |
| a body express itself refused (malformed JSON, over the 256kb limit) | **400** | `{error}`, from the router tail |

**A malformed envelope is the only non-200.** An unknown tool name and a
tool-level failure are normal outcomes for the calling model to read and recover
from, not transport failures.

**The text success channel is `text`, never `result`; json is `structured`.** The
conductor's bridge unwraps `{text}` into raw, **unescaped** text blocks; a `{result}` body is
JSON-stringified into one block, which would escape every newline of the
rendering. `text` is one string and `meta` is omitted, so the caller receives
exactly one raw block carrying the rendering. See [`.wiki/gotchas/plugin-mcp-surface.md`](../.wiki/gotchas/plugin-mcp-surface.md).

No `timeoutMs` is declared, so the conductor's default of 30000 ms applies.

### `list_remotes`

Two views of the same listing, each read-only (no baseline write, and no probe of
a gate-off remote). Both read config only through `exposedConfig`, so an ssh
**`password`** and **`identityFile`** (the private-key path) reach neither.

#### Text view

One line per remote, in the store's own order, joined by `\n` with **no
trailing newline**. An empty store renders the single line
`no remotes are registered`.

```
connected  app-ctr  docker  container=app  "App container"
not connected  buildbox  ssh  host=my-box  "Build box"
disabled  db  docker  container=pg  "Postgres"
not readable  bad-rec
```

**In the text view a row carries these five things and nothing else** — the text
view summarises; the json view carries the rest of each record. No `mirror`, no
`baseline`, no docker `user`, no `schema`, no `createdAt`/`updatedAt`, no
`fingerprint`. They are written in this order, set off by two spaces:

| Field | What it is |
|---|---|
| status | a word from the derivation below |
| `remoteId` | what a cc project's *Remote* field takes |
| kind | the raw token (`docker` / `ssh` / `agent`) — what `POST /api/remotes` accepts, not `KIND_META.label` |
| target | `<field>=<value>`, the field named by the kind's `KIND_META.identityField` (`container` for docker, `host` for ssh). A kind that DECLARES `identityField: null` (`agent`: the target is whichever machine dials in) renders the literal `[dials in]`, and the json view's `target` is `null`. A record whose kind has none — never accepted by `POST /api/remotes`, but reachable in a hand-written record file — renders the literal `[unregistered kind]`, bracketed so it cannot be read as a field named `unregistered` |
| label | the only **quoted** field: surrounding double quotes, with any double quote inside escaped, so a reader can see where the label ends |

#### One row per line, and what guarantees it

**Four of those five are interpolated from stored data** — `remoteId`, kind,
target and label; only the status is the renderer's own word — and none of that
data is checked for this: `POST`/`PATCH` accept any `label`; `operand()` trims a
config value and refuses a leading `-` and nothing else; a record read off disk
has its `kind` re-validated nowhere; and the broken branch's `remoteId` is a raw
filename stem. A raw line break in any of them would emit a second row — with an
attacker-chosen status, remoteId, kind and target — indistinguishable from a
genuine one.

So **every one of those four goes through one shared rule** — `lineSafe` in
`src/mcp.mjs` — which escapes the backslash and every character Unicode
classifies as a control or a line boundary. Neither the class nor the escape
forms are repeated here, because a copy is what drifts: `UNSAFE` owns which
characters are escaped, and `SHORT` owns how they come out.

**The guarantee is per line: one remote, one row.** It is not a promise that
splitting a row on two spaces recovers exactly five fields — a target value may
contain spaces, and so may a label, which its quotes do not help a whitespace
splitter with. Parse a listing by line; read the fields within a line as a human
does.

The escaping is the renderer's and not the store's, deliberately: validating at
the REST front door would change that contract, and would still leave every
already-stored record dangerous.

A `not readable` line carries the `remoteId` **and nothing more**: the record
could not be read, so no other field of it is known.

**The status word folds a remote's two states into one**, and the gate wins:

| Condition | Word |
|---|---|
| the stored record could not be read | `not readable` |
| `enabled !== true` | `disabled` — **and the target is not probed** |
| `enabled === true`, `reachability.connected === true` | `connected` |
| `enabled === true`, otherwise | `not connected` |

`disabled` borrows no form of "connect": the gate is never called connected
(see [`gate-versus-probe.md`](../.wiki/gotchas/gate-versus-probe.md)). The
gate-off branch renders no probe result, so it **computes** none — no
`docker inspect`, no `ssh -O check`.

**`not readable` is decided before either state is consulted**, so it is neither
a gate nor a probe answer. Its reasons are every way a **listed** record can fail
to read — `invalid-id`, `unreadable`, `malformed`, `schema` — not a parse failure
alone. `src/migrate.mjs` quarantines only `malformed` and `schema` records, and
only before the server listens, so a line in a listing is a reason that pass
leaves alone — an unusable filename stem, or an I/O error — or a record whose
quarantine move itself failed (`docs/architecture.md` → **The startup pass** owns
the mechanics).

**The two read surfaces differ in two deliberate options, not one:**

| Option | `GET /api/remotes` | `list_remotes` |
|---|---|---|
| `reachability` | `'always'` — probes a switched-off remote too, because a card must still show reality | `'gated'` — the gate-off branch contacts nothing |
| `baseline` | `true` — refreshes the tooling verdict, and **persists** a moved one | `false` — no baseline probe and no write, which is what makes the tool read-only |

#### json view

`format: "json"` answers `{structured: {remotes: [...]}}`, validated by cc
against the `outputSchema` in `conductor.plugin.json`, which owns the field list
(it is not restated here).

- **Store order, no cap** — every stored record, an unreadable one as a
  `not readable` entry with its `reason` and `message`. An empty store is
  `{remotes: []}`.
- **Each remote's configuration** — config, mirror, baseline, timestamps, the probe — minus credentials; the record's `schema` and keys the store does not define are not carried. The five-field limit is the text
  view's alone.
- **`reachability` is `null` when the gate is off**, because no probe runs;
  `enabled` and `reachability` are carried separately, and `status` is the same
  folded word as in text.
- **An absent stored key is `null`** (`enabled` is `false`, `config` `{}`,
  `withheld` `[]`), so an older stored shape still validates.
- **File-sourced values are permissive** (`kind`, `label`, `target.value`, config
  values, `mirror`, `baseline`, timestamps carry no `type`): `readRemote` never
  re-validates them, and one hand-edited record must cost one entry, not cc's
  runtime check for the whole listing.
- **`config` and `withheld`**: `config` holds the kind's declared fields that are
  not `secret` or `credential`; `withheld` names every other stored key (secret,
  credential, or one the kind does not declare). A kind with no card exposes an
  empty `config`.
- **`reachability.detail` is scrubbed**: every stored value of a withheld field
  is replaced by `[withheld]`. ssh prints `Identity file <path> not accessible`
  when the `-i` file is missing, and the probe copies that line into `detail`.
  ssh expands a leading `~` with the **passwd** home (not `$HOME`) before echoing,
  so for `~`, `~/rest` and `~<current user>/rest` both the passwd-home form and
  the `$HOME` form (when different) are scrubbed. For `~/rest` and `~<name>/rest`
  the bare suffix `/rest` is scrubbed as well, so another user's `~name/rest`
  has its key tail withheld, though that user's home directory may still appear.
  Each candidate is also scrubbed in its first-line form (cut at the first LF
  and trimmed), because the probe keeps only the first line of ssh's stderr, and
  a needle that is empty, whitespace-only, or `/` is never used, so a home of
  `/` or a password of `" "` cannot shred the detail.
  The scrub covers stored config values only: the operator's
  `CODE_SYSTEM_SSH`/`CODE_SYSTEM_DOCKER` override is echoed in the spawn-failure
  `detail` (`could not run '<argv>'`) and, when malformed, in the
  `INTERNAL_ERROR` message — so a secret must never be put in that override.
- **The ssh `fingerprint` is carried** (in `reachability` and `baseline`): it is
  a one-way hash, neither a credential nor the path.
