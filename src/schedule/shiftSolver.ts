import type { RosterData, ComplianceTier, ScheduleValidationReport } from './types';
import type { ParsedGfShift } from '../gfScheduleParser';
import { NON_ROTATING_EMPLOYEES, shiftKey } from './constants';
import { buildMonthDateColumns, countLegalWorkingDaysInMonth } from './dateUtils';
import { getEmployeeHistoryTail } from './historyUtils';
import { swapEmployeeShifts } from './historical';
import { validateScheduleCompliance } from './validator';

// ---------------------------------------------------------------------------
// Public Contract
// ---------------------------------------------------------------------------

export type SolverGoalMode = 'SHIFT_FOCUS' | 'DATE_GOALS' | 'GF_ALIGNMENT';

export interface ShiftSolverInput {
  roster: RosterData;
  employee: string;
  month: number; // 0-11
  year: number;
  mode: SolverGoalMode;
  /** Used when mode === 'SHIFT_FOCUS' */
  targetShift?: 'M' | 'A' | 'N';
  /** Used when mode === 'DATE_GOALS' (isoDate -> desired shift) */
  dateGoals?: Record<string, 'M' | 'A' | 'N' | 'OFF'>;
  /** Used when mode === 'GF_ALIGNMENT' */
  gfShiftsByDate?: Record<string, ParsedGfShift>;
  /** Search tuning */
  beamWidth?: number;    // default 6
  maxDepth?: number;     // default 6
  timeBudgetMs?: number; // default 1500
  maxSolutions?: number; // default 4
  signal?: AbortSignal;
  onProgress?: (info: { depth: number; evaluated: number; bestScore: number }) => void;
}

export interface SolverDayChange {
  date: string;            // YYYY-MM-DD
  requesterBefore: string;
  requesterAfter: string;
  partnerBefore: string;
  partnerAfter: string;
}

export interface SolverSwapStep {
  stepIndex: number;
  employee: string;
  otherEmployee: string;
  isoDateLabel: string;    // e.g. "2026-12-10, 2026-12-13" or "2026-12-05 ↔ 2026-12-08"
  primaryDate: string;     // first YYYY-MM-DD for navigation/notification
  from: string;            // dominant shift before
  to: string;              // dominant shift after
  type: 'WHOLE_BLOCK' | 'PARTIAL_BLOCK' | 'PAIRED_SWAP' | 'DAY_ONLY';
  tier: ComplianceTier;
  status: 'good' | 'review';
  description: string;     // concise human-readable summary
  changes: SolverDayChange[];
  /** Roster snapshot after applying up to this step */
  rowsAfterStep: Record<string, Record<string, string>>;
}

export interface ShiftCounts {
  M: number;
  A: number;
  N: number;
  OFF: number;
}

export interface SolverSolution {
  id: string;
  label: string;           // e.g. "Optimal · 2 swaps"
  score: number;           // goal matches achieved
  maxScore: number;        // total possible goal targets
  tier: ComplianceTier;    // worst tier across steps (0 = fully compliant)
  isFullyCompliant: boolean;
  warnings: string[];
  swaps: SolverSwapStep[];
  finalRows: Record<string, Record<string, string>>;
  beforeCounts: ShiftCounts;
  afterCounts: ShiftCounts;
  summary: string;
}

export interface ShiftSolverResult {
  possible: boolean;
  mode: SolverGoalMode;
  solutions: SolverSolution[]; // ranked best-first, up to maxSolutions
  elapsedMs: number;
  aborted?: boolean;
  error?: string;
}

// ---------------------------------------------------------------------------
// Internal Constants & Helpers
// ---------------------------------------------------------------------------

const WORK_SHIFTS = new Set(['M', 'A', 'N', 'MID']);
const ROTATING_SHIFTS = new Set(['M', 'A', 'N']);
const IMMUTABLE_SHIFTS = new Set(['MID', 'H8', 'ABS', 'CM']);
const LEAVE_SPLIT_CODES = new Set(['ABS', 'H8', 'CM']);
const EXPECTED_NEXT_SHIFT: Record<string, string> = { A: 'M', M: 'N', N: 'A' };

const SHIFT_NAMES: Record<string, string> = {
  M: 'Morning',
  A: 'Afternoon',
  N: 'Night',
  MID: 'Mid',
  OFF: 'OFF',
  H8: 'Holiday',
  ABS: 'Absent',
};

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function normShift(raw: string | undefined | null): string {
  if (!raw) return 'OFF';
  const k = shiftKey(raw);
  return k === '' ? 'OFF' : k;
}

function isSwappableShift(s: string): boolean {
  return !IMMUTABLE_SHIFTS.has(s);
}

function countEmployeeShifts(
  rows: Record<string, Record<string, string>>,
  employee: string,
  monthIsos: string[]
): ShiftCounts {
  const counts: ShiftCounts = { M: 0, A: 0, N: 0, OFF: 0 };
  for (const iso of monthIsos) {
    const s = normShift(rows[employee]?.[iso]);
    if (s === 'M') counts.M++;
    else if (s === 'A') counts.A++;
    else if (s === 'N') counts.N++;
    else if (s === 'OFF') counts.OFF++;
  }
  return counts;
}

function cloneRosterRows(
  rows: Record<string, Record<string, string>>,
  employees: string[]
): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const emp of employees) {
    out[emp] = { ...(rows[emp] ?? {}) };
  }
  return out;
}

