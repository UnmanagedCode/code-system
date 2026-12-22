// PINS THE `list_remotes` JSON VIEW (`format: "json"`) and the format dispatch
// around it. Every reply goes through `checkReply`, so each test also proves
// its reply is contract-shaped and valid against the manifest's outputSchema.
//
// The text view's own tests are tests/mcp.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { migrate } from '../src/migrate.mjs';
import { SCHEMA } from '../src/store.mjs';
import os from 'node:os';
import { stubDockerCli, stubSshCli, withApi } from './helpers.mjs';
import { checkReply } from './_mcpContract.mjs';
import { checkSchema, validate } from './_jsonSchemaSubset.mjs';

const RUNNING = 'true img 2026-09-01T00:00:00Z\n';
const STOPPED = 'false img 2026-09-01T00:00:00Z\n';

function remoteRecord(remoteId, over = {}) {
  return {
    schema: SCHEMA,
    remoteId,
    kind: 'docker',
    label: remoteId,
    config: { container: 'app' },
    enabled: true,
    mirror: null,
    baseline: { state: 'unknown', fingerprint: null, missing: [], checkedAt: null },
    createdAt: '2026-09-03T00:00:00.000Z',
    updatedAt: '2026-09-03T00:00:00.000Z',
    ...over,
  };
}

const remotesDir = store => path.join(store.dir, 'remotes');

async function plantRaw(store, name, text) {
  await fs.mkdir(remotesDir(store), { recursive: true });
  await fs.writeFile(path.join(remotesDir(store), `${name}.json`), text);
}
const plant = async (store, ...records) => {
  for (const rec of records) await plantRaw(store, rec.remoteId, `${JSON.stringify(rec, null, 2)}\n`);
};

async function listRemotes(call, format) {
  const res = await call('POST', '/mcp', {
    tool: 'list_remotes', arguments: {}, ...(format === undefined ? {} : { format }),
  });
  checkReply('list_remotes', format, res.status, res.body);
  return res;
}
const remotesOf = async (call) => (await listRemotes(call, 'json')).body.structured.remotes;
const dockerEnv = stub => ({ CODE_SYSTEM_DOCKER: JSON.stringify(stub.cli) });

// Invariant: a caller that predates `format` (the running old cc) keeps working,
// and text is prose, not JSON.
test('no format is the text view, byte-identical to format "text"', async (t) => {
  const stub = await stubDockerCli(t, { stdout: RUNNING });
  const { call, store } = await withApi(t, {}, dockerEnv(stub));
  await plant(store, remoteRecord('a'), remoteRecord('b', { enabled: false }));
  const bare = await listRemotes(call);
  const text = await listRemotes(call, 'text');
  assert.deepEqual(bare.body, text.body);
  assert.deepEqual(Object.keys(bare.body), ['text']);
  assert.throws(() => JSON.parse(bare.body.text));
});

// Invariant: json is the typed channel only — `{structured}`, never `{text}`.
test('json replies are {structured} only, valid for a docker and an ssh record', async (t) => {
  const stub = await stubDockerCli(t, { stdout: RUNNING });
  const { call, store } = await withApi(t, {}, dockerEnv(stub));
  await plant(store,
    remoteRecord('d', { config: { container: 'app', user: 'root' } }),
    remoteRecord('s', { kind: 'ssh', enabled: false, config: { host: 'box', port: 22, user: 'me' } }));
  const res = await listRemotes(call, 'json');
  assert.deepEqual(Object.keys(res.body), ['structured']);
  assert.equal(res.body.structured.remotes.length, 2);
});

// Invariant: an unknown format is refused, and the offending value travels in
// `details`, never in the message.
test('an unknown format is FORMAT_UNKNOWN with the value in details', async (t) => {
  const { call } = await withApi(t);
  for (const format of ['xml', 'JSON', null, 42]) {
    const res = await listRemotes(call, format);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      error: 'format must be "text" or "json"',
      code: 'FORMAT_UNKNOWN',
      details: { format, accepted: ['text', 'json'] },
    });
    assert.equal(res.body.error.includes(String(format)), false);
  }
});

