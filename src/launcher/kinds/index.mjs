// THE KIND REGISTRY, and the seam every provider kind plugs into.
//
// A Transport answers exactly one question: "how do I reach this target from
// cc's host". It never touches frames, ids, chunking, error codes, timeouts or
// file semantics — src/launcher/session.mjs and src/launcher/fileops.mjs own
// all of those, once, for every kind.
//
// ADDING A KIND IS ONE FILE HERE PLUS ONE LINE BELOW. Nothing in
// src/registration.mjs or src/store.mjs changes.

import { KIND_META as AGENT_META, createAgentTransport } from './agent.mjs';
import { KIND_META as DOCKER_META, createDockerTransport } from './docker.mjs';
import { createHostTransport } from './host.mjs';
import { KIND_META as SSH_META, createSshTransport } from './ssh.mjs';
import { asObject } from './config.mjs';
import { CHANNEL_CAP } from '../pool.mjs';

/**
 * @typedef {object} Transport
 * @property {string}  kind          'docker' | 'ssh' | 'agent' | 'host'
 * @property {boolean} processGroupSignal  Advertised verbatim. `true` is a PROMISE
 *                                   that a signal reaches the far side's whole
 *                                   group; systems-protocol.md §11, item 2 calls
 *                                   advertising it falsely "the one lie this
 *                                   protocol cannot detect". Default false.
 * @property {boolean} remotes       Whether this kind advertises the `remotes`
 *                                   capability. CONSTANT PER KIND, never derived
 *                                   from store contents — see the note below.
 * @property {(run:Function, script:string)
 *            => Promise<{res?:object, missing?:object[], loginShell?:LoginShell}|null>} [askHost]
 *   OPTIONAL. Runs the baseline probe on a target whose login shell must be found out,
 *   with `run` as `makeRunner` gives it (`askHost` in kinds/windows.mjs).
 * @property {(loginShell?:LoginShell) => boolean} [hasDrives]
 *   OPTIONAL. Whether a listing of `/` is to be completed with drives (list.mjs).
 *   Absent means never.
 * @property {(raw:unknown) => {ok:true,config:object}|{ok:false,error:string}} validateConfig
 * @property {(config:object, req:ExecRequest) => SpawnPlan} spawnPlan  PURE. No I/O,
 *                                   no spawning — the core spawns it, which is what
 *                                   makes every kind's argv assertable with no
 *                                   docker and no ssh.
 * @property {(config:object, ctx:{remoteId:string|null, loginShell?:LoginShell}) => FileShells} fileShells
 *   PURE. How one pool (src/launcher/pool.mjs) gets its shells on the target.
 * @property {(config:object, req:PtyRequest)
 *            => {file:string, args:string[], env?:Record<string,string>, answers:PtyAnswers}} [ptyPlan]
 *   OPTIONAL, and PURE. A TERMINAL's client: wraps the far-side `trampoline`
 *   (kinds/ptyscript.mjs) in whatever reaches the
 *   target WITH A TTY, putting `token` (as CC_EXEC_TOKEN) and `remoteId` (as
 *   CC_REMOTE) on the trampoline's own environment and nothing else. The env
 *   overlay never appears here: the core sends it in-band over the terminal,
 *   and no argv may carry it (/proc/<pid>/cmdline is world-readable). The core runs it
 *   under the host pty helper. A kind without it never advertises `pty`.
 *   `answers` is `trampoline`'s, with a `command` for a kind that cannot put it in argv.
 * @property {'exec'|'child'} [ptyMode]  Whether the trampoline `exec`s the program
 *                                   or stays as its parent and reports its exit
 *                                   code in-band (`ExitTitle`), for a client whose
 *                                   own exit status proves nothing. Default `exec`.
 * @property {boolean} [ptyResizeRelay]  Whether a `resize` is also set on the far
 *                                   tty by an `stty` through `spawnPlan`, holding
 *                                   input until it lands. Never on a Windows
 *                                   console, whose tty no other session can open.
 * @property {() => Promise<void>} [ready]
 *   OPTIONAL. Awaited ONCE by the launcher before any frame is read. A kind
 *   resolves what it needs to build its command lines (docker: its CLI
 *   invocation). MAY NOT THROW — report a problem through `reachability` and the
 *   op's own failure instead.
 * @property {(config:object, ctx?:{remoteId:string}) => Promise<Reachability>} reachability
 *   `ctx.remoteId` is the remote being probed. A kind whose config does not
 *   name its target (`agent`: the target is whichever machine dialled in for
 *   that remote) reads it; `docker` and `ssh` ignore it.
 * @property {(config:object, handle:ExecHandle) => Promise<number>} reap
 *   Resolves to how many processes it ended; 0 when there was nothing to end.
 *   MAY THROW. A kind that cannot prove its relay reached the far side must say
 *   so rather than return quietly — "nothing was killed" and "the kill could not
 *   run" are indistinguishable from the core, and only one of them is a leak.
 *   session.mjs reports a throw on stderr and carries on.
 * @property {(config:object) => Promise<object>} connect
 * @property {(config:object) => Promise<void>} disconnect
 *   REQUIRED ON EVERY REGISTERED KIND. These are the OPERATOR GATE's per-kind
 *   side effect, not a multiplexing feature: the gate itself is `record.enabled`
 *   in the store, written by the backend and enforced in remotes.mjs, and these
 *   are whatever else that kind has to do when it moves. A kind with nothing to
 *   open still implements them — `docker`'s are a documented no-op pass,
 *   because every `docker exec` is a fresh client.
 *
 *   For `ssh` they open and close the ControlMaster: `connect` binds the
 *   control socket, as `ensureConnected` does; `disconnect` is `ssh -O exit`. BOTH ARE
 *   IDEMPOTENT — "already open" and "already closed" are each the requested
 *   state, and for `connect` that costs a pre-check because ssh's own
 *   `ControlMaster=yes` over a live socket degrades and exits 0 rather than
 *   failing. They govern the MULTIPLEXED MASTER ONLY, never authorization:
 *   an `exec` after a `disconnect` still succeeds. That is exactly WHY the gate
 *   is a separate mechanism rather than something derivable from the socket — see .wiki/gotchas/gate-versus-probe.md.
 *
 *   `connect` MAY THROW, and the backend's route leaves the gate OFF when it
 *   does: "enabled" must never mean "enabled but we could not".
 *   `disconnect` throwing is a warning on an otherwise-successful disable —
 *   disabling is a safety action and must not be blockable.
 * @property {(config:object) => Promise<boolean>} [ensureConnected]
 *   OPTIONAL. Awaited before each command and terminal is started, so it is cheap while the
 *   connection they share is up, and then resolves to false. Otherwise it opens the
 *   connection, once for all who wait, and resolves to true, or rejects with the
 *   `ProtocolError` each of them gets. Without it a command starts in the same tick.
 * @property {(config:object) => Promise<Error|null>} [refused]
 *   OPTIONAL. The refusal that answers every request frame of a remote, or null. It must
 *   not contact the target.
 * @property {(config:object, res:{code:number, stdout:string, stderr:string, stderrTail?:string, terminal?:boolean, loginShell?:LoginShell, started?:boolean})
 *            => {code:string, message:string, stderr?:string, reason?:string}|null} [classifyFailure]
 *   OPTIONAL. Reads THE TRANSPORT's own error vocabulary — a docker daemon
 *   response, an ssh refusal — and turns a non-zero exit into a named protocol
 *   failure instead of an `exit` frame. Returns null when the failure is the
 *   COMMAND's own, which is the common case. Only the kind knows its transport's
 *   vocabulary, and remotes.mjs cannot help: for a stopped container the store
 *   record exists, so the lookup succeeds and the failure appears only here.
 *
 *   `stdout`/`stderr` are bounded HEADS of each stream; `stderrTail` is the
 *   bounded END of stderr, for a transport whose own diagnostic can arrive
 *   after the command's output (`agent`: a session lost mid-command). It is
 *   absent for a terminal whose far side has spoken, as nothing may be quoted then.
 *
 *   `terminal` marks a terminal whose client ended before it started: no command has
 *   run. `loginShell` comes with it.
 *
 *   `started` comes with a plan that is `marked`, and says whether the command did
 *   start. When it did not, both stderr texts are from before it would have; when it
 *   did, all three are the command's own. Absent: not known.
 *
 *   `reason` reaches the runner's caller as `ProtocolError.reason` and no frame.
 */

