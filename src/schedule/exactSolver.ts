import type { ComplianceTier } from './types';
import { isCoverageFeasibleForTier } from '../relaxation';
import type { EmpDag } from './stage3Dag';

export interface EnumeratedPattern {
  acts: Uint8Array;
  short3: number;
  rest4: number;
}

export interface ExactSubproblemInput {
  dags: EmpDag[];
  group: number[];
  fixedM: Int32Array;
  fixedA: Int32Array;
  fixedN: Int32Array;
  daysCount: number;
  targetTier: ComplianceTier;
  bestShort3: number;
  bestRest4: number;
  bestExtraRelax: number;
  timeBudgetMs: number;
  patternCache?: WeakMap<EmpDag, EnumeratedPattern[]>;
}

export interface ExactSubproblemResult {
  paths: number[][];
  short3: number;
  rest4: number;
  extraRelax: number;
  provenExhaustive: boolean;
}

/**
 * Enumerates legal patterns from a CSR EmpDag, ordered with 0-short3 patterns first,
 * then ascending (short3, rest4). Every pattern in a reachable EmpDag is valid.
 */
export function enumerateDagPatterns(
  dag: EmpDag,
  daysCount: number,
  maxPatterns = 900
): EnumeratedPattern[] {
  if (!dag.feasible) return [];

  // Precompute reachability from layer d node u to daysCount
  const reach: Uint8Array[] = new Array(daysCount);
  for (let d = daysCount - 1; d >= 0; d--) {
    const offsets = dag.dayOffsets[d];
    const nexts = dag.dayNexts[d];
    const numNodes = offsets.length - 1;
    const r = new Uint8Array(numNodes);
    if (d === daysCount - 1) {
      for (let u = 0; u < numNodes; u++) {
        if (offsets[u + 1] > offsets[u]) r[u] = 1;
      }
    } else {
      const nxtR = reach[d + 1];
      for (let u = 0; u < numNodes; u++) {
        for (let ei = offsets[u]; ei < offsets[u + 1]; ei++) {
          if (nxtR[nexts[ei]]) {
            r[u] = 1;
            break;
          }
        }
      }
    }
    reach[d] = r;
  }

  if (!reach[0][0]) return [];

  const out: EnumeratedPattern[] = [];
  const curActs = new Uint8Array(daysCount);

  // Two-pass DFS: pass 0 collects short3 === 0 paths first (never pruned by cap),
  // pass 1 collects short3 >= 1 paths up to maxPatterns.
  for (let pass = 0; pass < 2; pass++) {
    const allowShort3InPass = pass === 1;
    const dfs = (d: number, u: number, s3: number, r4: number): void => {
      if (out.length >= maxPatterns) return;
      if (d === daysCount) {
        if ((pass === 0 && s3 === 0) || (pass === 1 && s3 > 0)) {
          out.push({ acts: new Uint8Array(curActs), short3: s3, rest4: r4 });
        }
        return;
      }
      const offsets = dag.dayOffsets[d];
      const acts = dag.dayActs[d];
      const nexts = dag.dayNexts[d];
      const pens = dag.dayPens[d];
      const softPens = dag.daySoftPens[d];
      const nxtReach = d + 1 < daysCount ? reach[d + 1] : null;

      for (let ei = offsets[u]; ei < offsets[u + 1]; ei++) {
        if (out.length >= maxPatterns) return;
        const nxt = nexts[ei];
        if (nxtReach && !nxtReach[nxt]) continue;
        const addS3 = pens[ei] >= 99 ? 1 : 0;
        if (!allowShort3InPass && addS3 > 0) continue;
        const addR4 = softPens[ei] > 0 ? 1 : 0;
        curActs[d] = acts[ei];
        dfs(d + 1, nxt, s3 + addS3, r4 + addR4);
      }
    };
    dfs(0, 0, 0, 0);
  }

  out.sort((a, b) => a.short3 - b.short3 || a.rest4 - b.rest4);
  return out;
}

/**
 * Exact Branch-and-Bound solver over a group of employees (`group`),
 * searching for a coverage-feasible assignment that strictly improves
 * (short3, extraRelax, rest4) under `targetTier`.
 */
