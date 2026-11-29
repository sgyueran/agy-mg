import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const APP_RESOURCE_URI = "ui://agy-mg/panel.html";
export const APP_RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";

const FALLBACK_APP_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>agy-mg Workers</title>
  <style>
    body {
      margin: 0;
      padding: 16px;
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
      background: var(--color-background-primary, #ffffff);
      color: var(--color-text-primary, #1f2328);
    }
    .card {
      border: 1px solid var(--color-border-primary, #d0d7de);
      border-radius: 10px;
      padding: 16px;
      background: var(--color-background-secondary, #f6f8fa);
    }
    h1 { margin: 0 0 8px; font-size: 16px; }
    p { margin: 0; font-size: 13px; color: var(--color-text-secondary, #59636e); }
  </style>
</head>
<body>
  <div class="card">
    <h1>agy-mg Workers</h1>
    <p>UI bundle has not been built yet. Run <code>npm run build</code> to generate <code>dist/ui/app.html</code>.</p>
  </div>
</body>
</html>
`;

function candidateHtmlPaths(): string[] {
  const paths: string[] = [];
  const envOverride = process.env.AGY_MG_APP_HTML?.trim();
  if (envOverride) {
    paths.push(path.resolve(envOverride));
  }
  // When running from bundled dist/mcp-server.mjs -> dist/ui/app.html
  paths.push(path.resolve(__dirname, "ui", "app.html"));
  // When running from source src/server/app-html.ts -> dist/ui/app.html
  paths.push(path.resolve(__dirname, "..", "..", "dist", "ui", "app.html"));
  return paths;
}

/**
 * Loads the self-contained MCP App HTML document.
 * Checks AGY_MG_APP_HTML override first (for fast UI iteration),
 * then dist/ui/app.html relative to the server module, with a safe fallback.
 */
export async function loadAppHtml(): Promise<string> {
  for (const filePath of candidateHtmlPaths()) {
    try {
      const content = await fs.readFile(filePath, "utf8");
      if (content.trim().length > 0) {
        return content;
      }
    } catch {
      // Try next candidate path
    }
  }
  return FALLBACK_APP_HTML;
}
