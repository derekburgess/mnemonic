import { cliEnv } from "./claudeEnvironment.js";
import { invalidateClaudeModels } from "./claudeModels.js";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import type { Server } from "node:http";
import type { Express, Request } from "express";
import { spawn, type IPty } from "node-pty";
import { WebSocketServer, WebSocket } from "ws";


export function claudeStatus(command = "claude"): Promise<{ installed: boolean; connected: boolean; error?: string }> {
  return new Promise((resolve) => {
    execFile(command, ["auth", "status"], { env: cliEnv(), timeout: 10_000, maxBuffer: 64 * 1024 }, (err, stdout) => {
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        resolve({ installed: false, connected: false }); return;
      }
      try {
        const status = JSON.parse(stdout);
        resolve({ installed: true, connected: status.loggedIn === true && status.authMethod === "claude.ai" });
      } catch {
        resolve({ installed: true, connected: false, ...(err ? { error: "Could not check Claude Code login. Run claude auth status on the backend machine." } : {}) });
      }
    });
  });
}

function sameOrigin(req: Request) {
  try { return new URL(req.get("origin") ?? "").host === req.get("host"); }
  catch { return false; }
}

export function attachClaudeAuth(app: Express, server: Server, command = "claude") {
  const tickets = new Map<string, number>();
  let terminal: IPty | undefined;
  let reserved = false;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

  app.get("/api/claude/status", async (_req, res) => res.json(await claudeStatus(command)));
  app.post("/api/claude/login", async (req, res) => {
    if (!sameOrigin(req)) return res.status(403).json({ error: "Login must be started from Mnemonic." });
    if (terminal || reserved) return res.status(409).json({ error: "A Claude Code login is already running." });
    reserved = true;
    try {
      const status = await claudeStatus(command);
      if (!status.installed) return res.status(409).json({ error: "Install Claude Code on the machine running Mnemonic, then retry." });
      tickets.clear();
      const ticket = randomBytes(32).toString("hex");
      tickets.set(ticket, Date.now() + 60_000);
      res.json({ ticket });
    } finally { reserved = false; }
  });
  app.post("/api/claude/logout", (req, res) => {
    if (!sameOrigin(req)) return res.status(403).json({ error: "Logout must be started from Mnemonic." });
    if (terminal || reserved) return res.status(409).json({ error: "Close the login terminal first." });
    reserved = true;
    execFile(command, ["auth", "logout"], { env: cliEnv(), timeout: 10_000 }, (err) => {
      reserved = false;
      if (err) res.status(500).json({ error: "Could not sign out of Claude Code." });
      else { invalidateClaudeModels(); res.json({ ok: true }); }
    });
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/api/claude/terminal") return;
    const ticket = url.searchParams.get("ticket") ?? "";
    const expires = tickets.get(ticket) ?? 0;
    tickets.delete(ticket);
    let allowed = false;
    try { allowed = new URL(req.headers.origin ?? "").host === req.headers.host; } catch { /* reject */ }
    if (!allowed || expires < Date.now() || terminal || reserved) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); socket.destroy(); return;
    }
    reserved = true;
    wss.handleUpgrade(req, socket, head, (ws) => {
      const send = (value: unknown) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value)); };
      let child: IPty;
      try {
        child = spawn(command, ["auth", "login"], { name: "xterm-256color", cols: 80, rows: 20, cwd: homedir(), env: cliEnv() });
        terminal = child;
      } catch {
        reserved = false;
        send({ type: "error", message: "Could not start Claude Code. Check its installation on the backend machine." });
        ws.close(); return;
      }
      reserved = false;
      const timeout = setTimeout(() => { send({ type: "error", message: "Login timed out. Please reconnect." }); ws.close(); }, 10 * 60_000);
      const data = child.onData((chunk) => send({ type: "data", data: chunk }));
      const exit = child.onExit(({ exitCode }) => {
        if (terminal === child) terminal = undefined;
        invalidateClaudeModels();
        send({ type: "exit", code: exitCode }); ws.close();
      });
      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.type === "input" && typeof msg.data === "string" && msg.data.length <= 8192) child.write(msg.data);
          if (msg.type === "resize" && Number.isInteger(msg.cols) && Number.isInteger(msg.rows)) {
            child.resize(Math.max(20, Math.min(300, msg.cols)), Math.max(5, Math.min(100, msg.rows)));
          }
        } catch { /* Ignore malformed terminal messages. */ }
      });
      ws.on("error", () => ws.close());
      ws.on("close", () => {
        clearTimeout(timeout); data.dispose(); exit.dispose();
        if (terminal === child) { terminal = undefined; child.kill(); invalidateClaudeModels(); }
      });
    });
  });
  server.on("close", () => { terminal?.kill(); terminal = undefined; for (const ws of wss.clients) ws.terminate(); wss.close(); });
}