// Invariant: the five-field cap never returns to json — every field the text
// view summarises away is carried at its json path.
test('json carries what the text view summarises away', async (t) => {
  const stub = await stubDockerCli(t, { stdout: RUNNING });
  const { call, store } = await withApi(t, {}, dockerEnv(stub));
  const baseline = {
    state: 'unsupported', fingerprint: 'planted-fingerprint', missing: ['planted-missing-tool'],
    checkedAt: '2026-04-04T04:04:04.004Z',
  };
  const mirror = { root: '/planted-mirror-root', exclude: ['/planted-exclude'] };
  await plant(store,
    remoteRecord('loud', {
      label: 'Loud', config: { container: 'app', user: 'planted-runas-identity' }, mirror, baseline,
      createdAt: '2026-01-02T03:04:05.000Z', updatedAt: '2026-01-02T03:04:06.000Z',
    }),
    remoteRecord('ssh1', {
      kind: 'ssh', enabled: false, config: { host: 'box', port: 2222, user: 'planted-login' },
    }));
  const [loud, ssh] = await remotesOf(call);
  assert.equal(loud.config.user, 'planted-runas-identity');
  assert.deepEqual(loud.mirror, mirror);
  assert.deepEqual(loud.baseline, baseline);
  assert.equal(loud.createdAt, '2026-01-02T03:04:05.000Z');
  assert.equal(loud.updatedAt, '2026-01-02T03:04:06.000Z');
  assert.deepEqual(loud.target, { field: 'container', value: 'app' });
  assert.equal(loud.reachability.connected, true);
  assert.equal(typeof loud.reachability.detail, 'string');
  assert.ok(loud.reachability.detail.length > 0, 'the probe detail is carried');
  assert.equal(typeof loud.reachability.fingerprint, 'string', 'the probe fingerprint is carried');
  assert.equal(ssh.config.port, 2222);
  assert.equal(ssh.config.user, 'planted-login');
  assert.deepEqual(ssh.target, { field: 'host', value: 'box' });
});

// Invariant: json lists every record, uncapped and in store order.
test('json has no row cap and keeps store order', async (t) => {
  const { call, store } = await withApi(t);
  const ids = Array.from({ length: 60 }, (_, i) => `r${String(i).padStart(2, '0')}`);
  for (const id of ids) {
    if (id === 'r07' || id === 'r33') await plantRaw(store, id, '{ not json');
    else await plant(store, remoteRecord(id, { enabled: false }));
  }
  const remotes = await remotesOf(call);
  assert.equal(remotes.length, 60);
  assert.deepEqual(remotes.map(r => r.remoteId), ids);
  assert.deepEqual(remotes.filter(r => r.status === 'not readable').map(r => r.remoteId), ['r07', 'r33']);
});

// Invariant: json restores what text drops for a broken record — the reason and message.
test('a broken record carries its reason and message', async (t) => {
  const { call, store } = await withApi(t);
  await plantRaw(store, 'a-malformed', '{ not json');
  await plantRaw(store, 'b-old', JSON.stringify({ schema: 1, remoteId: 'b-old' }));
  await plantRaw(store, 'c-copy', JSON.stringify(remoteRecord('original')));
  const remotes = await remotesOf(call);
  assert.deepEqual(remotes.map(r => [r.remoteId, r.status, r.reason]), [
    ['a-malformed', 'not readable', 'malformed'],
    ['b-old', 'not readable', 'schema'],
    ['c-copy', 'not readable', 'id-mismatch'],
  ]);
  for (const r of remotes) assert.equal(typeof r.message, 'string');
});

// Invariant: the gate suppresses the probe in json too.
test('a gate-off remote is not probed and has reachability null', async (t) => {
  const stub = await stubDockerCli(t, { stdout: RUNNING });
  const { call, store } = await withApi(t, {}, dockerEnv(stub));
  await plant(store, remoteRecord('off', { enabled: false }));
  const [r] = await remotesOf(call);
  assert.equal(r.reachability, null);
  assert.equal(r.enabled, false);
  assert.equal(r.status, 'disabled');
  assert.deepEqual(await stub.argv(), []);
});