/**
 * @typedef {{argv:string[]|null, shell:string|null, cwd:string,
 *            env:Record<string,string>|null, stdinMode:'pipe'|'ignore',
 *            remoteId:string|null, token:string, nonce:string, loginShell?:LoginShell}} ExecRequest
 *
 * `env` is THE FRAME'S OWN `env`, passed through unchanged: an object REPLACES
 * the environment exactly as posix_spawn does (§5), and `null` means inherit
 * THE FAR SIDE's — cc's own host for `host`, the container's own PATH/HOME/
 * toolchain for `docker`. The core never substitutes its own `process.env` for
 * an absent field: cc sends no `env` on ANY `exec` it issues — its own plumbing
 * and a caller's command alike, so every command runs in the provider's own
 * environment (§7) — and a launcher that collapsed the two would run every
 * derivation inside a container with cc's host PATH. Each kind composes with
 * `execEnv` (kinds/config.mjs), which is also where `CC_REMOTE` is overlaid —
 * after the replacement, so the provider's binding beats a frame-supplied
 * value.
 *
 * `token` is a per-exec nonce the core generates for `reap` to find
 * its own far-side processes by — a kind that needs it puts it into the remote
 * command's environment itself, inside spawnPlan, which is why the core never
 * injects it into `env` and cannot pollute a frame-supplied environment.
 *
 * `nonce` is a second one, for the marks of a `marked` plan. Never the token: the
 * command can read that in its environment.
 *
 * `loginShell` is the stored `baseline.loginShell`, here and on `fileShells`,
 * `ptyPlan` and the `ExecHandle`.
 */

