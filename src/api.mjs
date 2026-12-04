// The backend REST surface the card UI renders. `src/cards.mjs` composes a
// card — the gate and the probe both — for this surface and for the MCP one.

import express from 'express';
import { brokerStatus } from './agent/supervisor.mjs';
import { unknownBaseline } from './baseline.mjs';
import { cardFor, publicRecord, remoteCards } from './cards.mjs';
import {
  REGISTERED_KINDS, createTransport, hasChannelPool, isKnownKind, kindDescriptors, mergeSecrets, mirrorsByDefault,
  unknownKindMessage,
} from './launcher/kinds/index.mjs';
import { validateMaxChannels } from './launcher/channel.mjs';
import { handle } from './mcp.mjs';
import { DEFAULT_MIRROR, validateMirror } from './mirror.mjs';
import { REQUEST_TIMEOUT_MS, readCapped, registrationState, runRegistration } from './registration.mjs';
import { deleteRemote, isValidRemoteId, makeRecord, readRemote, writeRemote } from './store.mjs';

// Did the config actually CHANGE? Both sides are the canonical post-validation
// shape a kind's `validateConfig` produces, so this compares like with like:
// `{host:'box', user:''}` validates to `{host:'box'}` and is equal to a stored
// `{host:'box'}`. Keys are sorted because the stored side is raw JSON off disk
// and a client may send fields in any order — neither is a change of target.
//
// THE PREDICATE IS THE VALUE, NOT THE PRESENCE OF THE FIELD. The card UI's edit
// form has no dirty-tracking: it PATCHes `{label, config}` on every save, with
// `config` spread from the stored record. Testing `config !== undefined` here
// therefore switched the remote off on every rename, while the form's own copy
// promised it would not.
// THE FRONT DOOR FOR A REMOTE'S CHANNEL CAP, shared by POST and PATCH. `null`
// is "the default" and is never stored (makeRecord drops it). A kind with no
// channel pool refuses any non-null value: the field would do nothing there.
function checkMaxChannels(kind, raw) {
  if (raw === null) return { ok: true, value: null };
  if (!hasChannelPool(kind)) {
    return { ok: false, error: `kind '${kind}' has no channel pool, so maxChannels does not apply` };
  }
  const v = validateMaxChannels(raw);
  return v.ok ? v : { ok: false, error: v.error };
}

function sameConfig(a, b) {
  const canon = (o) => JSON.stringify(Object.fromEntries(
    Object.entries(o ?? {}).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))));
  return canon(a) === canon(b);
}

