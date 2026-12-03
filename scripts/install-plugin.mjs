#!/usr/bin/env node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const rootDir = path.resolve(path.dirname(scriptPath), "..");
const pluginSrcDir = path.join(rootDir, "plugin");
const distSrcDir = path.join(rootDir, "dist");
const pluginFiles = ["plugin.json", "mcp_config.json", "hooks.json", "hooks/pre-invocation.mjs"];
const distFiles = ["mcp-server.mjs", "cli.mjs", "ui/app.html"];
const managedSubdirs = ["dist", "hooks", "rules", "skills", "assets"];

function parseTargetDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--target" || arg.startsWith("--target=")) {
      const target = arg === "--target" ? argv[i + 1] : arg.slice("--target=".length);
      if (!target || (arg === "--target" && target.startsWith("--"))) {
        throw new Error('Flag "--target" requires a value');
      }
      return path.resolve(target);
    }
  }
  return path.join(os.homedir(), ".gemini", "config", "plugins", "agy-mg");
}

async function statIfPresent(filePath) {
  try {
    return await fs.lstat(filePath);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
}

async function verifyFiles(dir, required, hint) {
  for (const rel of required) {
    const filePath = path.join(dir, rel);
    const stat = await statIfPresent(filePath);
    if (!stat?.isFile() || stat.size === 0) {
      throw new Error(`Missing required non-empty file: ${filePath}. ${hint}`);
    }
  }
}

async function copyTree(srcDir, destDir, copiedFiles, stageDir) {
  await fs.mkdir(destDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyTree(srcPath, destPath, copiedFiles, stageDir);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, destPath);
      copiedFiles.push(path.relative(stageDir, destPath).replace(/\\/g, "/"));
    }
  }
}

const LOCK_ERROR_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

async function copyRecursive(src, dest) {
  const stat = await fs.lstat(src);
  if (stat.isDirectory()) {
    await fs.mkdir(dest, { recursive: true });
    const entries = await fs.readdir(src, { withFileTypes: true });
    for (const entry of entries) {
      await copyRecursive(path.join(src, entry.name), path.join(dest, entry.name));
    }
  } else if (stat.isFile()) {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest);
  }
}

async function syncPathInPlace(src, dest) {
  const srcStat = await fs.lstat(src);
  const destStat = await statIfPresent(dest);

  if (srcStat.isFile()) {
    if (destStat?.isDirectory()) {
      await fs.rm(dest, { recursive: true, force: true });
    }
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest);
    return;
  }

  if (!srcStat.isDirectory()) return;

  if (destStat && !destStat.isDirectory()) {
    await fs.rm(dest, { force: true });
  }
  await fs.mkdir(dest, { recursive: true });

  const srcEntries = await fs.readdir(src, { withFileTypes: true });
  const srcNames = new Set(srcEntries.map((e) => e.name));

  for (const entry of srcEntries) {
    await syncPathInPlace(path.join(src, entry.name), path.join(dest, entry.name));
  }

  const destEntries = await fs.readdir(dest, { withFileTypes: true });
  for (const entry of destEntries) {
    if (!srcNames.has(entry.name)) {
      await fs.rm(path.join(dest, entry.name), { recursive: true, force: true });
    }
  }
}