// Invariant: the probe is carried and the status word matches it.
for (const [word, stdout, connected] of [['connected', RUNNING, true], ['not connected', STOPPED, false]]) {
  test(`a gate-on remote whose target answers "${word}" reports that probe`, async (t) => {
    const stub = await stubDockerCli(t, { stdout });
    const { call, store } = await withApi(t, {}, dockerEnv(stub));
    await plant(store, remoteRecord('on'));
    const [r] = await remotesOf(call);
    assert.equal(r.status, word);
    assert.equal(r.reachability.connected, connected);
    assert.equal(r.enabled, true);
  });
}

// Invariant: the config allowlist withholds by default — a kind with no card
// exposes no config key and no target.
test('an unregistered kind exposes no config and no target', async (t) => {
  const { call, store } = await withApi(t);
  await plant(store,
    remoteRecord('h', { kind: 'host', config: { container: 'ghost' }, enabled: false }),
    remoteRecord('w', { kind: 'weird', config: { container: 'ghost' }, enabled: true }));
  const remotes = await remotesOf(call);
  assert.equal(remotes.length, 2);
  for (const r of remotes) {
    assert.equal(r.target, null);
    assert.deepEqual(r.config, {});
    assert.deepEqual(r.withheld, ['container']);
  }
  assert.equal(JSON.stringify(remotes).includes('ghost'), false);
});

// Invariant: every older stored shape the store can still load validates, with
// absent keys null, so cc's runtime check never fails the listing.
test('the oldest loadable record shapes validate with absent keys null', async (t) => {
  const { call, store } = await withApi(t);
  // (a) a schema-1 record, upgraded by the real migration: no `enabled`.
  const old = remoteRecord('a-old', { schema: 1 });
  delete old.enabled; delete old.mirror;
  await plantRaw(store, 'a-old', JSON.stringify(old));
  await migrate();
  // (b) a gate-era schema-2 record: no `mirror`.
  const gate = remoteRecord('b-gate');
  delete gate.mirror;
  await plant(store, gate);
  // (c) the minimal hand-written record.
  await plant(store, { schema: SCHEMA, remoteId: 'c-min' });

  const remotes = await remotesOf(call);
  assert.deepEqual(remotes.map(r => r.remoteId), ['a-old', 'b-gate', 'c-min']);
  const [a, b, c] = remotes;
  assert.equal(a.enabled, false);
  assert.equal(a.status, 'disabled');
  assert.equal(a.mirror, null);
  assert.equal(b.mirror, null);
  assert.equal(b.enabled, true, 'b-gate carries enabled: true');
  for (const key of ['kind', 'label', 'target', 'reachability', 'mirror', 'baseline', 'createdAt', 'updatedAt']) {
    assert.equal(c[key], null, key);
  }
  assert.equal(c.enabled, false);
  assert.equal(c.status, 'disabled');
  assert.deepEqual(c.config, {});
  assert.deepEqual(c.withheld, []);
});

// Invariant: one hand-edited record cannot fail the whole listing — file-sourced
// values are carried verbatim, whatever their type.
test('wrong-typed file values are carried verbatim and the call is 200', async (t) => {
  const { call, store } = await withApi(t);
  await plant(store,
    remoteRecord('fine', { enabled: false }),
    remoteRecord('odd', { kind: 42, label: ['x'], createdAt: {}, config: 'str', enabled: false }),
    remoteRecord('odd2', {
      mirror: 'str', baseline: 42, updatedAt: {}, config: { container: 7 }, enabled: false,
    }));
  const res = await listRemotes(call, 'json');
  assert.equal(res.status, 200);
  const odd = res.body.structured.remotes.find(r => r.remoteId === 'odd');
  assert.equal(odd.kind, 42);
  assert.deepEqual(odd.label, ['x']);
  assert.deepEqual(odd.createdAt, {});
  assert.deepEqual(odd.config, {});
  const odd2 = res.body.structured.remotes.find(r => r.remoteId === 'odd2');
  assert.equal(odd2.mirror, 'str');
  assert.equal(odd2.baseline, 42);
  assert.deepEqual(odd2.updatedAt, {});
  assert.deepEqual(odd2.target, { field: 'container', value: 7 });
  assert.equal(odd2.config.container, 7);
  assert.equal(res.body.structured.remotes.length, 3);
  // And the text view survives it too.
  await listRemotes(call, 'text');
});

