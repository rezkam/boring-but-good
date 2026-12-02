import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";

const root = realpathSync(new URL("../", import.meta.url));

test("Pi package exposes only the intended executable extensions", async () => {
  const manager = new DefaultPackageManager({
    cwd: root,
    agentDir: join(root, "extensions", "node_modules", ".package-test-agent"),
    settingsManager: SettingsManager.inMemory({ packages: [root] }),
  });
  const resolved = await manager.resolve(() => Promise.resolve("error"));
  const fromPackage = (resources) => resources.filter(({ metadata }) => metadata.origin === "package" && metadata.source === root);
  const entries = fromPackage(resolved.extensions);
  assert.deepEqual(entries.filter(({ enabled }) => enabled).map(({ path }) => relative(root, path)).sort(), [
    join("extensions", "codex-fast-mode", "index.ts"),
    join("extensions", "goal", "index.ts"),
    join("extensions", "openai-codex-2", "index.ts"),
    join("extensions", "usage-limits-status", "index.ts"),
  ]);
  for (const kind of ["skills", "prompts", "themes"]) assert.deepEqual(fromPackage(resolved[kind]), []);
});