function dominantShift(shifts: string[]): string {
  const freq = new Map<string, number>();
  for (const s of shifts) {
    freq.set(s, (freq.get(s) ?? 0) + 1);
  }
  let best = shifts[0] ?? 'OFF';
  let bestCount = -1;
  for (const [s, c] of freq.entries()) {
    if (c > bestCount) {
      best = s;
      bestCount = c;
    }
  }
  return best;
}

function formatDateSpan(dates: string[]): string {
  if (dates.length === 0) return '';
  if (dates.length === 1) return dates[0];
  if (dates.length === 2) return `${dates[0]}, ${dates[1]}`;
  return `${dates[0]}..${dates[dates.length - 1]}`;
}

function buildStepLabelAndDescription(
  type: SolverSwapStep['type'],
  otherEmployee: string,
  changes: SolverDayChange[]
): { isoDateLabel: string; from: string; to: string; description: string } {
  const dates = changes.map((c) => c.date).sort();
  const from = dominantShift(changes.map((c) => c.requesterBefore));
  const to = dominantShift(changes.map((c) => c.requesterAfter));
  const firstName = otherEmployee.split(' ').slice(0, 2).join(' ');

  if (type === 'PAIRED_SWAP' && dates.length === 2) {
    const c0 = changes.find((c) => c.date === dates[0])!;
    const c1 = changes.find((c) => c.date === dates[1])!;
    const isoDateLabel = `${c0.date} ↔ ${c1.date}`;
    const description = `Paired swap with ${firstName}: ${c0.date} (${c0.requesterBefore}→${c0.requesterAfter}) & ${c1.date} (${c1.requesterBefore}→${c1.requesterAfter})`;
    return { isoDateLabel, from, to, description };
  }

  const isoDateLabel = formatDateSpan(dates);
  const typeLabel =
    type === 'WHOLE_BLOCK'
      ? 'Block swap'
      : type === 'PARTIAL_BLOCK'
        ? 'Partial block swap'
        : 'Day swap';
  const description = `${typeLabel} with ${firstName} on ${isoDateLabel} (${SHIFT_NAMES[from] ?? from} → ${SHIFT_NAMES[to] ?? to})`;
  return { isoDateLabel, from, to, description };
}

// ---------------------------------------------------------------------------
// Fast Local Feasibility Pre-Filter (mirrors src/schedule/validator.ts)
// ---------------------------------------------------------------------------

interface LocalEmpEval {
  hardViolations: number;
  cycleViolations: number;
  tierNeeded: ComplianceTier; // 0, 1, or 2
}

/**
 * Evaluates a single rotating employee's sequence (history + month) using the
 * exact hard rules from src/schedule/validator.ts without building a full
 * team-wide ScheduleValidationReport.
 */
