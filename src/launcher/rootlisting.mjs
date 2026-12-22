// cc's LISTING OF `/`, COMPLETED for a Windows host.
//
// Git Bash resolves `/c` and lists its contents, but a listing of `/` does not
// name it, nor any other mount that has no directory entry. cc reads a listing as
// complete: a name it lacks is absent, and a mirror drops what it held there
// (systems-protocol.md §7). So the two commands cc lists a directory with get the
// missing names added, in the format they asked for. `/proc/mounts` names them and
// the shell reads it without starting a process.

import { ProtocolError } from './protocol.mjs';

// How cc spells `/` as the directory to list: `readDir`'s operand, and a list
// request of `readDirs`.
export const READ_DIR_ROOT = '/./.';
export const READ_DIRS_ROOT = 'L/.';

// Sets `add` to the mounts a listing of `/` lacks, a blank before each, and fails when
// `/proc/mounts` cannot be read. A caller expands `$add` unquoted under `set -f`: a
// word from `read` holds no blank.
//
//  - A mount that cannot be stat'd (a drive that is not ready) is left out.
//  - Skipped: `/` itself, a mount below another folder, and a name `/proc/mounts`
//    escapes. A name the listing already holds is not added again.
export const MOUNTS_FUNCTION = `mounts() {
  set -- /* /.[!.]*
  s=" $* " add=
  while read -r _ m _; do
    case $m in ''|/|[!/]*|/*/*|*\\\\*) continue ;; esac
    case $s in *" $m "*) continue ;; esac
    if [ -e "$m" ]; then add="$add $m" s="$s$m "; fi
  done < /proc/mounts
}`;

// A shell function in front of the real `find`, for `find /./. … -printf FORMAT`.
//
// EVERY CALL MUST STAND IN A SUBSHELL, `$(…)` or a side of a pipe, as every `find`
// in cc's `readDirs` script does, or be the script's last command: for any other
// folder the function EXECS, so that listing costs no process more than without it,
// and for `/` it leaves `set -f` on.
//
//  - A failing `find`, or an unreadable `/proc/mounts`, fails the listing. It must
//    never pass for a `/` without drives.
//  - The count (`-printf .`) holds what the listing does: cc holds it against its limit.
export const FIND_FUNCTION = `${MOUNTS_FUNCTION}
find() {
  [ "$1" = ${READ_DIR_ROOT} ] || exec find "$@"
  command find "$@" || return
  for f do :; done
  mounts || return
  [ "$add" ] || return 0
  set -f
  if [ "$f" = . ]; then printf '%.0s.' $add
  else command find $add -maxdepth 0 -printf "$f" 2>/dev/null; fi
  return 0
}`;

/**
 * The argv to send for `argv`, a frame `admits` (admission.mjs) named `op`, on a
 * host that may be Windows. Unchanged unless it lists `/`.
 *
 * A command of cc's that lists `/` and that the admission table does not know
 * THROWS: it cannot be completed, and sent as it is it would say the drives are gone.
 *
 * @param {string|undefined} op  undefined when the table names no operation
 * @param {string[]} argv
 * @returns {string[]}
 */
export function completeRootListing(op, argv) {
  if (!argv.some(a => a === READ_DIR_ROOT || a === READ_DIRS_ROOT)) return argv;
  const [env, locale, ...command] = argv;
  if (op === 'readDir') return [env, locale, 'sh', '-c', `${FIND_FUNCTION}\nfind "$@"`, 'sh', ...command.slice(1)];
  if (op === 'readDirs') {
    const [sh, dashC, script, ...rest] = command;
    return [env, locale, sh, dashC, `${FIND_FUNCTION}\n${script}`, ...rest];
  }
  if (op === undefined && env === 'env' && locale === 'LC_ALL=C') {
    throw new ProtocolError('EUNKNOWN', "code-conductor lists '/' with a command this version of code-system does not"
      + ' know, so on a Windows host the drives would be missing from it. Nothing was run. Update code-system.');
  }
  return argv;
}
