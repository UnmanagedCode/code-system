// readFile and writeFile, DERIVED OVER `exec` — one implementation for every
// kind.
//
// WHY DERIVED RATHER THAN `docker cp` / `scp`: the target must satisfy cc's
// POSIX/GNU baseline anyway, because cc's own derived operations (`stat`,
// `readDir`, `realpath`, …) are `exec` frames against that toolchain
// (docs/systems-protocol.md §1, §7). `base64` is therefore ALREADY REQUIRED on
// every supported target, so a copy primitive buys no capability at all — only
// a second code path with its own tar-wrapper semantics (and, for scp, its own
// auth path) to keep correct. cc's own docker sanity check maps these two to
// "`cat` / `cat >`, with a companion `stat` for size/mode"
// (systems-protocol.md §11). Deriving here gives both kinds one
// implementation and makes the mode/atomic/exclusive rules a single piece of
// code cards 2026-0003 and 2026-0004 inherit for free.
//
// THE FAR-SIDE SCRIPTS NORMALISE THEIR OWN FAILURE TEXT to POSIX strerror
// tails. Shells disagree — `set -C` gives "cannot overwrite existing file" on
// bash and "File exists" on dash, and dash's redirect failure says "Directory
// nonexistent" where bash says "No such file or directory" — while cc's
// classifier matches on the TAIL. cc's callers branch on the resulting codes
// ("create the file unless it already exists" is written as catch-EEXIST), so
// testing the condition explicitly and emitting the exact tail ourselves is
// what keeps the codes deterministic across every target shell.

import { randomBytes } from 'node:crypto';
import {
  BINARY_SNIFF_BYTES, FS_ERROR_CODES, MAX_FILE_BYTES, ProtocolError, classifyStderr,
} from './protocol.mjs';
import { SIGNAL_EXIT_BASE } from './completion.mjs';

// Single-quote for `sh -c`. Everything we interpolate is a path or a number
// from a frame, so nothing may be allowed to reach the shell as syntax.
export function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// The header the read script prints before the payload, so a host-side parse
// never has to guess where `stat`'s output ends and the file's bytes begin.
const STAT_TAG = 'CCSTAT';
const HEADER = new RegExp(`^${STAT_TAG} ([0-9a-f]+) (\\d+) (\\d+)$`);

// HOW OUR OWN REFUSALS ARE CLASSIFIED, and why not by stderr text.
//
// `classifyStderr` matches a strerror tail ANYWHERE in stderr, and our scripts
// interpolate the requested path into their own failure lines — so a file
// literally named `.../Is a directory` would misclassify an ENOENT, and cc's
// callers branch on these codes. Exit codes are no better: the same noclobber
// failure is exit 2 on dash and exit 1 on bash (measured on this host).
//
// So each script carries a PER-CALL NONCE and tags its own refusals
// `CCERR-<nonce> <CODE>`. A path cannot contain a nonce it has never seen, so
// the tag is unspoofable, and matching it anywhere in stderr means we do not
// depend on whether the shell wrote its own message first. Anything untagged is
// the far side's own tool talking, and falls through to `classifyStderr` — which
// is the right reader for text we did not write.
const ERR_TAG = 'CCERR';

// TWO PROPERTIES MAKE THE TAG UNFORGEABLE, and both are easy to destroy by
// accident. Neither is decoration:
//
//  1. GENERATED PER CALL, AFTER THE PATH IS KNOWN. cc fixes the path in its
//     request frame before this runs, so a pre-existing filename cannot contain
//     a nonce that did not exist when the file was named. Hoisting this to
//     module scope, or memoising it per remote, makes forgery possible.
//  2. NEVER REUSED, and wide enough that guessing is infeasible (48 bits per
//     call). A repeated nonce is a nonce an attacker has already seen.
//
// Pinned by tests/fileops.test.mjs → "the nonce is fresh per call and never
// reused".
export function makeNonce() {
  return randomBytes(6).toString('hex');
}

