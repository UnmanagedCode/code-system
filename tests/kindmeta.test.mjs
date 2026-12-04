// PINS THE KIND SEAM'S OBLIGATIONS, each of which exists so that adding a kind
// cannot ship something half-wired:
//
//  1. every registered kind implements `connect`/`disconnect`, because those are
//     the OPERATOR GATE's per-kind side effect and not a multiplexing feature —
//     a kind with nothing to open still has to say so;
//  2. every registered kind has a KIND_META, so the card UI can render a form
//     for it, and that form's fields cannot drift from what `validateConfig`
//     actually accepts;
//  3. that meta names the config field identifying the kind's TARGET, so a
//     surface listing remotes can say what each one points at.
//
// `KIND_META` is also the SINGLE SOURCE OF TRUTH for a kind's human label: the
// cc System row's label and the card's kind badge both read it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  REGISTERED_KINDS, createTransport, exposedConfig, hasChannelPool, identityFieldFor, kindDescriptors,
  mirrorsByDefault, withheldFieldsFor,
} from '../src/launcher/kinds/index.mjs';
import { stubDockerCli } from './helpers.mjs';

// A plausible value per descriptor field, so a form can be filled in from the
// descriptor alone. Never option-shaped — a leading `-` is refused by design.
const SAMPLE = {
  container: 'app', host: 'box', port: 2222, secret: 'A'.repeat(43), user: 'me', password: 'pw with spaces ', identityFile: '/home/me/.ssh/id_ed25519',
};
// A field a kind refuses to accept together with another one: the "full" config
// leaves the key out and a second pass swaps it in for its counterpart.
const EXCLUSIVE = { identityFile: 'password' };

// PINS: the gate's per-kind seam is REQUIRED, not optional. Before the gate,
// `connect`/`disconnect` were an ssh-only multiplexing detail and `docker` had
// neither. A kind missing them now means a Connect button that silently does
// nothing on one kind and works on another.
test('every registered kind implements connect and disconnect', () => {
  for (const kind of REGISTERED_KINDS) {
    const t = createTransport(kind);
    assert.equal(typeof t.connect, 'function', `${kind}.connect`);
    assert.equal(typeof t.disconnect, 'function', `${kind}.disconnect`);
  }
});

// PINS ATTACH-ONLY AT THE GATE, in its strongest available form. `docker
// connect` must be a PASS that only moves the gate — the counting stub records
// ZERO invocations, so this fails for `docker start` and equally for a `docker
// inspect` someone adds "just to check first". Anything else would also have to
// get past assertAttachOnly.
test('docker connect and disconnect invoke docker ZERO times', async (t) => {
  const stub = await stubDockerCli(t, { stdout: 'true img 2026-09-01T00:00:00Z\n' });
  const transport = createTransport('docker', {});
  // The stub is injected the way every other docker test does it, so this runs
  // the real factory rather than a hand-built object.
  const d = (await import('../src/launcher/kinds/docker.mjs')).createDockerTransport({ cli: stub.cli });

  await d.connect({ container: 'app' });
  await d.disconnect({ container: 'app' });

  assert.deepEqual(await stub.argv(), [],
    'connecting a docker remote must not start, stop, or even inspect a container');
  assert.equal(typeof transport.connect, 'function');
});

// PINS: `connect` answers an object the route can carry, and `disconnect`
// resolves rather than throwing — the backend's disconnect route must never be
// blockable, and a kind that threw "nothing to close" would block it.
test('docker connect resolves with a detail object, and disconnect never throws', async (t) => {
  const stub = await stubDockerCli(t);
  const d = (await import('../src/launcher/kinds/docker.mjs')).createDockerTransport({ cli: stub.cli });
  const res = await d.connect({ container: 'app' });
  assert.equal(typeof res, 'object');
  assert.notEqual(res, null);
  await d.disconnect({ container: 'app' });
});

// PINS: a registered kind with no KIND_META is a HARD FAILURE, not a card with
// an empty form. Driven through the parameter rather than by perturbing the
// registry: `host` is a real kind that deliberately has no meta, because it is
// never registered and never gets a card.
test('kindDescriptors throws for a kind with no KIND_META', () => {
  assert.throws(() => kindDescriptors(['host']), /host/,
    'adding a kind must not be able to ship a form-less card');
  // The production set is complete, which is the same guard from the other side.
  assert.doesNotThrow(() => kindDescriptors());
});

// PINS THE THIRD OBLIGATION: every registered kind names the config field that
// identifies its TARGET, and that name is a REQUIRED field of its own form. A
// kind could otherwise ship a card whose listing says nothing about what the
// remote points at, or point at a field an operator may leave blank — and both
// fail only on a surface that renders the target, never in the kind's own
// tests.
test('every registered kind identifies its target with a required config field, or declares it has none', () => {
  for (const d of kindDescriptors()) {
    const field = identityFieldFor(d.kind);
    // `agent` DECLARES null: its target is whichever machine dials in, and its
    // config names nothing about it. Declared, so this is a choice, not an
    // omission — an omission still throws (below, and the next test).
    if (d.kind === 'agent') { assert.equal(field, null); continue; }
    const entry = d.configFields.find(f => f.name === field);
    assert.ok(entry, `${d.kind}.identityField '${field}' names no entry in its own configFields`);
    assert.equal(entry.required, true,
      `${d.kind}.${field} identifies the target, so it cannot be optional`);
  }
  // The other side of the same guard: a kind with no meta at all has no
  // identity field either, and says so rather than answering undefined.
  assert.throws(() => identityFieldFor('host'), /host/);
});