function evaluateLocalEmployeeSequence(
  rows: Record<string, Record<string, string>>,
  emp: string,
  monthIsos: string[],
  historyTail: string[]
): LocalEmpEval {
  const histLen = historyTail.length;
  const hasHistory = histLen > 0;
  const seq = [
    ...historyTail.map((s) => normShift(s)),
    ...monthIsos.map((iso) => normShift(rows[emp]?.[iso])),
  ];
  const totalLen = seq.length;

  let hardViolations = 0;
  let cycleViolations = 0;
  let tierNeeded: ComplianceTier = 0;

  // H1: Max 5 consecutive working days
  {
    let runStart = -1;
    for (let i = 0; i <= totalLen; i++) {
      const w = i < totalLen && WORK_SHIFTS.has(seq[i]);
      if (w && runStart === -1) runStart = i;
      if (!w && runStart !== -1) {
        const runEnd = i - 1;
        const runLen = runEnd - runStart + 1;
        if (runEnd >= histLen && runLen > 5) {
          hardViolations++;
        }
        runStart = -1;
      }
    }
  }

  // H2 & H3: Post-Night rest >= 2 non-work days & no N -> M/A/MID
  for (let i = 0; i < totalLen - 1; i++) {
    if (seq[i] !== 'N') continue;
    const next1 = seq[i + 1];
    if (next1 === 'N') continue;
    if ((next1 === 'M' || next1 === 'A' || next1 === 'MID') && i + 1 >= histLen) {
      hardViolations++;
    }
    for (const k of [1, 2]) {
      if (i + k < totalLen && WORK_SHIFTS.has(seq[i + k]) && i + k >= histLen) {
        hardViolations++;
        break;
      }
    }
  }

  // Extract contiguous work blocks
  interface Block {
    start: number;
    end: number;
    len: number;
    primaryShift: string;
    isMixed: boolean;
  }
  const blocks: Block[] = [];
  {
    let i = 0;
    while (i < totalLen) {
      if (WORK_SHIFTS.has(seq[i])) {
        const start = i;
        const shiftSet = new Set<string>();
        while (i < totalLen && WORK_SHIFTS.has(seq[i])) {
          shiftSet.add(seq[i]);
          i++;
        }
        const end = i - 1;
        blocks.push({
          start,
          end,
          len: end - start + 1,
          primaryShift: seq[start],
          isMixed: shiftSet.size > 1,
        });
      } else {
        i++;
      }
    }
  }

  // H4 part 1: No mixed shift types inside one block
  for (const blk of blocks) {
    if (blk.end >= histLen && blk.isMixed) {
      hardViolations++;
    }
  }

  // H4 part 2: Forward cycle A -> M -> N -> A
  for (let b = 1; b < blocks.length; b++) {
    const prev = blocks[b - 1];
    const cur = blocks[b];
    if (cur.start < histLen) continue;
    if (prev.isMixed || cur.isMixed) continue;
    if (!ROTATING_SHIFTS.has(prev.primaryShift) || !ROTATING_SHIFTS.has(cur.primaryShift)) continue;

    const gap = seq.slice(prev.end + 1, cur.start);
    const absH8Count = gap.filter((s) => LEAVE_SPLIT_CODES.has(s)).length;
    const expectedNext = EXPECTED_NEXT_SHIFT[prev.primaryShift];

    if (absH8Count === 0) {
      if (cur.primaryShift !== expectedNext) {
        cycleViolations++;
      }
    } else {
      const isSame = cur.primaryShift === prev.primaryShift;
      const isNext = cur.primaryShift === expectedNext;
      if (!isSame && !isNext && absH8Count < 2) {
        cycleViolations++;
      }
    }
  }

  // H8: Pure-OFF rest 2..4 days (max 2x 4-day rests per month)
  {
    let rStart = -1;
    let pureRest4Count = 0;
    for (let i = 0; i <= totalLen; i++) {
      const nonWork = i < totalLen && !WORK_SHIFTS.has(seq[i]);
      if (nonWork && rStart === -1) rStart = i;
      if (!nonWork && rStart !== -1) {
        const rEnd = i - 1;
        const rLen = rEnd - rStart + 1;
        if (rEnd >= histLen && rLen > 3) {
          const hasLeave = seq.slice(rStart, rEnd + 1).some((s) => LEAVE_SPLIT_CODES.has(s));
          if (!hasLeave) {
            if (rLen > 4) {
              hardViolations++;
            } else if (rLen === 4) {
              pureRest4Count++;
              if (pureRest4Count > 2) {
                hardViolations++;
              }
            }
          }
        }
        rStart = -1;
      }
    }
  }

  // Block lengths: 4..5 in Tier 0; max 1x 3-day block in Tier 1+; never 1 or 2 days
  {
    let shortBlock3Count = 0;
    for (const blk of blocks) {
      if (blk.end < histLen - 1 || (!hasHistory && blk.end < histLen)) continue;
      const isTrailingAtMonthEnd = blk.end === totalLen - 1;
      const isDay1NoHistory = !hasHistory && blk.start === histLen;
      const isTruncatedShortHist = blk.start === 0 && histLen < 4;
      const adjBefore = blk.start > 0 && LEAVE_SPLIT_CODES.has(seq[blk.start - 1]);
      const adjAfter = blk.end + 1 < totalLen && LEAVE_SPLIT_CODES.has(seq[blk.end + 1]);
      const isExempt =
        isTrailingAtMonthEnd || isDay1NoHistory || isTruncatedShortHist || adjBefore || adjAfter;

      if (!isExempt && blk.len < 4) {
        if (blk.len <= 2) {
          hardViolations++;
        } else if (blk.len === 3) {
          shortBlock3Count++;
          if (shortBlock3Count === 1) {
            if (tierNeeded < 1) tierNeeded = 1;
          } else {
            hardViolations++;
          }
        }
      }
    }
  }

  // 1-day pure-OFF rest is never allowed
  for (let b = 1; b < blocks.length; b++) {
    const prev = blocks[b - 1];
    const cur = blocks[b];
    if (cur.start < histLen) continue;
    const gap = seq.slice(prev.end + 1, cur.start);
    if (gap.length === 1 && !LEAVE_SPLIT_CODES.has(gap[0]) && prev.primaryShift !== 'N') {
      hardViolations++;
    }
  }

  // Rolling 7-day weekly-work-cap: max 5 working shifts in any 7 consecutive days
  let inWeeklyCapRun = false;
  for (let endIdx = histLen + 6; endIdx < totalLen; endIdx++) {
    let workIn7 = 0;
    for (let k = endIdx - 6; k <= endIdx; k++) {
      if (WORK_SHIFTS.has(seq[k])) workIn7++;
    }
    if (workIn7 > 5) {
      if (!inWeeklyCapRun) {
        hardViolations++;
        inWeeklyCapRun = true;
      }
    } else {
      inWeeklyCapRun = false;
    }
  }

  return { hardViolations, cycleViolations, tierNeeded };
}

function countDailyCoverageIssues(
  rows: Record<string, Record<string, string>>,
  employees: string[],
  iso: string
): { issues: number; tierNeeded: ComplianceTier } {
  let rotM = 0;
  let totalA = 0;
  let totalN = 0;
  for (const emp of employees) {
    const s = normShift(rows[emp]?.[iso]);
    const isFixed = NON_ROTATING_EMPLOYEES.includes(emp);
    if (!isFixed && s === 'M') rotM++;
    if (s === 'A') totalA++;
    if (s === 'N') totalN++;
  }
  let issues = 0;
  if (rotM < 1) issues++;
  if (totalA < 2) issues++;
  if (totalN < 2 || totalN > 3) issues++;
  const tierNeeded: ComplianceTier = totalN === 3 ? 2 : 0;
  return { issues, tierNeeded };
}

