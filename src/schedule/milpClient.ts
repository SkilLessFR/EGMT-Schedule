import type { MilpRequest, MilpResponse } from './milpWorker';

export type { MilpRequest, MilpResponse };

export interface MilpWorkerSession {
  solve(req: MilpRequest): Promise<MilpResponse>;
  dispose(): void;
}

/**
 * Creates a reusable HiGHS module worker session (so Phase 1 + Phase 2 share one WASM instance)
 * while still terminating immediately if `signal` aborts.
 */
export function createMilpWorkerSession(signal: AbortSignal): MilpWorkerSession {
  let worker: Worker | null = null;
  let disposed = false;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    signal.removeEventListener('abort', onAbort);
    if (worker) {
      worker.terminate();
      worker = null;
    }
  };

  let rejectActive: ((err: Error) => void) | null = null;
  const onAbort = () => {
    const rej = rejectActive;
    rejectActive = null;
    dispose();
    if (rej) rej(new DOMException('Aborted', 'AbortError'));
  };

  if (signal.aborted) {
    disposed = true;
  } else {
    signal.addEventListener('abort', onAbort);
  }

  return {
    solve(req: MilpRequest): Promise<MilpResponse> {
      return new Promise<MilpResponse>((resolve, reject) => {
        if (disposed || signal.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        if (!worker) {
          worker = new Worker(new URL('./milpWorker.ts', import.meta.url), { type: 'module' });
        }
        const w = worker;
        let settled = false;
        rejectActive = reject;

        const finish = () => {
          settled = true;
          rejectActive = null;
          clearTimeout(watchdog);
          w.onmessage = null;
          w.onerror = null;
        };

        const watchdog = setTimeout(() => {
          if (settled) return;
          finish();
          dispose();
          reject(new Error('MILP worker timed out'));
        }, (req.timeLimitSec + 20) * 1000);

        w.onmessage = (ev: MessageEvent<MilpResponse>) => {
          if (settled) return;
          finish();
          resolve(ev.data);
        };
        w.onerror = (ev) => {
          if (settled) return;
          finish();
          dispose();
          reject(new Error(ev.message || 'MILP worker failed to load'));
        };

        w.postMessage(req);
      });
    },
    dispose
  };
}

export async function solveLpInWorker(req: MilpRequest, signal: AbortSignal): Promise<MilpResponse> {
  const session = createMilpWorkerSession(signal);
  try {
    return await session.solve(req);
  } finally {
    session.dispose();
  }
}
