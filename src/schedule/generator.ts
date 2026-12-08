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
import {
  getActiveTailBlock,
  getEmployeeHistoryTail,
  extractRawHistoryTail
} from './historyUtils';
import { minCostMatching } from './hungarian';
import {
  canDoShift,
  buildDagDayActMasks,
  isDagPathValid,
  solveDagExtremeCount
} from './dagUtils';
import { evaluateOffsetCost } from './costEvaluator';
import { equalizeExactWorkingDays } from './equalizer';
import { validateScheduleCompliance } from './validator';
import { calculateAbsReadjustments } from './readjustment';
import {
  getTierConfig,
  isCoverageFeasibleForTier,
  canSatisfyDailyCapacityForTier
} from '../relaxation';
import {
  ACT_SHIFT,
  shToIdx,
  buildStage3EmpDag,
  createCsrDpBuffers,
  solveCsrDagPath,
  calcCsrPathEdgePen,
  calcCsrPathRest4Count,
  countRowsShort3Blocks,
  countRowsRest4Blocks,
  fastTierCovPenalty,
  checkMonthEndHandoffSafe,
  type EmpDag
} from './stage3Dag';

/**
 * Core Schedule Generation Function
 */
export function generateBalancedSchedule(
  roster: RosterData | null,
  targetYear: number,
  targetMonth: number,
  options: ScheduleBuilderOptions = {}
): GeneratedScheduleResult {
  const startTimeMs = performance.now();
  const timeBudgetMs = options.timeBudgetMs ?? 8000;
  const minTier: ComplianceTier = options.minTier ?? 0;
  const maxTier: ComplianceTier = options.maxTier ?? (options.allowEmergencyTier ? 5 : 3);
  const baseTiers: ComplianceTier[] = options.allowEmergencyTier ? [0, 1, 2, 3, 5] : [0, 1, 2, 3];
  const activeTiers: ComplianceTier[] = baseTiers.filter(
    (t) => t >= minTier && t <= maxTier
  );
  if (activeTiers.length === 0) activeTiers.push(maxTier);
  const safetyMarginMs = Math.min(150, Math.floor(timeBudgetMs * 0.1));
  const totalDeadlineMs = startTimeMs + Math.max(50, timeBudgetMs - safetyMarginMs);

  const seed = options.seed ?? Math.floor(Math.random() * 1000000);
  const targetWorkingDays =
    options.targetWorkingDays ?? countLegalWorkingDaysInMonth(targetMonth, targetYear);
  const dateColumns = buildMonthDateColumns(targetYear, targetMonth);
  const daysCount = dateColumns.length;
  const targetStartIso = `${targetYear}-${String(targetMonth + 1).padStart(2, '0')}-01`;

  // Employees list
  const allEmployees: string[] = (roster?.employees && roster.employees.length > 0)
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

  const excludedSet = new Set(options.excludedEmployees ?? []);
  const activeAllEmployees = allEmployees.filter((emp) => !excludedSet.has(emp));

  const fixedMidEmployees = FIXED_MID_EMPLOYEES.filter((name) => activeAllEmployees.includes(name));
  const fixedWeekdayMAEmployees = FIXED_WEEKDAY_MA_EMPLOYEES.filter((name) => activeAllEmployees.includes(name));
  const rotatingEmployees = activeAllEmployees.filter((name) => !fixedMidEmployees.includes(name) && !fixedWeekdayMAEmployees.includes(name));

  // If the target month already contains pre-planned leave codes (e.g. H8/ABS/CM added while
  // schedule generation was disabled), preserve them and solve around them via readjustment.
  const LEAVE_PRESERVE_CODES = new Set(['H8', 'ABS', 'CM', 'HUP', 'AD']);
  const prePlannedLeaves: Record<string, Record<string, string>> = {};
  let hasPrePlannedLeaves = false;
  if (roster?.rows) {
    for (const emp of activeAllEmployees) {
      const empRow = roster.rows[emp];
      if (!empRow) continue;
      for (const { isoDate } of dateColumns) {
        const code = shiftKey(empRow[isoDate] ?? '');
        if (LEAVE_PRESERVE_CODES.has(code)) {
          if (!prePlannedLeaves[emp]) prePlannedLeaves[emp] = {};
          prePlannedLeaves[emp][isoDate] = code;
          hasPrePlannedLeaves = true;
        }
      }
    }
  }

  if (hasPrePlannedLeaves) {
    const activeSeedRows: Record<string, Record<string, string>> = {};
    for (const emp of activeAllEmployees) {
      activeSeedRows[emp] = {};
      for (const { date, isoDate } of dateColumns) {
        const preserved = prePlannedLeaves[emp]?.[isoDate];
        if (preserved) {
          activeSeedRows[emp][isoDate] = preserved;
        } else if (fixedMidEmployees.includes(emp)) {
          activeSeedRows[emp][isoDate] = isFixedStaffOffDate(date, isoDate) ? 'OFF' : 'MID';
        } else if (fixedWeekdayMAEmployees.includes(emp)) {
          if (isFixedStaffOffDate(date, isoDate)) {
            activeSeedRows[emp][isoDate] = 'OFF';
          } else {
            activeSeedRows[emp][isoDate] = getIsoWeekNumber(date) % 2 === 1 ? 'M' : 'A';
          }
        } else {
          activeSeedRows[emp][isoDate] = 'OFF';
        }
      }
    }

    const proposal = calculateAbsReadjustments(
      activeSeedRows,
      dateColumns,
      roster,
      targetYear,
      targetMonth,
      targetWorkingDays,
      seed,
      options.preferredEmployeeSchedule,
      options.alignmentMode,
      options.excludedEmployees ?? [],
      !!options.allowEmergencyTier,
      options.timeBudgetMs ?? 1500
    );

    const finalRows: Record<string, Record<string, string>> = {};
    for (const emp of allEmployees) {
      if (excludedSet.has(emp)) {
        finalRows[emp] = {};
        for (const { isoDate } of dateColumns) {
          finalRows[emp][isoDate] = 'OFF';
        }
      } else {
        finalRows[emp] = proposal.updatedRows[emp] ?? activeSeedRows[emp];
      }
    }

    const finalTier: ComplianceTier = proposal.tier ?? 0;
    const finalRelax: RelaxationRecord[] = [];
    const finalValidation = validateScheduleCompliance(
      finalRows,
      dateColumns,
      roster,
      targetYear,
      targetMonth,
      targetWorkingDays,
      options.excludedEmployees ?? [],
      { tier: finalTier, relaxations: finalRelax }
    );

    return {
      month: targetMonth,
      year: targetYear,
      daysCount,
      targetWorkingDays,
      dateColumns,
      rows: finalRows,
      validation: finalValidation,
      seed,
      excludedEmployees: options.excludedEmployees ?? [],
      tier: finalTier,
      relaxations: finalRelax,
      needsManualReview: !finalValidation.isFullyCompliant,
      elapsedMs: Math.round(performance.now() - startTimeMs)
    };
  }

  // Balanced 1:1:1 templates with 4-day blocks and 2-day rests across 18-day coprime cycles
  // Strict cyclic direction: A -> M -> N -> A (Afternoon -> Morning -> Night -> Afternoon)
  // Standard density (12/18 = 66.7% work -> ~20-21 work days in 30-31d)
  const STANDARD_TEMPLATES = [
    // Template 0: A -> M -> N -> A
    [
      'A','A','A','A',
      'OFF','OFF',
      'M','M','M','M',
      'OFF','OFF',
      'N','N','N','N',
      'OFF','OFF'
    ],
    // Template 1: M -> N -> A -> M
    [
      'M','M','M','M',
      'OFF','OFF',
      'N','N','N','N',
      'OFF','OFF',
      'A','A','A','A',
      'OFF','OFF'
    ],
    // Template 2: N -> A -> M -> N
    [
      'N','N','N','N',
      'OFF','OFF',
      'A','A','A','A',
      'OFF','OFF',
      'M','M','M','M',
      'OFF','OFF'
    ]
  ];

  // Lower-density 11/18 (61.1% work -> ~18-19 work days in 30-31d) templates preserving A/N=2 and M>=1 coverage
  const LOW_DENSITY_TEMPLATES = [
    [
      'A','A','A','A',
      'OFF','OFF',
      'M','M','M',
      'OFF','OFF','OFF',
      'N','N','N','N',
      'OFF','OFF'
    ],
    [
      'M','M','M',
      'OFF','OFF','OFF',
      'N','N','N','N',
      'OFF','OFF',
      'A','A','A','A',
      'OFF','OFF'
    ],
    [
      'N','N','N','N',
      'OFF','OFF',
      'A','A','A','A',
      'OFF','OFF',
      'M','M','M',
      'OFF','OFF','OFF'
    ]
  ];

  // Larger rotating teams (>= 10) need 3-day N blocks per 18d cycle to avoid 3/2 Night overstaffing
  const LARGE_TEAM_3N_TEMPLATES = [
    [
      'A','A','A','A',
      'OFF','OFF',
      'M','M','M','M',
      'OFF','OFF',
      'N','N','N',
      'OFF','OFF','OFF'
    ],
    [
      'M','M','M','M',
      'OFF','OFF',
      'N','N','N',
      'OFF','OFF','OFF',
      'A','A','A','A',
      'OFF','OFF'
    ],
    [
      'N','N','N',
      'OFF','OFF','OFF',
      'A','A','A','A',
      'OFF','OFF',
      'M','M','M','M',
      'OFF','OFF'
    ]
  ];

  const isLowWorkRatio = (targetWorkingDays / daysCount) < 0.644;
  const BALANCED_TEMPLATES = rotatingEmployees.length >= 10
    ? [...LARGE_TEAM_3N_TEMPLATES, ...STANDARD_TEMPLATES, ...(isLowWorkRatio ? LOW_DENSITY_TEMPLATES : [])]
    : isLowWorkRatio
      ? [...STANDARD_TEMPLATES, ...LOW_DENSITY_TEMPLATES]
      : STANDARD_TEMPLATES;

  // Pre-configured slot sets ensuring optimal coverage across variable team sizes
  const VALID_SLOT_SETS_6 = [
    [0, 1, 4, 6, 10, 14],
    [0, 1, 4, 7, 10, 14],
    [0, 1, 4, 7, 11, 14],
    [0, 1, 4, 7, 11, 15],
    [0, 1, 4, 8, 10, 14],
    [0, 1, 4, 8, 11, 14],
    [0, 1, 4, 8, 11, 15],
    [0, 1, 4, 8, 12, 14],
    [0, 1, 4, 8, 12, 15],
    [0, 1, 5, 6, 10, 14]
  ];

  const VALID_SLOT_SETS_7 = [
    [0, 1, 4, 5, 8, 10, 14],
    [0, 1, 4, 5, 8, 11, 14],
    [0, 1, 4, 5, 8, 11, 15],
    [0, 1, 4, 5, 8, 12, 14],
    [0, 1, 4, 5, 8, 12, 15],
    [0, 1, 4, 5, 9, 10, 14],
    [0, 1, 4, 5, 9, 11, 14],
    [0, 1, 4, 5, 9, 11, 15],
    [0, 1, 4, 5, 9, 12, 14],
    [0, 1, 4, 5, 9, 12, 15]
  ];

  const VALID_SLOT_SETS_8 = [
    [0, 1, 4, 5, 8, 9, 12, 14],
    [0, 1, 4, 5, 8, 9, 12, 15],
    [0, 1, 4, 5, 8, 9, 13, 14],
    [0, 1, 4, 5, 8, 9, 13, 15],
    [0, 1, 4, 5, 8, 10, 12, 14],
    [0, 1, 4, 5, 8, 10, 12, 15],
    [0, 1, 4, 5, 8, 10, 13, 14],
    [0, 1, 4, 5, 8, 10, 13, 15],
    [0, 1, 4, 5, 8, 10, 14, 15],
    [0, 1, 4, 5, 8, 11, 12, 15]
  ];

  const BASE_SLOT_SETS_9 = [
    [0, 2, 4, 6, 8, 10, 12, 14, 16],
    [1, 3, 5, 7, 9, 11, 13, 15, 17],
    [0, 2, 4, 5, 8, 9, 12, 14, 16],
    [0, 2, 4, 5, 8, 10, 12, 14, 16],
    [1, 2, 4, 5, 8, 10, 13, 14, 16],
    [1, 2, 4, 5, 8, 10, 13, 15, 16],
    [1, 2, 4, 5, 9, 10, 13, 14, 16],
    [1, 2, 4, 5, 9, 10, 14, 15, 16],
    [1, 2, 4, 5, 8, 9, 13, 14, 16],
    [1, 2, 4, 5, 8, 9, 14, 15, 16],
    [0, 1, 3, 4, 7, 9, 12, 13, 15],
    [0, 1, 3, 4, 8, 9, 12, 13, 15]
  ];

  const VALID_SLOT_SETS_9: number[][] = [];
  for (const s of BASE_SLOT_SETS_9) {
    for (let shift = 0; shift < 18; shift += 1) {
      const rotated = s.map((x) => (x + shift) % 18).sort((a, b) => a - b);
      const key = rotated.join(',');
      if (!VALID_SLOT_SETS_9.some((existing) => existing.join(',') === key)) {
        VALID_SLOT_SETS_9.push(rotated);
      }
    }
  }

  const VALID_SLOT_SETS_10 = [
    [0, 1, 2, 4, 6, 7, 10, 11, 14, 15],
    [0, 1, 2, 4, 6, 8, 10, 11, 14, 15],
    [0, 1, 2, 4, 6, 8, 10, 12, 14, 15],
    [0, 1, 2, 4, 6, 8, 10, 12, 14, 16],
    [0, 1, 2, 5, 6, 7, 10, 11, 14, 15],
    [0, 1, 2, 5, 6, 8, 10, 11, 14, 15],
    [0, 1, 2, 5, 6, 8, 10, 12, 14, 15],
    [0, 1, 2, 5, 6, 8, 10, 12, 14, 16],
    [0, 1, 2, 5, 6, 9, 10, 11, 14, 15],
    [0, 1, 2, 5, 6, 9, 10, 12, 14, 15]
  ];

  const VALID_SLOT_SETS_11 = [
    [0, 1, 2, 3, 4, 6, 7, 10, 11, 14, 15],
    [0, 1, 2, 4, 6, 8, 10, 11, 13, 14, 17],
    [0, 1, 3, 4, 6, 7, 10, 11, 12, 14, 15],
    [0, 1, 3, 5, 6, 9, 10, 11, 14, 15, 16],
    [0, 1, 4, 5, 6, 9, 10, 11, 13, 15, 17],
    [0, 2, 3, 4, 6, 7, 9, 10, 13, 14, 17],
    [0, 2, 3, 5, 7, 8, 10, 12, 13, 14, 16],
    [0, 2, 4, 5, 6, 8, 10, 11, 14, 15, 17],
    [0, 2, 4, 6, 7, 9, 10, 11, 12, 15, 16],
    [0, 3, 4, 5, 8, 9, 10, 12, 14, 15, 17],
    [1, 2, 3, 4, 6, 8, 10, 12, 14, 15, 17],
    [1, 2, 3, 6, 7, 10, 11, 14, 15, 16, 17],
    [1, 2, 4, 6, 7, 10, 11, 13, 14, 15, 16],
    [1, 2, 5, 6, 9, 10, 13, 14, 15, 16, 17],
    [1, 3, 4, 7, 8, 11, 12, 13, 15, 16, 17],
    [2, 3, 4, 6, 7, 8, 11, 12, 13, 16, 17]
  ];

  const VALID_SLOT_SETS_12 = [
    [0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 14, 15],
    [0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 14, 16],
    [0, 1, 2, 4, 5, 6, 8, 9, 10, 13, 14, 15],
    [0, 1, 2, 4, 5, 6, 8, 9, 10, 13, 14, 16],
    [0, 1, 2, 4, 5, 6, 8, 9, 11, 12, 14, 15],
    [0, 1, 2, 4, 5, 6, 8, 9, 11, 12, 14, 16],
    [0, 1, 2, 4, 5, 6, 8, 9, 11, 12, 15, 16],
    [0, 1, 2, 4, 5, 6, 8, 9, 11, 13, 14, 15],
    [0, 1, 2, 4, 5, 6, 8, 9, 11, 13, 14, 16],
    [0, 1, 2, 4, 5, 6, 8, 9, 11, 13, 15, 16]
  ];

  function getValidSlotSets(count: number): number[][] {
    if (count <= 6) return VALID_SLOT_SETS_6;
    if (count === 7) return VALID_SLOT_SETS_7;
    if (count === 8) return VALID_SLOT_SETS_8;
    if (count === 9) return VALID_SLOT_SETS_9;
    if (count === 10) return VALID_SLOT_SETS_10;
    if (count === 11) return VALID_SLOT_SETS_11;
    if (count === 12) return VALID_SLOT_SETS_12;
    const step = 18 / count;
    return [
      Array.from({ length: count }, (_, i) => Math.floor(i * step) % 18),
      Array.from({ length: count }, (_, i) => (Math.floor(i * step) + 1) % 18)
    ];
  }

  const VALID_SLOT_SETS = getValidSlotSets(rotatingEmployees.length);

  let bestResultRows: Record<string, Record<string, string>> = {};
  let bestReport: ScheduleValidationReport | null = null;
  let bestRelaxations: RelaxationRecord[] = [];
  let bestScoreValue = Infinity;
  let bestShort3 = Infinity;
  let bestHandoffSafe = false;
  let finalSeed = seed;
  const maxStage2EarlyShort3 = Math.max(2, Math.floor(rotatingEmployees.length * 0.35));

  const isMonthEndHandoffSafe = (rows: Record<string, Record<string, string>>): boolean =>
    checkMonthEndHandoffSafe(
      rows,
      rotatingEmployees,
      dateColumns,
      fixedWeekdayMAEmployees,
      targetYear,
      targetMonth
    );

  interface CandidateConfig {
    template: string[];
    slots: number[];
    matching: number[];
    cost: number;
    attemptSeed: number;
    signature: string;
  }

  const templateRotations = BALANCED_TEMPLATES.map((tmpl) =>
    tmpl.map((_, off) => tmpl.map((_, i) => tmpl[(off + i) % tmpl.length][0]).join(''))
  );
  const seenAssignments = new Set<string>();

  const rotatingHistories: Record<string, string[]> = {};
  const rotatingRawHistories: Record<string, string[]> = {};
  const rotatingAnchors: Record<string, string | null> = {};
  rotatingEmployees.forEach((emp) => {
    const hist = getEmployeeHistoryTail(roster, emp, targetYear, targetMonth, 6);
    rotatingHistories[emp] = hist;
    rotatingRawHistories[emp] = extractRawHistoryTail(roster, emp, targetYear, targetMonth, 6);
    rotatingAnchors[emp] = hist.length > 0 ? roster?.rows?.[emp]?.[targetStartIso] ?? null : null;
  });

  const SEED_OFFSETS = [0, 1, 3, 5, 7, 10, 100];

  const fixedAfternoonCoverage = dateColumns.map(({ date, isoDate }) => {
    const dow = date.getDay();
    const isOff = dow === 0 || dow === 6 || ROMANIAN_HOLIDAYS.has(isoDate) || FIXED_STAFF_EXEMPT_OFF_DATES.has(isoDate);
    if (isOff || fixedWeekdayMAEmployees.length === 0) return 0;
    return getIsoWeekNumber(date) % 2 === 0 ? fixedWeekdayMAEmployees.length : 0;
  });

  const getSlotImbalancePenalty = (template: string[], slots: number[]): number => {
    const tLen = template.length;
    let penalty = 0;
    for (let d = 0; d < daysCount; d++) {
      let m = 0;
      let a = fixedAfternoonCoverage[d];
      let n = 0;
      for (const offset of slots) {
        const s = template[(offset + d) % tLen];
        if (s === 'M') m++;
        else if (s === 'A') a++;
        else if (s === 'N') n++;
      }
      if (m < 1) penalty += 1 - m;
      if (a < 2) penalty += 2 - a;
      if (n !== 2) penalty += Math.abs(n - 2);
    }
    return penalty * 40;
  };

  const scoreReport = (rep: ScheduleValidationReport, handoffSafe: boolean) => {
    const legalHard =
      rep.streakViolationCount +
      rep.nightRestViolationCount +
      rep.excessiveRestViolationCount +
      rep.mixedBlockViolationCount +
      rep.workDaysMismatchCount +
      (rep.fixedStaffViolationCount ?? 0);
    return (
      legalHard * 10000 +
      rep.nightOverstaffedDaysCount * 200 +
      rep.understaffedDaysCount * 100 +
      (handoffSafe ? 0 : 500)
    );
  };

  const prefSpec = options.preferredEmployeeSchedule;
  const prefEmpName = prefSpec?.employee ?? '';
  const prefEmpIdx = prefEmpName ? rotatingEmployees.indexOf(prefEmpName) : -1;
  const isDeepAlign = prefEmpIdx !== -1 && options.alignmentMode === 'deep';
  const isStrictAlign = prefEmpIdx !== -1 && (options.alignmentMode === 'strict' || isDeepAlign);
  const stage2DeadlineMs =
    startTimeMs +
    Math.min(isStrictAlign ? 80 : 250, Math.floor(timeBudgetMs * (isStrictAlign ? 0.08 : 0.15)));
  let stage2FoundTier2Safe = false;
  const prefDayArr: string[] =
    prefEmpIdx !== -1
      ? dateColumns.map(({ isoDate }) => (prefSpec?.shifts?.[isoDate] ?? '').trim().toUpperCase())
      : [];
  const prefDayBonus = new Float64Array(daysCount * 4);
  if (prefEmpIdx !== -1) {
    const matchMain = isStrictAlign ? -550 : -220;
    const matchAlt = isStrictAlign ? -500 : -180;
    const misMain = isStrictAlign ? 100 : 40;
    const misAlt = isStrictAlign ? 90 : 35;
    for (let d = 0; d < daysCount; d++) {
      const p = prefDayArr[d];
      const base = d * 4;
      if (p === 'A') {
        prefDayBonus[base + 0] = matchAlt;
        prefDayBonus[base + 1] = misAlt;
        prefDayBonus[base + 2] = misAlt;
        prefDayBonus[base + 3] = misAlt;
      } else if (p === 'M') {
        prefDayBonus[base + 0] = misAlt;
        prefDayBonus[base + 1] = matchAlt;
        prefDayBonus[base + 2] = misAlt;
        prefDayBonus[base + 3] = misAlt;
      } else if (p === 'N') {
        prefDayBonus[base + 0] = misMain;
        prefDayBonus[base + 1] = misMain;
        prefDayBonus[base + 2] = matchMain;
        prefDayBonus[base + 3] = misMain;
      } else if (p === 'OFF') {
        prefDayBonus[base + 0] = misMain;
        prefDayBonus[base + 1] = misMain;
        prefDayBonus[base + 2] = misMain;
        prefDayBonus[base + 3] = matchMain;
      }
    }
  }

  if (!isDeepAlign) {
    for (const sOffset of SEED_OFFSETS) {
      if (bestReport && (stage2FoundTier2Safe || performance.now() >= stage2DeadlineMs || performance.now() >= totalDeadlineMs)) {
        break;
      }
    const effSeed = seed + sOffset;

    const allCandidates: CandidateConfig[] = [];

    // Stage 1: Fast boundary screening across all template and slot configurations (< 10ms)
    for (let t = 0; t < BALANCED_TEMPLATES.length; t++) {
      for (let s = 0; s < VALID_SLOT_SETS.length; s++) {
        const templateIdx = (effSeed + t) % BALANCED_TEMPLATES.length;
        const slotSetIdx = (Math.floor(effSeed / BALANCED_TEMPLATES.length) + s) % VALID_SLOT_SETS.length;
        const template = BALANCED_TEMPLATES[templateIdx];
        const slots = VALID_SLOT_SETS[slotSetIdx];
        const currentAttemptSeed = effSeed + (t * VALID_SLOT_SETS.length + s) * 101;

        const costMatrix: number[][] = [];
        for (let eIdx = 0; eIdx < rotatingEmployees.length; eIdx++) {
          const emp = rotatingEmployees[eIdx];
          const history = rotatingHistories[emp];
          const anchor = rotatingAnchors[emp];
          costMatrix[eIdx] = [];
          for (let sIdx = 0; sIdx < slots.length; sIdx++) {
            costMatrix[eIdx][sIdx] = evaluateOffsetCost(
              history,
              template,
              slots[sIdx],
              emp,
              daysCount,
              anchor,
              currentAttemptSeed,
              targetWorkingDays,
              eIdx === prefEmpIdx ? prefDayArr : undefined
            );
          }
        }

        const matching = minCostMatching(costMatrix);
        let bestCost = getSlotImbalancePenalty(template, slots);
        for (let eIdx = 0; eIdx < rotatingEmployees.length; eIdx++) {
          bestCost += costMatrix[eIdx][matching[eIdx]];
        }

        const signature = matching
          .map((sIdx) => templateRotations[templateIdx][slots[sIdx]])
          .join('|');

        allCandidates.push({
          template,
          slots,
          matching,
          cost: bestCost,
          attemptSeed: currentAttemptSeed,
          signature
        });
      }
    }

    // Sort candidates by boundary cost ascending (strictly legal combinations first)
    allCandidates.sort((a, b) => a.cost - b.cost);

    // Stage 2: Equalize and validate distinct candidate configurations (early exit on minTier compliant + handoffSafe)
    const configLimit = sOffset === 0 ? 48 : 24;
    let tested = 0;

    for (const config of allCandidates) {
      if (bestReport && (stage2FoundTier2Safe || performance.now() >= stage2DeadlineMs || performance.now() >= totalDeadlineMs)) {
        break;
      }
      if (seenAssignments.has(config.signature)) continue;
      seenAssignments.add(config.signature);
      if (++tested > configLimit) break;
      const candidateRows: Record<string, Record<string, string>> = {};
      allEmployees.forEach((emp) => {
        candidateRows[emp] = {};
        if (excludedSet.has(emp)) {
          dateColumns.forEach(({ isoDate }) => {
            candidateRows[emp][isoDate] = 'OFF';
          });
        }
      });

      fixedMidEmployees.forEach((emp) => {
        dateColumns.forEach(({ date, isoDate }) => {
          const dow = date.getDay();
          const isWeekend = dow === 0 || dow === 6;
          const isOff = isWeekend || ROMANIAN_HOLIDAYS.has(isoDate) || FIXED_STAFF_EXEMPT_OFF_DATES.has(isoDate);
          if (isOff) {
            candidateRows[emp][isoDate] = 'OFF';
          } else {
            candidateRows[emp][isoDate] = 'MID';
          }
        });
      });

      fixedWeekdayMAEmployees.forEach((emp) => {
        dateColumns.forEach(({ date, isoDate }) => {
          const dow = date.getDay();
          const isWeekend = dow === 0 || dow === 6;
          const isOff = isWeekend || ROMANIAN_HOLIDAYS.has(isoDate) || FIXED_STAFF_EXEMPT_OFF_DATES.has(isoDate);
          if (isOff) {
            candidateRows[emp][isoDate] = 'OFF';
          } else {
            const weekNum = getIsoWeekNumber(date);
            candidateRows[emp][isoDate] = (weekNum % 2 === 1) ? 'M' : 'A';
          }
        });
      });

      const tLen = config.template.length;
      rotatingEmployees.forEach((emp, eIdx) => {
        const slotOffset = config.slots[config.matching[eIdx]];
        dateColumns.forEach(({ index, isoDate }) => {
          candidateRows[emp][isoDate] = config.template[(slotOffset + index) % tLen];
        });
      });

      equalizeExactWorkingDays(
        candidateRows,
        dateColumns,
        targetWorkingDays,
        roster,
        targetYear,
        targetMonth,
        options.excludedEmployees ?? []
      );
      const candRelax: RelaxationRecord[] = [];
      const testReport = validateScheduleCompliance(
        candidateRows,
        dateColumns,
        roster,
        targetYear,
        targetMonth,
        targetWorkingDays,
        options.excludedEmployees ?? [],
        { tier: minTier, relaxations: candRelax }
      );

      const curHandoffSafe = isMonthEndHandoffSafe(candidateRows);
      const tier2Rep =
        minTier === 2
          ? testReport
          : validateScheduleCompliance(
              candidateRows,
              dateColumns,
              roster,
              targetYear,
              targetMonth,
              targetWorkingDays,
              options.excludedEmployees ?? [],
              { tier: 2 }
            );
      let hardCheckViol = 0;
      if (!tier2Rep.isFullyCompliant && minTier < 3) {
        const hardRep =
          minTier === 3
            ? testReport
            : validateScheduleCompliance(
                candidateRows,
                dateColumns,
                roster,
                targetYear,
                targetMonth,
                targetWorkingDays,
                options.excludedEmployees ?? [],
                { tier: 3 }
              );
        hardCheckViol = hardRep.totalViolations;
      }
      const curShort3 = countRowsShort3Blocks(
        candidateRows,
        rotatingEmployees,
        dateColumns,
        roster,
        targetYear,
        targetMonth
      );
      const curScore =
        hardCheckViol * 10000000 +
        (tier2Rep.isFullyCompliant ? 0 : 100000) +
        scoreReport(tier2Rep, curHandoffSafe) * 10 +
        scoreReport(testReport, curHandoffSafe) +
        curShort3 * 5;

      if (!bestReport || curScore < bestScoreValue) {
        bestResultRows = candidateRows;
        bestReport = testReport;
        bestRelaxations = candRelax;
        bestScoreValue = curScore;
        bestShort3 = curShort3;
        bestHandoffSafe = curHandoffSafe;
        finalSeed = config.attemptSeed;
        if (testReport.isFullyCompliant && curHandoffSafe && curShort3 === 0) {
          break;
        }
        if (minTier < 2 && tier2Rep.isFullyCompliant && curHandoffSafe && curShort3 === 0) {
          stage2FoundTier2Safe = true;
          break;
        }
      }
    }

    if (((bestReport?.isFullyCompliant && bestHandoffSafe) || stage2FoundTier2Safe) && bestShort3 <= maxStage2EarlyShort3) {
      break;
    }
    }
  }

  if (bestReport?.isFullyCompliant && bestHandoffSafe && prefEmpIdx === -1 && bestShort3 <= maxStage2EarlyShort3) {
    return {
      month: targetMonth,
      year: targetYear,
      daysCount,
      targetWorkingDays,
      dateColumns,
      rows: bestResultRows,
      validation: bestReport,
      seed: finalSeed,
      excludedEmployees: options.excludedEmployees ?? [],
      tier: minTier,
      relaxations: bestRelaxations,
      needsManualReview: false,
      elapsedMs: Math.round(performance.now() - startTimeMs)
    };
  }

  const stage2BestRows = bestReport ? bestResultRows : null;
  const stage2BestSeed = finalSeed;

  const tryStage2AtTier = (t: ComplianceTier): GeneratedScheduleResult | null => {
    if (!stage2BestRows) return null;
    const s2Relax: RelaxationRecord[] = [];
    const s2Rep = validateScheduleCompliance(
      stage2BestRows,
      dateColumns,
      roster,
      targetYear,
      targetMonth,
      targetWorkingDays,
      options.excludedEmployees ?? [],
      { tier: t, relaxations: s2Relax }
    );
    if (s2Rep.isFullyCompliant) {
      return {
        month: targetMonth,
        year: targetYear,
        daysCount,
        targetWorkingDays,
        dateColumns,
        rows: stage2BestRows,
        validation: s2Rep,
        seed: stage2BestSeed,
        excludedEmployees: options.excludedEmployees ?? [],
        tier: t,
        relaxations: s2Relax,
        needsManualReview: false,
        elapsedMs: Math.round(performance.now() - startTimeMs)
      };
    }
    return null;
  };

  interface FallbackAttempt {
    rows: Record<string, Record<string, string>>;
    seed: number;
    handoffSafe: boolean;
  }
  const fallbackAttempts: FallbackAttempt[] = [];
  if (stage2BestRows) {
    fallbackAttempts.push({
      rows: stage2BestRows,
      seed: stage2BestSeed,
      handoffSafe: bestHandoffSafe
    });
  }

  // Stage 3: Exact Legal-Trajectory DP + Large Neighborhood Search across active tiers
  if (rotatingEmployees.length > 0 && targetWorkingDays > 0 && targetWorkingDays <= daysCount) {
    const buildEmpDag = (
      history: string[],
      minNonNightRest: number,
      maxShort3: number,
      adjLeaveBefore: boolean,
      maxRest4: number = 2,
      histRestHasLeave: boolean = false,
      allowEmergencyRotation: boolean = false
    ): EmpDag =>
      buildStage3EmpDag(
        history,
        daysCount,
        targetWorkingDays,
        minNonNightRest,
        maxShort3,
        adjLeaveBefore,
        maxRest4,
        histRestHasLeave,
        allowEmergencyRotation
      );

    const csrBufs = createCsrDpBuffers(daysCount);
    const dayCostScratch = csrBufs.dayCost;

    const solveBestPath = (
      dag: EmpDag,
      otherM: Int32Array,
      otherA: Int32Array,
      otherN: Int32Array,
      dayWeights: Float64Array | null,
      noise: Float64Array | null,
      tier: ComplianceTier,
      empIdx?: number,
      preferMinRelax: boolean = false
    ): number[] => {
      const usePref = empIdx !== undefined && empIdx === prefEmpIdx;
      const cfg = getTierConfig(tier);
      const allowN3 = cfg.allowNightOver2;
      const allowGap = cfg.allowCoverageGapMA;
      for (let d = 0; d < daysCount; d++) {
        const m0 = otherM[d];
        const a0 = otherA[d] + fixedAfternoonCoverage[d];
        const n0 = otherN[d];
        const dw = dayWeights ? dayWeights[d] : 1;
        const base = d * 4;
        const rGapA = preferMinRelax && tier === 3 && (m0 === 0 || a0 + 1 < 2) ? 900 : 0;
        const rGapM = preferMinRelax && tier === 3 && a0 < 2 ? 900 : 0;
        const rGapN =
          (preferMinRelax && tier >= 2 && n0 + 1 >= 3 ? 650 : 0) +
          (preferMinRelax && tier === 3 && (m0 === 0 || a0 < 2) ? 900 : 0);
        const rGapOff = preferMinRelax && tier === 3 && (m0 === 0 || a0 < 2) ? 900 : 0;
        dayCostScratch[base + 0] =
          fastTierCovPenalty(m0, a0 + 1, n0, dw, allowN3, allowGap) +
          (noise ? noise[base + 0] : 0) +
          (usePref ? prefDayBonus[base + 0] : 0) +
          rGapA;
        dayCostScratch[base + 1] =
          fastTierCovPenalty(m0 + 1, a0, n0, dw, allowN3, allowGap) +
          (noise ? noise[base + 1] : 0) +
          (usePref ? prefDayBonus[base + 1] : 0) +
          rGapM;
        dayCostScratch[base + 2] =
          fastTierCovPenalty(m0, a0, n0 + 1, dw, allowN3, allowGap) +
          (noise ? noise[base + 2] : 0) +
          (usePref ? prefDayBonus[base + 2] : 0) +
          rGapN;
        dayCostScratch[base + 3] =
          fastTierCovPenalty(m0, a0, n0, dw, allowN3, allowGap) +
          (noise ? noise[base + 3] : 0) +
          (usePref ? prefDayBonus[base + 3] : 0) +
          rGapOff;
      }
      const edgeScale = preferMinRelax ? 6 : 4;
      return solveCsrDagPath(dag, csrBufs, daysCount, edgeScale, 1);
    };

    const buildRowsFromPaths = (paths: number[][]): Record<string, Record<string, string>> => {
      const candidateRows: Record<string, Record<string, string>> = {};
      allEmployees.forEach((emp) => {
        candidateRows[emp] = {};
        if (excludedSet.has(emp)) {
          dateColumns.forEach(({ isoDate }) => {
            candidateRows[emp][isoDate] = 'OFF';
          });
        }
      });
      fixedMidEmployees.forEach((emp) => {
        dateColumns.forEach(({ date, isoDate }) => {
          candidateRows[emp][isoDate] = isFixedStaffOffDate(date, isoDate) ? 'OFF' : 'MID';
        });
      });
      fixedWeekdayMAEmployees.forEach((emp) => {
        dateColumns.forEach(({ date, isoDate }) => {
          candidateRows[emp][isoDate] = isFixedStaffOffDate(date, isoDate)
            ? 'OFF'
            : getIsoWeekNumber(date) % 2 === 1
              ? 'M'
              : 'A';
        });
      });
      rotatingEmployees.forEach((emp, eIdx) => {
        const path = paths[eIdx];
        dateColumns.forEach(({ index, isoDate }) => {
          candidateRows[emp][isoDate] = ACT_SHIFT[path[index]];
        });
      });
      return candidateRows;
    };

    let rngState = (seed ^ 0x9e3779b9) >>> 0;
    const nextRand = (): number => {
      rngState = (rngState + 0x6d2b79f5) >>> 0;
      let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const shuffleStage3 = (arr: number[]): void => {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(nextRand() * (i + 1));
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
      }
    };
    const isStage3PathValid = (dag: EmpDag, path: number[]): boolean =>
      isDagPathValid(dag, path, daysCount);
    const solveStage3ExtremeCount = (dag: EmpDag, targetAct: number, sign: 1 | -1): number =>
      solveDagExtremeCount(dag, daysCount, targetAct, sign);

    const evalCovWeighted = (
      mArr: Int32Array,
      aArr: Int32Array,
      nArr: Int32Array,
      dayWeights: Float64Array | null,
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
        weightedTotal += dayWeights ? fastTierCovPenalty(m, a, n, dayWeights[d], allowN3, allowGap) : baseP;
      }
      return { hard, total, weightedTotal };
    };

    const addPath = (path: number[], sign: number, mArr: Int32Array, aArr: Int32Array, nArr: Int32Array) => {
      for (let d = 0; d < daysCount; d++) {
        const act = path[d];
        if (act === 0) aArr[d] += sign;
        else if (act === 1) mArr[d] += sign;
        else if (act === 2) nArr[d] += sign;
      }
    };

    const buildDayActMasks = (dags: EmpDag[]): Uint8Array[] =>
      buildDagDayActMasks(dags, daysCount);

    const hasSufficientDagCapacity = (
      dags: EmpDag[],
      dayActMasks: Uint8Array[],
      tier: ComplianceTier
    ): boolean => {
      const availM = new Int32Array(daysCount);
      const availTotalA = new Int32Array(daysCount);
      const availN = new Int32Array(daysCount);
      for (let d = 0; d < daysCount; d++) {
        let mCnt = 0;
        let aCnt = fixedAfternoonCoverage[d];
        let nCnt = 0;
        for (let i = 0; i < dayActMasks.length; i++) {
          const mk = dayActMasks[i][d];
          if (mk & 1) aCnt++;
          if (mk & 2) mCnt++;
          if (mk & 4) nCnt++;
        }
        availM[d] = mCnt;
        availTotalA[d] = aCnt;
        availN[d] = nCnt;
      }
      let sumMinA = 0, sumMaxA = 0, sumMinM = 0, sumMaxM = 0, sumMinN = 0, sumMaxN = 0;
      for (let i = 0; i < dags.length; i++) {
        sumMinA += solveStage3ExtremeCount(dags[i], 0, 1);
        sumMaxA += solveStage3ExtremeCount(dags[i], 0, -1);
        sumMinM += solveStage3ExtremeCount(dags[i], 1, 1);
        sumMaxM += solveStage3ExtremeCount(dags[i], 1, -1);
        sumMinN += solveStage3ExtremeCount(dags[i], 2, 1);
        sumMaxN += solveStage3ExtremeCount(dags[i], 2, -1);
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

    const selectStage3RuinGroup = (
      focusDay: number,
      k: number,
      curM: Int32Array,
      curA: Int32Array,
      curN: Int32Array,
      paths: number[][],
      dayActMasks: Uint8Array[],
      tier: ComplianceTier
    ): number[] => {
      shuffleStage3(empPool);
      if (nextRand() < 0.2) {
        return empPool.slice(0, k);
      }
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
      const helpers: number[] = [];
      const capable: number[] = [];
      const others: number[] = [];
      for (let idx = 0; idx < empPool.length; idx++) {
        const e = empPool[idx];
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
        shuffleStage3(partners);
        return [helpers[0], ...partners].slice(0, k);
      }
      if (capable.length > 0) {
        return [...capable, ...others].slice(0, k);
      }
      return empPool.slice(0, k);
    };

    const R = rotatingEmployees.length;
    const LEAVE_CODES = DAG_LEAVE_CODES;
    const stage3EmpData = rotatingEmployees.map((emp) => {
      const rawHist = rotatingRawHistories[emp] ?? [];
      const sanitizedHist = rawHist.map((s) =>
        s === 'HUP' || s === 'H8' || s === 'ABS' || s === 'AD' || s === 'CM' ? 'OFF' : s
      );
      const activeTailWork = getActiveTailBlock(sanitizedHist);
      const idxBefore = rawHist.length - 1 - activeTailWork.length;
      const adjLeaveBefore = idxBefore >= 0 && LEAVE_CODES.has(rawHist[idxBefore]);
      let restTailStart = rawHist.length;
      while (restTailStart > 0 && !['A', 'M', 'N', 'MID'].includes(sanitizedHist[restTailStart - 1])) {
        restTailStart--;
      }
      const histRestHasLeave = rawHist.slice(restTailStart).some((s) => LEAVE_CODES.has(s));
      return { sanitizedHist, adjLeaveBefore, histRestHasLeave };
    });

    const priorBestPaths = stage2BestRows
      ? rotatingEmployees.map((emp) =>
          dateColumns.map(({ isoDate }) => shToIdx(shiftKey(stage2BestRows[emp]?.[isoDate] ?? 'OFF')))
        )
      : [];
    const dayWeights = new Float64Array(daysCount);
    const noise = new Float64Array(daysCount * 4);
    const empPool = Array.from({ length: R }, (_, i) => i);

    let hasDagFallback = false;
    const addQuickDagFallback = (dags: EmpDag[], tier: ComplianceTier, fallbackSeed: number) => {
      if (hasDagFallback || dags.some((g) => !g.feasible)) return;
      const curM = new Int32Array(daysCount);
      const curA = new Int32Array(daysCount);
      const curN = new Int32Array(daysCount);
      const paths: number[][] = new Array(R);
      const order = Array.from({ length: R }, (_, i) => i);
      shuffleStage3(order);
      for (let oi = 0; oi < R; oi++) {
        const eIdx = order[oi];
        for (let k = 0; k < noise.length; k++) noise[k] = nextRand() * 6;
        const p = solveBestPath(dags[eIdx], curM, curA, curN, null, noise, tier, eIdx);
        paths[eIdx] = p;
        addPath(p, 1, curM, curA, curN);
      }
      for (let sweep = 0; sweep < 2; sweep++) {
        let changed = false;
        for (let oi = 0; oi < R; oi++) {
          const eIdx = order[(oi + sweep) % R];
          const oldP = paths[eIdx];
          const before = evalCovWeighted(curM, curA, curN, null, tier).weightedTotal;
          addPath(oldP, -1, curM, curA, curN);
          const newP = solveBestPath(dags[eIdx], curM, curA, curN, null, null, tier, eIdx);
          addPath(newP, 1, curM, curA, curN);
          const after = evalCovWeighted(curM, curA, curN, null, tier).weightedTotal;
          if (after < before) {
            paths[eIdx] = newP;
            changed = true;
          } else if (after > before) {
            addPath(newP, -1, curM, curA, curN);
            addPath(oldP, 1, curM, curA, curN);
          } else {
            paths[eIdx] = newP;
          }
        }
        if (!changed) break;
      }
      const candidateRows = buildRowsFromPaths(paths);
      fallbackAttempts.push({
        rows: candidateRows,
        seed: fallbackSeed,
        handoffSafe: isMonthEndHandoffSafe(candidateRows)
      });
      hasDagFallback = true;
    };

    const countMatchedDays = (rows: Record<string, Record<string, string>>): number => {
      if (prefEmpIdx === -1) return 0;
      const empRow = rows[prefEmpName];
      if (!empRow) return 0;
      let matched = 0;
      for (let d = 0; d < daysCount; d++) {
        const want = prefDayArr[d];
        if (!want) continue;
        const got = (empRow[dateColumns[d].isoDate] ?? 'OFF').trim().toUpperCase();
        if (got === want) matched++;
      }
      return matched;
    };

    const solveIdealPrefPath = (dag: EmpDag, prefNoise: Float64Array | null = null): number[] => {
      for (let d = 0; d < daysCount; d++) {
        const want = prefDayArr[d];
        const base = d * 4;
        for (let a = 0; a < 4; a++) {
          dayCostScratch[base + a] =
            (want && ACT_SHIFT[a] === want ? -1000 : 0) + (prefNoise ? prefNoise[base + a] : 0);
        }
      }
      return solveCsrDagPath(dag, csrBufs, daysCount, 0.2, 0.05);
    };
    const evalPathPrefBonus = (path: number[]): number => {
      if (prefEmpIdx === -1) return 0;
      let sum = 0;
      for (let d = 0; d < daysCount; d++) {
        sum += prefDayBonus[d * 4 + path[d]];
      }
      return sum;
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
    const polishAlignmentPairs = (
      dags: EmpDag[],
      paths: number[][],
      curM: Int32Array,
      curA: Int32Array,
      curN: Int32Array,
      tier: ComplianceTier
    ): void => {
      if (prefEmpIdx === -1) return;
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
          const newPref = solveBestPath(dags[prefEmpIdx], curM, curA, curN, null, null, tier, prefEmpIdx);
          addPath(newPref, 1, curM, curA, curN);
          const newOther = solveBestPath(dags[otherIdx], curM, curA, curN, null, null, tier, otherIdx);
          addPath(newOther, 1, curM, curA, curN);
          const afterHard = evalCovWeighted(curM, curA, curN, null, tier).hard;
          if (afterHard === 0 && countPathMatches(newPref) > oldMatches) {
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

    const calcPathEdgePen = (dag: EmpDag, path: number[]): number =>
      calcCsrPathEdgePen(dag, path, daysCount);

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
        relaxPen += calcPathEdgePen(dags[i], paths[i]) * 6;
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

    const polishColleaguesPostFeas = (
      dags: EmpDag[],
      paths: number[][],
      curM: Int32Array,
      curA: Int32Array,
      curN: Int32Array,
      tier: ComplianceTier,
      deadlineMs: number
    ): void => {
      if (evalCovWeighted(curM, curA, curN, null, tier).hard > 0) return;

      const runColleagueSweeps = (sweeps: number) => {
        for (let sweep = 0; sweep < sweeps; sweep++) {
          let changed = false;
          for (let eIdx = 0; eIdx < R; eIdx++) {
            if (eIdx === prefEmpIdx) continue;
            const oldP = paths[eIdx];
            const before = calcTeamRelaxObj(dags, paths, curM, curA, curN, tier);
            addPath(oldP, -1, curM, curA, curN);
            const newP = solveBestPath(dags[eIdx], curM, curA, curN, null, null, tier, eIdx, true);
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

      runColleagueSweeps(2);
      const othersPool = empPool.filter((e) => e !== prefEmpIdx);
      if (othersPool.length < 2) return;

      // Minimize relaxations (SHORT_BLOCK_3, NIGHT_OVER_2, COVERAGE_GAP) and 4-day rests via 2/3-colleague LNS
      const maxMoves = tier > 0 ? 50 : 20;
      for (let move = 0; move < maxMoves; move++) {
        if (performance.now() >= deadlineMs) break;
        const relaxedEmps: number[] = [];
        for (const i of othersPool) {
          if (calcPathEdgePen(dags[i], paths[i]) > 0) {
            relaxedEmps.push(i);
            continue;
          }
          for (let d = 0; d < daysCount; d++) {
            if (paths[i][d] < 3 && (curN[d] >= 3 || (tier === 3 && (curM[d] === 0 || curA[d] + fixedAfternoonCoverage[d] < 2)))) {
              relaxedEmps.push(i);
              break;
            }
          }
        }
        const targetEmps =
          relaxedEmps.length > 0
            ? relaxedEmps
            : othersPool.filter((i) => calcCsrPathRest4Count(dags[i], paths[i], daysCount) > 0);
        if (targetEmps.length === 0) break;

        const anchor = targetEmps[Math.floor(nextRand() * targetEmps.length)];
        const k = Math.min(othersPool.length, move % 3 === 0 ? 3 : 2);
        const group = [anchor];
        shuffleStage3(othersPool);
        for (const c of othersPool) {
          if (group.length >= k) break;
          if (!group.includes(c)) group.push(c);
        }
        const before = calcTeamRelaxObj(dags, paths, curM, curA, curN, tier);
        const saved = group.map((g) => paths[g]);
        for (const g of group) addPath(paths[g], -1, curM, curA, curN);
        for (let gi = 0; gi < group.length; gi++) {
          const g = group[gi];
          const amp = gi === 0 && move % 2 === 1 ? 50 : 12;
          for (let nk = 0; nk < noise.length; nk++) noise[nk] = nextRand() * amp;
          const np = solveBestPath(dags[g], curM, curA, curN, null, noise, tier, g, true);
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

    let maxPossibleDagMatches = daysCount;
    if (prefEmpIdx !== -1) {
      const topTier = activeTiers[activeTiers.length - 1];
      const maxTierCfg = getTierConfig(topTier);
      const { sanitizedHist, adjLeaveBefore, histRestHasLeave } = stage3EmpData[prefEmpIdx];
      const maxDag = buildEmpDag(
        sanitizedHist,
        maxTierCfg.minRest,
        maxTierCfg.maxShortBlock3PerEmp,
        adjLeaveBefore,
        maxTierCfg.maxRest4PerEmp,
        histRestHasLeave
      );
      if (maxDag.feasible) {
        const idealPath = solveIdealPrefPath(maxDag);
        maxPossibleDagMatches = countPathMatches(idealPath);
      } else {
        maxPossibleDagMatches = 0;
      }
    }

    let strictTier0Winner: { result: GeneratedScheduleResult; matches: number } | null = null;
    let bestStrictWinner: {
      result: GeneratedScheduleResult;
      matches: number;
      tier: ComplianceTier;
      relaxCount: number;
    } | null = null;
    let skipStage3ForCeiling = false;
    if (isStrictAlign && options.minAlignedDays !== undefined && maxPossibleDagMatches < options.minAlignedDays) {
      skipStage3ForCeiling = true;
      for (const t of activeTiers) {
        const s2Hit = tryStage2AtTier(t);
        if (s2Hit) return { ...s2Hit, maxAlignedDays: maxPossibleDagMatches };
      }
    }

    for (let ti = 0; ti < activeTiers.length && !skipStage3ForCeiling; ti++) {
      const tier = activeTiers[ti];
      const cfg = getTierConfig(tier);
      const dags = stage3EmpData.map(({ sanitizedHist, adjLeaveBefore, histRestHasLeave }) =>
        buildEmpDag(
          sanitizedHist,
          cfg.minRest,
          cfg.maxShortBlock3PerEmp,
          adjLeaveBefore,
          cfg.maxRest4PerEmp,
          histRestHasLeave,
          !!cfg.allowEmergencyRotation
        )
      );
      if (dags.some((g) => !g.feasible)) {
        const s2Hit = tryStage2AtTier(tier);
        if (s2Hit) return prefEmpIdx !== -1 ? { ...s2Hit, maxAlignedDays: maxPossibleDagMatches } : s2Hit;
        continue;
      }

      const nowMs = performance.now();
      if (nowMs >= totalDeadlineMs) {
        addQuickDagFallback(dags, tier, seed);
        for (let tj = ti; tj < activeTiers.length; tj++) {
          const s2Hit = tryStage2AtTier(activeTiers[tj]);
          if (s2Hit) return prefEmpIdx !== -1 ? { ...s2Hit, maxAlignedDays: maxPossibleDagMatches } : s2Hit;
        }
        break;
      }

      const remBudgetMs = Math.max(0, totalDeadlineMs - nowMs);
      const tierAllocMs = isStrictAlign
        ? remBudgetMs / Math.max(1, activeTiers.length - ti)
        : (() => {
            const remShares = activeTiers
              .slice(ti)
              .reduce((sum, t) => sum + getTierConfig(t).budgetShare, 0);
            return remShares > 0 ? (remBudgetMs * cfg.budgetShare) / remShares : remBudgetMs;
          })();
      const tierDeadlineMs = Math.min(totalDeadlineMs, nowMs + tierAllocMs);

      const dayActMasks = buildDayActMasks(dags);
      if (!hasSufficientDagCapacity(dags, dayActMasks, tier)) {
        if (ti === activeTiers.length - 1 || !hasDagFallback) {
          addQuickDagFallback(dags, tier, seed);
        }
        const s2Hit = tryStage2AtTier(tier);
        if (s2Hit) return prefEmpIdx !== -1 ? { ...s2Hit, maxAlignedDays: maxPossibleDagMatches } : s2Hit;
        continue;
      }

      const canSeedStage2 =
        priorBestPaths.length === R &&
        priorBestPaths.every((p, idx) => isStage3PathValid(dags[idx], p));
      const tierStoianIdeal =
        prefEmpIdx !== -1
          ? solveIdealPrefPath(dags[prefEmpIdx])
          : null;
      const tierDagMaxMatches = tierStoianIdeal ? countPathMatches(tierStoianIdeal) : 0;
      const numRestarts = isDeepAlign ? 10 : isStrictAlign ? 8 : (tier === 0 ? 6 : 8);
      let compliantRestarts = 0;
      let tierBestMatches = -1;
      let tierBestRelaxCount = Infinity;
      let tierBestWinner: {
        rows: Record<string, Record<string, string>>;
        report: ScheduleValidationReport;
        relaxations: RelaxationRecord[];
        handoffSafe: boolean;
        seed: number;
        score: number;
      } | null = null;

      if (stage2BestRows) {
        const s2Relax: RelaxationRecord[] = [];
        const s2Rep = validateScheduleCompliance(
          stage2BestRows,
          dateColumns,
          roster,
          targetYear,
          targetMonth,
          targetWorkingDays,
          options.excludedEmployees ?? [],
          { tier, relaxations: s2Relax }
        );
        if (s2Rep.isFullyCompliant) {
          const s2Safe = isMonthEndHandoffSafe(stage2BestRows);
          const s2Matches = prefEmpIdx !== -1 ? countMatchedDays(stage2BestRows) : 0;
          const s2Rest4 = countRowsRest4Blocks(
            stage2BestRows,
            rotatingEmployees,
            dateColumns,
            roster,
            targetYear,
            targetMonth
          );
          const s2RelaxWeight = s2Relax.reduce((acc, r) => {
            if (r.rule === 'COVERAGE_GAP') return acc + 900;
            if (r.rule === 'NIGHT_OVER_2') return acc + 650;
            return acc + 400; // SHORT_BLOCK_3
          }, 0);
          tierBestMatches = s2Matches;
          tierBestRelaxCount = s2Relax.length;
          tierBestWinner = {
            rows: stage2BestRows,
            report: s2Rep,
            relaxations: s2Relax,
            handoffSafe: s2Safe,
            seed: stage2BestSeed,
            score: isDeepAlign
              ? -s2Matches * 1000000 + s2Relax.length * 1000 + (s2Safe ? 0 : 100) + s2Rest4 * 2
              : isStrictAlign
                ? -s2Matches * 100000 + (s2Safe ? 0 : 10000) + s2Relax.length * 100 + s2Rest4 * 2
                : (s2Safe ? 0 : 100000) + s2RelaxWeight + s2Rest4 * 12
          };
          if (s2Safe && prefEmpIdx === -1 && s2Relax.length === 0) {
            return {
              month: targetMonth,
              year: targetYear,
              daysCount,
              targetWorkingDays,
              dateColumns,
              rows: tierBestWinner.rows,
              validation: tierBestWinner.report,
              seed: tierBestWinner.seed,
              excludedEmployees: options.excludedEmployees ?? [],
              tier: 0,
              relaxations: [],
              needsManualReview: false,
              elapsedMs: Math.round(performance.now() - startTimeMs)
            };
          }
        }
      }

      for (let restart = 0; restart < numRestarts; restart++) {
        if (performance.now() >= tierDeadlineMs) break;
        if (prefEmpIdx === -1) {
          if (tierBestWinner?.handoffSafe && (tierBestRelaxCount === 0 || compliantRestarts >= 3)) break;
          if (tierBestWinner && (compliantRestarts >= 3 || restart >= 4)) break;
        } else if (!isStrictAlign) {
          if (tierBestWinner?.handoffSafe && compliantRestarts >= 3) break;
          if (tierBestWinner && compliantRestarts >= 4) break;
        } else if (isDeepAlign) {
          if (tierBestWinner?.handoffSafe && tierBestMatches >= tierDagMaxMatches && tierBestRelaxCount === 0) break;
        } else {
          if (tierBestWinner?.handoffSafe && tierBestMatches >= tierDagMaxMatches) break;
        }

        dayWeights.fill(1);
        let paths: number[][] = new Array(R);
        const curM = new Int32Array(daysCount);
        const curA = new Int32Array(daysCount);
        const curN = new Int32Array(daysCount);
        const order = Array.from({ length: R }, (_, i) => i);
        shuffleStage3(order);
        const pinStoian = isStrictAlign && restart < 4 && tierStoianIdeal !== null;

        if (!pinStoian && prefEmpIdx !== -1 && (isStrictAlign || restart % 2 === 1)) {
          const pPos = order.indexOf(prefEmpIdx);
          if (pPos > 0) {
            order[pPos] = order[0];
            order[0] = prefEmpIdx;
          }
        }

        if (pinStoian && tierStoianIdeal) {
          let pinnedPath = tierStoianIdeal;
          if (restart > 0) {
            for (let k = 0; k < noise.length; k++) noise[k] = nextRand() * 450;
            pinnedPath = solveIdealPrefPath(dags[prefEmpIdx], noise);
          }
          paths[prefEmpIdx] = pinnedPath;
          addPath(pinnedPath, 1, curM, curA, curN);
          for (let oi = 0; oi < R; oi++) {
            const eIdx = order[oi];
            if (eIdx === prefEmpIdx) continue;
            for (let k = 0; k < noise.length; k++) noise[k] = nextRand() * (restart === 0 ? 10 : 8);
            const p = solveBestPath(dags[eIdx], curM, curA, curN, null, noise, tier, eIdx);
            paths[eIdx] = p;
            addPath(p, 1, curM, curA, curN);
          }
        } else if (restart === 0 && canSeedStage2) {
          for (let eIdx = 0; eIdx < R; eIdx++) {
            paths[eIdx] = priorBestPaths[eIdx];
            addPath(paths[eIdx], 1, curM, curA, curN);
          }
        } else {
          for (let oi = 0; oi < R; oi++) {
            const eIdx = order[oi];
            if (restart > 0 && oi < 3) {
              for (let k = 0; k < noise.length; k++) noise[k] = nextRand() * 250;
            } else {
              for (let k = 0; k < noise.length; k++) noise[k] = nextRand() * (restart === 0 ? 10 : 8);
            }
            const p = solveBestPath(dags[eIdx], curM, curA, curN, null, noise, tier, eIdx);
            paths[eIdx] = p;
            addPath(p, 1, curM, curA, curN);
          }
        }

        const runSweeps = (maxSweeps: number, useWeights: boolean, skipEmpIdx: number = -1) => {
          const wArr = useWeights ? dayWeights : null;
          for (let sweep = 0; sweep < maxSweeps; sweep++) {
            let changed = false;
            for (let oi = 0; oi < R; oi++) {
              const eIdx = order[(oi + sweep) % R];
              if (eIdx === skipEmpIdx) continue;
              const oldP = paths[eIdx];
              const beforeEval = evalCovWeighted(curM, curA, curN, wArr, tier);
              addPath(oldP, -1, curM, curA, curN);
              const newP = solveBestPath(dags[eIdx], curM, curA, curN, wArr, null, tier, eIdx);
              addPath(newP, 1, curM, curA, curN);
              const afterEval = evalCovWeighted(curM, curA, curN, wArr, tier);
              const beforeExtraPen =
                calcPathEdgePen(dags[eIdx], oldP) * 4 +
                calcCsrPathRest4Count(dags[eIdx], oldP, daysCount) * 12;
              const afterExtraPen =
                calcPathEdgePen(dags[eIdx], newP) * 4 +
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

        if (pinStoian) {
          runSweeps(4, false, prefEmpIdx);
        } else if (prefEmpIdx !== -1 || !(restart === 0 && canSeedStage2)) {
          runSweeps(3, false);
        }

        let curEval = evalCovWeighted(curM, curA, curN, dayWeights, tier);
        let bestRestartHard = curEval.hard;
        let bestRestartTotal = curEval.total;
        let bestRestartPaths = paths.map((p) => p);

        const runSaPhase = (maxSteps: number, skipEmpIdx: number) => {
          let temp = 1600;
          const cool = 0.994;
          for (let step = 0; step < maxSteps && bestRestartHard > 0; step++) {
            if ((step & 15) === 0 && performance.now() >= tierDeadlineMs) break;

            const badDays: number[] = [];
            for (let d = 0; d < daysCount; d++) {
              if (!isCoverageFeasibleForTier(curM[d], curA[d] + fixedAfternoonCoverage[d], curN[d], tier)) {
                badDays.push(d);
              }
            }
            if (badDays.length === 0) break;

            if (step > 0 && step % 35 === 0) {
              for (const bd of badDays) {
                dayWeights[bd] = Math.min(8, dayWeights[bd] + 0.5);
              }
              if (step % 210 === 0) {
                for (let d = 0; d < daysCount; d++) dayWeights[d] = 1 + (dayWeights[d] - 1) * 0.5;
              }
              curEval = evalCovWeighted(curM, curA, curN, dayWeights, tier);
            }

            const focusDay = badDays[Math.floor(nextRand() * badDays.length)];
            const k = Math.min(R, step % 3 === 0 ? 3 : 2);
            let ruinGroup = selectStage3RuinGroup(focusDay, k, curM, curA, curN, paths, dayActMasks, tier);
            if (skipEmpIdx !== -1) {
              ruinGroup = ruinGroup.filter((idx) => idx !== skipEmpIdx);
              if (ruinGroup.length === 0 && R > 1) {
                const alt = order.find((idx) => idx !== skipEmpIdx);
                if (alt !== undefined) ruinGroup = [alt];
              }
            }

            const savedSub: number[][] = ruinGroup.map((idx) => paths[idx]);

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
              const newP = solveBestPath(dags[eIdx], curM, curA, curN, dayWeights, noise, tier, eIdx);
              paths[eIdx] = newP;
              addPath(newP, 1, curM, curA, curN);
            }

            let nextEval = evalCovWeighted(curM, curA, curN, dayWeights, tier);
            const improvedRecord = nextEval.hard < bestRestartHard;
            if (improvedRecord) {
              runSweeps(2, true, skipEmpIdx);
              nextEval = evalCovWeighted(curM, curA, curN, dayWeights, tier);
            }

            const delta = nextEval.weightedTotal - curEval.weightedTotal;
            const accept =
              improvedRecord ||
              delta <= 0 ||
              nextRand() < Math.exp(-delta / Math.max(1, temp));

            if (accept) {
              curEval = nextEval;
              if (
                curEval.hard < bestRestartHard ||
                (curEval.hard === bestRestartHard && curEval.total < bestRestartTotal)
              ) {
                bestRestartHard = curEval.hard;
                bestRestartTotal = curEval.total;
                bestRestartPaths = paths.map((p) => p);
                if (bestRestartHard === 0) break;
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
          if (pinStoian) {
            runSaPhase(1000, prefEmpIdx);
            if (bestRestartHard > 0 && performance.now() < tierDeadlineMs) {
              runSaPhase(400, -1);
            }
          } else {
            runSaPhase(1500, -1);
          }
        }

        paths = bestRestartPaths;
        curM.fill(0);
        curA.fill(0);
        curN.fill(0);
        for (let idx = 0; idx < R; idx++) addPath(paths[idx], 1, curM, curA, curN);
        if (pinStoian && bestRestartHard === 0) {
          runSweeps(2, false, prefEmpIdx);
        } else {
          runSweeps(2, false);
        }
        if (evalCovWeighted(curM, curA, curN, null, tier).hard === 0) {
          if (prefEmpIdx !== -1) {
            polishAlignmentPairs(dags, paths, curM, curA, curN, tier);
          }
          if (prefEmpIdx === -1 || isDeepAlign || !isStrictAlign) {
            polishColleaguesPostFeas(dags, paths, curM, curA, curN, tier, tierDeadlineMs);
          }
        }

        const candidateRows = buildRowsFromPaths(paths);
        const candRelax: RelaxationRecord[] = [];
        const testReport = validateScheduleCompliance(
          candidateRows,
          dateColumns,
          roster,
          targetYear,
          targetMonth,
          targetWorkingDays,
          options.excludedEmployees ?? [],
          { tier, relaxations: candRelax }
        );
        const curHandoffSafe = isMonthEndHandoffSafe(candidateRows);
        fallbackAttempts.push({
          rows: candidateRows,
          seed: seed + restart,
          handoffSafe: curHandoffSafe
        });
        hasDagFallback = true;

        if (testReport.isFullyCompliant) {
          compliantRestarts++;
          const candMatches = prefEmpIdx !== -1 ? countMatchedDays(candidateRows) : 0;
          const candRest4 = countRowsRest4Blocks(
            candidateRows,
            rotatingEmployees,
            dateColumns,
            roster,
            targetYear,
            targetMonth
          );
          const relaxWeight = candRelax.reduce((acc, r) => {
            if (r.rule === 'COVERAGE_GAP') return acc + 900;
            if (r.rule === 'NIGHT_OVER_2') return acc + 650;
            return acc + 400; // SHORT_BLOCK_3
          }, 0);
          const wScore = isDeepAlign
            ? -candMatches * 1000000 + candRelax.length * 1000 + (curHandoffSafe ? 0 : 100) + candRest4 * 2
            : isStrictAlign
              ? -candMatches * 100000 + (curHandoffSafe ? 0 : 10000) + candRelax.length * 100 + candRest4 * 2
              : (curHandoffSafe ? 0 : 100000) + relaxWeight + candRest4 * 12;
          if (!tierBestWinner || wScore < tierBestWinner.score) {
            tierBestMatches = candMatches;
            tierBestRelaxCount = candRelax.length;
            tierBestWinner = {
              rows: candidateRows,
              report: testReport,
              relaxations: candRelax,
              handoffSafe: curHandoffSafe,
              seed: seed + restart,
              score: wScore
            };
            if (
              curHandoffSafe &&
              ((prefEmpIdx === -1 && (tierBestRelaxCount === 0 || compliantRestarts >= 4)) ||
                (prefEmpIdx !== -1 && !isStrictAlign && compliantRestarts >= 3) ||
                (isDeepAlign && tierBestMatches >= tierDagMaxMatches && tierBestRelaxCount === 0) ||
                (!isDeepAlign && isStrictAlign && tierBestMatches >= tierDagMaxMatches))
            ) {
              break;
            }
          }
        }
      }

      if (!hasDagFallback) {
        addQuickDagFallback(dags, tier, seed);
      }

      if (tierBestWinner) {
        let outTier: ComplianceTier = tier;
        let outRelax = tierBestWinner.relaxations;
        let outRep = tierBestWinner.report;
        const actualMaxTier = Math.max(
          minTier,
          outRelax.reduce((mx, r) => Math.max(mx, r.tier), 0)
        ) as ComplianceTier;
        if (actualMaxTier < outTier) {
          const promRelax: RelaxationRecord[] = [];
          const promRep = validateScheduleCompliance(
            tierBestWinner.rows,
            dateColumns,
            roster,
            targetYear,
            targetMonth,
            targetWorkingDays,
            options.excludedEmployees ?? [],
            { tier: actualMaxTier, relaxations: promRelax }
          );
          if (promRep.isFullyCompliant) {
            outTier = actualMaxTier;
            outRelax = promRelax;
            outRep = promRep;
          }
        }

        const tierResult: GeneratedScheduleResult = {
          month: targetMonth,
          year: targetYear,
          daysCount,
          targetWorkingDays,
          dateColumns,
          rows: tierBestWinner.rows,
          validation: outRep,
          seed: tierBestWinner.seed,
          excludedEmployees: options.excludedEmployees ?? [],
          tier: outTier,
          relaxations: outRelax,
          needsManualReview: false,
          elapsedMs: Math.round(performance.now() - startTimeMs),
          maxAlignedDays: prefEmpIdx !== -1 ? maxPossibleDagMatches : undefined
        };
        if (prefEmpIdx === -1) {
          return tierResult;
        }
        const tierMatches = countMatchedDays(tierBestWinner.rows);
        const tierRelaxCount = outRelax.length;
        if (isStrictAlign) {
          const isBetterStrict = isDeepAlign
            ? !bestStrictWinner ||
              tierMatches > bestStrictWinner.matches ||
              (tierMatches === bestStrictWinner.matches && tierRelaxCount < bestStrictWinner.relaxCount) ||
              (tierMatches === bestStrictWinner.matches &&
                tierRelaxCount === bestStrictWinner.relaxCount &&
                outTier < bestStrictWinner.tier)
            : !bestStrictWinner ||
              tierMatches > bestStrictWinner.matches ||
              (tierMatches === bestStrictWinner.matches && outTier < bestStrictWinner.tier);
          if (isBetterStrict) {
            bestStrictWinner = {
              result:
                outTier > 0
                  ? {
                      ...tierResult,
                      alignmentNote: isDeepAlign
                        ? `Deep Align (Tier ${outTier} · ${tierRelaxCount} relaxation${tierRelaxCount === 1 ? '' : 's'})`
                        : `Strict Tier ${outTier} alignment (${tierMatches} matched days)`
                    }
                  : tierResult,
              matches: tierMatches,
              tier: outTier,
              relaxCount: tierRelaxCount
            };
          }
          if (
            isDeepAlign
              ? bestStrictWinner && bestStrictWinner.matches >= maxPossibleDagMatches && bestStrictWinner.relaxCount === 0
              : bestStrictWinner && bestStrictWinner.matches >= maxPossibleDagMatches
          ) {
            break;
          }
          continue;
        }
        if (tier === 0) {
          strictTier0Winner = { result: tierResult, matches: tierMatches };
          continue;
        }
        if (tier === 1 && strictTier0Winner) {
          const gain = tierMatches - strictTier0Winner.matches;
          if (gain >= 3) {
            return {
              ...tierResult,
              alignmentNote: `Rare-3 alignment (+${gain} matched days vs strict Tier 0)`
            };
          }
          return strictTier0Winner.result;
        }
        return strictTier0Winner ? strictTier0Winner.result : tierResult;
      }

      const s2Hit = tryStage2AtTier(tier);
      if (s2Hit) {
        const s2Out: GeneratedScheduleResult =
          prefEmpIdx !== -1 ? { ...s2Hit, maxAlignedDays: maxPossibleDagMatches } : s2Hit;
        if (prefEmpIdx === -1) return s2Out;
        const s2Matches = countMatchedDays(s2Out.rows);
        const s2RelaxCount = s2Out.relaxations?.length ?? 0;
        if (isStrictAlign) {
          const isBetterStrict = isDeepAlign
            ? !bestStrictWinner ||
              s2Matches > bestStrictWinner.matches ||
              (s2Matches === bestStrictWinner.matches && s2RelaxCount < bestStrictWinner.relaxCount) ||
              (s2Matches === bestStrictWinner.matches &&
                s2RelaxCount === bestStrictWinner.relaxCount &&
                tier < bestStrictWinner.tier)
            : !bestStrictWinner ||
              s2Matches > bestStrictWinner.matches ||
              (s2Matches === bestStrictWinner.matches && tier < bestStrictWinner.tier);
          if (isBetterStrict) {
            bestStrictWinner = {
              result:
                tier > 0
                  ? {
                      ...s2Out,
                      alignmentNote: isDeepAlign
                        ? `Deep Align (Tier ${tier} · ${s2RelaxCount} relaxation${s2RelaxCount === 1 ? '' : 's'})`
                        : `Strict Tier ${tier} alignment (${s2Matches} matched days)`
                    }
                  : s2Out,
              matches: s2Matches,
              tier,
              relaxCount: s2RelaxCount
            };
          }
          if (
            isDeepAlign
              ? bestStrictWinner && bestStrictWinner.matches >= maxPossibleDagMatches && bestStrictWinner.relaxCount === 0
              : bestStrictWinner && bestStrictWinner.matches >= maxPossibleDagMatches
          ) {
            break;
          }
          continue;
        }
        if (tier === 0) {
          strictTier0Winner = { result: s2Out, matches: s2Matches };
          continue;
        }
        return strictTier0Winner ? strictTier0Winner.result : s2Out;
      }
    }
    if (bestStrictWinner) {
      return bestStrictWinner.result;
    }
    if (strictTier0Winner) {
      return strictTier0Winner.result;
    }

    // Emergency diagnostic pass (ONLY when minRest=2 failed across all active tiers):
    // Try allowing minNonNightRest=1 with heavy penalty (250) so that if a month is infeasible without
    // a 1-day rest, we return needsManualReview=true and pinpoint the exact forced day(s)/employee(s).
    if (!skipStage3ForCeiling) {
      const emergDags = stage3EmpData.map(({ sanitizedHist, adjLeaveBefore, histRestHasLeave }) =>
        buildEmpDag(sanitizedHist, 1, 1, adjLeaveBefore, 2, histRestHasLeave)
      );
      if (emergDags.every((g) => g.feasible)) {
        const emergTier: ComplianceTier = maxTier;
        const emergMasks = buildDayActMasks(emergDags);
        const emergEndMs = performance.now() + 450;
        for (let r = 0; r < 3 && performance.now() < emergEndMs; r++) {
          const curM = new Int32Array(daysCount);
          const curA = new Int32Array(daysCount);
          const curN = new Int32Array(daysCount);
          const paths: number[][] = new Array(R);
          const order = Array.from({ length: R }, (_, i) => i);
          shuffleStage3(order);
          for (let oi = 0; oi < R; oi++) {
            const eIdx = order[oi];
            for (let k = 0; k < noise.length; k++) noise[k] = nextRand() * (oi < 3 ? 180 : 10);
            paths[eIdx] = solveBestPath(emergDags[eIdx], curM, curA, curN, null, noise, emergTier, eIdx, true);
            addPath(paths[eIdx], 1, curM, curA, curN);
          }
          dayWeights.fill(1);
          let curEv = evalCovWeighted(curM, curA, curN, dayWeights, emergTier);
          let bestH = curEv.hard;
          let bestP = paths.map((p) => p);
          let temp = 1400;
          for (let step = 0; step < 900 && bestH > 0; step++) {
            if ((step & 15) === 0 && performance.now() >= emergEndMs) break;
            const badDays: number[] = [];
            for (let d = 0; d < daysCount; d++) {
              if (!isCoverageFeasibleForTier(curM[d], curA[d] + fixedAfternoonCoverage[d], curN[d], emergTier)) {
                badDays.push(d);
              }
            }
            if (badDays.length === 0) break;
            if (step > 0 && step % 35 === 0) {
              for (const bd of badDays) dayWeights[bd] = Math.min(8, dayWeights[bd] + 0.5);
              curEv = evalCovWeighted(curM, curA, curN, dayWeights, emergTier);
            }
            const focusDay = badDays[Math.floor(nextRand() * badDays.length)];
            const ruinGroup = selectStage3RuinGroup(focusDay, Math.min(R, 3), curM, curA, curN, paths, emergMasks, emergTier);
            const saved = ruinGroup.map((idx) => paths[idx]);
            for (const idx of ruinGroup) addPath(paths[idx], -1, curM, curA, curN);
            const amp = Math.min(300, temp * 0.3);
            for (const idx of ruinGroup) {
              for (let nk = 0; nk < noise.length; nk++) noise[nk] = nextRand() * amp;
              paths[idx] = solveBestPath(emergDags[idx], curM, curA, curN, dayWeights, noise, emergTier, idx);
              addPath(paths[idx], 1, curM, curA, curN);
            }
            const nxtEv = evalCovWeighted(curM, curA, curN, dayWeights, emergTier);
            if (nxtEv.hard < bestH || nxtEv.weightedTotal <= curEv.weightedTotal || nextRand() < Math.exp(-(nxtEv.weightedTotal - curEv.weightedTotal) / Math.max(1, temp))) {
              curEv = nxtEv;
              if (curEv.hard < bestH) {
                bestH = curEv.hard;
                bestP = paths.map((p) => p);
              }
            } else {
              for (let gi = 0; gi < ruinGroup.length; gi++) {
                addPath(paths[ruinGroup[gi]], -1, curM, curA, curN);
                paths[ruinGroup[gi]] = saved[gi];
                addPath(saved[gi], 1, curM, curA, curN);
              }
            }
            temp *= 0.994;
          }
          curM.fill(0);
          curA.fill(0);
          curN.fill(0);
          for (let idx = 0; idx < R; idx++) addPath(bestP[idx], 1, curM, curA, curN);
          if (bestH === 0) {
            polishColleaguesPostFeas(emergDags, bestP, curM, curA, curN, emergTier, emergEndMs);
          }
          const emergRows = buildRowsFromPaths(bestP);
          fallbackAttempts.push({
            rows: emergRows,
            seed: seed + 900 + r,
            handoffSafe: isMonthEndHandoffSafe(emergRows)
          });
          if (bestH === 0) break;
        }
      }
    }
  }

  // No active tier achieved totalViolations === 0 (or Stage 3 skipped):
  // pick best attempt prioritizing 0 catastrophic H1-H8 violations (norm/streak/post-Night/coverage),
  // isolating any unavoidable 1-day rest for manual review.
  let chosenFallback: FallbackAttempt | null = null;
  let chosenScore = Infinity;
  for (const att of fallbackAttempts) {
    const hardRep = validateScheduleCompliance(
      att.rows,
      dateColumns,
      roster,
      targetYear,
      targetMonth,
      targetWorkingDays,
      options.excludedEmployees ?? [],
      { tier: 3 }
    );
    const maxRep = maxTier === 3
      ? hardRep
      : validateScheduleCompliance(
          att.rows,
          dateColumns,
          roster,
          targetYear,
          targetMonth,
          targetWorkingDays,
          options.excludedEmployees ?? [],
          { tier: maxTier }
        );
    const forced1dRestCount = hardRep.warnings.filter((w) => w.includes('has 1-day OFF rest')).length;
    const postNightHard = Math.max(0, hardRep.nightRestViolationCount - forced1dRestCount);
    const hardLegal =
      hardRep.streakViolationCount +
      postNightHard +
      hardRep.excessiveRestViolationCount +
      hardRep.mixedBlockViolationCount +
      hardRep.workDaysMismatchCount +
      (hardRep.fixedStaffViolationCount ?? 0);
    const covTier3 = hardRep.understaffedDaysCount + hardRep.nightOverstaffedDaysCount;
    const sc =
      hardLegal * 1e9 +
      covTier3 * 1e6 +
      forced1dRestCount * 1e4 +
      maxRep.totalViolations * 100 +
      (att.handoffSafe ? 0 : 1);
    if (!chosenFallback || sc < chosenScore) {
      chosenFallback = att;
      chosenScore = sc;
    }
  }

  const finalRows = chosenFallback?.rows ?? bestResultRows;
  const finalOutSeed = chosenFallback?.seed ?? finalSeed;
  const finalRelax: RelaxationRecord[] = [];
  const validation = validateScheduleCompliance(
    finalRows,
    dateColumns,
    roster,
    targetYear,
    targetMonth,
    targetWorkingDays,
    options.excludedEmployees ?? [],
    { tier: maxTier, relaxations: finalRelax }
  );

  return {
    month: targetMonth,
    year: targetYear,
    daysCount,
    targetWorkingDays,
    dateColumns,
    rows: finalRows,
    validation,
    seed: finalOutSeed,
    excludedEmployees: options.excludedEmployees ?? [],
    tier: maxTier,
    relaxations: finalRelax,
    needsManualReview: !validation.isFullyCompliant,
    elapsedMs: Math.round(performance.now() - startTimeMs)
  };
}
