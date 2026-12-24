// THE FAR-SIDE PTY TRAMPOLINE, shared by every kind's terminal: the script a
// pty exec runs ON ITS TARGET, under the terminal, ahead of the program.
//
// One script for `docker`, `ssh` and `host`, for the reason reapscript.mjs is
// one: the far side's obligations are identical whatever carried us there, and
// two copies of a script whose refusals cc branches on would drift. It needs
// `/bin/sh` and the coreutils `stty`, `tty`, `id` and `head` — and checks for
// them itself, refusing `EPTY missing-<tool>`: they are a TERMINAL's needs, so
// they are not in the remote-wide baseline probe (src/baseline.mjs), which
// gates every operation.
//
// WHAT IT OWES, in order (systems-protocol.md §5, "pty exec"):
//  1. A TERMINAL, proved: ssh through a multiplexed master under `PermitTTY no`
//     runs the command with NO tty (measured), so `EPTY` is answered here,
//     whatever the transport.
//  2. The CWD, entered physically; a failure is ENOENT/ENOTDIR/EACCES.
//  3. THE ENVIRONMENT, IN-BAND. With the terminal raw and `-echo`, it prints
//     `<nonce> OVERLAY` and reads exactly <N> bytes from the terminal: the
//     launcher's `overlayBlob` — the overlay, the plumbing, then `TERM`, as
//     shell-quoted `export` lines. NOTHING OF THE OVERLAY IS EVER AN ARGV
//     ELEMENT, here or on the host: /proc/<pid>/cmdline is world-readable.
//     FAIL CLOSED: if the terminal cannot be made raw and `-echo` it refuses
//     `EPTY stty` BEFORE asking — the blob never meets a cooked, echoing tty —
//     and a read short of <N> bytes is `EPTY overlay`, never a start without
//     the environment.
//  4. The PROGRAM, pre-checked the way execvp would resolve it — on the
//     overlay's PATH, read in a subshell so this script's own tools never run
//     under the overlay — so a missing one is ENOENT, a present but unrunnable
//     one EACCES, before anything counts as started. No argv means the target
//     user's login shell, from the passwd database.
//  5. The SIZE, set before the program starts.
//  6. THE MARKER — `<nonce> STARTED <tty> <sid>` — after which every byte is the
//     program's. The launcher discards everything up to and including it.
//  7. The blob applied — only now, and only where the program inherits it —
//     and the program EXEC'D AS GIVEN (`exec "$@"`): no `env(1)`, so an
//     `argv[0]` containing `=` is a program, never an assignment.
//
// THE EXIT CODE IS THE LAST THING PRINTED in `child` mode, as a window title,
// `ESC ] 0 ; <nonce> EXIT <code> BEL`: the client's own exit status can be its own (ssh's
// 255) or 0 for whatever ran (a Windows host). A client that ends without it was cut off.
// The `exec` mode has nothing left to print it, and its client is the program's parent.
//
// Every refusal is ONE LINE, `<nonce> <CODE>`, so the nonce — the launcher's
// per-terminal secret — is what makes a marker ours and not something a login
// profile printed.
//
// THE CONSOLE FORM (`viaConsole`) is for a terminal on a Windows host, where a
// console host stands between this script and ssh. It redraws a screen instead of
// passing bytes on, and ssh's exit status is 0 for whatever ran there (both measured,
// .wiki/gotchas/pty-transport.md). So:
//  - EVERY MARKER IS A WINDOW TITLE, `ESC ] 0 ; <marker> BEL`: a printed line may be
//    wrapped, repainted or never sent, and a title comes through whole.
//  - THE PROGRAM WAITS FOR ONE BYTE after `STARTED`, so one that clears the screen
//    cannot take the marker with it. The terminal stays raw until then.
//  - NO SIZE IS SET: ssh has set it.
//  - THE ENVIRONMENT IS TYPED as one line of ASCII (`typedBlob`).

import { shellQuote } from '../fileops.mjs';
import { cdOperand } from './config.mjs';

// What the plumbing rides ahead of the trampoline on `ssh` and `host`.
export const PTY_ENV_BIN = '/usr/bin/env';

// cc's own rule for an environment name (`ENV_NAME_RE`, src/systems/execWrap.ts),
// and exactly what a POSIX shell can `export`.
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// The codes the trampoline can answer before a start. EPTY is protocol-level —
// the target could not give us a working terminal — and may carry a one-word
// detail; the rest are the spawn failure's FS code (§8).
export const MARKER_CODES = ['EPTY', 'ENOENT', 'ENOTDIR', 'EACCES'];

