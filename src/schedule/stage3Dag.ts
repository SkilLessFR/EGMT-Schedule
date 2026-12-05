import type { RosterData } from './types';
import {
  DAG_LEAVE_CODES,
  DAG_NEXT_SHIFT_ACT,
  FIXED_STAFF_EXEMPT_OFF_DATES,
  ROMANIAN_HOLIDAYS,
  shiftKey
} from './constants';
import { getIsoWeekNumber } from './dateUtils';
import { getActiveTailBlock, getActiveTailRest, extractRawHistoryTail } from './historyUtils';
import { encodeStage3DagState } from './dagUtils';

export const ACT_SHIFT = ['A', 'M', 'N', 'OFF'] as const;
const NEXT_SH = DAG_NEXT_SHIFT_ACT;

export const shToIdx = (s: string): number => (s === 'A' ? 0 : s === 'M' ? 1 : s === 'N' ? 2 : 3);

export interface DagEdge {
  act: number;
  nextNode: number;
  pen: number;
  softPen: number;
}

export interface EmpDag {
  layers: DagEdge[][][];
  feasible: boolean;
  maxNodes: number;
  cAct: Int8Array[];
  cNext: Int32Array[];
  dayOffsets: Int32Array[];
  dayActs: Int8Array[];
  dayNexts: Int32Array[];
  dayPens: Float32Array[];
  daySoftPens: Float32Array[];
}

export interface CsrDpBuffers {
  dpNext: Float64Array;
  dpCur: Float64Array;
  dayCost: Float64Array;
}

export function createCsrDpBuffers(daysCount: number): CsrDpBuffers {
  return {
    dpNext: new Float64Array(512),
    dpCur: new Float64Array(512),
    dayCost: new Float64Array(daysCount * 4)
  };
}

