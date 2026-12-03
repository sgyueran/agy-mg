import { redactSecretText, resolveHeaders } from "../config/store.js";

const RETRYABLE_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504, 529]);
const SENSITIVE_HEADER_RE =
  /^(authorization|proxy-authorization|x-api-key|x-goog-api-key|api-key|x-auth-token|cookie)$/i;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:key|api_key|apikey|token|access_token|secret)=)[^&\s"'<>]+/gi;
const LEADING_VERSION_RE = /^\/(v\d+(?:alpha|beta)?)(?=\/|$)/i;
const TRAILING_VERSION_RE = /\/(v\d+(?:alpha|beta)?)$/i;

export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_BASE_RETRY_DELAY_MS = 200;
export const DEFAULT_MAX_RETRY_DELAY_MS = 5_000;
export const MAX_RETRY_AFTER_MS = 10_000;
export const MAX_SSE_BUFFER_CHARS = 4 * 1024 * 1024;

export interface ProtocolErrorOptions {
  status?: number;
  provider: string;
  snippet?: string;
  retryable?: boolean;
  code?: string;
  cause?: unknown;
  secrets?: Array<string | undefined>;
}

/**
 * Structured error thrown by protocol adapters.
 * Always redacts API keys, auth headers, and sensitive query parameters.
 */
export class ProtocolError extends Error {
  readonly status?: number;
  readonly provider: string;
  readonly snippet?: string;
  readonly retryable: boolean;
  readonly code?: string;

  constructor(message: string, options: ProtocolErrorOptions) {
    const secrets = options.secrets ?? [];
    const safeMessage = redactErrorText(message, secrets);
    super(safeMessage, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ProtocolError";
    this.status = options.status;
    this.provider = options.provider;
    this.retryable =
      options.retryable ??
      (options.status !== undefined && RETRYABLE_STATUS_CODES.has(options.status));
    this.code = options.code;
    if (options.snippet !== undefined) {
      const redactedSnippet = redactErrorText(options.snippet, secrets).trim();
      this.snippet =
        redactedSnippet.length > 500
          ? `${redactedSnippet.slice(0, 497)}...`
          : redactedSnippet;
    }
  }
}

/**
 * Redacts explicit secrets, sensitive headers, and sensitive URL query params from text.
 */
export function redactErrorText(
  text: string,
  secrets: Array<string | undefined> = [],
): string {
  let out = redactSecretText(text, secrets);
  out = out.replace(SENSITIVE_QUERY_PARAM_RE, "$1[REDACTED]");
  return out;
}

/**
 * Collects all sensitive values from apiKey and request headers so they can be redacted
 * from any error messages or snippets.
 */
export function collectSecretValues(
  apiKey?: string,
  headers?: Record<string, string>,
): string[] {
  const secrets: string[] = [];
  const push = (val?: string) => {
    const trimmed = val?.trim();
    if (!trimmed) return;
    secrets.push(trimmed);
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(trimmed);
    if (bearerMatch?.[1]) {
      secrets.push(bearerMatch[1].trim());
    }
  };

  push(apiKey);
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      if (SENSITIVE_HEADER_RE.test(k)) {
        push(v);
      }
    }
  }
  return secrets;
}

/**
 * Checks whether a header record contains a header name (case-insensitive).
 */
export function hasHeader(
  headers: Record<string, string>,
  name: string,
): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

/**
 * Case-insensitively merges base headers with resolved custom profile headers.
 * Custom headers override base headers when names match case-insensitively.
 */
export function mergeHeaders(
  baseHeaders: Record<string, string>,
  customProfileHeaders?: Record<string, string>,
): Record<string, string> {
  const resolvedCustom = resolveHeaders(customProfileHeaders);
  const result: Record<string, string> = {};
  const keyMap = new Map<string, string>();

  const setHeader = (key: string, value: string) => {
    const lower = key.toLowerCase();
    const existingKey = keyMap.get(lower);
    if (existingKey && existingKey !== key) {
      delete result[existingKey];
    }
    keyMap.set(lower, key);
    result[key] = value;
  };

  for (const [k, v] of Object.entries(baseHeaders)) {
    if (v !== undefined && v !== "") {
      setHeader(k, v);
    }
  }
  for (const [k, v] of Object.entries(resolvedCustom)) {
    if (v !== undefined && v !== "") {
      setHeader(k, v);
    }
  }
  return result;
}