// The tools the trampoline runs before the program, each checked up front.
export const TRAMPOLINE_TOOLS = ['stty', 'tty', 'id', 'head'];

const ESC = '\x1b';
const BEL = '\x07';

// Positional parameters: <nonce> <cwd> <cols> <rows> <mode> <N> <argv…>, where
// <N> is the blob's byte count — a length, never a value.
//
// Its own variables are `_ccp_`-prefixed and never exported. The blob is
// `eval`ed in exactly two places: inside the `$( )` that reads PATH for the
// pre-check (a subshell, which runs nothing under the overlay), and right before the exec —
// in the program's own subshell in `child` mode, where the trampoline stays
// as its parent: `trap :` (a no-op handler, not `''`, which a child would
// inherit as an IGNORED signal) keeps ^C and the program's own `kill 0` from ending
// it, and it reports the program's status — 128+n for a signal, which is all a shell
// can report.
function trampolineScript(viaConsole) {
  // One marker: `text` is a printf format whose first `%s` is the nonce.
  const title = (text, args = '') => `printf '\\033]0;${text}\\007' "$_ccp_n"${args}`;
  const mark = (text, args = '') => (viaConsole ? title(text, args) : `printf '${text}\\n' "$_ccp_n"${args}`);
  const forConsole = (...lines) => (viaConsole ? lines : []);
  const forOthers = (...lines) => (viaConsole ? [] : lines);
  return [
    '_ccp_n=$1',
    `[ -t 0 ] || { ${mark('%s EPTY')}; exit 1; }`,
    `for _ccp_x in ${TRAMPOLINE_TOOLS.join(' ')}; do`,
    `  command -v "$_ccp_x" >/dev/null 2>&1 || { ${mark('%s EPTY missing-%s', ' "$_ccp_x"')}; exit 1; }`,
    'done',
    'if ! { [ -n "$2" ] && cd -P -- "$2"; } 2>/dev/null; then',
    '  if [ -z "$2" ] || [ ! -e "$2" ]; then _ccp_e=ENOENT; elif [ ! -d "$2" ]; then _ccp_e=ENOTDIR; else _ccp_e=EACCES; fi',
    `  ${mark('%s %s', ' "$_ccp_e"')}; exit 1`,
    'fi',
    '_ccp_c=$3 _ccp_r=$4 _ccp_m=$5 _ccp_v=$6',
    'shift 6',
    `{ _ccp_g=$(stty -g) && stty raw -echo; } 2>/dev/null || { ${mark('%s EPTY stty')}; exit 1; }`,
    mark('%s OVERLAY'),
    // `x` survives `$( )`'s trailing-newline strip; a failed `head` leaves none.
    '_ccp_b=$(head -c "$_ccp_v" && echo x) || _ccp_b=',
    '_ccp_b=${_ccp_b%x}',
    ...forOthers('stty "$_ccp_g"'),
    // Bytes, not characters: a value may be UTF-8.
    '_ccp_l=$(LC_ALL=C; printf %s "${#_ccp_b}")',
    `[ "$_ccp_l" = "$_ccp_v" ] || { ${mark('%s EPTY overlay')}; exit 1; }`,
    '_ccp_p=$(eval "$_ccp_b"; printf \'%sx\' "$PATH"); _ccp_p=${_ccp_p%x}',
    'if [ "$#" -gt 0 ]; then',
    '  _ccp_0=$1 _ccp_e=',
    '  case $_ccp_0 in',
    '  */*) if [ ! -e "$_ccp_0" ]; then _ccp_e=ENOENT; elif [ -d "$_ccp_0" ] || [ ! -x "$_ccp_0" ]; then _ccp_e=EACCES; fi ;;',
    '  \'\') _ccp_e=ENOENT ;;',
    '  *) _ccp_e=ENOENT _ccp_rest=$_ccp_p',
    '    while :; do',
    '      _ccp_d=${_ccp_rest%%:*}; [ -n "$_ccp_d" ] || _ccp_d=.',
    '      if [ -f "$_ccp_d/$_ccp_0" ] && [ -x "$_ccp_d/$_ccp_0" ]; then _ccp_e=; break; fi',
    '      [ -e "$_ccp_d/$_ccp_0" ] && _ccp_e=EACCES',
    '      case $_ccp_rest in *:*) _ccp_rest=${_ccp_rest#*:} ;; *) break ;; esac',
    '    done ;;',
    '  esac',
    `  [ -z "$_ccp_e" ] || { ${mark('%s %s', ' "$_ccp_e"')}; exit 1; }`,
    'else',
    '  _ccp_u=$(id -u) _ccp_s=',
    '  while IFS=: read -r _ccp_x _ccp_x _ccp_id _ccp_x _ccp_x _ccp_x _ccp_sh; do',
    '    [ "$_ccp_id" = "$_ccp_u" ] && { _ccp_s=$_ccp_sh; break; }',
    '  done < /etc/passwd',
    '  set -- "${_ccp_s:-${SHELL:-/bin/sh}}" -l',
    'fi',
    ...forOthers('stty cols "$_ccp_c" rows "$_ccp_r" 2>/dev/null'),
    '_ccp_t=$(tty)',
    // The session id: field 4 after the LAST `)` of /proc/$$/stat (a comm may hold
    // one). Empty where there is no /proc, and the reap then falls back to the
    // whole token.
    '{ read -r _ccp_st < /proc/$$/stat; } 2>/dev/null || _ccp_st=',
    '_ccp_st=${_ccp_st##*\\)}; _ccp_st=${_ccp_st# }; _ccp_st=${_ccp_st#* }; _ccp_st=${_ccp_st#* }; _ccp_st=${_ccp_st#* }',
    mark('%s STARTED %s %s', ' "$_ccp_t" "${_ccp_st%% *}"'),
    // The launcher's go, then a clean screen.
    ...forConsole('head -c 1 >/dev/null', 'stty "$_ccp_g"', "printf '\\033[H\\033[2J\\033[3J'"),
    'if [ "$_ccp_m" = child ]; then',
    '  trap : INT QUIT TERM',
    '  ( eval "$_ccp_b"; exec "$@" )',
    '  _ccp_e=$?',
    `  ${title('%s EXIT %s', ' "$_ccp_e"')}`,
    '  exit "$_ccp_e"',
    'fi',
    'eval "$_ccp_b"',
    'exec "$@"',
  ].join('\n');
}