export function buildStage3EmpDag(
  history: string[],
  daysCount: number,
  targetWorkingDays: number,
  minNonNightRest: number,
  maxShort3: number,
  adjLeaveBefore: boolean,
  maxRest4: number = 2,
  histRestHasLeave: boolean = false,
  allowEmergencyRotation: boolean = false
): EmpDag {
  const maxRest = maxRest4 > 0 ? 4 : 3;
  const s3Stride = Math.max(1, maxShort3 + 1);
  const r4Stride = Math.max(1, maxRest4 + 1);
  const numStatesPerDay = (targetWorkingDays + 1) * 4 * 14 * s3Stride * r4Stride;
  const encState = (w: number, sh: number, ml: number, s3: number, r4: number): number =>
    encodeStage3DagState(w, sh, ml, s3, r4, s3Stride, r4Stride);

  const hasHistory = history.length > 0;
  const activeTailWork = getActiveTailBlock(history);
  const activeTailRest = activeTailWork.length === 0 ? getActiveTailRest(history) : [];
  let lastHistWork: string | null = null;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i] === 'A' || history[i] === 'M' || history[i] === 'N') {
      lastHistWork = history[i];
      break;
    }
  }

  const emptyResult = (): EmpDag => ({
    layers: [],
    feasible: false,
    maxNodes: 0,
    cAct: [],
    cNext: [],
    dayOffsets: [],
    dayActs: [],
    dayNexts: [],
    dayPens: [],
    daySoftPens: []
  });

  const startEdges: Array<{ act: number; nextState: number; pen: number; softPen: number }> = [];
  if (activeTailWork.length > 0) {
    const curShift = activeTailWork[activeTailWork.length - 1];
    const curIdx = shToIdx(curShift);
    const totalWorkTail = activeTailWork.length;
    let sameLen = 0;
    for (let i = activeTailWork.length - 1; i >= 0 && activeTailWork[i] === curShift; i--) sameLen++;
    if (totalWorkTail < 5 && targetWorkingDays >= 1) {
      const nextMl = adjLeaveBefore ? 5 + totalWorkTail : totalWorkTail;
      startEdges.push({ act: curIdx, nextState: encState(1, curIdx, nextMl, 0, 0), pen: 0, softPen: 0 });
    }
    if (sameLen >= 4 || adjLeaveBefore) {
      startEdges.push({
        act: 3,
        nextState: encState(0, curIdx, 10, 0, 0),
        pen: 0,
        softPen: 0
      });
    } else if (sameLen === 3 && maxShort3 >= 1) {
      startEdges.push({
        act: 3,
        nextState: encState(0, curIdx, 10, 1, 0),
        pen: 100,
        softPen: 0
      });
    }
  } else if (hasHistory) {
    const restLen = activeTailRest.length;
    const lastIdx = lastHistWork ? shToIdx(lastHistWork) : 3;
    if (restLen < maxRest) {
      const isR4 = !histRestHasLeave && restLen === 3 ? 1 : 0;
      if (isR4 <= maxRest4) {
        startEdges.push({
          act: 3,
          nextState: encState(0, lastIdx, 10 + restLen, 0, isR4),
          pen: 0,
          softPen: isR4 > 0 ? 12 : 0
        });
      }
    }
    const reqRest = lastIdx === 2 ? 2 : (adjLeaveBefore ? 1 : minNonNightRest);
    if (targetWorkingDays >= 1 && (lastIdx === 3 || restLen >= reqRest)) {
      const pen = lastIdx !== 3 && lastIdx !== 2 && restLen === 1 && !adjLeaveBefore ? 250 : 0;
      const firstMl = adjLeaveBefore ? 5 : 0;
      if (lastIdx === 3) {
        for (const ns of [0, 1, 2]) {
          startEdges.push({ act: ns, nextState: encState(1, ns, firstMl, 0, 0), pen: 0, softPen: 0 });
        }
      } else {
        const ns = NEXT_SH[lastIdx];
        startEdges.push({ act: ns, nextState: encState(1, ns, firstMl, 0, 0), pen, softPen: 0 });
        if (adjLeaveBefore) {
          startEdges.push({ act: lastIdx, nextState: encState(1, lastIdx, firstMl, 0, 0), pen: 0, softPen: 0 });
        }
        if (allowEmergencyRotation) {
          for (const alt of [0, 1, 2]) {
            if (alt === ns) continue;
            if (alt === lastIdx && lastIdx === 2) continue; // Never N -> N
            if (alt === lastIdx && adjLeaveBefore) continue;
            const emSoft = alt === lastIdx ? 5000 : 2500;
            startEdges.push({ act: alt, nextState: encState(1, alt, firstMl, 0, 0), pen, softPen: emSoft });
          }
        }
      }
    }
  } else {
    startEdges.push({ act: 3, nextState: encState(0, 3, 10, 0, 0), pen: 0, softPen: 0 });
    if (targetWorkingDays >= 1) {
      for (const ns of [0, 1, 2]) {
        startEdges.push({ act: ns, nextState: encState(1, ns, 5, 0, 0), pen: 0, softPen: 0 });
      }
    }
  }

  if (startEdges.length === 0) return emptyResult();

  const activeStates: number[][] = Array.from({ length: daysCount + 1 }, () => []);
  const seen = new Uint8Array(numStatesPerDay);
  for (const e of startEdges) {
    if (!seen[e.nextState]) {
      seen[e.nextState] = 1;
      activeStates[1].push(e.nextState);
    }
  }

  const stepTransitions = (
    state: number
  ): Array<{ act: number; nextState: number; pen: number; softPen: number }> => {
    const r4 = state % r4Stride;
    const t0 = (state - r4) / r4Stride;
    const s3 = t0 % s3Stride;
    const t1 = (t0 - s3) / s3Stride;
    const ml = t1 % 14;
    const tmp = (t1 - ml) / 14;
    const sh = tmp % 4;
    const w = (tmp - sh) / 4;
    const out: Array<{ act: number; nextState: number; pen: number; softPen: number }> = [];

    if (ml < 10) {
      const isUnb = ml >= 5;
      const len = isUnb ? ml - 4 : ml + 1;
      if (len < 5 && w + 1 <= targetWorkingDays) {
        out.push({ act: sh, nextState: encState(w + 1, sh, ml + 1, s3, r4), pen: 0, softPen: 0 });
      }
      if (len >= 4 || isUnb) {
        out.push({
          act: 3,
          nextState: encState(w, sh, 10, s3, r4),
          pen: 0,
          softPen: 0
        });
      } else if (len === 3 && s3 < maxShort3) {
        out.push({
          act: 3,
          nextState: encState(w, sh, 10, s3 + 1, r4),
          pen: 100,
          softPen: 0
        });
      }
    } else {
      const len = ml - 9;
      if (len < maxRest) {
        const isR4 = len === 3 ? 1 : 0;
        if (r4 + isR4 <= maxRest4) {
          out.push({
            act: 3,
            nextState: encState(w, sh, ml + 1, s3, r4 + isR4),
            pen: 0,
            softPen: isR4 > 0 ? 12 : 0
          });
        }
      }
      if (w + 1 <= targetWorkingDays) {
        if (sh === 3) {
          for (const ns of [0, 1, 2]) {
            out.push({ act: ns, nextState: encState(w + 1, ns, 0, s3, r4), pen: 0, softPen: 0 });
          }
        } else if (len >= (sh === 2 ? 2 : minNonNightRest)) {
          const ns = NEXT_SH[sh];
          const pen = sh !== 2 && len === 1 ? 250 : 0;
          out.push({ act: ns, nextState: encState(w + 1, ns, 0, s3, r4), pen, softPen: 0 });
          if (allowEmergencyRotation) {
            for (const alt of [0, 1, 2]) {
              if (alt === ns) continue;
              if (alt === sh && sh === 2) continue; // Never N -> N
              const emSoft = alt === sh ? 5000 : 2500;
              out.push({ act: alt, nextState: encState(w + 1, alt, 0, s3, r4), pen, softPen: emSoft });
            }
          }
        }
      }
    }
    return out;
  };

  for (let d = 1; d < daysCount; d++) {
    seen.fill(0);
    for (const st of activeStates[d]) {
      for (const tr of stepTransitions(st)) {
        if (!seen[tr.nextState]) {
          seen[tr.nextState] = 1;
          activeStates[d + 1].push(tr.nextState);
        }
      }
    }
  }

  const reachNext = new Int32Array(numStatesPerDay).fill(-1);
  let termIdx = 0;
  for (const st of activeStates[daysCount]) {
    const r4 = st % r4Stride;
    const t0 = (st - r4) / r4Stride;
    const s3 = t0 % s3Stride;
    const t1 = (t0 - s3) / s3Stride;
    const ml = t1 % 14;
    const tmp = (t1 - ml) / 14;
    const sh = tmp % 4;
    const w = (tmp - sh) / 4;
    if (w === targetWorkingDays) {
      reachNext[st] = termIdx++;
    }
  }
  if (termIdx === 0) return emptyResult();

  const layers: DagEdge[][][] = new Array(daysCount);
  const reachCur = new Int32Array(numStatesPerDay);
  for (let d = daysCount - 1; d >= 1; d--) {
    reachCur.fill(-1);
    const dayLayer: DagEdge[][] = [];
    for (const st of activeStates[d]) {
      const nodeEdges: DagEdge[] = [];
      for (const tr of stepTransitions(st)) {
        const nxtIdx = reachNext[tr.nextState];
        if (nxtIdx !== -1) {
          nodeEdges.push({ act: tr.act, nextNode: nxtIdx, pen: tr.pen, softPen: tr.softPen });
        }
      }
      if (nodeEdges.length > 0) {
        reachCur[st] = dayLayer.length;
        dayLayer.push(nodeEdges);
      }
    }
    if (dayLayer.length === 0) return emptyResult();
    layers[d] = dayLayer;
    reachNext.set(reachCur);
  }

  const rootEdges: DagEdge[] = [];
  for (const e of startEdges) {
    const nxtIdx = reachNext[e.nextState];
    if (nxtIdx !== -1) {
      rootEdges.push({ act: e.act, nextNode: nxtIdx, pen: e.pen, softPen: e.softPen });
    }
  }
  if (rootEdges.length === 0) return emptyResult();
  layers[0] = [rootEdges];

  let maxNodes = 1;
  const cAct: Int8Array[] = new Array(daysCount);
  const cNext: Int32Array[] = new Array(daysCount);
  const dayOffsets: Int32Array[] = new Array(daysCount);
  const dayActs: Int8Array[] = new Array(daysCount);
  const dayNexts: Int32Array[] = new Array(daysCount);
  const dayPens: Float32Array[] = new Array(daysCount);
  const daySoftPens: Float32Array[] = new Array(daysCount);

  for (let d = 0; d < daysCount; d++) {
    const layer = layers[d];
    const len = layer.length;
    if (len > maxNodes) maxNodes = len;
    cAct[d] = new Int8Array(len);
    cNext[d] = new Int32Array(len);

    const offsets = new Int32Array(len + 1);
    let totalEdges = 0;
    for (let u = 0; u < len; u++) {
      offsets[u] = totalEdges;
      totalEdges += layer[u].length;
    }
    offsets[len] = totalEdges;

    const acts = new Int8Array(totalEdges);
    const nexts = new Int32Array(totalEdges);
    const pens = new Float32Array(totalEdges);
    const softPens = new Float32Array(totalEdges);
    let idx = 0;
    for (let u = 0; u < len; u++) {
      const edges = layer[u];
      for (let ei = 0; ei < edges.length; ei++) {
        const edge = edges[ei];
        acts[idx] = edge.act;
        nexts[idx] = edge.nextNode;
        pens[idx] = edge.pen;
        softPens[idx] = edge.softPen;
        idx++;
      }
    }

    dayOffsets[d] = offsets;
    dayActs[d] = acts;
    dayNexts[d] = nexts;
    dayPens[d] = pens;
    daySoftPens[d] = softPens;
  }

  return {
    layers,
    feasible: true,
    maxNodes,
    cAct,
    cNext,
    dayOffsets,
    dayActs,
    dayNexts,
    dayPens,
    daySoftPens
  };
}