function checkDailyCoverageOnDates(
  prevRows: Record<string, Record<string, string>>,
  nextRows: Record<string, Record<string, string>>,
  employees: string[],
  dates: string[]
): { valid: boolean; tierNeeded: ComplianceTier } {
  let tierNeeded: ComplianceTier = 0;
  for (const iso of dates) {
    const nextCov = countDailyCoverageIssues(nextRows, employees, iso);
    if (nextCov.issues > 0) {
      const prevCov = countDailyCoverageIssues(prevRows, employees, iso);
      if (nextCov.issues > prevCov.issues) {
        return { valid: false, tierNeeded: 2 };
      }
    }
    if (nextCov.tierNeeded > tierNeeded) {
      tierNeeded = nextCov.tierNeeded;
    }
  }
  return { valid: true, tierNeeded };
}

// ---------------------------------------------------------------------------
// Goal Scoring
// ---------------------------------------------------------------------------

interface GoalEvaluator {
  maxScore: number;
  score: (rows: Record<string, Record<string, string>>) => number;
  misalignedDates: (rows: Record<string, Record<string, string>>) => Set<string>;
  desiredShiftOnDate: (isoDate: string) => string | null;
}

function buildGoalEvaluator(
  input: ShiftSolverInput,
  employee: string,
  monthIsos: string[],
  initialRows: Record<string, Record<string, string>>
): { evaluator?: GoalEvaluator; error?: string } {
  if (input.mode === 'SHIFT_FOCUS') {
    const target = input.targetShift;
    if (!target || !ROTATING_SHIFTS.has(target)) {
      return { error: 'Target shift must be M, A, or N for Shift Focus mode.' };
    }
    let workDays = 0;
    for (const iso of monthIsos) {
      const s = normShift(initialRows[employee]?.[iso]);
      if (ROTATING_SHIFTS.has(s)) workDays++;
    }
    return {
      evaluator: {
        maxScore: workDays,
        score: (rows) => {
          let count = 0;
          for (const iso of monthIsos) {
            if (normShift(rows[employee]?.[iso]) === target) count++;
          }
          return count;
        },
        misalignedDates: (rows) => {
          const set = new Set<string>();
          for (const iso of monthIsos) {
            const s = normShift(rows[employee]?.[iso]);
            if (ROTATING_SHIFTS.has(s) && s !== target) set.add(iso);
          }
          return set;
        },
        desiredShiftOnDate: (iso) => {
          const s = normShift(initialRows[employee]?.[iso]);
          return ROTATING_SHIFTS.has(s) ? target : null;
        },
      },
    };
  }

  if (input.mode === 'DATE_GOALS') {
    const monthSet = new Set(monthIsos);
    const goals = Object.entries(input.dateGoals ?? {}).filter(([d]) => monthSet.has(d));
    if (goals.length === 0) {
      return { error: 'Select at least one date goal in the current month.' };
    }
    const goalMap = new Map<string, string>(goals);
    return {
      evaluator: {
        maxScore: goals.length,
        score: (rows) => {
          let matched = 0;
          for (const [iso, desired] of goalMap.entries()) {
            if (normShift(rows[employee]?.[iso]) === desired) matched++;
          }
          return matched;
        },
        misalignedDates: (rows) => {
          const set = new Set<string>();
          for (const [iso, desired] of goalMap.entries()) {
            if (normShift(rows[employee]?.[iso]) !== desired) set.add(iso);
          }
          return set;
        },
        desiredShiftOnDate: (iso) => goalMap.get(iso) ?? null,
      },
    };
  }

  // GF_ALIGNMENT
  const gfMap = input.gfShiftsByDate ?? {};
  const gfDates = monthIsos.filter((iso) => Boolean(gfMap[iso]));
  if (gfDates.length === 0) {
    return { error: 'No target shifts were detected in the GF schedule for this month.' };
  }
  return {
    evaluator: {
      maxScore: gfDates.length,
      score: (rows) => {
        let matched = 0;
        for (const iso of gfDates) {
          if (normShift(rows[employee]?.[iso]) === gfMap[iso]) matched++;
        }
        return matched;
      },
      misalignedDates: (rows) => {
        const set = new Set<string>();
        for (const iso of gfDates) {
          if (normShift(rows[employee]?.[iso]) !== gfMap[iso]) set.add(iso);
        }
        return set;
      },
      desiredShiftOnDate: (iso) => gfMap[iso] ?? null,
    },
  };
}

// ---------------------------------------------------------------------------
// Move Generation
// ---------------------------------------------------------------------------

interface CandidateMove {
  partner: string;
  dates: string[];
  type: SolverSwapStep['type'];
  tier: ComplianceTier;
  cyclePenalty: number;
  nextRows: Record<string, Record<string, string>>;
  changes: SolverDayChange[];
  score: number;
}

function collectWorkingBlocks(
  rows: Record<string, Record<string, string>>,
  person: string,
  monthIsos: string[]
): Array<{ shift: string; dates: string[] }> {
  const blocks: Array<{ shift: string; dates: string[] }> = [];
  let curShift: string | null = null;
  let curDates: string[] = [];

  for (const iso of monthIsos) {
    const s = normShift(rows[person]?.[iso]);
    const isRot = ROTATING_SHIFTS.has(s);
    if (isRot && s === curShift) {
      curDates.push(iso);
    } else {
      if (curShift && curDates.length > 0) blocks.push({ shift: curShift, dates: curDates });
      curShift = isRot ? s : null;
      curDates = isRot ? [iso] : [];
    }
  }
  if (curShift && curDates.length > 0) blocks.push({ shift: curShift, dates: curDates });
  return blocks;
}

