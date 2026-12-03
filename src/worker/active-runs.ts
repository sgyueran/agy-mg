/**
 * In-memory registry of currently executing worker runs for live UI progress
 * reporting and user-initiated cancellation.
 */

export interface ActiveRunInfo {
  runId: string;
  sessionId: string;
  model: string;
  label?: string;
  task: string;
  cwd: string;
  startedAt: string;
  currentStep: number;
  maxSteps: number;
  lastTool?: string;
  lastEventText?: string;
  totalTokens: number;
}

interface ActiveRunEntry {
  info: ActiveRunInfo;
  controller: AbortController;
}

const activeRuns = new Map<string, ActiveRunEntry>();

export function registerActiveRun(
  info: ActiveRunInfo,
  controller: AbortController,
): void {
  activeRuns.set(info.runId, {
    info: { ...info },
    controller,
  });
}

export function updateActiveRun(
  runId: string,
  patch: Partial<ActiveRunInfo>,
): void {
  const entry = activeRuns.get(runId);
  if (!entry) return;
  entry.info = {
    ...entry.info,
    ...patch,
    runId: entry.info.runId,
  };
}

export function unregisterActiveRun(runId: string): void {
  activeRuns.delete(runId);
}

export function listActiveRuns(): ActiveRunInfo[] {
  return Array.from(activeRuns.values()).map((entry) => ({ ...entry.info }));
}

export function cancelActiveRun(runId: string): boolean {
  const entry = activeRuns.get(runId);
  if (!entry) return false;
  if (!entry.controller.signal.aborted) {
    entry.controller.abort(new Error(`Worker run "${runId}" cancelled.`));
  }
  return true;
}

/**
 * Creates a per-run AbortController linked to an optional upstream host AbortSignal
 * so that either upstream cancellation or `cancelActiveRun(runId)` aborts the run.
 */
export function createLinkedAbortController(parentSignal?: AbortSignal): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  if (!parentSignal) {
    return { controller, cleanup: () => undefined };
  }
  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
    return { controller, cleanup: () => undefined };
  }
  const onParentAbort = () => {
    controller.abort(parentSignal.reason);
  };
  parentSignal.addEventListener("abort", onParentAbort, { once: true });
  return {
    controller,
    cleanup: () => {
      parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}
