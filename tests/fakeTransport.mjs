// A Transport for `--kind fake`, injected via CODE_SYSTEM_FAKE_TRANSPORT.
//
// It exists so the frame loop and the shutdown path can be driven with no
// docker and no ssh. It reaches the local machine exactly as `host` does — what
// makes it a FAKE is that it RECORDS ITS REAP CALLS, which is the only way to
// assert MUST 3 for a kind whose children are not its OS descendants without
// standing up a container.
//
// The reap log is a file because reap() runs inside the launcher CHILD process;
// the test reads it from the parent.

import { appendFileSync, existsSync, readFileSync } from 'node:fs';

import { ProtocolError } from '../src/launcher/protocol.mjs';
import { execEnv } from '../src/launcher/kinds/config.mjs';
import { trampoline } from '../src/launcher/kinds/ptyscript.mjs';
import { TOKEN_VAR } from '../src/launcher/kinds/reapscript.mjs';
import { cutTransport } from './cutTransport.mjs';

// Waits for a file, then becomes the rest of its argv: how a test holds a
// command back until it has arranged what the command must find.
const GATED = 'while [ ! -e "$1" ]; do sleep 0.01; done; shift; exec "$@"';

export function createTransport(opts = {}) {
  const reapLog = process.env.CODE_SYSTEM_FAKE_REAP_LOG ?? null;
  const processGroupSignal = opts.processGroupSignal !== false;
  const transport = {
    kind: 'fake',
    processGroupSignal,
    // True so the store-backed routing gate is exercised: an absent or unknown
    // remoteId must be an id-addressed ENOREMOTE.
    remotes: true,
    remoteDescriptors: false,

    validateConfig(raw) { return { ok: true, config: raw && typeof raw === 'object' ? raw : {} }; },

    // As `host` does it. CODE_SYSTEM_FAKE_SHELL_OPENS=<dir> makes each shell drop one
    // file in <dir> as it starts, so a test can count them.
    fileShells(_config, { remoteId = null } = {}) {
      const opens = process.env.CODE_SYSTEM_FAKE_SHELL_OPENS;
      return {
        plan: (token) => ({
          file: '/bin/sh',
          args: opens ? ['-c', ': > "$1/$$"; exec /bin/sh', 'sh', opens] : [],
          cwd: '/',
          env: { ...(execEnv(null, remoteId) ?? process.env), [TOKEN_VAR]: token },
        }),
      };
    },

    // OPT-IN, by env var: TERMINALS on this machine, the way `host` runs
    // them — the trampoline under the helper, with the plumbing on its own
    // environment. Four test seams ride it: CODE_SYSTEM_FAKE_PTY_MODE=child keeps the
    // trampoline as the program's parent; CODE_SYSTEM_FAKE_PTY_GATE holds the
    // trampoline back until a file exists; CODE_SYSTEM_FAKE_PTY_RELAY=1 turns on
    // the resize relay (whose `stty` then runs in a file shell, above); and a
    // record's `config.ptyFail` makes the "client" exit before `STARTED`, with
    // a head the classifier below does (`down`) or does not (`garbage`) know,
    // or after taking the blob on an echoing tty (`afterOverlay`).
    ...(process.env.CODE_SYSTEM_FAKE_PTY === '1' ? {
      ptyMode: process.env.CODE_SYSTEM_FAKE_PTY_MODE ?? 'exec',
      ptyResizeRelay: process.env.CODE_SYSTEM_FAKE_PTY_RELAY === '1',
      ptyPlan(config, req) {
        const { command, answers } = trampoline(req, { mode: this.ptyMode });
        if (config.ptyFail === 'down') return { file: '/bin/sh', args: ['-c', 'echo "FAKE-DOWN: no target"; exit 9'], answers };
        if (config.ptyFail === 'garbage') return { file: '/bin/sh', args: ['-c', 'echo "odd: ENOENT happened"; exit 9'], answers };
        // A client the helper cannot exec at all: the helper answers `e` before
        // anything — no OVERLAY, no STARTED — through `onFailed`.
        if (config.ptyFail === 'noexec') return { file: '/nonexistent/code-system-client', args: [], answers };
        // Asks for the blob as the trampoline does, ON A COOKED TTY that echoes
        // it and prints it back, then dies: the worst case for what a quoted
        // head could leak.
        if (config.ptyFail === 'afterOverlay') {
          return {
            file: '/bin/sh',
            args: ['-c', 'printf "%s OVERLAY\\n" "$1"; head -c "$2"; echo; echo "FAKE-GONE: lost"; exit 9',
              'sh', req.nonce, String(answers.overlay.length)],
            answers,
          };
        }
        const gate = process.env.CODE_SYSTEM_FAKE_PTY_GATE;
        const plumbing = [`${TOKEN_VAR}=${req.token}`, ...(req.remoteId ? [`CC_REMOTE=${req.remoteId}`] : [])];
        const gated = gate ? ['/bin/sh', '-c', GATED, 'sh', gate] : [];
        return { file: '/usr/bin/env', args: ['--', ...plumbing, ...gated, ...command], answers };
      },
      classifyFailure(_config, { stderr }) {
        return stderr.startsWith('FAKE-DOWN') ? { code: 'ENOREMOTE', message: 'the fake target is down' } : null;
      },
    } : {}),

    spawnPlan(_config, req) {
      const [file, args] = req.shell !== null
        ? ['bash', ['-lc', req.shell]]
        : [String(req.argv?.[0]), (req.argv ?? []).slice(1)];
      // Same composer the real kinds use: the frame's env, CC_REMOTE last.
      return { file, args, cwd: req.cwd, env: execEnv(req.env, req.remoteId), detached: processGroupSignal };
    },

    // CODE_SYSTEM_FAKE_CONNECT=<file> gives the kind a shared connection to open: opening it
    // takes until the file exists, and fails with the text in it, if any.
    ...(process.env.CODE_SYSTEM_FAKE_CONNECT ? {
      async ensureConnected() {
        const gate = process.env.CODE_SYSTEM_FAKE_CONNECT;
        while (!existsSync(gate)) await new Promise((r) => setTimeout(r, 5));
        const refusal = readFileSync(gate, 'utf8');
        if (refusal) throw new ProtocolError('EUNKNOWN', refusal);
        return false;
      },
    } : {}),

    async reachability() {
      return { connected: true, detail: 'fake transport', fingerprint: 'fake:1' };
    },

    async reap(_config, handle) {
      if (reapLog) {
        appendFileSync(reapLog, `${JSON.stringify({
          pid: handle.pid, token: handle.token, remoteId: handle.remoteId, sid: handle.sid ?? null,
        })}\n`);
      }
    },
  };
  // CODE_SYSTEM_FAKE_STDIN_CUT=<n> ends the first payload in each shell after n bytes.
  const cut = process.env.CODE_SYSTEM_FAKE_STDIN_CUT;
  return cut === undefined ? transport : cutTransport(transport, Number(cut));
}