function generateMovesForState(
  rows: Record<string, Record<string, string>>,
  employee: string,
  rotatingPartners: string[],
  monthIsos: string[],
  allEmployees: string[],
  historyByEmp: Record<string, string[]>,
  baselineHardByEmp: Record<string, number>,
  baselineCycleByEmp: Record<string, number>,
  baselineCoverageTier: ComplianceTier,
  evaluator: GoalEvaluator,
  nodeCyclePenalty: number = 0
): CandidateMove[] {
  const misaligned = evaluator.misalignedDates(rows);
  if (misaligned.size === 0 && nodeCyclePenalty === 0) return [];

  const reqBlocks = collectWorkingBlocks(rows, employee, monthIsos);
  const seenMoves = new Set<string>();
  const moves: CandidateMove[] = [];

  const tryRegisterSwap = (
    partner: string,
    dates: string[],
    type: SolverSwapStep['type']
  ) => {
    if (dates.length === 0) return;
    const sortedDates = [...dates].sort();
    const key = `${partner}|${sortedDates.join(',')}`;
    if (seenMoves.has(key)) return;
    seenMoves.add(key);

    // 1. Check immutability & norm preservation & actual change
    let reqWorkCount = 0;
    let partWorkCount = 0;
    let hasDiff = false;
    const changes: SolverDayChange[] = [];

    for (const d of sortedDates) {
      const rShift = normShift(rows[employee]?.[d]);
      const pShift = normShift(rows[partner]?.[d]);
      if (!isSwappableShift(rShift) || !isSwappableShift(pShift)) return;
      if (rShift !== pShift) hasDiff = true;
      if (WORK_SHIFTS.has(rShift)) reqWorkCount++;
      if (WORK_SHIFTS.has(pShift)) partWorkCount++;
      changes.push({
        date: d,
        requesterBefore: rShift,
        requesterAfter: pShift,
        partnerBefore: pShift,
        partnerAfter: rShift,
      });
    }

    if (!hasDiff || reqWorkCount !== partWorkCount) return;

    const nextRows = swapEmployeeShifts(rows, employee, partner, sortedDates);

    // 2. Fast local coverage check on dates where shifts moved across dates
    // (Same-date swaps of equal-working-status leave daily counts identical;
    // only dates where one person goes OFF <-> work change daily counts)
    const coverageCheckDates = sortedDates.filter((d) => {
      const rShift = normShift(rows[employee]?.[d]);
      const pShift = normShift(rows[partner]?.[d]);
      return rShift !== pShift;
    });
    const cov = checkDailyCoverageOnDates(rows, nextRows, allEmployees, coverageCheckDates);
    if (!cov.valid) return;

    // 3. Fast local sequence check for the 2 touched employees
    const reqEval = evaluateLocalEmployeeSequence(nextRows, employee, monthIsos, historyByEmp[employee] ?? []);
    if (reqEval.hardViolations > (baselineHardByEmp[employee] ?? 0)) return;
    const reqCycleDelta = Math.max(0, reqEval.cycleViolations - (baselineCycleByEmp[employee] ?? 0));
    if (reqCycleDelta > 2) return;

    const partEval = evaluateLocalEmployeeSequence(nextRows, partner, monthIsos, historyByEmp[partner] ?? []);
    if (partEval.hardViolations > (baselineHardByEmp[partner] ?? 0)) return;
    const partCycleDelta = Math.max(0, partEval.cycleViolations - (baselineCycleByEmp[partner] ?? 0));
    if (partCycleDelta > 2) return;

    const tier = Math.max(reqEval.tierNeeded, partEval.tierNeeded, cov.tierNeeded, baselineCoverageTier) as ComplianceTier;
    const nextScore = evaluator.score(nextRows);

    moves.push({
      partner,
      dates: sortedDates,
      type,
      tier,
      cyclePenalty: reqCycleDelta + partCycleDelta,
      nextRows,
      changes,
      score: nextScore,
    });
  };

  for (const partner of rotatingPartners) {
    // (1) Same-date Whole-Block & Partial-Block swaps on requester's working blocks
    for (const blk of reqBlocks) {
      const touchesMisaligned = blk.dates.some((d) => misaligned.has(d));
      if (!touchesMisaligned && nodeCyclePenalty === 0) continue;

      // Whole block
      tryRegisterSwap(partner, blk.dates, 'WHOLE_BLOCK');

      // Partial block slices (length >= 2)
      if (blk.dates.length >= 3) {
        for (let start = 0; start < blk.dates.length; start++) {
          for (let len = 2; len < blk.dates.length - start; len++) {
            const slice = blk.dates.slice(start, start + len);
            if (slice.some((d) => misaligned.has(d))) {
              tryRegisterSwap(partner, slice, 'PARTIAL_BLOCK');
            }
          }
        }
      }
    }

    // (2) Direct 1-day norm-neutral swaps on misaligned working days
    for (const d of misaligned) {
      const rShift = normShift(rows[employee]?.[d]);
      const pShift = normShift(rows[partner]?.[d]);
      if (ROTATING_SHIFTS.has(rShift) && ROTATING_SHIFTS.has(pShift) && rShift !== pShift) {
        tryRegisterSwap(partner, [d], 'DAY_ONLY');
      }
    }

    // (3) Paired 2-date cross-date swaps: (work <-> OFF) on d1 + (OFF <-> work) on d2
    const reqWorkToOffDates: string[] = [];
    const reqOffToWorkDates: string[] = [];

    for (const d of monthIsos) {
      const rShift = normShift(rows[employee]?.[d]);
      const pShift = normShift(rows[partner]?.[d]);
      if (!isSwappableShift(rShift) || !isSwappableShift(pShift)) continue;

      if (ROTATING_SHIFTS.has(rShift) && pShift === 'OFF') {
        if (misaligned.has(d)) reqWorkToOffDates.push(d);
      } else if (rShift === 'OFF' && ROTATING_SHIFTS.has(pShift)) {
        reqOffToWorkDates.push(d);
      }
    }

    // Prioritize d2 dates that are misaligned or desired
    reqOffToWorkDates.sort((a, b) => {
      const aMis = misaligned.has(a) ? 1 : 0;
      const bMis = misaligned.has(b) ? 1 : 0;
      return bMis - aMis;
    });

    for (const d1 of reqWorkToOffDates) {
      let tried = 0;
      for (const d2 of reqOffToWorkDates) {
        tryRegisterSwap(partner, [d1, d2], 'PAIRED_SWAP');
        tried++;
        if (tried >= 10) break;
      }
    }

    // Also allow starting from misaligned OFF -> work on d1 paired with any work -> OFF on d2
    const misalignedOffToWork = reqOffToWorkDates.filter((d) => misaligned.has(d));
    if (misalignedOffToWork.length > 0) {
      const allReqWorkPartnerOff = monthIsos.filter((d) => {
        const rShift = normShift(rows[employee]?.[d]);
        const pShift = normShift(rows[partner]?.[d]);
        return ROTATING_SHIFTS.has(rShift) && pShift === 'OFF';
      });
      for (const d1 of misalignedOffToWork) {
        let tried = 0;
        for (const d2 of allReqWorkPartnerOff) {
          tryRegisterSwap(partner, [d1, d2], 'PAIRED_SWAP');
          tried++;
          if (tried >= 10) break;
        }
      }
    }

    // (4) Date-shifted block swaps: requester's block B1 swapped with partner's equal-length block B2
    const partBlocks = collectWorkingBlocks(rows, partner, monthIsos);
    for (const rBlk of reqBlocks) {
      if (!rBlk.dates.some((d) => misaligned.has(d))) continue;
      for (const pBlk of partBlocks) {
        if (rBlk.dates.length !== pBlk.dates.length) continue;
        const rSet = new Set(rBlk.dates);
        if (pBlk.dates.some((d) => rSet.has(d))) continue; // overlapping handled above
        // Check that requester is OFF on pBlk and partner is OFF on rBlk
        const rOffOnP = pBlk.dates.every((d) => normShift(rows[employee]?.[d]) === 'OFF');
        const pOffOnR = rBlk.dates.every((d) => normShift(rows[partner]?.[d]) === 'OFF');
        if (rOffOnP && pOffOnR) {
          tryRegisterSwap(partner, [...rBlk.dates, ...pBlk.dates], 'WHOLE_BLOCK');
        }
      }
    }
  }

  return moves;
}

