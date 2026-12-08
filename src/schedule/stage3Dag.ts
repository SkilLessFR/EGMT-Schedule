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
  allowEmergencyRotation: boolean = false,
  emergencyDayMask?: ReadonlyArray<boolean>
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
        if (allowEmergencyRotation && (!emergencyDayMask || emergencyDayMask[0])) {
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

  // Preallocated transition scratch buffers (zero array/object allocations per state)
  const trAct = new Int8Array(12);
  const trNext = new Int32Array(12);
  const trPen = new Float32Array(12);
  const trSoft = new Float32Array(12);

  const fillTransitions = (d: number, state: number): number => {
    let cnt = 0;
    const pushTr = (act: number, nextState: number, pen: number, softPen: number) => {
      trAct[cnt] = act;
      trNext[cnt] = nextState;
      trPen[cnt] = pen;
      trSoft[cnt] = softPen;
      cnt++;
    };

    const r4 = state % r4Stride;
    const t0 = (state - r4) / r4Stride;
    const s3 = t0 % s3Stride;
    const t1 = (t0 - s3) / s3Stride;
    const ml = t1 % 14;
    const tmp = (t1 - ml) / 14;
    const sh = tmp % 4;
    const w = (tmp - sh) / 4;

    if (ml < 10) {
      const isUnb = ml >= 5;
      const len = isUnb ? ml - 4 : ml + 1;
      if (len < 5 && w + 1 <= targetWorkingDays) {
        pushTr(sh, encState(w + 1, sh, ml + 1, s3, r4), 0, 0);
      }
      if (len >= 4 || isUnb) {
        pushTr(3, encState(w, sh, 10, s3, r4), 0, 0);
      } else if (len === 3 && s3 < maxShort3) {
        pushTr(3, encState(w, sh, 10, s3 + 1, r4), 100, 0);
      }
    } else {
      const len = ml - 9;
      if (len < maxRest) {
        const isR4 = len === 3 ? 1 : 0;
        if (r4 + isR4 <= maxRest4) {
          pushTr(3, encState(w, sh, ml + 1, s3, r4 + isR4), 0, isR4 > 0 ? 12 : 0);
        }
      }
      if (w + 1 <= targetWorkingDays) {
        if (sh === 3) {
          for (let ns = 0; ns < 3; ns++) {
            pushTr(ns, encState(w + 1, ns, 0, s3, r4), 0, 0);
          }
        } else if (len >= (sh === 2 ? 2 : minNonNightRest)) {
          const ns = NEXT_SH[sh];
          const pen = sh !== 2 && len === 1 ? 250 : 0;
          pushTr(ns, encState(w + 1, ns, 0, s3, r4), pen, 0);
          if (allowEmergencyRotation && (!emergencyDayMask || emergencyDayMask[d])) {
            for (let alt = 0; alt < 3; alt++) {
              if (alt === ns) continue;
              if (alt === sh && sh === 2) continue; // Never N -> N
              const emSoft = alt === sh ? 5000 : 2500;
              pushTr(alt, encState(w + 1, alt, 0, s3, r4), pen, emSoft);
            }
          }
        }
      }
    }
    return cnt;
  };

  for (let d = 1; d < daysCount; d++) {
    seen.fill(0);
    const statesD = activeStates[d];
    const nextList = activeStates[d + 1];
    for (let si = 0; si < statesD.length; si++) {
      const cnt = fillTransitions(d, statesD[si]);
      for (let ti = 0; ti < cnt; ti++) {
        const ns = trNext[ti];
        if (!seen[ns]) {
          seen[ns] = 1;
          nextList.push(ns);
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

  let maxNodes = 1;
  const cAct: Int8Array[] = new Array(daysCount);
  const cNext: Int32Array[] = new Array(daysCount);
  const dayOffsets: Int32Array[] = new Array(daysCount);
  const dayActs: Int8Array[] = new Array(daysCount);
  const dayNexts: Int32Array[] = new Array(daysCount);
  const dayPens: Float32Array[] = new Array(daysCount);
  const daySoftPens: Float32Array[] = new Array(daysCount);

  const reachCur = new Int32Array(numStatesPerDay);
  // Reusable flat edge buffers per day layer (max 12 edges per state)
  let capEdges = 4096;
  let bufAct = new Int8Array(capEdges);
  let bufNext = new Int32Array(capEdges);
  let bufPen = new Float32Array(capEdges);
  let bufSoft = new Float32Array(capEdges);

  for (let d = daysCount - 1; d >= 1; d--) {
    reachCur.fill(-1);
    const statesD = activeStates[d];
    const needCap = statesD.length * 8 + 16;
    if (needCap > capEdges) {
      capEdges = needCap * 2;
      bufAct = new Int8Array(capEdges);
      bufNext = new Int32Array(capEdges);
      bufPen = new Float32Array(capEdges);
      bufSoft = new Float32Array(capEdges);
    }
    const tmpOffsets = new Int32Array(statesD.length + 1);
    let nodeCount = 0;
    let edgeCount = 0;

    for (let si = 0; si < statesD.length; si++) {
      const st = statesD[si];
      const cnt = fillTransitions(d, st);
      const edgeStart = edgeCount;
      for (let ti = 0; ti < cnt; ti++) {
        const nxtIdx = reachNext[trNext[ti]];
        if (nxtIdx !== -1) {
          bufAct[edgeCount] = trAct[ti];
          bufNext[edgeCount] = nxtIdx;
          bufPen[edgeCount] = trPen[ti];
          bufSoft[edgeCount] = trSoft[ti];
          edgeCount++;
        }
      }
      if (edgeCount > edgeStart) {
        tmpOffsets[nodeCount] = edgeStart;
        reachCur[st] = nodeCount;
        nodeCount++;
      }
    }
    if (nodeCount === 0) return emptyResult();
    tmpOffsets[nodeCount] = edgeCount;
    if (nodeCount > maxNodes) maxNodes = nodeCount;

    cAct[d] = new Int8Array(nodeCount);
    cNext[d] = new Int32Array(nodeCount);
    dayOffsets[d] = tmpOffsets.slice(0, nodeCount + 1);
    dayActs[d] = bufAct.slice(0, edgeCount);
    dayNexts[d] = bufNext.slice(0, edgeCount);
    dayPens[d] = bufPen.slice(0, edgeCount);
    daySoftPens[d] = bufSoft.slice(0, edgeCount);
    reachNext.set(reachCur);
  }

  let rootEdgeCount = 0;
  for (const e of startEdges) {
    const nxtIdx = reachNext[e.nextState];
    if (nxtIdx !== -1) {
      bufAct[rootEdgeCount] = e.act;
      bufNext[rootEdgeCount] = nxtIdx;
      bufPen[rootEdgeCount] = e.pen;
      bufSoft[rootEdgeCount] = e.softPen;
      rootEdgeCount++;
    }
  }
  if (rootEdgeCount === 0) return emptyResult();
  cAct[0] = new Int8Array(1);
  cNext[0] = new Int32Array(1);
  dayOffsets[0] = new Int32Array([0, rootEdgeCount]);
  dayActs[0] = bufAct.slice(0, rootEdgeCount);
  dayNexts[0] = bufNext.slice(0, rootEdgeCount);
  dayPens[0] = bufPen.slice(0, rootEdgeCount);
  daySoftPens[0] = bufSoft.slice(0, rootEdgeCount);

  return {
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

/**
 * Builds a zero-object CSR EmpDag for an employee when the target month contains pre-planned
 * leaves (H8 / ABS / CM). Leave days emit act = 3 in CSR (restored to their exact leave code
 * when building rows) and enforce exact validator rules (reduced norm, adjBefore/adjAfter block
 * exemptions, leave-split rotation rules, exempt rest runs containing leaves, and >=2 rest gap).
 */
export function buildLeaveAwareEmpDag(
  rawHistory: string[],
  daysCount: number,
  targetWorkingDays: number,
  minNonNightRest: number,
  maxShort3: number,
  maxRest4: number,
  leaveMask: ReadonlyArray<boolean>,
  allowEmergencyRotation: boolean = false,
  emergencyDayMask?: ReadonlyArray<boolean>
): EmpDag {
  const emptyResult = (): EmpDag => ({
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

  let leaveCount = 0;
  for (let d = 0; d < daysCount; d++) {
    if (leaveMask[d]) leaveCount++;
  }
  const effectiveTarget = Math.max(0, targetWorkingDays - leaveCount);
  if (effectiveTarget > daysCount - leaveCount) return emptyResult();

  const maxRest = maxRest4 > 0 ? 4 : 3;
  const s3Stride = Math.max(1, maxShort3 + 1);
  const r4Stride = Math.max(1, maxRest4 + 1);
  // State layout: (((((w * 4 + sh) * 14 + ml) * 5 + offS) * 3 + lv) * s3Stride + s3) * r4Stride + r4
  const numStatesPerDay = (effectiveTarget + 1) * 4 * 14 * 5 * 3 * s3Stride * r4Stride;
  const enc = (
    w: number,
    sh: number,
    ml: number,
    offS: number,
    lv: number,
    s3: number,
    r4: number
  ): number =>
    (((((w * 4 + sh) * 14 + ml) * 5 + offS) * 3 + lv) * s3Stride + s3) * r4Stride + r4;

  const history = rawHistory.map((s) => (DAG_LEAVE_CODES.has(s) ? 'OFF' : s));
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

  const startEdges: Array<{ act: number; nextState: number; pen: number; softPen: number }> = [];
  const isLeave0 = Boolean(leaveMask[0]);

  if (activeTailWork.length > 0) {
    const curShift = activeTailWork[activeTailWork.length - 1];
    const curIdx = shToIdx(curShift);
    const totalWorkTail = activeTailWork.length;
    const idxBefore = rawHistory.length - 1 - totalWorkTail;
    const adjLeaveBefore = idxBefore >= 0 && DAG_LEAVE_CODES.has(rawHistory[idxBefore]);
    let sameLen = 0;
    for (let i = totalWorkTail - 1; i >= 0 && activeTailWork[i] === curShift; i--) sameLen++;

    if (isLeave0) {
      // Ending work block immediately before leave is exempt (adjAfter)
      startEdges.push({ act: 3, nextState: enc(0, curIdx, 10, 0, 1, 0, 0), pen: 0, softPen: 0 });
    } else {
      if (totalWorkTail < 5 && effectiveTarget >= 1) {
        const nextMl = adjLeaveBefore ? 5 + totalWorkTail : totalWorkTail;
        startEdges.push({ act: curIdx, nextState: enc(1, curIdx, nextMl, 0, 0, 0, 0), pen: 0, softPen: 0 });
      }
      if (sameLen >= 4 || adjLeaveBefore) {
        startEdges.push({ act: 3, nextState: enc(0, curIdx, 10, 1, 0, 0, 0), pen: 0, softPen: 0 });
      } else if (sameLen === 3 && maxShort3 >= 1) {
        startEdges.push({ act: 3, nextState: enc(0, curIdx, 10, 1, 0, 1, 0), pen: 100, softPen: 0 });
      }
    }
  } else if (hasHistory) {
    const restLen = activeTailRest.length;
    const lastIdx = lastHistWork ? shToIdx(lastHistWork) : 3;
    const tailSlice = rawHistory.slice(rawHistory.length - restLen);
    let initLv = 0;
    for (const s of tailSlice) {
      if (DAG_LEAVE_CODES.has(s)) initLv++;
    }
    if (initLv > 2) initLv = 2;
    const histEndedOnLeave = rawHistory.length > 0 && DAG_LEAVE_CODES.has(rawHistory[rawHistory.length - 1]);
    const nextMlRest = Math.min(13, 10 + restLen);

    if (isLeave0) {
      startEdges.push({
        act: 3,
        nextState: enc(0, lastIdx, nextMlRest, 0, Math.min(2, initLv + 1), 0, 0),
        pen: 0,
        softPen: 0
      });
    } else {
      if (initLv > 0) {
        startEdges.push({ act: 3, nextState: enc(0, lastIdx, nextMlRest, 0, initLv, 0, 0), pen: 0, softPen: 0 });
      } else if (restLen < maxRest) {
        const isR4 = restLen === 3 ? 1 : 0;
        if (isR4 <= maxRest4) {
          startEdges.push({
            act: 3,
            nextState: enc(0, lastIdx, nextMlRest, restLen + 1, 0, 0, isR4),
            pen: 0,
            softPen: isR4 > 0 ? 12 : 0
          });
        }
      }

      const reqRest = Math.max(2, lastIdx === 2 ? 2 : minNonNightRest);
      if (effectiveTarget >= 1 && (lastIdx === 3 || restLen >= reqRest)) {
        const firstMl = histEndedOnLeave ? 5 : 0;
        if (lastIdx === 3 || initLv >= 2) {
          for (let ns = 0; ns < 3; ns++) {
            startEdges.push({ act: ns, nextState: enc(1, ns, firstMl, 0, 0, 0, 0), pen: 0, softPen: 0 });
          }
        } else if (initLv === 1) {
          const ns = NEXT_SH[lastIdx];
          startEdges.push({ act: ns, nextState: enc(1, ns, firstMl, 0, 0, 0, 0), pen: 0, softPen: 0 });
          startEdges.push({ act: lastIdx, nextState: enc(1, lastIdx, firstMl, 0, 0, 0, 0), pen: 0, softPen: 0 });
        } else {
          const ns = NEXT_SH[lastIdx];
          startEdges.push({ act: ns, nextState: enc(1, ns, firstMl, 0, 0, 0, 0), pen: 0, softPen: 0 });
          if (allowEmergencyRotation && (!emergencyDayMask || emergencyDayMask[0])) {
            for (let alt = 0; alt < 3; alt++) {
              if (alt === ns) continue;
              if (alt === lastIdx && lastIdx === 2) continue;
              const emSoft = alt === lastIdx ? 5000 : 2500;
              startEdges.push({ act: alt, nextState: enc(1, alt, firstMl, 0, 0, 0, 0), pen: 0, softPen: emSoft });
            }
          }
        }
      }
    }
  } else {
    if (isLeave0) {
      startEdges.push({ act: 3, nextState: enc(0, 3, 10, 0, 1, 0, 0), pen: 0, softPen: 0 });
    } else {
      startEdges.push({ act: 3, nextState: enc(0, 3, 10, 1, 0, 0, 0), pen: 0, softPen: 0 });
      if (effectiveTarget >= 1) {
        for (let ns = 0; ns < 3; ns++) {
          startEdges.push({ act: ns, nextState: enc(1, ns, 5, 0, 0, 0, 0), pen: 0, softPen: 0 });
        }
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

  const trAct = new Int8Array(12);
  const trNext = new Int32Array(12);
  const trPen = new Float32Array(12);
  const trSoft = new Float32Array(12);

  const fillTransitions = (d: number, state: number): number => {
    let cnt = 0;
    const pushTr = (act: number, nextState: number, pen: number, softPen: number) => {
      trAct[cnt] = act;
      trNext[cnt] = nextState;
      trPen[cnt] = pen;
      trSoft[cnt] = softPen;
      cnt++;
    };

    const r4 = state % r4Stride;
    const t0 = (state - r4) / r4Stride;
    const s3 = t0 % s3Stride;
    const t1 = (t0 - s3) / s3Stride;
    const lv = t1 % 3;
    const t2 = (t1 - lv) / 3;
    const offS = t2 % 5;
    const t3 = (t2 - offS) / 5;
    const ml = t3 % 14;
    const t4 = (t3 - ml) / 14;
    const sh = t4 % 4;
    const w = (t4 - sh) / 4;

    const isLeaveD = Boolean(leaveMask[d]);
    const prevWasLeave = Boolean(leaveMask[d - 1]);

    if (isLeaveD) {
      if (ml < 10) {
        pushTr(3, enc(w, sh, 10, 0, 1, s3, r4), 0, 0);
      } else {
        const nextMl = Math.min(13, ml + 1);
        pushTr(3, enc(w, sh, nextMl, 0, Math.min(2, lv + 1), s3, r4), 0, 0);
      }
      return cnt;
    }

    if (ml < 10) {
      const isUnb = ml >= 5;
      const len = isUnb ? ml - 4 : ml + 1;
      if (len < 5 && w + 1 <= effectiveTarget) {
        pushTr(sh, enc(w + 1, sh, ml + 1, 0, 0, s3, r4), 0, 0);
      }
      if (len >= 4 || isUnb) {
        pushTr(3, enc(w, sh, 10, 1, 0, s3, r4), 0, 0);
      } else if (len === 3 && s3 < maxShort3) {
        pushTr(3, enc(w, sh, 10, 1, 0, s3 + 1, r4), 100, 0);
      }
    } else {
      const restLen = ml - 9;
      const nextMl = Math.min(13, ml + 1);
      if (lv > 0) {
        pushTr(3, enc(w, sh, nextMl, 0, lv, s3, r4), 0, 0);
      } else if (offS < maxRest) {
        const isR4 = offS === 3 ? 1 : 0;
        if (r4 + isR4 <= maxRest4) {
          pushTr(3, enc(w, sh, nextMl, offS + 1, 0, s3, r4 + isR4), 0, isR4 > 0 ? 12 : 0);
        }
      }

      const reqRest = Math.max(2, sh === 2 ? 2 : minNonNightRest);
      if (w + 1 <= effectiveTarget && (sh === 3 || restLen >= reqRest)) {
        const firstMl = prevWasLeave ? 5 : 0;
        if (sh === 3 || lv >= 2) {
          for (let ns = 0; ns < 3; ns++) {
            pushTr(ns, enc(w + 1, ns, firstMl, 0, 0, s3, r4), 0, 0);
          }
        } else if (lv === 1) {
          const ns = NEXT_SH[sh];
          pushTr(ns, enc(w + 1, ns, firstMl, 0, 0, s3, r4), 0, 0);
          pushTr(sh, enc(w + 1, sh, firstMl, 0, 0, s3, r4), 0, 0);
        } else {
          const ns = NEXT_SH[sh];
          pushTr(ns, enc(w + 1, ns, firstMl, 0, 0, s3, r4), 0, 0);
          if (allowEmergencyRotation && (!emergencyDayMask || emergencyDayMask[d])) {
            for (let alt = 0; alt < 3; alt++) {
              if (alt === ns) continue;
              if (alt === sh && sh === 2) continue;
              const emSoft = alt === sh ? 5000 : 2500;
              pushTr(alt, enc(w + 1, alt, firstMl, 0, 0, s3, r4), 0, emSoft);
            }
          }
        }
      }
    }
    return cnt;
  };

  for (let d = 1; d < daysCount; d++) {
    seen.fill(0);
    const statesD = activeStates[d];
    const nextList = activeStates[d + 1];
    for (let si = 0; si < statesD.length; si++) {
      const cnt = fillTransitions(d, statesD[si]);
      for (let ti = 0; ti < cnt; ti++) {
        const ns = trNext[ti];
        if (!seen[ns]) {
          seen[ns] = 1;
          nextList.push(ns);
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
    const lv = t1 % 3;
    const t2 = (t1 - lv) / 3;
    const offS = t2 % 5;
    const t3 = (t2 - offS) / 5;
    const ml = t3 % 14;
    const t4 = (t3 - ml) / 14;
    const sh = t4 % 4;
    const w = (t4 - sh) / 4;
    if (w === effectiveTarget) {
      reachNext[st] = termIdx++;
    }
  }
  if (termIdx === 0) return emptyResult();

  let maxNodes = 1;
  const cAct: Int8Array[] = new Array(daysCount);
  const cNext: Int32Array[] = new Array(daysCount);
  const dayOffsets: Int32Array[] = new Array(daysCount);
  const dayActs: Int8Array[] = new Array(daysCount);
  const dayNexts: Int32Array[] = new Array(daysCount);
  const dayPens: Float32Array[] = new Array(daysCount);
  const daySoftPens: Float32Array[] = new Array(daysCount);

  const reachCur = new Int32Array(numStatesPerDay);
  let capEdges = 4096;
  let bufAct = new Int8Array(capEdges);
  let bufNext = new Int32Array(capEdges);
  let bufPen = new Float32Array(capEdges);
  let bufSoft = new Float32Array(capEdges);

  for (let d = daysCount - 1; d >= 1; d--) {
    reachCur.fill(-1);
    const statesD = activeStates[d];
    const needCap = statesD.length * 8 + 16;
    if (needCap > capEdges) {
      capEdges = needCap * 2;
      bufAct = new Int8Array(capEdges);
      bufNext = new Int32Array(capEdges);
      bufPen = new Float32Array(capEdges);
      bufSoft = new Float32Array(capEdges);
    }
    const tmpOffsets = new Int32Array(statesD.length + 1);
    let nodeCount = 0;
    let edgeCount = 0;

    for (let si = 0; si < statesD.length; si++) {
      const st = statesD[si];
      const cnt = fillTransitions(d, st);
      const edgeStart = edgeCount;
      for (let ti = 0; ti < cnt; ti++) {
        const nxtIdx = reachNext[trNext[ti]];
        if (nxtIdx !== -1) {
          bufAct[edgeCount] = trAct[ti];
          bufNext[edgeCount] = nxtIdx;
          bufPen[edgeCount] = trPen[ti];
          bufSoft[edgeCount] = trSoft[ti];
          edgeCount++;
        }
      }
      if (edgeCount > edgeStart) {
        tmpOffsets[nodeCount] = edgeStart;
        reachCur[st] = nodeCount;
        nodeCount++;
      }
    }
    if (nodeCount === 0) return emptyResult();
    tmpOffsets[nodeCount] = edgeCount;
    if (nodeCount > maxNodes) maxNodes = nodeCount;

    cAct[d] = new Int8Array(nodeCount);
    cNext[d] = new Int32Array(nodeCount);
    dayOffsets[d] = tmpOffsets.slice(0, nodeCount + 1);
    dayActs[d] = bufAct.slice(0, edgeCount);
    dayNexts[d] = bufNext.slice(0, edgeCount);
    dayPens[d] = bufPen.slice(0, edgeCount);
    daySoftPens[d] = bufSoft.slice(0, edgeCount);
    reachNext.set(reachCur);
  }

  let rootEdgeCount = 0;
  for (const e of startEdges) {
    const nxtIdx = reachNext[e.nextState];
    if (nxtIdx !== -1) {
      bufAct[rootEdgeCount] = e.act;
      bufNext[rootEdgeCount] = nxtIdx;
      bufPen[rootEdgeCount] = e.pen;
      bufSoft[rootEdgeCount] = e.softPen;
      rootEdgeCount++;
    }
  }
  if (rootEdgeCount === 0) return emptyResult();
  cAct[0] = new Int8Array(1);
  cNext[0] = new Int32Array(1);
  dayOffsets[0] = new Int32Array([0, rootEdgeCount]);
  dayActs[0] = bufAct.slice(0, rootEdgeCount);
  dayNexts[0] = bufNext.slice(0, rootEdgeCount);
  dayPens[0] = bufPen.slice(0, rootEdgeCount);
  daySoftPens[0] = bufSoft.slice(0, rootEdgeCount);

  return {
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

