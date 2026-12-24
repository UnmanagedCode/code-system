// THE BOUND RUN'S EXPECTATION MANIFEST — one table, two jobs.
//
// A bound `docker` run of cc's battery cannot be all-green, for reasons that are
// OURS AND DELIBERATE, and it also skips the rows any third-party run skips. Rather than two mechanisms (a known-skip count and an expected-failure
// list) that can drift apart, there is one table and one rule:
//
//   ANYTHING NOT LISTED HERE MUST PASS. Anything listed must produce EXACTLY the
//   outcome listed — INCLUDING the verbatim skip reason, and including the fact
//   that it did not pass. A listed row that starts passing is RED, because a
//   manifest that only catches regressions has stopped discriminating.
//
// `cause` is mandatory and structural, and this module THROWS AT IMPORT for an
// entry without a real one — so "expected to fail" can never be added as a bare
// assertion. Each cites the code or the contract clause that makes the outcome
// forced rather than a bug we are tolerating.
//
// EVERY ROW BELOW WAS OBSERVED, not predicted. See
// .wiki/gotchas/bound-conformance.md for the run and its evidence.

export const MIN_CAUSE_CHARS = 60;

// THE BATTERY'S OWN SIZE. Pinned ABSOLUTELY rather than derived from the run,
// because every other guard here is RELATIVE — `compareOutcomes` walks observed
// union listed, and the parse/tally cross-check compares two numbers that shrink
// together. Measured: delete one unlisted PASSING row and decrement the tally to
// match — which is exactly what the reporter prints when a row disappears — and
// without this both of those return empty while the gate covers one row less.
//
// RED IN BOTH DIRECTIONS. A vanished row and a new row are the same event: the
// harness moved, and this manifest was written against a battery that no longer
// exists. Re-read it against the current suite rather than editing the number.
export const EXPECTED_TOTAL = 102;

const OUTCOMES = new Set(['skip', 'fail']);

// A `cause` must CITE, not merely be long. Either a source file (ours or cc's,
// with or without a line) or a spec section. A length floor alone is gameable —
// `'x'.repeat(60)` and sixty characters of lorem both clear it — which would
// make this module's whole promise, that a bare "expected to fail" cannot be
// added, false.
const CITATION_RE = /[\w./-]+\.(?:mjs|ts)(?::\d+)?|\u00a7\s*\d+/;

// The reason most third-party skips print, verbatim from cc's suite at the pin.
// Spelled once: several skips share it, and two copies would be two things to
// keep in step.
const CC_SIDE_ONLY =
  'cc-side fixture, pinned to the reference provider: asserts what CC does, not what a provider does';

