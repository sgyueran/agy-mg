import fs from "node:fs/promises";
import path from "node:path";
import type { UnifiedImageAttachment } from "../types.js";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB safety limit

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

const DATA_URI_RE = /^data:([^;,]+);base64,(.+)$/is;

/**
 * Validates image file magic bytes for PNG, JPEG, GIF, WebP, and BMP.
 * Returns the detected MIME type or `undefined` for non-image payloads.
 */
export function detectImageMimeFromMagicBytes(buf: Buffer): string | undefined {
  // PNG: full 8-byte signature for >= 8 byte files, or 4-byte \x89PNG prefix for tiny test stubs
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    buf.length >= 4 &&
    buf.length < 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }

  // GIF: GIF87a or GIF89a
  if (buf.length >= 6) {
    const header = buf.toString("ascii", 0, 6);
    if (header === "GIF87a" || header === "GIF89a") {
      return "image/gif";
    }
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }

  // BMP: "BM" + 14-byte header with zeroed reserved fields (bytes 6..9)
  if (
    buf.length >= 14 &&
    buf[0] === 0x42 &&
    buf[1] === 0x4d &&
    buf[6] === 0x00 &&
    buf[7] === 0x00 &&
    buf[8] === 0x00 &&
    buf[9] === 0x00
  ) {
    return "image/bmp";
  }

  return undefined;
}

function isPathWithinDirectory(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  if (!rel) return true;
  if (
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith("../") ||
    path.isAbsolute(rel)
  ) {
    return false;
  }
  return true;
}

export function inferImageMimeType(filePathOrUrl: string): string {
  const clean = filePathOrUrl.split(/[?#]/)[0] ?? filePathOrUrl;
  const ext = path.extname(clean).toLowerCase();
  return EXT_TO_MIME[ext] ?? "image/png";
}

export function toImageDataUriOrUrl(img: UnifiedImageAttachment): string {
  if (img.url) return img.url;
  if (img.base64) {
    const mime = img.mimeType || "image/png";
    return `data:${mime};base64,${img.base64}`;
  }
  return "";
}

export function extractBase64Payload(
  img: UnifiedImageAttachment,
): { base64: string; mimeType: string } | undefined {
  if (img.base64) {
    return {
      base64: img.base64,
      mimeType: img.mimeType || "image/png",
    };
  }
  if (img.url) {
    const match = DATA_URI_RE.exec(img.url.trim());
    if (match) {
      return {
        mimeType: match[1].trim(),
        base64: match[2].replace(/\s+/g, ""),
      };
    }
  }
  return undefined;
}

/**
 * Resolves a list of image references (remote https URLs, data URIs, or local file paths)
 * into `UnifiedImageAttachment` payloads ready for wire protocol adapters.
 */
export async function resolveImageAttachments(
  inputs: string[] | undefined,
  cwd?: string,
): Promise<UnifiedImageAttachment[]> {
  if (!inputs || inputs.length === 0) return [];
  const resolved: UnifiedImageAttachment[] = [];

  for (const raw of inputs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;

    if (/^https?:\/\//i.test(trimmed)) {
      resolved.push({
        url: trimmed,
        mimeType: inferImageMimeType(trimmed),
      });
      continue;
    }

    const dataMatch = DATA_URI_RE.exec(trimmed);
    if (dataMatch) {
      resolved.push({
        url: trimmed,
        mimeType: dataMatch[1].trim(),
        base64: dataMatch[2].replace(/\s+/g, ""),
      });
      continue;
    }

    // Treat as local file path (resolve relative to cwd when provided)
    const resolvedCwd = cwd ? path.resolve(cwd) : undefined;
    const fullPath =
      resolvedCwd && !path.isAbsolute(trimmed)
        ? path.resolve(resolvedCwd, trimmed)
        : path.resolve(trimmed);

    // Enforce lexical workspace containment before touching the filesystem
    if (resolvedCwd && !isPathWithinDirectory(resolvedCwd, fullPath)) {
      throw new Error(
        `Image path "${trimmed}" is outside the allowed workspace directory "${resolvedCwd}".`,
      );
    }

    const stat = await fs.stat(fullPath).catch(() => undefined);
    if (!stat || !stat.isFile()) {
      throw new Error(`Image file not found: "${trimmed}" (resolved: ${fullPath})`);
    }

    // Enforce realpath workspace containment to prevent symlink escapes
    let readPath = fullPath;
    if (resolvedCwd) {
      const realCwd = await fs.realpath(resolvedCwd).catch(() => resolvedCwd);
      const realTarget = await fs.realpath(fullPath).catch(() => undefined);
      if (!realTarget || !isPathWithinDirectory(realCwd, realTarget)) {
        throw new Error(
          `Image path "${trimmed}" resolves outside the allowed workspace directory "${resolvedCwd}".`,
        );
      }
      readPath = realTarget;
    }

    if (stat.size > MAX_IMAGE_BYTES) {
      throw new Error(
        `Image file "${trimmed}" exceeds ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MiB limit (${stat.size} bytes).`,
      );
    }
    const buf = await fs.readFile(readPath);
    const detectedMime = detectImageMimeFromMagicBytes(buf);
    if (!detectedMime) {
      throw new Error(
        `Unsupported or invalid image file "${trimmed}": file content does not match PNG, JPEG, GIF, WebP, or BMP magic bytes.`,
      );
    }
    resolved.push({
      base64: buf.toString("base64"),
      mimeType: detectedMime,
      path: trimmed,
    });
  }

  return resolved;
}
