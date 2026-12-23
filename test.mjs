// Uses a fake Claude, so nothing real runs and no usage is spent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './server.mjs';

function fakeQuery({ prompt, options }) {
  const run = (async function* () {
    for await (const message of prompt) {
      const result = await options.canUseTool('Bash', { command: 'echo hi' }, {});
      yield { type: 'assistant', message: { content: [{ type: 'text', text: `${result.behavior}: ${message.message.content}` }] } };
    }
  })();
  return Object.assign(run, { interrupt: async () => {}, close() {}, setPermissionMode: async () => {} });
}

test('permission round trip and request checks', async (t) => {
  const { server, token } = createApp(fakeQuery);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); });
  const post = (path, body, key = token) =>
    fetch(base + path, { method: 'POST', headers: { 'x-token': key }, body: JSON.stringify(body) });

  assert.equal((await post('/message', { text: 'x' }, 'wrong')).status, 403);
  assert.equal((await fetch(`${base}/events?token=wrong`)).status, 403);
  assert.equal((await post('/new', { folder: 'does-not-exist' })).status, 400);

  const reader = (await fetch(`${base}/events?token=${token}`)).body.getReader();
  let buffer = '';
  const next = async (type) => {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const event = JSON.parse(buffer.slice(6, end));
        buffer = buffer.slice(end + 2);
        if (event.type === type) return event;
      } else {
        buffer += new TextDecoder().decode((await reader.read()).value);
      }
    }
  };

  for (const [allow, expected] of [[true, 'allow: hello'], [false, 'deny: hello']]) {
    assert.equal((await post('/message', { text: 'hello' })).status, 204);
    const ask = await next('ask');
    assert.equal((await post('/answer', { id: ask.id, allow })).status, 204);
    assert.equal((await next('text')).text, expected);
    assert.equal((await post('/answer', { id: ask.id, allow })).status, 400);
  }
});

test('history replay, attachments and settings', async (t) => {
  let sent;
  const seen = [];
  const query = ({ prompt, options }) => {
    seen.push(options);
    const run = (async function* () {
      for await (const message of prompt) sent = message.message.content;
    })();
    return Object.assign(run, { close() {}, setModel: async () => {} });
  };
  const store = async () => ({
    getSessionMessages: async () => [
      { type: 'user', message: { content: 'old question' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'old answer' }] } },
    ],
  });
  const { server, token } = createApp(query, { store });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'x-token': token }, body: JSON.stringify(body) });

  assert.equal((await post('/open', { id: 'abc', title: 'Old' })).status, 204);
  const reader = (await fetch(`${base}/events?token=${token}`)).body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /old question/);

  await post('/model', { value: 'opus' });
  const data = Buffer.from('file body').toString('base64');
  assert.equal((await post('/message', { text: 'read it', attachments: [{ name: 'a.txt', type: 'text/plain', data }] })).status, 204);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(seen[0].resume, 'abc');
  assert.equal(seen[0].model, 'opus');
  assert.match(sent[0].text, /file body/);
  assert.equal(sent[1].text, 'read it');
  assert.equal((await post('/effort', { value: 'huge' })).status, 400);
});

test('files stay inside the project and commands run', async (t) => {
  const { server, token } = createApp(fakeQuery, { cwd: import.meta.dirname });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'x-token': token }, body: JSON.stringify(body) });

  assert.ok((await (await post('/files', {})).json()).list.some((f) => f.name === 'server.mjs'));
  assert.match((await (await post('/read', { file: 'package.json' })).json()).text, /visual-chat/);
  assert.equal((await post('/files', { dir: '..' })).status, 400);
  assert.equal((await post('/read', { file: 'C:/Windows/win.ini' })).status, 400);

  const reader = (await fetch(`${base}/events?token=${token}`)).body.getReader();
  await post('/run', { line: 'node -p 6*7' });
  let output = '';
  while (!output.includes('"ended":true')) output += new TextDecoder().decode((await reader.read()).value);
  assert.match(output, /42/);
});
