// `listEntries`: look up, or look up and list, many paths with one script around one
// `find` (cc's docs/systems-protocol.md §6.1). A request to the script is `S<path>`,
// look up, or `L<path>`, look up and list. The shell sorts them by what is there, and
// one `find` then answers for all of it, each record naming the path it started from.
//
// The script prints fields, each with a NUL behind it:
//
//   per request, in order   m error        not there
//                           s start        looked up
//                           l start        looked up and listed
//                           o start        looked up; too many entries to list
//                           x start error  looked up; the folder cannot be opened
//   d start                 a drive to add to the listing of `/`
//   r, then records         `RECORD`, from the one `find`
//   e status                its exit status
//   f start there error     a folder it could not list; `there` is empty if it is gone
//   the done mark           nothing was cut
//
// They are read as latin1, so names stay the bytes they are.

import { doneMark, makeNonce, shellQuote } from './fileops.mjs';
import { ProtocolError, classifyStderr } from './protocol.mjs';

const RECORD = '%d\\0%H\\0%y\\0%m\\0%s\\0%T@\\0%l\\0%f\\0';

// `%y` to the type bits of `st_mode`. Any other letter has none.
const TYPE_BITS = { f: 0o100000, d: 0o040000, l: 0o120000, b: 0o060000, c: 0o020000, p: 0o010000, s: 0o140000 };

// The spellings of `/` cc lists it by. All go to the script as `ROOT_REQUEST`: from a
// plain `/` it would make `//.`, a network path on Windows.
const ROOT = /^\/(\.\/)*\.?$/;
const ROOT_REQUEST = 'L/.';

// IT RUNS IN THE HELD SHELL ITSELF, so it never exits, and leaves
// no option and no exported variable behind. Process
// starts are what costs on Windows, so the shell's own tests sort the requests, and a
// `find` of its own is started only for a path they call absent or closed, for its words.
// - A start named "." is one to list (`-prune` stops at any other), so `x/.` is looked
//   up as `x/`.
// - `M`: `many` counts a pattern that matches nothing as one entry, and has three.
// - `exec` in a substitution saves bash a process.
// - A `find` that did not run, or was ended by a signal, says nothing: that is `bad`.
const SORT = `many() {
  d=$1; set -- "$d"/*
  [ $# -gt "$M" ] || { set -- "$@" "$d"/.[!.]* "$d"/..?*; [ $# -gt "$M" ]; }
}
ran() { [ "$r" -le 1 ] || bad="find ended with status $r: $e"; }
fails() { e=$(LC_ALL=C exec find "$@" 2>&1 >/dev/null); r=$?; ran; [ "$r" != 0 ]; }
n=$# bad= add=
while [ "$n" -gt 0 ]; do
  a=$1; p=\${a#?}; shift; n=$((n-1))
  if [ ! -e "$p" ] && [ ! -L "$p" ] && fails "$p" -maxdepth 0; then
    printf 'm\\0%s\\0' "$e"; continue
  fi
  q=$p; case $q in */.) q=\${q%.} ;; esac
  case $a in L*) ;; *) printf 's\\0%s\\0' "$q"; set -- "$@" "$q"; continue ;; esac
  if [ ! -d "$p" ] || [ -L "$p" ]; then
    printf 's\\0%s\\0' "$q"; set -- "$@" "$q"
  elif { [ ! -r "$p" ] || [ ! -x "$p" ]; } && fails "$p/." -mindepth 1 -maxdepth 1; then
    printf 'x\\0%s\\0%s\\0' "$q" "$e"; set -- "$@" "$q"
  elif [ "$M" ] && many "$p"; then
    printf 'o\\0%s\\0' "$q"; set -- "$@" "$q"
  else
    printf 'l\\0%s\\0' "$p/."; set -- "$@" "$p/."
  fi
done`;