// A tagged refusal: the machine-readable tag, then the human/POSIX tail cc's
// own classifier would also accept.
function refuseLine(nonce, code, fmt, arg) {
  return `printf '${ERR_TAG}-${nonce} ${code}\\n${fmt}\\n' ${arg} >&2; exit 2`;
}

// The completion mark, carrying the call's nonce. Exit status 0 is not proof
// that a script reached its end, because some ssh servers (Win32-OpenSSH) report
// it for one killed by SIGKILL. A write prints the mark as its last line. A read
// puts it in the payload's byte stream, ahead of the encoder, before the file's
// bytes and again behind them: the second arrives only if `tail` and every later
// stage succeeded, and the first shows that nothing decodable is ahead of them.
const DONE_TAG = 'CCDONE';
export const doneMark = (nonce) => `${DONE_TAG}-${nonce}`;

let tmpSeq = 0;

export function tempNameFor(targetPath) {
  return `${targetPath}.${process.pid}.${tmpSeq++}.tmp`;
}

// Where a plain write receives its payload: `/tmp` and not beside the target,
// whose directory may be unwritable and whose name may already be too long to
// extend.
function stagingName() {
  return `/tmp/cc-write-${randomBytes(16).toString('hex')}`;
}

export function buildReadScript({ path, offset = 0, length = null, maxBytes = MAX_FILE_BYTES, nonce = makeNonce() }) {
  const p = shellQuote(path);
  const off = Number.isFinite(offset) ? Math.max(0, Math.trunc(offset)) : 0;
  const wantExpr = length === null || length === undefined
    ? `want=$((size - ${off})); if [ "$want" -lt 0 ]; then want=0; fi`
    : `want=${Math.max(0, Math.trunc(length))}`;
  const refuse = (code, fmt, arg) => refuseLine(nonce, code, fmt, arg);
  const mark = doneMark(nonce);
  return [
    'LC_ALL=C; export LC_ALL',
    `p=${p}`,
    // Order matters: existence first (a broken symlink is ENOENT because -e
    // follows), then directory, then readability.
    `if [ ! -e "$p" ]; then ${refuse('ENOENT', '%s: No such file or directory', '"$p"')}; fi`,
    `if [ -d "$p" ]; then ${refuse('EISDIR', '%s: Is a directory', '"$p"')}; fi`,
    `if [ ! -r "$p" ]; then ${refuse('EACCES', '%s: Permission denied', '"$p"')}; fi`,
    // -L follows symlinks, matching fs.stat. %f is the RAW mode so the type
    // bits survive; %s is the whole file's size, which is what
    // readFileResult.size means regardless of the range returned.
    `st=$(stat -L -c '%f %s' -- "$p") || exit 1`,
    'set -- $st',
    'mode=$1; size=$2',
    wantExpr,
    // Refused BEFORE a byte is transferred.
    `if [ "$want" -gt ${maxBytes} ]; then ${refuse('EFBIG', `%s bytes requested, above the ${maxBytes}-byte protocol cap`, '"$want"')}; fi`,
    `printf '${STAT_TAG} %s %s %s\\n' "$mode" "$size" "$want"`,
    // Nothing follows the pipeline, so the script's status is `base64`'s own.
    `if [ "$want" -gt 0 ]; then { printf '${mark}'; tail -c +${off + 1} -- "$p" && printf '${mark}'; }`
      + ` | head -c $((want + ${2 * mark.length})) | base64; fi`,
  ].join('\n');
}

