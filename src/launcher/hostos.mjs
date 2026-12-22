// WHAT A TARGET IS, as far as reaching it goes: the one script that asks for its OS,
// the parsers that read the answer, and the words for a login shell that cannot be
// used. Shared by the backend's baseline probe (src/baseline.mjs), the launcher's
// live check (session.mjs) and the ssh kind, so none can disagree about a host.
//
// TWO QUESTIONS, answered from one line. `windowsHostFrom`: is it Git Bash on
// Windows, where listing `/` does not show the drives? `loginShellFrom`: may a
// command string be sent as to any Linux host, or must it be safe for cmd.exe?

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
 * @param {Buffer|string} stdout  output carrying `HOST_LINE`'s line
 * @returns {boolean|undefined} undefined when there is no HOST line: nothing was
 *   determined. A host with no `uname` answers an empty value, which reads as not
 *   Windows.
 */
export function windowsHostFrom(stdout) {
  const value = hostValue(stdout);
  return value === undefined ? undefined : /^(MINGW|MSYS)/.test(value);
}

/**
 * Which kind of login shell a POSIX shell's answer came through.
 * `posix` LIFTS EVERY PROTECTION against cmd.exe, so it is said only of a machine
 * that is not Windows. Cygwin and WSL (a Linux whose release names Microsoft) are
 * Windows machines: their sshd may answer with cmd.exe tomorrow. An empty answer
 * says nothing.
 * @returns {'posix'|'git-bash'|undefined}
 */
export function loginShellFrom(stdout) {
  const value = hostValue(stdout)?.trim();
  if (!value) return undefined;
  return /^(MINGW|MSYS|CYGWIN)|microsoft/i.test(value) ? 'git-bash' : 'posix';
}

// ── a login shell that cannot be used ────────────────────────────────

// `ProtocolError.reason` of the two answers cmd.exe gives, which the baseline probe
// acts on (kinds/ssh.mjs → `classifyFailure`).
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