const SCRIPT = trampolineScript(false);
const CONSOLE_SCRIPT = trampolineScript(true);
// What the console form waits for behind `STARTED`.
const GO = Buffer.from('\n');

/**
 * A terminal's far-side command, for a kind to wrap in its client, and what the launcher
 * types when the far side prints each marker (`findMarker`'s `kind`). The command carries
 * the environment's LENGTH only.
 *
 * @param {import('./index.mjs').PtyRequest} req
 * @param {{mode:'exec'|'child', viaConsole?:boolean}} o
 *   `viaConsole` picks the console form, for a terminal on a Windows host.
 * @returns {{command:string[], answers:{overlay:Buffer, started?:Buffer}}}
 */
export function trampoline({ nonce, cwd, cols, rows, argv, overlay }, { mode, viaConsole = false }) {
  const blob = viaConsole ? typedBlob(overlay) : overlay;
  return {
    command: ['/bin/sh', '-c', viaConsole ? CONSOLE_SCRIPT : SCRIPT, 'sh', nonce, cdOperand(cwd), String(cols), String(rows),
      mode, String(blob.length), ...(argv ?? [])],
    answers: { overlay: blob, ...(viaConsole ? { started: GO } : {}) },
  };
}

/**
 * The environment the program gets, as the trampoline reads it in-band:
 * `export NAME='value'` lines, applied in order, so a later entry wins — the
 * caller puts the overlay first, then the plumbing, then `TERM`. Every name
 * must match ENV_NAME_RE; the caller has validated them.
 * @param {[string, string][]} entries
 * @returns {Buffer}
 */
export function overlayBlob(entries) {
  // Validated HERE as well as by every caller: the trampoline `eval`s this, so
  // a name outside the rule would be command execution on the target.
  for (const [k, v] of entries) {
    if (!ENV_NAME_RE.test(k)) throw new Error(`overlayBlob: ${JSON.stringify(k)} is not an environment name`);
    if (typeof v !== 'string' || v.includes('\0')) throw new Error(`overlayBlob: the value of ${k} is not a NUL-free string`);
  }
  return Buffer.from(entries.map(([k, v]) => `export ${k}=${shellQuote(v)}\n`).join(''), 'utf8');
}

