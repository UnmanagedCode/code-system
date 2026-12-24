// GIVES THE TEST FILE THAT IMPORTS IT A TMPDIR OF ITS OWN, removed when it ends. No tests of
// its own.
//
// For every file that runs the ssh kind. Its control directory is under TMPDIR and is
// otherwise shared with a running cc of this user: a test would leave files in it, and
// with the same host, user, port and key it would use, and close, a live connection.

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Short: a socket's path has a limit (`CONTROL_PATH_MAX`).
const dir = mkdtempSync(path.join(os.tmpdir(), 'cs-'));
process.env.TMPDIR = dir;
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
