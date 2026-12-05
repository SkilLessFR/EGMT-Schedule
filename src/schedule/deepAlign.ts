import type {
  RosterData,
  ComplianceTier,
  RelaxationRecord,
  ScheduleBuilderOptions,
  ScheduleValidationReport,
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
import {
  canDoShift,
  buildDagDayActMasks,
  isDagPathValid,
  solveDagExtremeCount
} from './dagUtils';
import { validateScheduleCompliance } from './validator';
import { generateBalancedSchedule } from './generator';
import {
  getTierConfig,
  isCoverageFeasibleForTier,
  canSatisfyDailyCapacityForTier
} from '../relaxation';
import {
  ACT_SHIFT,
  buildStage3EmpDag,
  createCsrDpBuffers,
  solveCsrDagPath,
  calcCsrPathEdgePen,
  calcCsrPathRest4Count,
  countRowsShort3Blocks,
  fastTierCovPenalty,
  checkMonthEndHandoffSafe,
  type EmpDag
} from './stage3Dag';

export interface DeepAlignmentBest {
  result: GeneratedScheduleResult;
  matches: number;
  relaxCount: number;
  short3Count: number;
  tier: ComplianceTier;
  handoffSafe: boolean;
}

export interface DeepAlignmentStepResult {
  iteration: number;
  targetTier: ComplianceTier;
  improved: boolean;
  isProvenOptimal: boolean;
  best: DeepAlignmentBest | null;
  ceiling: number | null;
  elapsedMs: number;
}

export interface DeepAlignmentSession {
  ceiling: number | null;
  seedBest(existing: GeneratedScheduleResult): void;
  getBest(): DeepAlignmentBest | null;
  runIteration(iterIndex: number, totalIterations: number): DeepAlignmentStepResult;
}

const ALL_TIERS: readonly ComplianceTier[] = [0, 1, 2, 3];

export function createDeepAlignmentSession(
  roster: RosterData | null,
  targetYear: number,
  targetMonth: number,
  options: ScheduleBuilderOptions = {}
): DeepAlignmentSession {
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

  const fixedAfternoonCoverage = dateColumns.map(({ date, isoDate }) => {
    const dow = date.getDay();
    const isOff =
      dow === 0 || dow === 6 || ROMANIAN_HOLIDAYS.has(isoDate) || FIXED_STAFF_EXEMPT_OFF_DATES.has(isoDate);
    if (isOff || fixedWeekdayMAEmployees.length === 0) return 0;
    return getIsoWeekNumber(date) % 2 === 0 ? fixedWeekdayMAEmployees.length : 0;
  });

  const LEAVE_PRESERVE_CODES = new Set(['H8', 'ABS', 'CM', 'HUP', 'AD']);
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

  const prefSpec = options.preferredEmployeeSchedule;
  const prefEmpName = prefSpec?.employee ?? '';
  const prefEmpIdx = prefEmpName ? rotatingEmployees.indexOf(prefEmpName) : -1;
  const prefDayArr: string[] =
    prefEmpIdx !== -1
      ? dateColumns.map(({ isoDate }) => (prefSpec?.shifts?.[isoDate] ?? '').trim().toUpperCase())
      : [];
  const prefDayBonus = new Float64Array(daysCount * 4);
  if (prefEmpIdx !== -1) {
    for (let d = 0; d < daysCount; d++) {
      const p = prefDayArr[d];
      const base = d * 4;
      if (p === 'A') {
        prefDayBonus[base + 0] = -500;
        prefDayBonus[base + 1] = 90;
        prefDayBonus[base + 2] = 90;
        prefDayBonus[base + 3] = 90;
      } else if (p === 'M') {
        prefDayBonus[base + 0] = 90;
        prefDayBonus[base + 1] = -500;
        prefDayBonus[base + 2] = 90;
        prefDayBonus[base + 3] = 90;
      } else if (p === 'N') {
        prefDayBonus[base + 0] = 100;
        prefDayBonus[base + 1] = 100;
        prefDayBonus[base + 2] = -550;
        prefDayBonus[base + 3] = 100;
      } else if (p === 'OFF') {
        prefDayBonus[base + 0] = 100;
        prefDayBonus[base + 1] = 100;
        prefDayBonus[base + 2] = 100;
        prefDayBonus[base + 3] = -550;
      }
    }
  }

  const countMatchedDays = (rows: Record<string, Record<string, string>>): number => {
    if (prefEmpIdx === -1) return 0;
    const empRow = rows[prefEmpName];
    if (!empRow) return 0;
    let matched = 0;
    for (let d = 0; d < daysCount; d++) {
      const want = prefDayArr[d];
      if (!want) continue;
      if ((empRow[dateColumns[d].isoDate] ?? 'OFF').trim().toUpperCase() === want) matched++;
    }
    return matched;
  };

  const countPathMatches = (path: number[]): number => {
    if (prefEmpIdx === -1) return 0;
    let m = 0;
    for (let d = 0; d < daysCount; d++) {
      const want = prefDayArr[d];
      if (want && ACT_SHIFT[path[d]] === want) m++;
    }
    return m;
  };

  const evalPathPrefBonus = (path: number[]): number => {
    if (prefEmpIdx === -1) return 0;
    let sum = 0;
    for (let d = 0; d < daysCount; d++) sum += prefDayBonus[d * 4 + path[d]];
    return sum;
  };

  const isBetterCandidate = (a: DeepAlignmentBest, b: DeepAlignmentBest | null): boolean => {
    if (!b) return true;
    if (a.matches !== b.matches) return a.matches > b.matches;
    if (a.relaxCount !== b.relaxCount) return a.relaxCount < b.relaxCount;
    if (a.tier !== b.tier) return a.tier < b.tier;
    if (a.handoffSafe !== b.handoffSafe) return a.handoffSafe;
    return a.short3Count < b.short3Count;
  };

  const canUseFastEngine =
    !hasPrePlannedLeaves && prefEmpIdx !== -1 && R > 0 && targetWorkingDays > 0 && targetWorkingDays <= daysCount;

  const csrBufs = createCsrDpBuffers(daysCount);
  const dayCost = csrBufs.dayCost;
  const dayWeights = new Float64Array(daysCount);
  const noise = new Float64Array(daysCount * 4);
  const empPool = Array.from({ length: R }, (_, i) => i);

  interface TopPrefPath {
    path: number[];
    matches: number;
    edgePen: number;
    rest4: number;
  }

  const dagsByTier: Partial<Record<ComplianceTier, EmpDag[]>> = { 0: [], 1: [], 2: [], 3: [] };
  const dayActMasksByTier: Partial<Record<ComplianceTier, Uint8Array[]>> = { 0: [], 1: [], 2: [], 3: [] };
  const hasCapacityByTier: Partial<Record<ComplianceTier, boolean>> = { 0: false, 1: false, 2: false, 3: false };
  const tierDagMaxMatches: Partial<Record<ComplianceTier, number>> = { 0: 0, 1: 0, 2: 0, 3: 0 };
  const topStoianPathsByTier: Partial<Record<ComplianceTier, TopPrefPath[]>> = { 0: [], 1: [], 2: [], 3: [] };

  let rngState = (baseSeed ^ 0x9e3779b9) >>> 0;
  const nextRand = (): number => {
    rngState = (rngState + 0x6d2b79f5) >>> 0;
    let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const shufflePool = (arr: number[]): void => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(nextRand() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
  };

  const solveIdealPref = (dag: EmpDag, prefNoise: Float64Array | null = null): number[] => {
    for (let d = 0; d < daysCount; d++) {
      const want = prefDayArr[d];
      const base = d * 4;
      for (let a = 0; a < 4; a++) {
        dayCost[base + a] =
          (want && ACT_SHIFT[a] === want ? -1000 : 0) + (prefNoise ? prefNoise[base + a] : 0);
      }
    }
    return solveCsrDagPath(dag, csrBufs, daysCount, 0.05, 0.05);
  };

  const checkCapacityForTier = (dags: EmpDag[], masks: Uint8Array[], tier: ComplianceTier): boolean => {
    const availM = new Int32Array(daysCount);
    const availTotalA = new Int32Array(daysCount);
    const availN = new Int32Array(daysCount);
    for (let d = 0; d < daysCount; d++) {
      let mCnt = 0;
      let aCnt = fixedAfternoonCoverage[d];
      let nCnt = 0;
      for (let i = 0; i < masks.length; i++) {
        const mk = masks[i][d];
        if (mk & 1) aCnt++;
        if (mk & 2) mCnt++;
        if (mk & 4) nCnt++;
      }
      availM[d] = mCnt;
      availTotalA[d] = aCnt;
      availN[d] = nCnt;
    }
    let sumMinA = 0,
      sumMaxA = 0,
      sumMinM = 0,
      sumMaxM = 0,
      sumMinN = 0,
      sumMaxN = 0;
    for (let i = 0; i < dags.length; i++) {
      sumMinA += solveDagExtremeCount(dags[i], daysCount, 0, 1);
      sumMaxA += solveDagExtremeCount(dags[i], daysCount, 0, -1);
      sumMinM += solveDagExtremeCount(dags[i], daysCount, 1, 1);
      sumMaxM += solveDagExtremeCount(dags[i], daysCount, 1, -1);
      sumMinN += solveDagExtremeCount(dags[i], daysCount, 2, 1);
      sumMaxN += solveDagExtremeCount(dags[i], daysCount, 2, -1);
    }
    return canSatisfyDailyCapacityForTier({
      tier,
      daysCount,
      totalRotSlots: dags.length * targetWorkingDays,
      availM,
      availTotalA,
      availN,
      fixedMaxA: fixedAfternoonCoverage,
      sumMinRotA: sumMinA,
      sumMaxRotA: sumMaxA,
      sumMinM,
      sumMaxM,
      sumMinN,
      sumMaxN
    });
  };

  let ceiling: number | null = null;
  if (canUseFastEngine) {
    const empHistData = rotatingEmployees.map((emp) => {
      const rawHist = extractRawHistoryTail(roster, emp, targetYear, targetMonth, 6);
      const sanitizedHist = rawHist.map((s) =>
        s === 'HUP' || s === 'H8' || s === 'ABS' || s === 'AD' || s === 'CM' ? 'OFF' : s
      );
      const activeTailWork = getActiveTailBlock(sanitizedHist);
      const idxBefore = rawHist.length - 1 - activeTailWork.length;
      const adjLeaveBefore = idxBefore >= 0 && DAG_LEAVE_CODES.has(rawHist[idxBefore]);
      let restTailStart = rawHist.length;
      while (restTailStart > 0 && !['A', 'M', 'N', 'MID'].includes(sanitizedHist[restTailStart - 1])) {
        restTailStart--;
      }
      const histRestHasLeave = rawHist.slice(restTailStart).some((s) => DAG_LEAVE_CODES.has(s));
      return { sanitizedHist, adjLeaveBefore, histRestHasLeave };
    });

    for (const tier of ALL_TIERS) {
      const cfg = getTierConfig(tier);
      const dags = empHistData.map(({ sanitizedHist, adjLeaveBefore, histRestHasLeave }) =>
        buildStage3EmpDag(
          sanitizedHist,
          daysCount,
          targetWorkingDays,
          cfg.minRest,
          cfg.maxShortBlock3PerEmp,
          adjLeaveBefore,
          cfg.maxRest4PerEmp,
          histRestHasLeave
        )
      );
      dagsByTier[tier] = dags;
      if (dags.some((g) => !g.feasible)) {
        hasCapacityByTier[tier] = false;
        continue;
      }
      const masks = buildDagDayActMasks(dags, daysCount);
      dayActMasksByTier[tier] = masks;
      hasCapacityByTier[tier] = checkCapacityForTier(dags, masks, tier);

      const stoianDag = dags[prefEmpIdx];
      const poolMap = new Map<string, TopPrefPath>();
      const pushPath = (p: number[]) => {
        const key = p.join(',');
        if (!poolMap.has(key)) {
          poolMap.set(key, {
            path: p,
            matches: countPathMatches(p),
            edgePen: calcCsrPathEdgePen(stoianDag, p, daysCount),
            rest4: calcCsrPathRest4Count(stoianDag, p, daysCount)
          });
        }
      };

      pushPath(solveIdealPref(stoianDag, null));
      for (let sample = 0; sample < 24; sample++) {
        const amp = 40 + (sample / 23) * 460;
        for (let k = 0; k < noise.length; k++) noise[k] = nextRand() * amp;
        pushPath(solveIdealPref(stoianDag, noise));
      }

      const sortedPool = Array.from(poolMap.values()).sort((a, b) => {
        if (b.matches !== a.matches) return b.matches - a.matches;
        if (a.edgePen !== b.edgePen) return a.edgePen - b.edgePen;
        return a.rest4 - b.rest4;
      });
      topStoianPathsByTier[tier] = sortedPool.slice(0, 16);
      tierDagMaxMatches[tier] = sortedPool[0]?.matches ?? 0;
    }

    const capCeilings = ALL_TIERS.filter((t) => hasCapacityByTier[t]).map((t) => tierDagMaxMatches[t]);
    ceiling =
      capCeilings.length > 0
        ? Math.max(...capCeilings)
        : Math.max(tierDagMaxMatches[0], tierDagMaxMatches[1], tierDagMaxMatches[2], tierDagMaxMatches[3]);
  }

  let best: DeepAlignmentBest | null = null;
  const bestPathsByTier: Partial<
    Record<ComplianceTier, { paths: number[][]; matches: number; relaxCount: number; short3Count: number; handoffSafe: boolean }>
  > = {};
  let tier2Trials = 0;

  const addPath = (path: number[], sign: number, mArr: Int32Array, aArr: Int32Array, nArr: Int32Array) => {
    for (let d = 0; d < daysCount; d++) {
      const act = path[d];
      if (act === 0) aArr[d] += sign;
      else if (act === 1) mArr[d] += sign;
      else if (act === 2) nArr[d] += sign;
    }
  };

  const evalCovWeighted = (
    mArr: Int32Array,
    aArr: Int32Array,
    nArr: Int32Array,
    dwArr: Float64Array | null,
    tier: ComplianceTier
  ) => {
    const cfg = getTierConfig(tier);
    const allowN3 = cfg.allowNightOver2;
    const allowGap = cfg.allowCoverageGapMA;
    let hard = 0;
    let total = 0;
    let weightedTotal = 0;
    for (let d = 0; d < daysCount; d++) {
      const m = mArr[d];
      const a = aArr[d] + fixedAfternoonCoverage[d];
      const n = nArr[d];
      if (!isCoverageFeasibleForTier(m, a, n, tier)) hard++;
      const baseP = fastTierCovPenalty(m, a, n, 1, allowN3, allowGap);
      total += baseP;
      weightedTotal += dwArr ? fastTierCovPenalty(m, a, n, dwArr[d], allowN3, allowGap) : baseP;
    }
    return { hard, total, weightedTotal };
  };

  const solveEmpBestPath = (
    dag: EmpDag,
    otherM: Int32Array,
    otherA: Int32Array,
    otherN: Int32Array,
    dwArr: Float64Array | null,
    noiseArr: Float64Array | null,
    tier: ComplianceTier,
    empIdx: number,
    preferMinRelax: boolean = false
  ): number[] => {
    const usePref = empIdx === prefEmpIdx;
    const cfg = getTierConfig(tier);
    const allowN3 = cfg.allowNightOver2;
    const allowGap = cfg.allowCoverageGapMA;
    for (let d = 0; d < daysCount; d++) {
      const m0 = otherM[d];
      const a0 = otherA[d] + fixedAfternoonCoverage[d];
      const n0 = otherN[d];
      const dw = dwArr ? dwArr[d] : 1;
      const base = d * 4;
      const rGapA = preferMinRelax && tier === 3 && (m0 === 0 || a0 + 1 < 2) ? 900 : 0;
      const rGapM = preferMinRelax && tier === 3 && a0 < 2 ? 900 : 0;
      const rGapN =
        (preferMinRelax && tier >= 2 && n0 + 1 >= 3 ? 650 : 0) +
        (preferMinRelax && tier === 3 && (m0 === 0 || a0 < 2) ? 900 : 0);
      const rGapOff = preferMinRelax && tier === 3 && (m0 === 0 || a0 < 2) ? 900 : 0;
      dayCost[base + 0] =
        fastTierCovPenalty(m0, a0 + 1, n0, dw, allowN3, allowGap) +
        (noiseArr ? noiseArr[base + 0] : 0) +
        (usePref ? prefDayBonus[base + 0] : 0) +
        rGapA;
      dayCost[base + 1] =
        fastTierCovPenalty(m0 + 1, a0, n0, dw, allowN3, allowGap) +
        (noiseArr ? noiseArr[base + 1] : 0) +
        (usePref ? prefDayBonus[base + 1] : 0) +
        rGapM;
      dayCost[base + 2] =
        fastTierCovPenalty(m0, a0, n0 + 1, dw, allowN3, allowGap) +
        (noiseArr ? noiseArr[base + 2] : 0) +
        (usePref ? prefDayBonus[base + 2] : 0) +
        rGapN;
      dayCost[base + 3] =
        fastTierCovPenalty(m0, a0, n0, dw, allowN3, allowGap) +
        (noiseArr ? noiseArr[base + 3] : 0) +
        (usePref ? prefDayBonus[base + 3] : 0) +
        rGapOff;
    }
    const edgeScale = preferMinRelax ? 6 : 4;
    return solveCsrDagPath(dag, csrBufs, daysCount, edgeScale, 1);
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
        candidateRows[emp][isoDate] = isFixedStaffOffDate(date, isoDate) ? 'OFF' : 'MID';
      }
    }
    for (const emp of fixedWeekdayMAEmployees) {
      for (const { date, isoDate } of dateColumns) {
        candidateRows[emp][isoDate] = isFixedStaffOffDate(date, isoDate)
          ? 'OFF'
          : getIsoWeekNumber(date) % 2 === 1
            ? 'M'
            : 'A';
      }
    }
    for (let eIdx = 0; eIdx < R; eIdx++) {
      const emp = rotatingEmployees[eIdx];
      const path = paths[eIdx];
      for (let d = 0; d < daysCount; d++) {
        candidateRows[emp][dateColumns[d].isoDate] = ACT_SHIFT[path[d]];
      }
    }
    return candidateRows;
  };

  const evaluateAndPromote = (
    paths: number[][],
    targetTier: ComplianceTier,
    iterSeed: number,
    iterStartMs: number
  ): DeepAlignmentBest | null => {
    const candidateRows = buildRowsFromPaths(paths);
    const candRelax: RelaxationRecord[] = [];
    const report = validateScheduleCompliance(
      candidateRows,
      dateColumns,
      roster,
      targetYear,
      targetMonth,
      targetWorkingDays,
      excludedEmployees,
      { tier: targetTier, relaxations: candRelax }
    );
    if (!report.isFullyCompliant || report.totalViolations > 0) return null;

    let finalTier: ComplianceTier = targetTier;
    let finalRelax: RelaxationRecord[] = candRelax;
    let finalReport: ScheduleValidationReport = report;

    const actualTier = candRelax.reduce((mx, r) => Math.max(mx, r.tier), 0) as ComplianceTier;
    if (actualTier < targetTier) {
      const promotedRelax: RelaxationRecord[] = [];
      const recheck = validateScheduleCompliance(
        candidateRows,
        dateColumns,
        roster,
        targetYear,
        targetMonth,
        targetWorkingDays,
        excludedEmployees,
        { tier: actualTier, relaxations: promotedRelax }
      );
      if (recheck.isFullyCompliant && recheck.totalViolations === 0) {
        finalTier = actualTier;
        finalRelax = promotedRelax;
        finalReport = recheck;
      }
    }

    const matches = countMatchedDays(candidateRows);
    const relaxCount = finalRelax.length;
    const short3Count = countRowsShort3Blocks(
      candidateRows,
      rotatingEmployees,
      dateColumns,
      roster,
      targetYear,
      targetMonth
    );
    const handoffSafe = checkMonthEndHandoffSafe(
      candidateRows,
      rotatingEmployees,
      dateColumns,
      fixedWeekdayMAEmployees,
      targetYear,
      targetMonth
    );

    const storeTier: ComplianceTier =
      finalTier < targetTier && dagsByTier[finalTier].every((g, i) => g.feasible && isDagPathValid(g, paths[i], daysCount))
        ? finalTier
        : targetTier;
    const prevTierEntry = bestPathsByTier[storeTier];
    if (
      !prevTierEntry ||
      matches > prevTierEntry.matches ||
      (matches === prevTierEntry.matches && relaxCount < prevTierEntry.relaxCount) ||
      (matches === prevTierEntry.matches && relaxCount === prevTierEntry.relaxCount && handoffSafe && !prevTierEntry.handoffSafe) ||
      (matches === prevTierEntry.matches &&
        relaxCount === prevTierEntry.relaxCount &&
        handoffSafe === prevTierEntry.handoffSafe &&
        short3Count < prevTierEntry.short3Count)
    ) {
      bestPathsByTier[storeTier] = {
        paths: paths.map((p) => [...p]),
        matches,
        relaxCount,
        short3Count,
        handoffSafe
      };
    }

    const result: GeneratedScheduleResult = {
      month: targetMonth,
      year: targetYear,
      daysCount,
      targetWorkingDays,
      dateColumns,
      rows: candidateRows,
      validation: finalReport,
      seed: iterSeed,
      excludedEmployees,
      tier: finalTier,
      relaxations: finalRelax,
      needsManualReview: false,
      elapsedMs: Math.round(performance.now() - iterStartMs),
      maxAlignedDays: ceiling ?? undefined,
      alignmentNote:
        finalTier > 0
          ? `Deep Align (Tier ${finalTier} · ${relaxCount} relaxation${relaxCount === 1 ? '' : 's'})`
          : undefined
    };

    return { result, matches, relaxCount, short3Count, tier: finalTier, handoffSafe };
  };

  const calcTeamRelaxObj = (
    dags: EmpDag[],
    paths: number[][],
    curM: Int32Array,
    curA: Int32Array,
    curN: Int32Array,
    tier: ComplianceTier
  ): { hard: number; relaxObj: number; rest4: number; covTotal: number; obj: number } => {
    const cov = evalCovWeighted(curM, curA, curN, null, tier);
    let relaxPen = 0;
    let rest4 = 0;
    for (let i = 0; i < R; i++) {
      relaxPen += calcCsrPathEdgePen(dags[i], paths[i], daysCount) * 6;
      rest4 += calcCsrPathRest4Count(dags[i], paths[i], daysCount);
    }
    let extraSoft = 0;
    for (let d = 0; d < daysCount; d++) {
      if (curN[d] >= 3) extraSoft += 650;
      if (tier === 3 && (curM[d] === 0 || curA[d] + fixedAfternoonCoverage[d] < 2)) {
        extraSoft += 900;
      }
    }
    const relaxObj = relaxPen + extraSoft;
    return { hard: cov.hard, relaxObj, rest4, covTotal: cov.total, obj: cov.total + relaxObj + rest4 * 12 };
  };

  const runLnsRelaxationPolish = (
    tier: ComplianceTier,
    paths: number[][],
    curM: Int32Array,
    curA: Int32Array,
    curN: Int32Array
  ): void => {
    const dags = dagsByTier[tier];
    if (evalCovWeighted(curM, curA, curN, null, tier).hard > 0) return;

    const runColleagueSweeps = (sweeps: number) => {
      for (let sw = 0; sw < sweeps; sw++) {
        let changed = false;
        for (let eIdx = 0; eIdx < R; eIdx++) {
          if (eIdx === prefEmpIdx) continue;
          const oldP = paths[eIdx];
          const before = calcTeamRelaxObj(dags, paths, curM, curA, curN, tier);
          addPath(oldP, -1, curM, curA, curN);
          const newP = solveEmpBestPath(dags[eIdx], curM, curA, curN, null, null, tier, eIdx, true);
          paths[eIdx] = newP;
          addPath(newP, 1, curM, curA, curN);
          const after = calcTeamRelaxObj(dags, paths, curM, curA, curN, tier);
          if (after.hard === 0 && after.obj < before.obj) {
            changed = true;
          } else {
            addPath(newP, -1, curM, curA, curN);
            paths[eIdx] = oldP;
            addPath(oldP, 1, curM, curA, curN);
          }
        }
        if (!changed) break;
      }
    };

    runColleagueSweeps(3);
    const othersPool = empPool.filter((e) => e !== prefEmpIdx);
    if (othersPool.length < 2) return;

    const maxMoves = tier > 0 ? 60 : 25;
    for (let move = 0; move < maxMoves; move++) {
      const relaxedEmps: number[] = [];
      for (let oi = 0; oi < othersPool.length; oi++) {
        const i = othersPool[oi];
        if (calcCsrPathEdgePen(dags[i], paths[i], daysCount) > 0) {
          relaxedEmps.push(i);
          continue;
        }
        let hasSoftDay = false;
        for (let d = 0; d < daysCount; d++) {
          if (paths[i][d] < 3 && (curN[d] >= 3 || (tier === 3 && (curM[d] === 0 || curA[d] + fixedAfternoonCoverage[d] < 2)))) {
            hasSoftDay = true;
            break;
          }
        }
        if (hasSoftDay) relaxedEmps.push(i);
      }
      const targetEmps =
        relaxedEmps.length > 0
          ? relaxedEmps
          : othersPool.filter((i) => calcCsrPathRest4Count(dags[i], paths[i], daysCount) > 0);
      if (targetEmps.length === 0) break;

      const anchorEmp = targetEmps[Math.floor(nextRand() * targetEmps.length)];
      const k = Math.min(othersPool.length, move % 3 === 0 ? 3 : 2);
      const group: number[] = [anchorEmp];
      shufflePool(othersPool);
      for (let oi = 0; oi < othersPool.length && group.length < k; oi++) {
        const c = othersPool[oi];
        if (!group.includes(c)) group.push(c);
      }

      const before = calcTeamRelaxObj(dags, paths, curM, curA, curN, tier);
      const saved = group.map((g) => paths[g]);
      for (let gi = 0; gi < group.length; gi++) {
        addPath(paths[group[gi]], -1, curM, curA, curN);
      }
      for (let gi = 0; gi < group.length; gi++) {
        const g = group[gi];
        const amp = gi === 0 && move % 2 === 1 ? 50 : 20;
        for (let nk = 0; nk < noise.length; nk++) noise[nk] = nextRand() * amp;
        const np = solveEmpBestPath(dags[g], curM, curA, curN, null, noise, tier, g, true);
        paths[g] = np;
        addPath(np, 1, curM, curA, curN);
      }
      const after = calcTeamRelaxObj(dags, paths, curM, curA, curN, tier);
      if (after.hard === 0 && after.obj < before.obj) {
        runColleagueSweeps(1);
      } else {
        for (let gi = 0; gi < group.length; gi++) {
          addPath(paths[group[gi]], -1, curM, curA, curN);
          paths[group[gi]] = saved[gi];
          addPath(saved[gi], 1, curM, curA, curN);
        }
      }
    }
  };

  const polishAlignmentPairs = (
    tier: ComplianceTier,
    paths: number[][],
    curM: Int32Array,
    curA: Int32Array,
    curN: Int32Array
  ): void => {
    const dags = dagsByTier[tier];
    if (evalCovWeighted(curM, curA, curN, null, tier).hard > 0) return;
    for (let pass = 0; pass < 2; pass++) {
      let improved = false;
      for (let otherIdx = 0; otherIdx < R; otherIdx++) {
        if (otherIdx === prefEmpIdx) continue;
        const oldPref = paths[prefEmpIdx];
        const oldOther = paths[otherIdx];
        const oldMatches = countPathMatches(oldPref);
        addPath(oldPref, -1, curM, curA, curN);
        addPath(oldOther, -1, curM, curA, curN);
        const newPref = solveEmpBestPath(dags[prefEmpIdx], curM, curA, curN, null, null, tier, prefEmpIdx);
        addPath(newPref, 1, curM, curA, curN);
        const newOther = solveEmpBestPath(dags[otherIdx], curM, curA, curN, null, null, tier, otherIdx);
        addPath(newOther, 1, curM, curA, curN);
        if (evalCovWeighted(curM, curA, curN, null, tier).hard === 0 && countPathMatches(newPref) > oldMatches) {
          paths[prefEmpIdx] = newPref;
          paths[otherIdx] = newOther;
          improved = true;
        } else {
          addPath(newPref, -1, curM, curA, curN);
          addPath(newOther, -1, curM, curA, curN);
          paths[prefEmpIdx] = oldPref;
          paths[otherIdx] = oldOther;
          addPath(oldPref, 1, curM, curA, curN);
          addPath(oldOther, 1, curM, curA, curN);
        }
      }
      if (!improved) break;
    }
  };

  const selectRuinGroup = (
    focusDay: number,
    k: number,
    curM: Int32Array,
    curA: Int32Array,
    curN: Int32Array,
    paths: number[][],
    dayActMasks: Uint8Array[],
    tier: ComplianceTier,
    skipEmpIdx: number
  ): number[] => {
    shufflePool(empPool);
    const cfg = getTierConfig(tier);
    const minReqM = cfg.allowCoverageGapMA ? 0 : 1;
    const minReqA = cfg.allowCoverageGapMA ? 1 : 2;
    const maxReqN = cfg.allowNightOver2 ? 3 : 2;
    const needAct =
      curN[focusDay] < 2
        ? 2
        : curM[focusDay] < minReqM
          ? 1
          : curA[focusDay] + fixedAfternoonCoverage[focusDay] < minReqA
            ? 0
            : curN[focusDay] > maxReqN
              ? -1
              : -2;

    if (nextRand() < 0.2) {
      const grp = empPool.filter((e) => e !== skipEmpIdx).slice(0, k);
      return grp;
    }

    const helpers: number[] = [];
    const capable: number[] = [];
    const others: number[] = [];
    for (let idx = 0; idx < empPool.length; idx++) {
      const e = empPool[idx];
      if (e === skipEmpIdx) continue;
      if (needAct >= 0) {
        if (canDoShift(dayActMasks, e, focusDay, needAct)) {
          if (paths[e][focusDay] !== needAct) helpers.push(e);
          else capable.push(e);
        } else {
          others.push(e);
        }
      } else if (needAct === -1 && paths[e][focusDay] === 2 && (dayActMasks[e][focusDay] & ~4) !== 0) {
        helpers.push(e);
      } else {
        others.push(e);
      }
    }
    if (helpers.length > 0) {
      const partners = [...helpers.slice(1), ...capable, ...others];
      shufflePool(partners);
      return [helpers[0], ...partners].slice(0, k);
    }
    const merged = [...capable, ...others];
    if (merged.length > 0) return merged.slice(0, k);
    return empPool.filter((e) => e !== skipEmpIdx).slice(0, k);
  };

  const solveTeamAroundRestart = (
    tier: ComplianceTier,
    pinnedStoianPath: number[] | null,
    saStepsPinned: number,
    preferMinRelax: boolean
  ): { paths: number[][]; curM: Int32Array; curA: Int32Array; curN: Int32Array; hard: number } => {
    const dags = dagsByTier[tier];
    const masks = dayActMasksByTier[tier];
    const curM = new Int32Array(daysCount);
    const curA = new Int32Array(daysCount);
    const curN = new Int32Array(daysCount);
    const paths: number[][] = new Array(R);
    dayWeights.fill(1);

    const order = Array.from({ length: R }, (_, i) => i);
    shufflePool(order);
    if (!pinnedStoianPath) {
      const pos = order.indexOf(prefEmpIdx);
      if (pos > 0) {
        order[pos] = order[0];
        order[0] = prefEmpIdx;
      }
    }

    if (pinnedStoianPath) {
      paths[prefEmpIdx] = [...pinnedStoianPath];
      addPath(paths[prefEmpIdx], 1, curM, curA, curN);
    }

    for (let oi = 0; oi < R; oi++) {
      const eIdx = order[oi];
      if (pinnedStoianPath && eIdx === prefEmpIdx) continue;
      for (let nk = 0; nk < noise.length; nk++) noise[nk] = nextRand() * (oi < 3 ? 180 : 12);
      const p = solveEmpBestPath(dags[eIdx], curM, curA, curN, null, noise, tier, eIdx, preferMinRelax);
      paths[eIdx] = p;
      addPath(p, 1, curM, curA, curN);
    }

    const skipIdx = pinnedStoianPath ? prefEmpIdx : -1;
    const sweepEdgeScale = preferMinRelax ? 6 : 4;
    const runSweeps = (maxSweeps: number, useWeights: boolean, skipE: number) => {
      const wArr = useWeights ? dayWeights : null;
      for (let sw = 0; sw < maxSweeps; sw++) {
        let changed = false;
        for (let oi = 0; oi < R; oi++) {
          const eIdx = order[(oi + sw) % R];
          if (eIdx === skipE) continue;
          const oldP = paths[eIdx];
          const beforeEval = evalCovWeighted(curM, curA, curN, wArr, tier);
          addPath(oldP, -1, curM, curA, curN);
          const newP = solveEmpBestPath(dags[eIdx], curM, curA, curN, wArr, null, tier, eIdx, preferMinRelax);
          addPath(newP, 1, curM, curA, curN);
          const afterEval = evalCovWeighted(curM, curA, curN, wArr, tier);
          const beforeExtraPen =
            calcCsrPathEdgePen(dags[eIdx], oldP, daysCount) * sweepEdgeScale +
            calcCsrPathRest4Count(dags[eIdx], oldP, daysCount) * 12;
          const afterExtraPen =
            calcCsrPathEdgePen(dags[eIdx], newP, daysCount) * sweepEdgeScale +
            calcCsrPathRest4Count(dags[eIdx], newP, daysCount) * 12;
          if (eIdx === prefEmpIdx) {
            const beforeObj = beforeEval.weightedTotal + evalPathPrefBonus(oldP) + beforeExtraPen;
            const afterObj = afterEval.weightedTotal + evalPathPrefBonus(newP) + afterExtraPen;
            if (afterEval.hard < beforeEval.hard || (afterEval.hard === beforeEval.hard && afterObj < beforeObj)) {
              paths[eIdx] = newP;
              changed = true;
            } else if (afterEval.hard > beforeEval.hard || (afterEval.hard === beforeEval.hard && afterObj > beforeObj)) {
              addPath(newP, -1, curM, curA, curN);
              addPath(oldP, 1, curM, curA, curN);
            } else {
              paths[eIdx] = newP;
            }
          } else {
            const beforeObj = beforeEval.weightedTotal + beforeExtraPen;
            const afterObj = afterEval.weightedTotal + afterExtraPen;
            if (afterEval.hard < beforeEval.hard || (afterEval.hard === beforeEval.hard && afterObj < beforeObj)) {
              paths[eIdx] = newP;
              changed = true;
            } else if (afterEval.hard > beforeEval.hard || (afterEval.hard === beforeEval.hard && afterObj > beforeObj)) {
              addPath(newP, -1, curM, curA, curN);
              addPath(oldP, 1, curM, curA, curN);
            } else {
              paths[eIdx] = newP;
            }
          }
        }
        if (!changed) break;
      }
    };

    runSweeps(3, false, skipIdx);

    let curEval = evalCovWeighted(curM, curA, curN, dayWeights, tier);
    let bestHard = curEval.hard;
    let bestTotal = curEval.total;
    let bestPaths = paths.map((p) => p);

    const runSa = (steps: number, skipE: number) => {
      let temp = 1600;
      const cool = 0.994;
      for (let step = 0; step < steps && bestHard > 0; step++) {
        const badDays: number[] = [];
        for (let d = 0; d < daysCount; d++) {
          if (!isCoverageFeasibleForTier(curM[d], curA[d] + fixedAfternoonCoverage[d], curN[d], tier)) {
            badDays.push(d);
          }
        }
        if (badDays.length === 0) break;

        if (step > 0 && step % 35 === 0) {
          for (const bd of badDays) dayWeights[bd] = Math.min(8, dayWeights[bd] + 0.5);
          if (step % 210 === 0) {
            for (let d = 0; d < daysCount; d++) dayWeights[d] = 1 + (dayWeights[d] - 1) * 0.5;
          }
          curEval = evalCovWeighted(curM, curA, curN, dayWeights, tier);
        }

        const focusDay = badDays[Math.floor(nextRand() * badDays.length)];
        const k = Math.min(R, step % 3 === 0 ? 3 : 2);
        const ruinGroup = selectRuinGroup(focusDay, k, curM, curA, curN, paths, masks, tier, skipE);
        if (ruinGroup.length === 0) break;

        const savedSub = ruinGroup.map((idx) => paths[idx]);
        for (let gi = 0; gi < ruinGroup.length; gi++) {
          addPath(paths[ruinGroup[gi]], -1, curM, curA, curN);
        }

        const noiseAmp = Math.min(350, temp * 0.32);
        for (let gi = 0; gi < ruinGroup.length; gi++) {
          const eIdx = ruinGroup[gi];
          if (gi === 0 && nextRand() < 0.5) {
            for (let nk = 0; nk < noise.length; nk++) noise[nk] = nextRand() * 6;
            for (let d = Math.max(0, focusDay - 5); d <= Math.min(daysCount - 1, focusDay + 5); d++) {
              for (let a = 0; a < 4; a++) noise[d * 4 + a] += (nextRand() - 0.5) * noiseAmp * 3;
            }
          } else {
            for (let nk = 0; nk < noise.length; nk++) noise[nk] = nextRand() * (4 + noiseAmp * 0.25);
          }
          const newP = solveEmpBestPath(dags[eIdx], curM, curA, curN, dayWeights, noise, tier, eIdx, preferMinRelax);
          paths[eIdx] = newP;
          addPath(newP, 1, curM, curA, curN);
        }

        let nextEval = evalCovWeighted(curM, curA, curN, dayWeights, tier);
        const improvedRec = nextEval.hard < bestHard;
        if (improvedRec) {
          runSweeps(2, true, skipE);
          nextEval = evalCovWeighted(curM, curA, curN, dayWeights, tier);
        }

        const delta = nextEval.weightedTotal - curEval.weightedTotal;
        if (improvedRec || delta <= 0 || nextRand() < Math.exp(-delta / Math.max(1, temp))) {
          curEval = nextEval;
          if (curEval.hard < bestHard || (curEval.hard === bestHard && curEval.total < bestTotal)) {
            bestHard = curEval.hard;
            bestTotal = curEval.total;
            bestPaths = paths.map((p) => p);
            if (bestHard === 0) break;
          }
        } else {
          for (let gi = 0; gi < ruinGroup.length; gi++) {
            const eIdx = ruinGroup[gi];
            addPath(paths[eIdx], -1, curM, curA, curN);
            paths[eIdx] = savedSub[gi];
            addPath(savedSub[gi], 1, curM, curA, curN);
          }
        }

        temp *= cool;
      }
    };

    if (curEval.hard > 0) {
      runSa(saStepsPinned, skipIdx);
      if (bestHard > 0 && pinnedStoianPath) {
        runSa(400, -1);
      }
    }

    curM.fill(0);
    curA.fill(0);
    curN.fill(0);
    for (let i = 0; i < R; i++) addPath(bestPaths[i], 1, curM, curA, curN);
    if (bestHard === 0) {
      if (!pinnedStoianPath) {
        runSweeps(2, false, -1);
        polishAlignmentPairs(tier, bestPaths, curM, curA, curN);
      } else {
        runSweeps(2, false, prefEmpIdx);
      }
    }
    const finalHard = evalCovWeighted(curM, curA, curN, null, tier).hard;
    return { paths: bestPaths, curM, curA, curN, hard: finalHard };
  };

  return {
    ceiling,

    seedBest(existing: GeneratedScheduleResult) {
      if (!existing?.validation?.isFullyCompliant || existing.validation.totalViolations > 0) return;
      const candidate: DeepAlignmentBest = {
        result: {
          ...existing,
          maxAlignedDays: ceiling ?? existing.maxAlignedDays
        },
        matches: countMatchedDays(existing.rows),
        relaxCount: existing.relaxations?.length ?? 0,
        short3Count: countRowsShort3Blocks(
          existing.rows,
          rotatingEmployees,
          dateColumns,
          roster,
          targetYear,
          targetMonth
        ),
        tier: existing.tier ?? 0,
        handoffSafe: checkMonthEndHandoffSafe(
          existing.rows,
          rotatingEmployees,
          dateColumns,
          fixedWeekdayMAEmployees,
          targetYear,
          targetMonth
        )
      };
      if (isBetterCandidate(candidate, best)) {
        best = candidate;
      }
    },

    getBest() {
      return best;
    },

    runIteration(iterIndex: number, totalIterations: number): DeepAlignmentStepResult {
      const iterStartMs = performance.now();
      const iterSeed = baseSeed + iterIndex * 7919 + 31;
      rngState = (iterSeed ^ 0x9e3779b9) >>> 0;

      if (!canUseFastEngine) {
        const res = generateBalancedSchedule(roster, targetYear, targetMonth, {
          ...options,
          seed: iterSeed,
          alignmentMode: 'deep',
          timeBudgetMs: 900
        });
        let improved = false;
        if (res.validation.isFullyCompliant && res.validation.totalViolations === 0) {
          const cand: DeepAlignmentBest = {
            result: res,
            matches: countMatchedDays(res.rows),
            relaxCount: res.relaxations?.length ?? 0,
            short3Count: countRowsShort3Blocks(
              res.rows,
              rotatingEmployees,
              dateColumns,
              roster,
              targetYear,
              targetMonth
            ),
            tier: res.tier ?? 0,
            handoffSafe: checkMonthEndHandoffSafe(
              res.rows,
              rotatingEmployees,
              dateColumns,
              fixedWeekdayMAEmployees,
              targetYear,
              targetMonth
            )
          };
          if (isBetterCandidate(cand, best)) {
            best = cand;
            improved = true;
          }
        }
        return {
          iteration: iterIndex,
          targetTier: best?.tier ?? 0,
          improved,
          isProvenOptimal: Boolean(
            best &&
              res.maxAlignedDays !== undefined &&
              best.matches >= res.maxAlignedDays &&
              best.tier === 0 &&
              best.relaxCount === 0 &&
              best.short3Count === 0
          ),
          best,
          ceiling: res.maxAlignedDays ?? ceiling,
          elapsedMs: Math.round(performance.now() - iterStartMs)
        };
      }

      if (best && ceiling !== null && best.matches >= ceiling && best.tier === 0 && best.relaxCount === 0 && best.short3Count === 0) {
        return {
          iteration: iterIndex,
          targetTier: 0,
          improved: false,
          isProvenOptimal: true,
          best,
          ceiling,
          elapsedMs: 0
        };
      }

      let improved = false;
      let targetTier: ComplianceTier = 2;

      const considerPaths = (paths: number[][], curM: Int32Array, curA: Int32Array, curN: Int32Array, tier: ComplianceTier) => {
        if (evalCovWeighted(curM, curA, curN, null, tier).hard > 0) return;
        runLnsRelaxationPolish(tier, paths, curM, curA, curN);
        const evaluated = evaluateAndPromote(paths, tier, iterSeed, iterStartMs);
        if (evaluated && isBetterCandidate(evaluated, best)) {
          best = evaluated;
          improved = true;
        }
      };

      const isPhaseB = Boolean(best && ceiling !== null && best.matches >= ceiling);
      if (!isPhaseB) {
        // Phase A: reach ceiling alignment cleanly, starting with low-tier probes
        const probeLow = Math.max(1, Math.min(3, Math.ceil(totalIterations * 0.15)));
        if (iterIndex < probeLow) {
          targetTier = iterIndex === 1 ? 1 : 0;
        } else if (
          iterIndex % 5 === 4 &&
          ((tier2Trials >= 2 && (!best || best.matches < tierDagMaxMatches[2])) ||
            tierDagMaxMatches[3] > tierDagMaxMatches[2])
        ) {
          targetTier = 3;
        } else {
          targetTier = iterIndex % 2 === 0 ? 2 : 1;
        }
        if (targetTier === 2) tier2Trials++;

        if (hasCapacityByTier[targetTier] && !dagsByTier[targetTier].some((g) => !g.feasible)) {
          const pool = topStoianPathsByTier[targetTier];
          const pathA = pool.length > 0 ? pool[iterIndex % pool.length].path : null;
          const resA = solveTeamAroundRestart(targetTier, pathA, 2200, true);
          if (resA.hard === 0) considerPaths(resA.paths, resA.curM, resA.curA, resA.curN, targetTier);

          const pathB =
            pool.length > 1 && iterIndex % 2 === 1
              ? pool[(iterIndex + 1) % pool.length].path
              : null;
          const resB = solveTeamAroundRestart(targetTier, pathB, 2200, false);
          if (resB.hard === 0) considerPaths(resB.paths, resB.curM, resB.curA, resB.curN, targetTier);
        }
      } else if (best) {
        // Phase B: ceiling reached — either break into a lower tier or minimize relaxations at best.tier
        if (best.tier > 0 && iterIndex % 2 === 0) {
          targetTier =
            best.tier === 2 && tierDagMaxMatches[0] >= best.matches && iterIndex % 4 === 0
              ? 0
              : ((best.tier - 1) as ComplianceTier);
          if (hasCapacityByTier[targetTier] && !dagsByTier[targetTier].some((g) => !g.feasible)) {
            const ceilingPaths = topStoianPathsByTier[targetTier].filter((p) => p.matches >= best!.matches);
            const pool = ceilingPaths.length > 0 ? ceilingPaths : topStoianPathsByTier[targetTier];
            const picked = pool.length > 0 ? pool[Math.floor(iterIndex / 2) % pool.length].path : null;
            const res = solveTeamAroundRestart(targetTier, picked, 3500, true);
            if (res.hard === 0) considerPaths(res.paths, res.curM, res.curA, res.curN, targetTier);
          }
        } else {
          targetTier = best.tier;
          const stored = bestPathsByTier[targetTier];
          if (stored) {
            const cloned = stored.paths.map((p) => [...p]);
            const curM = new Int32Array(daysCount);
            const curA = new Int32Array(daysCount);
            const curN = new Int32Array(daysCount);
            for (let i = 0; i < R; i++) addPath(cloned[i], 1, curM, curA, curN);
            considerPaths(cloned, curM, curA, curN, targetTier);
          }
          if (hasCapacityByTier[targetTier] && !dagsByTier[targetTier].some((g) => !g.feasible)) {
            const ceilingPaths = topStoianPathsByTier[targetTier].filter((p) => p.matches >= best!.matches);
            const pool = ceilingPaths.length > 0 ? ceilingPaths : topStoianPathsByTier[targetTier];
            const picked = pool.length > 0 ? pool[iterIndex % pool.length].path : null;
            const res = solveTeamAroundRestart(targetTier, picked, 2000, true);
            if (res.hard === 0) considerPaths(res.paths, res.curM, res.curA, res.curN, targetTier);
          }
        }
      }

      const isProvenOptimal = Boolean(
        best && ceiling !== null && best.matches >= ceiling && best.tier === 0 && best.relaxCount === 0 && best.short3Count === 0
      );

      return {
        iteration: iterIndex,
        targetTier,
        improved,
        isProvenOptimal,
        best,
        ceiling,
        elapsedMs: Math.round(performance.now() - iterStartMs)
      };
    }
  };
}
