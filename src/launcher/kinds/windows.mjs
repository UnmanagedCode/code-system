// WHAT IS SPECIAL ABOUT A WINDOWS HOST reached over ssh: which login shell answers there,
// and the words for one that cannot be used.

import { NOT_STARTED } from '../completion.mjs';

export const HOST_LINE = `printf 'HOST\\t%s\\n' "$(uname -sr 2>/dev/null)"`;

// The value of the LAST HOST line, or undefined when there is none: `HOST_LINE`
// runs after anything else in its script, so a login banner that starts with `HOST`
// cannot decide.
function hostValue(stdout) {
  let found;
  for (const line of String(stdout ?? '').split('\n')) {
    const [tag, value = ''] = line.split('\t');
    if (tag === 'HOST') found = value;
  }
  return found;
}

/**
 * Which kind of login shell a POSIX shell's answer came through.
 * `posix` LIFTS EVERY PROTECTION against cmd.exe, so it is said only of a machine
 * that is not Windows. Cygwin and WSL (a Linux whose release names Microsoft) are
 * Windows machines: their sshd may answer with cmd.exe tomorrow. An empty answer
 * says nothing, and neither does output with no HOST line.
 * @param {Buffer|string} stdout  output carrying `HOST_LINE`'s line
 * @returns {'posix'|'git-bash'|undefined}
 */
export function loginShellFrom(stdout) {
  const value = hostValue(stdout)?.trim();
  if (!value) return undefined;
  return /^(MINGW|MSYS|CYGWIN)|microsoft/i.test(value) ? 'git-bash' : 'posix';
}

/** Whether a stored `baseline.loginShell` says the host is a Windows machine. */
export const isWindows = (loginShell) => loginShell === 'git-bash' || loginShell === 'cmd';

// ── a login shell that cannot be used ────────────────────────────────

// `ProtocolError.reason` of the two answers cmd.exe gives, which `askHost` acts on
// (kinds/ssh.mjs → `classifyFailure`).
export const CMD_SHELL = 'cmd-shell';
export const NO_GIT_BASH = 'no-git-bash';

// The `capability` of the one `baseline.missing` entry whose `detail` is a whole
// message, which `baselineRefusal` (remotes.mjs) therefore repeats as it stands.
export const LOGIN_SHELL_CAPABILITY = 'default ssh shell';

// The words, once for the card and for every refused operation. NO ERRNO WORD in
// any of them: cc reads one as the command's own failure
// (.wiki/gotchas/refusal-message-errno-tokens.md).
export const NO_GIT_BASH_TEXT = 'Git Bash was not found on this Windows host. Looked for'
  + ' bin\\bash.exe in %LOCALAPPDATA%\\Programs\\Git, in %ProgramFiles%\\Git, and in the folder above the one'
  + ' that holds the git.exe on PATH.'
  + ' Install Git for Windows (https://gitforwindows.org), for all users or for this user, or, if it is in'
  + ' another folder, put its cmd folder on PATH. Then Disconnect and Connect this remote on its card.';

export const POWERSHELL_TEXT = "this host's default ssh shell is PowerShell, which code-system does not support."
  + ' Remove the DefaultShell value under HKLM\\SOFTWARE\\OpenSSH (that gives cmd.exe) or set it to'
  + " Git's bin\\bash.exe, then Disconnect and Connect.";

export const cmdShellText = (dest) => `the default ssh shell on '${dest}' is cmd.exe, which this remote's last check`
  + ' did not find. Nothing was run. Disconnect and Connect it on its card.';

export const changedShellText = (dest) => `'${dest}' is a Windows host, and its default ssh shell is not the one this`
  + " remote's last check found. Nothing was run. Disconnect and Connect it on its card.";

// PowerShell refusing a script: its category for text it cannot parse, a word that is
// the same in every Windows language.
const POWERSHELL_REFUSED = /\bParserError\b/;

const wrongShell = (probe, detail) => [{ capability: LOGIN_SHELL_CAPABILITY, probe, detail }];

/**
 * Run `script` on a host that may be Windows, and find out which login shell answers.
 *
 * IT ASKS AS IF NOTHING WERE STORED: what is stored is what it is there to correct.
 * A string sent that way runs nothing under cmd.exe, which says so (`CMD_SHELL`), and
 * only then is the script sent the way cmd.exe needs.
 *
 * @param {(req:{script:string, loginShell?:string}) => Promise<{code:number, stdout:Buffer|string, stderr:string}>} run
 * @param {string} script
 * @returns {Promise<{res?:object, missing?:object[], loginShell?:string}|null>}
 *   `missing` in place of `res` for a login shell that cannot be used; null when nobody
 *   answered
 */
export async function askHost(run, script) {
  const ask = (loginShell) => run({ script: `${script}\n${HOST_LINE}`, loginShell }).then((res) => ({ res }), refusalOf);
  let { res, reason, message } = await ask(undefined);
  const cmd = reason === CMD_SHELL;
  if (cmd) ({ res, reason, message } = await ask('cmd'));

  if (cmd && reason === NO_GIT_BASH) return { missing: wrongShell('cmd.exe', message), loginShell: 'cmd' };
  if (!res) return null;
  const loginShell = cmd ? 'cmd' : loginShellFrom(res.stdout);
  if (String(res.stdout) === '' && POWERSHELL_REFUSED.test(res.stderr)) {
    return { missing: wrongShell('PowerShell', POWERSHELL_TEXT), loginShell };
  }
  return { res, loginShell };
}

// A login shell that ran nothing of ours still answered, with its own words and exit.
// `verdict` (completion.mjs) tells that from a connection that ended first, which is no
// answer, by the code of its error.
function refusalOf(e) {
  if (e?.reason === NOT_STARTED && e.code === 'EUNKNOWN') return { res: { code: e.exitCode, stdout: '', stderr: e.stderr ?? '' } };
  return { reason: e?.reason, message: e?.message };
}
