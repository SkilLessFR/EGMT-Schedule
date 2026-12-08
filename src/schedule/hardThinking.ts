import type {
  RosterData,
  ComplianceTier,
  RelaxationRecord,
  ScheduleBuilderOptions,
  GeneratedScheduleResult
} from './types';
import {
  FIXED_MID_EMPLOYEES,
  FIXED_WEEKDAY_MA_EMPLOYEES,
  FIXED_STAFF_EXEMPT_OFF_DATES,
  ROMANIAN_HOLIDAYS,
  DAG_LEAVE_CODES,
  shiftKey
} from './constants';
import {
  getIsoWeekNumber,
  countLegalWorkingDaysInMonth,
  isFixedStaffOffDate,
  buildMonthDateColumns
} from './dateUtils';
import { getActiveTailBlock, extractRawHistoryTail } from './historyUtils';
import { generateBalancedSchedule } from './generator';
import { validateScheduleCompliance } from './validator';
import { getTierConfig, isCoverageFeasibleForTier } from '../relaxation';
import {
  ACT_SHIFT,
  shToIdx,
  buildStage3EmpDag,
  buildLeaveAwareEmpDag,
  createCsrDpBuffers,
  solveCsrDagPath,
  calcCsrPathShort3Count,
  calcCsrPathRest4Count,
  fastTierCovPenalty,
  checkMonthEndHandoffSafe,
  countRowsShort3Blocks,
  countRowsRest4Blocks,
  type EmpDag
} from './stage3Dag';
import { solveExactSubproblem, type EnumeratedPattern } from './exactSolver';
import { runExactMilpStep, type ExactMilpOptions, type ExactMilpResult } from './exactMilp';
import type { MilpWeightMode } from './milpBuilder';

export interface HardThinkingBest {
  result: GeneratedScheduleResult;
  compliant: boolean;
  hardViolationCount: number;
  tier: ComplianceTier;
  handoffSafe: boolean;
  relaxCount: number;
  short3Count: number;
  rest4Count: number;
  equitySpread: number;
  monthEndSpread: number;
}

export interface HardThinkingStepResult {
  iteration: number;
  improved: boolean;
  isProvenOptimal: boolean;
  best: HardThinkingBest | null;
  elapsedMs: number;
}

export interface HardThinkingSession {
  seedBest(existing: GeneratedScheduleResult): void;
  getBest(): HardThinkingBest | null;
  runIteration(iterIndex: number): HardThinkingStepResult;
  runExactMilp(signal: AbortSignal, opts?: ExactMilpOptions): Promise<ExactMilpResult>;
}

const LEAVE_PRESERVE_CODES = new Set(['H8', 'ABS', 'CM', 'HUP', 'AD']);

function isBetterForMode(
  a: HardThinkingBest,
  b: HardThinkingBest,
  mode: MilpWeightMode = 'tier'
): boolean {
  if (a.compliant !== b.compliant) return a.compliant;
  if (!a.compliant && a.hardViolationCount !== b.hardViolationCount) {
    return a.hardViolationCount < b.hardViolationCount;
  }
  if ((a.tier === 5) !== (b.tier === 5)) return a.tier !== 5;

  if (mode === 'count') {
    const aGap = a.tier === 3;
    const bGap = b.tier === 3;
    if (aGap !== bGap) return !aGap;
    if (a.relaxCount !== b.relaxCount) return a.relaxCount < b.relaxCount;
    if (a.tier !== b.tier) return a.tier < b.tier;
  } else {
    if (a.tier !== b.tier) return a.tier < b.tier;
    if (a.relaxCount !== b.relaxCount) return a.relaxCount < b.relaxCount;
    if (a.short3Count !== b.short3Count) return a.short3Count < b.short3Count;
  }

  if (a.rest4Count !== b.rest4Count) return a.rest4Count < b.rest4Count;
  if (a.handoffSafe !== b.handoffSafe) return a.handoffSafe;

  const av = a.result.validation;
  const bv = b.result.validation;
  if (av.understaffedDaysCount !== bv.understaffedDaysCount) {
    return av.understaffedDaysCount < bv.understaffedDaysCount;
  }
  if (a.equitySpread !== b.equitySpread) return a.equitySpread < b.equitySpread;
  if (a.monthEndSpread !== b.monthEndSpread) return a.monthEndSpread < b.monthEndSpread;
  return av.warnings.length < bv.warnings.length;
}

function isBetterHardThinking(a: HardThinkingBest, b: HardThinkingBest): boolean {
  return isBetterForMode(a, b, 'tier');
}

