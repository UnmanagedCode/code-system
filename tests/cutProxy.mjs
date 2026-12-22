// AN ssh ProxyCommand THAT A TEST CAN KILL: a pipe to <host> <port> that writes its pid
// into <pidfile>. Killing it cuts that one connection, and the server is not touched.
//
//   -o ControlPath=none -o "ProxyCommand=<node> <this file> %h %p <pidfile>"

import { writeFileSync } from 'node:fs';
import net from 'node:net';

const [host, port, pidfile] = process.argv.slice(2);
writeFileSync(pidfile, String(process.pid));
const socket = net.connect(Number(port), host);
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.on('close', () => process.exit(0));
socket.on('error', () => process.exit(1));
