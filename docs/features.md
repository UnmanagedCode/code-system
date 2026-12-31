# Features

What the plugin does for a user.

## Remotes are cards

Each **remote** — one Docker container, one SSH host, or one machine running the
dial-in agent — is one card. The card
UI is where a remote is added, edited and removed — the only place a remote is
written. cc asks each provider which remotes it is configured for (`listRemotes`,
which every provider answers — see [`protocol.md`](protocol.md) → "Remote
enumeration") and shows the answer in its project dialogs' *Remote* dropdown and
its `enumerate_remotes` MCP tool. That list is the configured set only; the
cards and `list_remotes` list every record.

The catalog has **two read surfaces** — the cards, and the `list_remotes` MCP
tool below — and one writer: adding, editing and removing a remote happens in
the card UI and nowhere else.

That makes `remoteId` a hand-off contract:

- it is **human-typable** (`^[a-z0-9][a-z0-9._-]{0,63}$`), because a user reads it
  off a card and pastes it into cc;
- it is **never renamed** once created — everything else on a card is editable;
- **deleting a remote asks first** (a confirm dialog: *"Delete remote '<id>'? This
  cannot be undone."*), and **warns** afterwards when cc projects still name it,
  listing them. Nothing else would tell you which projects you just stranded.

**A record the page cannot draw costs one card.** It shows as a broken card with
the remote's id, *"This card could not be shown: …"* and a Delete button; the
rest of the page is unaffected, and the card comes back once the record is fixed.

**The page follows cc's theme.** Inside cc it takes cc's light or dark theme and
changes with it live (the sidebar toggle, or the OS while cc's theme is
"system"). Opened standalone (`npm start`, then `http://127.0.0.1:<port>/`), it
follows the OS theme. It has no theme switch of its own.

## An agent can list the remotes

The `list_remotes` MCP tool answers "what remotes exist, and can I use them" in
either of two formats. **Text** is one line per remote:

```
connected  app-ctr  docker  container=app  "App container"
not connected  buildbox  ssh  host=my-box  "Build box"
disabled  db  docker  container=pg  "Postgres"
not readable  bad-rec
```

Each line carries the status, the `remoteId` to paste into a project's *Remote*
field, the kind, what that kind points at, and the label. Nothing else in the
text lines — they are a catalog, not a card. **Typed JSON** carries each remote's
full record instead (mirror, baseline, timestamps, the probe's detail, the
config fields the kind declares). An ssh **password and private-key path never
appear in either format**; the JSON names what it withheld.

**The status is one word for the two facts a card keeps apart** (see below), and
the gate wins:

- **`disabled`** — the gate is off. The remote refuses every command, so its
  target is **not contacted at all** and the line says nothing about it.
- **`connected` / `not connected`** — the gate is on, and this is a fresh probe
  of the target, asked while answering.
- **`not readable`** — the stored record could not be read. The line carries the
  `remoteId` and nothing else, because nothing else about it is known.

The tool **changes nothing**: it never writes a record, and never starts, stops
or alters a target. Adding, editing, connecting and removing a remote all stay
in the card UI.

**A new or changed tool is not live until the conductor restarts.** Same
mechanism as every other stale-plugin-state surprise — see
[`.wiki/gotchas/host-environment.md`](../.wiki/gotchas/host-environment.md).

## A card shows two things, and they disagree routinely

Every card carries **two independent facts**. Reading one as the other is the
single most likely way to misdiagnose a remote, so they are two separate
elements on the card and never share a word:

| | What it is | What moves it |
|---|---|---|
| **Enabled / Disabled** | the **operator gate** — what *you* set | the Connect / Disconnect button, and a config edit |
| the dot and status line | the **probe** — what is true right now | the target itself, re-asked on every refresh |

The gate is the **only** thing that decides whether a command runs. The probe
never gates anything; it is there so a switched-off card still tells you the
truth about its target.

All four combinations happen, and each means something different:

| Gate | Probe | The card reads | What to do |
|---|---|---|---|
| Disabled | running / up | `Disabled` + the target is fine | turn it on when you want it |
| Disabled | stopped / down | `Disabled` + the target is not there | nothing — this is what you asked for |
| Enabled | running / up | `Enabled` + up | ready |
| Enabled | **stopped / down** | `Enabled` + a **warning** | see below — it differs by kind |

The last row is the one worth reading carefully:

- **Docker.** The container is not running, so nothing can reach it. code-system
  **will not start it** (see below) — start it yourself and the card clears on
  the next refresh.
- **SSH.** The shared connection is down, and **commands still work**: the next one
  opens it again, so the card can show connected by itself. Not after a refused
  login: that takes Disconnect and Connect ("Which connections are opened").

## A disabled remote refuses every command

A remote you have not connected is **switched off**, and every operation against
it is refused — by code-system itself, on cc's host. **The target is not
contacted at all**, so a refusal is never evidence that anything is wrong with
it. The message says exactly that, and names the fix: connect it in this UI.

Three consequences worth knowing before they surprise you:

- **A new remote starts disabled.** Add it, then connect it. (For an SSH remote
  this is simply the truth: no shared connection exists until you connect.)
- **Connect before you set a project's *Remote*.** cc checks that the provider
  serves a target before it writes the field, and a remote it has never reached
  while switched on is refused — so the working order is: add the remote →
  connect it → then set *Remote*.

  Be precise about what that check does and does not catch, because it is
  asymmetric. cc remembers a *successful* check for the life of its connection
  to the provider, and does not re-ask. So **switching a remote back on takes
  effect immediately** (a refusal is never remembered), while **switching one
  off does not retroactively unbind it** — a project already pointed at it stays
  bound, and cc may still accept a fresh binding, until that connection is
  re-established. Nothing is unsafe about this: every command against a
  switched-off remote is still refused, by this plugin, before the target is
  contacted. Only cc's advisory "is this remote real" answer lags.
- **Changing a connection value switches it off.** A different container or host
  may be a different target entirely, so the gate and the tooling verdict both
  reset. Saving with every value unchanged — including editing only the
  **label** — does not: what counts is whether a value actually changed, not
  whether you opened the form.

## Connecting is attach-only

Connecting to a remote never starts or stops anything. This plugin never runs
`docker start`, `docker stop`, `docker run` or `docker rm` — it only attaches to
a container that is already running, or opens an ssh connection to a host that
is already up. Connecting a remote whose container is stopped **succeeds** — the
gate is your setting, not a claim about the target — and the card goes on saying
the container is not running until you start it.

## A card tells you when a target cannot work

A remote is **never shown as healthy on a target that will fail cc's first
folder listing.** Beyond "is it reachable", each card carries a **tooling-baseline**
verdict:

| Verdict | Meaning |
|---|---|
| `ok` | the target has what cc's derived operations need |
| `unsupported` | it does not — the card lists each missing capability, the probe that caught it, and **the target's own error text** |
| `unknown` | not probed yet |

Running the provider on cc's host does not free the *target* from tooling
requirements: cc derives `stat`, `realpath`, `mkdir`, `removeTree`, `unlink` and
`chmod` by sending commands with GNU-specific arguments, and folders are listed with
GNU `find`. So a target needs **GNU coreutils, GNU findutils and a POSIX shell**.

An **ssh** target also needs a POSIX `/bin/sh` and a `/usr/bin/env` that accepts
`-i` and `--` (BusyBox's does), and its login shell must be a POSIX shell
or fish, or Windows' `cmd.exe` (below); tcsh and csh are not supported. It does
not need GNU `env --chdir`.

**Windows (Win32-OpenSSH + Git for Windows).** An ssh target can be a Windows
host when:

- [Git for Windows](https://gitforwindows.org) is installed there, for all users or for the ssh user;
- project paths are given in POSIX form (`/c/Users/...`).

sshd needs no setting. Its default shell (registry
`HKLM\SOFTWARE\OpenSSH\DefaultShell`) may be:

| Default shell | Works |
|---|---|
| none set, which is `cmd.exe` | yes: code-system starts Git Bash through it |
| Git's `bin\bash.exe` | yes. Not `usr\bin\bash.exe`: it sets no `PATH`, so every command there misses its tools |
| PowerShell | no. The card says that the default ssh shell is PowerShell and how to change it |

- **Where Git Bash is looked for**, when the shell is `cmd.exe`: `bin\bash.exe` in
  `%LOCALAPPDATA%\Programs\Git`, then in `%ProgramFiles%\Git`, then in the folder
  above the one that holds the `git.exe` on `PATH` (`D:\Git` for
  `D:\Git\cmd\git.exe`). So Git in any other folder is found once its `cmd` folder
  is on `PATH`.
  When there is none, the card says so and names these places.
- **After changing the default shell, or installing or moving Git, Disconnect and
  Connect the card.** The shell is checked when a new connection is made. Until
  then a command may fail, having run nothing. After a change to `cmd.exe` the
  message says to reconnect. After a change to PowerShell it is PowerShell's own
  error text; once reconnected, the card and every refused operation name
  PowerShell.
- **A `cmd.exe` AutoRun command that prints anything breaks the check** (registry
  `Software\Microsoft\Command Processor\AutoRun`), as its output comes before ours.

The card's mirror may stay at its default, `/`. A worker then sees Git Bash's own
folders and every drive, at `/c`, `/d` and so on:

- **A drive attached while a worker runs appears by itself**, and a detached one goes.
- **A drive that is not ready is absent**, like a detached one.
- **Drive names are lower case.** `/C` does not exist for a worker.

What does not work on a Windows host is under [Known limits](#known-limits).

A **Docker** target specifically needs GNU coreutils and findutils, a POSIX
`/bin/sh`, an executable **`/bin/bash`** (the `shell` exec form is a login
`bash -lc`), plus `base64`, `tr` and `env`.

Alpine (busybox) is the common surprise. On a `busybox:1.38.0` container the card
shows **four** missing capabilities, and only three of the four announce
themselves:

| Missing | How it shows |
|---|---|
| `readDir` | `find` has no `-printf` — `find: unrecognized: -printf`, exit 1 |
| `realpath` | accepts neither `-e` nor `--` |
| `shell` | no `/bin/bash`, which the `shell` exec form needs |
| `stat` | **the dangerous one**: it *succeeds* and is wrong, silently dropping sub-second mtime precision |

The probe checks the exact commands cc sends, in their exact forms, and asserts
on the *output shape* — not the exit code — precisely because of that last row.
The card lists all four, each with the probe that caught it and the target's own
words. Distroless and scratch images have no shell at all and will not work.

A **stopped container reads as not running, and the plugin will not start it**
(see "Connecting is attach-only" above). A request routed at one answers
`ENOREMOTE` naming the container, not a plausible command failure — and that is
a different refusal from a switched-off remote's, which says so in words.

A remote marked `unsupported` is refused **whole**, with a message naming the
missing capability: half-working is worse than a clear refusal. The probe costs
one round trip **per container start or image change**, not one per card
refresh, and a target you fix clears itself on the next refresh with no restart.

## Nothing carries over between commands

**Every redirected shell command runs as its own one-shot command**, with the working
directory passed explicitly on the request.

**The headline difference: nothing persists between commands — not even the
working directory.** cc reads `$PWD` back only so it can *tell* you where a
command ended; it never feeds that value into the next one. Every command starts
at the project root, and a command that ended somewhere else gets a notice
saying its `cd` was discarded. Exports, shell functions and background jobs do
not survive either.

Three further differences the mode really has, stated rather than glossed:

1. **Each command gets a fresh login shell**, so anything your profile files
   print would land in the command's output on *every* command. cc's command
   framing brackets each one with a sentinel to stop that.
2. **A working directory deleted since the last command fails the NEXT command**
   with "no such file or directory", rather than running it somewhere.
3. **The command rides the `exec` frame's shell form**, so what it needs of the
   target is that form's login shell (`bash -lc`).

If you need a `cd`, exported variables or a background job to survive, put them
in a single command, or in a profile file on the target.

## An agent remote dials in

An **agent** remote reaches a Linux machine the other way round: a small Python
program on that machine (the **agent**) connects to code-system, proves it knows
the remote's secret, and runs the commands cc sends it. Nothing on cc's side
needs ssh or docker access to the machine — the case this is for is cc running
in a container and working on the **Docker host** (or any Linux box) it runs on.
Several agents, one per remote, can be connected at once.

**What the machine needs:** Linux, Python 3.9 or later, and a route to the
listener's address. The agent is one file using only Python's standard library,
and runs commands as the user that started it, with that user's environment.

### Creating one

1. **Add remote → Kind: Agent (dial-in)**, an id and a label. There is no secret
   to type: the page generates one when you press **Create**.
2. **The card then shows the command that starts the agent**, once:

   ```sh
   curl -fsS http://<dial>/agent.py | CODE_SYSTEM_AGENT_SECRET='<secret>' python3 - --connect <dial> --remote <id>
   ```

   and the same from a code-system checkout
   (`CODE_SYSTEM_AGENT_SECRET='<secret>' make -C <checkout> agent ARGS='--connect <dial> --remote <id>'`).
   Each has a **Copy** button. The secret travels in the environment, never on
   the command line, and never crosses the network: the agent and code-system
   each prove they know it.
3. **The listener address** above the commands is editable and not stored. It
   starts as `127.0.0.1:<port>`, which is right when the agent runs on the
   machine whose port reaches code-system's listener (a Docker host publishing
   the port). Change it to whatever address the target machine reaches the
   listener on. The agent fetches itself from the same address (`/agent.py`).
4. **Run it on the machine.** It connects within a moment and reconnects by
   itself, with backoff, whenever the connection drops. It can be started before
   its card exists.
5. **Connect** the card, as for any remote.

**The secret is shown only then.** It is kept in the page's memory and never
returned by code-system's API, so after a reload the card cannot show it again.

### Starting it again

A card with no agent connected, enabled or not, has a **How to start the
agent** link (not while the card is showing the command above). It opens a
dialog with the same two commands, the listener address (editable, not stored)
and what the machine needs. The checkout command there is `make agent …`, run
from the checkout's top folder.

- **The secret is not in the dialog.** `${PASTE_SAVED_SECRET_HERE:?}` stands
  where it goes: replace all of it with the saved secret. Left in, the shell
  names it and starts nothing. Replacing only the words inside `${…:?}` can
  still start an agent with a wrong secret, which the card then reports as
  refused.
- **Listener not running, or its state unreadable:** the dialog says so instead
  of showing commands, and shows them once it runs.
- **While it is open:** an agent connecting, or the remote being deleted,
  replaces the commands with a message.
- **Lost secret:** **Edit → Generate new secret → Save**. That replaces the
  secret, **disconnects an agent using the old one**, and switches the card off;
  the new command appears on the card.

### What the card shows

- **agent connected** / **no agent connected**, with the agent's host name, pid,
  Python version and address and since when. With none connected, the card
  links to [how to start it](#starting-it-again).
- **Why an agent was refused**, for that card: `last refused: wrong-secret from
  <address> at <time>` — an agent started with an old or mistyped secret.
- **`the session was replaced N time(s) — two agents may be using this secret`**:
  a second agent with the same secret takes over the connection, and the first
  keeps redialling, so the two take turns. Stop one of them.
- **The listener line** at the top of the page, while any agent remote exists:
  the address it listens on, or why it is not running (for example, the port is
  in use), and agents refused for a remote id that no card has.

### How it behaves

- **Commands run as the agent's user**, in its environment (its `PATH`, its
  `HOME`), on its machine. **Not its secret**: the agent re-starts itself once
  at startup with the secret out of its environment, so no command can read it
  (not even from the agent's `/proc` entries) — see
  [`agent-wire.md`](agent-wire.md#the-agent-refuses-to-start).
- **A command whose background job keeps its output open stays open** until
  that job ends, as with docker and ssh; each one counts toward the agent's
  limit on concurrent commands (`maxStreamsPerSession` in `agent/agent.py`'s
  `PROTOCOL` block), past which a new command is refused by name until one ends.
  Redirect a background job's output (`job >/dev/null 2>&1 &`) to avoid it.
- **If the agent's connection drops, the agent ends every command it was running
  for that connection**, including background jobs left by a command — the
  in-flight operation fails, and the next one waits for the agent to reconnect.
  A job started with `setsid` survives.
- **Restarting the plugin backend, or cc reconnecting the System, does not
  disconnect an agent**: the listener runs as its own process.
- **Disconnect** refuses commands; the agent stays connected.
- **Delete the last agent remote** and the listener stops by itself.

## Terminals on a docker, ssh or agent remote

A docker, ssh or agent remote also serves **terminals**: an interactive program — your
login shell when none is named — under a real pseudo-terminal on the target,
with keystrokes, `^C`, resizes and output flowing both ways. Whatever cc offers
as a terminal on a project whose *Remote* is one of these runs there.

**What it needs:**

- **python3 on cc's machine**, not on the target. The provider drives cc's own
  pty helper there. Without one, terminals on that system are refused by name
  (cc's `SYSTEM_NO_PTY`) and everything else keeps working; the launcher's
  stderr says why. `CODE_SYSTEM_PYTHON` names a different interpreter.
- **`stty`, `tty`, `id` and `head` on the target**, and a `/bin/sh`. The
  remote's tooling-baseline probe does **not** check these — they are a
  terminal's needs, not every operation's. The provider checks them itself as
  each terminal opens, and refuses by name (`EPTY`, naming the missing tool)
  rather than starting a terminal that cannot work.
- **An sshd that grants terminals.** `PermitTTY no` refuses the terminal by name
  (`EPTY`).

**How it behaves:**

- **The terminal opens in the project's directory**; a directory or program
  that is not there is refused before anything starts.
- **Environment variables cc adds reach the program only** — not the docker or
  ssh client, and not anything the provider runs on the target around it — and
  **never appear in a process listing** on either machine: they are passed over
  the terminal itself, not on any command line.
- **Closing the terminal ends the program and the jobs it backgrounded.** A job
  started with `setsid` (or `nohup setsid …`) survives, as it does when a local
  terminal window closes.
- **On an agent remote a resize is delivered in order with your typing**: input
  sent after a resize reaches a program that already sees the new size. Several
  resizes in a row with no input between them arrive as the last one, as in any
  terminal.
- **ssh has no `~` escape** inside these terminals, so `~.` in a paste is just
  text.

What differs from a local terminal, a Windows host included, is under
[Known limits](#known-limits).

## Field explanations

The add and edit forms show only labels, inputs and buttons. Each field's
explanation is behind the **?** beside its label: it opens on hover, on keyboard
focus and on tap, and Escape dismisses it. The one warning kept visible is the
edit form's *"Changing a connection value switches this remote off."*

- **Enter submits** the form from any single-line field; in *Excluded paths* it
  starts a new line.
- **A refused Create or Save shows its reason inside the form**, above the
  buttons, and the form stays open with what you typed. A card action's failure
  (Connect, Disconnect, Delete) shows in the banner at the top of the page.

## Advanced card settings

Each card's **Advanced** group holds two kinds of setting, and they behave
differently on save:

| Member | Kind | Editing it |
|---|---|---|
| **Run as** (docker only) | a **connection config** field the kind validates and stores | **switches the remote off**, like any other config change |
| **Port** / **Password** / **Private key file** (ssh only) | **connection config** fields the kind validates and stores | **switches the remote off**, like any other config change |
| **Mirror root** / **Excluded paths** | operator policy beside the config | leaves the gate and the baseline alone |
| **Max parallel channels** (docker, ssh, agent) | operator policy beside the config | leaves the gate and the baseline alone |

### What a worker can see: the mirror root

A remote that advertises no mirror gives its worker **the project directory and
nothing else**: code-conductor's session root images the project root, and that
is the whole geometry. What a new remote advertises depends on its kind:

| Kind | A new remote advertises |
|---|---|
| **docker**, **agent** | `/`, minus `DEFAULT_MIRROR`'s excludes (`src/mirror.mjs`) — the create form's box starts ticked |
| **ssh** | the same `/` and excludes — the box starts ticked. On an ssh host `/` lets a worker read and edit anywhere that ssh user can, which is wider than a container: untick the box or narrow the root for a host you do not want imaged whole |

- **The kind default applies at registration only.** `POST /api/remotes` applies
  it when the request omits `mirror`. A stored record is never re-defaulted: a
  remote whose stored mirror is `null` keeps advertising nothing until an
  operator ticks the box, and a `PATCH` keeps what is stored.
- **Untick the box on the create form** to register a remote without a
  mirror — the form sends an explicit `mirror: null`.
- **On a Windows ssh host `/` includes the drives** (`/c`, `/d`): see "Windows"
  under the tooling requirements above. A narrower root (`/c`, `/c/Users/x`) works too.

Each card's **Advanced** group sets the mirror per remote. With *"Advertise a
mirror root to code-conductor"* ticked, cc is told how much of the target the
session root is the local image of.

| Field | Means |
|---|---|
| **Mirror root** | the path cc's session root becomes the image of, so a worker can read and edit anywhere under it. Defaults to `/` — the whole target |
| **Excluded paths** | prefixes cc never carries across, one absolute path per line. Defaults to the target's pseudo-filesystems (`/proc`, `/dev`, `/sys`) — the exact list is `DEFAULT_MIRROR` in `src/mirror.mjs`, served to the form over `GET /api/remotes` |

- **The group's open state is the operator's.** It starts collapsed on create for
  every kind, and its summary states the mirror (`Advanced · mirror /`,
  `Advanced · no mirror`), updating as the box is ticked or the root is typed. On
  edit it starts open when an advanced config value is stored (Port, Password,
  Private key file, Run as), a Max parallel channels value is stored, or the
  stored mirror is **custom** (a root or exclude
  list other than `DEFAULT_MIRROR`); a default or absent mirror stays collapsed.
  Opening or closing it holds across redraws. Changing the create form's **Kind**
  re-applies that kind's mirror default.
  **These three fields are absent entirely** until the card list's first fetch
  returns, since the defaults they prefill from are served by the backend and the
  form holds no copy of them — the Advanced group itself still renders, carrying
  its advanced config fields, and a remote created in that state omits `mirror`, so it gets its
  kind's default.
- **Paths must be absolute and already in normal form.** `/app/`, `/a/./b` and
  `/a/../b` are refused in the form, because code-conductor refuses to normalise
  a provider's claim about its own layout. An exclude covering the mirror root is
  refused too: no file under it could be read or written.
- **Editing it does not switch the remote off**, unlike editing a connection
  value — a mirror names the same target.

### How many operations run at once: Max parallel channels

**Max parallel channels** (docker, SSH and agent remotes) is how many of code-conductor's
own short file operations (reads, writes, look-ups, listings) run at once on one remote.
code-system keeps up to that many shells open on the target for them
(`docs/architecture.md` → "The file shells"). Commands you or a worker run, and terminals,
are not counted and do not wait for one.

- **Beyond the cap, operations wait** for a free shell, first come first served.
- **Shells close themselves** when a remote has had nothing to do for `IDLE_CLOSE_MS`
  (`src/launcher/pool.mjs`); the next operation opens one again.
- **Empty means the default.** The field's placeholder shows it; the default and
  the accepted range are `CHANNEL_CAP` in `src/launcher/pool.mjs`, and the
  field's "?" states both. A value outside the range, a fraction or anything that
  is not a whole number is a **400** shown in the form, quoting what was typed.
- **It applies from the remote's next operation**, with no reconnect. Raised, more shells
  open as operations wait; **lowered, free shells above the new cap close**, and a busy one
  finishes its work first.
- **Editing it does not switch the remote off.**
- **On SSH all of a remote's shells share one login**, separate from the shared
  connection that commands and terminals use.

### Who the actions run as: Run as (docker)

**Run as** sets the identity every docker action on that remote runs as. It is
passed to `docker exec -u <value>` and applies to **all four** docker paths: the
`exec` itself, the derived `readFile`/`writeFile` (which ride the same `exec`),
the tooling-baseline probe, and the kill relay — the relay especially, because it
kills by uid ownership and would otherwise fail to reach a subtree owned by a
different user. It is **not** passed to `docker inspect`, which never enters the
container.

| Value | Means |
|---|---|
| *(empty)* | the image's default user. **No flag is added at all** |
| `node` | a user name in the container |
| `1000` | a uid. **A uid with no `/etc/passwd` entry is accepted by docker and runs** |
| `node:node`, `1000:1000` | a user (or uid) and a group (or gid) |

- **Docker only.** An `ssh` remote's `User` is a connection field — part of the
  destination — not this.
- **The accepted shape** is `IDENTITY_RE` in `src/launcher/kinds/docker.mjs`: it
  must begin with a letter, digit or `_`, and may then carry letters, digits,
  `.`, `_`, `-` and one optional `:group`. **Surrounding whitespace is trimmed**,
  so `" node"` is stored as `node`; an *interior* space, a leading `-`, an empty
  group and anything else are a **400** in the card — which is only moving the
  daemon's own refusal earlier, since it refuses those too.
- **The refusal text is this field's own**, not the shared "it becomes a
  command-line operand" wording the connection fields get: the identity is `-u`'s
  argument, which docker consumes whatever it begins with.
- **Editing it switches the remote off**, unlike the mirror fields beside it.
  This is required, not cautious: the reachability fingerprint is image +
  `StartedAt` and cannot see the identity, so this reset is the only thing that
  re-probes the tooling baseline **as the new user** — and that verdict is
  uid-dependent.
- **An identity the container rejects fails per operation**, not at Connect.
  There is nothing cheap to pre-check (a uid with no passwd entry succeeds), so
  the refusal is an `EUNKNOWN` error frame whose message names the container, the
  identity, and the **Run as** field under Advanced.

## Operator settings

The plugin reads its Docker and SSH access from the environment of the process
that runs it, not from a card field — a card field taking a command line would
be an HTTP-writable executable on cc's host.

**The mirror root above is not an exception to that rule.** It is a **path claim
code-conductor consumes for path arithmetic on its own side** — never argv, never
a shell string, and it reaches no far-side command line
(`tests/mirror-frames.test.mjs`).

**Nor is Run as.** It *does* become argv — `docker exec -u <value>` — which is
exactly why it is validated down to a plain identity shape (a name or uid,
optionally `:group`) before it is stored. It can never be an *invocation* the way
`CODE_SYSTEM_DOCKER` is: it is the single argument of a single flag, and the
identity shape is what the store's front door enforces.

| Variable | For |
|---|---|
| `CODE_SYSTEM_DOCKER` | a host where the docker CLI needs a prefix. It is the **whole invocation** as a JSON array: `CODE_SYSTEM_DOCKER='["sudo","-n","docker"]'`. When unset, the provider tries bare `docker` and falls back to `sudo -n docker` **only** when `docker` is denied the socket (`permission denied while trying to connect…`); a daemon that is down, a missing binary or a timeout never use `sudo`. **`sudo -n docker` is root-equivalent on the host**: the card's status then reads `… — via \`sudo -n docker\` (root-equivalent on this host)`. A set value is used as-is, with no probe and no fallback, so `["docker"]` is the opt-out. A malformed value makes the provider refuse to start and say so, rather than silently falling back |
| `CODE_SYSTEM_SSH` | a host where the ssh invocation must differ (a pinned config file, a wrapper). Also the **whole invocation** as a JSON array: `CODE_SYSTEM_SSH='["ssh","-F","/etc/code-system/ssh_config"]'`. Default: `["ssh"]` — your own `~/.ssh/config` and agent. Malformed values refuse the same way |
| `CODE_SYSTEM_STORE` | where remote records live. Default `<home>/.code-system` |
| `CODE_SYSTEM_AGENT_LISTEN` | the address the agent listener binds, `host:port` (`[v6]:port` too). Default `127.0.0.1:7420`, loopback only. **A containerised cc** sets `0.0.0.0:7420` and publishes the port to the host (`-p 127.0.0.1:7420:7420`), so an agent on the Docker host dials `127.0.0.1:7420`. A changed value replaces the running listener on the backend's next check |

## An SSH remote is a Host alias from your own ssh config

An SSH card's **host** field is a `Host` alias out of the `~/.ssh/config`
belonging to whoever runs the plugin — not a hostname the plugin resolves
itself. Everything about *how* to reach the machine lives there: `HostName`,
`Port`, `User`, `IdentityFile`, `ProxyJump`, `IdentityAgent`. The plugin adds
only its own connection options. A card field becomes an ssh flag only as that
flag's argument (the card's **Port** as `-p`, its **Private key file** as `-i`),
never as an `-o` option.

**Port is optional.** Blank means ssh's own default: 22, or the `Port` your ssh
config sets for that `Host`. A port set on the card overrides the config's, and
an explicit `22` does too. A whole number from 1 to 65535 is accepted. Each
port gets its own shared connection, so the same user and host on two ports are
two remotes. Changing or removing the port switches the remote off, like any
other connection change.

**A new host's key is accepted on first connect; a changed one is refused.**
The plugin runs ssh with `StrictHostKeyChecking=accept-new`, so:

- **First connect to a host** whose key is not in your `known_hosts`: the key is
  accepted and written to **your own** `known_hosts` (the plugin keeps none of
  its own), and every later connect checks against it.
- **A host whose key has changed** since it was recorded is **refused**. Nothing
  prompts, and your `known_hosts` is not touched. The card says the key
  changed: verify the new key, remove the old entry with `ssh-keygen -R <host>`
  (`ssh-keygen -R '[host]:port'` on a non-22 port), and connect again.
- **This overrides a `StrictHostKeyChecking` in your `~/.ssh/config`.** To keep
  strict checking, put it in the ssh invocation instead —
  `CODE_SYSTEM_SSH='["ssh","-o","StrictHostKeyChecking=yes"]'` — and add keys
  yourself with `ssh-keyscan`.
- **ssh's own notices are not in a command's output**, such as its `Permanently added …`
  line the first time a key is recorded.

**known_hosts is keyed by port.** On a non-22 port the key is recorded and
looked up as `[host]:port`. A `[host]:port` entry satisfies only that port; a
bare `host` entry satisfies any port.

**A connection that drops is an error, never an exit code.** A command that was running
says *the connection to the target ended before the command reported how it ended; it may
have run in part*. The plugin then tries once to stop what is left of it on the host. A
command that never started says so, with ssh's own last line, and there is nothing to stop. A command's own exit code is
always its own, 255 included. A terminal whose connection drops is reported as lost, with
no exit code; so is a docker terminal whose `docker` client is killed.

**Connecting shares one authenticated connection.** The first connect opens an
SSH ControlMaster and later commands ride it, so five commands cost one
authentication instead of five. **Pressing Connect again costs no
authentication** — a remote that is already connected is already in the
requested state, so nothing is opened; the button just checks the existing
connection is still up. If the shared connection died without being
closed (the machine rebooted, or the master was killed), Connect notices and
opens a fresh one.

**Which connections are opened, and when.** When the shared connection is gone — it
idled out, someone ran `ssh -O exit`, the host restarted — the next command or terminal
opens it again, with one login however many wait for it. Until then the card shows a
warning, not a failure.

**A refused login stops the whole remote**, so retries cannot lock the account. When the
server refuses a login (a wrong or changed password, a second factor, too many keys), every
command, terminal and file operation gets that error without another try. What is running
goes on. **To try again, correct the credential, then press Disconnect and Connect on the
card.** Remotes with the same user, host, port and credential (a password, the same key
file, or neither) share this, and Connect on any of them clears it. A host that is down is no refusal: the next command tries
again.

What *does* stop commands is **the gate**, not the connection. Pressing
Disconnect does both: it switches the remote off (which is what refuses
commands) and closes the shared connection (which is only about multiplexing).
Keeping those apart is why the card shows them as two separate things.

### Explicit credentials: a password or a key file

A card may carry its own credentials instead of relying on your ssh config. Fill
in **host** (a plain hostname or IP works), **user**, and **one** of:

| Mode | Card fields | What happens |
|---|---|---|
| Ambient (default) | host alias only | Your `~/.ssh/config` and agent supply the identity |
| Password | `user` + **Password** | Each ssh call answers the password prompt itself; no ssh config or agent is needed |
| Key file | `user` + **Private key file** | That key is offered **first**, with `IdentitiesOnly` and public-key auth only. Any `IdentityFile` your ssh config lists for a matching `Host` is **still offered after it** (see below) |

A card cannot carry both a password and a key file — saving both is refused.

- **OpenSSH 8.4 or later** is needed for password login. On an older client
  **Connect** refuses with a message and the remote stays off.
- **Key file**: an absolute path to an **unencrypted** key readable only by you
  (no group or world bits). A missing or too-open file is refused on Connect.
  **Passphrase-protected keys are not supported** — they fail immediately rather
  than prompting.
- **Host keys follow the same rule with a password**: a new host's key is
  accepted on first connect without any prompt, and a changed key is refused.
- **A wrong password or key fails fast** (no retry loop) and the card names the
  credential to fix.
- **The password is never returned** by the API: cards show only that one is stored
  (how it is stored: [Known limits](#known-limits)). When editing, leave the field blank
  to keep it, or tick **Clear stored password** to remove it. Changing it switches the
  remote off, like any other connection value.
- **How it reaches ssh**: through the ssh child's environment
  (`CODE_SYSTEM_SSH_PASSWORD`), never its command line. Only the same user or
  root can read that environment. A `CODE_SYSTEM_SSH` override that clears the
  environment (for example a `sudo` wrapper) breaks password login.
- **Changing a password while a password connection is live**: Connect reuses
  the live shared connection until it has been idle for 600 s, so the new
  password is not tried until then. Disconnect first to test it immediately.
- **A key file does not exclude your ssh config's identities.** ssh has no
  per-invocation option that drops a config-listed `IdentityFile` without also
  discarding the config (`-F`), which an alias host needs. So when the host
  matches a `Host` entry that lists one, that key can authenticate even if the
  card's key is unauthorized. `IdentitiesOnly` still keeps agent keys out unless
  they are listed. For a login that only the card's key may perform, use a host
  with no `IdentityFile` in your config.
- A password or key file gets its own shared connection, separate from a
  credential-less remote to the same user and host.
- A card **Port** overrides the ssh config's `Port` for that host; with none set, the config's applies.

## Registration is automatic, and says why when it fails

The plugin registers its three cc System rows — `docker`, `ssh` and `agent` — on startup,
creating only what is missing. It never blocks startup and never retries in a
loop; when it fails, the state and cc's **own message** are shown, with a single
retry button.

| State | Means |
|---|---|
| `ok` | the row is live |
| `blocked` | cc refused it (400). Most often: the projects root sits inside a git repository, which cc will not place session roots under. cc's message names the directory and the fix |
| `unreachable` | cc spawned the launcher and the handshake failed — a bug in this plugin, not your configuration |
| `unsupported` | this code-conductor predates Systems support |
| `skipped` | no `CONDUCTOR_URL` — the plugin is running standalone |
| `error` | anything else, with the status and body shown verbatim |

## Known limits

### Commands and targets

- **Nothing persists between commands** ([why it matters](#nothing-carries-over-between-commands)).
- **Which targets cannot work** (tcsh and csh login shells, BusyBox, distroless):
  [A card tells you when a target cannot work](#a-card-tells-you-when-a-target-cannot-work).
- **A mirror change is not live.** code-conductor asks for the mirror once per provider
  connection, so a running session sees an edit after the System reconnects.

### File operations

- **They are fast only with a code-conductor that marks its file commands and asks for folder
  listings** (`fileOp` and `listEntries` in [`protocol.md`](protocol.md)). With an older one
  each look-up is a process of its own (on ssh a session of its own), and on a Windows ssh
  host a listing of `/` silently lacks the drives.
- **A remote that goes silent fails its file operations** after `SILENCE_MS`
  (`src/launcher/shell.mjs`). An SSH upload slower than about 70 kB/s can reach that limit
  too.
- **An operation whose shell is lost fails and is not tried again**, because it may have
  taken effect.
- **An SSH server that allows fewer sessions per connection** than Max parallel channels
  (`MaxSessions`, 10 by default) gives fewer shells, not more logins.

### SSH connections and logins

- **Beyond the server's `MaxSessions`** a command or terminal logs in by itself. If that is
  refused, it is that command's error and is not remembered. For a new terminal the error
  says so, and what is already open goes on.
- **A command that was running when its connection dropped** can cost one more login, to stop
  what is left of it, unless a refusal is already known.
- **Two processes that log in to one account at the same moment** can each make one attempt:
  a second launcher, or Connect on another card. This can also leave an idle `ssh -N`
  behind, which ends when its connection drops; it does no harm and can be killed. The later
  login can also replace the first connection, which Disconnect then does not close: it ends
  by itself once it has been idle (`docs/architecture.md` → "The login rule"). A Connect that
  fails with "something else took the control socket" works when pressed again.
- **Disconnect closes the connection for commands and terminals at once, not the file
  shells' own.** That one stays logged in until the shells have had nothing to do for
  `IDLE_CLOSE_MS` (`src/launcher/pool.mjs`). This is intended: new file operations are refused
  as soon as the remote is off, so nothing new runs through it.

### Terminals

- **A program killed by a signal reports exit code 128+n** on docker and ssh,
  never the signal name — the provider runs it under a small shell on the
  target, and a shell cannot tell the two apart. On an agent remote it reports
  the signal (`SIGINT`, …).
- **A paste into a program that is not reading** is accepted until the
  transport's own buffer is full, then the keyboard stalls until it reads:
  about **2 MiB** on ssh, about **300 KiB** on docker, and about one chunk
  (`PROTOCOL.ptyInputWindowBytes` in `agent/agent.py`) on an agent remote.
  Nothing is lost; it waits.
- **docker: a lone `ctrl-\` is held until the next key.** docker detaches a
  terminal on a key sequence it cannot be told to ignore, so the provider sets
  one no paste produces — eight control keys starting with `ctrl-\` — and docker
  holds that first key until it sees whether the rest follows.

### Windows ssh hosts

- **Stopping a command ends everything it started**, native Windows programs included, also those started with `start /b`. Three kinds are out of reach, without a warning: a program that runs elevated or as another user, one started with a cleaned environment, and one started from WSL.
- **A host whose card has not been checked yet** is cleaned up as a Linux host is, so a native program started by another native program may go on.
- **A warning about a reap means "could not be checked", not "is running".** It is on the launcher's stderr, which cc shows only if the launcher dies. What cc is always told, on the `exit` of a command it had stopped, is that something may survive (`descendantsMaySurvive`).
- **Looking for native programs needs PowerShell.** Where it is missing, or a policy or security product stops it from compiling, Git Bash programs and the native ones they started directly are still ended, and every stopped command warns that the others could not be looked for. A strict security product may also report the look itself, because it reads the environment of other processes.
- **A stuck process that nobody can read can make a clean-up fail**, with the warning `no answer within 15000 ms`, and something the command started may stay behind. End the stuck process with `Stop-Process`.
- **When cc shuts down** the launcher leaves after `REAP_DEADLINE_MS`. A clean-up that takes longer finishes on the target, but can no longer warn.
- A forced `command=` in `authorized_keys` is broken under multiplexing, because Win32-OpenSSH keeps `SSH_ORIGINAL_COMMAND` stale across mux sessions.
- Git Bash ignores a literal CR in **script text** (a shell command), as it does locally. Arguments, environment values, paths and file contents keep theirs.
- Git Bash rewrites POSIX paths in the arguments of a **native Windows program** it starts (`git.exe` sees `/usr/bin` as `C:/…/Git/usr/bin`), as it does locally.
- A command over 1 MiB is refused with an error that says so. The same limit holds for any ssh host until its card has been checked once. Put the data in a file or on stdin. A Linux host takes less, and nothing runs past its limit: about 128 KiB for any command once the card has been checked, and before that for a shell command or one with a CR in an argument. The errors are in `docs/protocol.md` → "`ssh` — what goes on the wire".
- A terminal's command line is limited to about 8,000 characters on any ssh host until its card has been checked. On a checked Windows host the limit is `PTY_INPUT_WINDOW_BYTES` once encoded, about 190 KB of text.
- **`chmod` has no effect.** Windows keeps no execute bit: Git Bash reports one for a file
  that starts as a script.
- **`ln -s` makes a copy**, not a link.
- **Git returns `C:/` paths.**
- **Non-ASCII output of PowerShell and `cmd` is garbled**, because the console code page is 437.
  For PowerShell, set UTF-8 output encoding inside the command.
- **`ls /` in a worker's Bash shows no drives**, although `/c` works.

### Terminals on a Windows ssh host

They work with either default shell, with the program's own exit code and with resizes.
What differs from Linux:

- **Closing the terminal ends everything started in it**, `nohup` and `start /b` jobs
  too. Git Bash has no `setsid` to keep one.
- **You get what the screen shows**, not the program's exact bytes, because Windows
  draws a screen and sends that. Unusual escape sequences may be lost.
- **Large pastes go in at about 16 KB a second.** A very large environment slows the
  start the same way, and so do several terminals opened at the same moment.
- **A Windows program's exit code above 255** shows only its low 8 bits.
- **A command typed in the very moment you resize** may still see the old size. The
  next one sees the new size.
- **Text sent in the same instant as `^C`** is dropped with it.
- **An interactive `cmd` started in a terminal** puts the window title back after each
  command, and that title is a line of code-system's own (`<random> STARTED …`).
- **After changing the default ssh shell to PowerShell**, a terminal is refused with a
  message that says to Disconnect and Connect.
- **On a WSL machine that runs its own ssh server**, terminals do not start when the
  user's login shell is fish. Use bash or dash there.

### Agent remotes

- **The agent's traffic is plaintext.** The agent and code-system authenticate each other by
  challenge-response and the secret never crosses the wire, but commands and their output
  do, in the clear. Keep the listener on a trusted network or loopback.
- **The listener's pre-authentication slots can be held by anyone who can reach its port**: a
  peer that opens `maxPendingHandshakes` connections (the `PROTOCOL` block in
  `agent/agent.py`) and keeps re-opening them as each times out can stop NEW agents
  connecting. Agents already connected are unaffected.
- **The secret is briefly in the agent's environment at startup**, until the agent re-executes
  itself without it ([`agent-wire.md`](agent-wire.md#the-agent-refuses-to-start)); a
  same-user process watching `/proc` in that window can read it.
- **An agent killed with `kill -9` cannot end its commands**, and they keep running.

### Stored secrets

- **An ssh password and an agent secret are stored unencrypted** in the remote's store file
  (mode 0600, in a 0700 directory): readable by anyone with that user's access, by root and
  by any backup of the store.
