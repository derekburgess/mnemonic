import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";

type Status = { installed: boolean; connected: boolean; error?: string };

async function request(path: string, method = "GET") {
  const res = await fetch(`/api/claude/${path}`, { method });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? "Could not connect to Claude Code.");
  return body;
}

export function ClaudeCodeSettings({ onConnectionChange }: { onConnectionChange?: () => void }) {
  const callback = useRef(onConnectionChange);
  callback.current = onConnectionChange;
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [ticket, setTicket] = useState("");
  const host = useRef<HTMLDivElement>(null);
  const refresh = useCallback(() => request("status").then((value: Status) => {
    setStatus(value); callback.current?.(); if (value.error) setError(value.error);
  }).catch((err: Error) => setError(err.message)), []);
  useEffect(() => { void refresh(); }, [refresh]);

  useEffect(() => {
    if (!ticket || !host.current) return;
    const term = new Terminal({ cursorBlink: true, fontSize: 12, scrollback: 1000, theme: { background: "#15171b" } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon((_event, url) => {
      if (new URL(url).protocol === "https:") window.open(url, "_blank", "noopener,noreferrer");
    }));
    term.open(host.current);
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/claude/terminal?ticket=${encodeURIComponent(ticket)}`);
    const send = (msg: unknown) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); };
    const resize = () => { if (host.current?.clientWidth) { fit.fit(); send({ type: "resize", cols: term.cols, rows: term.rows }); } };
    const observer = new ResizeObserver(resize);
    observer.observe(host.current);
    const input = term.onData((data) => send({ type: "input", data }));
    let exited = false;
    ws.onopen = () => { resize(); term.focus(); };
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === "data") term.write(msg.data);
      if (msg.type === "error") setError(msg.message);
      if (msg.type === "exit") {
        exited = true;
        if (msg.code !== 0) setError("Claude Code login ended before completion. You can reconnect to retry.");
        setBusy(false); void refresh(); setTicket("");
      }
    };
    ws.onerror = () => setError("Could not open the login terminal. Please reconnect.");
    ws.onclose = () => {
      if (!exited) setError((previous) => previous || "Login terminal disconnected. Check status or reconnect.");
      setBusy(false); void refresh();
    };
    return () => { observer.disconnect(); input.dispose(); ws.onclose = null; ws.close(); term.dispose(); };
  }, [ticket, refresh]);

  const connect = async () => {
    setBusy(true); setError("");
    try { const result = await request("login", "POST"); setTicket(result.ticket); }
    catch (err) { setError((err as Error).message); setBusy(false); }
  };
  const disconnect = async () => {
    setBusy(true); setError("");
    try { await request("logout", "POST"); await refresh(); }
    catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  };
  return <details className="provider-settings">
    <summary>Anthropic</summary>
    <section aria-label="Claude Code settings">
      <p role="status">{!status ? "Checking connection…" : !status.installed ? <>Claude Code is not installed.{" "}
        <a href="https://code.claude.com/docs/en/setup" target="_blank" rel="noreferrer">Install Claude Code</a>
      </> : status.connected ? "Connected" : "Not connected"}</p>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="settings-actions claude-settings-actions">
        {!status?.connected && <button className="tinted tint-ok" disabled={busy || !status?.installed} onClick={connect}>Connect</button>}
        {status?.connected && <button className="tinted tint-err" disabled={busy} onClick={disconnect}>Disconnect</button>}
        {ticket && <button onClick={() => { setTicket(""); setBusy(false); void refresh(); }}>Close terminal</button>}
      </div>
      {ticket && <div className="claude-login-terminal" ref={host} aria-label="Claude Code login terminal" />}
    </section>
  </details>;
}
