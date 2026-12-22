// PINS the backend REST surface card 2026-0005 renders: remote CRUD with the
// kind owning its own config validation, that `remoteId` is never renamed, and
// that deleting a remote WARNS about the cc projects still naming it — which is
// the concrete discharge of .wiki/gotchas/remote-catalog.md, since cc's
// enumeration lists configured ids, not the projects that name them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { DEFAULT_MIRROR } from '../src/mirror.mjs';
import { SCHEMA, readRemote } from '../src/store.mjs';
import { CHANNEL_CAP } from '../src/launcher/channel.mjs';
import { createTransport } from '../src/launcher/kinds/index.mjs';
import { operatorError } from '../src/launcher/kinds/config.mjs';
import { dockerOverrideArgv } from '../src/launcher/kinds/dockerCli.mjs';
import { sshCliArgv } from '../src/launcher/kinds/ssh.mjs';
import { Launcher, fakeConductor, record, stubDockerCli, stubSshCli, withApi, writeRecord } from './helpers.mjs';

// What a GNU coreutils target answers the baseline probe, so a stub-driven
// probe lands on a definite verdict rather than an incidental one.
const GNU_OUT = ['OK\treadDir', 'OK\trealpath', 'OK\tstat', 'OK\tbase64', 'OK\tshell', ''].join('\n');

// Read a stored record straight off disk — the API's answer and what it
// actually persisted are different claims, and the gate tests need both.
async function stored(store, id) {
  const { promises: fs } = await import('node:fs');
  const path = await import('node:path');
  return JSON.parse(await fs.readFile(path.join(store.dir, 'remotes', `${id}.json`), 'utf8'));
}

test('health answers, which is all the conductor asks of it', async (t) => {
  const { call } = await withApi(t);
  const res = await call('GET', '/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.kinds, ['docker', 'ssh', 'agent']);
});

test('a remote is created, listed, edited and deleted', async (t) => {
  const { call } = await withApi(t);
  assert.deepEqual((await call('GET', '/remotes')).body.remotes, []);

  const made = await call('POST', '/remotes', {
    remoteId: 'app-ctr', kind: 'docker', label: 'App container', config: { container: 'app' },
  });
  assert.equal(made.status, 201);
  assert.equal(made.body.remote.schema, SCHEMA);
  assert.equal(made.body.remote.baseline.state, 'unknown', 'nothing is claimed before a probe');

  const listed = await call('GET', '/remotes');
  assert.equal(listed.body.remotes.length, 1);
  assert.equal(listed.body.remotes[0].remoteId, 'app-ctr');
  assert.equal(listed.body.remotes[0].reachability.connected, false,
    'no docker daemon is reachable through this suite\'s CODE_SYSTEM_DOCKER, and the card says so');
  assert.equal(listed.body.remotes[0].reachability.fingerprint, null,
    'an unreachable target caches no baseline verdict');
  assert.match(listed.body.remotes[0].reachability.detail, /CODE_SYSTEM_DOCKER/,
    'and names the seam an operator would fix it with');

  const edited = await call('PATCH', '/remotes/app-ctr', { label: 'Renamed', config: { container: 'other' } });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.remote.label, 'Renamed');
  assert.equal(edited.body.remote.config.container, 'other');
  assert.equal(edited.body.remote.remoteId, 'app-ctr', 'the id is never renamed');
  assert.equal(edited.body.remote.createdAt, made.body.remote.createdAt, 'createdAt survives an edit');
  assert.equal(edited.body.remote.baseline.state, 'unknown',
    'a changed config may point at a different target, so the old verdict is dropped');

  assert.equal((await call('DELETE', '/remotes/app-ctr')).status, 200);
  assert.equal((await call('DELETE', '/remotes/app-ctr')).status, 404);
});

test('a bad remoteId, an unknown kind and a bad config are each refused 400', async (t) => {
  const { call } = await withApi(t);
  const bad = await call('POST', '/remotes', { remoteId: '../escape', kind: 'docker', config: { container: 'x' } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /remoteId/);

  assert.equal((await call('POST', '/remotes', { remoteId: 'a', kind: 'host', config: {} })).status, 400,
    'host is not a registerable kind');
  assert.equal((await call('POST', '/remotes', { remoteId: 'a', kind: 'nonsense', config: {} })).status, 400);

  // The KIND owns its config shape — the store never inspects it.
  const noContainer = await call('POST', '/remotes', { remoteId: 'a', kind: 'docker', config: {} });
  assert.equal(noContainer.status, 400);
  assert.match(noContainer.body.error, /container/);
});

test('creating the same remoteId twice is 409, and editing an absent one is 404', async (t) => {
  const { call } = await withApi(t);
  await call('POST', '/remotes', { remoteId: 'a', kind: 'ssh', config: { host: 'box' } });
  assert.equal((await call('POST', '/remotes', { remoteId: 'a', kind: 'ssh', config: { host: 'box2' } })).status, 409);
  assert.equal((await call('PATCH', '/remotes/ghost', { label: 'x' })).status, 404);
});

test('deleting a remote a cc project still names WARNS, naming the projects', async (t) => {
  const cc = await fakeConductor(() => ({
    status: 200,
    body: {
      systems: [
        { id: 'docker', projects: [{ name: 'web', remoteId: 'app-ctr' }, { name: 'other', remoteId: 'else' }] },
        { id: 'ssh', projects: [{ name: 'api', remoteId: 'app-ctr' }] },
      ],
    },
  }));
  t.after(() => cc.close());
  const { call } = await withApi(t, { registration: { conductorUrl: cc.url } });
  await call('POST', '/remotes', { remoteId: 'app-ctr', kind: 'docker', config: { container: 'app' } });

  const res = await call('DELETE', '/remotes/app-ctr');
  assert.equal(res.status, 200);
  assert.match(res.body.warning, /app-ctr/);
  assert.deepEqual(res.body.referencing.map(p => p.project).sort(), ['api', 'web']);
  assert.equal(res.body.referencing.some(p => p.project === 'other'), false,
    'a project naming a DIFFERENT remote is not a reference to this one');
});

test('a record the readers cannot understand is SURFACED, not hidden from the list', async (t) => {
  const { call, store } = await withApi(t);
  const { promises: fs } = await import('node:fs');
  const path = await import('node:path');
  await fs.mkdir(path.join(store.dir, 'remotes'), { recursive: true });
  await fs.writeFile(path.join(store.dir, 'remotes', 'future.json'), JSON.stringify({ schema: SCHEMA + 1, remoteId: 'future' }));

  const listed = await call('GET', '/remotes');
  assert.equal(listed.body.remotes.length, 1);
  assert.equal(listed.body.remotes[0].remoteId, 'future');
  assert.equal(listed.body.remotes[0].broken.reason, 'schema',
    'a shorter list than the user configured would be the wrong answer');
});

test('registration state is served, and the retry route is the only retry', async (t) => {
  const cc = await fakeConductor((req) => (req.method === 'GET'
    ? { status: 200, body: { systems: [] } }
    : { status: 400, body: 'placement refused' }));
  t.after(() => cc.close());
  const { call } = await withApi(t, { registration: { conductorUrl: cc.url } });

  assert.equal((await call('GET', '/registration')).body.state, 'pending',
    're-derived at every start, never persisted');
  const retried = await call('POST', '/registration/retry');
  assert.equal(retried.body.state, 'blocked');
  assert.equal(retried.body.rows[0].message, 'placement refused', "cc's own words");
  assert.equal((await call('GET', '/registration')).body.state, 'blocked', 'and the state is remembered');
});

test('the API refuses an option-shaped config rather than storing it', async (t) => {
  const { call } = await withApi(t);
  const bad = await call('POST', '/remotes', {
    remoteId: 'evil', kind: 'docker', config: { container: '-v /:/host' },
  });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /must not start with/);
  assert.deepEqual((await call('GET', '/remotes')).body.remotes, [], 'nothing was written');

  // And an edit cannot smuggle one in later.
  await call('POST', '/remotes', { remoteId: 'ok', kind: 'ssh', config: { host: 'box' } });
  const patched = await call('PATCH', '/remotes/ok', { config: { host: '-oProxyCommand=evil' } });
  assert.equal(patched.status, 400);
  const still = (await call('GET', '/remotes')).body.remotes[0];
  assert.equal(still.config.host, 'box', 'the stored value is unchanged');
});

// ── THE OPERATOR GATE, backend side ──────────────────────────────────
//
// Two states live on a card and they disagree routinely: the GATE
// (`record.enabled`, what the operator set, the only thing that decides whether
// an operation runs) and the PROBE (`reachability`, re-asked on every GET and
// never gated). These tests are about the gate; the probe's own rules stay
// where they were. See .wiki/gotchas/gate-versus-probe.md.

// PINS: a new remote starts SWITCHED OFF. An ssh remote genuinely has no master
// until `connect` runs, so a default-on gate would claim a state nobody
// established — and the refusal a disabled remote gives names the fix.
test('a newly created remote is switched OFF', async (t) => {
  const { call, store } = await withApi(t);
  const made = await call('POST', '/remotes', {
    remoteId: 'app-ctr', kind: 'docker', config: { container: 'app' },
  });
  assert.equal(made.status, 201);
  assert.equal(made.body.remote.enabled, false);
  assert.equal((await stored(store, 'app-ctr')).enabled, false, 'and that is what was persisted');
});

// PINS: `connect` moves the gate AND drives the kind's own seam, and the card
// it answers with is a REAL RE-PROBE rather than a claim. A successful ssh
// connect changes the control socket's inode, which moves the fingerprint,
// which re-probes the baseline — all inside the action's own response.
test('connect opens the ssh master, sets the gate, and answers a freshly probed card', async (t) => {
  // A COLD START (`master: true`, nothing live yet): against a master that
  // already answers, `connect` is idempotent and starts nothing at all.
  const stub = await stubSshCli(t, { master: true, execStdout: GNU_OUT });
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_SSH: JSON.stringify(stub.cli) });
  await call('POST', '/remotes', { remoteId: 'box', kind: 'ssh', config: { host: 'box', user: 'me' } });

  const res = await call('POST', '/remotes/box/connect');
  assert.equal(res.status, 200);
  assert.equal(res.body.remote.enabled, true);
  assert.equal((await stored(store, 'box')).enabled, true, 'the gate is persisted, not just reported');
  assert.equal(res.body.remote.reachability.connected, true,
    'the response carries a probe, not an assumption');

  const argv = await stub.argv();
  assert.ok(argv.includes('-N'), 'a dedicated master was started');
  assert.ok(argv.lastIndexOf('check') > argv.indexOf('-N'),
    'and PROVEN with `-O check` afterwards, rather than trusting exit 0');
  assert.ok(argv.indexOf('check') < argv.indexOf('-N'),
    'and PRE-CHECKED before it, which is what makes a second Connect free');
});

