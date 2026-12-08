import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { WebSocket } from "ws";
import { attachClaudeAuth, claudeStatus } from "../server/claudeAuth.js";

async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), "mnemonic-claude-"));
  const command = path.join(dir, "claude");
  await writeFile(command, `#!/usr/bin/env node
const fs = require('node:fs');
const state = ${JSON.stringify(path.join(dir, "signed-in"))};
if (process.argv[3] === 'status') {
  console.log(JSON.stringify({loggedIn: fs.existsSync(state), authMethod: 'claude.ai', accessToken: 'must-not-leave-server'}));
} else if (process.argv[3] === 'logout') {
  fs.rmSync(state, {force:true});
} else if (process.argv[3] === 'login') {
  console.log('Open https://claude.ai/login and paste code:');
  process.stdin.on('data', data => {
    if (data.toString().trim() === 'test-code') { fs.writeFileSync(state, 'yes'); console.log('Login successful'); process.exit(0); }
  });
}
`, { mode: 0o755 });
  t.after(() => rm(dir, { recursive: true, force: true }));
  return command;
}

test("Claude status handles missing CLI and only exposes connection metadata", async (t) => {
  assert.deepEqual(await claudeStatus('/nonexistent/mnemonic-claude'), { installed: false, connected: false });
  const command = await fixture(t);
  assert.deepEqual(await claudeStatus(command), { installed: true, connected: false });
});

test("embedded login uses a single-use ticket, forwards terminal input, and supports logout", { timeout: 15_000 }, async (t) => {
  const command = await fixture(t);
  const app = express();
  const server = createServer(app);
  attachClaudeAuth(app, server, command);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;
  const post = (name: string, origin = base) => fetch(`${base}/api/claude/${name}`, { method: 'POST', headers: { Origin: origin } });
  assert.equal((await post('login', 'https://other.example')).status, 403);
  const { ticket } = await (await post('login')).json();
  const url = base.replace('http:', 'ws:') + `/api/claude/terminal?ticket=${ticket}`;
  const ws = new WebSocket(url, { origin: base });
  t.after(() => ws.terminate());
  const received: any[] = [];
  const exited = new Promise<void>((resolve) => ws.on('message', raw => {
    const msg = JSON.parse(raw.toString()); received.push(msg);
    if (msg.type === 'data' && msg.data.includes('paste code:')) ws.send(JSON.stringify({ type: 'input', data: 'test-code\r' }));
    if (msg.type === 'exit') resolve();
  }));
  await once(ws, 'open');
  assert.equal((await post('login')).status, 409);
  assert.equal((await post('logout')).status, 409);
  await exited;
  await once(ws, 'close');
  assert.ok(received.some(msg => msg.type === 'data' && msg.data.includes('Login successful')));
  assert.deepEqual(await (await fetch(`${base}/api/claude/status`)).json(), { installed: true, connected: true });
  const replay = new WebSocket(url, { origin: base });
  const [err] = await once(replay, 'error');
  assert.match(err.message, /403/);
  assert.equal((await post('logout')).status, 200);
  assert.deepEqual(await claudeStatus(command), { installed: true, connected: false });

  // Closing the browser connection releases the active CLI and permits retrying.
  const next = await (await post('login')).json();
  const cancelled = new WebSocket(base.replace('http:', 'ws:') + `/api/claude/terminal?ticket=${next.ticket}`, { origin: base });
  await once(cancelled, 'open'); cancelled.close(); await once(cancelled, 'close');
  assert.equal((await post('login')).status, 200);
});
