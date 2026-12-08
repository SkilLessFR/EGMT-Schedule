import type { RosterData, ScheduleBuilderOptions, GeneratedScheduleResult } from './types';
import type { HardThinkingBest, HardThinkingStepResult } from './hardThinking';
import type { HardThinkingWorkerOutMsg, HardThinkingWorkerStartMsg } from './hardThinkingWorker';

export interface RunHardThinkingWorkerParams {
  roster: RosterData | null;
  targetYear: number;
  targetMonth: number;
  options: ScheduleBuilderOptions;
  seedBest: GeneratedScheduleResult | null;
  totalIterations: number;
  signal: AbortSignal;
  onStep: (completedIterations: number, step: HardThinkingStepResult) => void;
}

export interface RunHardThinkingWorkerResult {
  completedIterations: number;
  finalBest: HardThinkingBest | null;
  aborted: boolean;
}

/**
 * Runs the Hard Thinking heuristic LNS loop inside a dedicated Web Worker so the
 * main UI thread never blocks and worker memory is reclaimed immediately on exit/abort.
 */
export function runHardThinkingIterationsInWorker(
  params: RunHardThinkingWorkerParams
): Promise<RunHardThinkingWorkerResult> {
  const { signal, onStep } = params;

  return new Promise<RunHardThinkingWorkerResult>((resolve, reject) => {
    if (signal.aborted) {
      resolve({ completedIterations: 0, finalBest: null, aborted: true });
      return;
    }

    let worker: Worker | null = null;
    let settled = false;
    let lastBest: HardThinkingBest | null = null;
    let lastCompleted = 0;

    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      if (worker) {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
        worker = null;
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ completedIterations: lastCompleted, finalBest: lastBest, aborted: true });
    };

    try {
      worker = new Worker(new URL('./hardThinkingWorker.ts', import.meta.url), { type: 'module' });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    signal.addEventListener('abort', onAbort);

    worker.onmessage = (ev: MessageEvent<HardThinkingWorkerOutMsg>) => {
      if (settled) return;
      const msg = ev.data;
      if (msg.type === 'step') {
        lastCompleted = msg.completedIterations;
        if (msg.step.best) lastBest = msg.step.best;
        onStep(msg.completedIterations, msg.step);
      } else if (msg.type === 'done') {
        settled = true;
        cleanup();
        resolve({
          completedIterations: msg.completedIterations,
          finalBest: msg.finalBest ?? lastBest,
          aborted: false
        });
      } else if (msg.type === 'error') {
        settled = true;
        cleanup();
        reject(new Error(msg.error));
      }
    };

    worker.onerror = (ev) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(ev.message || 'Hard Thinking worker failed'));
    };

    const startMsg: HardThinkingWorkerStartMsg = {
      type: 'start',
      roster: params.roster,
      targetYear: params.targetYear,
      targetMonth: params.targetMonth,
      options: params.options,
      seedBest: params.seedBest,
      totalIterations: params.totalIterations
    };
    worker.postMessage(startMsg);
  });
}
