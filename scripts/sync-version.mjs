#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

async function main() {
  const pkgPath = path.join(rootDir, "package.json");
  const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8"));
  const version = pkg.version;
  if (!version || typeof version !== "string") {
    throw new Error("Missing version string in package.json");
  }

  // 1. plugin/plugin.json
  const pluginJsonPath = path.join(rootDir, "plugin", "plugin.json");
  const pluginJson = JSON.parse(await fs.readFile(pluginJsonPath, "utf8"));
  pluginJson.version = version;
  await fs.writeFile(pluginJsonPath, `${JSON.stringify(pluginJson, null, 2)}\n`, "utf8");

  // 2. Source version constants
  const replacements = [
    {
      rel: "src/server/index.ts",
      re: /const SERVER_VERSION = "[^"]+";/,
      next: `const SERVER_VERSION = "${version}";`,
    },
    {
      rel: "src/cli/index.ts",
      re: /const CLI_VERSION = "[^"]+";/,
      next: `const CLI_VERSION = "${version}";`,
    },
    {
      rel: "src/ui/app.ts",
      re: /new App\(\{ name: "agy-mg", version: "[^"]+" \}, \{\}\)/,
      next: `new App({ name: "agy-mg", version: "${version}" }, {})`,
    },
  ];

  for (const item of replacements) {
    const filePath = path.join(rootDir, item.rel);
    const content = await fs.readFile(filePath, "utf8");
    if (!item.re.test(content)) {
      throw new Error(`Version pattern not found in ${item.rel}`);
    }
    const updated = content.replace(item.re, item.next);
    await fs.writeFile(filePath, updated, "utf8");
  }

  console.log(`[version:sync] Synced version ${version} across plugin.json and source files.`);
}

main().catch((err) => {
  console.error("[version:sync] Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