/**
 * Safely joins baseUrl and an endpoint path without double slashes, without dropping
 * version segments on baseUrl, and without duplicating overlapping version prefixes
 * (e.g. `.../v1` + `/v1/messages` -> `.../v1/messages`).
 */
export function joinEndpointUrl(
  baseUrl: string,
  endpointPath: string | undefined,
  defaultPath: string,
  provider = "http",
): string {
  const customPath = endpointPath?.trim();
  if (customPath && /^https?:\/\//i.test(customPath)) {
    return customPath;
  }

  const trimmedBase = baseUrl.trim();
  if (!trimmedBase) {
    throw new ProtocolError(`Missing baseUrl for ${provider} protocol`, {
      provider,
      retryable: false,
      code: "MISSING_BASE_URL",
    });
  }

  let url: URL;
  try {
    url = new URL(trimmedBase);
  } catch (err) {
    throw new ProtocolError(`Invalid baseUrl for ${provider}: ${trimmedBase}`, {
      provider,
      retryable: false,
      code: "INVALID_BASE_URL",
      cause: err,
    });
  }

  const rawTarget = customPath || defaultPath.trim();
  if (!rawTarget) {
    return url.toString();
  }

  const queryIdx = rawTarget.indexOf("?");
  const rawPathPart = queryIdx >= 0 ? rawTarget.slice(0, queryIdx) : rawTarget;
  const rawQueryPart = queryIdx >= 0 ? rawTarget.slice(queryIdx + 1) : "";

  const basePath = url.pathname.replace(/\/+$/, "");
  let relPath = rawPathPart.startsWith("/") ? rawPathPart : `/${rawPathPart}`;
  relPath = relPath.replace(/\/{2,}/g, "/");

  const baseVersionMatch = TRAILING_VERSION_RE.exec(basePath);
  const relVersionMatch = LEADING_VERSION_RE.exec(relPath);

  if (baseVersionMatch && relVersionMatch) {
    const sameVersion =
      baseVersionMatch[1].toLowerCase() === relVersionMatch[1].toLowerCase();
    // Deduplicate when version matches exactly, or when using defaultPath against a versioned baseUrl
    if (sameVersion || !customPath) {
      relPath = relPath.slice(relVersionMatch[0].length) || "";
      if (relPath && !relPath.startsWith("/")) {
        relPath = `/${relPath}`;
      }
    }
  }

  // If using defaultPath and baseUrl already points directly at that endpoint, avoid duplicating it
  if (!customPath && relPath && basePath.toLowerCase().endsWith(relPath.toLowerCase())) {
    relPath = "";
  }

  url.pathname = `${basePath}${relPath}` || "/";

  if (rawQueryPart) {
    const extraParams = new URLSearchParams(rawQueryPart);
    for (const [k, v] of extraParams.entries()) {
      url.searchParams.set(k, v);
    }
  }

  return url.toString();
}

export interface HttpRequestOptions {
  provider: string;
  headers: Record<string, string>;
  apiKey?: string;
  timeoutMs?: number;
  /** Per-chunk idle timeout for SSE streams (defaults to timeoutMs) */
  idleTimeoutMs?: number;
  maxRetries?: number;
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  signal?: AbortSignal;
  method?: "POST" | "GET";
}

export interface HttpJsonResult<T = unknown> {
  data: T;
  status: number;
  headers: Headers;
  latencyMs: number;
  attempts: number;
}

export interface SseEvent {
  event?: string;
  data: string;
  id?: string;
}

export type HttpJsonOrSseResult<T = unknown> =
  | ({ mode: "json" } & HttpJsonResult<T>)
  | {
      mode: "sse";
      stream: AsyncGenerator<SseEvent, void, unknown>;
      status: number;
      headers: Headers;
      latencyMs: number;
      attempts: number;
    };

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    return delta > 0 ? delta : 0;
  }

  return undefined;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error("Request aborted"));
    }
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Request aborted"));
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Request aborted"));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function computeRetryDelayMs(
  attempt: number,
  retryAfterHeader: string | null,
  baseDelayMs: number,
  maxDelayMs: number,
): number {
  const retryAfter = parseRetryAfterMs(retryAfterHeader);
  if (retryAfter !== undefined) {
    return Math.max(0, Math.min(retryAfter, MAX_RETRY_AFTER_MS));
  }
  const exp = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
  // Equal jitter in [0.5x, 1.0x] to spread concurrent retries
  const jitter = 0.5 + Math.random() * 0.5;
  return Math.round(exp * jitter);
}

