import type { EmpDag } from './stage3Dag';

/**
 * Builds a CPLEX-LP text model that selects one legal root->leaf path per employee
 * (a unit flow through each CSR EmpDag) and couples employees only through daily coverage.
 *
 * Acts: 0 = A, 1 = M, 2 = N, 3 = OFF.
 * Everything the DAG already encodes (norm, A->M->N rotation, streak, rest, short3/rest4 caps,
 * prior-month tail) is guaranteed by flow conservation, so the only extra rows are coverage.
 */

export type MilpWeightMode = 'count' | 'tier';

export interface MilpWeights {
  rest4: number;
  short3: number;
  n3: number;
  emRot: number;
  emRep: number;
  gap: number;
}

/**
 * 'tier'  : strict lexicographic Tier 0 < 1 < 2 < 3 < 5 (each weight exceeds the max total of all lower ones).
 * 'count' : minimizes total relaxations equally (with light tie-break preferring short3/n3 over emergency rotation,
 *           and emergency rotation over repeat shift), while gap stays higher priority to avoid understaffing.
 */
export function deriveMilpWeights(
  mode: MilpWeightMode,
  rotCount: number,
  daysCount: number,
  maxShort3PerEmp: number,
  maxRest4PerEmp: number
): MilpWeights {
  const rest4Max = rotCount * maxRest4PerEmp;
  const short3Max = rotCount * maxShort3PerEmp;
  const R = rest4Max + 1;
  const rest4 = 1;
  if (mode === 'count') {
    const base = 64 * R;
    const emRot = base + R;
    const emRep = base + 2 * R;
    const gap = emRep * (rotCount * daysCount + 1) + R;
    return { rest4, short3: base, n3: base, emRot, emRep, gap };
  }
  const short3 = R;
  const n3 = short3 * short3Max + R;
  const gap = n3 * daysCount + short3 * short3Max + R;
  const emRot = gap * (daysCount * 2 + 1) + R;
  const emRep = emRot + gap * (daysCount * 2 + 1);
  return { rest4, short3, n3, emRot, emRep, gap };
}

export interface BuildLpInput {
  dags: EmpDag[];
  daysCount: number;
  /** Per-day fixed-staff Afternoon coverage (Tir on even ISO weeks). */
  fixedA: ArrayLike<number>;
  weights: MilpWeights;
  /** 1 = minimise relaxations (+ rest4). 2 = minimise extraEdgeCost (+ rest4) subject to relaxBound & rest4Bound. */
  phase: 1 | 2;
  /** Upper bound on the relaxation cost (sum of short3/n3/gap terms). */
  relaxBound?: number;
  /** Upper bound on rest4 count in phase 2. */
  rest4Bound?: number;
  /** Optional linear secondary cost per edge (e.g. 3-month equity + month-end tail). Phase 2 only. */
  extraEdgeCost?: (emp: number, day: number, act: number) => number;
}

export interface BuiltLp {
  lp: string;
  /** Variable -> coefficient of the relaxation cost, to recompute the relaxation value from a solution. */
  relaxCoefs: Record<string, number>;
  /** Variable -> 1 for 4-day rest edges. */
  rest4Vars: string[];
  varCount: number;
}

const fmtTerm = (c: number, name: string): string =>
  c >= 0 ? ` + ${c} ${name}` : ` - ${-c} ${name}`;

const wrap = (parts: string[], perLine: number): string => {
  let out = '';
  for (let i = 0; i < parts.length; i++) {
    out += parts[i];
    if ((i + 1) % perLine === 0 && i + 1 < parts.length) out += '\n   ';
  }
  return out;
};

const sumOf = (names: string[]): string =>
  names.length === 0 ? ' zero' : wrap(names.map((n, i) => (i === 0 ? ` ${n}` : ` + ${n}`)), 10);