// PINS ATTACH-ONLY AT ITS SHARPEST POINT: the one situation in which a provider
// that was NOT attach-only would start the container. Connecting a docker
// remote whose container is stopped SUCCEEDS — the gate is an operator setting,
// not a claim about the target — and the only docker invocation the whole route
// makes is the card's own read-only `inspect`.
test('connecting a docker remote whose container is STOPPED never starts it', async (t) => {
  const stub = await stubDockerCli(t, { stdout: 'false img 2026-09-01T00:00:00Z\n' });
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_DOCKER: JSON.stringify(stub.cli) });
  await call('POST', '/remotes', { remoteId: 'app-ctr', kind: 'docker', config: { container: 'app' } });

  const res = await call('POST', '/remotes/app-ctr/connect');
  assert.equal(res.status, 200, 'the gate is the operator\'s setting, not a claim about the target');
  assert.equal((await stored(store, 'app-ctr')).enabled, true);
  // The card still tells the truth about the container.
  assert.equal(res.body.remote.reachability.connected, false);
  assert.match(res.body.remote.reachability.detail, /not running/);

  const argv = await stub.argv();
  assert.deepEqual(argv.filter(a => ['start', 'stop', 'run', 'rm', 'create', 'restart'].includes(a)), [],
    'code-system never starts a container, and assertAttachOnly makes that unwritable');
  assert.deepEqual(argv.filter(a => a === 'inspect').length, 1, 'exactly one read-only inspect, for the card');
  assert.equal(argv.includes('exec'), false, 'and an unreachable target is not probed');
});

// PINS: "enabled" must never mean "enabled but we could not". The kind's
// `connect` runs FIRST and the gate is written only if it succeeded — the
// reverse order would leave a remote reporting itself usable while every
// operation against it failed at the transport.
test('a connect the transport refuses leaves the gate OFF, carrying ssh\'s own words', async (t) => {
  const stub = await stubSshCli(t, {
    master: true, connectExit: 255, connectStderr: 'Permission denied (publickey).\n',
  });
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_SSH: JSON.stringify(stub.cli) });
  await call('POST', '/remotes', { remoteId: 'box', kind: 'ssh', config: { host: 'box' } });

  const res = await call('POST', '/remotes/box/connect');
  assert.equal(res.status, 502);
  assert.match(res.body.error, /Permission denied \(publickey\)/, "the transport's own line, not a paraphrase");
  assert.equal((await stored(store, 'box')).enabled, false, 'the gate did NOT move');
  // The card still comes back, so the UI can show the failure against the card
  // rather than as a detached alert.
  assert.equal(res.body.remote.remoteId, 'box');
});

// PINS: DISABLING CANNOT BE BLOCKED. It is a safety action — the operator is
// withdrawing permission — so a transport that cannot close its channel is a
// WARNING on an otherwise-successful disable, never a failure that leaves the
// remote enabled. The gate is written FIRST for exactly this reason.
test('a disconnect the transport refuses still switches the remote off, with a warning', async (t) => {
  const stub = await stubSshCli(t, {
    socket: true, execStdout: GNU_OUT,
    exitExit: 255, exitStderr: 'something went wrong closing the master\n',
  });
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_SSH: JSON.stringify(stub.cli) });
  await call('POST', '/remotes', { remoteId: 'box', kind: 'ssh', config: { host: 'box' } });
  await call('POST', '/remotes/box/connect');

  const res = await call('POST', '/remotes/box/disconnect');
  assert.equal(res.status, 200, 'withdrawing permission must not be blockable');
  assert.equal((await stored(store, 'box')).enabled, false);
  assert.equal(res.body.remote.enabled, false);
  assert.match(res.body.warning, /something went wrong closing the master/,
    'and the operator is told the channel is still open');
});

// PINS: a DISABLED remote is never probed. The baseline probe is a round trip
// INTO the target, and it bypasses the launcher's gate entirely because it runs
// in the backend — so the gate has to be part of its condition, or a switched-
// off remote would still be executed against on every card render.
test('a disabled remote is never probed, however reachable it is', async (t) => {
  const stub = await stubDockerCli(t, { stdout: 'true img 2026-09-01T00:00:00Z\n', execStdout: GNU_OUT });
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_DOCKER: JSON.stringify(stub.cli) });
  await call('POST', '/remotes', { remoteId: 'app-ctr', kind: 'docker', config: { container: 'app' } });

  const listed = await call('GET', '/remotes');
  const card = listed.body.remotes[0];
  assert.equal(card.enabled, false);
  // The PROBE is NOT gated — this is how a disabled card still shows reality.
  assert.equal(card.reachability.connected, true, 'reachability still tells the truth');
  assert.notEqual(card.reachability.fingerprint, null, 'and the fingerprint moved');
  // But the round trip into the target did not happen.
  assert.equal(card.baseline.state, 'unknown');
  assert.equal((await stored(store, 'app-ctr')).baseline.state, 'unknown');
  assert.equal((await stub.argv()).includes('exec'), false,
    'no command was run against a remote the operator has switched off');

  // The control: enable it, and the very same setup DOES probe.
  await call('POST', '/remotes/app-ctr/connect');
  assert.equal((await stored(store, 'app-ctr')).baseline.state, 'ok');
  assert.equal((await stub.argv()).includes('exec'), true);
});

// PINS: a CONFIG edit resets the gate, a LABEL edit preserves it — by exactly
// the argument the route already makes for resetting `baseline`. For ssh it is
// not merely cautious: `controlPathFor` keys on (user, host), so editing `host`
// yields a DIFFERENT socket, the old master is irrelevant, and a carried-over
// "enabled" would be factually stale.
test('a config edit switches the remote off; a label-only edit does not', async (t) => {
  const stub = await stubSshCli(t, { socket: true, execStdout: GNU_OUT });
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_SSH: JSON.stringify(stub.cli) });
  await call('POST', '/remotes', { remoteId: 'box', kind: 'ssh', config: { host: 'box' } });
  await call('POST', '/remotes/box/connect');
  assert.equal((await stored(store, 'box')).enabled, true);

  // THE SHAPE THE UI ACTUALLY SENDS. The card's edit form has no
  // dirty-tracking (`submitRequest` in frontend/src/lib/cardState.mjs): it
  // always PATCHes `{label, config}`, with `config` spread from the stored
  // record. A test that omits `config` exercises a request no
  // client emits — which is exactly how the label-only path shipped broken.
  const relabelled = await call('PATCH', '/remotes/box', {
    label: 'The box', config: { host: 'box' },
  });
  assert.equal(relabelled.body.remote.enabled, true, 'a rename points at the same target');
  assert.equal((await stored(store, 'box')).enabled, true);
  assert.equal(relabelled.body.remote.baseline.state, 'ok',
    'and the tooling verdict is about the same target, so it survives too');

  // The API's own shape — `config` omitted entirely — must behave the same.
  const omitted = await call('PATCH', '/remotes/box', { label: 'The box again' });
  assert.equal((await stored(store, 'box')).enabled, true);
  assert.equal(omitted.body.remote.label, 'The box again');

  const reconfigured = await call('PATCH', '/remotes/box', { config: { host: 'other-box' } });
  assert.equal(reconfigured.body.remote.enabled, false,
    'a changed config may point at a different target entirely');
  assert.equal((await stored(store, 'box')).enabled, false);
  assert.equal(reconfigured.body.remote.baseline.state, 'unknown', 'and the old verdict goes with it');
});

// PINS THE OUT-OF-BAND CASE FOR DOCKER, which had no coverage: a container
// stopped behind the plugin's back reads as not running on the next refresh, in
// the SAME server process, with nothing restarted and the gate untouched. This
// is the docker half of what tests/ssh-live.test.mjs pins for ssh.
test('a container stopped out of band shows on the next refresh, gate untouched', async (t) => {
  const stub = await stubDockerCli(t, {
    answers: { stdout: 'true img 2026-09-01T00:00:00Z\n', exitCode: 0 },
    execStdout: GNU_OUT,
  });
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_DOCKER: JSON.stringify(stub.cli) });
  await call('POST', '/remotes', { remoteId: 'app-ctr', kind: 'docker', config: { container: 'app' } });
  await call('POST', '/remotes/app-ctr/connect');
  assert.equal((await call('GET', '/remotes')).body.remotes[0].reachability.connected, true);

  // `docker stop`, by somebody else.
  await stub.setAnswer({ stdout: 'false img 2026-09-01T00:00:00Z\n', exitCode: 0 });

  const after = (await call('GET', '/remotes')).body.remotes[0];
  assert.equal(after.reachability.connected, false, 'the probe re-asked — nothing was cached');
  assert.match(after.reachability.detail, /not running/);
  assert.equal(after.enabled, true, 'and the operator gate did not move on its own');
  assert.equal((await stored(store, 'app-ctr')).enabled, true);
});

// PINS THE SAME FOR SSH, and the distinction that matters most in the UI: a
// master dropped out of band leaves the remote ENABLED. Commands still run,
// unmultiplexed — losing the master is losing multiplexing, not losing
// capability, and the card must not say otherwise.
test('an ssh master dropped out of band shows on the next refresh, gate untouched', async (t) => {
  const stub = await stubSshCli(t, {
    socket: true, execStdout: GNU_OUT,
    answers: { stderr: 'Master running (pid=4242)\n', exitCode: 0 },
  });
  const { call } = await withApi(t, {}, { CODE_SYSTEM_SSH: JSON.stringify(stub.cli) });
  await call('POST', '/remotes', { remoteId: 'box', kind: 'ssh', config: { host: 'box' } });
  await call('POST', '/remotes/box/connect');
  assert.equal((await call('GET', '/remotes')).body.remotes[0].reachability.connected, true);

  // `ssh -O exit`, by somebody else. The measured wording for a dead socket.
  await stub.setAnswer({
    stderr: 'Control socket connect(/tmp/x): No such file or directory\n',
    exitCode: 255,
  });

  const after = (await call('GET', '/remotes')).body.remotes[0];
  assert.equal(after.reachability.connected, false);
  assert.equal(after.enabled, true,
    'a dropped master is NOT a withdrawn permission — commands still run, unmultiplexed');
});