async function replaceInstallation(stageDir, targetDir) {
  // This directory serializes replacements and holds the previous files during an update.
  const backupDir = path.join(path.dirname(targetDir), `.${path.basename(targetDir)}.install-backup`);
  try {
    await fs.mkdir(backupDir);
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    throw new Error(`Installation is already in progress or has recovery files at ${backupDir}.`);
  }

  /** @type {Array<{ name: string; mode: "rename" | "inplace" }>} */
  const saved = [];
  /** @type {Array<{ name: string; mode: "rename" | "inplace" }>} */
  const installed = [];
  let keepBackup = false;
  try {
    const target = await statIfPresent(targetDir);
    if (!target) {
      await fs.rename(stageDir, targetDir);
      return;
    }
    if (!target.isDirectory()) throw new Error(`Install target is not a directory: ${targetDir}`);

    const stagedNames = new Set(await fs.readdir(stageDir));
    for (const name of new Set([...managedSubdirs, ...stagedNames])) {
      const livePath = path.join(targetDir, name);
      const backupPath = path.join(backupDir, name);
      const stagedPath = path.join(stageDir, name);
      const hasStaged = stagedNames.has(name);
      const liveStat = await statIfPresent(livePath);

      if (liveStat) {
        let usedInPlace = false;
        try {
          await fs.rename(livePath, backupPath);
          saved.push({ name, mode: "rename" });
        } catch (renameErr) {
          if (!LOCK_ERROR_CODES.has(renameErr?.code)) throw renameErr;
          // Windows locks directories whose files are watched/running (e.g. live MCP server in dist/).
          // Fall back to copying live files into backupDir and syncing staged files in-place.
          await copyRecursive(livePath, backupPath);
          saved.push({ name, mode: "inplace" });
          usedInPlace = true;
        }

        if (hasStaged) {
          if (usedInPlace) {
            installed.push({ name, mode: "inplace" });
            await syncPathInPlace(stagedPath, livePath);
          } else {
            await fs.rename(stagedPath, livePath);
            installed.push({ name, mode: "rename" });
          }
        } else if (usedInPlace && liveStat.isDirectory()) {
          // Stale managed directory not present in staged bundle: clear its entries in-place
          const entries = await fs.readdir(livePath);
          for (const entry of entries) {
            await fs.rm(path.join(livePath, entry), { recursive: true, force: true });
          }
          await fs.rm(livePath, { recursive: true, force: true }).catch(() => undefined);
        }
      } else if (hasStaged) {
        await fs.rename(stagedPath, livePath);
        installed.push({ name, mode: "rename" });
      }
    }
  } catch (err) {
    try {
      for (const entry of installed.reverse()) {
        if (entry.mode === "rename") {
          await fs.rename(path.join(targetDir, entry.name), path.join(stageDir, entry.name));
        }
      }
      for (const entry of saved.reverse()) {
        if (entry.mode === "rename") {
          await fs.rename(path.join(backupDir, entry.name), path.join(targetDir, entry.name));
        } else {
          await syncPathInPlace(path.join(backupDir, entry.name), path.join(targetDir, entry.name));
        }
      }
    } catch (rollbackError) {
      keepBackup = true;
      throw new AggregateError([err, rollbackError], `Install failed and rollback was incomplete. Recovery files: ${backupDir}`);
    }
    throw err;
  } finally {
    if (!keepBackup) await fs.rm(backupDir, { recursive: true, force: true });
  }
}

/**
 * @param {string} targetDir
 * @param {{ sourceRoot?: string }} [options]
 * @returns {Promise<string[]>}
 */
export async function installPlugin(targetDir, options = {}) {
  const sourceRoot = options.sourceRoot ? path.resolve(options.sourceRoot) : rootDir;
  const activePluginSrcDir = path.join(sourceRoot, "plugin");
  const activeDistSrcDir = path.join(sourceRoot, "dist");

  await verifyFiles(activePluginSrcDir, pluginFiles, "Ensure the plugin source is complete.");
  await verifyFiles(activeDistSrcDir, distFiles, "Run `npm run build` first.");

  const parentDir = path.dirname(targetDir);
  const overlaps = (a, b) => {
    const rel = path.relative(a, b);
    return !path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..";
  };
  for (const source of [activePluginSrcDir, activeDistSrcDir]) {
    if (overlaps(source, parentDir) || overlaps(source, targetDir) || overlaps(targetDir, source)) {
      throw new Error(`Cannot stage or install over source directory: ${source}`);
    }
  }
  await fs.mkdir(parentDir, { recursive: true });
  const tempDir = await fs.mkdtemp(path.join(parentDir, `.${path.basename(targetDir)}.install-stage-`));
  try {
    const stageDir = path.join(tempDir, "plugin");
    const copiedFiles = [];
    const stagedDist = path.join(stageDir, "dist");
    await copyTree(activePluginSrcDir, stageDir, copiedFiles, stageDir);
    await copyTree(activeDistSrcDir, stagedDist, copiedFiles, stageDir);
    await verifyFiles(stageDir, pluginFiles, "Check the staged plugin files.");
    await verifyFiles(stagedDist, distFiles, "Check the staged build files.");

    if (process.platform !== "win32") {
      for (const rel of ["dist/mcp-server.mjs", "dist/cli.mjs", "hooks/pre-invocation.mjs"]) {
        await fs.chmod(path.join(stageDir, rel), 0o755);
      }
    }

    await replaceInstallation(stageDir, targetDir);
    return copiedFiles.sort();
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  const targetDir = parseTargetDir(process.argv.slice(2));
  const copiedFiles = await installPlugin(targetDir);
  console.log(`[install:plugin] Installed agy-mg to: ${targetDir}`);
  console.log(`[install:plugin] Copied ${copiedFiles.length} files:`);
  for (const rel of copiedFiles) {
    console.log(`  - ${rel}`);
  }
}

// The CLI bundle includes this module and has its own entry point in dist/.
if (path.basename(scriptPath) === "install-plugin.mjs" && process.argv[1] &&
    path.relative(scriptPath, path.resolve(process.argv[1])) === "") {
  main().catch((err) => {
    console.error("[install:plugin] Failed:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
