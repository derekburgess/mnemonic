import test from "node:test";
import assert from "node:assert/strict";
import { chmod } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { claudeModels, invalidateClaudeModels } from "../server/claudeModels.js";

const fixture = fileURLToPath(new URL("./fixtures/claude-inference.mjs", import.meta.url));

test("Claude models come from SDK initialization, share reads, and refresh after authentication changes", { timeout: 10_000 }, async () => {
  await chmod(fixture, 0o755);
  invalidateClaudeModels();
  const first = claudeModels(fixture);
  assert.equal(claudeModels(fixture), first, "concurrent requests reuse the same CLI lookup");
  const models = await first;
  assert.deepEqual(models.map(model => [model.value, model.displayName]), [
    ["claude-fixture-new", "Claude Fixture New"], ["opus", "Opus Fixture"],
  ]);
  assert.equal(models[1].resolvedModel, "claude-opus-fixture");
  assert.equal(await claudeModels(fixture), models, "the completed lookup is cached");
  invalidateClaudeModels();
  assert.notEqual(await claudeModels(fixture), models, "authentication changes force a fresh lookup");
});