// PINS: an edit takes effect on the NEXT operation, with no restart — the same
// no-cache property the launcher relies on, asserted from the backend side.
test('an edited config is what the next probe actually addresses', async (t) => {
  const stub = await stubDockerCli(t, { stdout: 'true img 2026-09-01T00:00:00Z\n', execStdout: GNU_OUT });
  const { call } = await withApi(t, {}, { CODE_SYSTEM_DOCKER: JSON.stringify(stub.cli) });
  await call('POST', '/remotes', { remoteId: 'app-ctr', kind: 'docker', config: { container: 'first' } });
  await call('GET', '/remotes');
  assert.ok((await stub.argv()).includes('first'));

  await call('PATCH', '/remotes/app-ctr', { config: { container: 'second' } });
  await call('GET', '/remotes');
  assert.ok((await stub.argv()).includes('second'), 'the SAME server addressed the new container');
});

// PINS the two routes' edge answers, which mirror PATCH's: an absent record is
// 404, and a record the readers cannot understand is 409 carrying the store's
// own message rather than a generic failure.
test('connect and disconnect answer 404 for an absent remote and 409 for an unreadable one', async (t) => {
  const { call, store } = await withApi(t);
  const { promises: fs } = await import('node:fs');
  const path = await import('node:path');

  for (const route of ['connect', 'disconnect']) {
    assert.equal((await call('POST', `/remotes/ghost/${route}`)).status, 404);
  }
  await fs.mkdir(path.join(store.dir, 'remotes'), { recursive: true });
  await fs.writeFile(path.join(store.dir, 'remotes', 'broken.json'), '{not json');
  for (const route of ['connect', 'disconnect']) {
    const res = await call('POST', `/remotes/broken/${route}`);
    assert.equal(res.status, 409);
    assert.match(res.body.error, /not valid JSON/, "the store's own message");
  }
});

// PINS: the kind descriptors are SERVED, so the card UI's form comes from the
// kinds themselves rather than a copy in the frontend.
test('GET /kinds serves one descriptor per registered kind, with its form', async (t) => {
  const { call } = await withApi(t);
  const res = await call('GET', '/kinds');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.kinds.map(k => k.kind), ['docker', 'ssh', 'agent']);
  for (const k of res.body.kinds) {
    assert.ok(k.label, 'a human label');
    assert.ok(Array.isArray(k.configFields) && k.configFields.length > 0);
    for (const f of k.configFields) assert.ok(f.name && f.label);
  }
  // THE `advanced` FLAG IS SERVED, and only on the fields that want it: it is
  // the frontend's whole routing signal for the card's Advanced group, and a
  // descriptor projection that dropped it would silently move a field back into
  // the connection block where nothing in a browser-free test looks.
  const docker = res.body.kinds.find(k => k.kind === 'docker');
  const byName = Object.fromEntries(docker.configFields.map(f => [f.name, f]));
  assert.equal(byName.user.advanced, true, 'docker `user` is rendered in Advanced');
  assert.equal('advanced' in byName.container, false, 'and `container` is a connection field');
  const ssh = res.body.kinds.find(k => k.kind === 'ssh');
  assert.deepEqual(ssh.configFields.filter(f => f.advanced === true).map(f => f.name), ['port', 'password', 'identityFile']);
  assert.equal(ssh.mirrorByDefault, true, 'ssh registers mirrored, like docker');
  assert.equal(docker.mirrorByDefault, true);
  // GET /health keeps its PLAIN kind list: the conductor's liveness probe has
  // no use for descriptors.
  assert.deepEqual((await call('GET', '/health')).body.kinds, ['docker', 'ssh', 'agent']);
});

// PINS: an unexpected failure answers JSON, not express's HTML page. The
// client's `api()` reads `{error}` off every response; an HTML body makes it
// throw a JSON parse error and show the user nothing about what went wrong.
// Driven through express's own body parser, which is a REACHABLE path — a
// proxy, a bug or an oversized config all reach it.
test('an unexpected error answers JSON, never express\'s HTML page', async (t) => {
  const { raw } = await withApi(t);

  // PINS THAT A CLIENT REFUSAL CARRIES ITS OWN DIAGNOSTIC through the tail —
  // body-parser's own words for what was wrong with the request — never the
  // generic body reserved for an internal 5xx.
  for (const [label, body, status, says] of [
    ['a malformed body', '{not json', 400, /JSON/],
    ['an oversized body', JSON.stringify({ remoteId: 'a', kind: 'docker', config: { container: 'x'.repeat(300 * 1024) } }), 413, /too large/i],
  ]) {
    const res = await raw('/remotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    assert.equal(res.status, status, `${label}: refused`);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/, `${label}: content-type`);
    const parsed = await res.json();
    assert.equal(typeof parsed.error, 'string', `${label}: the client can read {error}`);
    assert.match(parsed.error, says, `${label}: its own diagnostic`);
    assert.notEqual(parsed.error, 'Internal error', `${label}: not the generic body`);
  }
});

// PINS THE PREDICATE FOR "a config change resets the gate": it is whether the
// VALUE changed, not whether the request carried a `config` key.
//
// The UI always sends `{label, config}` on an edit — there is no dirty-tracking
// — so a route testing `config !== undefined` reset the gate on every rename,
// while the form's own copy told the operator it would not. The product
// contradicted itself on the most ordinary action there is.
//
// Both arms here, because only the pair discriminates: an implementation that
// never resets passes the first and fails the second.
test('an identical config preserves the gate; one changed value resets it', async (t) => {
  const stub = await stubSshCli(t, { socket: true, execStdout: GNU_OUT });
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_SSH: JSON.stringify(stub.cli) });
  await call('POST', '/remotes', { remoteId: 'box', kind: 'ssh', config: { host: 'box', user: 'me' } });
  await call('POST', '/remotes/box/connect');
  assert.equal((await stored(store, 'box')).enabled, true);
  assert.equal((await stored(store, 'box')).baseline.state, 'ok');

  // ARM 1 — byte-identical config, re-sent. Nothing about the target changed.
  const same = await call('PATCH', '/remotes/box', {
    label: 'Renamed', config: { host: 'box', user: 'me' },
  });
  assert.equal(same.status, 200);
  assert.equal(same.body.remote.label, 'Renamed', 'the rename landed');
  assert.equal(same.body.remote.enabled, true, 'and the gate did NOT move');
  assert.equal((await stored(store, 'box')).enabled, true);
  assert.equal(same.body.remote.baseline.state, 'ok', 'nor did the tooling verdict');

  // Key ORDER is not a change either: `validateConfig` produces a canonical
  // shape, and a client is free to send the fields in any order.
  const reordered = await call('PATCH', '/remotes/box', { config: { user: 'me', host: 'box' } });
  assert.equal((await stored(store, 'box')).enabled, true, 'key order is not a config change');

  // ARM 2 — ONE value changed. This is a different target: for ssh
  // `controlPathFor` keys on (user, host), so the old master is not this
  // remote's, and a carried-over "enabled" would be factually stale.
  const changed = await call('PATCH', '/remotes/box', { config: { host: 'other-box', user: 'me' } });
  assert.equal(changed.body.remote.enabled, false, 'a changed target switches the remote off');
  assert.equal((await stored(store, 'box')).enabled, false);
  assert.equal(changed.body.remote.baseline.state, 'unknown', 'and drops the old verdict');
});

// PINS the other half of the same predicate: DROPPING an optional field is a
// change, and ADDING one is too. A shallow "same keys" check would miss both,
// and for ssh either one moves the ControlPath — so the gate must reset.
test('adding or dropping an optional config field is a config change', async (t) => {
  const stub = await stubSshCli(t, { socket: true, execStdout: GNU_OUT });
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_SSH: JSON.stringify(stub.cli) });

  await call('POST', '/remotes', { remoteId: 'box', kind: 'ssh', config: { host: 'box', user: 'me' } });
  await call('POST', '/remotes/box/connect');
  await call('PATCH', '/remotes/box', { config: { host: 'box' } });
  assert.equal((await stored(store, 'box')).enabled, false, 'dropping `user` is a different destination');

  await call('POST', '/remotes/box/connect');
  await call('PATCH', '/remotes/box', { config: { host: 'box', user: 'root' } });
  assert.equal((await stored(store, 'box')).enabled, false, 'adding `user` is too');
});

// ── the docker identity, backend side ────────────────────────────────
//
// `config.user` is KIND-OWNED CONFIG rendered in the card's Advanced group, not
// operator policy beside it like `mirror`. That placement is what these rows are
// about: it goes through the same one validator, and — unlike a mirror change —
// it DOES reset the gate.

// PINS the reset, and why it is required rather than merely cautious:
// `reachability`'s fingerprint is image + StartedAt and cannot vary with the
// identity, so `needsProbe` would never fire on an identity change. This reset
// is the ONLY thing that re-probes the tooling baseline as the new user — and
// that verdict genuinely is uid-dependent (`[ -x /bin/bash ]`, `find`, `stat`).
test('changing the identity resets the gate and the baseline, like any other config change', async (t) => {
  const stub = await stubDockerCli(t, { stdout: 'true img 2026-09-01T00:00:00Z\n', execStdout: GNU_OUT });
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_DOCKER: JSON.stringify(stub.cli) });
  await call('POST', '/remotes', { remoteId: 'box', kind: 'docker', config: { container: 'app' } });
  await call('POST', '/remotes/box/connect');
  assert.equal((await stored(store, 'box')).enabled, true);
  assert.equal((await stored(store, 'box')).baseline.state, 'ok');

  const changed = await call('PATCH', '/remotes/box', { config: { container: 'app', user: 'node' } });
  assert.equal(changed.status, 200);
  assert.deepEqual(changed.body.remote.config, { container: 'app', user: 'node' }, 'the identity landed');
  assert.equal(changed.body.remote.enabled, false, 'adding an identity switches the remote off');
  assert.equal(changed.body.remote.baseline.state, 'unknown', 'and drops the verdict probed as the old user');
  assert.equal((await stored(store, 'box')).enabled, false);

  // And so does CHANGING one, not only adding the first.
  await call('POST', '/remotes/box/connect');
  assert.equal((await stored(store, 'box')).enabled, true);
  await call('PATCH', '/remotes/box', { config: { container: 'app', user: '1000:1000' } });
  assert.equal((await stored(store, 'box')).enabled, false, 'a different identity is a different user');
  assert.equal((await stored(store, 'box')).baseline.state, 'unknown');
});