// PINS WHICH KINDS START MIRRORED, from both readers of the one flag: the
// descriptor the form reads (always a boolean on the wire) and the predicate
// POST /api/remotes reads. A kind with no flag — or no meta at all — is opted
// out, never an error.
test('docker, ssh and agent mirror by default, and a kind with no meta does not', () => {
  const byKind = Object.fromEntries(kindDescriptors().map(d => [d.kind, d]));
  assert.equal(byKind.agent.mirrorByDefault, true);
  assert.equal(mirrorsByDefault('agent'), true);
  assert.equal(byKind.docker.mirrorByDefault, true);
  assert.equal(byKind.ssh.mirrorByDefault, true);
  assert.equal(mirrorsByDefault('docker'), true);
  assert.equal(mirrorsByDefault('ssh'), true);
  assert.equal(mirrorsByDefault('host'), false);
});

// PINS WHICH ssh FIELDS THE FORM TUCKS UNDER ADVANCED: the three optional
// connection extras, and neither the target (`host`) nor `user`.
test('the ssh descriptor flags exactly port, password and identityFile as advanced', () => {
  const ssh = kindDescriptors().find(d => d.kind === 'ssh');
  assert.deepEqual(ssh.configFields.filter(f => f.advanced === true).map(f => f.name),
    ['port', 'password', 'identityFile']);
  for (const name of ['host', 'user']) {
    assert.equal(ssh.configFields.find(f => f.name === name).advanced, undefined, `${name} stays in the connection block`);
  }
});

// PINS THE DESCRIPTOR ↔ VALIDATOR CONTRACT. The card's form is generated from
// `configFields`; `validateConfig` is what actually accepts a config. If they
// drift, the form either offers a field the store will reject or hides one the
// kind requires — and both fail only in a browser, where no test looks.
test('every descriptor\'s fields are exactly what its validateConfig accepts', () => {
  const descriptors = kindDescriptors();
  assert.deepEqual(descriptors.map(d => d.kind), [...REGISTERED_KINDS],
    'one descriptor per registered kind, in the registry\'s own order');

  for (const d of descriptors) {
    assert.ok(d.label, `${d.kind}: a human label`);
    assert.ok(d.configFields.length > 0, `${d.kind}: at least one field`);

    const validate = createTransport(d.kind).validateConfig.bind(createTransport(d.kind));
    const full = Object.fromEntries(d.configFields
      .filter(f => !(f.name in EXCLUSIVE && d.configFields.some(g => g.name === EXCLUSIVE[f.name])))
      .map(f => [f.name, SAMPLE[f.name]]));
    for (const f of d.configFields) {
      assert.ok(SAMPLE[f.name] !== undefined,
        `${d.kind}.${f.name}: this test needs a sample value for every field`);
      assert.ok(f.label, `${d.kind}.${f.name}: a label`);
    }

    const v = validate(full);
    assert.equal(v.ok, true, `${d.kind}: a config built from the descriptor alone is accepted`);
    assert.deepEqual(Object.keys(v.config).sort(), Object.keys(full).sort(),
      `${d.kind}: the accepted config is exactly the descriptor's fields — no hidden field, no dead one`);
    // The alternative of each exclusive pair, validated in its counterpart's place.
    for (const [alt, instead] of Object.entries(EXCLUSIVE)) {
      if (!d.configFields.some(f => f.name === alt)) continue;
      const swapped = { ...full, [alt]: SAMPLE[alt] };
      delete swapped[instead];
      const sv = validate(swapped);
      assert.equal(sv.ok, true, `${d.kind}.${alt}: ${sv.error}`);
      assert.deepEqual(Object.keys(sv.config).sort(), Object.keys(swapped).sort());
    }

    // Each `required: true` must REALLY be required, and each optional one
    // really optional. A form that marks the wrong field either blocks a valid
    // remote or lets an invalid one reach the store's front door.
    for (const f of d.configFields.filter(g => g.name in full)) {
      const without = { ...full };
      delete without[f.name];
      assert.equal(validate(without).ok, !f.required,
        `${d.kind}.${f.name}: required=${f.required} does not match validateConfig`);
    }
  }
});