/**
 * `overlayBlob`'s bytes as they are typed into a Windows console: one ASCII line
 * that `eval`s to them.
 * - A CR is spelled as `$1` of a function, because Git Bash ignores a literal one in
 *   script text. Not as a variable: the blob or the host may set one of any name.
 *   Every CR in a blob stands inside single quotes.
 * - The function is unset before and after: one the host exports under that name stays
 *   exported when it is defined again, with every value of the blob in its body.
 * @param {Buffer} blob
 * @returns {Buffer}
 */
export function typedBlob(blob) {
  const text = blob.toString('latin1');
  const script = text.includes('\r')
    ? `unset -f _ccp_f\n_ccp_f() {\n${text.replaceAll('\r', `'"$1"'`)}}\n_ccp_f "$(printf '\\r')"\nunset -f _ccp_f\n`
    : text;
  return Buffer.from(`eval "$(echo ${Buffer.from(script, 'latin1').toString('base64')}|base64 -d)"\n`);
}

/**
 * The trampoline's next marker in what the terminal has printed so far, or
 * null. `end` is the offset just past it. `command` and `overlay` ask for the answer of
 * that name in the kind's plan;
 * `started` means everything from `end` is the program's.
 * @returns {{kind:'started', tty:string, sid:string, end:number}
 *          |{kind:'command'|'overlay', end:number}
 *          |{kind:'error', code:string, detail:string|null, end:number}|null}
 */
export function findMarker(text, nonce) {
  const re = new RegExp(`${nonce} (?:STARTED ([^\\s\\x07]+) ?(\\d*)|(COMMAND|OVERLAY)|(${MARKER_CODES.join('|')})(?: ([\\w-]+))?)(?:\\r*\\n|\\x07)`);
  const m = re.exec(text);
  if (!m) return null;
  const end = m.index + m[0].length;
  if (m[3]) return { kind: m[3].toLowerCase(), end };
  return m[4] ? { kind: 'error', code: m[4], detail: m[5] ?? null, end } : { kind: 'started', tty: m[1], sid: m[2], end };
}

/**
 * TAKES THE EXIT TITLE OUT OF A `child` TERMINAL'S OUTPUT, wherever its bytes are
 * split. What could still become the title is held back until more arrives, and what
 * follows it is dropped: the client's or the console host's own farewell.
 */
export class ExitTitle {
  #open;
  #whole;
  #held = '';
  #code = null;

  constructor(nonce) {
    this.#open = `${ESC}]0;${nonce} EXIT `;
    this.#whole = new RegExp(`${ESC}\\]0;${nonce} EXIT (\\d{1,3})${BEL}`);
  }

  /**
   * @param {Buffer} chunk
   * @returns {{out:Buffer, code:number|null}} the program's bytes, and its exit code
   *   once the title has arrived
   */
  push(chunk) {
    if (this.#code !== null) return { out: Buffer.alloc(0), code: this.#code };
    const text = this.#held + chunk.toString('latin1');
    this.#held = '';
    const m = this.#whole.exec(text);
    if (m) {
      this.#code = Number(m[1]);
      return { out: Buffer.from(text.slice(0, m.index), 'latin1'), code: this.#code };
    }
    // Only its first byte is an ESC, so only the last one can have begun it.
    const at = text.lastIndexOf(ESC);
    const cut = at !== -1 && this.#mayBecome(text.slice(at)) ? at : text.length;
    this.#held = text.slice(cut);
    return { out: Buffer.from(text.slice(0, cut), 'latin1'), code: null };
  }

  #mayBecome(tail) {
    return tail.length <= this.#open.length
      ? this.#open.startsWith(tail)
      : tail.startsWith(this.#open) && /^\d{1,3}$/.test(tail.slice(this.#open.length));
  }

  /** What was held back, which no more bytes will complete. */
  flush() {
    const held = Buffer.from(this.#held, 'latin1');
    this.#held = '';
    return held;
  }
}

/**
 * Whether another session can set the size of the far terminal `tty`. Not that of a
 * Windows console: ssh's own window change is the resize there.
 */
export const resizable = (tty) => !/^\/dev\/cons\d+$/.test(tty);

/**
 * The resize relay's far-side script: set the far terminal's size directly,
 * because docker's and ssh's own relay of a resize is asynchronous and loses
 * the race to the next keystroke (measured). The tty is the marker's own.
 */
export function buildResizeScript(tty, cols, rows) {
  return `stty -F ${shellQuote(tty)} cols ${Number(cols)} rows ${Number(rows)}`;
}