// Invariant: a credential-bearing field never reaches either view — including
// through the probe `detail`, where ssh echoes the key path. Run once per
// credential kind, because the stub's stderr stands for what ssh would echo for
// THAT record.
for (const [name, field, secret, echo] of [
  ['password', 'password', 'pw-PLANTED-hunter2', 'pw-PLANTED-hunter2'],
  ['key path', 'identityFile', '/keys/PLANTED_id_ed25519',
    'Warning: Identity file /keys/PLANTED_id_ed25519 not accessible: No such file or directory.'],
]) {
  test(`an ssh ${name} reaches neither view, probe detail included`, async (t) => {
    const stub = await stubSshCli(t, { checkExit: 255, checkStderr: `${echo}\\n` });
    const { call, store } = await withApi(t, {}, { CODE_SYSTEM_SSH: JSON.stringify(stub.cli) });
    const config = (host, extra) => ({ host, user: 'dev', [field]: secret, token: 'tok-PLANTED', ...extra });
    await plant(store,
      remoteRecord('off', { kind: 'ssh', enabled: false, config: config('h1') }),
      remoteRecord('on', { kind: 'ssh', enabled: true, config: config('h2') }));
    const json = await listRemotes(call, 'json');
    const text = await listRemotes(call, 'text');
    for (const body of [json.body, text.body]) {
      const dump = JSON.stringify(body);
      for (const planted of [secret, 'tok-PLANTED']) {
        assert.equal(dump.includes(planted), false, `${planted} must not be carried`);
      }
    }
    for (const r of json.body.structured.remotes) {
      assert.ok(r.withheld.includes(field), `${r.remoteId} names ${field}`);
      assert.ok(r.withheld.includes('token'));
      assert.equal(field in r.config, false);
      assert.equal('token' in r.config, false);
      assert.equal(r.config.user, 'dev');
    }
    const on = json.body.structured.remotes.find(r => r.remoteId === 'on');
    // NON-VACUOUS: the stub's stderr really reached the detail, scrubbed.
    assert.equal(on.reachability.connected, false);
    assert.ok(on.reachability.detail.includes('[withheld]'), on.reachability.detail);
  });
}

// Invariant: an empty store is a normal answer in both views.
test('an empty store is {remotes: []} in json and a sentence in text', async (t) => {
  const { call } = await withApi(t);
  assert.deepEqual((await listRemotes(call, 'json')).body, { structured: { remotes: [] } });
  assert.equal((await listRemotes(call, 'text')).body.text, 'no remotes are registered');
});

// Invariant: a registered kind with no identity value still has a `target` whose
// `value` is null (never dropped, or cc rejects the whole listing).
test('a registered kind with no identity value has target.value null', async (t) => {
  const { call, store } = await withApi(t);
  await plant(store,
    remoteRecord('d', { kind: 'docker', config: {}, enabled: false }),
    remoteRecord('s', { kind: 'ssh', config: {}, enabled: false }));
  const [d, s] = await remotesOf(call);
  assert.deepEqual(d.target, { field: 'container', value: null });
  assert.deepEqual(s.target, { field: 'host', value: null });
});

// Invariant: only a stored literal `true` opens the gate, in json too, and no
// probe runs for anything else.
test('a non-literal-true enabled is a closed gate with no probe', async (t) => {
  const stub = await stubDockerCli(t, { stdout: RUNNING });
  const { call, store } = await withApi(t, {}, dockerEnv(stub));
  await plant(store,
    remoteRecord('num', { enabled: 1 }),
    remoteRecord('str', { enabled: 'yes' }));
  const remotes = await remotesOf(call);
  assert.equal(remotes.length, 2);
  for (const r of remotes) {
    assert.equal(r.enabled, false);
    assert.equal(r.status, 'disabled');
    assert.equal(r.reachability, null);
  }
  assert.deepEqual(await stub.argv(), []);
});