// ---------------------------------------------------------------------------
// Exact Validation Helper
// ---------------------------------------------------------------------------

function validateFinalSchedule(
  rows: Record<string, Record<string, string>>,
  monthDates: { index: number; date: Date; isoDate: string }[],
  roster: RosterData,
  year: number,
  month: number,
  targetNorm: number,
  baselineViolations: number
): { tier: ComplianceTier; isFullyCompliant: boolean; warnings: string[] } {
  for (const tier of [0, 1, 2] as ComplianceTier[]) {
    const rep: ScheduleValidationReport = validateScheduleCompliance(
      rows,
      monthDates,
      roster,
      year,
      month,
      targetNorm,
      [],
      { tier, relaxations: [] }
    );
    if (rep.totalViolations <= baselineViolations || rep.isFullyCompliant) {
      return {
        tier,
        isFullyCompliant: rep.isFullyCompliant || rep.totalViolations <= baselineViolations,
        warnings: rep.warnings,
      };
    }
  }

  const fallback = validateScheduleCompliance(
    rows,
    monthDates,
    roster,
    year,
    month,
    targetNorm,
    [],
    { tier: 2, relaxations: [] }
  );
  return {
    tier: 2,
    isFullyCompliant: false,
    warnings: fallback.warnings,
  };
}

// ---------------------------------------------------------------------------
// Main Async Beam-Search Entry Point
// ---------------------------------------------------------------------------

