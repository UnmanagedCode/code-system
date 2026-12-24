// HOW WORDS BECOME THE ONE STRING THE FAR SHELL READS.
//
// THE ONE THING SSH DOES NOT SHARE WITH DOCKER: `docker exec` takes an ARGV,
// while `ssh` takes a SHELL STRING — everything after the destination is joined
// with spaces and re-parsed by the remote user's login shell. Measured: passing
// `/bin/sh -c 'pwd; echo $CC_REMOTE'` as separate argv elements ran
// `/bin/sh -c pwd` and then evaluated `echo $CC_REMOTE` in the LOGIN shell,
// where it was unset. So the whole remote command is built ONCE by
// `remoteCommand` (each word through `wireQuote`, behind one leading space) and
// handed over as a SINGLE argv element. Git Bash on Windows rewrites and cuts that
// string before it parses it: `wireQuote` spells around the first, `commandDelivery`
// goes round the second. cmd.exe, Windows' own login shell, cannot parse it at all
// and runs pieces of it: `commandDelivery` is also what keeps every string away
// from it, and what starts Git Bash there instead.
// See .wiki/gotchas/ssh-controlmaster-transport.md for every measurement.

import { shellQuote } from '../fileops.mjs';

// THE ONE PLACE an ssh remote command string is made. Every builder hands it
// WORDS, never a pre-joined string.
// The leading space: Win32-OpenSSH, with Git Bash as its default shell, drops every
// argument after the first word of a command that BEGINS with `'` (measured),
// and shellQuote always opens with one. A POSIX login shell skips leading
// blanks, so Linux targets parse the identical argv.
//
// NO LITERAL CR IN IT, because Git Bash ignores one in script text. Words holding
// one go as a single word, spelled for a POSIX shell with `$2` for each CR, that
// a `/bin/sh` puts back together. The login shell never spells a CR itself:
// `"$( )"` is not fish syntax before 3.4, and later versions lose track of the
// quotes that follow it.
export function remoteCommand(words) {
  if (words.some(w => String(w).includes('\r'))) {
    const inner = words.map(w => shellQuote(w).replaceAll('\r', `'"$2"'`)).join(' ');
    return remoteCommand([POSIX_SHELL, '-c', CR_SCRIPT, 'sh', inner]);
  }
  return ` ${words.map(wireQuote).join(' ')}`;
}

export const POSIX_SHELL = '/bin/sh';
// `$1` the command, `$2` a CR. No shell variables, for the reason given at
// `CHDIR_SCRIPT`; `exec`, so the far process tree is the one without it.
const CR_SCRIPT = 'set -- "$1" "$(printf "\\r")"; eval "exec $1"';

