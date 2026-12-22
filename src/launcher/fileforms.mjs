// THE SHORT FORMS OF A FILE OPERATION (fallback.mjs), for a remote whose shell is Git
// Bash on Windows: there a process start costs tens of milliseconds, and these save
// most of them. Elsewhere they save next to nothing, and `shortWrite` is not safe: a
// shell's `printf > file` does not see an error that is reported only at the close.

import { isPlainPath } from './fallback.mjs';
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
