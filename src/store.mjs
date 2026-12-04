// The per-remoteId config store: one JSON file per remote at
// <store>/remotes/<remoteId>.json.
//
// ONE FILE PER REMOTE, not one catalog file, for three reasons: a per-frame
// lookup is one small read instead of a parse of every remote; two concurrent
// backend writes cannot clobber each other's remote; and delete is an unlink.
//
// THERE IS NO CACHE. `readRemote` is readFile + JSON.parse on every call, with
// no memoisation and no fs.watch. That absence is the whole mechanism behind
// "the launcher reads the store fresh": it holds no remote state between
// frames, so there is nothing for the backend to invalidate. The cost is one
// ~200-byte local read per request frame, against an operation that is already
// a round trip to a container or another machine.
//
// THE BACKEND IS THE ONLY WRITER. The launcher calls readRemote/listRemoteIds
// and nothing else.
//
// `enabled` IS THE OPERATOR GATE, and it lives here rather than in backend
// memory because the backend and the launcher are DIFFERENT PROCESSES — cc
// spawns the launcher per System row, so an in-memory flag would never reach
// it. Being a store field, it inherits the no-cache property above: a toggle
// flipped in the UI is visible to the very next request frame the launcher
// handles, with no restart, no IPC and nothing to invalidate.
//
// IT IS NOT `reachability.connected`. That is the PROBED state — whether the
// container is running, whether an ssh master is up — re-asked on every card
// render and never stored. `enabled` is what the operator SET, and it is the
// only thing that decides whether an operation is allowed to run. The two
// disagree routinely (.wiki/gotchas/gate-versus-probe.md).

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { remotesDir } from './paths.mjs';

export const SCHEMA = 2;

// A remoteId is TWO things at once, and both constrain it: it is a filename
// stem, and it is the entire hand-off contract to cc — a user reads it off the
// card UI and pastes it into a project's Remote field
// (.wiki/gotchas/remote-catalog.md), so it must be human-typable rather
// than an opaque token. It is never renamed once created.
export const REMOTE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function isValidRemoteId(id) {
  return typeof id === 'string'
    && REMOTE_ID_RE.test(id)
    // Belt and braces on top of the charset: these two would escape the
    // remotes directory as filename stems.
    && id !== '.' && id !== '..';
}

function recordPath(id) {
  return path.join(remotesDir(), `${id}.json`);
}

// How deep a stored record may nest. A real one is a handful of levels
// (record → baseline → missing[] → entry); the bound only has to sit far below
// what `JSON.stringify` can re-serialise on a busy stack (a few thousand
// levels), so every record this reader passes can be written back and served.
export const MAX_RECORD_DEPTH = 32;

// The nesting depth of a parsed JSON value, walked iteratively (a recursive walk
// would overflow on exactly the records it exists to refuse). Stops as soon as
// it passes `limit`.
function depthExceeds(value, limit) {
  const stack = [[value, 1]];
  while (stack.length > 0) {
    const [v, d] = stack.pop();
    if (d > limit) return true;
    if (v && typeof v === 'object') for (const child of Object.values(v)) stack.push([child, d + 1]);
  }
  return false;
}

// A failed read is a NAMED refusal, never a guess. The caller maps `reason` to
// a wire code; nothing here knows about the protocol.
//
// reasons: 'invalid-id' | 'absent' | 'unreadable' | 'malformed' | 'too-deep' | 'schema' | 'id-mismatch'
export async function readRemote(id) {
  const read = await readRemoteText(id);
  return read.ok ? parseRemote(id, read.text) : read;
}

/**
 * The STORE READ half of `readRemote`: the record file's text, or the refusal.
 * Separate so a caller that must do the same work on every path (the agent
 * broker's handshake) can count and match it.
 * @returns {Promise<{ok:true, text:string}|{ok:false, reason:string, message:string}>}
 */
export async function readRemoteText(id) {
  if (!isValidRemoteId(id)) {
    return { ok: false, reason: 'invalid-id', message: `'${id}' is not a valid remote id (${REMOTE_ID_RE.source})` };
  }
  try {
    return { ok: true, text: await fs.readFile(recordPath(id), 'utf8') };
  } catch (e) {
    if (e?.code === 'ENOENT') return { ok: false, reason: 'absent', message: `no remote '${id}' is configured` };
    return { ok: false, reason: 'unreadable', message: `remote '${id}' could not be read: ${e?.message ?? e}` };
  }
}

/**
 * The PARSE half of `readRemote`: a record file's text, checked, for the record
 * stored as `<id>.json`.
 * @returns {{ok:true, record:object}|{ok:false, reason:string, message:string}}
 */
export function parseRemote(id, text) {
  let raw;
  try { raw = JSON.parse(text); }
  catch (e) {
    // THE PARSER'S OWN MESSAGE IS NOT ECHOED: Node quotes a snippet of the file in
    // it, and a record can hold a password.
    return { ok: false, reason: 'malformed', message: `remote '${id}' is not valid JSON` };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'malformed', message: `remote '${id}' is not a JSON object` };
  }
  // A record that parses but cannot be re-serialised would fail every surface
  // that serves it — the whole listing, not one card — and `writeRemote` too.
  if (depthExceeds(raw, MAX_RECORD_DEPTH)) {
    return { ok: false, reason: 'too-deep', message: `remote '${id}' nests deeper than ${MAX_RECORD_DEPTH} levels` };
  }
  // REFUSED BY NAME, never guessed at. A read-time upgrade here would be the
  // dual-shape parsing this codebase does not do; the startup pass moves an
  // unreadable record aside instead (src/migrate.mjs).
  if (raw.schema !== SCHEMA) {
    return {
      ok: false,
      reason: 'schema',
      message: `remote '${id}' is stored at schema ${JSON.stringify(raw.schema)}, but this version reads schema ${SCHEMA} only`
        + ' — start the code-system backend, which moves a record it cannot read aside into the quarantine directory',
    };
  }
  // THE RECORD IS ADDRESSED BY ITS FILENAME, so the id inside must be that
  // name. A copy of `a.json` saved as `b.json` would otherwise serve a second
  // card for `a` whose every action — Delete included — reaches the real `a`.
  if (raw.remoteId !== id) {
    return {
      ok: false,
      reason: 'id-mismatch',
      message: `remote '${id}' is stored as ${id}.json but its record names remoteId ${JSON.stringify(raw.remoteId)}`
        + ' — start the code-system backend, which moves a record it cannot read aside into the quarantine directory',
    };
  }
  return { ok: true, record: raw };
}