interface AttemptController {
  signal: AbortSignal;
  cleanup: () => void;
  didTimeout: () => boolean;
}

function createAttemptSignal(
  timeoutMs: number,
  outerSignal?: AbortSignal,
): AttemptController {
  const controller = new AbortController();
  let timedOut = false;

  const onOuterAbort = () => {
    controller.abort(outerSignal?.reason ?? new Error("Request aborted"));
  };

  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort(outerSignal.reason ?? new Error("Request aborted"));
    } else {
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
  }

  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
        }, timeoutMs)
      : undefined;

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (timer !== undefined) clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onOuterAbort);
    },
  };
}

function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "AbortError") return false;
  // Undici / native fetch network errors are usually TypeError with cause codes
  const msg = err.message.toLowerCase();
  return (
    err instanceof TypeError ||
    msg.includes("fetch failed") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("econnrefused") ||
    msg.includes("socket hang up") ||
    msg.includes("other side closed")
  );
}

async function fetchWithRetry(
  url: string,
  body: unknown | undefined,
  options: HttpRequestOptions,
): Promise<{
  response: Response;
  latencyMs: number;
  attempts: number;
  attemptCtrl: AttemptController;
  timeoutMs: number;
}> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
  const baseRetryDelayMs = options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  const secrets = collectSecretValues(options.apiKey, options.headers);
  const method = options.method ?? "POST";
  const serializedBody = body !== undefined ? JSON.stringify(body) : undefined;
  const start = Date.now();

  let lastError: ProtocolError | undefined;

  const sleepOrAbort = async (delayMs: number): Promise<void> => {
    try {
      await sleepWithSignal(delayMs, options.signal);
    } catch (sleepErr) {
      if (options.signal?.aborted) {
        throw new ProtocolError(`${options.provider} request aborted`, {
          provider: options.provider,
          retryable: false,
          code: "ABORTED",
          cause: sleepErr,
          secrets,
        });
      }
      throw sleepErr;
    }
  };

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (options.signal?.aborted) {
      throw new ProtocolError(`${options.provider} request aborted`, {
        provider: options.provider,
        retryable: false,
        code: "ABORTED",
        secrets,
      });
    }

    const attemptCtrl = createAttemptSignal(timeoutMs, options.signal);
    try {
      const response = await fetch(url, {
        method,
        headers: options.headers,
        body: serializedBody,
        signal: attemptCtrl.signal,
      });

      if (response.ok) {
        // Keep attemptCtrl active until the caller finishes reading non-SSE text
        // or hands off to SSE idle-timeout handling.
        return {
          response,
          latencyMs: Date.now() - start,
          attempts: attempt + 1,
          attemptCtrl,
          timeoutMs,
        };
      }

      const rawErrorText = await response.text().catch(() => "");
      const retryable = RETRYABLE_STATUS_CODES.has(response.status);
      const safeSnippet = redactErrorText(rawErrorText, secrets);
      const snippetPreview =
        safeSnippet.length > 300 ? `${safeSnippet.slice(0, 297)}...` : safeSnippet;

      const err = new ProtocolError(
        `${options.provider} HTTP ${response.status}${
          snippetPreview ? `: ${snippetPreview}` : ""
        }`,
        {
          status: response.status,
          provider: options.provider,
          snippet: rawErrorText,
          retryable,
          code: `HTTP_${response.status}`,
          secrets,
        },
      );

      attemptCtrl.cleanup();

      if (retryable && attempt < maxRetries) {
        lastError = err;
        const delayMs = computeRetryDelayMs(
          attempt,
          response.headers.get("retry-after"),
          baseRetryDelayMs,
          maxRetryDelayMs,
        );
        await sleepOrAbort(delayMs);
        continue;
      }

      throw err;
    } catch (err) {
      attemptCtrl.cleanup();

      if (err instanceof ProtocolError) {
        throw err;
      }

      if (attemptCtrl.didTimeout()) {
        const timeoutErr = new ProtocolError(
          `${options.provider} request timed out after ${timeoutMs}ms`,
          {
            provider: options.provider,
            retryable: true,
            code: "TIMEOUT",
            cause: err,
            secrets,
          },
        );
        if (attempt < maxRetries) {
          lastError = timeoutErr;
          const timeoutBaseDelay = Math.min(
            baseRetryDelayMs,
            Math.max(25, Math.floor(timeoutMs / 2)),
          );
          const timeoutMaxDelay = Math.min(
            maxRetryDelayMs,
            Math.max(50, timeoutMs),
          );
          const delayMs = computeRetryDelayMs(
            attempt,
            null,
            timeoutBaseDelay,
            timeoutMaxDelay,
          );
          await sleepOrAbort(delayMs);
          continue;
        }
        throw timeoutErr;
      }

      if (options.signal?.aborted) {
        throw new ProtocolError(`${options.provider} request aborted`, {
          provider: options.provider,
          retryable: false,
          code: "ABORTED",
          cause: err,
          secrets,
        });
      }

      const rawMsg = err instanceof Error ? err.message : String(err);
      const transient = isTransientNetworkError(err);
      const wrapped = new ProtocolError(
        `${options.provider} network error: ${rawMsg}`,
        {
          provider: options.provider,
          retryable: transient,
          code: "NETWORK_ERROR",
          cause: err,
          secrets,
        },
      );

      if (transient && attempt < maxRetries) {
        lastError = wrapped;
        const delayMs = computeRetryDelayMs(
          attempt,
          null,
          baseRetryDelayMs,
          maxRetryDelayMs,
        );
        await sleepOrAbort(delayMs);
        continue;
      }

      throw wrapped;
    }
  }

  throw (
    lastError ??
    new ProtocolError(`${options.provider} request failed after retries`, {
      provider: options.provider,
      retryable: false,
      secrets,
    })
  );
}

