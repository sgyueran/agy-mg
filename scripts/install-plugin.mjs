#!/usr/bin/env node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const pluginSrcDir = path.join(rootDir, "plugin");
const distSrcDir = path.join(rootDir, "dist");

function parseTargetDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--target" && argv[i + 1]) {
      return path.resolve(argv[i + 1]);
    }
    if (arg.startsWith("--target=")) {
      return path.resolve(arg.slice("--target=".length));
    }
  }
  return path.join(os.homedir(), ".gemini", "config", "plugins", "agy-mg");
}

async function assertFileExists(filePath, hint) {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size === 0) {
      throw new Error(`Expected non-empty file at ${filePath}. ${hint}`);
    }
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      throw new Error(`Missing required file: ${filePath}. ${hint}`);
    }
    throw err;
  }
}

async function copyTree(srcDir, destDir, copiedFiles, rootTarget) {
  await fs.mkdir(destDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyTree(srcPath, destPath, copiedFiles, rootTarget);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, destPath);
      copiedFiles.push(path.relative(rootTarget, destPath).replace(/\\/g, "/"));
    }
  }
}

async function main() {
  const targetDir = parseTargetDir(process.argv.slice(2));

  await assertFileExists(
    path.join(pluginSrcDir, "plugin.json"),
    "Ensure plugin/plugin.json exists.",
  );
  await assertFileExists(
    path.join(distSrcDir, "mcp-server.mjs"),
    "Run `npm run build` first.",
  );
  await assertFileExists(
    path.join(distSrcDir, "cli.mjs"),
    "Run `npm run build` first.",
  );
  await assertFileExists(
    path.join(distSrcDir, "ui", "app.html"),
    "Run `npm run build` first.",
  );

  await fs.mkdir(targetDir, { recursive: true });

  // Clean managed subdirectories so stale assets don't linger across reinstalls
  for (const managedSubdir of ["dist", "hooks", "rules", "skills", "assets"]) {
    await fs.rm(path.join(targetDir, managedSubdir), {
      recursive: true,
      force: true,
    });
  }

  const copiedFiles = [];
  await copyTree(pluginSrcDir, targetDir, copiedFiles, targetDir);
  await copyTree(distSrcDir, path.join(targetDir, "dist"), copiedFiles, targetDir);

  if (process.platform !== "win32") {
    for (const rel of [
      "dist/mcp-server.mjs",
      "dist/cli.mjs",
      "hooks/pre-invocation.mjs",
    ]) {
      await fs.chmod(path.join(targetDir, rel), 0o755).catch(() => undefined);
    }
  }

  copiedFiles.sort();
  console.log(`[install:plugin] Installed agy-mg to: ${targetDir}`);
  console.log(`[install:plugin] Copied ${copiedFiles.length} files:`);
  for (const rel of copiedFiles) {
    console.log(`  - ${rel}`);
  }
}

main().catch((err) => {
  console.error(
    "[install:plugin] Failed:",
    err instanceof Error ? err.message : err,
  );
  process.exit(1);
});