// PINS the other arm, which is what makes the first discriminating: the edit
// form has NO dirty-tracking and PATCHes `config` on every save, so an identity
// re-sent unchanged must not switch the remote off on an ordinary rename.
test('re-sending the same identity preserves the gate', async (t) => {
  const stub = await stubDockerCli(t, { stdout: 'true img 2026-09-01T00:00:00Z\n', execStdout: GNU_OUT });
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_DOCKER: JSON.stringify(stub.cli) });
  await call('POST', '/remotes', {
    remoteId: 'box', kind: 'docker', config: { container: 'app', user: 'node' },
  });
  await call('POST', '/remotes/box/connect');
  assert.equal((await stored(store, 'box')).enabled, true);

  const same = await call('PATCH', '/remotes/box', {
    label: 'Renamed', config: { user: 'node', container: 'app' },
  });
  assert.equal(same.body.remote.label, 'Renamed', 'the rename landed');
  assert.equal(same.body.remote.enabled, true, 'and the gate did NOT move — key order is not a change');
  assert.equal(same.body.remote.baseline.state, 'ok');
});

// PINS that the store's front door is the only validator of the identity, on
// BOTH write routes, and that a refusal writes nothing — the operator sees a 400
// in the card's banner rather than a remote whose every operation fails later.
test('a malformed identity is refused 400 on POST and PATCH, and writes nothing', async (t) => {
  const { call, store } = await withApi(t);

  const rejected = await call('POST', '/remotes', {
    remoteId: 'bad', kind: 'docker', config: { container: 'app', user: 'no such' },
  });
  assert.equal(rejected.status, 400);
  assert.match(rejected.body.error, /user/, 'the message names the field');
  assert.equal((await call('GET', '/remotes')).body.remotes.length, 0, 'and nothing was written');

  await call('POST', '/remotes', { remoteId: 'box', kind: 'docker', config: { container: 'app', user: 'node' } });
  const before = await stored(store, 'box');
  for (const user of ['no such', '$(id)', '-rm']) {
    const res = await call('PATCH', '/remotes/box', { label: 'x', config: { container: 'app', user } });
    assert.equal(res.status, 400, JSON.stringify(user));
  }
  assert.deepEqual(await stored(store, 'box'), before, 'the stored record is untouched, label included');
});

// ── the mirror advertisement, backend side ───────────────────────────
//
// `mirror` is KIND-AGNOSTIC OPERATOR POLICY sitting beside `enabled`, not part
// of the kind-owned `config`. That placement is what these tests are about: the
// store's front door is its only validator, and — unlike a config change — a
// mirror change names the SAME target, so it must not reset the gate.

const MIRROR = { root: '/', exclude: ['/proc', '/dev', '/sys'] };

// PINS THE DOCKER DEFAULT: a registration that OMITS `mirror` is the one place
// "the operator made no choice" is knowable, and for a kind whose KIND_META sets
// `mirrorByDefault` it stores DEFAULT_MIRROR — in the answer and on disk.
test('POST of a docker remote that omits mirror stores DEFAULT_MIRROR', async (t) => {
  const { call, store } = await withApi(t);
  const expected = { root: DEFAULT_MIRROR.root, exclude: [...DEFAULT_MIRROR.exclude] };
  const made = await call('POST', '/remotes', { remoteId: 'dflt', kind: 'docker', config: { container: 'a' } });
  assert.equal(made.status, 201);
  assert.deepEqual(made.body.remote.mirror, expected);
  assert.deepEqual((await stored(store, 'dflt')).mirror, expected, 'and it is what landed on disk');
});

// PINS: only an ABSENT `mirror` is defaulted. An explicit `null` is the
// operator's "advertise nothing", and it wins over the kind's default.
test('POST with mirror: null stores null (explicit off wins over the docker default)', async (t) => {
  const { call, store } = await withApi(t);
  const made = await call('POST', '/remotes', {
    remoteId: 'off', kind: 'docker', config: { container: 'a' }, mirror: null,
  });
  assert.equal(made.status, 201);
  assert.equal(made.body.remote.mirror, null);
  assert.equal((await stored(store, 'off')).mirror, null);
});

// PINS: an explicit advertisement is stored exactly as sent — the default never
// merges into it, neither a custom root nor a shortened exclude list.
test('POST with a custom root or custom excludes stores exactly that', async (t) => {
  const { call, store } = await withApi(t);
  const cases = [
    ['with', MIRROR],
    ['srv', { root: '/srv/app', exclude: [] }],
    ['proc', { root: '/', exclude: ['/proc'] }],
  ];
  for (const [remoteId, mirror] of cases) {
    const made = await call('POST', '/remotes', { remoteId, kind: 'docker', config: { container: 'a' }, mirror });
    assert.equal(made.status, 201);
    assert.deepEqual(made.body.remote.mirror, mirror);
    assert.deepEqual((await stored(store, remoteId)).mirror, mirror, `${remoteId}: what landed on disk`);
  }
});

// PINS THE ssh DEFAULT: ssh sets `mirrorByDefault` too, so an omitted `mirror`
// stores DEFAULT_MIRROR — in the answer and on disk.
test('POST of an ssh remote that omits mirror stores DEFAULT_MIRROR', async (t) => {
  const { call, store } = await withApi(t);
  const expected = { root: DEFAULT_MIRROR.root, exclude: [...DEFAULT_MIRROR.exclude] };
  const made = await call('POST', '/remotes', { remoteId: 'box', kind: 'ssh', config: { host: 'box' } });
  assert.equal(made.status, 201);
  assert.deepEqual(made.body.remote.mirror, expected);
  assert.deepEqual((await stored(store, 'box')).mirror, expected);
});

// PINS: an explicit `null` still wins over ssh's default.
test('POST of an ssh remote with mirror: null stores null', async (t) => {
  const { call, store } = await withApi(t);
  const made = await call('POST', '/remotes', { remoteId: 'box', kind: 'ssh', config: { host: 'box' }, mirror: null });
  assert.equal(made.status, 201);
  assert.equal(made.body.remote.mirror, null);
  assert.equal((await stored(store, 'box')).mirror, null);
});

// PINS NO RE-DEFAULTING OF EXISTING ssh REMOTES: a stored null survives a PATCH
// that omits `mirror`.
test('a PATCH that omits mirror keeps a stored null on ssh', async (t) => {
  const { call, store } = await withApi(t);
  await call('POST', '/remotes', { remoteId: 'box', kind: 'ssh', config: { host: 'box' }, mirror: null });
  const patched = await call('PATCH', '/remotes/box', { label: 'Renamed' });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.remote.mirror, null);
  assert.equal((await stored(store, 'box')).mirror, null);
});

// PINS REGISTRATION-ONLY: the default is never re-applied to a stored record. A
// docker remote registered with the box unticked keeps its `null` through a
// PATCH that omits `mirror`.
test('a PATCH that omits mirror never re-defaults a stored null on docker', async (t) => {
  const { call, store } = await withApi(t);
  await call('POST', '/remotes', { remoteId: 'app', kind: 'docker', config: { container: 'a' }, mirror: null });
  const patched = await call('PATCH', '/remotes/app', { label: 'Renamed' });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.remote.mirror, null);
  assert.equal((await stored(store, 'app')).mirror, null);
});

// PINS: an invalid advertisement is a 400 IN THE FORM, quoting the offending
// value — not cc's MIRROR_ADVERTISEMENT_INVALID (502) at session start — and
// nothing is written.
test('POST refuses an invalid mirror 400 and writes nothing', async (t) => {
  const { call } = await withApi(t);
  const bad = await call('POST', '/remotes', {
    remoteId: 'evil', kind: 'docker', config: { container: 'a' }, mirror: { root: '/a/../b' },
  });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /^mirror: /);
  assert.ok(bad.body.error.includes('"/a/../b"'), `the message quotes the value: ${bad.body.error}`);
  assert.deepEqual((await call('GET', '/remotes')).body.remotes, [], 'nothing was written');
});

test('PATCH refuses an invalid mirror 400 and leaves the stored record unchanged', async (t) => {
  const { call, store } = await withApi(t);
  await call('POST', '/remotes', {
    remoteId: 'app', kind: 'docker', config: { container: 'a' }, mirror: MIRROR,
  });
  const before = await stored(store, 'app');

  const bad = await call('PATCH', '/remotes/app', { mirror: { root: '/', exclude: ['/'] } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /covers the mirror root/);
  assert.deepEqual(await stored(store, 'app'), before, 'the record is byte-for-byte what it was');
});

// PINS THE WHOLE POINT OF KEEPING `mirror` OUT OF `config`: a config change may
// name a different target, so it resets the gate and the baseline; a mirror
// change names the SAME target, so it must not. The form promises exactly this.
test('a mirror-only PATCH leaves the gate and the baseline alone', async (t) => {
  const { call, store } = await withApi(t);
  await call('POST', '/remotes', { remoteId: 'app', kind: 'docker', config: { container: 'a' } });
  // Enable it and give it a real baseline verdict, so both have something to lose.
  await call('POST', '/remotes/app/connect');
  const probed = { ...(await stored(store, 'app')), baseline: { state: 'ok', fingerprint: 'f', missing: [], checkedAt: 'T' } };
  const { writeFile } = (await import('node:fs')).promises;
  const { join } = await import('node:path');
  await writeFile(join(store.dir, 'remotes', 'app.json'), JSON.stringify(probed, null, 2));

  const patched = await call('PATCH', '/remotes/app', { label: 'App', mirror: MIRROR });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.body.remote.mirror, MIRROR);
  assert.equal(patched.body.remote.enabled, true, 'the gate did not move');
  assert.equal(patched.body.remote.baseline.state, 'ok', 'and neither did the baseline verdict');
});

