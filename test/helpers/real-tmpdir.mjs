// macOS places the per-user temp directory under /var, a symlink to /private/var. Workspaces refuse
// symlinked ancestors by design, and fixtures compare the paths they receive with their own resolved
// cwd, so tests and their child processes use the resolved temp directory. A no-op where it is real.
import fs from 'node:fs';
import os from 'node:os';

process.env.TMPDIR = fs.realpathSync(os.tmpdir());
