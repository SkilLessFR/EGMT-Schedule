import type { EmpDag } from './stage3Dag';
import type { HardThinkingBest } from './hardThinking';
import {
  buildRosterLp,
  deriveMilpWeights,
  pathsFromActive,
  relaxValue,
  rest4Value,
  type MilpWeightMode
} from './milpBuilder';
import { createMilpWorkerSession } from './milpClient';

export interface ExactMilpOptions {
  weightMode?: MilpWeightMode;
  /** Phase 1 time limit in seconds (default 25). */
  timeLimitSec?: number;
  /** Run the equity / secondary-objective polish after proving the relaxation optimum (default true). */
  phase2?: boolean;
}

export type ExactMilpStatus =
  | 'optimal' // phase 1 proven optimal: no schedule with fewer relaxations exists for these DAGs
  | 'feasible' // time limit hit, best incumbent returned (not proven)
  | 'infeasible'
  | 'skipped'
  | 'failed'
  | 'aborted';

export interface ExactMilpResult {
  status: ExactMilpStatus;
  reason?: string;
  improved: boolean;
  best: HardThinkingBest | null;
  relaxCost?: number;
  elapsedMs: number;
}

export interface ExactMilpContext {
  daysCount: number;
  rotCount: number;
  hasPrePlannedLeaves: boolean;
  maxShort3PerEmp: number;
  maxRest4PerEmp: number;
  /** DAGs built at the loosest non-emergency "DAG-level" config (Tier 1: short3 <= 1, rest4 <= 2). */
  getDags(): EmpDag[];
  /** Optional Tier 5 emergency DAGs (allowEmergencyRotation = true), used only if Tier 1..3 is infeasible. */
  getEmergencyDags?(): EmpDag[];
  fixedA: number[];
  /** Optional linear Phase-2 edge cost (e.g. 3-month Night & Weekend equity). */
  extraEdgeCost?: (emp: number, day: number, act: number) => number;
  /** Builds rows, validates (tier 3 or 5), tightens the tier label, evaluates. Null if not compliant. */
  evaluatePaths(paths: number[][], usedEmergency?: boolean): HardThinkingBest | null;
  getBest(): HardThinkingBest | null;
  setBest(b: HardThinkingBest): void;
  isBetter(a: HardThinkingBest, b: HardThinkingBest, mode: MilpWeightMode): boolean;
}

const isAbort = (err: unknown): boolean =>
  err instanceof DOMException && err.name === 'AbortError';