export async function projectsNaming(remoteId, { conductorUrl = process.env.CONDUCTOR_URL, fetchImpl = globalThis.fetch } = {}) {
  if (!conductorUrl) return [];
  try {
    // Bounded on both axes: Node's fetch has no default timeout, and this runs
    // inside a user's DELETE request. A conductor that stalls must not wedge it.
    const res = await fetchImpl(`${String(conductorUrl).replace(/\/+$/, '')}/api/settings/systems`,
      { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) return [];
    const json = JSON.parse(await readCapped(res) || '{}');
    const rows = Array.isArray(json?.systems) ? json.systems : [];
    const out = [];
    for (const row of rows) {
      for (const p of row.projects ?? []) {
        if (p?.remoteId === remoteId) out.push({ project: p.name, system: row.id });
      }
    }
    return out;
  } catch { return []; }
}

// Exported under a test-facing alias so the abort-signal wiring can be pinned
// without standing up a DELETE round trip.
export { projectsNaming as projectsNamingForTest };

export function createApi(deps = {}) {
  const r = express.Router();
  r.use(express.json({ limit: '256kb' }));

  // Any HTTP response counts as alive.
  r.get('/health', (_req, res) => res.json({ ok: true, kinds: REGISTERED_KINDS }));

  r.get('/registration', (_req, res) => res.json(registrationState()));

  // THE AGENT LISTENER, for the page's status line: where it listens, whether
  // it runs (or why not), and the agents it refused for a remote id no card
  // has. Never a secret.
  r.get('/agent/broker', async (_req, res, next) => {
    try { res.json(await brokerStatus()); }
    catch (e) { next(e); }
  });

  // THE ONLY RETRY, and it is user-driven. No timer, no backoff loop, no
  // restart-on-failure.
  r.post('/registration/retry', async (_req, res, next) => {
    try { res.json(await runRegistration(deps.registration ?? {})); }
    catch (e) { next(e); }
  });

  // The card UI's forms come from the KINDS themselves, so a field cannot drift
  // from what `validateConfig` accepts (tests/kindmeta.test.mjs).
  // `mirrorDefaults` rides along on both catalog routes so the Advanced group's
  // prefill comes from src/mirror.mjs's ONE list rather than a second copy in
  // the frontend. Not on /health: a liveness probe has no use for it.
  r.get('/kinds', (_req, res) => res.json({ kinds: kindDescriptors(), mirrorDefaults: DEFAULT_MIRROR }));

  r.get('/remotes', async (_req, res, next) => {
    try {
      const remotes = await remoteCards();
      res.json({ remotes, kinds: kindDescriptors(), mirrorDefaults: DEFAULT_MIRROR });
    } catch (e) { next(e); }
  });

  r.post('/remotes', async (req, res, next) => {
    try {
      const { remoteId, kind, label, config, mirror, maxChannels } = req.body ?? {};
      if (!isValidRemoteId(remoteId)) {
        return res.status(400).json({ error: `remoteId must match ^[a-z0-9][a-z0-9._-]{0,63}$ (got ${JSON.stringify(remoteId)})` });
      }
      if (!isKnownKind(kind) || !REGISTERED_KINDS.includes(kind)) {
        return res.status(400).json({ error: `kind must be one of ${REGISTERED_KINDS.join(', ')}` });
      }
      const existing = await readRemote(remoteId);
      if (existing.ok) return res.status(409).json({ error: `remote '${remoteId}' already exists` });

      // The kind owns its own config shape; the store never inspects it.
      // A `null` secret is "none": drop it so the kind sees the field absent.
      let v;
      try { v = createTransport(kind).validateConfig(mergeSecrets(kind, config, null)); }
      catch (e) { return res.status(400).json({ error: e.message }); }
      if (!v.ok) return res.status(400).json({ error: v.error });

      // THE STORE'S FRONT DOOR IS THE ONLY VALIDATOR of a mirror advertisement:
      // the backend is the only writer, and refusing here is a 400 in the
      // operator's form instead of cc's MIRROR_ADVERTISEMENT_INVALID (502) at
      // session start. Before any write, like the config guard above.
      //
      // An ABSENT `mirror` takes the kind's default (`mirrorsByDefault`); an
      // explicit `null` is the operator's "advertise nothing" and stays off.
      // Registration is the only place "no choice" is knowable, so PATCH never
      // defaults. The default is validated too: `validateMirror` builds a fresh
      // exclude array, so the frozen constant is never what gets stored.
      const m = validateMirror(mirror === undefined && mirrorsByDefault(kind) ? DEFAULT_MIRROR : mirror);
      if (!m.ok) return res.status(400).json({ error: m.error });

      // Absent or null is the default and stores no key. Before any write.
      const cap = checkMaxChannels(kind, maxChannels ?? null);
      if (!cap.ok) return res.status(400).json({ error: cap.error });

      // SWITCHED OFF ON CREATION. An ssh remote genuinely has no master until
      // `connect` runs, so a default-on gate would claim a state nobody
      // established — and the operator's next action is to connect it anyway.
      const record = makeRecord({
        remoteId, kind, label, config: v.config, enabled: false, mirror: m.mirror, maxChannels: cap.value,
        baseline: unknownBaseline(),
      });
      await writeRemote(record);
      res.status(201).json({ remote: publicRecord(record) });
    } catch (e) { next(e); }
  });

  // Everything except `remoteId`, which is NEVER renamed once created: it is
  // the whole hand-off contract to a cc project's Remote field
  // (.wiki/gotchas/remote-catalog.md).
  r.patch('/remotes/:id', async (req, res, next) => {
    try {
      const cur = await readRemote(req.params.id);
      if (!cur.ok) return res.status(cur.reason === 'absent' ? 404 : 409).json({ error: cur.message });
      const { label, config, mirror, maxChannels } = req.body ?? {};
      const record = cur.record;
      let nextConfig = record.config;
      let baseline = record.baseline;
      // CARRIED THROUGH EXPLICITLY. makeRecord rebuilds the record from a field
      // list, so a field left off here is silently dropped — which for the gate
      // would mean every rename switched the remote off.
      let enabled = record.enabled;
      // CARRIED THROUGH EXPLICITLY for the same reason, and DELIBERATELY
      // OUTSIDE the `config` branch below: a mirror change names the SAME
      // target, so it must not reset the gate or the baseline the way a changed
      // config does. The form has no dirty-tracking and PATCHes `mirror` on
      // every save that renders its mirror half, so treating it as a target
      // change would switch the remote off on every edit. An omitted `mirror`
      // keeps what is stored — a stored `null` is never re-defaulted.
      let mirrorField = record.mirror ?? null;
      if (mirror !== undefined) {
        const m = validateMirror(mirror);
        if (!m.ok) return res.status(400).json({ error: m.error });
        mirrorField = m.mirror;
      }
      // THE CHANNEL CAP, CARRIED THROUGH EXPLICITLY and OUTSIDE the `config`
      // branch for the mirror's reasons: a performance knob on the SAME target
      // resets neither the gate nor the baseline. Absent keeps what is stored
      // (even a hand-edited value); `null` removes the key.
      let maxChannelsField = record.maxChannels;
      if (maxChannels !== undefined) {
        const cap = checkMaxChannels(record.kind, maxChannels);
        if (!cap.ok) return res.status(400).json({ error: cap.error });
        maxChannelsField = cap.value;
      }
      if (config !== undefined) {
        // BEFORE validation, so `sameConfig` sees a kept secret as unchanged and a
        // new one as a change (which resets the gate).
        // A stored kind no transport answers to (a hand-written record) is the
        // same one refusal `cardFor` shows, never a TypeError on null.
        const transport = createTransport(record.kind);
        if (!transport) return res.status(409).json({ error: unknownKindMessage(record.kind) });
        let v;
        try { v = transport.validateConfig(mergeSecrets(record.kind, config, record.config)); }
        catch (e) { return res.status(400).json({ error: e.message }); }
        if (!v.ok) return res.status(400).json({ error: v.error });
        nextConfig = v.config;
        // A config that really CHANGED may point at a different target
        // entirely, so the old verdict is not about this remote any more — and
        // neither is the gate. For ssh this is not merely cautious:
        // `controlPathFor` keys on (user, host, port, credential), so editing `host` yields a
        // DIFFERENT socket, the old master is irrelevant, and a carried-over
        // "enabled" would be factually stale.
        //
        // A config re-sent UNCHANGED resets nothing — see `sameConfig`.
        if (!sameConfig(v.config, record.config)) {
          baseline = unknownBaseline();
          enabled = false;
        }
      }
      const updated = makeRecord({
        remoteId: record.remoteId,
        kind: record.kind,
        label: label === undefined ? record.label : label,
        config: nextConfig,
        enabled,
        mirror: mirrorField,
        maxChannels: maxChannelsField,
        baseline,
        createdAt: record.createdAt,
      });
      await writeRemote(updated);
      res.json({ remote: publicRecord(updated) });
    } catch (e) { next(e); }
  });

  r.delete('/remotes/:id', async (req, res, next) => {
    try {
      const id = req.params.id;
      // A remoteId is a hand-off contract to every project that names it, and
      // cc's enumeration lists configured ids, not the projects that name
      // them — so deleting one silently strands those projects.
      const referencing = await projectsNaming(id, deps.registration ?? {});
      const gone = await deleteRemote(id);
      if (!gone) return res.status(404).json({ error: `no remote '${id}'` });
      res.json({
        deleted: id,
        ...(referencing.length > 0
          ? { warning: `${referencing.length} cc project(s) still name remote '${id}': ${referencing.map(p => p.project).join(', ')}`, referencing }
          : {}),
      });
    } catch (e) { next(e); }
  });

  // ── THE OPERATOR GATE ──────────────────────────────────────────────
  //
  // THE TWO ROUTES ARE DELIBERATELY ASYMMETRIC, because enabling and disabling
  // carry different risks. Enabling claims a capability, so it is proven first
  // and written second; disabling withdraws permission, so it is written first
  // and must not be blockable by a transport that cannot tidy up.

  // Shared preamble: read the record, or answer the same way PATCH does.
  const forGate = async (req, res) => {
    const cur = await readRemote(req.params.id);
    if (!cur.ok) {
      res.status(cur.reason === 'absent' ? 404 : 409).json({ error: cur.message });
      return null;
    }
    return cur.record;
  };

  r.post('/remotes/:id/connect', async (req, res, next) => {
    try {
      const record = await forGate(req, res);
      if (!record) return;
      const transport = createTransport(record.kind);
      // Nothing to connect through: refused, and the gate stays off.
      if (!transport) return res.status(409).json({ error: unknownKindMessage(record.kind) });

      // THE KIND'S SEAM FIRST, THE GATE SECOND. On a throw the gate stays OFF:
      // "enabled" must never mean "enabled but we could not". For `ssh` this
      // opens the ControlMaster and proves it; for `docker` it is a documented
      // no-op pass, because every `docker exec` is a fresh client.
      try { await transport.connect(record.config ?? {}); }
      catch (e) {
        return res.status(502).json({
          error: e instanceof Error ? e.message : String(e),
          // The card comes back too, so the UI can show the failure AGAINST the
          // card rather than as a detached alert.
          remote: await cardFor({ ok: true, record }),
        });
      }

      const updated = { ...record, enabled: true, updatedAt: new Date().toISOString() };
      await writeRemote(updated);
      // A REAL RE-PROBE, not a claim: an ssh connect that OPENED a master
      // changes the control socket's inode, which moves the fingerprint, which
      // re-probes the baseline — all inside this response. On the idempotent
      // path (a master was already live) the inode does not move, and the
      // baseline correctly re-probes nothing: no connection changed.
      res.json({ remote: await cardFor({ ok: true, record: updated }) });
    } catch (e) { next(e); }
  });

  r.post('/remotes/:id/disconnect', async (req, res, next) => {
    try {
      const record = await forGate(req, res);
      if (!record) return;

      // THE GATE FIRST. Disabling is a safety action — the operator is
      // withdrawing permission — so a transport that cannot close its channel
      // is a WARNING on an otherwise-successful disable, never a failure that
      // leaves the remote enabled.
      const updated = { ...record, enabled: false, updatedAt: new Date().toISOString() };
      await writeRemote(updated);

      // An unknown kind has no channel to close: the gate is still off, and the
      // warning says why nothing else happened.
      let warning;
      const transport = createTransport(record.kind);
      if (!transport) warning = unknownKindMessage(record.kind);
      else {
        try { await transport.disconnect(record.config ?? {}); }
        catch (e) { warning = e instanceof Error ? e.message : String(e); }
      }

      res.json({
        remote: await cardFor({ ok: true, record: updated }),
        ...(warning ? { warning } : {}),
      });
    } catch (e) { next(e); }
  });

  // THE MCP SURFACE, read-only. No try/catch: `handle` turns every tool-level
  // failure into a 200 body, and the router tail below answers express's own
  // body-parser refusals.
  r.post('/mcp', async (req, res) => {
    const { status, body } = await handle(req.body);
    res.status(status).json(body);
  });

  // THE ROUTER TAIL. Without it express answers its own HTML error page, and
  // the client's `api()` — which reads `{error}` off every response — throws a
  // JSON parse error and shows the user nothing about what went wrong. It
  // catches express's own body-parser refusals (malformed JSON, a body past the
  // 256kb limit) as well as anything `next(e)` hands it.
  //
  // THE RULE: every 5xx is logged. A 5xx whose error is NOT marked
  // `expose: true` is our own fault with an internal message (a TypeError, a
  // stack overflow), so the client reads a generic `Internal error`. Every
  // other error answers its own message: a 4xx is a refusal meant for the
  // client (body-parser's malformed JSON, its 413), and an exposed 5xx was
  // written for the operator (`operatorError`, e.g. a malformed
  // CODE_SYSTEM_SSH naming its expected shape).
  // eslint-disable-next-line no-unused-vars
  r.use((err, _req, res, _next) => {
    const status = Number(err?.status ?? err?.statusCode) || 500;
    const message = err instanceof Error ? err.message : String(err);
    if (status >= 500) {
      (deps.log ?? console.error)(`api: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      if (err?.expose !== true) return res.status(status).json({ error: 'Internal error' });
    }
    res.status(status).json({ error: message });
  });

  return r;
}