export function solveCsrDagPath(
  dag: EmpDag,
  bufs: CsrDpBuffers,
  daysCount: number,
  edgePenScale: number = 1,
  softPenScale: number = 1
): number[] {
  if (dag.maxNodes > bufs.dpNext.length) {
    bufs.dpNext = new Float64Array(dag.maxNodes + 64);
    bufs.dpCur = new Float64Array(dag.maxNodes + 64);
  }
  const {
    dayOffsets,
    dayActs,
    dayNexts,
    dayPens,
    daySoftPens,
    cAct: dpChoicesAct,
    cNext: dpChoicesNext
  } = dag;
  const dayCost = bufs.dayCost;
  let dpNext = bufs.dpNext;
  let dpCur = bufs.dpCur;

  for (let d = daysCount - 1; d >= 0; d--) {
    const offsets = dayOffsets[d];
    const acts = dayActs[d];
    const nexts = dayNexts[d];
    const pens = dayPens[d];
    const softPens = daySoftPens[d];
    const nNodes = offsets.length - 1;
    const cAct = dpChoicesAct[d];
    const cNext = dpChoicesNext[d];
    const base = d * 4;
    const isLast = d === daysCount - 1;
    const c0 = dayCost[base + 0];
    const c1 = dayCost[base + 1];
    const c2 = dayCost[base + 2];
    const c3 = dayCost[base + 3];

    for (let u = 0; u < nNodes; u++) {
      const start = offsets[u];
      const end = offsets[u + 1];
      let bestVal = Infinity;
      let bestA = 3;
      let bestV = 0;
      for (let ei = start; ei < end; ei++) {
        const act = acts[ei];
        const nxt = nexts[ei];
        const actCost = act === 0 ? c0 : act === 1 ? c1 : act === 2 ? c2 : c3;
        const vCost = isLast ? 0 : dpNext[nxt];
        const val = actCost + pens[ei] * edgePenScale + softPens[ei] * softPenScale + vCost;
        if (val < bestVal) {
          bestVal = val;
          bestA = act;
          bestV = nxt;
        }
      }
      dpCur[u] = bestVal;
      cAct[u] = bestA;
      cNext[u] = bestV;
    }
    const tmp = dpNext;
    dpNext = dpCur;
    dpCur = tmp;
  }

  bufs.dpNext = dpNext;
  bufs.dpCur = dpCur;

  const path = new Array<number>(daysCount);
  let curNode = 0;
  for (let d = 0; d < daysCount; d++) {
    path[d] = dpChoicesAct[d][curNode];
    curNode = dpChoicesNext[d][curNode];
  }
  return path;
}