async function readResponseTextWithControl(
  response: Response,
  attemptCtrl: AttemptController,
  timeoutMs: number,
  options: HttpRequestOptions,
  secrets: string[],
): Promise<string> {
  const textPromise = response.text();
  // Prevent unhandled rejections if the abort race settles first
  textPromise.catch(() => undefined);

  const { signal } = attemptCtrl;
  let onAbort: (() => void) | undefined;

  try {
    if (signal.aborted) {
      void response.body?.cancel().catch(() => undefined);
      throw signal.reason ?? new Error("Request aborted");
    }

    const abortPromise = new Promise<never>((_, reject) => {
      onAbort = () => {
        void response.body?.cancel().catch(() => undefined);
        reject(signal.reason ?? new Error("Request aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });

    return await Promise.race([textPromise, abortPromise]);
  } catch (err) {
    if (attemptCtrl.didTimeout()) {
      throw new ProtocolError(
        `${options.provider} request timed out after ${timeoutMs}ms`,
        {
          provider: options.provider,
          retryable: true,
          code: "TIMEOUT",
          cause: err,
          secrets,
        },
      );
    }
    if (options.signal?.aborted) {
      throw new ProtocolError(`${options.provider} request aborted`, {
        provider: options.provider,
        retryable: false,
        code: "ABORTED",
        cause: err,
        secrets,
      });
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new ProtocolError(`${options.provider} network error: ${rawMsg}`, {
      provider: options.provider,
      retryable: isTransientNetworkError(err),
      code: "NETWORK_ERROR",
      cause: err,
      secrets,
    });
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    attemptCtrl.cleanup();
  }
}

export async function getJson<T = unknown>(
  url: string,
  options: Omit<HttpRequestOptions, "method">,
): Promise<HttpJsonResult<T>> {
  return postJson<T>(url, undefined, { ...options, method: "GET" });
}

/**
 * Executes a JSON HTTP request with timeout, exponential retry on 408/429/500/502/503/504/529,
 * and strict secret redaction on all errors.
 */
export async function postJson<T = unknown>(
  url: string,
  body: unknown,
  options: HttpRequestOptions,
): Promise<HttpJsonResult<T>> {
  const secrets = collectSecretValues(options.apiKey, options.headers);
  const { response, latencyMs, attempts, attemptCtrl, timeoutMs } =
    await fetchWithRetry(url, body, options);

  const rawText = await readResponseTextWithControl(
    response,
    attemptCtrl,
    timeoutMs,
    options,
    secrets,
  );
  if (!rawText.trim()) {
    throw new ProtocolError(`${options.provider} returned an empty response body`, {
      status: response.status,
      provider: options.provider,
      retryable: false,
      code: "EMPTY_RESPONSE",
      secrets,
    });
  }

  try {
    const data = JSON.parse(rawText) as T;
    return {
      data,
      status: response.status,
      headers: response.headers,
      latencyMs,
      attempts,
    };
  } catch (err) {
    throw new ProtocolError(
      `${options.provider} returned invalid JSON (HTTP ${response.status})`,
      {
        status: response.status,
        provider: options.provider,
        snippet: rawText,
        retryable: false,
        code: "INVALID_JSON",
        cause: err,
        secrets,
      },
    );
  }
}

export interface ParseSseOptions {
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  provider?: string;
  secrets?: Array<string | undefined>;
  maxBufferChars?: number;
}

/**
 * Parses an SSE ReadableStream into structured events, resetting an optional
 * per-chunk idle timer on every received byte so long reasoning runs never stall out.
 */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  options: ParseSseOptions = {},
): AsyncGenerator<SseEvent, void, unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const idleTimeoutMs = options.idleTimeoutMs ?? 0;
  const maxBufferChars = options.maxBufferChars ?? MAX_SSE_BUFFER_CHARS;
  const provider = options.provider ?? "sse";
  const secrets = options.secrets ?? [];
  let buffer = "";
  let streamEnded = false;

  const readChunkWithIdleTimeout = async (): Promise<
    ReadableStreamReadResult<Uint8Array>
  > => {
    if (options.signal?.aborted) {
      throw new ProtocolError(`${provider} stream aborted`, {
        provider,
        retryable: false,
        code: "ABORTED",
        secrets,
      });
    }
    if (idleTimeoutMs <= 0 && !options.signal) {
      return reader.read();
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    const readPromise = reader.read();
    // Prevent unhandled rejections if timeout/abort rejects first and reader.cancel() later rejects readPromise
    readPromise.catch(() => undefined);

    try {
      const racePromises: Array<Promise<ReadableStreamReadResult<Uint8Array>>> = [
        readPromise,
      ];

      if (idleTimeoutMs > 0) {
        racePromises.push(
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(
                new ProtocolError(
                  `${provider} stream idle timeout after ${idleTimeoutMs}ms`,
                  {
                    provider,
                    retryable: true,
                    code: "TIMEOUT",
                    secrets,
                  },
                ),
              );
            }, idleTimeoutMs);
          }),
        );
      }

      if (options.signal) {
        racePromises.push(
          new Promise<never>((_, reject) => {
            onAbort = () => {
              reject(
                new ProtocolError(`${provider} stream aborted`, {
                  provider,
                  retryable: false,
                  code: "ABORTED",
                  secrets,
                }),
              );
            };
            options.signal!.addEventListener("abort", onAbort, { once: true });
          }),
        );
      }

      return await Promise.race(racePromises);
    } finally {
      if (timer) clearTimeout(timer);
      if (options.signal && onAbort) {
        options.signal.removeEventListener("abort", onAbort);
      }
    }
  };

  const flushBlock = (block: string): SseEvent | undefined => {
    const lines = block.split(/\r?\n/);
    let event: string | undefined;
    let id: string | undefined;
    const dataLines: string[] = [];

    for (const line of lines) {
      if (!line || line.startsWith(":")) continue;
      const colonIdx = line.indexOf(":");
      const field = colonIdx >= 0 ? line.slice(0, colonIdx) : line;
      let value = colonIdx >= 0 ? line.slice(colonIdx + 1) : "";
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
      if (field === "event") event = value;
      else if (field === "id") id = value;
      else if (field === "data") dataLines.push(value);
    }

    if (dataLines.length === 0) return undefined;
    return {
      event,
      id,
      data: dataLines.join("\n"),
    };
  };

  try {
    while (true) {
      const { value, done } = await readChunkWithIdleTimeout();
      if (done) {
        streamEnded = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > maxBufferChars) {
        throw new ProtocolError(
          `${provider} SSE stream buffer exceeded maximum limit (${maxBufferChars} chars)`,
          {
            provider,
            retryable: false,
            code: "STREAM_BUFFER_OVERFLOW",
            secrets,
          },
        );
      }

      let sepMatch: RegExpExecArray | null;
      const sepRe = /\r?\n\r?\n/;
      while ((sepMatch = sepRe.exec(buffer)) !== null) {
        const block = buffer.slice(0, sepMatch.index);
        buffer = buffer.slice(sepMatch.index + sepMatch[0].length);
        const parsed = flushBlock(block);
        if (parsed) yield parsed;
      }
    }

    buffer += decoder.decode();
    if (buffer.length > maxBufferChars) {
      throw new ProtocolError(
        `${provider} SSE stream buffer exceeded maximum limit (${maxBufferChars} chars)`,
        {
          provider,
          retryable: false,
          code: "STREAM_BUFFER_OVERFLOW",
          secrets,
        },
      );
    }
    if (buffer.trim()) {
      const parsed = flushBlock(buffer);
      if (parsed) yield parsed;
    }
  } finally {
    if (!streamEnded) {
      await reader.cancel().catch(() => undefined);
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore if lock was already released
    }
  }
}

/**
 * Executes a JSON POST expecting a Server-Sent Events stream and yields parsed events.
 */
export async function* postSse(
  url: string,
  body: unknown,
  options: HttpRequestOptions,
): AsyncGenerator<SseEvent, void, unknown> {
  const headers = mergeHeaders(
    {
      Accept: "text/event-stream",
      "Content-Type": "application/json",
    },
    options.headers,
  );
  const secrets = collectSecretValues(options.apiKey, headers);
  const { response, attemptCtrl } = await fetchWithRetry(url, body, {
    ...options,
    headers,
  });
  // Hand off timeout/abort control to parseSseStream (per-chunk idle timeout + outer signal)
  attemptCtrl.cleanup();

  if (!response.body) {
    throw new ProtocolError(`${options.provider} SSE response had no body stream`, {
      status: response.status,
      provider: options.provider,
      retryable: false,
      code: "EMPTY_STREAM",
      secrets,
    });
  }

  yield* parseSseStream(response.body, {
    idleTimeoutMs: options.idleTimeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    signal: options.signal,
    provider: options.provider,
    secrets,
  });
}

/**
 * Dual-mode JSON POST: negotiates SSE streaming (`text/event-stream`) with per-chunk
 * idle-timeout resets, and seamlessly falls back to parsing JSON if the endpoint responds
 * with `application/json`.
 */
export async function postJsonOrSse<T = unknown>(
  url: string,
  body: unknown,
  options: HttpRequestOptions,
): Promise<HttpJsonOrSseResult<T>> {
  const headers = mergeHeaders(
    {
      Accept: "text/event-stream, application/json",
      "Content-Type": "application/json",
    },
    options.headers,
  );
  const secrets = collectSecretValues(options.apiKey, headers);
  const { response, latencyMs, attempts, attemptCtrl, timeoutMs } =
    await fetchWithRetry(url, body, {
      ...options,
      headers,
    });

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/event-stream") && response.body) {
    // Hand off timeout/abort control to parseSseStream (per-chunk idle timeout + outer signal)
    attemptCtrl.cleanup();
    return {
      mode: "sse",
      stream: parseSseStream(response.body, {
        idleTimeoutMs: options.idleTimeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        signal: options.signal,
        provider: options.provider,
        secrets,
      }),
      status: response.status,
      headers: response.headers,
      latencyMs,
      attempts,
    };
  }

  const rawText = await readResponseTextWithControl(
    response,
    attemptCtrl,
    timeoutMs,
    options,
    secrets,
  );
  if (!rawText.trim()) {
    throw new ProtocolError(`${options.provider} returned an empty response body`, {
      status: response.status,
      provider: options.provider,
      retryable: false,
      code: "EMPTY_RESPONSE",
      secrets,
    });
  }

  try {
    const data = JSON.parse(rawText) as T;
    return {
      mode: "json",
      data,
      status: response.status,
      headers: response.headers,
      latencyMs,
      attempts,
    };
  } catch (err) {
    throw new ProtocolError(
      `${options.provider} returned invalid JSON (HTTP ${response.status})`,
      {
        status: response.status,
        provider: options.provider,
        snippet: rawText,
        retryable: false,
        code: "INVALID_JSON",
        cause: err,
        secrets,
      },
    );
  }
}

/**
 * Safely parses JSON tool arguments into a plain record without crashing on malformed output.
 */
export function parseToolArguments(
  raw: unknown,
): { args: Record<string, unknown>; rawArguments?: string } {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return { args: raw as Record<string, unknown> };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { args: {}, rawArguments: raw };
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { args: parsed as Record<string, unknown>, rawArguments: raw };
      }
      return { args: { value: parsed }, rawArguments: raw };
    } catch {
      return { args: { _raw: raw }, rawArguments: raw };
    }
  }
  return { args: {} };
}
