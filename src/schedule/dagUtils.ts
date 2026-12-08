export function encodeStage3DagState(
  w: number,
  sh: number,
  ml: number,
  s3: number,
  r4: number,
  s3Stride: number = 2,
  r4Stride: number = 3
): number {
  return (((w * 4 + sh) * 14 + ml) * s3Stride + s3) * r4Stride + r4;
}

export function encodeGenDagState(
  w: number,
  sh: number,
  ml: number,
  offS: number,
  r4: number,
  sb: number
): number {
  return ((((w * 4 + sh) * 13 + ml) * 5 + offS) * 3 + r4) * 2 + sb;
}

export interface CsrDagView {
  feasible: boolean;
  maxNodes: number;
  dayOffsets: ReadonlyArray<Int32Array>;
  dayActs: ReadonlyArray<Int8Array>;
  dayNexts: ReadonlyArray<Int32Array>;
}

export function canDoShift(dayActMasks: Uint8Array[], eIdx: number, d: number, act: number): boolean {
  return (dayActMasks[eIdx][d] & (1 << act)) !== 0;
}

export function buildDagDayActMasks(
  dags: ReadonlyArray<CsrDagView>,
  daysCount: number
): Uint8Array[] {
  return dags.map((dag) => {
    const masks = new Uint8Array(daysCount);
    if (!dag.feasible) return masks;
    for (let d = 0; d < daysCount; d++) {
      let mask = 0;
      const acts = dag.dayActs[d];
      for (let ei = 0; ei < acts.length; ei++) {
        mask |= 1 << acts[ei];
      }
      masks[d] = mask;
    }
    return masks;
  });
}

export function isDagPathValid(
  dag: Pick<CsrDagView, 'feasible' | 'dayOffsets' | 'dayActs' | 'dayNexts'>,
  path: number[],
  daysCount: number
): boolean {
  if (!dag.feasible) return false;
  let u = 0;
  for (let d = 0; d < daysCount; d++) {
    const offsets = dag.dayOffsets[d];
    const acts = dag.dayActs[d];
    const nexts = dag.dayNexts[d];
    const act = path[d];
    let found = -1;
    for (let ei = offsets[u]; ei < offsets[u + 1]; ei++) {
      if (acts[ei] === act) {
        found = nexts[ei];
        break;
      }
    }
    if (found === -1) return false;
    u = found;
  }
  return true;
}

export function solveDagExtremeCount(
  dag: Pick<CsrDagView, 'feasible' | 'maxNodes' | 'dayOffsets' | 'dayActs' | 'dayNexts'>,
  daysCount: number,
  targetAct: number,
  sign: 1 | -1
): number {
  if (!dag.feasible) return 0;
  let dpNext = new Float64Array(Math.max(1, dag.maxNodes));
  let dpCur = new Float64Array(Math.max(1, dag.maxNodes));
  for (let d = daysCount - 1; d >= 0; d--) {
    const offsets = dag.dayOffsets[d];
    const acts = dag.dayActs[d];
    const nexts = dag.dayNexts[d];
    const numNodes = offsets.length - 1;
    const isLast = d === daysCount - 1;
    for (let u = 0; u < numNodes; u++) {
      let bestVal = Infinity;
      for (let ei = offsets[u]; ei < offsets[u + 1]; ei++) {
        const val = (acts[ei] === targetAct ? sign : 0) + (isLast ? 0 : dpNext[nexts[ei]]);
        if (val < bestVal) bestVal = val;
      }
      dpCur[u] = bestVal;
    }
    const tmp = dpNext;
    dpNext = dpCur;
    dpCur = tmp;
  }
  return sign === 1 ? dpNext[0] : -dpNext[0];
}