// PINS THAT `advanced` CHANGES RENDERING ONLY. It is a hint to the card form
// about WHERE to draw a field, not a second, weaker class of field: an advanced
// field is validated, stored and reset-on-change exactly like a connection one.
// A mutant that let the descriptor carry a flagged field the validator does not
// accept would ship a form whose Advanced group cannot be saved.
test('an advanced config field is still a real config field', () => {
  const flagged = kindDescriptors().flatMap(d => d.configFields
    .filter(f => f.advanced === true).map(f => ({ kind: d.kind, field: f })));
  assert.ok(flagged.length > 0, 'this test needs at least one advanced field to be about');

  for (const { kind, field } of flagged) {
    assert.equal(field.advanced, true);
    const validate = createTransport(kind).validateConfig.bind(createTransport(kind));
    const full = Object.fromEntries(
      kindDescriptors().find(d => d.kind === kind).configFields
        .filter(f => !(f.name in EXCLUSIVE)).map(f => [f.name, SAMPLE[f.name]]));
    // A mutually exclusive field is validated with its counterpart swapped out.
    const config = { ...full, [field.name]: SAMPLE[field.name] };
    for (const [alt, instead] of Object.entries(EXCLUSIVE)) if (alt === field.name) delete config[instead];
    const v = validate(config);
    assert.equal(v.ok, true, `${kind}.${field.name}: ${v.error}`);
    assert.equal(v.config[field.name], SAMPLE[field.name],
      `${kind}.${field.name}: an advanced field is stored like any other`);
  }
});

// PINS THE ONE DECLARATION OF SECRECY: a field is secret iff its descriptor says
// `secret: true`, and the redaction helpers read nothing else — so a kind cannot
// grow a secret that the API forgets to hide.
test('ssh declares its password secret, and the redaction helpers follow the descriptor', async () => {
  const { secretFieldsFor, redactConfig } = await import('../src/launcher/kinds/index.mjs');
  const ssh = kindDescriptors().find(d => d.kind === 'ssh');
  assert.deepEqual(ssh.configFields.filter(f => f.secret === true).map(f => f.name), ['password']);
  assert.deepEqual(secretFieldsFor('ssh'), ['password']);
  assert.deepEqual(secretFieldsFor('docker'), []);
  assert.deepEqual(redactConfig('ssh', { host: 'h', password: 'x' }),
    { config: { host: 'h' }, storedSecrets: ['password'] });
  assert.deepEqual(redactConfig('ssh', { host: 'h' }), { config: { host: 'h' }, storedSecrets: [] });
});

// ── The MCP withholding marker ───────────────────────────────────────

// PINS ONE MARKER SET read by ONE helper: ssh withholds its password and key
// path, docker nothing, and a prototype-named kind nothing (no throw).
test('withheldFieldsFor reads the secret and credential flags', () => {
  assert.deepEqual(withheldFieldsFor('ssh'), ['password', 'identityFile']);
  assert.deepEqual(withheldFieldsFor('docker'), []);
  assert.deepEqual(withheldFieldsFor('constructor'), []);
  const ssh = kindDescriptors().find(d => d.kind === 'ssh');
  assert.deepEqual(ssh.configFields.filter(f => f.credential === true).map(f => f.name), ['identityFile']);
});

// PINS THAT A FUTURE SECRET FIELD IS WITHHELD FROM MCP with no second flag.
test('every secret field of every registered kind is withheld from MCP', () => {
  for (const d of kindDescriptors()) {
    for (const f of d.configFields.filter(x => x.secret === true)) {
      assert.ok(withheldFieldsFor(d.kind).includes(f.name), `${d.kind}.${f.name}`);
    }
  }
});

// PINS THAT THE TEXT VIEW'S TARGET IS NEVER BLANKED by the marker.
test('every registered kind exposes its identity field', () => {
  for (const kind of REGISTERED_KINDS) {
    assert.equal(withheldFieldsFor(kind).includes(identityFieldFor(kind)), false, kind);
  }
});

// PINS THE ALLOWLIST PROJECTION: declared non-withheld keys pass verbatim;
// secret, credential and undeclared keys are named in `withheld`, in record order.
test('exposedConfig keeps declared fields and names everything else', () => {
  assert.deepEqual(
    exposedConfig('ssh', { host: 'h', password: 'p', token: 't', identityFile: '/k', port: 22 }),
    { config: { host: 'h', port: 22 }, withheld: ['password', 'token', 'identityFile'] });
  assert.deepEqual(exposedConfig('docker', { container: 'c', user: 'u' }),
    { config: { container: 'c', user: 'u' }, withheld: [] });
  assert.deepEqual(exposedConfig('ssh', 'str'), { config: {}, withheld: [] });
  assert.deepEqual(exposedConfig('ssh', null), { config: {}, withheld: [] });
  assert.deepEqual(exposedConfig('nope', { a: 1, b: 2 }), { config: {}, withheld: ['a', 'b'] });
  assert.deepEqual(exposedConfig('constructor', { a: 1 }), { config: {}, withheld: ['a'] });
});

// PINS `KIND_META.channelPool` to the transport it describes. The flag exists
// so the card poll never builds a transport; this is what stops it drifting
// from whether the kind really offers `channelPlan` — a kind that grew a pool
// with no flag would hide its cap field, one that lost it would show a dead one.
test('a kind flags channelPool exactly when its transport offers channelPlan', () => {
  for (const k of REGISTERED_KINDS) {
    assert.equal(hasChannelPool(k), typeof createTransport(k).channelPlan === 'function', k);
  }
  assert.equal(hasChannelPool('constructor'), false, 'an inherited name is no kind');
});
