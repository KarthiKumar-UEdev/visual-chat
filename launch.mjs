// Run by the plugin's /visual-chat:open. Uses only Node built-ins, because on the
// first run the dependencies are not installed yet.
import { execSync, fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const root = import.meta.dirname;
const folder = path.resolve(process.argv[2] || process.cwd());

if (!existsSync(path.join(root, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json'))) {
  console.log('First run: installing dependencies (this can take a minute)...');
  execSync('npm ci --omit=dev --no-audit --no-fund', { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
}

// The GUI is its own session, not a child of the one that launched it.
const env = { ...process.env, VISUAL_CHAT_BACKGROUND: '1' };
for (const name of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID']) delete env[name];

const child = fork(path.join(root, 'cli.mjs'), [folder], { cwd: folder, env, detached: true, stdio: 'ignore' });
child.on('message', ({ url }) => {
  console.log(`Visual Chat is open at ${url}\nProject folder: ${folder}`);
  child.disconnect();
  child.unref();
});
child.on('exit', (code) => {
  console.error(`Visual Chat could not start (exit code ${code}). To see why, run: node "${path.join(root, 'cli.mjs')}"`);
  process.exit(1);
});