// `bytes` is the DECODED size of the payload, and every mode checks it: a
// transfer cut mid-way is an ordinary end of input on the far side, and
// `base64 -d` exits 0 when it falls on a 4-character boundary. A cut stream is
// always a prefix, so the size is enough.
export function buildWriteScript({ path, bytes, mode = null, atomic = false, exclusive = false, tmpPath, nonce = makeNonce() }) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new TypeError(`buildWriteScript needs the payload's size in bytes; got ${bytes}`);
  }
  const p = shellQuote(path);
  const refuse = (code, fmt, arg) => refuseLine(nonce, code, fmt, arg);
  const lines = ['LC_ALL=C; export LC_ALL', `p=${p}`, `d=$(dirname -- "$p")`];

  if (exclusive) {
    // A cheap pre-check for the common case. It is NOT the guarantee — see the
    // `set -C` below, which is.
    // `-L` too: a dangling symlink exists, and `-e` follows it.
    lines.push(`if [ -e "$p" ] || [ -L "$p" ]; then ${refuse('EEXIST', '%s: File exists', '"$p"')}; fi`);
  }
  if (atomic) {
    // An atomic write CREATES THE PARENT DIRECTORY (systems-protocol.md §6).
    lines.push(`[ -d "$d" ] || mkdir -p -- "$d" 2>/dev/null`);
  }
  lines.push(
    `if [ ! -d "$d" ]; then`,
    `  if [ -e "$d" ]; then ${refuse('ENOTDIR', '%s: Not a directory', '"$d"')}; fi`,
    `  ${refuse('ENOENT', '%s: No such file or directory', '"$d"')}`,
    `fi`,
    `if [ -d "$p" ]; then ${refuse('EISDIR', '%s: Is a directory', '"$p"')}; fi`,
  );

  const chmod = mode === null || mode === undefined
    ? null
    : (mode & 0o7777).toString(8).padStart(4, '0');

  const rmTmp = `rm -f -- "$t"`;
  const orUndo = (undo) => `|| { rc=$?; ${undo}; exit $rc; }`;
  // Undo BEFORE printing the refusal: with the connection gone, writing to
  // stderr can kill the shell.
  const verify = (v, undo, outcome) => `[ "$(stat -c %s -- "$${v}")" = ${bytes} ]`
    + ` || { ${undo}; ${refuse('ETRANSPORT', `%s: the payload did not fully arrive; ${outcome}`, '"$p"')}; }`;
  const needDir = `if [ ! -w "$d" ]; then ${refuse('EACCES', '%s: Permission denied', '"$d"')}; fi`;

  if (atomic) {
    // Temp-then-rename, so a reader never sees a torn write — and the rename is
    // what makes `mode` PRESERVING: chmod lands on the temp before it is
    // installed, so an edited script does not come back 0644 and silently stop
    // being executable.
    lines.push(
      needDir,
      `t=${shellQuote(tmpPath)}`,
      `base64 -d > "$t" ${orUndo(rmTmp)}`,
      verify('t', rmTmp, 'the file was not changed'),
      ...(chmod ? [`chmod ${chmod} -- "$t" ${orUndo(rmTmp)}`] : []),
      `mv -f -- "$t" "$p" ${orUndo(rmTmp)}`,
    );
  } else if (exclusive) {
    // THE ACTUAL GUARANTEE, and the reason the pre-check above is not enough.
    // Testing `-e` and then truncating in a separate command is check-then-act:
    // a writer creating the target in between would be TRUNCATED rather than
    // refused, which is precisely the lost update `exclusive` exists to prevent
    // ("callers catch EEXIST; that is how 'create if absent' stays safe against
    // a concurrent writer", systems-protocol.md §6). cc's own reference
    // provider gets this from the syscall, with `fs.writeFile(..., {flag:'wx'})`.
    //
    // `set -C` (noclobber) is the shell's O_EXCL and was measured honoured by
    // both dash and bash on this host. The two disagree on the message AND on
    // the exit code, which is exactly why the tag above carries the verdict.
    const rmTarget = `rm -f -- "$p"`;
    lines.push(
      needDir,
      `made=`,
      `set -C`,
      // `made` is set INSIDE the redirected group, so it is empty only when
      // noclobber refused the redirect: that separates someone else's file
      // (EEXIST, never delete) from our own partial one (delete).
      `{ made=1; base64 -d; } > "$p"`,
      `rc=$?`,
      `set +C`,
      `if [ -z "$made" ]; then`,
      `  if [ -e "$p" ] || [ -L "$p" ]; then ${refuse('EEXIST', '%s: File exists', '"$p"')}; fi`,
      `  exit $rc`,
      `fi`,
      `if [ "$rc" -ne 0 ]; then ${rmTarget}; exit $rc; fi`,
      verify('p', rmTarget, 'the file was not created'),
      ...(chmod ? [`chmod ${chmod} -- "$p" || exit $?`] : []),
    );
  } else {
    lines.push(
      `if [ -e "$p" ]; then`,
      `  if [ ! -w "$p" ]; then ${refuse('EACCES', '%s: Permission denied', '"$p"')}; fi`,
      `else`,
      `  ${needDir}`,
      `fi`,
      // Received aside, then copied OVER the target rather than renamed onto it,
      // which keeps an existing file's mode, inode and symlink, as
      // fs.writeFile does.
      `t=${shellQuote(tmpPath)}`,
      // The staging path is in a shared directory, so an entry present when the
      // write starts is never written to: the existence test covers every kind.
      // For one swapped in between the test and the open, `set -C` refuses a
      // regular file or a link to one, but not a link to a device or a FIFO;
      // the random name is what protects against that.
      //
      // Status 100 is reached only when nothing was opened (the redirect on a
      // group, unlike one on `exec`, does not end the shell), which separates an
      // entry that is not ours from our own partial file. It also assumes
      // `base64` never exits 100 itself. The subshell confines `umask` so a new
      // target gets its normal mode; `exec` saves a process on bash.
      `( umask 077; set -C; [ ! -e "$t" ] && [ ! -L "$t" ] && { exec base64 -d >&3; } 3> "$t"; exit 100 )`
        + ` || { rc=$?; if [ "$rc" -ne 100 ]; then ${rmTmp}; exit $rc; fi;`
        + ` if [ -e "$t" ] || [ -L "$t" ]; then`
        + ` ${refuse('EUNKNOWN', '%s: the staging path already exists; the file was not changed', '"$t"')}; fi;`
        + ` exit $rc; }`,
      verify('t', rmTmp, 'the file was not changed'),
      `cat -- "$t" > "$p" ${orUndo(rmTmp)}`,
      rmTmp,
      ...(chmod ? [`chmod ${chmod} -- "$p" || exit $?`] : []),
    );
  }
  // Reached only past every step above, each of which exits on failure.
  lines.push(`printf '${doneMark(nonce)}\\n'`);
  return lines.join('\n');
}