export async function solveShiftGoalsAsync(
  input: ShiftSolverInput
): Promise<ShiftSolverResult> {
  const startTime = nowMs();
  let lastYield = startTime;

  const {
    roster,
    employee,
    month,
    year,
    mode,
    beamWidth = 6,
    maxDepth = 6,
    timeBudgetMs = 1500,
    maxSolutions = 4,
    signal,
    onProgress,
  } = input;

  if (signal?.aborted) {
    return { possible: false, mode, solutions: [], elapsedMs: 0, aborted: true };
  }

  const monthDates = buildMonthDateColumns(year, month);
  const monthIsos = monthDates.map((d) => d.isoDate);

  if (!monthIsos.length) {
    return {
      possible: false,
      mode,
      solutions: [],
      elapsedMs: nowMs() - startTime,
      error: `No dates available for ${month + 1}/${year}.`,
    };
  }

  if (NON_ROTATING_EMPLOYEES.includes(employee)) {
    return {
      possible: false,
      mode,
      solutions: [],
      elapsedMs: nowMs() - startTime,
      error: `${employee} is fixed staff and cannot swap rotating shifts.`,
    };
  }

  const allEmployees = roster.employees.length > 0 ? roster.employees : Object.keys(roster.rows);
  const initialRows = cloneRosterRows(roster.rows, allEmployees);
  const beforeCounts = countEmployeeShifts(initialRows, employee, monthIsos);

  const { evaluator, error: goalError } = buildGoalEvaluator(input, employee, monthIsos, initialRows);
  if (!evaluator || goalError) {
    return {
      possible: false,
      mode,
      solutions: [],
      elapsedMs: nowMs() - startTime,
      error: goalError ?? 'Invalid solver goal configuration.',
    };
  }

  const initialScore = evaluator.score(initialRows);
  if (initialScore >= evaluator.maxScore && evaluator.maxScore > 0) {
    const targetNorm = countLegalWorkingDaysInMonth(month, year);
    const baselineRep = validateScheduleCompliance(
      initialRows, monthDates, roster, year, month, targetNorm, [], { tier: 0, relaxations: [] }
    );
    return {
      possible: true,
      mode,
      elapsedMs: nowMs() - startTime,
      solutions: [
        {
          id: 'sol-already-optimal',
          label: 'Already Optimal · 0 swaps',
          score: initialScore,
          maxScore: evaluator.maxScore,
          tier: 0,
          isFullyCompliant: baselineRep.isFullyCompliant,
          warnings: [],
          swaps: [],
          finalRows: initialRows,
          beforeCounts,
          afterCounts: beforeCounts,
          summary: `All ${evaluator.maxScore} target(s) are already met — no swaps needed.`,
        },
      ],
    };
  }

  // Precompute history tails & baseline hard violation counts
  const rotatingPartners = allEmployees.filter(
    (emp) => emp !== employee && !NON_ROTATING_EMPLOYEES.includes(emp)
  );
  const historyByEmp: Record<string, string[]> = {};
  const baselineHardByEmp: Record<string, number> = {};
  const baselineCycleByEmp: Record<string, number> = {};
  for (const emp of allEmployees) {
    if (NON_ROTATING_EMPLOYEES.includes(emp)) continue;
    historyByEmp[emp] = getEmployeeHistoryTail(roster, emp, year, month, 6);
    const baseEval = evaluateLocalEmployeeSequence(
      initialRows, emp, monthIsos, historyByEmp[emp]
    );
    baselineHardByEmp[emp] = baseEval.hardViolations;
    baselineCycleByEmp[emp] = baseEval.cycleViolations;
  }

  const baselineCov = checkDailyCoverageOnDates(initialRows, initialRows, allEmployees, monthIsos);
  const baselineCoverageTier: ComplianceTier = baselineCov.tierNeeded;
  const targetNorm = countLegalWorkingDaysInMonth(month, year);
  const baselineValReport = validateScheduleCompliance(
    initialRows, monthDates, roster, year, month, targetNorm, [], { tier: 0, relaxations: [] }
  );

  interface BeamNode {
    rows: Record<string, Record<string, string>>;
    swaps: SolverSwapStep[];
    score: number;
    worstTier: ComplianceTier;
    cyclePenalty: number;
    totalChanges: number;
  }

  const stateKey = (rows: Record<string, Record<string, string>>): string =>
    monthIsos.map((iso) => normShift(rows[employee]?.[iso])).join('|');

  let beam: BeamNode[] = [
    {
      rows: initialRows,
      swaps: [],
      score: initialScore,
      worstTier: 0,
      cyclePenalty: 0,
      totalChanges: 0,
    },
  ];

  const visited = new Map<string, number>();
  visited.set(stateKey(initialRows), 0);

  const collectedCandidates: BeamNode[] = [];
  let evaluatedCount = 0;
  let bestScoreSoFar = initialScore;
  let aborted = false;

  for (let depth = 1; depth <= maxDepth; depth++) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }
    if (nowMs() - startTime >= timeBudgetMs) {
      break;
    }

    const nextCandidates: BeamNode[] = [];

    for (const node of beam) {
      if (signal?.aborted) {
        aborted = true;
        break;
      }
      if (nowMs() - startTime >= timeBudgetMs) break;

      const moves = generateMovesForState(
        node.rows,
        employee,
        rotatingPartners,
        monthIsos,
        allEmployees,
        historyByEmp,
        baselineHardByEmp,
        baselineCycleByEmp,
        baselineCoverageTier,
        evaluator,
        node.cyclePenalty
      );

      for (const mv of moves) {
        evaluatedCount++;

        // Allow non-regressing moves so 2-step chain swaps can unlock better paths
        if (mv.score < node.score) continue;

        const key = stateKey(mv.nextRows);
        const prevBestDepth = visited.get(key);
        // Deduplicate identical employee month vectors at same or worse depth
        if (prevBestDepth !== undefined && prevBestDepth < depth && mv.score <= bestScoreSoFar) {
          continue;
        }
        visited.set(key, depth);

        const { isoDateLabel, from, to, description } = buildStepLabelAndDescription(
          mv.type,
          mv.partner,
          mv.changes
        );

        const step: SolverSwapStep = {
          stepIndex: depth,
          employee,
          otherEmployee: mv.partner,
          isoDateLabel,
          primaryDate: mv.dates[0],
          from,
          to,
          type: mv.type,
          tier: mv.tier,
          status: mv.tier === 0 ? 'good' : 'review',
          description,
          changes: mv.changes,
          rowsAfterStep: mv.nextRows,
        };

        const childNode: BeamNode = {
          rows: mv.nextRows,
          swaps: [...node.swaps, step],
          score: mv.score,
          worstTier: Math.max(node.worstTier, mv.tier) as ComplianceTier,
          cyclePenalty: mv.cyclePenalty,
          totalChanges: node.totalChanges + mv.changes.length,
        };

        if (mv.cyclePenalty === 0 && mv.score > bestScoreSoFar) {
          bestScoreSoFar = mv.score;
        }

        if (mv.cyclePenalty === 0 && mv.score > initialScore) {
          collectedCandidates.push(childNode);
        }
        nextCandidates.push(childNode);

        if (nowMs() - lastYield >= 12) {
          await yieldToEventLoop();
          lastYield = nowMs();
          if (signal?.aborted) {
            aborted = true;
            break;
          }
        }
      }
      if (aborted) break;
    }

    if (aborted || nextCandidates.length === 0) break;

    // Rank candidates for next beam level (prefer cycle-clean states, then higher score)
    nextCandidates.sort((a, b) => {
      if ((a.cyclePenalty === 0) !== (b.cyclePenalty === 0)) {
        return a.cyclePenalty === 0 ? -1 : 1;
      }
      if (b.score !== a.score) return b.score - a.score;
      if (a.cyclePenalty !== b.cyclePenalty) return a.cyclePenalty - b.cyclePenalty;
      if (a.worstTier !== b.worstTier) return a.worstTier - b.worstTier;
      if (a.swaps.length !== b.swaps.length) return a.swaps.length - b.swaps.length;
      return a.totalChanges - b.totalChanges;
    });

    // Keep diverse top beamWidth states
    const nextBeam: BeamNode[] = [];
    const beamKeys = new Set<string>();
    for (const cand of nextCandidates) {
      const sig = `${stateKey(cand.rows)}::${cand.swaps.map((s) => s.otherEmployee).join(',')}`;
      if (beamKeys.has(sig)) continue;
      beamKeys.add(sig);
      nextBeam.push(cand);
      if (nextBeam.length >= beamWidth) break;
    }

    beam = nextBeam;
    onProgress?.({ depth, evaluated: evaluatedCount, bestScore: bestScoreSoFar });

    // Cooperative yield between depths
    await yieldToEventLoop();
    lastYield = nowMs();
  }

  // Deduplicate & rank all improving candidates
  collectedCandidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.worstTier !== b.worstTier) return a.worstTier - b.worstTier;
    if (a.swaps.length !== b.swaps.length) return a.swaps.length - b.swaps.length;
    return a.totalChanges - b.totalChanges;
  });

  const uniqueFinals: BeamNode[] = [];
  const finalSeen = new Set<string>();
  for (const cand of collectedCandidates) {
    const sig = `${stateKey(cand.rows)}::${cand.swaps.map((s) => `${s.otherEmployee}:${s.isoDateLabel}`).join('|')}`;
    if (finalSeen.has(sig)) continue;
    finalSeen.add(sig);
    uniqueFinals.push(cand);
    if (uniqueFinals.length >= maxSolutions * 3) break;
  }

  // Run exact validateScheduleCompliance on top unique final states
  const solutions: SolverSolution[] = [];
  for (let i = 0; i < uniqueFinals.length && solutions.length < maxSolutions; i++) {
    const cand = uniqueFinals[i];
    const exact = validateFinalSchedule(
      cand.rows,
      monthDates,
      roster,
      year,
      month,
      targetNorm,
      baselineValReport.totalViolations
    );

    const afterCounts = countEmployeeShifts(cand.rows, employee, monthIsos);
    const tier = Math.max(cand.worstTier, exact.tier) as ComplianceTier;
    const isOptimal = cand.score >= evaluator.maxScore;
    const swapWord = cand.swaps.length === 1 ? 'swap' : 'swaps';
    const labelPrefix = isOptimal ? 'Optimal' : tier === 0 ? 'Compliant' : `Tier ${tier}`;

    solutions.push({
      id: `sol-${i + 1}`,
      label: `${labelPrefix} · ${cand.swaps.length} ${swapWord}`,
      score: cand.score,
      maxScore: evaluator.maxScore,
      tier,
      isFullyCompliant: exact.isFullyCompliant && tier === 0,
      warnings: exact.warnings,
      swaps: cand.swaps,
      finalRows: cand.rows,
      beforeCounts,
      afterCounts,
      summary: `Achieves ${cand.score}/${evaluator.maxScore} target(s) in ${cand.swaps.length} ${swapWord} (${tier === 0 ? 'Tier 0 compliant' : `Tier ${tier} review`}).`,
    });
  }

  // Final sort by exact compliance & score
  solutions.sort((a, b) => {
    if (a.isFullyCompliant !== b.isFullyCompliant) return a.isFullyCompliant ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    if (a.tier !== b.tier) return a.tier - b.tier;
    return a.swaps.length - b.swaps.length;
  });

  return {
    possible: solutions.length > 0,
    mode,
    solutions,
    elapsedMs: Math.round(nowMs() - startTime),
    aborted,
    error: solutions.length === 0 && !aborted
      ? 'No rule-compliant swap chain was found within the search budget.'
      : undefined,
  };
}
