// THE SHORT FORMS OF cc's TWO LISTINGS (fallback.mjs): one `find` where today's
// command starts several processes per folder. Each runs in the operation's own
// shell, never in the held one, so the reap reaches it.
//
// A form answers what today's command would, byte for byte, or falls back to it:
// `find` failing for any reason is a fallback, never a partial answer.

import { isPlainPath, makeMark, splitAtMark } from './fallback.mjs';
import { MOUNTS_FUNCTION, READ_DIRS_ROOT, READ_DIR_ROOT } from './rootlisting.mjs';

// Where both commands keep their script. In cc's `readDirs`, behind it `$0`, the format, the entry
// fence and the requests (admission.mjs, `readDirs`).
const SCRIPT_AT = 4;
const FENCE_AT = 7;
const REQUESTS_AT = 8;

// One head per request (`m<status>` with find's error for a missing path, `s` for one
// that is not listed, `l` listed, `o` over the fence), then `r`, then everything
// `find` prints: cc's own format behind find's depth, so depth 0 opens a group.
//
//  - `many` stops a huge folder before `find` reads it, on its plain names alone when
//    they are enough: each glob reads the folder. The globs that match nothing count as
//    entries, hence the 3: an `o` is never wrong, and `parse` counts exactly.
//  - A folder is listed as `<path>/.`, which `! -name . -prune` lets `find` descend
//    into; anything else stays a single entry.
//  - `set +f` because today's script globs.
const shortReadDirsScript = (drives) => `${drives ? `${MOUNTS_FUNCTION}\n` : ''}many() {
  d=$1; set -- "$d"/*
  [ $# -gt "$M" ] || { set -- "$@" "$d"/.[!.]* "$d"/..?*; [ $# -gt "$M" ]; }
}
short() {
  F=$1 M=$(($2+3)) add=; shift 2; n=$#
  while [ "$n" -gt 0 ]; do
    a=$1 p=\${1#?} h=s; shift; n=$((n-1))
    if [ ! -e "$p" ] && [ ! -L "$p" ]; then
      e=$(find "$p" -maxdepth 0 2>&1 >/dev/null); r=$?
      [ "$r" = 0 ] && return 1
      printf 'm%s\\0%s\\0' "$r" "$e"; continue
    fi
    case $a in L*) if [ -d "$p" ] && [ ! -L "$p" ]; then
      [ -r "$p" ] && [ -x "$p" ] || return 1
      h=l; if many "$p"; then h=o; fi${drives ? `
      if [ "$a" = ${READ_DIRS_ROOT} ]; then mounts 2>/dev/null || return 1; fi` : ''}
    fi ;; esac
    printf "$h\\\\0"
    case $h$p in l*) p=$p/. ;; ?/.) p=/ ;; esac
    set -- "$@" "$p"
  done
  printf 'r\\0'
  [ $# = 0 ] && return 0
  set -f; set -- "$@" $add
  find "$@" -maxdepth 1 -printf "%d$F" ! -name . -prune 2>/dev/null; r=$?
  set +f; return $r
}
short "$@" && exit 0`;

/**
 * The short form of cc's `readDirs`, in front of today's script, or null when a
 * request is not one it can be given.
 *
 * `parse` turns what the command printed into cc's answer; null when it is not
 * readable as one.
 *
 * @param {string[]} argv  today's command: cc's, or on a host that may be Windows the
 *   completed one (`completeRootListing`)
 * @param {{drives:boolean}} opts  whether it is the completed one
 * @returns {{argv:string[], parse:(stdout:Buffer) => {fellBack:boolean, out:Buffer|null}}|null}
 */
export function shortReadDirs(argv, { drives }) {
  const requests = argv.slice(REQUESTS_AT).map(r => ({ list: r[0] === 'L', path: r.slice(1), root: drives && r === READ_DIRS_ROOT }));
  if (!requests.every(({ path }) => path === '/' || path === '/.' || isPlainPath(path))) return null;
  const mark = makeMark();
  const fence = Number(argv[FENCE_AT]);
  return {
    argv: inFront(argv, shortReadDirsScript(drives), mark),
    parse(stdout) {
      const { fellBack, out } = splitAtMark(stdout, mark);
      return { fellBack, out: fellBack ? out : translate(out, requests, fence) };
    },
  };
}

