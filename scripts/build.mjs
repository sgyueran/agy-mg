#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
const uiDistDir = path.join(distDir, "ui");

const NODE_ESM_BANNER = [
  "#!/usr/bin/env node",
  'import { createRequire as __agyMgCreateRequire } from "node:module";',
  "const require = __agyMgCreateRequire(import.meta.url);",
].join("\n");

const MAX_APP_HTML_BYTES = 10 * 1024 * 1024; // Antigravity MCP App limit: 10 MiB

function escapeInlineScript(js) {
  return js.replace(/<\/(script)/gi, "<\\/$1");
}

function escapeInlineStyle(css) {
  return css.replace(/<\/(style)/gi, "<\\/$1");
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function bundleNodeEntry(entryRelPath, outRelPath) {
  const entryPath = path.join(rootDir, entryRelPath);
  const outPath = path.join(rootDir, outRelPath);

  if (!(await fileExists(entryPath))) {
    throw new Error(`Missing build entrypoint: ${entryRelPath}`);
  }

  await esbuild.build({
    entryPoints: [entryPath],
    outfile: outPath,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    sourcemap: false,
    minify: false,
    logLevel: "info",
    banner: {
      js: NODE_ESM_BANNER,
    },
    external: [],
  });

  if (process.platform !== "win32") {
    await fs.chmod(outPath, 0o755).catch(() => undefined);
  }

  const stat = await fs.stat(outPath);
  console.log(`[build] ${outRelPath} (${(stat.size / 1024).toFixed(1)} KiB)`);
}

async function bundleUiHtml() {
  const htmlPath = path.join(rootDir, "src", "ui", "index.html");
  const appTsPath = path.join(rootDir, "src", "ui", "app.ts");
  const cssPath = path.join(rootDir, "src", "ui", "styles.css");

  if (!(await fileExists(htmlPath))) {
    throw new Error("Missing UI template: src/ui/index.html");
  }
  if (!(await fileExists(appTsPath))) {
    throw new Error("Missing UI entrypoint: src/ui/app.ts");
  }

  const buildResult = await esbuild.build({
    entryPoints: [appTsPath],
    bundle: true,
    write: false,
    outdir: "virtual",
    platform: "browser",
    format: "esm",
    target: "es2022",
    minify: true,
    sourcemap: false,
    metafile: true,
    logLevel: "info",
  });

  const jsFiles = buildResult.outputFiles.filter((f) => f.path.endsWith(".js"));
  const emittedCssFiles = buildResult.outputFiles.filter((f) =>
    f.path.endsWith(".css"),
  );

  if (jsFiles.length === 0) {
    throw new Error("esbuild did not produce any JS bundle for src/ui/app.ts");
  }

  const bundledJs = jsFiles.map((f) => f.text).join("\n");

  const importedInputs = new Set(
    Object.keys(buildResult.metafile?.inputs ?? {}).map((p) =>
      path.resolve(rootDir, p).toLowerCase(),
    ),
  );

  const cssChunks = emittedCssFiles.map((f) => f.text);
  if (
    (await fileExists(cssPath)) &&
    !importedInputs.has(path.resolve(cssPath).toLowerCase())
  ) {
    const rawCss = await fs.readFile(cssPath, "utf8");
    const minifiedCss = await esbuild.transform(rawCss, {
      loader: "css",
      minify: true,
    });
    cssChunks.unshift(minifiedCss.code);
  }
  const bundledCss = cssChunks.join("\n").trim();

  let html = await fs.readFile(htmlPath, "utf8");

  const styleTag = `<style>\n${escapeInlineStyle(bundledCss)}\n</style>`;
  const scriptTag = `<script type="module">\n${escapeInlineScript(bundledJs)}\n</script>`;

  // Inline CSS: replace local stylesheet link or placeholder comment, else insert before </head>
  const cssLinkRe =
    /<link\b[^>]*rel=["']stylesheet["'][^>]*href=["'](?:\.\/)?styles\.css["'][^>]*>/i;
  const cssCommentRe = /<!--\s*AGY_MG_CSS\s*-->/i;
  if (cssLinkRe.test(html)) {
    html = html.replace(cssLinkRe, () => styleTag);
  } else if (cssCommentRe.test(html)) {
    html = html.replace(cssCommentRe, () => styleTag);
  } else if (bundledCss.length > 0) {
    if (/<\/head>/i.test(html)) {
      html = html.replace(/<\/head>/i, () => `${styleTag}\n</head>`);
    } else {
      html = `${styleTag}\n${html}`;
    }
  }

  // Inline JS: replace local app script tag or placeholder comment, else insert before </body>
  const appScriptRe =
    /<script\b[^>]*src=["'](?:\.\/)?app\.(?:ts|js|mjs)["'][^>]*>\s*<\/script>/i;
  const jsCommentRe = /<!--\s*AGY_MG_JS\s*-->/i;
  if (appScriptRe.test(html)) {
    html = html.replace(appScriptRe, () => scriptTag);
  } else if (jsCommentRe.test(html)) {
    html = html.replace(jsCommentRe, () => scriptTag);
  } else if (/<\/body>/i.test(html)) {
    html = html.replace(/<\/body>/i, () => `${scriptTag}\n</body>`);
  } else {
    html = `${html}\n${scriptTag}`;
  }

  // Guard against external CDN script/style links (Antigravity CSP default-src 'none')
  if (/<script\b[^>]*\bsrc=["']https?:\/\//i.test(html)) {
    throw new Error("dist/ui/app.html contains an external <script src=http...> URL (violates MCP App CSP).");
  }
  if (/<link\b[^>]*\bhref=["']https?:\/\//i.test(html)) {
    throw new Error("dist/ui/app.html contains an external <link href=http...> URL (violates MCP App CSP).");
  }

  const byteLen = Buffer.byteLength(html, "utf8");
  if (byteLen === 0 || byteLen > MAX_APP_HTML_BYTES) {
    throw new Error(
      `dist/ui/app.html size (${byteLen} bytes) must be > 0 and <= ${MAX_APP_HTML_BYTES} bytes.`,
    );
  }

  await fs.mkdir(uiDistDir, { recursive: true });
  const outHtmlPath = path.join(uiDistDir, "app.html");
  await fs.writeFile(outHtmlPath, html, "utf8");
  console.log(
    `[build] dist/ui/app.html (${(byteLen / 1024).toFixed(1)} KiB, self-contained)`,
  );
}

async function main() {
  await fs.mkdir(distDir, { recursive: true });
  await bundleNodeEntry("src/server/index.ts", "dist/mcp-server.mjs");
  await bundleNodeEntry("src/cli/index.ts", "dist/cli.mjs");
  await bundleUiHtml();
  console.log("[build] Done.");
}

main().catch((err) => {
  console.error("[build] Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