function isOptimalResult(b: HardThinkingBest): boolean {
  return b.compliant && b.tier === 0 && b.relaxCount === 0 && b.handoffSafe && b.rest4Count === 0;
}

/**
 * Iterative compliancy-maximizing session ("Hard Thinking"):
 * 1. Runs generateBalancedSchedule with a deeper time budget & tightening maxTier.
 * 2. Applies targeted Destroy-and-Repair (LNS) on the best schedule found so far
 *    to actively eliminate SHORT_BLOCK_3, long_rest_4, NIGHT_OVERSTAFF, and COVERAGE_GAP
 *    or break into a stricter tier.
 */
export function createHardThinkingSession(
  roster: RosterData | null,
  targetYear: number,
  targetMonth: number,
  options: ScheduleBuilderOptions = {}
): HardThinkingSession {
  const baseSeed = options.seed ?? Math.floor(Math.random() * 900000) + 1000;
  const targetWorkingDays =
    options.targetWorkingDays ?? countLegalWorkingDaysInMonth(targetMonth, targetYear);
  const dateColumns = buildMonthDateColumns(targetYear, targetMonth);
  const daysCount = dateColumns.length;
  const excludedEmployees = options.excludedEmployees ?? [];
  const excludedSet = new Set(excludedEmployees);

  const allEmployees: string[] =
    roster?.employees && roster.employees.length > 0
      ? [...roster.employees]
      : [
          'Palade Alexandru-Ionut',
          'Tir George Cristian',
          'Urzica Ion-Alexandru',
          'Debona Andrei-Laurentiu',
          'Nica Bogdan-Alexandru',
          'Corneci Stefan-Cristian',
          'Toma Mihai',
          'Gheorghe Adrian Marinescu',
          'Olteanu Ionut-Lucian',
          'Stoian Alexandru-Gabriel',
          'Prisecaru Alexandru-Ionut'
        ];

  const activeAllEmployees = allEmployees.filter((emp) => !excludedSet.has(emp));
  const fixedMidEmployees = FIXED_MID_EMPLOYEES.filter((name) => activeAllEmployees.includes(name));
  const fixedWeekdayMAEmployees = FIXED_WEEKDAY_MA_EMPLOYEES.filter((name) =>
    activeAllEmployees.includes(name)
  );
  const rotatingEmployees = activeAllEmployees.filter(
    (name) => !fixedMidEmployees.includes(name) && !fixedWeekdayMAEmployees.includes(name)
  );
  const R = rotatingEmployees.length;

  let hasPrePlannedLeaves = false;
  if (roster?.rows) {
    for (const emp of activeAllEmployees) {
      const empRow = roster.rows[emp];
      if (!empRow) continue;
      for (const { isoDate } of dateColumns) {
        if (LEAVE_PRESERVE_CODES.has(shiftKey(empRow[isoDate] ?? ''))) {
          hasPrePlannedLeaves = true;
          break;
        }
      }
      if (hasPrePlannedLeaves) break;
    }
  }

  const fixedAfternoonCoverage = dateColumns.map(({ date, isoDate }) => {
    const dow = date.getDay();
    const isOff =
      dow === 0 || dow === 6 || ROMANIAN_HOLIDAYS.has(isoDate) || FIXED_STAFF_EXEMPT_OFF_DATES.has(isoDate);
    if (isOff || fixedWeekdayMAEmployees.length === 0 || getIsoWeekNumber(date) % 2 !== 0) return 0;
    let count = 0;
    for (const emp of fixedWeekdayMAEmployees) {
      const code = shiftKey(roster?.rows?.[emp]?.[isoDate] ?? '');
      if (!LEAVE_PRESERVE_CODES.has(code)) count++;
    }
    return count;
  });

  const dayWeight = dateColumns.map(({ date, isoDate }) => {
    const dow = date.getDay();
    return dow === 0 || dow === 6 || ROMANIAN_HOLIDAYS.has(isoDate) ? 1.2 : 1;
  });

  // Rolling 3-month equity baseline (prior 2 months' Night and Weekend/Holiday shifts)
  const priorNightCounts = new Int32Array(R);
  const priorWeekendCounts = new Int32Array(R);
  if (roster?.rows && R > 0) {
    for (let mOffset = 1; mOffset <= 2; mOffset++) {
      const pDate = new Date(targetYear, targetMonth - mOffset, 1);
      const pCols = buildMonthDateColumns(pDate.getFullYear(), pDate.getMonth());
      for (let eIdx = 0; eIdx < R; eIdx++) {
        const empRow = roster.rows[rotatingEmployees[eIdx]];
        if (!empRow) continue;
        for (const { date, isoDate } of pCols) {
          const sh = shiftKey(empRow[isoDate] ?? 'OFF');
          if (sh === 'N') priorNightCounts[eIdx]++;
          if (sh === 'A' || sh === 'M' || sh === 'N') {
            const dow = date.getDay();
            if (dow === 0 || dow === 6 || ROMANIAN_HOLIDAYS.has(isoDate)) {
              priorWeekendCounts[eIdx]++;
            }
          }
        }
      }
    }
  }

  // Precompute rotating history data & lazy per-tier CSR DAGs for MILP + LNS polishing
  const empHistData = rotatingEmployees.map((emp) => {
    const rawHist = roster ? extractRawHistoryTail(roster, emp, targetYear, targetMonth, 14) : [];
    const activeBlockLen = getActiveTailBlock(rawHist).length;
    let adjLeaveBefore = false;
    if (activeBlockLen > 0) {
      let idx = rawHist.length - 1;
      while (idx >= 0 && rawHist[idx] !== 'OFF' && !DAG_LEAVE_CODES.has(rawHist[idx])) idx--;
      if (idx >= 0 && DAG_LEAVE_CODES.has(rawHist[idx])) adjLeaveBefore = true;
    }
    let restTailStart = rawHist.length;
    while (
      restTailStart > 0 &&
      (rawHist[restTailStart - 1] === 'OFF' || DAG_LEAVE_CODES.has(rawHist[restTailStart - 1]))
    ) {
      restTailStart--;
    }
    const histRestHasLeave = rawHist.slice(restTailStart).some((s) => DAG_LEAVE_CODES.has(s));
    const sanitizedHist = rawHist.map((s) => (DAG_LEAVE_CODES.has(s) ? 'OFF' : s));
    const empRow = roster?.rows?.[emp];
    const leaveCodes = dateColumns.map(({ isoDate }) => {
      const c = shiftKey(empRow?.[isoDate] ?? '');
      return LEAVE_PRESERVE_CODES.has(c) ? c : null;
    });
    const leaveMask = leaveCodes.map(Boolean);
    const hasEmpLeave = leaveMask.some(Boolean);
    return { rawHist, sanitizedHist, adjLeaveBefore, histRestHasLeave, leaveCodes, leaveMask, hasEmpLeave };
  });

  // Restrict Tier 5 emergency block starts to constrained windows (first 6 days or near team leaves)
  // so the Tier 5 MILP stays compact (~16k-20k vars instead of 54k) and solves in a few seconds.
  const emergencyDayMask: boolean[] = Array.from({ length: daysCount }, (_, d) => d <= 5);
  for (const eData of empHistData) {
    for (let d = 0; d < daysCount; d++) {
      if (eData.leaveMask[d]) {
        for (let k = Math.max(0, d - 4); k <= Math.min(daysCount - 1, d + 2); k++) {
          emergencyDayMask[k] = true;
        }
      }
    }
  }

  const dagsByTier: Partial<Record<ComplianceTier, EmpDag[]>> = {};
  const getDagsForTier = (tier: ComplianceTier): EmpDag[] => {
    if (!dagsByTier[tier]) {
      const cfg = getTierConfig(tier);
      const emRot = !!cfg.allowEmergencyRotation;
      const emMask = emRot ? emergencyDayMask : undefined;
      dagsByTier[tier] = empHistData.map(
        ({ rawHist, sanitizedHist, adjLeaveBefore, histRestHasLeave, leaveMask, hasEmpLeave }) =>
          hasEmpLeave
            ? buildLeaveAwareEmpDag(
                rawHist,
                daysCount,
                targetWorkingDays,
                cfg.minRest,
                cfg.maxShortBlock3PerEmp,
                cfg.maxRest4PerEmp,
                leaveMask,
                emRot,
                emMask
              )
            : buildStage3EmpDag(
                sanitizedHist,
                daysCount,
                targetWorkingDays,
                cfg.minRest,
                cfg.maxShortBlock3PerEmp,
                adjLeaveBefore,
                cfg.maxRest4PerEmp,
                histRestHasLeave,
                emRot,
                emMask
              )
      );
    }
    return dagsByTier[tier]!;
  };

  const csrBufs = createCsrDpBuffers(daysCount);
  const patternCache = new WeakMap<EmpDag, EnumeratedPattern[]>();

  const evaluate = (res: GeneratedScheduleResult): HardThinkingBest => {
    const hardViolationCount = res.validation.totalViolations;
    const compliant = !res.needsManualReview && hardViolationCount === 0;
    const tier: ComplianceTier = res.tier ?? 0;
    const relaxCount = res.relaxations?.length ?? 0;
    const short3Count = countRowsShort3Blocks(
      res.rows,
      rotatingEmployees,
      dateColumns,
      roster,
      targetYear,
      targetMonth
    );
    const rest4Count = countRowsRest4Blocks(
      res.rows,
      rotatingEmployees,
      dateColumns,
      roster,
      targetYear,
      targetMonth
    );
    const handoffSafe = checkMonthEndHandoffSafe(
      res.rows,
      rotatingEmployees,
      dateColumns,
      fixedWeekdayMAEmployees,
      targetYear,
      targetMonth
    );

    let minN = Infinity;
    let maxN = -Infinity;
    let minW = Infinity;
    let maxW = -Infinity;
    for (let eIdx = 0; eIdx < R; eIdx++) {
      const empRow = res.rows[rotatingEmployees[eIdx]] ?? {};
      let mN = priorNightCounts[eIdx];
      let mW = priorWeekendCounts[eIdx];
      for (let d = 0; d < daysCount; d++) {
        const sh = shiftKey(empRow[dateColumns[d].isoDate] ?? 'OFF');
        if (sh === 'N') mN++;
        if (dayWeight[d] > 1 && (sh === 'A' || sh === 'M' || sh === 'N')) mW++;
      }
      if (mN < minN) minN = mN;
      if (mN > maxN) maxN = mN;
      if (mW < minW) minW = mW;
      if (mW > maxW) maxW = mW;
    }
    const equitySpread = R > 0 ? (maxN - minN) * 2 + (maxW - minW) : 0;

    // Month-end state diversity (final 3 days): penalize synchronized shift clustering & short trailing partial blocks
    let monthEndSpread = 0;
    if (R > 0 && daysCount >= 3) {
      const targetPerShift = Math.ceil(R / 4);
      for (let d = daysCount - 3; d < daysCount; d++) {
        let cA = 0, cM = 0, cN = 0, cOff = 0;
        for (let eIdx = 0; eIdx < R; eIdx++) {
          const sh = shiftKey((res.rows[rotatingEmployees[eIdx]] ?? {})[dateColumns[d].isoDate] ?? 'OFF');
          if (sh === 'A') cA++;
          else if (sh === 'M') cM++;
          else if (sh === 'N') cN++;
          else cOff++;
        }
        monthEndSpread +=
          Math.max(0, cA - targetPerShift) ** 2 +
          Math.max(0, cM - targetPerShift) ** 2 +
          Math.max(0, cN - targetPerShift) ** 2 +
          Math.max(0, cOff - targetPerShift) ** 2;
      }
      for (let eIdx = 0; eIdx < R; eIdx++) {
        const empRow = res.rows[rotatingEmployees[eIdx]] ?? {};
        const lastSh = shiftKey(empRow[dateColumns[daysCount - 1].isoDate] ?? 'OFF');
        if (lastSh === 'A' || lastSh === 'M' || lastSh === 'N') {
          let tailLen = 0;
          for (let d = daysCount - 1; d >= 0; d--) {
            if (shiftKey(empRow[dateColumns[d].isoDate] ?? 'OFF') === lastSh) tailLen++;
            else break;
          }
          if (tailLen <= 2) monthEndSpread += 2;
        }
      }
    }

    return {
      result: res,
      compliant,
      hardViolationCount,
      tier,
      handoffSafe,
      relaxCount,
      short3Count,
      rest4Count,
      equitySpread,
      monthEndSpread
    };
  };

  const buildRowsFromPaths = (paths: number[][]): Record<string, Record<string, string>> => {
    const candidateRows: Record<string, Record<string, string>> = {};
    for (const emp of allEmployees) {
      candidateRows[emp] = {};
      if (excludedSet.has(emp)) {
        for (const { isoDate } of dateColumns) candidateRows[emp][isoDate] = 'OFF';
      }
    }
    for (const emp of fixedMidEmployees) {
      for (const { date, isoDate } of dateColumns) {
        const lv = shiftKey(roster?.rows?.[emp]?.[isoDate] ?? '');
        if (LEAVE_PRESERVE_CODES.has(lv)) {
          candidateRows[emp][isoDate] = lv;
        } else {
          candidateRows[emp][isoDate] = isFixedStaffOffDate(date, isoDate) ? 'OFF' : 'MID';
        }
      }
    }
    for (const emp of fixedWeekdayMAEmployees) {
      for (const { date, isoDate } of dateColumns) {
        const lv = shiftKey(roster?.rows?.[emp]?.[isoDate] ?? '');
        if (LEAVE_PRESERVE_CODES.has(lv)) {
          candidateRows[emp][isoDate] = lv;
        } else {
          candidateRows[emp][isoDate] = isFixedStaffOffDate(date, isoDate)
            ? 'OFF'
            : getIsoWeekNumber(date) % 2 === 1
              ? 'M'
              : 'A';
        }
      }
    }
    for (let eIdx = 0; eIdx < R; eIdx++) {
      const emp = rotatingEmployees[eIdx];
      const path = paths[eIdx];
      const lvCodes = empHistData[eIdx].leaveCodes;
      for (let d = 0; d < daysCount; d++) {
        candidateRows[emp][dateColumns[d].isoDate] = lvCodes[d] ?? ACT_SHIFT[path[d]];
      }
    }
    return candidateRows;
  };

  const addPathToCov = (
    path: number[],
    delta: number,
    curM: Int32Array,
    curA: Int32Array,
    curN: Int32Array
  ): void => {
    for (let d = 0; d < daysCount; d++) {
      const act = path[d];
      if (act === 0) curA[d] += delta;
      else if (act === 1) curM[d] += delta;
      else if (act === 2) curN[d] += delta;
    }
  };

  const runTargetedLns = (
    currentBest: HardThinkingBest,
    iterSeed: number
  ): HardThinkingBest | null => {
    if (hasPrePlannedLeaves || R < 4) return null;

    let rngState = (iterSeed ^ 0x9e3779b9) >>> 0;
    const rand = (): number => {
      rngState = (rngState * 1664525 + 1013904223) >>> 0;
      return rngState / 4294967296;
    };

    let localBest = currentBest;
    const tiersToTry: ComplianceTier[] =
      currentBest.compliant && currentBest.tier > 0
        ? [(currentBest.tier - 1) as ComplianceTier, currentBest.tier]
        : [currentBest.tier];

    for (const targetTier of tiersToTry) {
      const dags = getDagsForTier(targetTier);
      const dags0 = getDagsForTier(0);
      if (dags.some((g) => !g.feasible)) continue;

      const allowN3 = targetTier >= 2;
      const allowGap = targetTier >= 3;

      const paths = rotatingEmployees.map((emp) =>
        dateColumns.map(({ isoDate }) => shToIdx(shiftKey(localBest.result.rows[emp]?.[isoDate] ?? 'OFF')))
      );
      const curM = new Int32Array(daysCount);
      const curA = new Int32Array(daysCount);
      const curN = new Int32Array(daysCount);
      for (let eIdx = 0; eIdx < R; eIdx++) addPathToCov(paths[eIdx], 1, curM, curA, curN);

      const curShort3 = new Int32Array(R);
      const curRest4 = new Int32Array(R);
      for (let eIdx = 0; eIdx < R; eIdx++) {
        curShort3[eIdx] = calcCsrPathShort3Count(dags[eIdx], paths[eIdx], daysCount);
        curRest4[eIdx] = calcCsrPathRest4Count(dags[eIdx], paths[eIdx], daysCount);
      }

      let workingEval = localBest;
      const maxRounds = 48;
      for (let round = 0; round < maxRounds; round++) {
        const short3Emps: number[] = [];
        const problemEmps: number[] = [];
        const badDays = new Set<number>();
        for (let d = 0; d < daysCount; d++) {
          const totA = curA[d] + fixedAfternoonCoverage[d];
          if (curN[d] > 2 || curN[d] < 2 || curM[d] < 1 || totA < 2) badDays.add(d);
        }
        for (let eIdx = 0; eIdx < R; eIdx++) {
          if (curShort3[eIdx] > 0) short3Emps.push(eIdx);
          if (curShort3[eIdx] > 0 || curRest4[eIdx] > 0) {
            problemEmps.push(eIdx);
            continue;
          }
          for (const d of badDays) {
            if (paths[eIdx][d] !== 3) {
              problemEmps.push(eIdx);
              break;
            }
          }
        }

        // Larger neighborhoods (4-6 employees) so multi-employee shift chains can trade blocks
        const chosen = new Set<number>();
        const groupSize = Math.min(R, 4 + (round % 3));
        let forcedZeroShort3Emp = -1;
        if (short3Emps.length > 0 && round % 3 !== 2) {
          forcedZeroShort3Emp = short3Emps[Math.floor(rand() * short3Emps.length)];
          chosen.add(forcedZeroShort3Emp);
        } else if (problemEmps.length > 0) {
          chosen.add(problemEmps[Math.floor(rand() * problemEmps.length)]);
        }

        let guard = 0;
        while (chosen.size < groupSize && guard < 40) {
          guard++;
          if (chosen.size < 2 && problemEmps.length > 1 && rand() < 0.45) {
            chosen.add(problemEmps[Math.floor(rand() * problemEmps.length)]);
          } else {
            chosen.add(Math.floor(rand() * R));
          }
        }
        const group = Array.from(chosen);
        for (let i = group.length - 1; i > 0; i--) {
          const j = Math.floor(rand() * (i + 1));
          const t = group[i];
          group[i] = group[j];
          group[j] = t;
        }

        const savedPaths = group.map((eIdx) => paths[eIdx]);
        for (const eIdx of group) addPathToCov(paths[eIdx], -1, curM, curA, curN);

        const noiseAmp = round < 6 ? 0 : 8 + rand() * 45;
        const edgeScale = 25;
        const softScale = 15;
        const localWeights = new Float64Array(daysCount).fill(1);
        let covFeasible = false;

        for (let sweep = 0; sweep < 3; sweep++) {
          for (const eIdx of group) {
            if (sweep > 0) addPathToCov(paths[eIdx], -1, curM, curA, curN);
            for (let d = 0; d < daysCount; d++) {
              const base = d * 4;
              const m0 = curM[d];
              const a0 = curA[d] + fixedAfternoonCoverage[d];
              const n0 = curN[d];
              const dw = dayWeight[d] * localWeights[d];
              csrBufs.dayCost[base + 0] =
                fastTierCovPenalty(m0, a0 + 1, n0, dw, allowN3, allowGap) + rand() * noiseAmp;
              csrBufs.dayCost[base + 1] =
                fastTierCovPenalty(m0 + 1, a0, n0, dw, allowN3, allowGap) + rand() * noiseAmp;
              csrBufs.dayCost[base + 2] =
                fastTierCovPenalty(m0, a0, n0 + 1, dw, allowN3, allowGap) + rand() * noiseAmp;
              csrBufs.dayCost[base + 3] =
                fastTierCovPenalty(m0, a0, n0, dw, allowN3, allowGap) + rand() * noiseAmp;
            }
            const useDag =
              eIdx === forcedZeroShort3Emp && dags0[eIdx].feasible ? dags0[eIdx] : dags[eIdx];
            paths[eIdx] = solveCsrDagPath(useDag, csrBufs, daysCount, edgeScale, softScale);
            addPathToCov(paths[eIdx], 1, curM, curA, curN);
          }

          covFeasible = true;
          for (let d = 0; d < daysCount; d++) {
            if (!isCoverageFeasibleForTier(curM[d], curA[d] + fixedAfternoonCoverage[d], curN[d], targetTier)) {
              covFeasible = false;
              localWeights[d] = Math.min(8, localWeights[d] * 1.8);
            }
          }
          if (covFeasible) break;
        }

        if (covFeasible) {
          const candidateRows = buildRowsFromPaths(paths);
          const candRelax: RelaxationRecord[] = [];
          const validation = validateScheduleCompliance(
            candidateRows,
            dateColumns,
            roster,
            targetYear,
            targetMonth,
            targetWorkingDays,
            excludedEmployees,
            { tier: targetTier, relaxations: candRelax }
          );
          if (validation.isFullyCompliant) {
            const candResult: GeneratedScheduleResult = {
              month: targetMonth,
              year: targetYear,
              daysCount,
              targetWorkingDays,
              dateColumns,
              rows: candidateRows,
              validation,
              seed: localBest.result.seed,
              excludedEmployees: [...excludedEmployees],
              tier: targetTier,
              relaxations: candRelax,
              needsManualReview: false
            };
            const candEval = evaluate(candResult);
            const strictImp = isBetterHardThinking(candEval, localBest);
            const isPlateauMove =
              candEval.compliant &&
              candEval.tier === workingEval.tier &&
              candEval.relaxCount === workingEval.relaxCount &&
              candEval.short3Count <= workingEval.short3Count &&
              candEval.rest4Count <= workingEval.rest4Count &&
              rand() < 0.4;
            if (strictImp || isPlateauMove) {
              if (strictImp) localBest = candEval;
              workingEval = candEval;
              for (const eIdx of group) {
                curShort3[eIdx] = calcCsrPathShort3Count(dags[eIdx], paths[eIdx], daysCount);
                curRest4[eIdx] = calcCsrPathRest4Count(dags[eIdx], paths[eIdx], daysCount);
              }
              continue;
            }
          }
        }

        // Revert group if not improved
        for (const eIdx of group) addPathToCov(paths[eIdx], -1, curM, curA, curN);
        for (let gi = 0; gi < group.length; gi++) {
          const eIdx = group[gi];
          paths[eIdx] = savedPaths[gi];
          addPathToCov(paths[eIdx], 1, curM, curA, curN);
        }
      }

      // Exact Branch-and-Bound pass on up to 6 employees (prioritizing SHORT_BLOCK_3 & rest4 holders)
      if (localBest.compliant && (localBest.relaxCount > 0 || localBest.rest4Count > 0)) {
        const exactPaths = rotatingEmployees.map((emp) =>
          dateColumns.map(({ isoDate }) => shToIdx(shiftKey(localBest.result.rows[emp]?.[isoDate] ?? 'OFF')))
        );
        const exShort3 = exactPaths.map((p, i) => calcCsrPathShort3Count(dags[i], p, daysCount));
        const exRest4 = exactPaths.map((p, i) => calcCsrPathRest4Count(dags[i], p, daysCount));
        const rankedEmps = Array.from({ length: R }, (_, i) => i).sort(
          (a, b) => exShort3[b] - exShort3[a] || exRest4[b] - exRest4[a] || rand() - 0.5
        );
        const exactGroup = rankedEmps.slice(0, Math.min(R, 6));
        const fixedM = new Int32Array(daysCount);
        const fixedA = new Int32Array(daysCount);
        const fixedN = new Int32Array(daysCount);
        for (let d = 0; d < daysCount; d++) fixedA[d] = fixedAfternoonCoverage[d];
        const exactSet = new Set(exactGroup);
        for (let eIdx = 0; eIdx < R; eIdx++) {
          if (!exactSet.has(eIdx)) addPathToCov(exactPaths[eIdx], 1, fixedM, fixedA, fixedN);
        }

        const groupS3 = exactGroup.reduce((s, i) => s + exShort3[i], 0);
        const groupR4 = exactGroup.reduce((s, i) => s + exRest4[i], 0);
        let groupExtra = 0;
        for (let d = 0; d < daysCount; d++) {
          let m = fixedM[d], a = fixedA[d], n = fixedN[d];
          for (const eIdx of exactGroup) {
            const act = exactPaths[eIdx][d];
            if (act === 0) a++;
            else if (act === 1) m++;
            else if (act === 2) n++;
          }
          if (n === 3) groupExtra++;
          if (m < 1) groupExtra++;
          if (a < 2) groupExtra++;
        }

        const exactRes = solveExactSubproblem({
          dags,
          group: exactGroup,
          fixedM,
          fixedA,
          fixedN,
          daysCount,
          targetTier,
          bestShort3: groupS3,
          bestRest4: groupR4,
          bestExtraRelax: groupExtra,
          timeBudgetMs: 180,
          patternCache
        });

        if (exactRes) {
          for (let gi = 0; gi < exactGroup.length; gi++) {
            exactPaths[exactGroup[gi]] = exactRes.paths[gi];
          }
          const candidateRows = buildRowsFromPaths(exactPaths);
          const candRelax: RelaxationRecord[] = [];
          const validation = validateScheduleCompliance(
            candidateRows,
            dateColumns,
            roster,
            targetYear,
            targetMonth,
            targetWorkingDays,
            excludedEmployees,
            { tier: targetTier, relaxations: candRelax }
          );
          if (validation.isFullyCompliant) {
            const candEval = evaluate({
              month: targetMonth,
              year: targetYear,
              daysCount,
              targetWorkingDays,
              dateColumns,
              rows: candidateRows,
              validation,
              seed: localBest.result.seed,
              excludedEmployees: [...excludedEmployees],
              tier: targetTier,
              relaxations: candRelax,
              needsManualReview: false
            });
            if (isBetterHardThinking(candEval, localBest)) {
              localBest = candEval;
            }
          }
        }
      }
    }

    return localBest !== currentBest ? localBest : null;
  };

  let best: HardThinkingBest | null = null;

  return {
    seedBest(existing: GeneratedScheduleResult): void {
      if (existing.year !== targetYear || existing.month !== targetMonth) return;
      const cand = evaluate(existing);
      if (!best || isBetterHardThinking(cand, best)) {
        best = cand;
      }
    },

    getBest(): HardThinkingBest | null {
      return best;
    },

    runExactMilp(signal: AbortSignal, opts?: ExactMilpOptions): Promise<ExactMilpResult> {
      const cfg1 = getTierConfig(1);
      const minPriorN = R > 0 ? Math.min(...Array.from(priorNightCounts)) : 0;
      const minPriorW = R > 0 ? Math.min(...Array.from(priorWeekendCounts)) : 0;

      return runExactMilpStep(
        {
          daysCount,
          rotCount: R,
          hasPrePlannedLeaves,
          maxShort3PerEmp: cfg1.maxShortBlock3PerEmp,
          maxRest4PerEmp: cfg1.maxRest4PerEmp,
          getDags: () => getDagsForTier(1),
          getEmergencyDags: () => getDagsForTier(5),
          fixedA: fixedAfternoonCoverage,
          extraEdgeCost: (emp, day, act) => {
            let c = 0;
            if (act === 2) c += (priorNightCounts[emp] - minPriorN) * 2;
            if (dayWeight[day] > 1 && act !== 3) c += priorWeekendCounts[emp] - minPriorW;
            return c;
          },
          evaluatePaths: (paths, usedEmergency) => {
            const evalTierCap: ComplianceTier = usedEmergency ? 5 : 3;
            const rows = buildRowsFromPaths(paths);
            const rel: RelaxationRecord[] = [];
            const rep = validateScheduleCompliance(
              rows,
              dateColumns,
              roster,
              targetYear,
              targetMonth,
              targetWorkingDays,
              excludedEmployees,
              { tier: evalTierCap, relaxations: rel }
            );
            if (!rep.isFullyCompliant) return null;
            const tier = rel.reduce((mx, r) => Math.max(mx, r.tier), 0) as ComplianceTier;
            let finalRel = rel;
            let finalRep = rep;
            if (tier < evalTierCap) {
              const rel2: RelaxationRecord[] = [];
              const rep2 = validateScheduleCompliance(
                rows,
                dateColumns,
                roster,
                targetYear,
                targetMonth,
                targetWorkingDays,
                excludedEmployees,
                { tier, relaxations: rel2 }
              );
              if (rep2.isFullyCompliant) {
                finalRel = rel2;
                finalRep = rep2;
              }
            }
            return evaluate({
              month: targetMonth,
              year: targetYear,
              daysCount,
              targetWorkingDays,
              dateColumns,
              rows,
              validation: finalRep,
              seed: baseSeed,
              excludedEmployees: [...excludedEmployees],
              tier,
              relaxations: finalRel,
              needsManualReview: false
            });
          },
          getBest: () => best,
          setBest: (b) => {
            best = b;
          },
          isBetter: isBetterForMode
        },
        signal,
        opts
      );
    },

    runIteration(iterIndex: number): HardThinkingStepResult {
      const startMs = performance.now();
      if (best && isOptimalResult(best)) {
        return {
          iteration: iterIndex,
          improved: false,
          isProvenOptimal: true,
          best,
          elapsedMs: performance.now() - startMs
        };
      }

      const iterSeed = ((baseSeed + iterIndex * 7919) % 900000) + 1000;
      const maxTier: ComplianceTier = best && best.compliant ? best.tier : 5;
      const deeperBudgetMs = best && best.compliant && best.tier === 0 ? 1800 : 3000;

      const res = generateBalancedSchedule(roster, targetYear, targetMonth, {
        ...options,
        seed: iterSeed,
        targetWorkingDays,
        maxTier,
        allowEmergencyTier: true,
        timeBudgetMs: deeperBudgetMs
      });

      const cand = evaluate(res);
      let improved = false;
      if (!best || isBetterHardThinking(cand, best)) {
        best = cand;
        improved = true;
      }

      // Run targeted Destroy-and-Repair (LNS) on the best schedule so far to actively
      // eliminate relaxations / 4d rests or break into a stricter tier
      if (best && !isOptimalResult(best)) {
        const polished = runTargetedLns(best, iterSeed + 104729);
        if (polished && isBetterHardThinking(polished, best)) {
          best = polished;
          improved = true;
        }
      }

      return {
        iteration: iterIndex,
        improved,
        isProvenOptimal: best !== null && isOptimalResult(best),
        best,
        elapsedMs: performance.now() - startMs
      };
    }
  };
}
