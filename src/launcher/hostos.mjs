// WHICH OS A TARGET RUNS: the one script that asks and the one parser that reads
// the answer, shared by the backend's baseline probe (src/baseline.mjs) and the
// launcher's live check (session.mjs), so the two cannot disagree about a host.
//
// The only question asked is whether it is Git Bash on Windows, where listing
// `/` does not show the drives. A host with no `uname` answers an empty value,
// which reads as not Windows.

export const HOST_LINE = `printf 'HOST\\t%s\\n' "$(uname -s 2>/dev/null)"`;

/**
 * @param {Buffer|string} stdout  output carrying `HOST_LINE`'s line
 * The LAST HOST line answers: `HOST_LINE` runs after anything else in its script,
 * so a login banner that starts with `HOST` cannot decide.
 * @returns {boolean|undefined} undefined when there is no HOST line: nothing was determined
 */
export function windowsHostFrom(stdout) {
  let windowsHost;
  for (const line of String(stdout ?? '').split('\n')) {
    const [tag, value = ''] = line.split('\t');
    if (tag === 'HOST') windowsHost = /^(MINGW|MSYS)/.test(value);
  }
  return windowsHost;
}