// GIT BASH resolves `/c` and lists what is in it, but a listing of `/` names neither it
// nor any other mount without a directory entry, and cc takes a name a listing lacks for
// absent. `mounts` sets `add` to them, a blank before each, and fails when they cannot
// be read, which must never pass for a `/` without drives.
// - Left out: a drive that is not ready, `/` itself, a mount below another folder, and a
//   name `/proc/mounts` escapes. A name the listing has is not added again.
// - `$add` is expanded unquoted under `set -f`: a word from `read` holds no blank.
const DRIVES = `mounts() {
  set -- /* /.[!.]*
  s=" $* " add=
  while read -r _ m _; do
    case $m in ''|/|[!/]*|/*/*|*\\\\*) continue ;; esac
    case $s in *" $m "*) continue ;; esac
    if [ -e "$m" ]; then add="$add $m" s="$s$m "; fi
  done < /proc/mounts
}
mounts || bad='the mounts could not be read'
set -f
for m in $add; do printf 'd\\0%s\\0' "$m"; done`;

const FIND = `printf 'r\\0'
r=0
[ $# = 0 ] || { LC_ALL=C find "$@" $add -maxdepth 1 -printf '${RECORD}' ! -name . -prune 2>/dev/null; r=$?; }
set +f
printf 'e\\0%s\\0' "$r"`;

// After a failed `find`, each folder is asked again for its errors alone. `listingError`
// says which of them count.
const RECHECK = `if [ "$r" != 0 ]; then
  for d do
    case $d in */.) ;; *) continue ;; esac
    e=$(LC_ALL=C find "$d" -mindepth 1 -maxdepth 1 -printf '%.0s' 2>&1); r=$?; ran
    [ "$r" != 0 ] || continue
    there=; [ ! -d "$d" ] || there=1
    printf 'f\\0%s\\0%s\\0%s\\0' "$d" "$there" "$e"
  done
fi`;

function buildListScript(requests, { maxEntries, drives, mark }) {
  return [
    `M=${maxEntries === undefined ? '' : maxEntries + 3}`,
    `set -- ${requests.map(shellQuote).join(' ')}`,
    SORT,
    ...(drives ? [DRIVES] : []),
    FIND,
    RECHECK,
    `if [ "$bad" ]; then echo "$bad" >&2; (exit 1); else printf '${mark}'; fi`,
  ].join('\n');
}

const unreadable = (why) => new ProtocolError('EUNKNOWN', `the listing could not be read: ${why}`);
const bytes = (latin1) => Buffer.from(latin1, 'latin1');

// The code comes from the words behind the last `: ` alone: in front of it may stand a
// path, which must not decide it.
const failure = (error) => ({
  code: classifyStderr(error.slice(error.lastIndexOf(': ') + 1)),
  message: bytes(error).toString('utf8'),
});

// What says only that an entry has vanished, in a folder still there, is no failure of the
// listing: null when nothing else was said.
function listingError(there, error) {
  if (!there) return error;
  const lines = error.split('\n').filter((line) => !line.endsWith(': No such file or directory'));
  return lines.length > 0 ? lines.join('\n') : null;
}

function entryOf({ type, perms, size, time, link }) {
  const t = /^(-?)(\d+)(?:\.(\d+))?$/.exec(time);
  if (!t || !/^[0-7]+$/.test(perms) || !/^\d+$/.test(size)) throw unreadable('an entry is malformed');
  const seconds = Number(t[1] + t[2]);
  return {
    mode: (TYPE_BITS[type] ?? 0) + Number.parseInt(perms, 8),
    size: Number(size),
    // Before 1970 the fraction would count the other way. cc refuses the entry anyway.
    mtimeSec: t[1] ? Math.min(-1, seconds) : seconds,
    mtimeNsec: t[1] ? 0 : Number((t[3] ?? '').slice(0, 9).padEnd(9, '0')),
    ...(type === 'l' ? { targetB64: bytes(link).toString('base64') } : {}),
  };
}