export function calcCsrPathEdgePen(dag: EmpDag, path: number[], daysCount: number): number {
  const { dayOffsets, dayActs, dayNexts, dayPens } = dag;
  let penSum = 0;
  let u = 0;
  for (let d = 0; d < daysCount; d++) {
    const offsets = dayOffsets[d];
    const acts = dayActs[d];
    const nexts = dayNexts[d];
    const pens = dayPens[d];
    const act = path[d];
    const start = offsets[u];
    const end = offsets[u + 1];
    let nextU = u;
    for (let ei = start; ei < end; ei++) {
      if (acts[ei] === act) {
        penSum += pens[ei];
        nextU = nexts[ei];
        break;
      }
    }
    u = nextU;
  }
  return penSum;
}

export function calcCsrPathShort3Count(dag: EmpDag, path: number[], daysCount: number): number {
  const { dayOffsets, dayActs, dayNexts, dayPens } = dag;
  let count = 0;
  let u = 0;
  for (let d = 0; d < daysCount; d++) {
    const offsets = dayOffsets[d];
    const acts = dayActs[d];
    const nexts = dayNexts[d];
    const pens = dayPens[d];
    const act = path[d];
    const start = offsets[u];
    const end = offsets[u + 1];
    let nextU = u;
    for (let ei = start; ei < end; ei++) {
      if (acts[ei] === act) {
        if (pens[ei] >= 90 && pens[ei] <= 110) count++;
        nextU = nexts[ei];
        break;
      }
    }
    u = nextU;
  }
  return count;
}