/** @type {{name:string, outcome:'skip'|'fail', reason?:string, cause:string}[]} */
export const EXPECTED = [
  // ── The skips, gated on IS_REFERENCE_PROVIDER ─────────────────────
  // Identical for `host` and for a bound `docker`: the gate is provider
  // IDENTITY, not shape. Another skip, or a different reason string, means the
  // harness changed. See .wiki/gotchas/host-kind-and-conformance.md.
  {
    name: 'a provider that does not advertise remotes is never handed a remoteId',
    outcome: 'skip',
    reason: CC_SIDE_ONLY,
    cause: 'cc-side fixture gated on IS_REFERENCE_PROVIDER (referenceProviderHarness.mjs):'
      + ' it uses a provider as a fixture to assert what CC does, and skips for any third-party'
      + ' provider whatever its shape.',
  },
  {
    name: 'a provider without the capability advertises no mirror',
    outcome: 'skip',
    reason: CC_SIDE_ONLY,
    cause: 'cc-side fixture gated on IS_REFERENCE_PROVIDER (referenceProviderHarness.mjs):'
      + ' it pins the ABSENT-behaviour of remoteDescriptors on cc\'s side, not a provider\'s.',
  },
  {
    name: 'CC_CONFORMANCE_REMOTE_ID binds the fixture handle, and an explicit remoteId still wins',
    outcome: 'skip',
    reason: 'asserts the unset default',
    cause: 'the row asserts what an UNSET CC_CONFORMANCE_REMOTE_ID does, which a bound run has'
      + ' deliberately changed; systems-protocol-conformance.test.mjs skips it on'
      + ' IS_REFERENCE_PROVIDER for any third-party provider.',
  },
  {
    name: 'a provider without remoteListing refuses listRemotes EUNSUPPORTED, id-addressed',
    outcome: 'skip',
    reason: 'a provider that does not advertise a capability may ignore its frame (§2); the reference provider refuses it',
    cause: 'reference-only: systems-protocol-conformance.test.mjs skips it on IS_REFERENCE_PROVIDER,'
      + ' because a provider not advertising remoteListing may ignore the frame (systems-protocol.md'
      + ' \u00a72). The launcher\'s own absent-behaviour is pinned by tests/hostkind.test.mjs instead.',
  },
  {
    name: 'a provider without listEntries refuses it EUNSUPPORTED, id-addressed',
    outcome: 'skip',
    reason: 'a provider that does not advertise a capability may ignore its frame (§2); the reference provider refuses it',
    cause: 'reference-only: systems-protocol-conformance.test.mjs skips it on IS_REFERENCE_PROVIDER,'
      + ' because it launches the reference provider\'s own --no-list-entries flag. src/launcher/main.mjs'
      + ' always advertises listEntries, so there is no absent-behaviour here to observe.',
  },
  {
    name: 'every code in the taxonomy is produced by a real failure somewhere in this suite',
    outcome: 'skip',
    reason: 'counts producers across rows a third-party run skips',
    cause: 'the taxonomy census is filled by the rows that RAN, so it is short by exactly the'
      + ' cc-side rows above whatever the provider does; systems-protocol-conformance.test.mjs skips'
      + ' it on IS_REFERENCE_PROVIDER for a third-party run.',
  },

  // ── processGroupSignal: a genuine FAILURE, and there is no skip path ──
  // `docker` hardcodes `processGroupSignal: false` (src/launcher/kinds/docker.mjs),
  // a locked, documented decision. CAPABILITY_CONFIGS[0] passes NO flags and
  // requires `true`, and §10's third-party relaxation is explicitly one axis —
  // `remotes`/`remoteDescriptors` may be a superset, every TOGGLED capability
  // must still match — a narrowness the suite pins itself in `the third-party
  // capability assertion tolerates a superset but pins the toggle`. §10 also
  // names our exact shape ("accepts a flag and ignores it") as failing rather
  // than skipping. [processGroupSignal:false, pty:false] passes both rows, but only
  // because the flag it was given happens to agree with a value we hardcode —
  // NOT because the flag works.
  {
    name: '[all capabilities] the handshake carries the protocol version, the provider name and the capabilities',
    outcome: 'fail',
    cause: 'assertNegotiatedCapabilities loops TOGGLED_CAPABILITIES — which derives to'
      + ' [processGroupSignal] — and CAPABILITY_CONFIGS[0] expects true, while'
      + ' src/launcher/kinds/docker.mjs hardcodes false. systems-protocol.md §10 relaxes only'
      + ' remotes/remoteDescriptors to a superset, so there is no skip path for a truthful false.',
  },
  {
    name: '[all capabilities] process-group signalling: the capability decides whether grandchildren are reachable',
    outcome: 'fail',
    cause: 'the row branches on config.caps.processGroupSignal and, for CAPABILITY_CONFIGS[0],'
      + ' asserts descendantsMaySurvive === undefined; src/launcher/session.mjs correctly sets it'
      + ' true because src/launcher/kinds/docker.mjs advertises processGroupSignal: false.',
  },

  // ── close's REACH vs the advertised capability: unsatisfiable either way ──
  //
  // NOT the missing `detach` frame — that is implemented (src/launcher/session.mjs
  // → `#detach`), and the row's three siblings pass because of it. This row
  // fails on its CLOSE half — the assertion in
  // systems-protocol-conformance.test.mjs reading `assert.equal(alive(c.pid),
  // true, 'without group reach close cannot get to it either')`. cc models
  // close's reach as identical to `signal`'s, so a provider advertising
  // processGroupSignal:false must not reach a grandchild.
  {
    name: '[processGroupSignal:false, pty:false] detach ends the operation and kills nothing; close kills as far as it reaches',
    outcome: 'fail',
    cause: 'FORCED by two locked decisions that cannot both hold with this row. (1)'
      + ' src/launcher/kinds/docker.mjs hardcodes processGroupSignal: false, so cc takes the'
      + ' branch asserting close cannot reach the survivor. (2) src/launcher/kinds/reapscript.mjs'
      + ' scans the whole far-side subtree by design — its token "reaches the whole subtree with no'
      + ' discovery step, and it survives a descendant that called setsid, which a process-group'
      + ' kill does not" — and src/launcher/session.mjs `#close` runs it, so close reaches further'
      + ' than signal does. MEASURED BOTH WAYS in a full bound run: WITH close\'s'
      + ' reap, [all capabilities] passes and this row fails; WITHOUT it, exactly the reverse, and'
      + ' the run\'s totals are the same either way. The row is therefore unsatisfiable in BOTH'
      + ' configurations for any provider hardcoding the flag — listing it is not a choice between'
      + ' two green states. Resolved by card 2026-0019 (advertise processGroupSignal: true per'
      + ' systems-protocol.md \u00a711: setsid in the container, pgid discovery, kill -- -<pgid>),'
      + ' which would also clear the two [all capabilities] entries above. Delete this entry when'
      + ' 2026-0019 lands.',
  },

  // ── A DEFECT THIS RIG FOUND, not a structural consequence ────────
  //
  // The first thing the bound run measured that the seam argument could not:
  // `host` cannot reach it, because a `host` spawn error fires before any data
  // and cc's collector comment assumes exactly that.
  //
  // MEASURED (2026-09-05, `docker exec` of a missing binary, node:24-slim,
  // daemon 29.7.2): the docker CLI writes its whole OCI diagnostic to STDOUT,
  // with stderr empty and exit 127. src/launcher/session.mjs streams that stdout
  // to cc as `stdout` frames — it cannot yet know the command never started —
  // and only then does `classifyFailure` recognise the shape and emit the
  // `error` frame carrying `first(stdout)`, which TRIMS. cc's
  // ExecOutputCollector.result fills "whichever buffers are still empty":
  // `stderr` is empty so it gets the spawnError (the row's
  // `r.stderr === r.spawnError` passes), but `output` already holds the streamed
  // bytes, so `r.output === r.spawnError` fails.
  //
  // WHAT BREAKS THE ROW IS raw != trimmed, NOT the size or the line ending. The
  // diagnostic's length is a function of the argv it quotes (here the suite's
  // 32-character fixture binary name, `definitely-not-a-real-binary-xyz`), and
  // the trailing bytes were CRLF on that
  // daemon — but a bare `\n` would fail this assertion identically, and the
  // canned samples in tests/dockerkind.test.mjs all end `\n`. Do not restate
  // either as a property of the failure.
  //
  // WHY IT IS LISTED RATHER THAN FIXED HERE: the only fix is to stop streaming
  // the docker CLI's stdout until the exit code can classify it, which trades
  // live streaming — for every command whose output opens with OCI_PREFIX —
  // against this row. That is a transport design decision, and card 2026-0014
  // is scoped to measuring, not to refactoring a provider.
  ...['[all capabilities]', '[processGroupSignal:false, pty:false]'].map(tag => ({
    name: `${tag} exec NEVER rejects — a command that cannot start is a spawnError, not a throw`,
    outcome: 'fail',
    cause: 'a DEFECT (card 2026-0016), not a forced outcome: src/launcher/session.mjs streams the'
      + ' docker CLI\'s own OCI diagnostic to cc as the command\'s stdout before classifyFailure can'
      + ' recognise it (src/launcher/kinds/docker.mjs), so cc\'s ExecOutputCollector.result leaves'
      + ' `output` holding the raw text where the error frame carries the trimmed one. Measured'
      + ' 2026-09-05 on daemon 29.7.2: the diagnostic is on STDOUT, stderr empty, exit 127.'
      + ' Delete this entry when card 2026-0016 lands.',
  })),

  // ── A frame-path DEFECT, shared with `host` ──────────────────────
  //
  // Not docker-specific: `npm run conformance` (host) fails the same two rows.
  // `stat` passes — cc derives it and classifies the far side's own stderr —
  // but `readFile` rides src/launcher/fileops.mjs, whose script tests `-e` and
  // answers ENOENT for a path that cannot resolve at all.
  ...['[all capabilities]', '[processGroupSignal:false, pty:false]'].map(tag => ({
    name: `${tag} a path that cannot resolve is ENAMETOOLONG or ELOOP, on the derived and the frame path`,
    outcome: 'fail',
    cause: 'a DEFECT, not a forced outcome: the readFile script in src/launcher/fileops.mjs refuses'
      + ' `[ ! -e "$p" ]` as ENOENT, and test(1) cannot tell a missing path from one whose name is'
      + ' too long or loops, so readFile answers ENOENT where systems-protocol.md \u00a78 names'
      + ' ENAMETOOLONG/ELOOP. Observed identically on --kind host. Delete this entry when fixed.',
  })),

  // ── Terminals: what a far side reached through a client cannot report ──
  //
  // Every other terminal row passes on docker — the drain, the size, ^C, close,
  // a megabyte of input past one window, write backpressure, the credit window,
  // a provider going away. These three are forced by the transport, each
  // measured (.wiki/gotchas/pty-transport.md).
  {
    name: '[all capabilities] the program\'s exit code, or the signal that ended it, is the end',
    outcome: 'fail',
    cause: 'the row wants {code: null, signal: \'SIGKILL\'} for a program killed by a signal, and a'
      + ' far process reached through `docker exec -t` can only report an exit code: the client exits'
      + ' 137 whether the trampoline exec\'s the program or waits for it (measured), and under'
      + ' src/launcher/kinds/docker.mjs ptyMode \'child\' the trampoline (src/launcher/kinds/ptyscript.mjs)'
      + ' hands back 128+n because a shell cannot tell the two apart. systems-protocol.md \u00a75 exit row.',
  },
  {
    name: '[all capabilities] the env overlay reaches the program and never the helper',
    outcome: 'fail',
    cause: 'the row\'s PRECONDITION reads /proc/<$PPID>/cmdline and expects ptyHelper.py, but on docker the'
      + ' program\'s parent is the far-side trampoline: src/launcher/kinds/docker.mjs runs it in'
      + ' ptyMode \'child\' because an exec\'d far process reads $PPID 0 (measured), which would make the'
      + ' drain row SIGSTOP the test runner\'s own group. The property itself holds — the overlay reaches'
      + ' the final env only, pinned by tests/ptyscript.test.mjs — on a parent the row does not recognise.',
  },
  {
    name: 'input credit is granted for bytes written to the terminal, not bytes received, and every byte\'s credit returns',
    outcome: 'fail',
    cause: 'src/launcher/terminal.mjs grants inputAck from the pty helper\'s `w` drain report, i.e. for'
      + ' bytes written into the HOST pty master `docker exec -t` runs under — the terminal device'
      + ' systems-protocol.md \u00a711 names for docker. Behind it the docker attach path keeps accepting'
      + ' 268-302 KiB (measured, five runs) while the far program reads nothing, more than'
      + ' PTY_INPUT_WINDOW_BYTES, so the whole window is credited before the program reads. The bound'
      + ' is that fixed buffer, not a queue of ours; approved for card 2026-0042.',
  },

  // ── --remote / --mirror / --exclude: structurally unreachable ─────
  // src/launcher/main.mjs refuses these flags for STORE_BACKED kinds with exit 2
  // BEFORE ANY FRAME, so `sys.connect()` fails and §10's "fails that whole
  // configuration at the handshake" applies. The out-of-loop rows below launch
  // their own provider with them, most of them through `withRemotes`, which passes
  // `--remote`. This is not a gap to close: a flag-backed target
  // source on a shipped store-backed kind would be a second remote path around
  // the single ENOREMOTE chokepoint in StoreRemoteSource.lookup.
  ...[
    'a bound handle names its remote on exec, readFile and writeFile',
    'an id is bound to one remote for its whole lifetime — follow-on frames carry none',
    'ENOREMOTE is id-addressed: one dead remote is not a dead connection',
    'a request that names NO remote is refused, never answered from a default',
    'describeRemote round-trips the mirror root and the exclude list',
    'describeRemote for an unknown remote is an id-addressed ENOREMOTE',
    'listRemotes enumerates exactly the configured targets; an unconfigured id refuses ENOREMOTE',
    'listRemotes is one id among many: answered beside an in-flight exec, never disturbing it',
    'bound views share their provider\'s terminal cap, and each terminal runs on its own remote',
    'listEntries for an unknown remote is an id-addressed ENOREMOTE',
  ].map(name => ({
    name,
    outcome: 'fail',
    cause: 'the row launches its own provider with --remote/--mirror/--exclude, and'
      + ' src/launcher/main.mjs refuses those flags for a store-backed kind with exit 2 before any'
      + ' frame, so connect() never handshakes. Deliberate: their targets come from the store, and a'
      + ' flag-backed source would be a second path around StoreRemoteSource.lookup\'s ENOREMOTE gate.',
  })),
];