// Read our own verdict off the tagged line if the script emitted one, and strip
// the tag from the stderr we report — cc surfaces that text to a user, and the
// marker is our plumbing.
function readTag(stderr, nonce) {
  const marker = `${ERR_TAG}-${nonce} `;
  const lines = String(stderr ?? '').split('\n');
  let code = null;
  const kept = [];
  for (const line of lines) {
    if (code === null && line.startsWith(marker)) {
      const c = line.slice(marker.length).trim();
      // THE ACCEPTED SET IS THE MIRROR'S, not the set our scripts emit, and it
      // is deliberately wider: the per-call nonce is what authenticates a tag
      // as ours, so this check's job is rejecting garbage after the marker, not
      // enumerating our emissions. Narrowing it to an explicit list would make
      // a `refuseLine` call with an unlisted code leak the CCERR marker into
      // the stderr cc shows a user. The `refuse(...)` call sites above own the
      // emitting set.
      if (FS_ERROR_CODES.includes(c) || c === 'EFBIG' || c === 'ETRANSPORT') { code = c; continue; }
    }
    kept.push(line);
  }
  return { code, stderr: kept.join('\n') };
}

// The codes a caller acts on as facts about the path: "absent", and it may create the
// file, or "already there". The scripts test for each and tag it, so without a tag the
// words came from something else: a login profile, the transport, a killed tool.
const TAGGED_ONLY = new Set(['ENOENT', 'ENOTDIR', 'EEXIST']);