// Invariants: OpenSSH expands `~` with the PASSWD home (getpwuid), not $HOME,
// so the stub's echo is derived from `os.userInfo().homedir` — as ssh does —
// never from the code under test's own choice. Each fixture pins that a withheld
// value stored in `~` form never reaches either view in the form ssh echoes
// (with `[withheld]` present, so the assertion is not vacuous):
const PASSWD_HOME = os.userInfo().homedir;
const USER = os.userInfo().username;
for (const [name, stored, echoed, mustNotAppear] of [
  ['~/key: echoed under the passwd home', '~/PLANTED_key', `${PASSWD_HOME}/PLANTED_key`,
    ['PLANTED_key', `${PASSWD_HOME}/PLANTED_key`]],
  ['bare ~: echoed as the passwd home itself', '~', PASSWD_HOME, [PASSWD_HOME, os.homedir()]],
  ['~<current user>/key', `~${USER}/PLANTED_key`, `${PASSWD_HOME}/PLANTED_key`,
    ['PLANTED_key', `${PASSWD_HOME}/PLANTED_key`]],
  ['~<other user>/key: the key tail is withheld whatever home ssh printed', '~someotheruser/PLANTED_other_key',
    '/home/someotheruser/PLANTED_other_key', ['PLANTED_other_key']],
]) {
  test(`a tilde key path is scrubbed as ssh echoes it: ${name}`, async (t) => {
    const stub = await stubSshCli(t, {
      checkExit: 255, checkStderr: `Warning: Identity file ${echoed} not accessible: No such file.\\n`,
    });
    const { call, store } = await withApi(t, {}, { CODE_SYSTEM_SSH: JSON.stringify(stub.cli) });
    await plant(store, remoteRecord('on', {
      kind: 'ssh', enabled: true, config: { host: 'h', identityFile: stored },
    }));
    const json = await listRemotes(call, 'json');
    const text = await listRemotes(call, 'text');
    for (const body of [json.body, text.body]) {
      const dump = JSON.stringify(body);
      for (const bad of mustNotAppear) assert.equal(dump.includes(bad), false, `${bad} leaked`);
    }
    assert.ok(json.body.structured.remotes[0].reachability.detail.includes('[withheld]'));
  });
}

// Shared by the scrub tests below: one ssh remote whose stub echoes `echoed`.
async function scrubDetail(t, stored, echoed) {
  const stub = await stubSshCli(t, {
    checkExit: 255, checkStderr: `Warning: Identity file ${echoed} not accessible: No such file.\\n`,
  });
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_SSH: JSON.stringify(stub.cli) });
  await plant(store, remoteRecord('on', {
    kind: 'ssh', enabled: true, config: { host: 'h', identityFile: stored },
  }));
  const [r] = await remotesOf(call);
  return r.reachability.detail;
}
const markers = d => d.split('[withheld]').length - 1;

// Invariant: the scrub removes the secret and ONLY the secret — the rest of the
// detail survives, and one echoed secret is one marker.
for (const [name, stored, echoed] of [
  ['bare ~', '~', PASSWD_HOME],
  ['an ordinary absolute path', '/keys/PLANTED_key', '/keys/PLANTED_key'],
]) {
  test(`non-secret detail survives the scrub: ${name}`, async (t) => {
    const detail = await scrubDetail(t, stored, echoed);
    assert.ok(detail.includes('not accessible'), detail);
    assert.ok(detail.includes("the control socket is '"), detail);
    assert.equal(markers(detail), 1, detail);
  });
}

// Invariant: a home-resolution mismatch cannot expose the key's tail — the
// `/rest` suffix is withheld whatever home ssh printed.
test('a tilde path echoed under a third home still has its tail withheld', async (t) => {
  const detail = await scrubDetail(t, '~/PLANTED_key', '/home/someoneelse/PLANTED_key');
  assert.equal(detail.includes('PLANTED_key'), false, detail);
  assert.equal(markers(detail), 1, detail);
});

