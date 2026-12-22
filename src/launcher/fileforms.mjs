// THE SHORT FORMS OF A FILE OPERATION (fallback.mjs), for a remote whose shell is Git
// Bash on Windows: there a process start costs tens of milliseconds, and these save
// most of them. Elsewhere they save next to nothing, and `shortWrite` is not safe: a
// shell's `printf > file` does not see an error that is reported only at the close.

import { isPlainPath, makeMark, splitAtMark } from './fallback.mjs';
import { shellQuote } from './fileops.mjs';

// The largest body, as the shell reads it, that rides inside a command.
export const SHORT_WRITE_MAX_BYTES = 32 * 1024;

/** The exit status of a `shortWrite` whose shell is not Git Bash: do not offer it again. */
export const NOT_GIT_BASH = 76;

// `data` as a `printf` format between single quotes: printable ASCII as it is and every
// other byte in octal, so no byte means anything to the shell, to `printf` or to a
// locale. A leading `-` would be read as an option.
function printfFormat(data) {
  let s = '';
  for (let i = 0; i < data.length; i++) {
    const b = data[i];
    if (b === 0x25) s += '%%';
    else if (b < 0x20 || b > 0x7e || b === 0x27 || b === 0x5c || (b === 0x2d && i === 0)) {
      s += `\\${b.toString(8).padStart(3, '0')}`;
    } else s += String.fromCharCode(b);
    if (s.length > SHORT_WRITE_MAX_BYTES) return null;
  }
  return s;
}

/**
 * A small atomic write as an op of two steps (channel.mjs → `buildOpCommand`), or null
 * when it is not one this form can do. The held shell writes the file itself, so only
 * `chmod` and `mv` are started.
 *
 * A status of 0 with `mark` printed is a write that was done; any other below
 * `SIGNAL_EXIT_BASE` is one that changed nothing and left nothing, and says only that
 * today's command has to be asked.
 *
 * NO SIZE CHECK: the body is part of a command the shell parses whole or not at all, so
 * a cut connection cannot shorten it, and `printf` reports a full disk.
 *
 * @param {{path:string, tmpPath:string, mode:number|null, data:Buffer, mark:string}} o
 * @returns {{steps:Function}|null}
 */
export function shortWrite({ path, tmpPath, mode, data, mark }) {
  if (data.length > SHORT_WRITE_MAX_BYTES || !isPlainPath(path)) return null;
  const body = printfFormat(data);
  if (body === null) return null;
  const d = shellQuote(path.slice(0, path.lastIndexOf('/')) || '/');
  const p = shellQuote(path);
  const chmod = mode === null || mode === undefined
    ? null
    : ['chmod', (mode & 0o7777).toString(8).padStart(4, '0'), '--', tmpPath];
  return {
    steps: (start) => ({
      prepare: `cc_rc=75 cc_ok= cc_made=
case $OSTYPE in cygwin|msys)
  if [ -d ${d} ] && [ -w ${d} ] && [ ! -d ${p} ]; then
    cc_made=1
    if printf '${body}' > ${shellQuote(tmpPath)}; then
      ${chmod ? start(chmod) : ':'}; cc_c=$?
      if [ "$cc_c" = 0 ]; then cc_ok=1; elif [ "$cc_c" -ge 128 ]; then cc_rc=$cc_c; fi
    fi
  fi ;;
*) cc_rc=${NOT_GIT_BASH} ;; esac`,
      commit: `if [ "$cc_ok" ]; then ${start(['mv', '-f', '--', tmpPath, path])}; cc_rc=$?; fi`,
      finish: `if [ "$cc_rc" = 0 ]; then printf '${mark}\\n'
elif [ "$cc_made" ]; then ${start(['rm', '-f', '--', tmpPath])}; fi`,
    }),
  };
}

// ── the whole-file read ──────────────────────────────────────────────

const BLOCK = 512;

/**
 * The largest archive a short read may be, in KiB: the file, padded to whole blocks,
 * with its header, the two blocks that end an archive and, for a long name, the entry
 * that carries it. So the largest file is a little smaller. `tar` stops there by itself,
 * and a file that does not fit costs that much extra and is then read by today's script.
 */
export const SHORT_READ_ARCHIVE_KIB = 512;

/**
 * A whole-file read as one `tar`, in front of today's read script, which runs when
 * `tar` is missing or fails for any reason: a file that changed under it, one whose
 * archive is over the bound, an option it does not know.
 *
 * `parse` answers `{fellBack:true, out}` with what today's script printed, or the file;
 * `file` is null when the output is not a whole one.
 *
 *  - `--no-unquote`: a backslash in the name is not an escape.
 *  - `--numeric-owner`: no account lookup, which a domain machine can be slow at.
 *  - `-h`: a link is read as the file it names.
 *  - `TAR_OPTIONS` is emptied, for it could change the mode that is stored.
 *
 * @param {{path:string, script:string}} o
 * @returns {{script:string, parse:(stdout:Buffer) => {fellBack:boolean, out:Buffer,
 *   file:{size:number, mode:number, data:Buffer}|null}}}
 */
export function shortRead({ path, script }) {
  const mark = makeMark();
  return {
    script: `LC_ALL=C; export LC_ALL
p=${shellQuote(path)}
if [ -f "$p" ] && [ -r "$p" ] && command -v tar >/dev/null; then
  TAR_OPTIONS= tar --no-unquote --numeric-owner --format=gnu -b64 -ML${SHORT_READ_ARCHIVE_KIB} -chPf - -- "$p" 2>/dev/null && exit 0
fi
printf '${mark}'
${script}`,
    parse(stdout) {
      const { fellBack, out } = splitAtMark(stdout, mark);
      return { fellBack, out, file: fellBack ? null : oneFile(out) };
    },
  };
}

// A number in a tar header: octal text, or big-endian behind a first byte of 0x80.
function tarNumber(field) {
  if (field[0] === 0x80) return Number(BigInt(`0x${field.subarray(1).toString('hex')}`));
  const text = field.toString('latin1').replace(/[\0 ]+$/, '').trimStart();
  return /^[0-7]+$/.test(text) ? parseInt(text, 8) : NaN;
}

// The one regular file of a GNU archive, or null when it is not all there. A long name
// comes ahead of it, in an entry of its own.
function oneFile(tar) {
  let at = 0;
  for (;;) {
    const head = tar.subarray(at, at + BLOCK);
    if (head.length < BLOCK || head.toString('latin1', 257, 262) !== 'ustar') return null;
    const sum = head.reduce((n, b, i) => n + (i >= 148 && i < 156 ? 0x20 : b), 0);
    if (tarNumber(head.subarray(148, 156)) !== sum) return null;
    const size = tarNumber(head.subarray(124, 136));
    if (!Number.isSafeInteger(size)) return null;
    const start = at + BLOCK;
    const end = start + Math.ceil(size / BLOCK) * BLOCK;
    const type = String.fromCharCode(head[156]);
    if (type === 'L' || type === 'K') { at = end; continue; }
    const mode = tarNumber(head.subarray(100, 108));
    const after = tar.subarray(end, end + BLOCK);
    if (type !== '0' || Number.isNaN(mode) || after.length < BLOCK || after.some(b => b !== 0)) return null;
    return { size, mode: 0o100000 | (mode & 0o7777), data: tar.subarray(start, start + size) };
  }
}