function refuse(stderr, exitCode, nonce, fallbackMessage) {
  const { code: tagged, stderr: text } = readTag(stderr, nonce);
  const detail = text.trim() || fallbackMessage;
  // A tagged line is OUR script speaking, and it is authoritative. Untagged
  // text is the far side's own tool, which is what classifyStderr is for.
  const said = classifyStderr(text);
  const code = tagged ?? (TAGGED_ONLY.has(said) ? 'EUNKNOWN' : said);
  return new ProtocolError(code, detail, { exitCode, stderr: text });
}

// The file's bytes out of the encoded payload, or `null` when it fails the check.
// Behind the opening mark there is either the closing mark, last and after at
// most `want` bytes, or no mark (`head` cuts the closing one off a full range)
// and exactly `want` bytes and a mark's length. Without a closing mark only the
// count is proven.
function completePayload(encoded, want, nonce) {
  if (want === 0) return Buffer.alloc(0);
  const mark = Buffer.from(doneMark(nonce));
  // The decoder ignores the line breaks `base64` wraps with.
  const got = Buffer.from(encoded.toString('latin1'), 'base64');
  if (!got.subarray(0, mark.length).equals(mark)) return null;
  const body = got.subarray(mark.length);
  const end = body.indexOf(mark);
  if (end === -1) return body.length === want + mark.length ? body.subarray(0, want) : null;
  return end === body.length - mark.length && end <= want ? body.subarray(0, end) : null;
}

// Never `ENOENT`: the script has already seen the file, and cc reads that code
// as "absent" and may create it, while stderr noise can easily contain the text.
function unfinishedRead(path, exitCode, stderr) {
  const text = String(stderr ?? '');
  const said = text.trim();
  const code = classifyStderr(text) === 'EACCES' ? 'EACCES' : said ? 'EUNKNOWN' : 'ETRANSPORT';
  return new ProtocolError(code, `read of '${path}' did not complete${said ? `: ${said}` : ''}`,
    { exitCode, stderr: text });
}

// `isBinary` is OF THE RETURNED RANGE, not of the file: a ranged read from an offset
// answers about that range (systems-protocol.md §6).
const readAnswer = ({ size, mode, data }) => ({
  size, mode, isBinary: data.subarray(0, BINARY_SNIFF_BYTES).includes(0), data,
});

/**
 * `short` puts a short form of a whole-file read in front of the script (fileforms.mjs →
 * `shortRead`); `onFellBack()` is told when one did not do it. The script's answer, from
 * behind the form or from an op of its own, is then the read's.
 *
 * @param {(req:{script:string, stdinData?:Buffer|null, short?:object|null}) => Promise<{code:number, stdout:Buffer, stderr:string, short?:true}>} runExec
 * @returns {Promise<{size:number, mode:number, isBinary:boolean, data:Buffer}>}
 */
