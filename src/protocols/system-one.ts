import type {
  ModelProfile,
  SystemOneAnswer,
  SystemOneBox,
  SystemOneDialect,
  SystemOneQuestion,
  SystemOneQuestionType,
  SystemOneRequest,
  SystemOneResponse,
  TokenUsage,
  UnifiedRequest,
  UnifiedResponse,
} from "../types.js";
import {
  ProtocolError,
  hasHeader,
  joinEndpointUrl,
  mergeHeaders,
  postJson,
} from "./http.js";

const SYSTEMONE_DEFAULT_PATH = "/v1/systemone";
const DECISIONS_DEFAULT_PATH = "/v1/decisions";

type ConcreteDialect = "systemone" | "decisions";

export function resolveSystemOneDialect(
  profile: Pick<ModelProfile, "baseUrl" | "endpointPath" | "systemOneDialect">,
  requestDialect?: SystemOneDialect,
): { dialect: ConcreteDialect; isAuto: boolean } {
  const chosen =
    requestDialect && requestDialect !== "auto"
      ? requestDialect
      : profile.systemOneDialect && profile.systemOneDialect !== "auto"
        ? profile.systemOneDialect
        : "auto";

  if (chosen === "systemone" || chosen === "decisions") {
    return { dialect: chosen, isAuto: false };
  }

  const targetHint = `${profile.baseUrl} ${profile.endpointPath ?? ""}`.toLowerCase();
  if (targetHint.includes("decision")) {
    return { dialect: "decisions", isAuto: true };
  }
  return { dialect: "systemone", isAuto: true };
}

function buildSystemOnePayload(
  profile: ModelProfile,
  request: SystemOneRequest,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model: profile.modelId,
    state: request.state,
    questions: request.questions.map((q) => {
      const entry: Record<string, unknown> = {
        id: q.id,
        type: q.type,
        question: q.question,
      };
      if (q.type === "choice" && q.options) {
        entry.options = q.options;
      }
      if (q.type === "score") {
        if (q.levels) entry.levels = q.levels;
        if (q.minScore !== undefined) entry.min_score = q.minScore;
        if (q.maxScore !== undefined) entry.max_score = q.maxScore;
      }
      if (q.type === "box") {
        if (q.target) entry.target = q.target;
        const img = q.imageUrl ?? request.imageUrl;
        if (img) entry.image_url = img;
      }
      if (q.type === "noul" && q.threshold !== undefined) {
        entry.threshold = q.threshold;
      }
      return entry;
    }),
  };

  if (request.imageUrl) {
    payload.image_url = request.imageUrl;
  }
  if (request.context) {
    payload.context = request.context;
  }

  return payload;
}

function buildDecisionsPayload(
  profile: ModelProfile,
  request: SystemOneRequest,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model: profile.modelId,
    input: request.imageUrl
      ? { text: request.state, image_url: request.imageUrl }
      : request.state,
    decisions: request.questions.map((q) => {
      const entry: Record<string, unknown> = {
        id: q.id,
        type: q.type,
        question: q.question,
      };
      if (q.type === "choice" && q.options) {
        entry.options = q.options;
      }
      if (q.type === "score") {
        if (q.levels) entry.levels = q.levels;
        if (q.minScore !== undefined || q.maxScore !== undefined) {
          entry.scale = {
            min: q.minScore ?? 0,
            max: q.maxScore ?? (q.levels ? Math.max(q.levels.length - 1, 1) : 1),
          };
        }
      }
      if (q.type === "box") {
        if (q.target) entry.target = q.target;
        const img = q.imageUrl ?? request.imageUrl;
        if (img) entry.image_url = img;
      }
      if (q.type === "noul" && q.threshold !== undefined) {
        entry.threshold = q.threshold;
      }
      return entry;
    }),
  };

  if (request.context) {
    payload.context = request.context;
  }

  return payload;
}