// PINS THE OTHER HALF: a CONFIG change still resets both, and carries the stored
// mirror through untouched while doing it.
test('a config change still resets the gate, and carries the stored mirror through', async (t) => {
  const { call, store } = await withApi(t);
  await call('POST', '/remotes', {
    remoteId: 'app', kind: 'docker', config: { container: 'a' }, mirror: MIRROR,
  });
  await call('POST', '/remotes/app/connect');
  assert.equal((await stored(store, 'app')).enabled, true);

  const patched = await call('PATCH', '/remotes/app', { config: { container: 'b' } });
  assert.equal(patched.body.remote.enabled, false, 'a different config may be a different target');
  assert.equal(patched.body.remote.baseline.state, 'unknown');
  assert.deepEqual(patched.body.remote.mirror, MIRROR, 'but the advertisement is not collateral');
});

// PINS THE makeRecord FIELD-LIST HAZARD: makeRecord rebuilds from a fixed list,
// so a field the PATCH handler does not carry through EXPLICITLY is silently
// dropped. The form itself omits `mirror` when it has no mirror half to render
// (before GET /api/remotes serves the defaults), and so may any other client;
// neither may erase what is stored.
test('a PATCH that omits mirror preserves the stored one', async (t) => {
  const { call, store } = await withApi(t);
  await call('POST', '/remotes', {
    remoteId: 'app', kind: 'docker', config: { container: 'a' }, mirror: MIRROR,
  });
  const patched = await call('PATCH', '/remotes/app', { label: 'Renamed' });
  assert.equal(patched.body.remote.label, 'Renamed');
  assert.deepEqual(patched.body.remote.mirror, MIRROR);
  assert.deepEqual((await stored(store, 'app')).mirror, MIRROR);
});

// PINS: the defaults the Advanced group prefills come from src/mirror.mjs over
// REST, so the frontend cannot grow a second copy of the list.
test('both catalog routes serve the mirror defaults, and cards carry the mirror', async (t) => {
  const { call } = await withApi(t);
  const expected = { root: DEFAULT_MIRROR.root, exclude: [...DEFAULT_MIRROR.exclude] };
  assert.deepEqual((await call('GET', '/kinds')).body.mirrorDefaults, expected);
  assert.deepEqual((await call('GET', '/remotes')).body.mirrorDefaults, expected);

  await call('POST', '/remotes', {
    remoteId: 'app', kind: 'docker', config: { container: 'a' }, mirror: MIRROR,
  });
  assert.deepEqual((await call('GET', '/remotes')).body.remotes[0].mirror, MIRROR,
    'the card carries it, so the edit form can pre-fill from the list response');
});

// ── secret config fields (an ssh password) ───────────────────────────

const SECRET = 'hunter2 secret';
const noSecret = (body) => assert.equal(JSON.stringify(body).includes('hunter2'), false,
  `the password leaked into ${JSON.stringify(body).slice(0, 200)}`);

// PINS that the password reaches NO API response — POST, GET, PATCH, connect
// and the connect-502 card — while the store file keeps it at mode 0600 in a
// 0700 directory, and every response says a secret is stored instead.
test('an ssh password is stored but never returned, and the store file is private', async (t) => {
  const stub = await stubSshCli(t, { master: true, execStdout: GNU_OUT });
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_SSH: JSON.stringify(stub.cli) });
  const made = await call('POST', '/remotes', {
    remoteId: 'box', kind: 'ssh', config: { host: '10.0.0.5', user: 'dev', password: SECRET },
  });
  assert.equal(made.status, 201);
  noSecret(made.body);
  assert.deepEqual(made.body.remote.storedSecrets, ['password']);
  assert.equal(made.body.remote.config.password, undefined);
  assert.equal((await stored(store, 'box')).config.password, SECRET);

  const { promises: fs } = await import('node:fs');
  const path = await import('node:path');
  assert.equal((await fs.stat(path.join(store.dir, 'remotes', 'box.json'))).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.join(store.dir, 'remotes'))).mode & 0o777, 0o700);

  const listed = await call('GET', '/remotes');
  noSecret(listed.body);
  assert.deepEqual(listed.body.remotes[0].storedSecrets, ['password']);
  noSecret(await call('PATCH', '/remotes/box', { label: 'x' }));
  const connected = await call('POST', '/remotes/box/connect');
  assert.equal(connected.status, 200);
  noSecret(connected.body);
  noSecret(await call('POST', '/remotes/box/disconnect'));

  const refused = await stubSshCli(t, { master: true, connectExit: 255, connectStderr: 'denied\\n' });
  process.env.CODE_SYSTEM_SSH = JSON.stringify(refused.cli);
  const bad = await call('POST', '/remotes/box/connect');
  assert.equal(bad.status, 502);
  noSecret(bad.body);
  assert.deepEqual(bad.body.remote.storedSecrets, ['password']);
});

// PINS the PATCH rule for a secret — omitted keeps, a new value replaces and
// resets the gate, null clears, '' is refused — and that a kept secret is NOT
// a config change (the form re-sends the config on every save).
test('PATCH: an omitted password is kept, a new one resets the gate, null clears, empty is refused', async (t) => {
  const stub = await stubSshCli(t, { master: true, execStdout: GNU_OUT });
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_SSH: JSON.stringify(stub.cli) });
  await call('POST', '/remotes', { remoteId: 'box', kind: 'ssh', config: { host: '10.0.0.5', user: 'dev', password: SECRET } });
  await call('POST', '/remotes/box/connect');
  assert.equal((await stored(store, 'box')).enabled, true);

  const kept = await call('PATCH', '/remotes/box', { config: { host: '10.0.0.5', user: 'dev' } });
  assert.equal(kept.status, 200);
  assert.equal((await stored(store, 'box')).config.password, SECRET, 'omitted keeps the stored password');
  assert.equal((await stored(store, 'box')).enabled, true, 'and a kept secret does not reset the gate');

  const empty = await call('PATCH', '/remotes/box', { config: { host: '10.0.0.5', password: '' } });
  assert.equal(empty.status, 400);
  assert.match(empty.body.error, /omit it to keep|null to clear/);
  assert.equal((await stored(store, 'box')).config.password, SECRET);

  const changed = await call('PATCH', '/remotes/box', { config: { host: '10.0.0.5', user: 'dev', password: 'other' } });
  assert.equal(changed.status, 200);
  assert.equal((await stored(store, 'box')).config.password, 'other');
  assert.equal((await stored(store, 'box')).enabled, false, 'a new password may be a different login: the gate resets');

  const cleared = await call('PATCH', '/remotes/box', { config: { host: '10.0.0.5', user: 'dev', password: null } });
  assert.equal(cleared.status, 200);
  assert.equal(Object.hasOwn((await stored(store, 'box')).config, 'password'), false);
  assert.deepEqual(cleared.body.remote.storedSecrets, []);

  // Both credentials together are refused, so switching to a key needs the clear.
  await call('PATCH', '/remotes/box', { config: { host: '10.0.0.5', user: 'dev', password: SECRET } });
  const both = await call('PATCH', '/remotes/box', { config: { host: '10.0.0.5', identityFile: '/k/id' } });
  assert.equal(both.status, 400);
  assert.match(both.body.error, /not both/);
  const swapped = await call('PATCH', '/remotes/box', { config: { host: '10.0.0.5', identityFile: '/k/id', password: null } });
  assert.equal(swapped.status, 200);
});

// PINS that a null secret on POST means "none", and that docker (no secret
// fields) is untouched by the redaction.
test('POST treats a null password as absent, and a docker card has no storedSecrets', async (t) => {
  const { call } = await withApi(t);
  const a = await call('POST', '/remotes', { remoteId: 'a', kind: 'ssh', config: { host: 'h', password: null } });
  assert.equal(a.status, 201);
  assert.deepEqual(a.body.remote.storedSecrets, []);
  const d = await call('POST', '/remotes', { remoteId: 'd', kind: 'docker', config: { container: 'c' } });
  assert.deepEqual(d.body.remote.storedSecrets, []);
});

// PINS that an empty-string password on POST is refused 400 (via mergeSecrets)
// and nothing is written — only null means "none".
test('POST refuses an empty-string password and writes nothing', async (t) => {
  const { call, store } = await withApi(t);
  const res = await call('POST', '/remotes', { remoteId: 'e', kind: 'ssh', config: { host: 'h', password: '' } });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /omit it to keep|null to clear/);
  assert.equal((await call('GET', '/remotes')).body.remotes.length, 0);
  const { promises: fs } = await import('node:fs');
  const path = await import('node:path');
  const files = await fs.readdir(path.join(store.dir, 'remotes')).catch(e => (e.code === 'ENOENT' ? [] : Promise.reject(e)));
  assert.deepEqual(files, [], 'no record file was written');
});

// PINS that a corrupt record containing a password never echoes the parser's
// message (Node quotes a snippet of the file) through GET, PATCH or connect.
test('a corrupt record holding a password does not leak it through any error body', async (t) => {
  const { call, store } = await withApi(t);
  const { promises: fs } = await import('node:fs');
  const path = await import('node:path');
  await fs.mkdir(path.join(store.dir, 'remotes'), { recursive: true });
  // An unquoted value right beside the password: Node's `Unexpected token`
  // message quotes a snippet of the file around it.
  await fs.writeFile(path.join(store.dir, 'remotes', 'bad.json'),
    '{"remoteId":"bad","config":{"host":"h","password":hunter2 secret}}');
  const bodies = [
    await call('GET', '/remotes'),
    await call('PATCH', '/remotes/bad', { label: 'x' }),
    await call('POST', '/remotes/bad/connect'),
  ];
  for (const b of bodies) assert.equal(JSON.stringify(b.body).includes('hunter2'), false, JSON.stringify(b.body));
  assert.match(JSON.stringify(bodies[0].body), /not valid JSON/, 'the card still says what is wrong');
});

// ── ssh port ─────────────────────────────────────────────────────────

