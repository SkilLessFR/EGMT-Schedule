/// <reference lib="webworker" />
import highsLoader from 'highs';
// Vite resolves highs/runtime?url to a hashed static asset URL served from /assets on Cloudflare Pages.
import highsWasmUrl from 'highs/runtime?url';

export interface MilpRequest {
  lp: string;
  timeLimitSec: number;
  mipRelGap?: number;
}

export interface MilpResponse {
  ok: boolean;
  status: string;
  objective: number;
  /** Columns with a non-zero primal value (keeps the message small). */
  active: Record<string, number>;
  error?: string;
}

type HighsInstance = Awaited<ReturnType<typeof highsLoader>>;
let highsPromise: Promise<HighsInstance> | null = null;

function getHighs(): Promise<HighsInstance> {
  if (!highsPromise) {
    const resolvedWasmUrl = new URL(highsWasmUrl, self.location.origin).href;
    highsPromise = highsLoader({
      locateFile: (file: string) => (file.endsWith('.wasm') ? resolvedWasmUrl : file)
    });
  }
  return highsPromise;
}

self.onmessage = async (ev: MessageEvent<MilpRequest>) => {
  const { lp, timeLimitSec, mipRelGap } = ev.data;
  try {
    const highs = await getHighs();
    const sol = highs.solve(lp, {
      output_flag: false,
      time_limit: timeLimitSec,
      mip_rel_gap: mipRelGap ?? 0,
      presolve: 'on'
    });
    const active: Record<string, number> = {};
    for (const [name, col] of Object.entries(sol.Columns ?? {})) {
      const primal = 'Primal' in col ? col.Primal : undefined;
      if (typeof primal === 'number' && primal > 1e-6) {
        active[name] = primal;
      }
    }
    const res: MilpResponse = {
      ok: true,
      status: sol.Status,
      objective: sol.ObjectiveValue,
      active
    };
    (self as unknown as Worker).postMessage(res);
  } catch (err) {
    const res: MilpResponse = {
      ok: false,
      status: 'Error',
      objective: Infinity,
      active: {},
      error: err instanceof Error ? err.message : String(err)
    };
    (self as unknown as Worker).postMessage(res);
  }
};