export async function runExactMilpStep(
  ctx: ExactMilpContext,
  signal: AbortSignal,
  opts: ExactMilpOptions = {}
): Promise<ExactMilpResult> {
  const t0 = performance.now();
  const elapsed = () => Math.round(performance.now() - t0);
  const mode: MilpWeightMode = opts.weightMode ?? 'count';
  const skip = (reason: string): ExactMilpResult => ({
    status: 'skipped',
    reason,
    improved: false,
    best: ctx.getBest(),
    elapsedMs: elapsed()
  });

  if (ctx.rotCount < 1) return skip('No rotating employees');

  let dags = ctx.getDags();
  let usedEmergency = false;
  if (dags.length === 0 || dags.some((g) => !g.feasible)) {
    if (ctx.getEmergencyDags) {
      dags = ctx.getEmergencyDags();
      usedEmergency = true;
    }
    if (dags.length === 0 || dags.some((g) => !g.feasible)) {
      return skip('An employee DAG is infeasible');
    }
  }

  const weights = deriveMilpWeights(
    mode,
    ctx.rotCount,
    ctx.daysCount,
    ctx.maxShort3PerEmp,
    ctx.maxRest4PerEmp
  );

  // ---- Phase 1: minimise relaxations (+ rest4 tie-breaker) ----
  let b1 = buildRosterLp({
    dags,
    daysCount: ctx.daysCount,
    fixedA: ctx.fixedA,
    weights,
    phase: 1
  });

  if (b1.varCount > 45000) {
    return skip(`DAG network too large (${b1.varCount} vars); using heuristic search`);
  }

  const workerSession = createMilpWorkerSession(signal);
  try {
    let r1;
    try {
      r1 = await workerSession.solve({ lp: b1.lp, timeLimitSec: opts.timeLimitSec ?? 25, mipRelGap: 0 });
    } catch (err) {
      if (isAbort(err)) {
        return { status: 'aborted', improved: false, best: ctx.getBest(), elapsedMs: elapsed() };
      }
      return {
        status: 'failed',
        reason: err instanceof Error ? err.message : String(err),
        improved: false,
        best: ctx.getBest(),
        elapsedMs: elapsed()
      };
    }

    if (!r1.ok) {
      return { status: 'failed', reason: r1.error, improved: false, best: ctx.getBest(), elapsedMs: elapsed() };
    }

    // If Tiers 0..3 are infeasible (e.g. pre-planned H8/ABS leaves make N>=2 impossible without Tier 5),
    // escalate to Tier 5 Emergency DAGs in the same Web Worker.
    if (
      !usedEmergency &&
      (r1.status === 'Infeasible' || r1.status === 'Primal infeasible or unbounded') &&
      ctx.getEmergencyDags
    ) {
      const emDags = ctx.getEmergencyDags();
      if (emDags.length > 0 && emDags.every((g) => g.feasible)) {
        const bEm = buildRosterLp({
          dags: emDags,
          daysCount: ctx.daysCount,
          fixedA: ctx.fixedA,
          weights,
          phase: 1
        });
        if (bEm.varCount <= 22000) {
          dags = emDags;
          b1 = bEm;
          usedEmergency = true;
          try {
            r1 = await workerSession.solve({ lp: b1.lp, timeLimitSec: opts.timeLimitSec ?? 25, mipRelGap: 0 });
          } catch (err) {
            if (isAbort(err)) {
              return { status: 'aborted', improved: false, best: ctx.getBest(), elapsedMs: elapsed() };
            }
            return {
              status: 'failed',
              reason: err instanceof Error ? err.message : String(err),
              improved: false,
              best: ctx.getBest(),
              elapsedMs: elapsed()
            };
          }
          if (!r1.ok) {
            return { status: 'failed', reason: r1.error, improved: false, best: ctx.getBest(), elapsedMs: elapsed() };
          }
        }
      }
    }

    if (r1.status === 'Infeasible' || r1.status === 'Primal infeasible or unbounded') {
      return { status: 'infeasible', improved: false, best: ctx.getBest(), elapsedMs: elapsed() };
    }

    let paths = pathsFromActive(dags, ctx.daysCount, r1.active);
    if (!paths) {
      return {
        status: 'failed',
        reason: `No incumbent (${r1.status})`,
        improved: false,
        best: ctx.getBest(),
        elapsedMs: elapsed()
      };
    }

    const proven = r1.status === 'Optimal';
    const relaxOpt = relaxValue(b1.relaxCoefs, r1.active);
    const rest4Opt = rest4Value(b1.rest4Vars, r1.active);

    // ---- Phase 2: lock relaxation & rest4 optima, polish 3-month equity ----
    if (proven && opts.phase2 !== false && ctx.extraEdgeCost) {
      try {
        const b2 = buildRosterLp({
          dags,
          daysCount: ctx.daysCount,
          fixedA: ctx.fixedA,
          weights,
          phase: 2,
          relaxBound: relaxOpt,
          rest4Bound: rest4Opt,
          extraEdgeCost: ctx.extraEdgeCost
        });
        const r2 = await workerSession.solve({ lp: b2.lp, timeLimitSec: 3, mipRelGap: 0.01 });
        if (r2.ok && r2.status !== 'Infeasible' && r2.status !== 'Primal infeasible or unbounded') {
          const p2 = pathsFromActive(dags, ctx.daysCount, r2.active);
          if (p2) paths = p2;
        }
      } catch {
        // Aborted or failed during phase 2: keep the phase 1 solution.
      }
    }

    const cand = ctx.evaluatePaths(paths, usedEmergency);
    if (!cand) {
      return {
        status: 'failed',
        reason: 'MILP solution failed validateScheduleCompliance',
        improved: false,
        best: ctx.getBest(),
        relaxCost: relaxOpt,
        elapsedMs: elapsed()
      };
    }

    const cur = ctx.getBest();
    let improved = false;
    if (!cur || ctx.isBetter(cand, cur, mode)) {
      ctx.setBest(cand);
      improved = true;
    }

    return {
      status: proven ? 'optimal' : 'feasible',
      improved,
      best: ctx.getBest(),
      relaxCost: relaxOpt,
      elapsedMs: elapsed()
    };
  } finally {
    workerSession.dispose();
  }
}