/**
 * STRUCTURAL, and called at import below: a manifest entry without a real
 * `cause` is the failure mode this table exists to prevent, so it must be
 * impossible to add rather than discouraged.
 * @param {typeof EXPECTED} list
 */
export function validateExpectations(list) {
  if (!Array.isArray(list)) throw new TypeError('the expectation manifest must be an array');
  const seen = new Set();
  for (const [i, e] of list.entries()) {
    const at = `expectation ${i} (${JSON.stringify(e?.name)})`;
    if (!e || typeof e.name !== 'string' || !e.name.trim()) {
      throw new Error(`${at}: needs a verbatim test name`);
    }
    if (seen.has(e.name)) throw new Error(`${at}: listed twice`);
    seen.add(e.name);
    if (!OUTCOMES.has(e.outcome)) {
      throw new Error(`${at}: outcome must be one of ${[...OUTCOMES].join('/')}, got ${JSON.stringify(e.outcome)}`);
    }
    if (e.outcome === 'skip' && (typeof e.reason !== 'string' || !e.reason.trim())) {
      throw new Error(`${at}: a skip entry must carry the VERBATIM reason cc prints,`
        + ' so a different reason string reds instead of passing silently');
    }
    if (e.outcome === 'fail' && e.reason !== undefined) {
      throw new Error(`${at}: a fail entry has no printed reason to pin`);
    }
    if (typeof e.cause !== 'string' || e.cause.trim().length < MIN_CAUSE_CHARS) {
      throw new Error(`${at}: needs a \`cause\` of at least ${MIN_CAUSE_CHARS} characters naming the`
        + ' code or contract clause that FORCES this outcome. A bare "expected to fail" is exactly'
        + ' what this manifest exists to stop.');
    }
    if (!CITATION_RE.test(e.cause)) {
      throw new Error(`${at}: the \`cause\` must CITE its reason — a source file (\`foo.mjs\` or`
        + ' `foo.mjs:12`) or a spec section (`\u00a710`). Length alone is gameable, and a cause that'
        + ' cites nothing cannot be re-checked against the code when the harness moves.');
    }
  }
  return list;
}