export function calcCsrPathRest4Count(dag: EmpDag, path: number[], daysCount: number): number {
  const { dayOffsets, dayActs, dayNexts, daySoftPens } = dag;
  let count = 0;
  let u = 0;
  for (let d = 0; d < daysCount; d++) {
    const offsets = dayOffsets[d];
    const acts = dayActs[d];
    const nexts = dayNexts[d];
    const softPens = daySoftPens[d];
    const act = path[d];
    const start = offsets[u];
    const end = offsets[u + 1];
    let nextU = u;
    for (let ei = start; ei < end; ei++) {
      if (acts[ei] === act) {
        if (softPens[ei] > 0) count++;
        nextU = nexts[ei];
        break;
      }
    }
    u = nextU;
  }
  return count;
}

export function fastTierCovPenalty(
  rotM: number,
  totalA: number,
  n: number,
  dayWeight: number,
  allowNightOver2: boolean,
  allowCoverageGapMA: boolean
): number {
  const overSoft =
    (rotM > 1 ? 10 * (rotM - 1) + (rotM > 2 ? 25 * (rotM - 2) : 0) : 0) +
    (totalA > 2 ? 10 * (totalA - 2) + (totalA > 3 ? 25 * (totalA - 3) : 0) : 0);

  if (!allowNightOver2 && !allowCoverageGapMA) {
    const hard =
      (rotM < 1 ? 1500 * dayWeight * (1 - rotM) : 0) +
      (totalA < 2 ? 1500 * dayWeight * (2 - totalA) : 0) +
      (n !== 2 ? 1800 * dayWeight * Math.abs(n - 2) : 0);
    return hard + overSoft;
  }

  const nightHard =
    (n < 2 ? 2200 * dayWeight * (2 - n) : 0) +
    (n > 3 ? 2200 * dayWeight * (n - 3) : 0);
  const nightSoft = n >= 3 ? 120 : 0;

  if (!allowCoverageGapMA) {
    const maHard =
      (rotM < 1 ? 1500 * dayWeight * (1 - rotM) : 0) +
      (totalA < 2 ? 1500 * dayWeight * (2 - totalA) : 0);
    return maHard + nightHard + nightSoft + overSoft;
  }

  const severeAHard = totalA < 1 ? 2200 * dayWeight * (1 - totalA) : 0;
  const negativeMHard = rotM < 0 ? 2200 * dayWeight * (-rotM) : 0;
  const gapPenalty =
    (rotM === 0 ? 450 * dayWeight : 0) +
    (totalA < 2 ? 450 * dayWeight * (2 - totalA) : 0);
  return severeAHard + negativeMHard + nightHard + gapPenalty + nightSoft + overSoft;
}