function asFiniteNumber(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim() !== "") {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function clamp01(val: number): number {
  return Math.max(0, Math.min(1, val));
}

function parseProbabilities(
  raw: unknown,
  labels?: string[],
): Record<string, number> | undefined {
  if (!raw) return undefined;

  if (Array.isArray(raw)) {
    const out: Record<string, number> = {};
    raw.forEach((item, idx) => {
      if (typeof item === "number" && Number.isFinite(item)) {
        const key = labels?.[idx] ?? String(idx);
        out[key] = item;
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const label =
          (typeof rec.option === "string" && rec.option) ||
          (typeof rec.label === "string" && rec.label) ||
          (typeof rec.name === "string" && rec.name) ||
          labels?.[idx];
        const prob = asFiniteNumber(rec.probability ?? rec.prob ?? rec.score);
        if (label && prob !== undefined) {
          out[label] = prob;
        }
      }
    });
    return Object.keys(out).length > 0 ? out : undefined;
  }

  if (typeof raw === "object") {
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const num = asFiniteNumber(v);
      if (num !== undefined) {
        out[k] = num;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  return undefined;
}

function normalizeBox(raw: unknown): SystemOneBox | undefined {
  if (!raw) return undefined;

  if (Array.isArray(raw) && raw.length >= 4) {
    const nums = raw.slice(0, 4).map(asFiniteNumber);
    if (nums.every((n): n is number => n !== undefined)) {
      return {
        top: nums[0],
        left: nums[1],
        bottom: nums[2],
        right: nums[3],
      };
    }
    return undefined;
  }

  if (typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;

  let top = asFiniteNumber(rec.top ?? rec.ymin ?? rec.y_min ?? rec.y1);
  let bottom = asFiniteNumber(rec.bottom ?? rec.ymax ?? rec.y_max ?? rec.y2);
  let left = asFiniteNumber(rec.left ?? rec.xmin ?? rec.x_min ?? rec.x1);
  let right = asFiniteNumber(rec.right ?? rec.xmax ?? rec.x_max ?? rec.x2);

  if (
    top === undefined &&
    left === undefined &&
    rec.x !== undefined &&
    rec.y !== undefined &&
    rec.width !== undefined &&
    rec.height !== undefined
  ) {
    const x = asFiniteNumber(rec.x);
    const y = asFiniteNumber(rec.y);
    const w = asFiniteNumber(rec.width);
    const h = asFiniteNumber(rec.height);
    if (x !== undefined && y !== undefined && w !== undefined && h !== undefined) {
      left = x;
      top = y;
      right = x + w;
      bottom = y + h;
    }
  }

  if (
    top === undefined ||
    bottom === undefined ||
    left === undefined ||
    right === undefined
  ) {
    return undefined;
  }

  const confidence = asFiniteNumber(rec.confidence ?? rec.score ?? rec.probability);
  const label = typeof rec.label === "string" ? rec.label : undefined;

  return {
    top,
    bottom,
    left,
    right,
    ...(label !== undefined ? { label } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
  };
}

function pickTopKey(probs: Record<string, number>): { key: string; prob: number } | undefined {
  let bestKey: string | undefined;
  let bestProb = -Infinity;
  for (const [key, prob] of Object.entries(probs)) {
    if (prob > bestProb) {
      bestProb = prob;
      bestKey = key;
    }
  }
  return bestKey !== undefined ? { key: bestKey, prob: bestProb } : undefined;
}

function normalizeAnswer(
  rawEntry: unknown,
  question: SystemOneQuestion | undefined,
  fallbackId: string,
): SystemOneAnswer {
  const rec =
    rawEntry && typeof rawEntry === "object" && !Array.isArray(rawEntry)
      ? (rawEntry as Record<string, unknown>)
      : { value: rawEntry };

  const id =
    (typeof rec.id === "string" && rec.id) || question?.id || fallbackId;
  const type = (
    question?.type ??
    (typeof rec.type === "string" ? rec.type : undefined) ??
    (typeof rec.kind === "string" ? rec.kind : undefined) ??
    "noul"
  ) as SystemOneQuestionType;

  const rationale =
    (typeof rec.rationale === "string" && rec.rationale) ||
    (typeof rec.reason === "string" && rec.reason) ||
    (typeof rec.explanation === "string" && rec.explanation) ||
    undefined;

  const explicitConfidence = asFiniteNumber(rec.confidence);

  if (type === "noul") {
    let probability = asFiniteNumber(
      rec.probability ?? rec.prob ?? rec.yes_probability ?? rec.yes ?? rec.score,
    );
    const rawBool =
      typeof rec.value === "boolean"
        ? rec.value
        : typeof rec.answer === "boolean"
          ? rec.answer
          : typeof rec.result === "boolean"
            ? rec.result
            : undefined;

    if (probability === undefined && rawBool !== undefined) {
      probability = rawBool ? 1 : 0;
    }
    if (probability !== undefined) {
      probability = clamp01(probability);
    }

    const threshold = question?.threshold ?? 0.5;
    const value =
      rawBool !== undefined
        ? rawBool
        : probability !== undefined
          ? probability >= threshold
          : undefined;
    const confidence =
      explicitConfidence ??
      (probability !== undefined ? Math.max(probability, 1 - probability) : undefined);

    return {
      id,
      type,
      ...(probability !== undefined ? { probability } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(rationale !== undefined ? { rationale } : {}),
      raw: rawEntry,
    };
  }

  if (type === "choice") {
    const probabilities = parseProbabilities(
      rec.probabilities ?? rec.probs ?? rec.distribution ?? rec.scores,
      question?.options,
    );
    let choice =
      (typeof rec.choice === "string" && rec.choice) ||
      (typeof rec.winner === "string" && rec.winner) ||
      (typeof rec.selected === "string" && rec.selected) ||
      (typeof rec.label === "string" && rec.label) ||
      (typeof rec.value === "string" && rec.value) ||
      undefined;

    if (!choice && probabilities) {
      choice = pickTopKey(probabilities)?.key;
    }

    const confidence =
      explicitConfidence ??
      (choice && probabilities && probabilities[choice] !== undefined
        ? probabilities[choice]
        : probabilities
          ? pickTopKey(probabilities)?.prob
          : undefined);

    return {
      id,
      type,
      ...(choice !== undefined ? { choice } : {}),
      ...(probabilities !== undefined ? { probabilities } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(rationale !== undefined ? { rationale } : {}),
      raw: rawEntry,
    };
  }

  if (type === "score") {
    const probabilities = parseProbabilities(
      rec.probabilities ?? rec.probs ?? rec.distribution,
      question?.levels,
    );
    let score = asFiniteNumber(rec.score ?? rec.value ?? rec.rating);
    let level =
      (typeof rec.level === "string" && rec.level) ||
      (typeof rec.label === "string" && rec.label) ||
      undefined;

    if (!level && probabilities) {
      level = pickTopKey(probabilities)?.key;
    }

    if (score === undefined && level && question?.levels) {
      const idx = question.levels.indexOf(level);
      if (idx >= 0) {
        score = idx;
      }
    }

    if (!level && score !== undefined && question?.levels && question.levels.length > 0) {
      const min = question.minScore ?? 0;
      const max = question.maxScore ?? Math.max(question.levels.length - 1, 1);
      const ratio = max > min ? clamp01((score - min) / (max - min)) : 0;
      const idx = Math.round(ratio * (question.levels.length - 1));
      level = question.levels[idx];
    }

    const confidence =
      explicitConfidence ??
      (level && probabilities && probabilities[level] !== undefined
        ? probabilities[level]
        : probabilities
          ? pickTopKey(probabilities)?.prob
          : undefined);

    return {
      id,
      type,
      ...(score !== undefined ? { score } : {}),
      ...(level !== undefined ? { level } : {}),
      ...(probabilities !== undefined ? { probabilities } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(rationale !== undefined ? { rationale } : {}),
      raw: rawEntry,
    };
  }

  // type === "box"
  const rawBoxesList = Array.isArray(rec.boxes)
    ? rec.boxes
    : Array.isArray(rec.detections)
      ? rec.detections
      : undefined;

  const boxes: SystemOneBox[] = [];
  if (rawBoxesList) {
    for (const item of rawBoxesList) {
      const parsed = normalizeBox(item);
      if (parsed) boxes.push(parsed);
    }
  }

  const primaryBox =
    normalizeBox(rec.box ?? rec.bbox ?? rec.bounding_box ?? rec) ?? boxes[0];

  if (primaryBox && boxes.length === 0) {
    boxes.push(primaryBox);
  }

  const confidence = explicitConfidence ?? primaryBox?.confidence;

  return {
    id,
    type,
    ...(primaryBox !== undefined ? { box: primaryBox } : {}),
    ...(boxes.length > 0 ? { boxes } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(rationale !== undefined ? { rationale } : {}),
    raw: rawEntry,
  };
}

function extractUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const inputTokens = asFiniteNumber(
    u.input_tokens ?? u.prompt_tokens ?? u.inputTokens,
  );
  const outputTokens = asFiniteNumber(
    u.output_tokens ?? u.completion_tokens ?? u.outputTokens,
  );
  const totalTokens = asFiniteNumber(u.total_tokens ?? u.totalTokens);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined;
  }

  const inp = inputTokens ?? 0;
  const out = outputTokens ?? 0;
  return {
    inputTokens: inp,
    outputTokens: out,
    totalTokens: totalTokens ?? inp + out,
  };
}

function extractRawAnswers(
  data: Record<string, unknown>,
  questions: SystemOneQuestion[],
): SystemOneAnswer[] {
  const questionById = new Map(questions.map((q) => [q.id, q]));

  const listCandidate =
    (Array.isArray(data.answers) && data.answers) ||
    (Array.isArray(data.decisions) && data.decisions) ||
    (Array.isArray(data.results) && data.results) ||
    (Array.isArray(data.output) && data.output) ||
    undefined;

  if (listCandidate) {
    return listCandidate.map((entry, idx) => {
      const rec =
        entry && typeof entry === "object"
          ? (entry as Record<string, unknown>)
          : undefined;
      const entryId = typeof rec?.id === "string" ? rec.id : undefined;
      const matchedQuestion =
        (entryId ? questionById.get(entryId) : undefined) ?? questions[idx];
      return normalizeAnswer(entry, matchedQuestion, matchedQuestion?.id ?? `q_${idx}`);
    });
  }

  const mapCandidate =
    (data.answers && typeof data.answers === "object" && !Array.isArray(data.answers)
      ? (data.answers as Record<string, unknown>)
      : undefined) ||
    (data.decisions &&
    typeof data.decisions === "object" &&
    !Array.isArray(data.decisions)
      ? (data.decisions as Record<string, unknown>)
      : undefined) ||
    (data.results && typeof data.results === "object" && !Array.isArray(data.results)
      ? (data.results as Record<string, unknown>)
      : undefined);

  if (mapCandidate) {
    const out: SystemOneAnswer[] = [];
    for (const q of questions) {
      if (q.id in mapCandidate) {
        out.push(normalizeAnswer(mapCandidate[q.id], q, q.id));
      }
    }
    for (const [k, v] of Object.entries(mapCandidate)) {
      if (!questionById.has(k)) {
        out.push(normalizeAnswer(v, undefined, k));
      }
    }
    return out;
  }

  return [];
}

async function sendDecisionRequest(
  profile: ModelProfile,
  apiKey: string | undefined,
  request: SystemOneRequest,
  dialect: ConcreteDialect,
  signal?: AbortSignal,
): Promise<SystemOneResponse> {
  const defaultPath =
    dialect === "decisions" ? DECISIONS_DEFAULT_PATH : SYSTEMONE_DEFAULT_PATH;
  const url = joinEndpointUrl(
    profile.baseUrl,
    profile.endpointPath,
    defaultPath,
    "system_one",
  );

  const payload =
    dialect === "decisions"
      ? buildDecisionsPayload(profile, request)
      : buildSystemOnePayload(profile, request);

  const merged = mergeHeaders(
    { "Content-Type": "application/json" },
    profile.headers,
  );
  if (
    apiKey &&
    !hasHeader(merged, "authorization") &&
    !hasHeader(merged, "x-api-key")
  ) {
    merged["Authorization"] = /^Bearer\s+/i.test(apiKey)
      ? apiKey
      : `Bearer ${apiKey}`;
  }

  const { data, latencyMs } = await postJson<Record<string, unknown>>(
    url,
    payload,
    {
      provider: "system_one",
      headers: merged,
      apiKey,
      timeoutMs: request.timeoutMs ?? profile.timeoutMs,
      signal,
    },
  );

  const answers = extractRawAnswers(data, request.questions);

  return {
    dialectUsed: dialect,
    model: typeof data.model === "string" ? data.model : profile.modelId,
    answers,
    usage: extractUsage(data.usage),
    latencyMs,
    raw: data,
  };
}

/**
 * Invokes a System One decision endpoint using either `/v1/systemone` (TypeSafe Jev / LLMGateway)
 * or `/v1/decisions` (OpenAI / Gemini standardized), with automatic dialect inference and fallback.
 */
export async function decideSystemOne(
  profile: ModelProfile,
  apiKey: string | undefined,
  request: SystemOneRequest,
  signal?: AbortSignal,
): Promise<SystemOneResponse> {
  const { dialect, isAuto } = resolveSystemOneDialect(profile, request.dialect);

  try {
    return await sendDecisionRequest(profile, apiKey, request, dialect, signal);
  } catch (err) {
    // In auto mode without an explicit custom endpointPath, fall back to the alternate dialect on 404/405
    if (
      isAuto &&
      !profile.endpointPath &&
      err instanceof ProtocolError &&
      (err.status === 404 || err.status === 405)
    ) {
      const alternate: ConcreteDialect =
        dialect === "systemone" ? "decisions" : "systemone";
      return await sendDecisionRequest(profile, apiKey, request, alternate, signal);
    }
    throw err;
  }
}

function tryExtractDecisionRequest(
  request: UnifiedRequest,
): SystemOneRequest | undefined {
  const metaQuestions = request.metadata?.systemOneQuestions;
  if (Array.isArray(metaQuestions) && metaQuestions.length > 0) {
    const state =
      typeof request.metadata?.systemOneState === "string"
        ? request.metadata.systemOneState
        : request.messages
            .filter((m) => m.role === "user")
            .map((m) => m.content)
            .join("\n");
    return {
      state,
      questions: metaQuestions as SystemOneQuestion[],
      timeoutMs: request.timeoutMs,
    };
  }

  const lastUser = [...request.messages]
    .reverse()
    .find((m) => m.role === "user");
  if (!lastUser) return undefined;

  const trimmed = lastUser.content.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (
      typeof parsed.state === "string" &&
      Array.isArray(parsed.questions) &&
      parsed.questions.length > 0
    ) {
      return {
        state: parsed.state,
        questions: parsed.questions as SystemOneQuestion[],
        dialect:
          parsed.dialect === "auto" ||
          parsed.dialect === "systemone" ||
          parsed.dialect === "decisions"
            ? parsed.dialect
            : undefined,
        imageUrl:
          typeof parsed.imageUrl === "string" ? parsed.imageUrl : undefined,
        timeoutMs: request.timeoutMs,
      };
    }
  } catch {
    // Not structured JSON decision input
  }

  return undefined;
}

/**
 * Graceful `invokeModel` bridge for `system_one` profiles:
 * - If structured System One questions are passed via `request.metadata.systemOneQuestions`
 *   or JSON `{ state, questions }` in the user prompt, executes `decideSystemOne`.
 * - Otherwise returns a clear guidance response directing callers to `decide` / `decideSystemOne`.
 */
export async function invokeSystemOne(
  profile: ModelProfile,
  apiKey: string | undefined,
  request: UnifiedRequest,
  signal?: AbortSignal,
): Promise<UnifiedResponse> {
  const decisionReq = tryExtractDecisionRequest(request);
  if (decisionReq) {
    const decisionRes = await decideSystemOne(
      profile,
      apiKey,
      decisionReq,
      signal,
    );
    return {
      text: JSON.stringify(
        {
          dialectUsed: decisionRes.dialectUsed,
          model: decisionRes.model,
          answers: decisionRes.answers,
        },
        null,
        2,
      ),
      toolCalls: [],
      finishReason: "stop",
      usage: decisionRes.usage,
      model: decisionRes.model,
      latencyMs: decisionRes.latencyMs,
    };
  }

  return {
    text: `Model "${profile.name}" uses the system_one decision protocol. Use the "decide" tool (or decideSystemOne) with typed questions (noul, choice, score, box), or pass a JSON payload { "state": "...", "questions": [...] }.`,
    toolCalls: [],
    finishReason: "stop",
    model: profile.modelId,
    latencyMs: 0,
  };
}