validateExpectations(EXPECTED);

/**
 * THE ABSOLUTE-TOTAL CHECK. Every other guard in this file is relative to what
 * the run reported, so a row that DISAPPEARS from the suite is invisible to all
 * of them. This is the one that is not.
 * @param {Record<string,number>} tally the run summary's own diagnostics
 * @returns {string[]} empty when the battery is the size this manifest was written against
 */
export function checkTotal(tally, expectedTotal = EXPECTED_TOTAL) {
  const got = tally?.tests;
  if (got === undefined) {
    return ['the run printed no `tests <n>` summary diagnostic, so its size could not be checked'
      + ` against the expected ${expectedTotal} — the reporter format changed`];
  }
  if (got !== expectedTotal) {
    return [`the battery reported ${got} tests, not the ${expectedTotal} this manifest was written`
      + ' against — the harness moved. A row was added or REMOVED; re-read the manifest against the'
      + ' current suite (and the pin) rather than editing the number.'];
  }
  return [];
}

/**
 * The comparison, in both directions.
 *
 * @param {Map<string,{outcome:'pass'|'fail'|'skip', reason:string|null}>} observed
 * @param {typeof EXPECTED} expected
 * @returns {{kind:string, name:string, message:string}[]} empty when the run matched
 */
export function compareOutcomes(observed, expected = EXPECTED) {
  const problems = [];
  const listed = new Map(expected.map(e => [e.name, e]));

  for (const e of expected) {
    const got = observed.get(e.name);
    if (!got) {
      problems.push({
        kind: 'row-missing', name: e.name,
        message: 'the harness moved — this row is in the manifest but the run never reported it.'
          + ' Re-read its cause against the current suite before deleting the entry.',
      });
      continue;
    }
    if (got.outcome === 'pass') {
      problems.push({
        kind: 'unexpected-pass', name: e.name,
        message: `the harness moved — this row now passes; delete its entry and re-read its cause: ${e.cause}`,
      });
      continue;
    }
    if (got.outcome !== e.outcome) {
      problems.push({
        kind: 'outcome-changed', name: e.name,
        message: `expected ${e.outcome}, observed ${got.outcome}`
          + (got.reason ? ` (${got.reason})` : ''),
      });
      continue;
    }
    if (e.outcome === 'skip' && got.reason !== e.reason) {
      problems.push({
        kind: 'reason-changed', name: e.name,
        message: `a known skip with a DIFFERENT reason string — the harness changed.\n`
          + `      expected: ${JSON.stringify(e.reason)}\n`
          + `      observed: ${JSON.stringify(got.reason)}`,
      });
    }
  }

  for (const [name, got] of observed) {
    if (listed.has(name) || got.outcome === 'pass') continue;
    problems.push({
      kind: got.outcome === 'skip' ? 'unexpected-skip' : 'unexpected-fail',
      name,
      message: got.outcome === 'skip'
        ? `an UNLISTED skip: ${JSON.stringify(got.reason)}`
        : 'an UNLISTED failure — the shipped docker transport did not satisfy this row',
    });
  }

  return problems;
}