// Every `*.json` stem in the remotes directory, in FILENAME order (the order the
// cards render in) — valid ids or not: whether a stem names a remote is
// `readRemote`'s decision. An ABSENT directory is "nothing configured"; any
// other failure is THROWN, because a store that cannot be enumerated is not an
// empty one.
export async function listRemoteIds() {
  let names;
  try { names = await fs.readdir(remotesDir()); }
  catch (e) {
    if (e?.code === 'ENOENT') return [];
    throw e;
  }
  return names
    .sort()
    .filter(name => name.endsWith('.json'))
    .map(name => name.slice(0, -'.json'.length));
}

export async function listRemotes() {
  const out = [];
  for (const id of await listRemoteIds()) {
    const r = await readRemote(id);
    // A record that will not read is still surfaced, so the card UI can say so
    // rather than showing a shorter list than the user configured.
    out.push(r.ok ? { ok: true, record: r.record } : { ok: false, remoteId: id, reason: r.reason, message: r.message });
  }
  return out;
}

/**
 * The records directory, private to this user. `mkdir`'s mode applies only on
 * creation, so a directory that already exists (an older install, a hand-made
 * one) has its group/other bits cleared too: records can hold a password. Only
 * TIGHTENED — an owner's own stricter mode is left as the operator set it.
 *
 * A tightening the store cannot perform (a filesystem without unix modes, a
 * directory owned by someone else) is a logged warning, once per directory, and
 * not a failure: this runs inside the startup pass, and a backend that will not
 * start cannot be used to repair anything. A failing `mkdir` still throws.
 */
const warnedLoose = new Set();
export async function ensureRemotesDir() {
  const dir = remotesDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const { mode } = await fs.stat(dir);
  if ((mode & 0o077) === 0) return;
  try { await fs.chmod(dir, mode & 0o700); }
  catch (e) {
    if (warnedLoose.has(dir)) return;
    warnedLoose.add(dir);
    console.warn(`code-system: the records directory '${dir}' is group- or world-accessible`
      + ` (mode 0${(mode & 0o777).toString(8)}) and could not be made private: ${e?.message ?? e}`
      + ' — it can hold an ssh password, so fix its mode by hand');
  }
}

let tmpSeq = 0;

// Atomic: a unique temp beside the target, fsync, rename over. The temp name is
// unique PER CALL (pid + counter) for the reason docs/systems-protocol.md gives
// about atomic writes generally — a shared one lets one writer's rename delete
// another's source file.
export async function writeRemote(record) {
  if (!isValidRemoteId(record?.remoteId)) {
    throw new Error(`refusing to write a record with invalid remoteId ${JSON.stringify(record?.remoteId)}`);
  }
  await ensureRemotesDir();
  const target = recordPath(record.remoteId);
  const tmp = `${target}.${process.pid}.${tmpSeq++}.tmp`;
  let fh;
  try {
    fh = await fs.open(tmp, 'w', 0o600);
    await fh.writeFile(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
    await fh.sync();
    await fh.close();
    fh = null;
    await fs.rename(tmp, target);
  } catch (e) {
    if (fh) await fh.close().catch(() => {});
    await fs.unlink(tmp).catch(() => {});
    throw e;
  }
  return record;
}

export async function deleteRemote(id) {
  if (!isValidRemoteId(id)) return false;
  try {
    await fs.unlink(recordPath(id));
    return true;
  } catch (e) {
    if (e?.code === 'ENOENT') return false;
    throw e;
  }
}

// The record a create/edit produces. `config` is opaque here — the kind's
// validateConfig owns it — and `baseline` is written only by the probe.
//
// `enabled` DEFAULTS FALSE, which is also what a newly created remote gets: an
// ssh remote genuinely has no master until `connect` runs, and a default-on
// gate would claim a state nobody established.
//
// `mirror` SITS BESIDE `enabled`, not inside `config`, for the same reason
// `enabled` does: it is KIND-AGNOSTIC OPERATOR POLICY, not connection details
// the kind owns and the store must never inspect. `null` is opted out.
// src/mirror.mjs validates it at the API's front door.
//
// `maxChannels` (the remote's channel cap) is the same kind of operator policy
// and sits beside `mirror`. It is WRITTEN ONLY WHEN SET: absent is the one
// spelling of "the default", so no record needs migrating and no `null` form
// exists. src/launcher/channel.mjs `validateMaxChannels` checks it at the API.
export function makeRecord({
  remoteId, kind, label, config, enabled = false, mirror = null, maxChannels = null, baseline = null, createdAt,
}) {
  const now = new Date().toISOString();
  return {
    schema: SCHEMA,
    remoteId,
    kind,
    label: label || remoteId,
    config: config ?? {},
    enabled: enabled === true,
    mirror: mirror ?? null,
    ...(maxChannels == null ? {} : { maxChannels }),
    baseline: baseline ?? { state: 'unknown', fingerprint: null, missing: [], checkedAt: null },
    createdAt: createdAt ?? now,
    updatedAt: now,
  };
}
