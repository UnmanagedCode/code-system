// THE KILL RELAY'S SCRIPT FOR A WINDOWS HOST, run by Git Bash's own bash. Every other
// target gets `reapscript.mjs`'s. It differs because there
//
// - every process start costs, so the first look uses bash builtins only;
// - `/proc` lists Git Bash's own processes only. A native program is found by a second
//   look, through Windows itself.
//
// WHAT PROVES THAT A PROCESS IS THE COMMAND'S is the token in its own environment, and
// nothing else: a parent pid, a name or a start time can belong to somebody else.

import { shellQuote } from '../fileops.mjs';
import { REAP_TAG, SESSION_GRACE_S, TOKEN_VAR, sessionId } from './reapscript.mjs';

// How often the second look goes over all processes while it still finds some to end: one of them
// may have started another meanwhile.
const NATIVE_PASSES = 5;
// How long it waits for a process it ended to be gone.
const NATIVE_GONE_MS = 1_000;
const NATIVE_TAG = 'CCNATIVE';

// THE SECOND LOOK, a class that PowerShell compiles. `Run` ends every process whose
// start-up environment holds the entry `t`, and answers how many it ended and how many it
// found but could not end.
//
// - ONE HANDLE per process, for reading and for ending it: while it is open, Windows gives
//   the process's number to no other.
// - The environment is a block of `name=value`, each ended by a NUL. One more on both sides
//   makes every entry stand between two, the first and the last as well.
// - The offsets are those of a 64-bit process: its parameters in the PEB, and in those the
//   environment and its size. A 32-bit program has such a block as well.
// - Gone is what counts, not what `TerminateProcess` answers: it fails on a process that is
//   already on its way out.
// - `0x100411`: synchronize, query, read, terminate. A process that refuses it runs as
//   somebody else, or elevated.
// - No single quote and no doubled backslash in it, for the quoting it goes through.
const NATIVE_CLASS = `using System;using System.Diagnostics;using System.Runtime.InteropServices;using System.Text;
public static class CcReap{
[DllImport("kernel32")]static extern IntPtr OpenProcess(int a,bool i,int p);
[DllImport("kernel32")]static extern bool CloseHandle(IntPtr h);
[DllImport("kernel32")]static extern bool TerminateProcess(IntPtr h,uint c);
[DllImport("kernel32")]static extern uint WaitForSingleObject(IntPtr h,uint ms);
[DllImport("kernel32")]static extern bool ReadProcessMemory(IntPtr h,IntPtr a,byte[] b,IntPtr n,out IntPtr r);
[DllImport("ntdll")]static extern int NtQueryInformationProcess(IntPtr h,int c,IntPtr[] b,int n,out int r);
static byte[] Read(IntPtr h,long a,long n){var b=new byte[n];IntPtr r;return ReadProcessMemory(h,(IntPtr)a,b,(IntPtr)n,out r)?b:new byte[8];}
static long Long(IntPtr h,long a){return BitConverter.ToInt64(Read(h,a,8),0);}
static string Env(IntPtr h){var i=new IntPtr[6];int r;if(NtQueryInformationProcess(h,0,i,48,out r)!=0)return "";
long p=Long(h,(long)i[1]+0x20),n=Long(h,p+0x3F0);return n<=0||n>1<<24?"":Encoding.Unicode.GetString(Read(h,Long(h,p+0x80),n));}
public static string Run(string t){string z="\\0";int ended=0,left=0;for(int i=0,hit=1;i<${NATIVE_PASSES}&&hit>0;i++){hit=0;left=0;
foreach(var p in Process.GetProcesses()){var h=OpenProcess(0x100411,false,p.Id);if(h==IntPtr.Zero)continue;
if((z+Env(h)+z).Contains(z+t+z)){TerminateProcess(h,137);if(WaitForSingleObject(h,${NATIVE_GONE_MS})==0)hit++;else left++;}CloseHandle(h);}
ended+=hit;}return "${NATIVE_TAG} "+ended+" "+left;}}`;

/**
 * The script. It answers one line:
 *
 * | line | means |
 * |---|---|
 * | `CCREAP ok <ended> <read>` | every process was looked at |
 * | `CCREAP partial <ended> <read> <why>` | something may be left, and why, for a person to read |
 * | `CCREAP blind`, exit 3 | no environment could be read at all |
 *
 * With `handle.anyProgram` it takes the second look too, and then the first once more if
 * that ended anything: a native program can have started a shell in between.
 *
 * With `handle.sid` it is scoped to that session, and hangs it up first, as
 * `buildSessionReapScript` does. The environment is read either way: a session that has
 * already ended would otherwise look like a `/proc` that cannot be read.
 *
 * @param {import('./index.mjs').ExecHandle} handle
 */
export function buildWindowsReapScript(handle) {
  const entry = `${TOKEN_VAR}=${handle.token}`;
  return [
    `LC_ALL=C; t='${entry}'; s=${handle.sid ? sessionId(handle.sid) : ''}; killed=0; why=`,
    // Behind the inner loop `v` is the token's entry, or empty when there was none.
    'sweep() {',
    '  local d v r f; seen=0',
    '  for d in /proc/[0-9]*; do',
    '    v= r=0',
    '    while IFS= read -r -d "" v || [ -n "$v" ]; do r=1; [ "$v" != "$t" ] || break; done < "$d/environ"',
    '    seen=$((seen+r))',
    '    [ "$v" = "$t" ] || continue',
    '    if [ -n "$s" ]; then read -r f < "$d/stat"; f=(${f##*) }); [ "${f[3]}" = "$s" ] || continue; fi',
    '    kill -$1 "${d##*/}" && killed=$((killed+1))',
    '  done',
    '} 2>/dev/null',
    `sweep ${handle.sid ? 'HUP' : '9'}`,
    `[ $seen -gt 0 ] || { echo '${REAP_TAG} blind'; exit 3; }`,
    ...(handle.sid ? [`[ $killed -eq 0 ] || { hung=$killed; sleep ${SESSION_GRACE_S}; sweep 9; killed=$hung; }`] : []),
    ...(handle.anyProgram ? [nativeLook(entry)] : []),
    `if [ -n "$why" ]; then echo "${REAP_TAG} partial $killed $seen $why"; else echo "${REAP_TAG} ok $killed $seen"; fi`,
  ].join('\n');
}

// PowerShell by its full path, as a name could be anybody's. Not `-EncodedCommand`: security
// products take that for an attack. WSL has a Linux `OSTYPE`, and no such path.
function nativeLook(entry) {
  const command = shellQuote(`$ErrorActionPreference="Stop";Add-Type -TypeDefinition '${NATIVE_CLASS}';[CcReap]::Run("${entry}")`);
  return [
    'case $OSTYPE in cygwin|msys)',
    '  a=$(MSYS_NO_PATHCONV=1 exec "$SYSTEMROOT/System32/WindowsPowerShell/v1.0/powershell.exe"'
      + ` -NoProfile -NonInteractive -Command ${command} </dev/null 2>/dev/null)`,
    `  if [[ $a =~ ^${NATIVE_TAG}" "([0-9]+)" "([0-9]+) ]]; then`,
    '    [ ${BASH_REMATCH[1]} -eq 0 ] || { killed=$((killed+BASH_REMATCH[1])); sweep 9; }',
    '    [ ${BASH_REMATCH[2]} -eq 0 ] || why="${BASH_REMATCH[2]} native Windows programs could not be ended"',
    "  else why='native Windows programs could not be looked for (PowerShell did not answer, or may not compile here)'; fi ;;",
    'esac',
  ].join('\n');
}
