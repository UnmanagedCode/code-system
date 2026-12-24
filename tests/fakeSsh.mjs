// A STAND-IN `ssh` THAT COUNTS LOGINS, for the tests of the ssh kind's connections: the
// real kind, session and pool over it, no server. It runs a session's command on this
// machine, as sshd's login shell would. No tests of its own. What a real client and
// server do is tests/ssh-live.test.mjs and tests/ssh-auth-live.test.mjs.
//
// Set in its folder:
//   fail         the stderr every login fails with
//   maxsessions  how many sessions are taken, ended ones included; the next is refused
//   hang         a login does not end until this is gone
// and it writes:
//   logins       one line per login: `master`, or `own` for a session without one
//   pids         every process that logged in or runs a session
//   master.*     the pid behind the control socket of that name

import assert from 'node:assert/strict';
import { promises as fs, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPools } from '../src/launcher/pool.mjs';
import { createSshTransport } from '../src/launcher/kinds/ssh.mjs';
import { controlDir, controlPathFor } from '../src/launcher/kinds/sshclient.mjs';
import { Session } from '../src/launcher/session.mjs';
import { MASTER } from './fakeMaster.mjs';
import { safeKill } from './helpers.mjs';

const standIn = (dir) => `#!/bin/sh
D='${dir}'
path=; op=; open=; proxy=; last=
for a in "$@"; do
  case $a in
    -V) echo 'OpenSSH_10.0p2' >&2; exit 0 ;;
    ControlPath=*) path=\${a#*=} ;;
    ProxyCommand=false) proxy=no ;;
    -N) open=1 ;;
  esac
  [ "$last" = -O ] && op=$a
  last=$a
done
master=$D/master.\${path##*/}
up() { [ -e "$path" ] && kill -0 "$(cat "$master")" 2>/dev/null; }
login() {
  echo "$1" >> "$D/logins"; echo $$ >> "$D/pids"
  while [ -e "$D/hang" ]; do sleep 0.02; done
  if [ -e "$D/fail" ]; then cat "$D/fail" >&2; exit 255; fi
}
if [ "$op" ]; then
  up || { echo "Control socket connect($path): No such file or directory" >&2; exit 255; }
  [ "$op" = check ] || { kill "$(cat "$master")"; rm "$path"; }
  exit 0
fi
if [ "$open" ]; then
  login master
  if [ -e "$path" ]; then echo "ControlSocket $path already exists, disabling multiplexing" >&2; exit 0; fi
  '${process.execPath}' -e '${MASTER}' "$path" < /dev/null > /dev/null 2>&1 &
  echo $! > "$master"; echo $! >> "$D/pids"
  until [ -S "$path" ]; do sleep 0.01; done
  exit 0
fi
dial() {
  [ -z "$proxy" ] || { echo 'Connection closed by UNKNOWN port 65535' >&2; exit 255; }
  login own
}
if ! up; then dial
elif [ -e "$D/maxsessions" ]; then
  n=0
  until mkdir "$D/session.$n" 2>/dev/null; do n=$((n+1)); done
  if [ "$n" -ge "$(cat "$D/maxsessions")" ]; then
    echo 'mux_client_request_session: session request failed: Session open refused by peer' >&2
    dial
  fi
fi
echo $$ >> "$D/pids"
exec /bin/sh -c "$last"
`;

/**
 * The ssh kind over the stand-in, with a control directory of its own.
 * @returns `run(script, {over, remoteId, cap, signal, pools})` answers its stdout, or
 *   rejects; `over` changes the config
 */
export async function sshRig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cs-fakessh-'));
  const at = (name) => path.join(dir, name);
  const lines = async (name) => (await fs.readFile(at(name), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const { TMPDIR } = process.env;
  process.env.TMPDIR = dir;
  const every = [];
  t.after(async () => {
    await Promise.all(every.flatMap((p) => p.close()));
    for (const pid of await lines('pids')) safeKill(Number(pid));
    if (TMPDIR === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = TMPDIR;
    await fs.rm(dir, { recursive: true, force: true });
  });
  await fs.writeFile(at('ssh'), standIn(dir), { mode: 0o755 });
  const transport = createSshTransport({ cli: [at('ssh')] });
  const newPools = (o = {}) => {
    const pools = createPools({ transport, reap: async () => {}, silenceMs: 6_000, ...o });
    every.push(pools);
    return pools;
  };
  const first = newPools();
  const config = { host: 'h', user: 'dev' };
  return {
    dir, at, transport, config, newPools, lines,
    pools: first,
    run: async (script, { over = {}, remoteId = 'alpha', cap, signal, pools = first } = {}) => {
      const remote = { remoteId, loginShell: 'posix', config: { ...config, ...over }, maxChannels: cap };
      return (await pools.run(remote, { script, signal })).stdout.toString();
    },
    logins: () => lines('logins'),
    set: (name, text = '') => fs.writeFile(at(name), text),
    clear: (name) => fs.rm(at(name), { force: true }),
    /** The sockets of file shells' connections. */
    sockets: () => readdirSync(controlDir()).filter((n) => /^f[0-9a-f]{12}$/.test(n)).map((n) => path.join(controlDir(), n)),
    controlDir,
    /** The pid of the connection at `socket`. */
    master: async (socket) => Number(await fs.readFile(at(`master.${path.basename(socket)}`), 'utf8')),
    /** A `Session` over the stand-in, as a launcher has one. */
    session: (o) => sessionOver(t, transport, config, o),
    shared: controlPathFor(config),
  };
}

/**
 * A greeted `Session` over `transport`. `off` holds the remotes that are switched off.
 * @returns `ask(frame)` sends a request and answers its last frame, with its `stdout`
 */
function sessionOver(t, transport, config, { over = {} } = {}) {
  const frames = [];
  const waiting = new Map();
  const off = new Set();
  const reaps = [];
  const warnings = [];
  let ids = 0;
  const session = new Session({
    transport: { ...transport, reap: async (c, handle) => { reaps.push(handle); return transport.reap(c, handle); } },
    source: {
      lookup: async (remoteId) => (off.has(remoteId)
        ? { ok: false, code: 'ENOREMOTE', message: `remote '${remoteId}' is switched off` }
        : { ok: true, remote: { remoteId, config: { ...config, ...over }, root: null, loginShell: 'posix' } }),
    },
    capabilities: {},
    write: (f) => {
      frames.push(f);
      if (['exit', 'error', 'end', 'writeFileResult'].includes(f.type)) waiting.get(f.id)?.(f);
    },
    onFatal: assert.fail,
    warn: (m) => warnings.push(m),
  });
  t.after(() => session.shutdown());
  void session.deliver({ type: 'hello' });
  const send = (f) => session.deliver({ remoteId: 'alpha', cwd: '/', ...f });
  return {
    frames, off, reaps, warnings, send,
    shutdown: () => session.shutdown(),
    of: (id) => frames.filter((f) => f.id === id),
    ask: async (f) => {
      const id = f.id ?? `op${ids++}`;
      const last = new Promise((resolve) => { waiting.set(id, resolve); });
      void send({ ...f, id });
      const end = await last;
      const stdout = frames.filter((x) => x.id === id && x.type === 'stdout').map((x) => Buffer.from(x.dataB64, 'base64')).join('');
      return { ...end, stdout };
    },
  };
}

export const DENIED = 'dev@h: Permission denied (publickey,password).\r\n';
export const UNREACHABLE = 'ssh: connect to host h port 22: Connection refused\r\n';