/**
 * @typedef {{nonce:string, token:string, cwd:string, cols:number, rows:number, argv:string[]|null,
 *            overlay:Buffer, remoteId:string|null, loginShell?:LoginShell}} PtyRequest
 * `overlay` is the program's environment (`overlayBlob`); no `argv` means the login shell.
 *
 * @typedef {{command?:Buffer, overlay:Buffer, started?:Buffer}} PtyAnswers
 * What the core types into the terminal when the far side prints the marker of that name
 * (`findMarker`). A marker without one is answered with nothing.
 */

/**
 * What answers a command string on an ssh host, as the last baseline probe found
 * it. `posix`: a machine that is not Windows. `git-bash`: a Windows machine that
 * answered through a POSIX shell. `cmd`: cmd.exe. Absent: not determined. A kind
 * may rely on `posix`; it must be right, or fail having run nothing, whatever
 * answers in any other case.
 * @typedef {'posix'|'git-bash'|'cmd'|undefined} LoginShell
 */

/**
 * @typedef {{file:string, args:string[], cwd?:string,
 *            env?:Record<string,string>|null, detached?:boolean, stdinHead?:Buffer,
 *            client?:boolean, marked?:boolean}} SpawnPlan
 *
 * `cwd` is the HOST-side child's working directory. For `host` that is the
 * frame's own cwd; for docker/ssh the frame's cwd rides in argv (`docker exec
 * -w`) and this is left unset.
 *
 * `stdinHead` is bytes the far side takes off stdin before the command starts.
 * The core sends them first, whatever the request's `stdinMode`; after them the
 * command's stdin is what `stdinMode` says (`startCommand` in run.mjs).
 *
 * `client`: the child is a transport's client and not the command, so one killed by a
 * signal we did not send is a lost connection. `marked`: the far side prints the marks
 * of completion.mjs with the request's `nonce`, because this client's exit status does
 * not prove how the command ended.
 */

/**
 * @typedef {{plan:(token:string) => SpawnPlan, open?:(signal:AbortSignal) => Promise<unknown>,
 *            close?:() => Promise<unknown>}} FileShells
 *
 * `plan` is a `/bin/sh` at `/` that reads its commands from stdin, with `token` as
 * CC_EXEC_TOKEN and `remoteId` as CC_REMOTE in its own environment. `open` makes what the
 * shells share, or finds it there, before each of them; it rejects with the
 * `ProtocolError` the waiting operations get. `close` undoes it, once.
 */