export function checkMonthEndHandoffSafe(
  rows: Record<string, Record<string, string>>,
  rotatingEmployees: string[],
  dateColumns: { index: number; date: Date; isoDate: string }[],
  fixedWeekdayMAEmployees: string[],
  targetYear: number,
  targetMonth: number
): boolean {
  if (rotatingEmployees.length < 6) return true;
  const nextMonthMinRotA = [1, 2, 3].map((dayOfMonth) => {
    const d = new Date(targetYear, targetMonth + 1, dayOfMonth);
    const y = d.getFullYear();
    const m = d.getMonth() + 1;
    const iso = `${y}-${String(m).padStart(2, '0')}-${String(dayOfMonth).padStart(2, '0')}`;
    const dow = d.getDay();
    const isOff = dow === 0 || dow === 6 || ROMANIAN_HOLIDAYS.has(iso) || FIXED_STAFF_EXEMPT_OFF_DATES.has(iso);
    const fixedA =
      !isOff && fixedWeekdayMAEmployees.length > 0 && getIsoWeekNumber(d) % 2 === 0
        ? fixedWeekdayMAEmployees.length
        : 0;
    return Math.max(0, 2 - fixedA);
  });

  const isRest = (s: string) => s === 'OFF' || s === 'H8' || s === 'HUP' || s === 'ABS' || s === 'AD';
  const tails = rotatingEmployees.map((emp) => {
    const len = Math.min(6, dateColumns.length);
    const tail: string[] = [];
    for (let idx = dateColumns.length - len; idx < dateColumns.length; idx++) {
      const s = shiftKey(rows[emp]?.[dateColumns[idx].isoDate] ?? 'OFF');
      tail.push(isRest(s) ? 'OFF' : s);
    }
    let tailWorkStreak = 0;
    let tailOffStreak = 0;
    let tailWorkShift: string | null = null;
    let lastWorkShift: string | null = null;
    for (let i = tail.length - 1; i >= 0; i--) {
      if (tail[i] !== 'OFF') {
        if (!lastWorkShift) lastWorkShift = tail[i];
        if (tailOffStreak === 0) {
          tailWorkStreak++;
          tailWorkShift = tail[i];
        } else {
          break;
        }
      } else {
        if (tailWorkStreak > 0) break;
        tailOffStreak++;
      }
    }
    return { tailWorkShift, tailWorkStreak, tailOffStreak, lastWorkShift };
  });

  let forcedDay1N = 0;
  for (const t of tails) {
    if (
      (t.tailWorkShift === 'N' && t.tailWorkStreak < 3) ||
      (t.tailWorkShift === null && t.lastWorkShift === 'M' && t.tailOffStreak >= 4)
    ) {
      forcedDay1N++;
    }
  }
  if (forcedDay1N > 2) return false;

  for (const k of [1, 2, 3]) {
    let eligN = 0;
    let eligA = 0;
    let eligM = 0;
    for (const t of tails) {
      const canCover = (target: 'M' | 'A' | 'N', prevShift: 'M' | 'A' | 'N') => {
        if (t.tailWorkShift === target && t.tailWorkStreak <= 5 - k) return true;
        if (t.tailWorkShift === null && t.lastWorkShift === prevShift && t.tailOffStreak >= (k === 1 ? 2 : 1)) {
          return true;
        }
        if (k === 3 && t.tailWorkShift === prevShift && t.tailWorkStreak >= 4) return true;
        return false;
      };
      if (canCover('N', 'M')) eligN++;
      if (canCover('A', 'N')) eligA++;
      if (canCover('M', 'A')) eligM++;
    }
    if (eligN < 2 || eligA < nextMonthMinRotA[k - 1] || eligM < 1) {
      return false;
    }
  }
  return true;
}