// One `find` over `/` and the mounts it lacks: `/` itself is not printed, and a mount
// stays a single entry. Its last word is cc's format.
const SHORT_ROOT_READ_DIR = `${MOUNTS_FUNCTION}
for f do :; done
if mounts 2>/dev/null; then
  set -f; find ${READ_DIR_ROOT} $add -maxdepth 1 ! -path ${READ_DIR_ROOT} -printf "$f" -prune 2>/dev/null && exit 0; set +f
fi`;

/**
 * The short form of cc's `readDir` of `/` on a host that may be Windows, in front of
 * today's script. It prints cc's own format, so there is nothing to translate.
 *
 * @param {string[]} argv  today's command (`completeRootListing`)
 * @returns {{argv:string[], parse:(stdout:Buffer) => {fellBack:boolean, out:Buffer}}}
 */
export function shortRootReadDir(argv) {
  const mark = makeMark();
  return { argv: inFront(argv, SHORT_ROOT_READ_DIR, mark), parse: (stdout) => splitAtMark(stdout, mark) };
}

const inFront = (argv, form, mark) => argv.map((a, i) => (i === SCRIPT_AT ? `${form}\nprintf '${mark}'\n${a}` : a));

const nameOf = (path) => (path === '/' ? '/' : path.slice(path.lastIndexOf('/') + 1));

// cc's format from the short form's. LATIN1 throughout: a name is bytes, and need
// not be UTF-8.
function translate(answer, requests, fence) {
  const records = answer.toString('latin1').split('\0');
  // The last record ends in a NUL too.
  if (records.pop() !== '') return null;
  let at = 0;
  const heads = requests.map(() => {
    const head = records[at++];
    return /^m\d+$/.test(head) ? { missing: head.slice(1), error: records[at++] } : { kind: head };
  });
  if (records[at++] !== 'r' || (records.length - at) % 3 !== 0) return null;

  const groups = [];
  for (; at < records.length; at += 3) {
    const [, depth, fields] = /^([01])([\s\S]*)$/.exec(records[at]) ?? [];
    if (depth === undefined || (depth === '1' && groups.length === 0)) return null;
    const entry = { fields, link: records[at + 1], name: records[at + 2] };
    if (depth === '0') groups.push({ self: entry, entries: [] });
    else groups.at(-1).entries.push(entry);
  }
  const asked = heads.filter(h => h.missing === undefined).length;
  // The groups behind the requests' own are the drives.
  const drives = groups.splice(asked);
  if (groups.length !== asked || drives.some(d => d.entries.length > 0)
    || (drives.length > 0 && !requests.some(r => r.root))) return null;

  const parts = [];
  const put = ({ fields, link, name }) => parts.push(fields, '\0', link, '\0', name, '\0');
  for (const [i, { list, path, root }] of requests.entries()) {
    const { missing, error, kind } = heads[i];
    parts.push('#r\0');
    if (missing !== undefined) { parts.push(`#s${missing}\0${error}\0`); continue; }
    if (!(list ? ['s', 'l', 'o'] : ['s']).includes(kind)) return null;
    const { self, entries } = groups.shift();
    if (kind !== 'l' && entries.length > 0) return null;
    put({ ...self, name: Buffer.from(nameOf(path)).toString('latin1') });
    parts.push('#s0\0\0');
    if (kind === 's') continue;
    const all = root ? [...entries, ...drives.map(d => d.self)] : entries;
    if (kind === 'o' || all.length > fence) { parts.push('#o\0'); continue; }
    all.forEach(put);
    parts.push('#l0\0\0');
  }
  return Buffer.from(parts.join(''), 'latin1');
}
