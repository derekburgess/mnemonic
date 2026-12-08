import { test, expect } from "@playwright/test";

test("Claude Settings renders login terminal and updates connection after completion", async ({ page }) => {
  let connected = false;
  let terminalInput = "";
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/claude/status") return route.fulfill({ json: { installed: true, connected } });
    if (path === "/api/claude/login") return route.fulfill({ json: { ticket: "test-ticket" } });
    if (path === "/api/claude/logout") { connected = false; return route.fulfill({ json: { ok: true } }); }
    if (path === "/api/settings") return route.fulfill({ json: { provider: "openai", keySource: "none", baseUrl: "", hasPanelKey: false, providers: [] } });
    if (path === "/api/models") return route.fulfill({ json: { models: [] } });
    if (path === "/api/graph") return route.fulfill({ json: { nodes: [], edges: [], updatedMs: 1 } });
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket("**/api/claude/terminal?*", (ws) => {
    ws.send(JSON.stringify({ type: "data", data: "Paste code here:" }));
    ws.onMessage((raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "input") {
        terminalInput += msg.data;
        if (terminalInput.includes("example-code\r")) {
          connected = true;
          ws.send(JSON.stringify({ type: "exit", code: 0 }));
          ws.close();
        }
      }
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByText("Anthropic", { exact: true }).click();
  const settings = page.getByRole("region", { name: "Claude Code settings" });
  // section with an accessible name has the region role.
  await expect(settings.getByRole("status")).toHaveText("Not connected");
  await settings.getByRole("button", { name: "Connect", exact: true }).click();
  const terminal = settings.getByLabel("Claude Code login terminal");
  await expect(terminal).toBeVisible();
  await expect(terminal.locator(".xterm-screen")).toBeVisible();
  await terminal.locator(".xterm-helper-textarea").pressSequentially("example-code");
  await terminal.locator(".xterm-helper-textarea").press("Enter");
  await expect(settings.getByRole("status")).toHaveText("Connected");
  await expect(terminal).toHaveCount(0);
  await expect(settings.getByRole("button", { name: "Connect", exact: true })).toHaveCount(0);
  await expect(settings.getByRole("button", { name: "Disconnect" })).toBeEnabled();
  await settings.getByRole("button", { name: "Disconnect" }).click();
  await expect(settings.getByRole("status")).toHaveText("Not connected");
});

test("Claude Settings explains when the backend CLI is missing", async ({ page }) => {
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/claude/status") return route.fulfill({ json: { installed: false, connected: false } });
    if (path === "/api/settings") return route.fulfill({ json: { provider: "openai", keySource: "none", baseUrl: "", hasPanelKey: false, providers: [] } });
    if (path === "/api/models") return route.fulfill({ json: { models: [] } });
    if (path === "/api/graph") return route.fulfill({ json: { nodes: [], edges: [], updatedMs: 1 } });
    return route.fulfill({ json: {} });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByText("Anthropic", { exact: true }).click();
  const settings = page.getByRole("region", { name: "Claude Code settings" });
  await expect(settings.getByRole("status")).toHaveText("Claude Code is not installed. Install Claude Code");
  await expect(settings.getByRole("link", { name: "Install Claude Code" })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Connect", exact: true })).toBeDisabled();
});