const SHORT3_WORK_SHIFTS = new Set(['M', 'A', 'N', 'MID']);

export function countRowsShort3Blocks(
  rows: Record<string, Record<string, string>>,
  rotatingEmployees: string[],
  dateColumns: { index: number; date: Date; isoDate: string }[],
  priorRoster: RosterData | null,
  targetYear: number,
  targetMonth: number
): number {
  let short3Count = 0;
  for (const emp of rotatingEmployees) {
    const hist = priorRoster ? extractRawHistoryTail(priorRoster, emp, targetYear, targetMonth, 6) : [];
    const histLen = hist.length;
    const hasHistory = histLen > 0;
    const monthShifts = dateColumns.map(({ isoDate }) => shiftKey(rows[emp]?.[isoDate] ?? 'OFF'));
    const seq = [...hist, ...monthShifts];
    const totalLen = seq.length;
    const minEnd = hasHistory ? histLen - 1 : histLen;

    let i = 0;
    while (i < totalLen) {
      if (SHORT3_WORK_SHIFTS.has(seq[i])) {
        const start = i;
        while (i < totalLen && SHORT3_WORK_SHIFTS.has(seq[i])) i++;
        const end = i - 1;
        const len = end - start + 1;
        if (end >= minEnd && len === 3) {
          const isTrailingAtMonthEnd = end === totalLen - 1;
          const isDay1NoHistory = !hasHistory && start === histLen;
          const isTruncatedShortHist = start === 0 && histLen < 4;
          const adjBefore = start > 0 && DAG_LEAVE_CODES.has(seq[start - 1]);
          const adjAfter = end + 1 < totalLen && DAG_LEAVE_CODES.has(seq[end + 1]);
          if (
            !isTrailingAtMonthEnd &&
            !isDay1NoHistory &&
            !isTruncatedShortHist &&
            !adjBefore &&
            !adjAfter
          ) {
            short3Count++;
          }
        }
      } else {
        i++;
      }
    }
  }
  return short3Count;
}

export function countRowsRest4Blocks(
  rows: Record<string, Record<string, string>>,
  rotatingEmployees: string[],
  dateColumns: { index: number; date: Date; isoDate: string }[],
  priorRoster: RosterData | null,
  targetYear: number,
  targetMonth: number
): number {
  let rest4Count = 0;
  for (const emp of rotatingEmployees) {
    const hist = priorRoster ? extractRawHistoryTail(priorRoster, emp, targetYear, targetMonth, 6) : [];
    const histLen = hist.length;
    const monthShifts = dateColumns.map(({ isoDate }) => shiftKey(rows[emp]?.[isoDate] ?? 'OFF'));
    const seq = [...hist, ...monthShifts];
    const totalLen = seq.length;

    let rStart = -1;
    for (let i = 0; i <= totalLen; i++) {
      const nonWork = i < totalLen && !SHORT3_WORK_SHIFTS.has(seq[i]);
      if (nonWork && rStart === -1) rStart = i;
      if (!nonWork && rStart !== -1) {
        const rEnd = i - 1;
        const rLen = rEnd - rStart + 1;
        if (rEnd >= histLen && rLen === 4) {
          const hasLeave = seq.slice(rStart, rEnd + 1).some((s) => DAG_LEAVE_CODES.has(s));
          if (!hasLeave) rest4Count++;
        }
        rStart = -1;
      }
    }
  }
  return rest4Count;
}