/** @typedef {{connected:boolean, detail:string, fingerprint:string|null}} Reachability */
/**
 * @typedef {{pid:number|null, token:string, remoteId:string|null, sid?:string|null, loginShell?:LoginShell,
 *            anyProgram?:boolean}} ExecHandle
 * `sid` is set only for a terminal whose trampoline reported its session: the
 * reap is then scoped to it (`reapScriptFor`, kinds/reapscript.mjs).
 * `anyProgram` is set for a command that is a caller's own, which can start any program. A
 * script of ours starts only the tools it names.
 */

const FACTORIES = {
  docker: createDockerTransport,
  agent: createAgentTransport,
  ssh: createSshTransport,
  host: createHostTransport,
};

// The kinds that get a cc System row, in src/registration.mjs. `host` is
// deliberately absent — see the guard in host.mjs and the note in
// docs/architecture.md.
export const REGISTERED_KINDS = ['docker', 'ssh', 'agent'];

export const ALL_KINDS = Object.keys(FACTORIES);

// The card UI's per-kind form and label, one entry per REGISTERED kind. `host`
// has none deliberately: it is never registered and never gets a card.
const METAS = {
  docker: DOCKER_META,
  ssh: SSH_META,
  agent: AGENT_META,
};

// EVERY LOOKUP BY KIND NAME IS AN OWN-PROPERTY LOOKUP. A kind comes off a
// stored record, which a hand edit can set to anything, and a plain object
// inherits `constructor`, `__proto__`, `toString` and the rest from
// `Object.prototype`: `FACTORIES.constructor` is a truthy function that builds
// no transport. Same guard, same reason, as the MCP tool lookup.
const own = (table, kind) => (Object.hasOwn(table, kind) ? table[kind] : undefined);

/**
 * What `GET /api/kinds` serves and the card UI renders: each registered kind's
 * human label and the fields its form needs.
 *
 * THROWS for a registered kind with no KIND_META rather than serving a card
 * with an empty form — adding a kind is one file plus one line, and this is
 * what stops that line being added without the form.
 *
 * `kinds` is a parameter only so the completeness guard above is testable
 * without perturbing the registry; production always calls it with no argument.
 */
export function kindDescriptors(kinds = REGISTERED_KINDS) {
  return kinds.map((kind) => {
    const meta = own(METAS, kind);
    if (!meta) {
      throw new Error(`kind '${kind}' has no KIND_META — every registered kind needs a label and`
        + ' configFields, or the card UI cannot render a form for it');
    }
    return {
      kind, label: meta.label, configFields: meta.configFields, mirrorByDefault: meta.mirrorByDefault === true,
      // The form's channel-cap bounds come from the ONE constant, and only for
      // a kind that has a pool to cap.
      channelCap: hasChannelPool(kind) ? CHANNEL_CAP : null,
    };
  });
}

/**
 * The names of a kind's secret config fields — declared once, as `secret: true`
 * on its `KIND_META.configFields` entry.
 */
export function secretFieldsFor(kind) {
  return (own(METAS, kind)?.configFields ?? []).filter(f => f.secret === true).map(f => f.name);
}

/**
 * The names a kind's MCP views never carry: every `secret: true` field and every
 * `credential: true` one, in declaration order. `secret` is also withheld from
 * REST; `credential` (a path naming a key) is withheld from MCP only. A field
 * flagged `secret` is therefore withheld from MCP with no second flag.
 */
export function withheldFieldsFor(kind) {
  return (own(METAS, kind)?.configFields ?? [])
    .filter(f => f.secret === true || f.credential === true).map(f => f.name);
}

/**
 * A config as an MCP view may carry it — an ALLOWLIST: the own keys of `config`
 * the kind declares and does not withhold, verbatim, in record order. Every
 * other own key (secret, credential, or not declared by the kind at all) is
 * named in `withheld`. A kind with no KIND_META exposes nothing.
 *
 * EVERY MCP VIEW READS CONFIG ONLY THROUGH THIS.
 *
 * @returns {{config:object, withheld:string[]}}
 */
export function exposedConfig(kind, config) {
  const declared = new Set((own(METAS, kind)?.configFields ?? []).map(f => f.name));
  const hidden = new Set(withheldFieldsFor(kind));
  const out = {};
  const withheld = [];
  for (const key of Object.keys(asObject(config))) {
    if (declared.has(key) && !hidden.has(key)) out[key] = config[key];
    else withheld.push(key);
  }
  return { config: out, withheld };
}