// PINS that a form's digit-string port is stored as a NUMBER, and that a bad one
// is a 400 with the exact wording, on POST and PATCH, with nothing written.
test('an ssh port is stored as a number; a bad one is a 400 and writes nothing', async (t) => {
  const { call, store } = await withApi(t);
  const made = await call('POST', '/remotes', { remoteId: 'box', kind: 'ssh', config: { host: 'box', port: '2222' } });
  assert.equal(made.status, 201);
  assert.strictEqual((await stored(store, 'box')).config.port, 2222);

  const bad = await call('POST', '/remotes', { remoteId: 'bad', kind: 'ssh', config: { host: 'box', port: 'abc' } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /ssh config: 'port' must be a whole number from 1 to 65535 \(got "abc"\)/);
  assert.deepEqual((await call('GET', '/remotes')).body.remotes.map(r => r.remoteId), ['box'], 'nothing was created');

  const patched = await call('PATCH', '/remotes/box', { config: { host: 'box', port: 'abc' } });
  assert.equal(patched.status, 400);
  assert.match(patched.body.error, /'port' must be a whole number/);
  assert.strictEqual((await stored(store, 'box')).config.port, 2222, 'the stored port is untouched');
});

// PINS the port as part of the "did the target change" predicate: changing it or
// removing it resets the gate and baseline; re-sending the stored value — even as
// the string a form sends — does not.
test('changing or removing an ssh port resets the gate; re-sending it does not', async (t) => {
  const stub = await stubSshCli(t, { socket: true, execStdout: GNU_OUT });
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_SSH: JSON.stringify(stub.cli) });
  await call('POST', '/remotes', { remoteId: 'box', kind: 'ssh', config: { host: 'box', port: 2222 } });
  const enable = async () => {
    await call('POST', '/remotes/box/connect');
    assert.equal((await stored(store, 'box')).enabled, true);
    assert.equal((await stored(store, 'box')).baseline.state, 'ok');
  };
  await enable();

  const same = await call('PATCH', '/remotes/box', { config: { host: 'box', port: '2222' } });
  assert.equal(same.body.remote.enabled, true, 'the same port as a string is not a change');
  assert.equal(same.body.remote.baseline.state, 'ok');

  const changed = await call('PATCH', '/remotes/box', { config: { host: 'box', port: '2223' } });
  assert.equal(changed.body.remote.enabled, false);
  assert.equal(changed.body.remote.baseline.state, 'unknown');
  assert.strictEqual((await stored(store, 'box')).config.port, 2223);

  await enable();
  const removed = await call('PATCH', '/remotes/box', { config: { host: 'box' } });
  assert.equal(removed.body.remote.enabled, false, 'dropping the port is a change');
  assert.equal(removed.body.remote.baseline.state, 'unknown');
  assert.equal('port' in (await stored(store, 'box')).config, false);
});

// ── a stored kind named like an Object.prototype member ──────────────

const PROTO_KINDS = ['constructor', '__proto__', 'hasOwnProperty', 'valueOf', 'toString'];

// PINS THAT A KIND IS LOOKED UP AS AN OWN PROPERTY. A record's `kind` is
// whatever its file says, and a plain object inherits these names: `constructor`
// built a truthy non-transport (so the client read `transport.reachability is
// not a function`) and `__proto__` threw out of `cardFor`, failing the whole
// list. Each must be an unknown kind instead, and degrade one card.
test('createTransport resolves own kinds only: an inherited name is null', () => {
  for (const kind of PROTO_KINDS) assert.equal(createTransport(kind), null, kind);
  assert.notEqual(createTransport('docker'), null);
});

test('a stored prototype-named kind degrades to its own card, never a 500 or an internal TypeError', async (t) => {
  const { call, store } = await withApi(t);
  await writeRecord(store.dir, record('healthy', { kind: 'docker', config: { container: 'c' }, enabled: false }));
  for (const [i, kind] of PROTO_KINDS.entries()) await writeRecord(store.dir, record(`odd-${i}`, { kind }));

  const res = await call('GET', '/remotes');
  assert.equal(res.status, 200);
  const byId = new Map(res.body.remotes.map(r => [r.remoteId, r]));
  assert.equal(byId.get('healthy').kind, 'docker', 'the healthy remote is listed');
  assert.equal(byId.get('healthy').broken, undefined);
  for (const [i, kind] of PROTO_KINDS.entries()) {
    const card = byId.get(`odd-${i}`);
    assert.ok(card, `${kind}: listed`);
    assert.deepEqual(card.reachability, { connected: false, detail: `unknown kind '${kind}'`, fingerprint: null }, kind);
  }
  assert.doesNotMatch(JSON.stringify(res.body), /is not a function|TypeError|Cannot read/,
    'no internal error text reaches the client');

  const mcp = await call('POST', '/mcp', { tool: 'list_remotes', arguments: {} });
  assert.equal(mcp.status, 200);
  assert.equal(mcp.body.error, undefined, 'the MCP listing still answers');
  for (const i of PROTO_KINDS.keys()) assert.ok(mcp.body.text.includes(`odd-${i}`), `odd-${i} is listed`);
  assert.doesNotMatch(mcp.body.text, /is not a function|TypeError|Cannot read/);
});

const INTERNAL = /is not a function|TypeError|Cannot read|null \(reading|Maximum call stack|RangeError/;

// PINS that EVERY route turning a stored kind into a transport refuses an
// unknown or prototype-named kind with the one `unknown kind '<k>'` message —
// never a TypeError on a null transport. Disconnect still switches the gate
// off (disabling must not be blockable) and names the kind in its warning;
// connect is refused and the gate stays off; a config PATCH is refused and
// nothing is written.
test('connect, disconnect and a config PATCH on an unknown kind answer unknown kind, never an internal error', async (t) => {
  const { call, store } = await withApi(t);
  const { promises: fs } = await import('node:fs');
  const path = await import('node:path');
  for (const kind of [...PROTO_KINDS, 'telnet']) {
    const id = `k-${PROTO_KINDS.indexOf(kind) + 1}`;
    const file = path.join(store.dir, 'remotes', `${id}.json`);
    const msg = `unknown kind '${kind}'`;

    // A gate-OFF record, so a connect that wrote anything would visibly flip it.
    await writeRecord(store.dir, record(id, { kind, enabled: false, config: { host: 'h' } }));
    const untouched = await fs.readFile(file, 'utf8');
    const refused = await call('POST', `/remotes/${id}/connect`);
    assert.deepEqual([refused.status, refused.body], [409, { error: msg }], `${kind}: connect`);
    assert.equal(await fs.readFile(file, 'utf8'), untouched, `${kind}: a refused connect writes nothing`);

    await writeRecord(store.dir, record(id, { kind, enabled: true, config: { host: 'h' } }));
    const off = await call('POST', `/remotes/${id}/disconnect`);
    assert.equal(off.status, 200, `${kind}: disconnect`);
    assert.equal(off.body.warning, msg, `${kind}: disconnect warning`);
    assert.equal(off.body.remote.enabled, false, `${kind}: the gate is off`);

    const beforePatch = await fs.readFile(file, 'utf8');
    const patch = await call('PATCH', `/remotes/${id}`, { label: 'x', config: { host: 'other' } });
    assert.deepEqual([patch.status, patch.body], [409, { error: msg }], `${kind}: config PATCH`);
    assert.equal(await fs.readFile(file, 'utf8'), beforePatch, `${kind}: the refused PATCH wrote nothing`);

    for (const body of [refused.body, off.body, patch.body]) assert.doesNotMatch(JSON.stringify(body), INTERNAL, kind);
  }
});

// PINS THE ROUTER TAIL'S 500: an error the API did not mean is logged, and the
// client reads `Internal error`, not the error's own (internal) message.
test('an unexpected 500 sends Internal error and logs the cause', async (t) => {
  const logged = [];
  const { call, store } = await withApi(t, { log: m => logged.push(m) });
  const { promises: fs } = await import('node:fs');
  const path = await import('node:path');
  // A store whose records directory is a FILE: listing it fails with ENOTDIR,
  // an error the route hands to the tail.
  await fs.writeFile(path.join(store.dir, 'remotes'), 'not a directory');
  const res = await call('GET', '/remotes');
  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: 'Internal error' });
  assert.ok(logged.some(m => m.includes('ENOTDIR')), 'the cause is logged');
  assert.doesNotMatch(JSON.stringify(res.body), /ENOTDIR|remotes/);
});

// PINS THE OTHER HALF OF THE TAIL'S RULE: an error written for the operator
// (`operatorError`, marked `expose: true`) survives a 5xx verbatim. A malformed
// CODE_SYSTEM_SSH / CODE_SYSTEM_DOCKER names the variable, its expected shape and
// the value, and is the only thing that tells the operator how to fix it — on
// every route that builds that kind's transport.
test('a malformed CLI override reaches the client verbatim, on every route that builds the transport', async (t) => {
  for (const [env, kind, config, argv] of [
    ['CODE_SYSTEM_SSH', 'ssh', { host: 'h' }, sshCliArgv],
    ['CODE_SYSTEM_DOCKER', 'docker', { container: 'c' }, dockerOverrideArgv],
  ]) {
    await t.test(env, async (t2) => {
      const logged = [];
      const { call, store } = await withApi(t2, { log: m => logged.push(m) }, { [env]: 'not-json' });
      await writeRecord(store.dir, record('r', { kind, config, enabled: true }));
      let thrown;
      try { argv({ [env]: 'not-json' }); } catch (e) { thrown = e; }
      assert.equal(thrown.expose, true, 'the throw site marks it for the operator');
      for (const [m, u] of [['GET', '/remotes'], ['POST', '/remotes/r/connect'], ['POST', '/remotes/r/disconnect']]) {
        const res = await call(m, u);
        assert.equal(res.status, 500, `${m} ${u}`);
        assert.deepEqual(res.body, { error: thrown.message }, `${m} ${u}: verbatim`);
        assert.match(res.body.error, new RegExp(`^${env} is not valid JSON\\. It must be a JSON array of non-empty strings`));
        assert.ok(res.body.error.endsWith('Got "not-json"'), `${m} ${u}: names the value`);
      }
      assert.ok(logged.length >= 3, 'every 5xx is still logged');
    });
  }
});