// What the script printed: one head per request, the drives, and by start what `find`
// found there and which folders it could not list.
function parseFields(stdout, mark) {
  const fields = stdout.toString('latin1').split('\0');
  if (fields.pop() !== mark) throw unreadable('it is not whole');
  let at = 0;
  const next = () => {
    if (at === fields.length) throw unreadable('a field is missing');
    return fields[at++];
  };
  const heads = [];
  const drives = [];
  for (let tag = next(); tag !== 'r'; tag = next()) {
    if (tag === 'm') heads.push({ tag, error: next() });
    else if (tag === 'x') heads.push({ tag, start: next(), error: next() });
    else if (tag === 'd') drives.push(next());
    else if (['s', 'l', 'o'].includes(tag)) heads.push({ tag, start: next() });
    else throw unreadable('it has an unknown part');
  }
  const found = new Map();
  let group = null;
  let depth = next();
  for (; depth === '0' || depth === '1'; depth = next()) {
    const [start, type, perms, size, time, link, name] = [next(), next(), next(), next(), next(), next(), next()];
    const entry = entryOf({ type, perms, size, time, link });
    if (depth === '0') {
      group = { start, entry, name, children: [] };
      // A path asked for twice is found twice.
      if (!found.has(start)) found.set(start, group);
    } else if (group?.start === start) group.children.push({ nameB64: bytes(name).toString('base64'), ...entry });
    else throw unreadable('an entry belongs to no folder');
  }
  if (depth !== 'e') throw unreadable('it has an unknown part');
  const status = Number(next());
  const failed = new Map();
  while (at < fields.length) {
    if (next() !== 'f') throw unreadable('it has an unknown part');
    const [start, there, words] = [next(), next(), next()];
    const error = listingError(there, words);
    if (error !== null) failed.set(start, error);
  }
  return { heads, drives, found, status, failed };
}

/**
 * Look up, or look up and list, each of `paths`.
 *
 * @param {(op:{script:string}) => Promise<{code:number, stdout:Buffer, stderr:string}>} run
 * @param {object} o
 * @param {{path:string, list?:boolean}[]} o.paths  absolute, handed on as they are
 * @param {number} [o.maxEntries]
 * @param {boolean} [o.drives]  whether a listing of `/` is to be completed with a Windows host's drives
 * @returns {Promise<{entry?:object, children:object[], over?:true, code?:string, message?:string}[]>}
 *   one answer per path, in order, in the words of §6.1's frames; rejects when there is
 *   no answer for all of them
 */
export async function listEntries(run, { paths, maxEntries, drives = false }) {
  const requests = paths.map(({ path, list }) => (list && ROOT.test(path) ? ROOT_REQUEST : `${list ? 'L' : 'S'}${path}`));
  const mark = doneMark(makeNonce());
  const script = buildListScript(requests, { maxEntries, drives: drives && requests.includes(ROOT_REQUEST), mark });
  const res = await run({ script });
  if (res.code !== 0) throw Object.assign(unreadable(res.stderr.trim() || `exit ${res.code}`), { exitCode: res.code, stderr: res.stderr });

  const { heads, drives: added, found, status, failed } = parseFields(res.stdout, mark);
  if (heads.length !== requests.length) throw unreadable('it does not answer every path');
  if (status > 1) throw unreadable(`find ended with status ${status}`);

  return heads.map(({ tag, start, error }, i) => {
    if (tag === 'm') return { children: [], ...failure(error) };
    const group = found.get(start);
    if (!group) {
      if (status !== 1) throw unreadable('a path has no entry');
      // It was there when the script looked first.
      return { children: [], code: 'ENOENT', message: `'${paths[i].path}': No such file or directory` };
    }
    const { entry } = group;
    if (tag === 's') return { entry, children: [] };
    if (tag === 'x') return { entry, children: [], ...failure(error) };
    if (failed.has(start)) return { entry, children: [], ...failure(failed.get(start)) };
    const children = [...group.children];
    if (requests[i] === ROOT_REQUEST) {
      for (const drive of added.map((d) => found.get(d))) {
        if (drive) children.push({ nameB64: bytes(drive.name).toString('base64'), ...drive.entry });
      }
    }
    if (tag === 'o' || (maxEntries !== undefined && children.length > maxEntries)) return { entry, children: [], over: true };
    return { entry, children };
  });
}