export async function readFileOp(runExec, {
  path, offset = 0, length = null, signal = null, short = null, onFellBack = null,
}) {
  const nonce = makeNonce();
  const script = buildReadScript({ path, offset, length, nonce });
  const form = !offset && length === null ? short?.({ path, script }) ?? null : null;
  let { code, stdout, stderr, short: formed } = await runExec({
    script, signal, short: form && { script: form.script },
  });
  if (formed) {
    const { fellBack, out, file } = form.parse(stdout);
    if (code === 0 && file) return readAnswer(file);
    // Killed, by its status: the script never ran, so what there is came from the form.
    if (!fellBack && code !== 0) {
      throw out.length > 0 ? unfinishedRead(path, code, stderr)
        : refuse(stderr, code, nonce, `read of '${path}' failed with exit ${code}`);
    }
    onFellBack?.();
    if (fellBack) stdout = out;
    else ({ code, stdout, stderr } = await runExec({ script, signal }));
  }
  const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout));
  const nl = out.indexOf(0x0a);
  const head = HEADER.exec(out.subarray(0, Math.max(nl, 0)).toString('utf8'));
  if (!head) {
    // A refusal of our own keeps its code even when it arrives with exit 0.
    if (code !== 0 || readTag(stderr, nonce).code) {
      throw refuse(stderr, code, nonce, `read of '${path}' failed with exit ${code}`);
    }
    throw new ProtocolError('EUNKNOWN',
      `read of '${path}' produced an unreadable header: ${out.subarray(0, 120).toString('utf8')}`,
      { exitCode: code, stderr: String(stderr ?? '') });
  }
  const mode = parseInt(head[1], 16);
  const size = Number(head[2]);
  const data = completePayload(out.subarray(nl + 1), Number(head[3]), nonce);
  if (code !== 0 || data === null) throw unfinishedRead(path, code, stderr);
  return readAnswer({ size, mode, data });
}

/**
 * `short` makes a short form of an atomic write (fileforms.mjs → `shortWrite`), or
 * answers null; `onFellBack(code)` is told when one did not do it. The script then runs
 * as a second op, and its answer is the write's.
 *
 * @param {(req:{script:string, stdinData?:Buffer|null, short?:object|null}) => Promise<{code:number, stdout:Buffer, stderr:string, short?:true}>} runExec
 */
export async function writeFileOp(runExec, {
  path, data, mode = null, atomic = false, exclusive = false, signal = null, short = null, onFellBack = null,
}) {
  if (atomic && exclusive) {
    // An atomic write ends in a rename, which overwrites by definition, so the
    // combination has no honest meaning.
    throw new ProtocolError('EUNKNOWN', `'atomic' and 'exclusive' are mutually exclusive on a write to '${path}'`);
  }
  if (data.length > MAX_FILE_BYTES) {
    throw new ProtocolError('EFBIG', `write to '${path}' exceeds the ${MAX_FILE_BYTES}-byte protocol cap`);
  }
  const nonce = makeNonce();
  const tmpPath = atomic ? tempNameFor(path) : stagingName();
  const script = buildWriteScript({ path, mode, atomic, exclusive, nonce, bytes: data.length, tmpPath });
  // The payload rides to the far side as base64 on the command's stdin — never
  // through argv, which has a length limit and would put file bytes into a
  // process listing. A short form writes it with the held shell's own `printf`, which
  // is no process.
  const stdinData = Buffer.from(data.toString('base64'), 'utf8');
  const form = atomic ? short?.({ path, tmpPath, mode, data, mark: doneMark(nonce) }) ?? null : null;
  let res = await runExec({ script, stdinData, signal, short: form });
  if (res.short && res.code < SIGNAL_EXIT_BASE && (res.code !== 0 || !res.stdout.includes(doneMark(nonce)))) {
    onFellBack?.(res.code);
    res = await runExec({ script, stdinData, signal });
  }
  const { code, stdout, stderr } = res;
  if (code !== 0) throw refuse(stderr, code, nonce, `write to '${path}' failed with exit ${code}`);
  // Matched anywhere in stdout: a login shell may print a banner ahead of it.
  if (!String(stdout).includes(doneMark(nonce))) {
    // A refusal of our own that arrived with exit 0 still says what happened.
    if (readTag(stderr, nonce).code) throw refuse(stderr, code, nonce, `write to '${path}' did not report completion`);
    throw new ProtocolError('ETRANSPORT',
      `write to '${path}' did not report completion; the target may or may not have been written`,
      { exitCode: code, stderr: String(stderr ?? '') });
  }
}
