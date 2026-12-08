/// <reference lib="webworker" />
import type { RosterData, ScheduleBuilderOptions, GeneratedScheduleResult } from './types';
import {
  createHardThinkingSession,
  type HardThinkingBest,
  type HardThinkingStepResult
} from './hardThinking';

export interface HardThinkingWorkerStartMsg {
  type: 'start';
  roster: RosterData | null;
  targetYear: number;
  targetMonth: number;
  options: ScheduleBuilderOptions;
  seedBest: GeneratedScheduleResult | null;
  totalIterations: number;
}

export type HardThinkingWorkerOutMsg =
  | {
      type: 'step';
      completedIterations: number;
      step: HardThinkingStepResult;
    }
  | {
      type: 'done';
      completedIterations: number;
      finalBest: HardThinkingBest | null;
    }
  | {
      type: 'error';
      error: string;
    };

self.onmessage = (ev: MessageEvent<HardThinkingWorkerStartMsg>) => {
  const msg = ev.data;
  if (msg.type !== 'start') return;

  try {
    const session = createHardThinkingSession(
      msg.roster,
      msg.targetYear,
      msg.targetMonth,
      msg.options
    );
    if (msg.seedBest) {
      session.seedBest(msg.seedBest);
    }

    let completedIterations = 0;
    for (let idx = 0; idx < msg.totalIterations; idx++) {
      const step = session.runIteration(idx);
      completedIterations = idx + 1;
      const out: HardThinkingWorkerOutMsg = {
        type: 'step',
        completedIterations,
        step
      };
      (self as unknown as Worker).postMessage(out);
      if (step.isProvenOptimal) break;
    }

    const done: HardThinkingWorkerOutMsg = {
      type: 'done',
      completedIterations,
      finalBest: session.getBest()
    };
    (self as unknown as Worker).postMessage(done);
  } catch (err) {
    const errMsg: HardThinkingWorkerOutMsg = {
      type: 'error',
      error: err instanceof Error ? err.message : String(err)
    };
    (self as unknown as Worker).postMessage(errMsg);
  }
};