export function buildRosterLp(input: BuildLpInput): BuiltLp {
  const { dags, daysCount, fixedA, weights, phase, relaxBound, rest4Bound, extraEdgeCost } = input;

  const relaxParts: string[] = [];
  const rest4Parts: string[] = [];
  const rest4Vars: string[] = [];
  const extraParts: string[] = [];
  const relaxCoefs: Record<string, number> = {};
  const cons: string[] = [];
  const bins: string[] = [];
  const bounds: string[] = ['zero = 0'];

  const cov = Array.from({ length: daysCount }, () => ({
    A: [] as string[],
    M: [] as string[],
    N: [] as string[]
  }));

  const varName = (e: number, d: number, ei: number) => `x_${e}_${d}_${ei}`;

  for (let e = 0; e < dags.length; e++) {
    const dag = dags[e];
    for (let d = 0; d < daysCount; d++) {
      const off = dag.dayOffsets[d];
      const acts = dag.dayActs[d];
      const pens = dag.dayPens[d];
      const softs = dag.daySoftPens[d];
      const nodeCount = off.length - 1;
      for (let u = 0; u < nodeCount; u++) {
        for (let ei = off[u]; ei < off[u + 1]; ei++) {
          const name = varName(e, d, ei);
          bins.push(name);
          const act = acts[ei];
          if (act === 0) cov[d].A.push(name);
          else if (act === 1) cov[d].M.push(name);
          else if (act === 2) cov[d].N.push(name);

          if (pens[ei] >= 90 && pens[ei] <= 110) {
            relaxParts.push(fmtTerm(weights.short3, name));
            relaxCoefs[name] = (relaxCoefs[name] ?? 0) + weights.short3;
          }
          if (softs[ei] > 0 && softs[ei] < 100) {
            rest4Parts.push(fmtTerm(weights.rest4, name));
            rest4Vars.push(name);
          } else if (softs[ei] >= 2000 && softs[ei] < 4000) {
            relaxParts.push(fmtTerm(weights.emRot, name));
            relaxCoefs[name] = (relaxCoefs[name] ?? 0) + weights.emRot;
          } else if (softs[ei] >= 4000) {
            relaxParts.push(fmtTerm(weights.emRep, name));
            relaxCoefs[name] = (relaxCoefs[name] ?? 0) + weights.emRep;
          }
          if (extraEdgeCost && phase === 2) {
            const c = extraEdgeCost(e, d, act);
            if (c !== 0) extraParts.push(fmtTerm(c, name));
          }
        }
      }
    }

    // Exactly one unit leaves the root.
    const rootOff = dag.dayOffsets[0];
    const rootVars: string[] = [];
    for (let ei = rootOff[0]; ei < rootOff[1]; ei++) rootVars.push(varName(e, 0, ei));
    cons.push(`${sumOf(rootVars)} = 1`);

    // Flow conservation at every node of layers 1..daysCount-1.
    for (let d = 0; d + 1 < daysCount; d++) {
      const inc = new Map<number, string[]>();
      const off = dag.dayOffsets[d];
      const nexts = dag.dayNexts[d];
      for (let u = 0; u < off.length - 1; u++) {
        for (let ei = off[u]; ei < off[u + 1]; ei++) {
          const k = nexts[ei];
          const list = inc.get(k);
          if (list) list.push(varName(e, d, ei));
          else inc.set(k, [varName(e, d, ei)]);
        }
      }
      const off2 = dag.dayOffsets[d + 1];
      for (let w = 0; w < off2.length - 1; w++) {
        const ins = inc.get(w) ?? [];
        const parts: string[] = [];
        for (const n of ins) parts.push(` + ${n}`);
        for (let ei = off2[w]; ei < off2[w + 1]; ei++) parts.push(` - ${varName(e, d + 1, ei)}`);
        if (parts.length === 0) continue;
        cons.push(`${wrap(parts, 10)} = 0`);
      }
    }
  }

  // Daily coverage: N >= 2 hard; N = 3 via binary z; M / A shortfall (<= 1) via slack.
  for (let d = 0; d < daysCount; d++) {
    const { A, M, N } = cov[d];
    const sM = `sM_${d}`;
    const sA = `sA_${d}`;
    const z = `z_${d}`;
    cons.push(`${sumOf(M)} + ${sM} >= 1`);
    cons.push(`${sumOf(A)} + ${sA} >= ${Math.max(0, 2 - (fixedA[d] ?? 0))}`);
    cons.push(`${sumOf(N)} >= 2`);
    cons.push(`${sumOf(N)} - ${z} <= 2`);
    bounds.push(`0 <= ${sM} <= 1`, `0 <= ${sA} <= 1`);
    bins.push(z);
    relaxParts.push(fmtTerm(weights.gap, sM), fmtTerm(weights.gap, sA), fmtTerm(weights.n3, z));
    relaxCoefs[sM] = weights.gap;
    relaxCoefs[sA] = weights.gap;
    relaxCoefs[z] = weights.n3;
  }

  if (relaxBound !== undefined && relaxParts.length > 0) {
    cons.push(`${wrap(relaxParts, 10)} <= ${Math.max(0, Math.round(relaxBound))}`);
  }
  if (rest4Bound !== undefined && rest4Vars.length > 0) {
    cons.push(`${sumOf(rest4Vars)} <= ${Math.max(0, Math.round(rest4Bound))}`);
  }

  // Ensure dummy 'zero' appears so LP parsers never complain about an unused bound
  const objParts =
    phase === 1
      ? [...relaxParts, ...rest4Parts]
      : extraParts.length > 0
        ? [...extraParts, ...rest4Parts]
        : [...rest4Parts];
  const objective = objParts.length > 0 ? `${wrap(objParts, 10)} + 0 zero` : ' 0 zero';

  const lp = [
    'Minimize',
    ` obj:${objective}`,
    'Subject To',
    ...cons.map((c, i) => ` c${i}:${c}`),
    'Bounds',
    ...bounds.map((b) => ` ${b}`),
    'Binary',
    ` ${wrap(bins.map((b) => `${b} `), 16)}`,
    'End'
  ].join('\n');

  return { lp, relaxCoefs, rest4Vars, varCount: bins.length };
}

/** Reads one act per day per employee from the active x_e_d_ei variables. Null if any day is missing. */
export function pathsFromActive(
  dags: EmpDag[],
  daysCount: number,
  active: Record<string, number>
): number[][] | null {
  const paths = dags.map(() => new Array<number>(daysCount).fill(-1));
  const re = /^x_(\d+)_(\d+)_(\d+)$/;
  for (const name of Object.keys(active)) {
    const m = re.exec(name);
    if (!m || active[name] < 0.5) continue;
    const e = Number(m[1]);
    const d = Number(m[2]);
    const ei = Number(m[3]);
    if (!dags[e]) continue;
    paths[e][d] = dags[e].dayActs[d][ei];
  }
  for (const p of paths) if (p.some((a) => a < 0)) return null;
  return paths;
}

export function relaxValue(relaxCoefs: Record<string, number>, active: Record<string, number>): number {
  let sum = 0;
  for (const [name, coef] of Object.entries(relaxCoefs)) {
    const v = active[name];
    if (v !== undefined) sum += coef * Math.round(v);
  }
  return sum;
}

export function rest4Value(rest4Vars: string[], active: Record<string, number>): number {
  let sum = 0;
  for (const name of rest4Vars) {
    const v = active[name];
    if (v !== undefined && v > 0.5) sum += 1;
  }
  return sum;
}