export function solveExactSubproblem(input: ExactSubproblemInput): ExactSubproblemResult | null {
  const {
    dags,
    group,
    fixedM,
    fixedA,
    fixedN,
    daysCount,
    targetTier,
    timeBudgetMs,
    patternCache
  } = input;

  const K = group.length;
  if (K === 0) return null;

  const minM = targetTier >= 3 ? 0 : 1;
  const minA = targetTier >= 3 ? 1 : 2;
  const maxN = targetTier >= 2 ? 3 : 2;

  const rawPools = group.map((eIdx) => {
    const dag = dags[eIdx];
    if (patternCache?.has(dag)) return patternCache.get(dag)!;
    const patterns = enumerateDagPatterns(dag, daysCount, 900);
    patternCache?.set(dag, patterns);
    return patterns;
  });

  if (rawPools.some((p) => p.length === 0)) return null;

  // MRV ordering: fewest patterns first for fastest pruning
  const order = Array.from({ length: K }, (_, i) => i).sort(
    (a, b) => rawPools[a].length - rawPools[b].length
  );
  const pools = order.map((idx) => rawPools[idx]);

  // Suffix max coverage bounds for forward checking
  const suffixMaxM = Array.from({ length: K + 1 }, () => new Int32Array(daysCount));
  const suffixMaxA = Array.from({ length: K + 1 }, () => new Int32Array(daysCount));
  const suffixMaxN = Array.from({ length: K + 1 }, () => new Int32Array(daysCount));

  for (let k = K - 1; k >= 0; k--) {
    const pList = pools[k];
    const hasM = new Uint8Array(daysCount);
    const hasA = new Uint8Array(daysCount);
    const hasN = new Uint8Array(daysCount);
    for (let pi = 0; pi < pList.length; pi++) {
      const acts = pList[pi].acts;
      for (let d = 0; d < daysCount; d++) {
        const a = acts[d];
        if (a === 0) hasA[d] = 1;
        else if (a === 1) hasM[d] = 1;
        else if (a === 2) hasN[d] = 1;
      }
    }
    for (let d = 0; d < daysCount; d++) {
      suffixMaxM[k][d] = suffixMaxM[k + 1][d] + hasM[d];
      suffixMaxA[k][d] = suffixMaxA[k + 1][d] + hasA[d];
      suffixMaxN[k][d] = suffixMaxN[k + 1][d] + hasN[d];
    }
  }

  const curM = new Int32Array(fixedM);
  const curA = new Int32Array(fixedA);
  const curN = new Int32Array(fixedN);
  const chosenIdx = new Int32Array(K);

  let bestS3 = input.bestShort3;
  let bestExtra = input.bestExtraRelax;
  let bestR4 = input.bestRest4;
  let bestChoice: Int32Array | null = null;
  let aborted = false;
  let nodesVisited = 0;
  const deadlineMs = performance.now() + timeBudgetMs;

  const isStrictlyBetter = (s3: number, extra: number, r4: number): boolean => {
    const totRelax = s3 + extra;
    const bestTotRelax = bestS3 + bestExtra;
    if (totRelax !== bestTotRelax) return totRelax < bestTotRelax;
    if (s3 !== bestS3) return s3 < bestS3;
    return r4 < bestR4;
  };

  const search = (k: number, s3Sum: number, r4Sum: number): void => {
    if (aborted) return;
    if ((++nodesVisited & 511) === 0 && performance.now() >= deadlineMs) {
      aborted = true;
      return;
    }

    if (k === K) {
      let extra = 0;
      for (let d = 0; d < daysCount; d++) {
        if (!isCoverageFeasibleForTier(curM[d], curA[d], curN[d], targetTier)) return;
        if (curN[d] === 3) extra++;
        if (curM[d] < 1) extra++;
        if (curA[d] < 2) extra++;
      }
      if (!bestChoice || isStrictlyBetter(s3Sum, extra, r4Sum)) {
        bestS3 = s3Sum;
        bestExtra = extra;
        bestR4 = r4Sum;
        bestChoice = new Int32Array(chosenIdx);
      }
      return;
    }

    const pList = pools[k];
    const sMaxM = suffixMaxM[k + 1];
    const sMaxA = suffixMaxA[k + 1];
    const sMaxN = suffixMaxN[k + 1];

    for (let pi = 0; pi < pList.length; pi++) {
      if (aborted) return;
      const pat = pList[pi];
      const nextS3 = s3Sum + pat.short3;
      const nextR4 = r4Sum + pat.rest4;

      // Bound on relaxations (even if extra === 0)
      if (nextS3 > bestS3 + bestExtra) break; // sorted by short3 ascending
      if (nextS3 === bestS3 + bestExtra && bestExtra === 0 && nextR4 >= bestR4) continue;

      const acts = pat.acts;
      let ok = true;
      for (let d = 0; d < daysCount; d++) {
        const a = acts[d];
        const m = curM[d] + (a === 1 ? 1 : 0);
        const af = curA[d] + (a === 0 ? 1 : 0);
        const n = curN[d] + (a === 2 ? 1 : 0);
        if (n > maxN || n + sMaxN[d] < 2 || m + sMaxM[d] < minM || af + sMaxA[d] < minA) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;

      for (let d = 0; d < daysCount; d++) {
        const a = acts[d];
        if (a === 0) curA[d]++;
        else if (a === 1) curM[d]++;
        else if (a === 2) curN[d]++;
      }
      chosenIdx[k] = pi;
      search(k + 1, nextS3, nextR4);
      for (let d = 0; d < daysCount; d++) {
        const a = acts[d];
        if (a === 0) curA[d]--;
        else if (a === 1) curM[d]--;
        else if (a === 2) curN[d]--;
      }
    }
  };

  search(0, 0, 0);

  if (!bestChoice) return null;

  // Map back from MRV order to original group order
  const outPaths: number[][] = new Array(K);
  for (let k = 0; k < K; k++) {
    const origGroupPos = order[k];
    outPaths[origGroupPos] = Array.from(pools[k][bestChoice[k]].acts);
  }

  return {
    paths: outPaths,
    short3: bestS3,
    rest4: bestR4,
    extraRelax: bestExtra,
    provenExhaustive: !aborted
  };
}