test('operatorError marks an Error for the operator, and nothing else is marked', () => {
  const e = operatorError('fix X');
  assert.ok(e instanceof Error);
  assert.equal(e.message, 'fix X');
  assert.equal(e.expose, true);
  assert.equal(new Error('internal').expose, undefined);
});

// A record file whose `config` nests `levels` objects deep, as TEXT (it cannot
// be built with JSON.stringify).
const deepRecordText = (remoteId, levels) => {
  const head = JSON.stringify(record(remoteId, { kind: 'docker' })).slice(0, -1).replace(/,"config":\{\}/, '');
  return `${head},"config":${'{"k":'.repeat(levels)}"leaf"${'}'.repeat(levels)}}`;
};

// PINS "one record costs at most one card" for a record too deep to
// re-serialise (measured: 5 000 levels made GET /api/remotes a 500 for the
// whole listing): it is one broken card, reason too-deep, on REST and MCP alike.
test('a record nested too deep is one broken card on REST and MCP, not a failed listing', async (t) => {
  const { call, store } = await withApi(t);
  await writeRecord(store.dir, record('healthy', { kind: 'docker', config: { container: 'c' }, enabled: false }));
  const { promises: fs } = await import('node:fs');
  const path = await import('node:path');
  await fs.writeFile(path.join(store.dir, 'remotes', 'huge.json'), deepRecordText('huge', 5000));

  const res = await call('GET', '/remotes');
  assert.equal(res.status, 200);
  const huge = res.body.remotes.find(r => r.remoteId === 'huge');
  assert.equal(huge.broken.reason, 'too-deep');
  assert.equal(res.body.remotes.find(r => r.remoteId === 'healthy').broken, undefined);
  assert.doesNotMatch(JSON.stringify(res.body), INTERNAL);

  assert.equal((await call('POST', '/remotes/huge/connect')).status, 409);
  const mcp = await call('POST', '/mcp', { tool: 'list_remotes', arguments: {} });
  assert.equal(mcp.status, 200);
  assert.match(mcp.body.text, /not readable\s+huge/);
  assert.match(mcp.body.text, /healthy/);
});

// PINS THAT A SERVED RECORD'S remoteId IS THE ID IT IS ADDRESSED BY (measured:
// evil.json carrying "remoteId":"off-up" served a second off-up card whose
// Delete removed the real one). The impostor is one broken card under its OWN
// name; the real remote is listed once; acting on the impostor never reaches it.
test('a record whose remoteId disagrees with its filename is a broken card under its own name', async (t) => {
  const { call, store } = await withApi(t);
  const real = await writeRecord(store.dir, record('off-up', { kind: 'docker', config: { container: 'c' }, enabled: false }));
  const { promises: fs } = await import('node:fs');
  const path = await import('node:path');
  await fs.writeFile(path.join(store.dir, 'remotes', 'evil.json'), JSON.stringify(real));

  const res = await call('GET', '/remotes');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.remotes.map(r => [r.remoteId, r.broken?.reason]), [['evil', 'id-mismatch'], ['off-up', undefined]]);
  assert.equal(res.body.remotes.filter(r => r.remoteId === 'off-up').length, 1, 'the real remote is listed once');

  const mcp = await call('POST', '/mcp', { tool: 'list_remotes', arguments: {} });
  const lines = mcp.body.text.split('\n').filter(Boolean);
  assert.equal(lines.filter(l => l.includes('off-up')).length, 1, 'one MCP line for the real remote');
  assert.match(lines.find(l => l.includes('evil')), /not readable\s+evil/, 'the impostor is a not-readable line under its own name');

  for (const [method, url] of [['POST', '/remotes/evil/connect'], ['POST', '/remotes/evil/disconnect'], ['PATCH', '/remotes/evil']]) {
    assert.equal((await call(method, url, method === 'PATCH' ? { label: 'x' } : undefined)).status, 409, `${method} ${url}`);
  }
  assert.equal((await call('DELETE', '/remotes/evil')).status, 200);
  const after = await call('GET', '/remotes');
  assert.deepEqual(after.body.remotes.map(r => [r.remoteId, r.broken?.reason, r.label]), [['off-up', undefined, 'off-up']],
    'deleting the impostor removed only evil.json');

});

// ── the agent kind's secret ──────────────────────────────────────────

const AGENT_SECRET = 'AgEnTsEcReT_-0123456789abcdefghijklmnopqrstu'.slice(0, 43);
const noAgentSecret = (body) => assert.equal(JSON.stringify(body).includes(AGENT_SECRET), false,
  `the agent secret leaked into ${JSON.stringify(body).slice(0, 200)}`);

