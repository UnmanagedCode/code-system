// WHAT LISTENS AT A STAND-IN'S CONTROL SOCKET, as the script of a `node -e` whose one
// argument is the path. The provider connects to that socket to ask whether a connection is
// up. Shared by the stand-ins of fakeSsh.mjs and windowsSsh.mjs; no tests of its own.
//
// It ends when the socket is gone, as it is once a test has removed its folder.
export const MASTER = 'require("net").createServer((c) => c.destroy()).listen(process.argv[1], () =>'
  + ' setInterval(() => require("fs").existsSync(process.argv[1]) || process.exit(), 500))';