/**
 * A config as every API response shows it: secret values omitted, their names
 * listed in `storedSecrets` instead (only those actually stored).
 */
export function redactConfig(kind, config) {
  const secrets = secretFieldsFor(kind);
  const out = { ...(config ?? {}) };
  const storedSecrets = [];
  for (const name of secrets) {
    if (Object.hasOwn(out, name)) { storedSecrets.push(name); delete out[name]; }
  }
  return { config: out, storedSecrets };
}

/**
 * The PATCH rule for a secret field: omitted keeps the stored value, `null`
 * clears it, a non-empty string sets it, `''` is refused.
 *
 * @throws {Error} on an empty-string secret
 */
export function mergeSecrets(kind, incoming, stored) {
  const out = { ...(incoming ?? {}) };
  for (const name of secretFieldsFor(kind)) {
    if (out[name] === '') {
      throw new Error(`'${name}' must not be empty — omit it to keep the stored value, or send null to clear it`);
    }
    if (out[name] === null) delete out[name];
    else if (out[name] === undefined && stored?.[name] !== undefined) out[name] = stored[name];
  }
  return out;
}

/**
 * Whether a NEW remote of this kind starts advertising `DEFAULT_MIRROR`
 * (src/mirror.mjs) when its registration omits `mirror`. Read by
 * `POST /api/remotes` only: a stored record is never re-defaulted, because a
 * stored `null` cannot tell "chose off" from "never chose".
 *
 * NEVER THROWS, unlike `identityFieldFor`: a kind with no flag, or no meta, is
 * simply opted out.
 */
export function mirrorsByDefault(kind) {
  return own(METAS, kind)?.mirrorByDefault === true;
}

/**
 * Does this kind show the size of its pool of file shells on the card, so that a
 * record's `maxChannels` means something? Read off `KIND_META.channelPool`
 * rather than by building a transport: `kindDescriptors()` runs on every card
 * poll, and a transport factory may throw on a malformed host env.
 *
 * NEVER THROWS: a kind with no flag, or no meta, has no pool.
 */
export function hasChannelPool(kind) {
  return own(METAS, kind)?.channelPool === true;
}

/**
 * The name of the config field that identifies a kind's TARGET — docker's
 * container, ssh's host. A surface rendering "what does this remote point at"
 * reads it from the kind instead of branching on the kind name.
 *
 * THROWS for a kind with no KIND_META or no `identityField` key, for the same
 * reason `kindDescriptors` does: adding a kind is one file plus one line, and
 * this is what stops that line being added without an identifying field.
 *
 * ANSWERS null for a kind that DECLARES `identityField: null` — one whose
 * config names nothing about its target (`agent`: whichever machine dials in).
 * Declared, not omitted, so forgetting the key still throws.
 *
 * DELIBERATELY NOT part of `kindDescriptors()`'s return value — that is the
 * `GET /api/kinds` wire shape, which this does not change.
 */
export function identityFieldFor(kind) {
  const meta = own(METAS, kind);
  if (meta && Object.hasOwn(meta, 'identityField') && meta.identityField === null) return null;
  const field = meta?.identityField;
  if (!field) {
    throw new Error(`kind '${kind}' has no KIND_META.identityField — every registered kind needs the name`
      + ' of the config field that identifies its target');
  }
  return field;
}

// The one refusal for a stored kind no transport answers to — an unregistered
// name, or one only `Object.prototype` has. Every surface that turns a record's
// kind into a transport says exactly this, so nothing internal (a TypeError on a
// null transport) reaches a client.
export const unknownKindMessage = (kind) => `unknown kind '${kind}'`;

export function isKnownKind(kind) {
  return Object.hasOwn(FACTORIES, kind);
}

/**
 * @param {string} kind
 * @param {{processGroupSignal?:boolean, remotes?:boolean, remoteDescriptors?:boolean}} opts
 *   Effective capabilities, already lowered by any `--no-*` flag cc appended.
 * @returns {Transport|null}
 */
export function createTransport(kind, opts = {}) {
  const make = own(FACTORIES, kind);
  return make ? make(opts) : null;
}