// PINS that an agent remote's secret is the ssh password's kind of secret:
// stored (0600), never returned by POST, GET or PATCH, named in storedSecrets,
// and a card with no listener says so instead of failing.
test('an agent secret is stored but never returned', async (t) => {
  const { call, store } = await withApi(t);
  const made = await call('POST', '/remotes', { remoteId: 'ag', kind: 'agent', config: { secret: AGENT_SECRET } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  noAgentSecret(made.body);
  assert.deepEqual(made.body.remote.storedSecrets, ['secret']);
  assert.deepEqual(made.body.remote.config, {});
  assert.equal((await stored(store, 'ag')).config.secret, AGENT_SECRET);
  assert.equal((await stored(store, 'ag')).enabled, false, 'it starts switched off, like every remote');

  const listed = await call('GET', '/remotes');
  noAgentSecret(listed.body);
  const card = listed.body.remotes.find(r => r.remoteId === 'ag');
  assert.equal(card.reachability.connected, false);
  assert.match(card.reachability.detail, /listener not running/);
  noAgentSecret(await call('PATCH', '/remotes/ag', { label: 'renamed' }));
  noAgentSecret(await call('GET', '/agent/broker'));

  const bad = await call('POST', '/remotes', { remoteId: 'ag2', kind: 'agent', config: { secret: 'short' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.includes('short'), false, 'the refusal does not echo the value');
});

// PINS rotation as the API sees it: a new secret is a config change, so the
// gate and the baseline reset; a label-only edit (the form re-sends config
// without the secret) is not.
test('rotating an agent secret resets the gate and the baseline; a rename does not', async (t) => {
  const { call, store } = await withApi(t);
  await call('POST', '/remotes', { remoteId: 'ag', kind: 'agent', config: { secret: AGENT_SECRET } });
  const { writeRemote } = await import('../src/store.mjs');
  const rec = await stored(store, 'ag');
  await writeRemote({ ...rec, enabled: true, baseline: { state: 'ok', fingerprint: 'agent:ag:s1', missing: [], checkedAt: '2026-09-03T00:00:00.000Z' } });

  const renamed = await call('PATCH', '/remotes/ag', { label: 'x', config: {} });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal((await stored(store, 'ag')).enabled, true, 'a kept secret is no config change');
  assert.equal((await stored(store, 'ag')).config.secret, AGENT_SECRET);

  const NEW = 'N'.repeat(43);
  const rotated = await call('PATCH', '/remotes/ag', { config: { secret: NEW } });
  assert.equal(rotated.status, 200);
  noAgentSecret(rotated.body);
  assert.equal(JSON.stringify(rotated.body).includes(NEW), false);
  const after = await stored(store, 'ag');
  assert.equal(after.config.secret, NEW);
  assert.equal(after.enabled, false, 'a new secret switches the card off');
  assert.equal(after.baseline.state, 'unknown', 'and forgets the baseline verdict');
});

// ── the channel cap (`maxChannels`) ──────────────────────────────────

// PINS that both bounds are storable, on both kinds that have a channel pool,
// and that the card carries what was stored.
test('POST stores maxChannels at both bounds', async (t) => {
  const { call, store } = await withApi(t);
  const d = await call('POST', '/remotes', {
    remoteId: 'lo', kind: 'docker', config: { container: 'a' }, maxChannels: CHANNEL_CAP.min,
  });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  assert.equal(d.body.remote.maxChannels, CHANNEL_CAP.min, 'the card carries it');
  assert.equal((await stored(store, 'lo')).maxChannels, CHANNEL_CAP.min);

  const a = await call('POST', '/remotes', {
    remoteId: 'hi', kind: 'agent', config: { secret: AGENT_SECRET }, maxChannels: CHANNEL_CAP.max,
  });
  assert.equal(a.status, 201, JSON.stringify(a.body));
  assert.equal(a.body.remote.maxChannels, CHANNEL_CAP.max);
  assert.equal((await stored(store, 'hi')).maxChannels, CHANNEL_CAP.max);
});

// PINS the front door: just outside either bound, a fraction and a numeric
// STRING are each refused, quoting the value, before anything is written.
test('POST refuses maxChannels outside the bounds and writes nothing', async (t) => {
  const { call } = await withApi(t);
  for (const bad of [CHANNEL_CAP.min - 1, CHANNEL_CAP.max + 1, 2.5, '8']) {
    const res = await call('POST', '/remotes', {
      remoteId: 'app', kind: 'docker', config: { container: 'a' }, maxChannels: bad,
    });
    assert.equal(res.status, 400, `${JSON.stringify(bad)} is refused`);
    assert.ok(res.body.error.includes(JSON.stringify(bad)), `the error quotes the value: ${res.body.error}`);
    assert.equal((await readRemote('app')).reason, 'absent', 'and nothing was written');
  }
});

// PINS absent-means-default: no key is written, so "the default" has exactly
// one spelling on disk and no record ever needs migrating.
test('POST without maxChannels stores no key', async (t) => {
  const { call, store } = await withApi(t);
  assert.equal((await call('POST', '/remotes', { remoteId: 'a', kind: 'docker', config: { container: 'a' } })).status, 201);
  assert.equal(Object.hasOwn(await stored(store, 'a'), 'maxChannels'), false);
  assert.equal((await call('POST', '/remotes', {
    remoteId: 'b', kind: 'docker', config: { container: 'b' }, maxChannels: null,
  })).status, 201);
  assert.equal(Object.hasOwn(await stored(store, 'b'), 'maxChannels'), false, 'an explicit null stores no key either');
});

// PINS that a kind with no channel pool refuses the field rather than storing
// a value that would do nothing; `null` (the default) is harmless everywhere.
// Every registered kind has a pool, so the record is a hand-written one of an
// unknown kind.
test('PATCH maxChannels on a kind with no pool is refused by kind', async (t) => {
  const { call, store } = await withApi(t);
  await writeRecord(store.dir, record('s', { kind: 'telnet', config: { host: 'h' } }));
  const bad = await call('PATCH', '/remotes/s', { maxChannels: CHANNEL_CAP.default });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /'telnet' has no channel pool/);
  assert.equal(Object.hasOwn(await stored(store, 's'), 'maxChannels'), false);
  assert.equal((await call('PATCH', '/remotes/s', { maxChannels: null })).status, 200);
});

// PINS that an ssh remote takes a channel cap.
test('POST maxChannels on ssh is stored', async (t) => {
  const { call, store } = await withApi(t);
  const ok = await call('POST', '/remotes', {
    remoteId: 's', kind: 'ssh', config: { host: 'h' }, maxChannels: CHANNEL_CAP.max,
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal((await stored(store, 's')).maxChannels, CHANNEL_CAP.max);
});

// PINS the PATCH contract: the cap rides OUTSIDE `config`, so it resets
// neither the gate nor the baseline; an omitted key keeps it (makeRecord
// rebuilds from a field list); `null` clears it; a refusal writes nothing.
test('PATCH maxChannels keeps the gate and the baseline', async (t) => {
  const { call, store } = await withApi(t);
  await call('POST', '/remotes', { remoteId: 'app', kind: 'docker', config: { container: 'a' } });
  const { writeFile } = (await import('node:fs')).promises;
  const { join } = await import('node:path');
  const seeded = {
    ...(await stored(store, 'app')), enabled: true,
    baseline: { state: 'ok', fingerprint: 'f', missing: [], checkedAt: 'T' },
  };
  await writeFile(join(store.dir, 'remotes', 'app.json'), JSON.stringify(seeded, null, 2));

  const set = await call('PATCH', '/remotes/app', { maxChannels: CHANNEL_CAP.max });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  let rec = await stored(store, 'app');
  assert.equal(rec.maxChannels, CHANNEL_CAP.max);
  assert.equal(rec.enabled, true, 'the gate did not move');
  assert.deepEqual(rec.baseline, seeded.baseline, 'and neither did the baseline');

  assert.equal((await call('PATCH', '/remotes/app', { label: 'Renamed' })).status, 200);
  rec = await stored(store, 'app');
  assert.equal(rec.maxChannels, CHANNEL_CAP.max, 'a PATCH that omits it keeps it');

  const before = await stored(store, 'app');
  const bad = await call('PATCH', '/remotes/app', { maxChannels: CHANNEL_CAP.max + 1 });
  assert.equal(bad.status, 400);
  assert.deepEqual(await stored(store, 'app'), before, 'a refusal leaves the record byte-for-byte as it was');

  assert.equal((await call('PATCH', '/remotes/app', { maxChannels: null })).status, 200);
  rec = await stored(store, 'app');
  assert.equal(Object.hasOwn(rec, 'maxChannels'), false, 'null clears the key');
  assert.equal(rec.enabled, true, 'and clearing it moves no gate either');
});

// PINS that the form's bounds come from the ONE constant, served only for a
// kind that has a pool to cap.
test('GET /api/kinds serves channelCap for pool kinds', async (t) => {
  const { call } = await withApi(t);
  const kinds = Object.fromEntries((await call('GET', '/kinds')).body.kinds.map(k => [k.kind, k]));
  assert.deepEqual(kinds.docker.channelCap, CHANNEL_CAP);
  assert.deepEqual(kinds.agent.channelCap, CHANNEL_CAP);
  assert.deepEqual(kinds.ssh.channelCap, CHANNEL_CAP);
});

// ── a stored `/` on a Windows host, backend side ─────────────────────

// An ssh remote whose probe answers `uname` as the host line, connected.
async function connected(t, uname) {
  const stub = await stubSshCli(t, { master: true, execStdout: `${GNU_OUT}HOST\t${uname}\n` });
  const api = await withApi(t, {}, { CODE_SYSTEM_SSH: JSON.stringify(stub.cli) });
  await api.call('POST', '/remotes', { remoteId: 'box', kind: 'ssh', config: { host: 'box' } });
  const res = await api.call('POST', '/remotes/box/connect');
  return { ...api, card: res.body.remote };
}
const DEFAULT_STORED = { root: DEFAULT_MIRROR.root, exclude: [...DEFAULT_MIRROR.exclude] };

// Invariant: `mirrorWithheld` is said exactly of a Windows host with a stored `/`,
// on every card answer, and the stored mirror is never rewritten by saying it.
test('mirrorWithheld appears only for a stored / on a Windows host', async (t) => {
  const { call, store, card } = await connected(t, 'MINGW64_NT-10.0');
  assert.equal(card.baseline.windowsHost, true);
  assert.equal(card.mirrorWithheld, true, 'on the connect answer');
  // `mirror` as stored on every answer: the edit form re-sends what it was given.
  assert.deepEqual(card.mirror, DEFAULT_STORED, 'on the connect answer');
  const listed = (await call('GET', '/remotes')).body.remotes[0];
  assert.equal(listed.mirrorWithheld, true);
  assert.deepEqual(listed.mirror, DEFAULT_STORED, 'on GET');
  const relabelled = (await call('PATCH', '/remotes/box', { label: 'Renamed' })).body.remote;
  assert.equal(relabelled.mirrorWithheld, true);
  assert.deepEqual(relabelled.mirror, DEFAULT_STORED, 'on PATCH');
  assert.deepEqual((await stored(store, 'box')).mirror, DEFAULT_STORED);
  assert.equal(Object.hasOwn(await stored(store, 'box'), 'mirrorWithheld'), false, 'derived, never stored');

  for (const mirror of [{ root: '/c', exclude: [] }, null]) {
    const patched = await call('PATCH', '/remotes/box', { mirror });
    assert.equal(Object.hasOwn(patched.body.remote, 'mirrorWithheld'), false, JSON.stringify(mirror));
    assert.deepEqual((await stored(store, 'box')).mirror, mirror);
  }
  const back = await call('PATCH', '/remotes/box', { mirror: DEFAULT_STORED });
  assert.equal(back.body.remote.mirrorWithheld, true);
  assert.deepEqual(back.body.remote.mirror, DEFAULT_STORED);
});

// Invariant: the card applies the launcher's rule: a malformed `/` mirror is
// forwarded for cc to refuse, so it is not reported as withheld.
test('a malformed / mirror on a Windows host carries no mirrorWithheld', async (t) => {
  const { call, store } = await withApi(t);
  const mirror = { root: '/', exclude: 'x' };
  const baseline = { state: 'ok', fingerprint: 'f', missing: [], checkedAt: 'x', windowsHost: true };
  await writeRecord(store.dir, record('box', { kind: 'ssh', config: { host: 'box' }, enabled: false, mirror, baseline }));
  const [card] = (await call('GET', '/remotes')).body.remotes;
  assert.deepEqual(card.mirror, mirror);
  assert.equal(Object.hasOwn(card, 'mirrorWithheld'), false);
});

// Invariant: a Linux host is never marked, whatever it mirrors.
test('a Linux host with a stored / carries no mirrorWithheld', async (t) => {
  const { card } = await connected(t, 'Linux');
  assert.equal(card.baseline.windowsHost, false);
  assert.equal(Object.hasOwn(card, 'mirrorWithheld'), false);
});

// Invariant: the verdict lives and dies with the baseline: a label edit keeps it,
// a different host drops it.
test('a label edit keeps windowsHost and a changed host drops it', async (t) => {
  const { call } = await connected(t, 'MINGW64_NT-10.0');
  const relabelled = await call('PATCH', '/remotes/box', { label: 'Renamed' });
  assert.equal(relabelled.body.remote.baseline.windowsHost, true);
  assert.equal(relabelled.body.remote.mirrorWithheld, true);
  const moved = await call('PATCH', '/remotes/box', { config: { host: 'elsewhere' } });
  assert.equal(Object.hasOwn(moved.body.remote.baseline, 'windowsHost'), false);
  assert.equal(Object.hasOwn(moved.body.remote, 'mirrorWithheld'), false);
});

// ── a Windows host with no Git Bash ──────────────────────────────────

// Invariant: the operator reads one sentence everywhere: on the card after a real
// Connect, and from an exec and a read of a worker.
test('a missing Git Bash is said in the same words on the card, by an exec and by a read', async (t) => {
  const stub = await stubSshCli(t, { master: true });
  // cmd.exe answers whatever is not about the connection itself.
  const bin = path.join(stub.dir, 'ssh-cmd');
  await fs.writeFile(bin, [
    '#!/bin/sh',
    'for last in "$@"; do case "$last" in -O|-N|-V) exec ' + stub.cli.map(a => `'${a}'`).join(' ') + ' "$@" ;; esac; done',
    'case "$last" in',
    "  *'%LOCALAPPDATA%'*) printf 'code-system: Git Bash was not found\\r\\n' >&2 ;;",
    "  *) printf 'code-system: this login shell is cmd.exe\\r\\n' >&2 ;;",
    'esac; exit 125', '',
  ].join('\n'), { mode: 0o755 });
  const CODE_SYSTEM_SSH = JSON.stringify([bin]);
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_SSH });
  await call('POST', '/remotes', { remoteId: 'box', kind: 'ssh', config: { host: 'box' } });
  const { remote } = (await call('POST', '/remotes/box/connect')).body;
  assert.deepEqual([remote.enabled, remote.baseline.state, remote.baseline.loginShell], [true, 'unsupported', 'cmd']);
  const { detail } = remote.baseline.missing[0];
  assert.match(detail, /Git Bash was not found/);
  const l = new Launcher(['--kind', 'ssh'], { CODE_SYSTEM_STORE: store.dir, CODE_SYSTEM_SSH });
  t.after(() => l.kill());
  await l.hello();
  l.send({ type: 'exec', id: 'e', remoteId: 'box', cwd: '/', argv: ['true'] });
  l.send({ type: 'readFile', id: 'r', remoteId: 'box', path: '/x' });
  for (const id of ['e', 'r']) {
    const err = await l.waitFor(f => f.id === id);
    assert.deepEqual([err.type, err.code, err.message], ['error', 'EUNKNOWN', detail]);
  }
});
