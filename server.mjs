import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODES = ['default', 'acceptEdits', 'plan', 'auto'];
const WINDOWS = process.platform === 'win32';
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public', 'index.html');

const sdk = () => import('@anthropic-ai/claude-agent-sdk');

export function createApp(query, { cwd = process.cwd(), store = sdk } = {}) {
  const token = randomUUID();
  const clients = new Set();
  const pending = new Map();
  let history = [];
  let session = null;
  let mode = 'default';
  let model = null;
  let effort = null;
  let sessionId = null;
  let title = null;
  let command = null;
  let busy = false;
  const library = new Set();

  const emit = (event, keep = true) => {
    if (keep) history.push(event);
    for (const res of clients) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  const settle = (id, result) => {
    const item = pending.get(id);
    if (!item) return false;
    pending.delete(id);
    item.resolve(result);
    emit({ type: 'resolved', id, behavior: result.behavior });
    return true;
  };

  const canUseTool = (toolName, input, { signal }) =>
    new Promise((resolve) => {
      const id = randomUUID();
      pending.set(id, { resolve, input, toolName });
      signal?.addEventListener('abort', () => settle(id, { behavior: 'deny', message: 'Cancelled' }));
      emit({ type: 'ask', id, toolName, input });
    });

  function startSession() {
    const queue = [];
    let wake = null;
    let closed = false;
    async function* input() {
      while (!closed) {
        if (queue.length) yield queue.shift();
        else await new Promise((r) => (wake = r));
      }
    }
    const q = query({
      prompt: input(),
      options: {
        cwd,
        permissionMode: mode,
        canUseTool,
        includePartialMessages: true,
        enableFileCheckpointing: true,
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        ...(sessionId && { resume: sessionId }),
        ...(model && { model }),
        ...(effort && { effort }),
      },
    });
    const self = {
      q,
      send(text, uuid) {
        queue.push({ type: 'user', uuid, message: { role: 'user', content: text }, parent_tool_use_id: null });
        wake?.();
      },
      close() {
        closed = true;
        wake?.();
        q.close?.();
      },
    };
    (async () => {
      try {
        for await (const message of q) if (session === self) forward(message);
      } catch (error) {
        if (session === self) emit({ type: 'error', text: String(error.message || error) });
      }
      if (session === self) {
        session = null;
        busy = false;
        emit({ type: 'idle' });
      }
    })();
    return self;
  }

  function forward(m) {
    const sub = Boolean(m.parent_tool_use_id);
    if (m.type === 'system' && m.subtype === 'init') {
      sessionId = m.session_id ?? sessionId;
      emit({ type: 'init', model: m.model });
    } else if (m.type === 'stream_event') {
      if (!sub && m.event.type === 'content_block_delta' && m.event.delta.type === 'text_delta') {
        emit({ type: 'delta', text: m.event.delta.text }, false);
      }
    } else if (m.type === 'assistant') {
      if (m.error) emit({ type: 'error', text: `Claude Code reported: ${m.error}` });
      for (const block of m.message.content) {
        if (block.type === 'text' && !sub) emit({ type: 'text', text: block.text });
        if (block.type === 'tool_use') emit({ type: 'tool', id: block.id, name: block.name, input: block.input });
      }
    } else if (m.type === 'user' && Array.isArray(m.message.content)) {
      for (const block of m.message.content) {
        if (block.type !== 'tool_result') continue;
        const text = Array.isArray(block.content)
          ? block.content.map((c) => c.text ?? `[${c.type}]`).join('\n')
          : String(block.content ?? '');
        emit({ type: 'tool_result', id: block.tool_use_id, text: text.slice(0, 4000), isError: Boolean(block.is_error) });
      }
    } else if (m.type === 'result') {
      busy = false;
      emit({ type: 'done', cost: m.total_cost_usd, error: m.subtype === 'success' ? null : m.subtype });
    }
  }

  function reset(nextCwd, nextId = null, nextTitle = null) {
    const old = session;
    session = null;
    busy = false;
    for (const id of [...pending.keys()]) settle(id, { behavior: 'deny', message: 'Session ended' });
    old?.close();
    cwd = nextCwd;
    sessionId = nextId;
    title = nextTitle;
    history = [];
    emit({ type: 'reset', cwd, mode, title, sessionId }, false);
  }

  function folderAt(folder) {
    const next = path.resolve(folder || cwd);
    if (!statSync(next, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Folder not found: ${next}`);
    return next;
  }

  // Shows a saved conversation using the same events as a live one.
  function replay(entry) {
    const content = entry.message?.content;
    if (entry.type === 'user') {
      const texts = typeof content === 'string' ? [content] : (content ?? []).filter((b) => b.type === 'text').map((b) => b.text);
      const text = texts.filter((t) => !t.startsWith('<')).join('\n');
      if (text && !entry.parent_tool_use_id) emit({ type: 'user', text, uuid: entry.uuid });
    }
    if (entry.type === 'assistant' || Array.isArray(content)) forward(entry);
  }

  // Resolves links too, so nothing outside the project folder can be read by accident.
  function insideProject(target) {
    const full = path.resolve(cwd, target || '.');
    if (library.has(full)) return full;
    const relative = path.relative(realpathSync(cwd), realpathSync(full));
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('That is outside the project folder');
    return full;
  }

  function stopCommand() {
    if (!command?.pid) return;
    if (WINDOWS) execFile('taskkill', ['/PID', String(command.pid), '/T', '/F'], () => {});
    else process.kill(-command.pid, 'SIGTERM');
  }

  const ask = async (call, fallback) => {
    try {
      return (await call()) ?? fallback;
    } catch {
      return fallback;
    }
  };

  const actions = {
    message({ text = '', attachments = [] }) {
      if (typeof text !== 'string' || (!text.trim() && !attachments.length)) throw new Error('Message is empty');
      const blocks = attachments.map(({ name, type, data }) => {
        if (/^image\/(png|jpeg|gif|webp)$/.test(type)) return { type: 'image', source: { type: 'base64', media_type: type, data } };
        if (type === 'application/pdf') return { type: 'document', source: { type: 'base64', media_type: type, data } };
        return { type: 'text', text: `Attached file ${name}:\n${Buffer.from(data, 'base64').toString('utf8')}` };
      });
      session ??= startSession();
      const names = attachments.map((a) => a.name);
      title ??= text.slice(0, 80) || names[0];
      const uuid = randomUUID();
      emit({ type: 'user', text, files: names, uuid });
      busy = true;
      session.send(blocks.length ? [...blocks, ...(text.trim() ? [{ type: 'text', text }] : [])] : text, uuid);
    },
    answer({ id, allow, answers }) {
      const item = pending.get(id);
      if (!item) throw new Error('That request is no longer waiting');
      settle(
        id,
        allow === true
          ? { behavior: 'allow', updatedInput: answers ? { ...item.input, answers } : item.input }
          : { behavior: 'deny', message: 'The user rejected this action' },
      );
    },
    async stop() {
      for (const id of [...pending.keys()]) settle(id, { behavior: 'deny', message: 'Stopped by the user', interrupt: true });
      await session?.q.interrupt();
    },
    new({ folder }) {
      reset(folderAt(folder));
    },
    async sessions() {
      const list = await (await store()).listSessions({ limit: 200 });
      return { current: sessionId, list };
    },
    async open({ id, folder, title: name }) {
      const dir = folderAt(folder);
      const messages = await (await store()).getSessionMessages(id, { dir });
      reset(dir, id, name);
      messages.forEach(replay);
      emit({ type: 'idle' });
    },
    async rename({ id, folder, title: name }) {
      if (!name?.trim()) throw new Error('Name is empty');
      await (await store()).renameSession(id, name.trim(), { dir: folder });
    },
    async remove({ id, folder }) {
      await (await store()).deleteSession(id, { dir: folder });
      if (id === sessionId) reset(cwd);
    },
    // Puts files back as they were before the given message.
    async undo({ uuid, dry }) {
      if (!session) throw new Error('Send a message first, then undo is available');
      const result = await session.q.rewindFiles(uuid, { dryRun: dry !== false });
      if (!result.canRewind) throw new Error(result.error || 'Nothing to undo');
      if (dry === false) emit({ type: 'undone', uuid });
      return { files: result.filesChanged ?? [], skipped: result.skippedLinks ?? 0 };
    },
    files({ dir }) {
      const full = insideProject(dir);
      const list = readdirSync(full, { withFileTypes: true })
        .map((e) => ({ name: e.name, path: path.join(full, e.name), folder: e.isDirectory() }))
        .sort((a, b) => b.folder - a.folder || a.name.localeCompare(b.name));
      const home = path.resolve(cwd);
      return { dir: full, parent: full === home ? null : path.dirname(full), list: list.slice(0, 1000) };
    },
    read({ file }) {
      const full = insideProject(file);
      if (statSync(full).size > 5_000_000) throw new Error('That file is too large to show (over 5 MB)');
      const image = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', gif: 'gif', webp: 'webp', svg: 'svg+xml', ico: 'x-icon' }[
        path.extname(full).slice(1).toLowerCase()
      ];
      const data = readFileSync(full);
      if (image) return { path: full, image: `data:image/${image};base64,${data.toString('base64')}` };
      if (data.subarray(0, 8000).includes(0)) return { path: full, text: '(This is not a text file.)' };
      return { path: full, text: data.toString('utf8') };
    },
    // Files Claude wrote or edited in recent sessions.
    async library() {
      const api = await store();
      const found = new Map();
      for (const s of await api.listSessions({ limit: 20 })) {
        for (const m of await ask(() => api.getSessionMessages(s.sessionId, { dir: s.cwd }), [])) {
          if (m.type !== 'assistant' || !Array.isArray(m.message?.content)) continue;
          for (const b of m.message.content) {
            const file = b.type === 'tool_use' && ['Write', 'Edit'].includes(b.name) && b.input?.file_path;
            if (file && !found.has(path.resolve(file)) && existsSync(file)) {
              found.set(path.resolve(file), s.customTitle || s.summary || '');
            }
          }
        }
      }
      for (const file of found.keys()) library.add(file);
      return [...found].map(([file, from]) => ({ path: file, from }));
    },
    run({ line }) {
      if (typeof line !== 'string' || !line.trim()) throw new Error('Type a command first');
      if (command) throw new Error('A command is still running. Stop it first.');
      emit({ type: 'term', text: `> ${line}\n` }, false);
      const child = WINDOWS
        ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', line], { cwd, windowsHide: true })
        : spawn('sh', ['-c', line], { cwd, detached: true });
      command = child;
      child.stdin.end();
      child.stdout.setEncoding('utf8').on('data', (text) => emit({ type: 'term', text }, false));
      child.stderr.setEncoding('utf8').on('data', (text) => emit({ type: 'term', text }, false));
      const end = (note) => {
        if (command !== child) return;
        command = null;
        emit({ type: 'term', text: note, ended: true }, false);
      };
      child.on('error', (error) => end(`${error.message}\n`));
      child.on('close', (code) => end(code ? `(exit code ${code})\n` : ''));
    },
    kill() {
      stopCommand();
    },
    // Starts Claude Code if needed (no message is sent) and reports what it offers.
    async info() {
      session ??= startSession();
      const { q } = session;
      const [models, commands, account, connectors, context, usage] = await Promise.all([
        ask(() => q.supportedModels?.(), []),
        ask(() => q.supportedCommands?.(), []),
        ask(() => q.accountInfo?.(), {}),
        ask(() => q.mcpServerStatus?.(), []),
        ask(() => q.getContextUsage?.(), null),
        ask(() => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?.({ skipBehaviors: true }), null),
      ]);
      return {
        models,
        commands: commands.map(({ name, description }) => ({ name, description })),
        account,
        connectors: connectors.map(({ name, status }) => ({ name, status })),
        context: context && { used: context.totalTokens, max: context.maxTokens, percentage: context.percentage },
        shell: WINDOWS ? 'PowerShell' : 'Shell',
        limits: ['five_hour', 'seven_day'].map((key) => usage?.rate_limits?.[key] ?? null),
        model,
        effort,
      };
    },
    async model({ value }) {
      model = value || null;
      await session?.q.setModel(model ?? undefined);
    },
    async effort({ value }) {
      if (value && !EFFORTS.includes(value)) throw new Error('Unknown effort level');
      effort = value || null;
      await session?.q.applyFlagSettings({ effortLevel: effort });
    },
    async mode({ value }) {
      if (!MODES.includes(value)) throw new Error('Unknown mode');
      await session?.q.setPermissionMode(value);
      mode = value;
      emit({ type: 'mode', mode });
    },
  };

  const server = http.createServer(async (req, res) => {
    const port = server.address().port;
    // Rejecting other Host names blocks DNS rebinding from websites.
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) {
      return res.writeHead(403).end('Forbidden');
    }
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy':
          "default-src 'self'; img-src 'self' data:; frame-src http://localhost:* http://127.0.0.1:*; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      });
      return res.end(readFileSync(PAGE, 'utf8').replace('__TOKEN__', token));
    }

    if (req.method === 'GET' && url.pathname === '/events') {
      if (url.searchParams.get('token') !== token) return res.writeHead(403).end('Forbidden');
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      for (const event of [{ type: 'reset', cwd, mode, title, sessionId }, ...history]) res.write(`data: ${JSON.stringify(event)}\n\n`);
      clients.add(res);
      return req.on('close', () => clients.delete(res));
    }

    const name = url.pathname.slice(1);
    if (req.method !== 'POST' || !Object.hasOwn(actions, name)) return res.writeHead(404).end('Not found');
    if (req.headers['x-token'] !== token) return res.writeHead(403).end('Forbidden');
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 30_000_000) throw new Error('Attachments are too large');
      }
      const result = await actions[name](JSON.parse(body || '{}'));
      if (result === undefined) return res.writeHead(204).end();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end(error.message);
    }
  });

  server.on('close', stopCommand);
  return { server, token, idle: () => !clients.size && !busy && !command };
}
