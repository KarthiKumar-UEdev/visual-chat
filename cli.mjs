#!/usr/bin/env node
// The `visual-chat` terminal command: opens the GUI for the folder you are in.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { createApp } from './server.mjs';

const IDLE_LIMIT = 10 * 60 * 1000;
const cwd = path.resolve(process.argv[2] || process.cwd());
const { server, idle } = createApp(query, { cwd });

function openBrowser(url) {
  const [command, args] = {
    win32: ['cmd', ['/c', 'start', '', url]],
    darwin: ['open', [url]],
  }[process.platform] ?? ['xdg-open', [url]];
  // No browser to open is fine: the address is printed.
  spawn(command, args, { stdio: 'ignore', windowsHide: true }).on('error', () => {});
}

server.on('listening', () => {
  const url = `http://127.0.0.1:${server.address().port}`;
  console.log(`Visual Chat: ${url}\nProject folder: ${cwd}\nPress Ctrl+C to stop.`);
  process.send?.({ url });
  if (!process.env.NO_BROWSER) openBrowser(url);
});

// If another copy already has the usual port, take any free one.
server.once('error', (error) => {
  if (error.code !== 'EADDRINUSE') throw error;
  server.listen(0, '127.0.0.1');
});

server.listen(Number(process.env.PORT) || 4317, '127.0.0.1');

// Started by the plugin there is no window to close, so stop once nobody is using it.
if (process.env.VISUAL_CHAT_BACKGROUND) {
  let since = Date.now();
  setInterval(() => {
    if (!idle()) since = Date.now();
    else if (Date.now() - since > IDLE_LIMIT) process.exit();
  }, 30_000);
}