// ONE SPELLING, EXACT ON EVERY HOST WE SERVE. `shellQuote`'s, except that these
// backslashes leave the single quotes, each as `"\\"`:
// - a run of two or more: Git Bash's runtime halves it, unless a `"` follows it
//   directly, and fish reads `\\` as an escape inside single quotes;
// - one in front of a `'` or at the end of the word: there it would stand before
//   a closing quote, which fish reads as an escaped one, and the text after it
//   would run as commands.
// POSIX shells and fish read `"\\"` alike. A word with no backslash is spelled as
// `shellQuote` spells it, and so is a lone backslash anywhere else.
export function wireQuote(word) {
  // Every second piece is a run the pattern caught.
  return String(word).split(/(\\{2,}|\\(?='|$))/)
    .map((piece, i) => (i % 2 === 1 ? '"\\\\"'.repeat(piece.length) : shellQuote(piece)))
    .join('');
}

// ABSOLUTE, all of them. One layer of resolution is unavoidable and is stated
// rather than hidden — ssh hands our single string to the remote user's LOGIN
// shell, which tokenizes it — but everything after that point depends on
// neither side's PATH. `/bin/bash` is also exactly what our baseline probe
// requires (`[ -x /bin/bash ]`, src/baseline.mjs), so two kinds cannot answer
// the same probe with different interpreters.
//
// `/bin/sh` ENTERS THE CWD and `env` COMPOSES THE ENVIRONMENT. `env --chdir` is
// GNU coreutils >= 8.28 only, so BusyBox, BSD and older GNU targets would fail
// every exec; `RUN_SCRIPT` and `CHDIR_SCRIPT` need only a POSIX `/bin/sh` and an
// `env` that honours `-i` and `--`.
export const SHELL_INTERPRETER = '/bin/bash';
export const ENV_BIN = '/usr/bin/env';
// `/bin/sh` (not the login shell) for the reason fileops uses it: no profile
// output ahead of the script's first line. Also the reap relay's shell.
export const REAP_SHELL = '/bin/sh';
export const CHDIR_SHELL = '/bin/sh';

// Our exit code and the opening bytes of stderr when the cwd cannot be entered.
// The marker is OURS and opens stderr at byte 0, so it survives the 512-byte
// head `classifyFailure` is handed however long the cwd is; the login shell's
// own `cd` wording (which varies by shell) only ever follows it.
export const CHDIR_EXIT = 125;
export const CHDIR_REFUSED = 'code-system: cannot change directory to ';

// ENTERS A FILE SHELL'S CWD and becomes that shell, which frames every operation
// itself. The positional parameters are `<dir> [-i] -- <assignments…> <command…>`.
// - `-P`: physical resolution, as chdir(2) does through `symlink/..`.
// - The first `cd` has stderr discarded and the marker is printed FIRST. The
//   second `cd` runs inside `$( )`, so it changes no state; it only borrows the
//   shell's own diagnostic for the message.
// - NO shell variables: one already exported by the far side's environment
//   would be changed here and inherited by the command.
// - `$1` is positional after `-c <string> <$0>`: sh parses no options there.
// - No `'`, `!` or newline, so the login shell's single tokenization is the only
//   transformation the script undergoes.
export const CHDIR_SCRIPT = '[ -n "$1" ] && cd -P -- "$1" 2>/dev/null || { printf "'
  + `${CHDIR_REFUSED}%s: %s\\n" "$1" "$(cd -P -- "$1" 2>&1)" >&2; exit ${CHDIR_EXIT}; }; shift; `
  + `exec ${ENV_BIN} "$@"`;

// RUNS AN EXEC'S COMMAND, stays its parent, and prints the marks of completion.mjs
// round it, because ssh's own exit status does not prove how the command ended: 255 is
// also ssh's for a connection that is gone, and Win32-OpenSSH answers 0 for a shell that
// was killed. The positional parameters are `<nonce>` and then `CHDIR_SCRIPT`'s, whose
// rules for the text and for `cd` hold here too.
// - The command runs in a SUBSHELL that `exec`s it, so its signals and open files are
//   what they are without this script. Its stderr goes round the group through fd 3; the
//   group's own is discarded, as a shell prints `Killed` and the whole command line there,
//   token included.
// - `trap :` keeps this shell alive through a command's `kill 0`. A subshell puts a
//   trapped signal back, so the command inherits nothing.
// - `command cd`: a function named `cd` that the environment brings is not `cd`.
// - Each mark is one short write with no newline, so nothing lands inside it. The end
//   mark on stdout may fail, when that is closed; the client then reports a loss.
export const RUN_SCRIPT = 'trap : HUP INT QUIT TERM; printf "\\001CC%s+" "$1" >&2; '
  + '{ if [ -n "$2" ] && command cd -P -- "$2" 2>/dev/null; then '
  + `(shift 2; exec ${ENV_BIN} "$@") 2>&3 3>&-; `
  + `else printf "${CHDIR_REFUSED}%s: %s\\n" "$2" "$(command cd -P -- "$2" 2>&1)" >&3; (exit ${CHDIR_EXIT}); fi; `
  + 'set -- "$1" "$?"; } 3>&2 2>/dev/null; '
  + 'printf "\\001CC%s-%s;" "$1" "$2" 2>/dev/null; printf "\\001CC%s-%s;" "$1" "$2" >&2; exit "$2"';