// Invariant: the $HOME form (os.homedir) is scrubbed as well as the passwd one.
test('a tilde path echoed under $HOME is scrubbed', async (t) => {
  const detail = await scrubDetail(t, '~/PLANTED_key', `${os.homedir()}/PLANTED_key`);
  assert.equal(detail.includes(os.homedir()), false, detail);
  assert.equal(detail.includes('PLANTED_key'), false, detail);
  assert.equal(markers(detail), 1, detail);
});

// Invariant: `~<current user>/…` hides the passwd home itself, not just the tail
// (longest-first over the full set).
test('a named-current-user tilde path hides the passwd home', async (t) => {
  const detail = await scrubDetail(t, `~${USER}/PLANTED_key`, `${PASSWD_HOME}/PLANTED_key`);
  assert.equal(detail.includes(PASSWD_HOME), false, detail);
  assert.equal(detail.includes('PLANTED_key'), false, detail);
  assert.equal(markers(detail), 1, detail);
});

// Invariant: a stored value holding a line terminator is still scrubbed — the
// tilde expansion matches across it, and the first-line form (all the probe
// keeps) is scrubbed for plain values too.
for (const [name, stored, echoed, gone] of [
  ['tilde + LF', '~/x\nevil', `${PASSWD_HOME}/x\nevil`, PASSWD_HOME],
  ['tilde + CR', '~/x\revil', `${PASSWD_HOME}/x\revil`, PASSWD_HOME],
  ['plain absolute + LF', '/keys/a\nb', '/keys/a\nb', '/keys/a'],
]) {
  test(`a withheld value with a line terminator is scrubbed: ${name}`, async (t) => {
    const detail = await scrubDetail(t, stored, echoed);
    assert.equal(detail.includes(gone), false, detail);
    assert.ok(detail.includes('[withheld]'), detail);
  });
}

// Invariant: the first-line form is the TRIMMED one (`first()` trims), so a
// stored value with trailing spaces before a line break is still scrubbed.
test('a value with trailing spaces before a line break is scrubbed', async (t) => {
  const detail = await scrubDetail(t, '/keys/PLANTED_key   \nrest', '/keys/PLANTED_key   \nrest');
  assert.equal(detail.includes('PLANTED_key'), false, detail);
  assert.equal(markers(detail), 1, detail);
});

// Invariant: an empty first-line form is never a needle — a value that begins
// with a line break does not shred the detail.
test('a value beginning with a line break does not shred the detail', async (t) => {
  const detail = await scrubDetail(t, '\n/keys/PLANTED_key', '\n/keys/PLANTED_key');
  assert.ok(detail.includes("the control socket is '"), detail);
  assert.ok(detail.includes('not accessible') || detail.includes('Identity file'), detail);
  assert.ok(markers(detail) <= 1, detail);
});

// Invariant: a whitespace-only secret is never a needle — the detail keeps its spaces.
test('a whitespace-only password does not shred the detail', async (t) => {
  const stub = await stubSshCli(t, { checkExit: 255, checkStderr: 'Warning: Identity file /k not accessible\\n' });
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_SSH: JSON.stringify(stub.cli) });
  await plant(store, remoteRecord('on', {
    kind: 'ssh', enabled: true, config: { host: 'h', password: ' ' },
  }));
  const [r] = await remotesOf(call);
  assert.ok(r.reachability.detail.includes('Identity file /k not accessible'), r.reachability.detail);
  assert.ok(r.reachability.detail.includes(' — the control socket is '), r.reachability.detail);
  assert.equal(markers(r.reachability.detail), 0);
});

