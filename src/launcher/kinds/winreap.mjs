// THE KILL RELAY'S SCRIPT FOR A WINDOWS HOST, run by Git Bash's own bash. Every other
// target gets `reapscript.mjs`'s. It differs because there
//
// - reading one stuck process's `/proc` entry never returns, and `kill -9` does not end
//   that process. So a background reader does the reading, and the script waits for each
//   of its lines with a limit;
// - every process start costs, so it uses builtins only.
//
// WHAT PROVES THAT A PROCESS IS THE COMMAND'S is the token in its own environment, and
// nothing else: a parent pid, a name or a start time can belong to somebody else.

import { REAP_TAG, SESSION_GRACE_S, TOKEN_VAR, sessionId } from './reapscript.mjs';

// How long one entry may take before its process counts as one that cannot be read.
const READ_LIMIT_S = 1;
// How many such processes are stepped over before the rest is given up.
const MAX_STOPS = 3;

/**
 * The script. It answers one line:
 *
 * | line | means |
 * |---|---|
 * | `CCREAP ok <ended> <read>` | every process was looked at |
 * | `CCREAP partial <ended> <read> <why…>` | something may be left (`readWindowsReap`) |
 * | `CCREAP blind`, exit 3 | no environment could be read at all |
 *
 * AN UNREADABLE PROCESS IS ONLY IN DOUBT IF IT STARTED AFTER THE COMMAND DID. Age is
 * asked after it could not be read and never decides whether to read one: a wrong age
 * then costs a warning, or its absence, and never a process of the command's.
 *
 * With `handle.sid` it is scoped to that session, and hangs it up first, as
 * `buildSessionReapScript` does. The environment is read either way: a session that has
 * already ended would otherwise look like a `/proc` that cannot be read.
 *
 * @param {import('./index.mjs').ExecHandle} handle
 * @param {{ageMs:number, proc?:string}} o  `ageMs`: how long ago the command can have
 *   started, at most. `proc`: where the processes are listed; a test's own folder.
 */
export function buildWindowsReapScript(handle, { ageMs, proc = '/proc' }) {
  return [
    `LC_ALL=C; t='${TOKEN_VAR}=${handle.token}'; s=${handle.sid ? sessionId(handle.sid) : ''}; proc=${proc}`,
    "killed=0; stops=0; skipped=0; unread=; up=0; read -r up _ < /proc/uptime",
    // `uptime` counts hundredths. WSL answers here too, with Linux' ticks.
    `since=$((10#\${up/./}*10-${Math.round(ageMs)})); case $OSTYPE in cygwin|msys) hz=1000 ;; *) hz=100 ;; esac`,
    // One line for each entry: whether it could be read, and a `:` if it was signalled.
    'look() {',
    '  local d v f r hit g=$1; shift',
    '  for d; do',
    '    case " $unread " in *" ${d##*/} "*) echo 0; continue ;; esac',
    '    r=0; hit=; f=',
    '    if [ -n "$s" ]; then read -r f < "$d/stat"; f=(${f##*) }); f=${f[3]}; fi',
    '    while IFS= read -r -d "" v || [ -n "$v" ]; do',
    '      r=1',
    '      if [ "$v" = "$t" ]; then [ "$f" = "$s" ] && kill -$g "${d##*/}" && hit=:; break; fi',
    '    done < "$d/environ"',
    '    echo "$r$hit"',
    '  done',
    '}',
    'sweep() {',
    '  local a b g=$1; set -- "$proc"/[0-9]*; seen=0',
    '  while [ $# -gt 0 ]; do',
    `    if [ $stops -ge ${MAX_STOPS} ]; then skipped=$#; return; fi`,
    '    exec 3< <(look $g "$@" 2>/dev/null); b=$!',
    `    while [ $# -gt 0 ] && read -r -t ${READ_LIMIT_S} -u 3 a; do`,
    '      shift',
    '      case $a in 1*) seen=$((seen+1)) ;; esac',
    '      case $a in *:) killed=$((killed+1)) ;; esac',
    '    done',
    '    exec 3<&-',
    '    if [ $# -gt 0 ]; then kill -9 $b; unread="$unread ${1##*/}"; stops=$((stops+1)); shift; fi',
    '  done 2>/dev/null',
    '}',
    // When each unread process started, asked the same way: that may block as well.
    'started() {',
    '  local p f',
    '  for p in $unread; do',
    '    if [ -e "$proc/$p/stat" ]; then read -r f < "$proc/$p/stat"; f=(${f##*) }); echo "${f[19]}"; else echo 0; fi',
    '  done',
    '}',
    'judge() {',
    '  local p a b ok=1; young=; [ -n "$unread" ] || return',
    '  exec 3< <(started 2>/dev/null); b=$!',
    '  for p in $unread; do',
    `    a=; [ $ok = 0 ] || read -r -t ${READ_LIMIT_S} -u 3 a || ok=0`,
    '    case $a in ""|*[!0-9]*) ;; *) [ $((a*1000/hz)) -ge $since ] || continue ;; esac',
    '    young=$young,$p',
    '  done',
    '  exec 3<&-; [ $ok = 1 ] || kill -9 $b',
    '} 2>/dev/null',
    `blind() { if [ $seen -eq 0 ]; then echo '${REAP_TAG} blind'; exit 3; fi; }`,
    ...(handle.sid ? [
      'sweep HUP; blind; hung=$killed',
      `if [ $hung -gt 0 ]; then sleep ${SESSION_GRACE_S}; sweep 9; killed=$hung; fi`,
    ] : ['sweep 9; blind']),
    'judge',
    'why=${young:+ unread=${young#,}}; [ $skipped -eq 0 ] || why="$why skipped=$skipped"',
    `if [ -n "$why" ]; then how=partial; else how=ok; fi; echo "${REAP_TAG} $how $killed $seen$why"`,
  ].join('\n');
}

const ANSWER = new RegExp(`^${REAP_TAG} (ok|partial) (\\d+) \\d+((?: [a-z]+=[\\w,]+)*)\\n`);

// What each reason of a `partial` answer says to a person.
const REASONS = {
  unread: (pids) => `these processes started after the command and could not be checked: ${pids.split(',').join(', ')}`
    + ' (Stop-Process -Id with the Windows pid from `cat /proc/<pid>/winpid` ends one that is stuck)',
  skipped: (n) => `${n} more processes were not checked, because too many could not be read`,
};

/**
 * What the script answered, or null when there is no whole answer in `stdout`.
 * @param {string} stdout
 * @returns {{ended:number, doubt:string|null}|null}  `doubt` is why something may be left
 */
export function readWindowsReap(stdout) {
  const m = ANSWER.exec(stdout);
  if (!m) return null;
  const [, how, ended, why] = m;
  const doubt = how === 'ok' ? null
    : why.trim().split(' ').map(w => w.split('=')).map(([k, v]) => REASONS[k]?.(v) ?? `${k}=${v}`).join('; ');
  return { ended: Number(ended), doubt };
}