// Invariant: a home of `/` never makes `/` a needle, so the detail is not shredded.
test('a degenerate home of "/" does not shred the detail', async (t) => {
  const prior = process.env.HOME;
  process.env.HOME = '/';
  t.after(() => { if (prior === undefined) delete process.env.HOME; else process.env.HOME = prior; });
  const detail = await scrubDetail(t, '~', PASSWD_HOME);
  assert.ok(detail.includes("the control socket is '"), detail);
  assert.ok(detail.includes('not accessible'), detail);
  assert.equal(markers(detail), 1, detail);
  assert.ok(detail.includes('/'), 'slashes survive');
});

// Invariant: when one withheld value contains another, the longer is replaced
// whole and leaves no fragment, whichever field holds the longer one.
for (const [name, password, identityFile] of [
  ['password inside the key path', 'PLANTED-short', '/keys/PLANTED-short-long_id'],
  ['key path inside the password', '/keys/PLANTED-short-long_id', 'PLANTED-short'],
]) {
  test(`longest-first scrub: ${name}`, async (t) => {
    const stub = await stubSshCli(t, {
      checkExit: 255, checkStderr: 'Identity file /keys/PLANTED-short-long_id not accessible\\n',
    });
    const { call, store } = await withApi(t, {}, { CODE_SYSTEM_SSH: JSON.stringify(stub.cli) });
    await plant(store, remoteRecord('on', {
      kind: 'ssh', enabled: true, config: { host: 'h', password, identityFile },
    }));
    const [r] = await remotesOf(call);
    assert.ok(r.reachability.detail.includes('[withheld]'));
    assert.equal(r.reachability.detail.includes('PLANTED'), false, r.reachability.detail);
    assert.equal(r.reachability.detail.includes('long_id'), false, r.reachability.detail);
  });
}

// Invariant: a transport that cannot even be built is a coded refusal, not a crash.
test('a malformed CLI override is INTERNAL_ERROR', async (t) => {
  const { call, store } = await withApi(t, {}, { CODE_SYSTEM_DOCKER: 'not json' });
  await plant(store, remoteRecord('on'));
  for (const format of ['text', 'json']) {
    const res = await listRemotes(call, format);
    assert.equal(res.status, 200);
    assert.equal(res.body.code, 'INTERNAL_ERROR');
    assert.equal(typeof res.body.error, 'string');
  }
});

// Invariant: the schema port still has both halves — a missing
// additionalProperties is a schema error, and an undeclared property under
// `additionalProperties: false` is a validation error.
test('the cc schema port rejects what cc rejects', () => {
  assert.throws(() => checkSchema({ type: 'object', properties: {} }), /additionalProperties/);
  const errors = validate({ type: 'object', additionalProperties: false, properties: {} }, { extra: 1 });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /unexpected property 'extra'/);
});

// PINS the json view of a kind with no identifying field: `target: null`, and
// the secret named in `withheld`, never carried.
test('an agent remote has target null and its secret in withheld', async (t) => {
  const { call, store } = await withApi(t);
  const secret = 'S'.repeat(43);
  await plant(store, remoteRecord('ag', { kind: 'agent', config: { secret }, enabled: false }));
  const res = await listRemotes(call, 'json');
  assert.equal(JSON.stringify(res.body).includes(secret), false);
  const [r] = res.body.structured.remotes;
  assert.equal(r.target, null);
  assert.deepEqual(r.config, {});
  assert.deepEqual(r.withheld, ['secret']);
});

// Invariant: json reports the mirror AS STORED and carries the host verdict that
// says whether it is advertised; `mirrorWithheld` is the card's, not this view's.
test('json keeps a Windows host\'s stored / and carries baseline.windowsHost', async (t) => {
  const { call, store } = await withApi(t);
  const mirror = { root: '/', exclude: ['/proc'] };
  const baseline = { state: 'ok', fingerprint: 'f', missing: [], checkedAt: 'x', windowsHost: true };
  await plant(store, remoteRecord('win', { kind: 'ssh', enabled: false, config: { host: 'box' }, mirror, baseline }));
  const [win] = await remotesOf(call);
  assert.deepEqual(win.mirror, mirror);
  assert.equal(win.baseline.windowsHost, true);
  assert.equal(Object.hasOwn(win, 'mirrorWithheld'), false);
});
