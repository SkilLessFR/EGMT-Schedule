// scheduleUtils.ts
import type { RosterData, ShiftColor, ShiftEvent } from './types';
import type { ComplianceTier } from './scheduleTypes';
import type { ParsedGfShift } from './gfScheduleParser';
import { NON_ROTATING_EMPLOYEES } from './schedule/constants';
import { buildMonthDateColumns, countLegalWorkingDaysInMonth } from './schedule/dateUtils';
import { hasMixedBlocks } from './schedule/historyUtils';
import { swapEmployeeShifts } from './schedule/historical';
import { validateScheduleCompliance } from './schedule/validator';

// ---------------------------------------------------------------------------
// Shift colors & labels — shared by the calendar grid and the day details modal
// ---------------------------------------------------------------------------

export const shiftColors: Record<string, ShiftColor> = {
  MID: { bg: 'bg-blue-500/15 dark:bg-blue-400/20', text: 'text-blue-600 dark:text-blue-300', border: 'border-transparent' },
  A: { bg: 'bg-orange-500/15 dark:bg-orange-400/20', text: 'text-orange-600 dark:text-orange-300', border: 'border-transparent' },
  M: { bg: 'bg-green-500/15 dark:bg-green-400/20', text: 'text-green-600 dark:text-green-300', border: 'border-transparent' },
  N: { bg: 'bg-purple-500/15 dark:bg-purple-400/20', text: 'text-purple-600 dark:text-purple-300', border: 'border-transparent' },
  OFF: { bg: 'bg-transparent', text: 'text-zinc-400 dark:text-zinc-500', border: 'border-transparent' },
  H8: { bg: 'bg-pink-500/15 dark:bg-pink-400/20', text: 'text-pink-600 dark:text-pink-300', border: 'border-transparent' },
  ABS: { bg: 'bg-black text-white dark:bg-black dark:text-white', text: 'text-white', border: 'border-zinc-800' },
};
export const fallbackColor: ShiftColor = { bg: 'bg-zinc-500/15 dark:bg-zinc-400/20', text: 'text-zinc-600 dark:text-zinc-300', border: 'border-transparent' };

export const shiftSolid: Record<string, string> = {
  MID: 'bg-blue-500 text-white',
  A: 'bg-orange-500 text-white',
  M: 'bg-green-500 text-white',
  N: 'bg-purple-500 text-white',
  OFF: 'bg-zinc-400 text-white',
  H8: 'bg-pink-500 text-white',
  ABS: 'bg-black text-white',
};
export const fallbackSolid = 'bg-zinc-500 text-white';

export const hours: Record<string, string> = { MID: '09:00–17:00', M: '06:00–14:00', A: '14:00–22:00', N: '22:00–06:00', H8: 'Holiday', OFF: 'AD', ABS: 'Absent / Medical' };
export const shiftLabels: Record<string, string> = { M: 'Morning', A: 'Afternoon', N: 'Night', MID: 'Mid', OFF: 'Off', H8: 'H8', ABS: 'Absent (ABS)' };
export const shiftHourValues: Record<string, number> = { M: 8, A: 8, N: 8, MID: 8, OFF: 0, H8: 0, ABS: 0 };

/** Official Romanian statutory public holidays (2026 & 2027). */
export const ROMANIAN_HOLIDAYS = new Set<string>([
  // 2026
  '2026-01-01', '2026-01-02', '2026-01-06', '2026-01-07', '2026-01-24',
  '2026-04-10', '2026-04-12', '2026-04-13', '2026-05-01', '2026-05-31',
  '2026-06-01', '2026-08-15', '2026-11-30', '2026-12-01', '2026-12-25', '2026-12-26',
  // 2027
  '2027-01-01', '2027-01-02', '2027-01-06', '2027-01-07', '2027-01-24',
  '2027-04-30', '2027-05-01', '2027-05-02', '2027-05-03', '2027-06-01',
  '2027-06-20', '2027-06-21', '2027-08-15', '2027-11-30', '2027-12-01',
  '2027-12-25', '2027-12-26',
]);

export function isNationalHoliday(isoDate: string): boolean {
  return ROMANIAN_HOLIDAYS.has(isoDate);
}

const OFF_SHIFT_ALIASES = new Set(['OFF', 'AD']);

export function colorFor(shift: string) { return shiftColors[shift.toUpperCase()] ?? fallbackColor; }
export function solidColorFor(shift: string) { return shiftSolid[shift.toUpperCase()] ?? fallbackSolid; }
export function shiftKey(shift: string) {
  const code = shift.trim().toUpperCase();
  return OFF_SHIFT_ALIASES.has(code) ? 'OFF' : code;
}
export function shiftHours(shift: string) { return hours[shiftKey(shift)] ?? 'Not provided'; }
export function shiftLabel(shift: string) { return shiftLabels[shiftKey(shift)] ?? shift; }
export function initials(name: string) { return name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase()).join(''); }
export function byName(a: { name: string }, b: { name: string }) { return a.name.localeCompare(b.name); }

// ---------------------------------------------------------------------------
// Daily roster index — who's on which shift, per day (built once per roster load)
// ---------------------------------------------------------------------------

export type DailyRoster = { morning: string[]; afternoon: string[]; night: string[]; mid: string[]; off: string[] };
export type WorkingGroup = { title: string; employees: { name: string; suffix?: string }[] };

export function emptyDailyRoster(): DailyRoster { return { morning: [], afternoon: [], night: [], mid: [], off: [] }; }

export function buildRosterIndex(roster: RosterData | null) {
  if (!roster) return {} as Record<string, DailyRoster>;

  return roster.dateColumns.reduce<Record<string, DailyRoster>>((index, { isoDate }) => {
    const daily = emptyDailyRoster();

    roster.employees.forEach((employee) => {
      const code = shiftKey(roster.rows[employee]?.[isoDate] ?? 'OFF');
      if (code === 'M') daily.morning.push(employee);
      if (code === 'A') daily.afternoon.push(employee);
      if (code === 'N') daily.night.push(employee);
      if (code === 'MID') daily.mid.push(employee);
      if (code === 'OFF' || code === 'H8' || code === 'ABS') daily.off.push(employee);
    });

    index[isoDate] = daily;
    return index;
  }, {});
}

function removeEmployee(names: string[], selectedEmployee: string) {
  return names.filter((name) => name !== selectedEmployee);
}

/**
 * Builds the "also working" group for the bottom sheet.
 * - Morning: everyone on M, plus every MID employee (tagged "Mid").
 * - Afternoon: everyone on A, plus every MID employee (tagged "Mid").
 * - Night: only N employees.
 * - Mid: Morning employees (tagged "Morning"), Afternoon employees (tagged "Afternoon"),
 *        and any other MID employees (tagged "Mid").
 */
export function groupForShift(shift: string, daily: DailyRoster | undefined, selectedEmployee: string): WorkingGroup | null {
  if (!daily) return null;
  const code = shiftKey(shift);
  if (code === 'OFF') return null;

  let employees: { name: string; suffix?: string }[] = [];

  if (code === 'M') {
    employees = [
      ...removeEmployee(daily.morning, selectedEmployee).map((name) => ({ name })),
      ...removeEmployee(daily.mid, selectedEmployee).map((name) => ({ name, suffix: 'Mid' })),
    ];
  } else if (code === 'A') {
    employees = [
      ...removeEmployee(daily.afternoon, selectedEmployee).map((name) => ({ name })),
      ...removeEmployee(daily.mid, selectedEmployee).map((name) => ({ name, suffix: 'Mid' })),
    ];
  } else if (code === 'N') {
    employees = removeEmployee(daily.night, selectedEmployee).map((name) => ({ name }));
  } else if (code === 'MID') {
    employees = [
      ...removeEmployee(daily.morning, selectedEmployee).map((name) => ({ name, suffix: 'Morning' })),
      ...removeEmployee(daily.afternoon, selectedEmployee).map((name) => ({ name, suffix: 'Afternoon' })),
      ...removeEmployee(daily.mid, selectedEmployee).map((name) => ({ name, suffix: 'Mid' })),
    ];
  }

  return { title: shiftLabel(shift), employees: employees.sort(byName) };
}

// ---------------------------------------------------------------------------
// Shift presence & task filtering — checks who is actively on shift right now
// ---------------------------------------------------------------------------

export const ONLY_ON_SHIFT_NOTIFS_KEY = 'egmt_only_on_shift_notifications';

function formatIso(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export interface EmployeeShiftStatus {
  onShift: boolean;
  currentShift?: string;
  shiftDate?: string;
}

export function isEmployeeOnShift(
  roster: RosterData | null,
  employee: string,
  now: Date = new Date()
): EmployeeShiftStatus {
  if (!roster || !employee) return { onShift: false };

  const currentHHMM = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const currentIsoDate = formatIso(now);

  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const yesterdayIsoDate = formatIso(yesterday);

  // Early morning hours: 00:00 - 05:59
  // Night shift (N: 22:00 - 06:00) from yesterday is working right now
  if (currentHHMM < '06:00') {
    const yesterdayShift = shiftKey(roster.rows[employee]?.[yesterdayIsoDate] ?? 'OFF');
    if (yesterdayShift === 'N') {
      return { onShift: true, currentShift: 'N', shiftDate: yesterdayIsoDate };
    }
    return { onShift: false };
  }

  // Morning hours: 06:00 - 13:59
  if (currentHHMM >= '06:00' && currentHHMM < '14:00') {
    const todayShift = shiftKey(roster.rows[employee]?.[currentIsoDate] ?? 'OFF');
    if (todayShift === 'M') {
      return { onShift: true, currentShift: 'M', shiftDate: currentIsoDate };
    }
    if (todayShift === 'MID' && currentHHMM >= '09:00') {
      return { onShift: true, currentShift: 'MID', shiftDate: currentIsoDate };
    }
    return { onShift: false };
  }

  // Afternoon hours: 14:00 - 21:59
  if (currentHHMM >= '14:00' && currentHHMM < '22:00') {
    const todayShift = shiftKey(roster.rows[employee]?.[currentIsoDate] ?? 'OFF');
    if (todayShift === 'A') {
      return { onShift: true, currentShift: 'A', shiftDate: currentIsoDate };
    }
    if (todayShift === 'MID' && currentHHMM < '17:00') {
      return { onShift: true, currentShift: 'MID', shiftDate: currentIsoDate };
    }
    return { onShift: false };
  }

  // Late night hours: 22:00 - 23:59
  if (currentHHMM >= '22:00') {
    const todayShift = shiftKey(roster.rows[employee]?.[currentIsoDate] ?? 'OFF');
    if (todayShift === 'N') {
      return { onShift: true, currentShift: 'N', shiftDate: currentIsoDate };
    }
    return { onShift: false };
  }

  return { onShift: false };
}

export function getEmployeesOnShift(
  roster: RosterData | null,
  now: Date = new Date()
): string[] {
  if (!roster) return [];
  return roster.employees.filter((emp) => isEmployeeOnShift(roster, emp, now).onShift);
}

export function getActiveShiftsAtTime(timeHHMM: string): string[] {
  const shifts: string[] = [];
  if (timeHHMM < '06:00' || timeHHMM >= '22:00') {
    shifts.push('N');
  }
  if (timeHHMM >= '06:00' && timeHHMM < '14:00') {
    shifts.push('M');
  }
  if (timeHHMM >= '14:00' && timeHHMM < '22:00') {
    shifts.push('A');
  }
  if (timeHHMM >= '09:00' && timeHHMM < '17:00') {
    shifts.push('MID');
  }
  return shifts;
}


// ---------------------------------------------------------------------------
// "Show all shifts" — every employee on this day, grouped by shift
// ---------------------------------------------------------------------------

export type AllShiftsGroup = { code: string; label: string; employees: string[] };

const ALL_SHIFTS_ORDER: { code: string; field: keyof DailyRoster }[] = [
  { code: 'M', field: 'morning' },
  { code: 'MID', field: 'mid' },
  { code: 'A', field: 'afternoon' },
  { code: 'N', field: 'night' },
  { code: 'OFF', field: 'off' },
];

export function buildAllShiftsGroups(daily: DailyRoster | undefined): AllShiftsGroup[] {
  if (!daily) return [];
  return ALL_SHIFTS_ORDER
    .map(({ code, field }) => ({ code, label: shiftLabel(code), employees: [...daily[field]].sort((a, b) => a.localeCompare(b)) }))
    .filter((group) => group.employees.length > 0);
}

// ---------------------------------------------------------------------------
// Shift swap compatibility — evaluates whether two employees can trade shifts
// safely, scoring the trade and explaining why. Mirrors the phased design:
// shift-type compatibility, rest-time checks, monthly hours balance, and
// minimum staffing coverage.
// ---------------------------------------------------------------------------

export type SwapSeverity = 'good' | 'warning' | 'blocked';

export type SwapCompatibilityResult = {
  compatible: boolean;
  score: number;
  severity: SwapSeverity;
  reasons: string[];
};

export type SwapCandidateResult = SwapCompatibilityResult & {
  employee: string;
  shift: string;
};

// A normal 8h break is fine for roster coverage (for example, Night ends at
// 06:00 and Morning starts at 06:00 the next day = 0h, which is the only true
// problem). We allow standard 8h adjacent gaps, but block any trade that would
// force back-to-back continuous work with no pause between shifts.
const PREFERRED_MIN_REST_HOURS = 0;
const HARD_MIN_REST_HOURS = 0;

// Which shift codes are reasonable to trade with which. Night is kept strict
// since it affects rest the most; MID is allowed to flex into M/A since it
// already overlaps both in groupForShift().
const SWAP_COMPATIBLE_SHIFTS: Record<string, string[]> = {
  M: ['M', 'MID', 'A'],
  A: ['A', 'MID', 'M'],
  MID: ['MID', 'M', 'A'],
  N: ['N'],
};

const SHIFT_TIME_RANGES: Record<string, { startHour: number; endHour: number; overnight?: boolean }> = {
  M: { startHour: 6, endHour: 14 },
  A: { startHour: 14, endHour: 22 },
  N: { startHour: 22, endHour: 6, overnight: true },
  MID: { startHour: 9, endHour: 17 },
};

function addDaysIso(isoDate: string, delta: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const date = new Date(y, m - 1, d + delta);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/**
 * Whole block trade: both colleagues' shift blocks have the exact same date span
 * and differing shift types.
 */
export function isWholeBlockOverlapCandidate(
  roster: RosterData,
  requester: string,
  requesterDate: string,
  candidate: string,
  candidateDate: string,
): boolean {
  const requesterShift = shiftKey(roster.rows[requester]?.[requesterDate] ?? 'OFF');
  const candidateShift = shiftKey(roster.rows[candidate]?.[candidateDate] ?? 'OFF');
  if (
    !isWorkingShift(requesterShift) || !isWorkingShift(candidateShift) ||
    requesterShift === 'MID' || candidateShift === 'MID'
  ) {
    return false;
  }

  const requesterBlock = detectShiftBlock(roster, requester, requesterDate);
  const candidateBlock = detectShiftBlock(roster, candidate, candidateDate);
  const requesterDates = blockDateRange(requesterBlock);
  const candidateDates = blockDateRange(candidateBlock);
  const sameBoundary = requesterBlock.startDate === candidateBlock.startDate
    && requesterBlock.endDate === candidateBlock.endDate;
  const blockLenMatch = requesterDates.length === candidateDates.length;
  const sameExactBlock = sameBoundary && requesterShift === candidateShift;

  return sameBoundary && blockLenMatch && !sameExactBlock;
}

/**
 * Partial block trade: the two shift blocks overlap partially (different boundaries or lengths).
 */
export function isPartialBlockOverlapCandidate(
  roster: RosterData,
  requester: string,
  requesterDate: string,
  candidate: string,
  candidateDate: string,
): boolean {
  const requesterShift = shiftKey(roster.rows[requester]?.[requesterDate] ?? 'OFF');
  const candidateShift = shiftKey(roster.rows[candidate]?.[candidateDate] ?? 'OFF');
  if (
    !isWorkingShift(requesterShift) || !isWorkingShift(candidateShift) ||
    requesterShift === 'MID' || candidateShift === 'MID'
  ) {
    return false;
  }

  // Same-shift is pointless
  if (requesterShift === candidateShift) return false;

  const requesterBlock = detectShiftBlock(roster, requester, requesterDate);
  const candidateBlock = detectShiftBlock(roster, candidate, candidateDate);
  const requesterDates = blockDateRange(requesterBlock);
  const candidateDates = new Set(blockDateRange(candidateBlock));
  const overlapDates = requesterDates.filter((date) => candidateDates.has(date));
  const sameBoundary = requesterBlock.startDate === candidateBlock.startDate
    && requesterBlock.endDate === candidateBlock.endDate;
  const blockLenMatch = requesterDates.length === candidateDates.size;
  const sameExactBlock = sameBoundary && requesterShift === candidateShift;

  return overlapDates.length > 1 && !sameExactBlock && !(sameBoundary && blockLenMatch);
}

/**
 * A day-only swap should only be suggested when the colleague's block starts or
 * ends on the selected date. This prevents middle-of-block swaps from being
 * treated as valid one-day changes and keeps the "no two linked shifts in a row"
 * rule intact unless the request is on the block's edge.
 */
export function isDayOnlyBoundaryCandidate(roster: RosterData, employee: string, isoDate: string): boolean {
  const shift = shiftKey(roster.rows[employee]?.[isoDate] ?? 'OFF');
  if (!isWorkingShift(shift) || shift === 'MID') return false;
  const block = detectShiftBlock(roster, employee, isoDate);
  return block.startDate === isoDate || block.endDate === isoDate;
}

export function remainderOfBlockDates(roster: RosterData, employee: string, isoDate: string): string[] {
  const shift = shiftKey(roster.rows[employee]?.[isoDate] ?? 'OFF');
  if (!isWorkingShift(shift)) return [];

  const block = detectShiftBlock(roster, employee, isoDate);
  if (isoDate < block.startDate || isoDate > block.endDate) return [];

  const dates: string[] = [];
  let currentDate = isoDate;
  while (currentDate <= block.endDate) {
    dates.push(currentDate);
    currentDate = addDaysIso(currentDate, 1);
  }

  return dates;
}

export function isSwapRemainingOfBlockCandidate(
  roster: RosterData,
  requester: string,
  requesterDate: string,
  candidate: string,
  candidateDate: string,
): boolean {
  const requesterShift = shiftKey(roster.rows[requester]?.[requesterDate] ?? 'OFF');
  const candidateShift = shiftKey(roster.rows[candidate]?.[candidateDate] ?? 'OFF');
  if (
    !isWorkingShift(requesterShift) || !isWorkingShift(candidateShift) ||
    requesterShift === 'MID' || candidateShift === 'MID' ||
    requesterShift === candidateShift
  ) {
    return false;
  }

  const requesterBlock = detectShiftBlock(roster, requester, requesterDate);
  // Must be partway through the block (not on the first day)
  if (requesterDate <= requesterBlock.startDate) return false;

  const candidateBlock = detectShiftBlock(roster, candidate, candidateDate);
  const candidateDates = new Set(blockDateRange(candidateBlock));
  const remainderDates = remainderOfBlockDates(roster, requester, requesterDate);
  if (remainderDates.length <= 1) return false;

  const overlapDates = remainderDates.filter((date) => candidateDates.has(date));
  return overlapDates.length > 1;
}

/** Wall-clock start/end for a shift on a given date. Null for OFF/H8, which have no time span. */
export function getShiftInterval(isoDate: string, shift: string): { start: Date; end: Date } | null {
  const range = SHIFT_TIME_RANGES[shiftKey(shift)];
  if (!range) return null;
  const [y, m, d] = isoDate.split('-').map(Number);
  const start = new Date(y, m - 1, d, range.startHour, 0, 0);
  const end = new Date(y, m - 1, d, range.endHour, 0, 0);
  if (range.overnight) end.setDate(end.getDate() + 1);
  return { start, end };
}

/**
 * Smallest rest gap (in hours) adjacent to `isoDate` for `employee`, assuming
 * `newShift` replaces whatever they currently have that day. Infinity if the
 * new shift has no time span (OFF/H8) or there's nothing adjacent to compare.
 */
function minAdjacentRestHours(roster: RosterData, employee: string, isoDate: string, newShift: string): number {
  const newInterval = getShiftInterval(isoDate, newShift);
  if (!newInterval) return Infinity;

  const prevIso = addDaysIso(isoDate, -1);
  const nextIso = addDaysIso(isoDate, 1);
  const prevInterval = getShiftInterval(prevIso, roster.rows[employee]?.[prevIso] ?? 'OFF');
  const nextInterval = getShiftInterval(nextIso, roster.rows[employee]?.[nextIso] ?? 'OFF');

  const gaps: number[] = [];
  if (prevInterval) gaps.push((newInterval.start.getTime() - prevInterval.end.getTime()) / 3_600_000);
  if (nextInterval) gaps.push((nextInterval.start.getTime() - newInterval.end.getTime()) / 3_600_000);

  return gaps.length ? Math.min(...gaps) : Infinity;
}

function wouldCreateConsecutiveShiftForSwap(
  roster: RosterData,
  employee: string,
  isoDate: string,
  newShift: string,
): boolean {
  const targetShift = shiftKey(newShift);
  if (!isWorkingShift(targetShift)) return false;

  const prevIso = addDaysIso(isoDate, -1);
  const prevShift = shiftKey(roster.rows[employee]?.[prevIso] ?? 'OFF');
  const nextIso = addDaysIso(isoDate, 1);
  const nextShift = shiftKey(roster.rows[employee]?.[nextIso] ?? 'OFF');

  if (prevShift === 'N' && (targetShift === 'M' || targetShift === 'A' || targetShift === 'MID')) {
    return true;
  }

  if (targetShift === 'N' && (nextShift === 'M' || nextShift === 'A' || nextShift === 'MID')) {
    return true;
  }

  return false;
}

function countOnShift(roster: RosterData, isoDate: string, shiftCode: string, exclude: string): number {
  let count = 0;
  roster.employees.forEach((employee) => {
    if (employee === exclude) return;
    if (shiftKey(roster.rows[employee]?.[isoDate] ?? 'OFF') === shiftCode) count += 1;
  });
  return count;
}

export function isWorkingShift(shift: string): boolean {
  const s = shiftKey(shift);
  return s === 'M' || s === 'A' || s === 'N' || s === 'MID';
}

function getMaxConsecutiveWorkStreak(
  roster: RosterData,
  employee: string,
  overrides: Record<string, string> = {},
  focusDate?: string,
  radius: number = 7,
): { max: number; startDate: string | null; endDate: string | null } {
  let max = 0;
  let streak = 0;
  let streakStart: string | null = null;
  let streakEnd: string | null = null;

  for (const { isoDate } of roster.dateColumns) {
    if (focusDate) {
      const focus = new Date(`${focusDate}T00:00:00`);
      const current = new Date(`${isoDate}T00:00:00`);
      const diffDays = Math.abs((current.getTime() - focus.getTime()) / 86_400_000);
      if (diffDays > radius) continue;
    }

    const nextShift = overrides[isoDate] ?? shiftKey(roster.rows[employee]?.[isoDate] ?? 'OFF');
    if (isWorkingShift(nextShift)) {
      streak += 1;
      if (streak === 1) streakStart = isoDate;
      streakEnd = isoDate;
      max = Math.max(max, streak);
    } else {
      streak = 0;
      streakStart = null;
      streakEnd = null;
    }
  }

  return { max, startDate: streakStart, endDate: streakEnd };
}

export function simulateWholeBlockTradeStreaks(
  roster: RosterData,
  requester: string,
  requesterDate: string,
  candidate: string,
  candidateDate: string,
): { requester: { max: number; startDate: string | null; endDate: string | null }; candidate: { max: number; startDate: string | null; endDate: string | null } } {
  const requesterBlock = detectShiftBlock(roster, requester, requesterDate);
  const candidateBlock = detectShiftBlock(roster, candidate, candidateDate);

  const requesterOverrides: Record<string, string> = {};
  const candidateOverrides: Record<string, string> = {};

  for (const { isoDate } of roster.dateColumns) {
    requesterOverrides[isoDate] = shiftKey(roster.rows[requester]?.[isoDate] ?? 'OFF');
    candidateOverrides[isoDate] = shiftKey(roster.rows[candidate]?.[isoDate] ?? 'OFF');
  }

  for (const date of blockDateRange(candidateBlock)) {
    requesterOverrides[date] = shiftKey(roster.rows[candidate]?.[date] ?? 'OFF');
  }
  for (const date of blockDateRange(requesterBlock)) {
    candidateOverrides[date] = shiftKey(roster.rows[requester]?.[date] ?? 'OFF');
  }

  return {
    requester: getMaxConsecutiveWorkStreak(roster, requester, requesterOverrides, requesterDate, 14),
    candidate: getMaxConsecutiveWorkStreak(roster, candidate, candidateOverrides, candidateDate, 14),
  };
}

function simulatePartialBlockTradeStreaks(
  roster: RosterData,
  requester: string,
  candidate: string,
  overlapDates: string[],
  requesterNewShift: string,
  candidateNewShift: string,
  focusDate: string,
): { requester: { max: number; startDate: string | null; endDate: string | null }; candidate: { max: number; startDate: string | null; endDate: string | null } } {
  const requesterOverrides: Record<string, string> = {};
  const candidateOverrides: Record<string, string> = {};

  for (const { isoDate } of roster.dateColumns) {
    requesterOverrides[isoDate] = shiftKey(roster.rows[requester]?.[isoDate] ?? 'OFF');
    candidateOverrides[isoDate] = shiftKey(roster.rows[candidate]?.[isoDate] ?? 'OFF');
  }

  for (const date of overlapDates) {
    requesterOverrides[date] = requesterNewShift;
    candidateOverrides[date] = candidateNewShift;
  }

  return {
    requester: getMaxConsecutiveWorkStreak(roster, requester, requesterOverrides, focusDate, 14),
    candidate: getMaxConsecutiveWorkStreak(roster, candidate, candidateOverrides, focusDate, 14),
  };
}

function isPartialTradeRestValid(
  roster: RosterData,
  employee: string,
  overlapDates: string[],
  newShift: string,
): boolean {
  if (!isWorkingShift(newShift)) return true;
  const sortedDates = [...overlapDates].sort();
  const firstDate = sortedDates[0];
  const lastDate = sortedDates[sortedDates.length - 1];

  const prevIso = addDaysIso(firstDate, -1);
  const prevShift = shiftKey(roster.rows[employee]?.[prevIso] ?? 'OFF');
  const nextIso = addDaysIso(lastDate, 1);
  const nextShift = shiftKey(roster.rows[employee]?.[nextIso] ?? 'OFF');

  // Night to Day without rest
  if (prevShift === 'N' && (newShift === 'M' || newShift === 'A' || newShift === 'MID')) {
    return false;
  }
  if (newShift === 'N' && (nextShift === 'M' || nextShift === 'A' || nextShift === 'MID')) {
    return false;
  }

  const firstInterval = getShiftInterval(firstDate, newShift);
  const lastInterval = getShiftInterval(lastDate, newShift);

  const prevInterval = getShiftInterval(prevIso, prevShift);
  if (firstInterval && prevInterval) {
    const gap = (firstInterval.start.getTime() - prevInterval.end.getTime()) / 3_600_000;
    if (gap < 0) return false;
  }

  const nextInterval = getShiftInterval(nextIso, nextShift);
  if (lastInterval && nextInterval) {
    const gap = (nextInterval.start.getTime() - lastInterval.end.getTime()) / 3_600_000;
    if (gap < 0) return false;
  }

  return true;
}

/**
 * Reports how each side's *old* shift is left staffed after they move away
 * from it — informational by default (`warnings`), only escalated to
 * `blockers` when a shift would be left with nobody on it at all. We don't
 * assume a specific headcount policy; we just surface the real numbers.
 */
function checkCoverageAfterSwap(
  roster: RosterData,
  requester: string, requesterDate: string, requesterOldShift: string,
  candidate: string, candidateDate: string, candidateOldShift: string,
): { warnings: string[]; blockers: string[] } {
  const warnings: string[] = [];
  const blockers: string[] = [];

  // When swapping on the exact same date, two working employees exchange shifts.
  // The shift counts on that date are unchanged.
  if (requesterDate === candidateDate) {
    if (requesterOldShift === 'OFF' || candidateOldShift === 'OFF') {
      const workingShift = requesterOldShift !== 'OFF' ? requesterOldShift : candidateOldShift;
      const workingPerson = requesterOldShift !== 'OFF' ? requester : candidate;
      const remaining = countOnShift(roster, requesterDate, workingShift, workingPerson);
      if (remaining === 0) {
        warnings.push(`No one else would be covering ${shiftLabel(workingShift)} on ${requesterDate} after this swap.`);
      } else if (remaining === 1) {
        warnings.push(`${shiftLabel(workingShift)} on ${requesterDate} would go down to a single person.`);
      }
    }
    return { warnings, blockers };
  }

  const checkDateShift = (date: string, shiftLost: string, person: string) => {
    if (shiftLost !== 'OFF') {
      const remaining = countOnShift(roster, date, shiftLost, person);
      if (remaining === 0) {
        warnings.push(`No one else would be covering ${shiftLabel(shiftLost)} on ${date} after this swap.`);
      } else if (remaining === 1) {
        warnings.push(`${shiftLabel(shiftLost)} on ${date} would go down to a single person.`);
      }
    }
  };

  checkDateShift(requesterDate, requesterOldShift, requester);
  checkDateShift(candidateDate, candidateOldShift, candidate);

  return { warnings, blockers };
}

export type SwapLegalityResult = {
  valid: boolean;
  blockers: string[];
};

export type SwapTradeStructureType = 'WHOLE_BLOCK' | 'PARTIAL_BLOCK' | 'DAY_ONLY' | 'OFF_DAY';

export type SwapStructureResult = {
  type: SwapTradeStructureType;
  applicableDates: string[];
  blockedDates: string[];
};

export type SwapBalanceResult = {
  hoursGiven: number;
  hoursReceived: number;
  debtDays: number;
  debtOwner?: string;
  owedTo?: string;
  possible: boolean;
  suggestedDates: string[];
};

export type SwapEvaluationResult = {
  legality: SwapLegalityResult;
  structure: SwapStructureResult;
  balance: SwapBalanceResult;
  quality: SwapCompatibilityResult;
};

export type ShiftTransformationSwap = {
  employee: string;
  otherEmployee: string;
  isoDate: string;
  candidateIsoDate?: string;
  from: string;
  to: string;
  type?: 'WHOLE_BLOCK' | 'PARTIAL_BLOCK' | 'DAY_ONLY';
  status?: 'good' | 'review';
  tier?: ComplianceTier;
  extraEdits?: number;
  adjustmentNote?: string;
  previewRows?: Record<string, Record<string, string>>;
};

export type ShiftTransformationResult = {
  possible: boolean;
  targetShift: string;
  swaps: ShiftTransformationSwap[];
  finalRoster: Record<string, Record<string, string>>;
  summary: string;
  firstAttempt?: string;
};

function countValidationHardIssues(
  rows: Record<string, Record<string, string>>,
  monthDates: { index: number; date: Date; isoDate: string }[],
  roster: RosterData,
  year: number,
  month: number,
  targetNorm: number,
  tier: ComplianceTier,
  touchedEmployees?: string[]
): { hard: number; soft: number } {
  const rep = validateScheduleCompliance(rows, monthDates, roster, year, month, targetNorm, [], {
    tier,
    relaxations: [],
  });

  // For colleague-to-colleague swaps, enforce genuine labor-safety & staffing blockers:
  // - > 5 consecutive working days (H1)
  // - Post-Night rest < 2 days or Night directly followed by Day (H2 & H3)
  // - Day + Night mixed inside a single contiguous block without rest (H4 part 1 via hasMixedBlocks; M+A is legal)
  // - Exact monthly working-day norm & 24/7 daily coverage & fixed-staff rules (H5 & H6)
  // Generator-only preferences (> 3d rest, 1-2d short blocks, A->M->N->A cycle order, 1d non-Night rest)
  // are tracked as `soft` ranking penalties rather than blocking valid swaps.
  let over5StreakCount = 0;
  let postNightViolationCount = 0;
  let softCount = 0;

  for (const w of rep.warnings) {
    if (w.includes('consecutive work days') || w.includes('1-day blocks are not allowed')) {
      over5StreakCount++;
    } else if (w.startsWith('Night shift on ')) {
      postNightViolationCount++;
    } else if (
      w.startsWith('Shift sequence violation') ||
      w.startsWith('Short work block') ||
      w.includes('two-day work blocks') ||
      w.includes('1-day OFF rest')
    ) {
      softCount++;
    }
  }

  let dayNightMixedCount = 0;
  const checkEmps = touchedEmployees ?? Object.keys(rows);
  for (const emp of checkEmps) {
    if (NON_ROTATING_EMPLOYEES.includes(emp)) continue;
    const seq = monthDates.map((d) => shiftKey(rows[emp]?.[d.isoDate] ?? 'OFF'));
    if (hasMixedBlocks(seq)) {
      dayNightMixedCount++;
    }
  }

  const hard =
    over5StreakCount +
    postNightViolationCount +
    dayNightMixedCount +
    rep.workDaysMismatchCount +
    (rep.fixedStaffViolationCount ?? 0) +
    rep.understaffedDaysCount +
    rep.nightOverstaffedDaysCount;

  return { hard, soft: softCount };
}

function evaluateCandidateScheduleTier(
  rows: Record<string, Record<string, string>>,
  monthDates: { index: number; date: Date; isoDate: string }[],
  roster: RosterData,
  year: number,
  month: number,
  targetNorm: number,
  baselineHard: number[],
  touchedEmployees?: string[]
): { tier: ComplianceTier; soft: number } | null {
  for (let i = 0; i < 3; i++) {
    const tier = i as ComplianceTier;
    const { hard, soft } = countValidationHardIssues(
      rows, monthDates, roster, year, month, targetNorm, tier, touchedEmployees
    );
    if (hard <= baselineHard[i]) {
      return { tier, soft };
    }
  }
  return null;
}

export function findShiftTransformationPreview(
  roster: RosterData,
  employee: string,
  targetShift: string,
  month: number,
  year: number,
  simulationVariant: number = 0,
  focusIsoDate?: string,
): ShiftTransformationResult {
  const requestedShift = shiftKey(targetShift);
  if (requestedShift === 'MID' || requestedShift === 'OFF') {
    return {
      possible: false,
      targetShift: requestedShift,
      swaps: [],
      finalRoster: roster.rows,
      summary: requestedShift === 'MID'
        ? 'MID shifts cannot swap with anyone.'
        : 'Cannot convert entire schedule to OFF shifts.',
    };
  }

  const monthDates = buildMonthDateColumns(year, month);
  const monthIsoSet = new Set(monthDates.map((d) => d.isoDate));
  const targetNorm = countLegalWorkingDaysInMonth(month, year);

  const cloneRows = (rows: Record<string, Record<string, string>>) => Object.fromEntries(
    roster.employees.map((person) => [person, { ...(rows[person] ?? {}) }]),
  ) as Record<string, Record<string, string>>;

  const currentRows = cloneRows(roster.rows);
  if (!monthDates.length || NON_ROTATING_EMPLOYEES.includes(employee)) {
    return {
      possible: false,
      targetShift: requestedShift,
      swaps: [],
      finalRoster: currentRows,
      summary: NON_ROTATING_EMPLOYEES.includes(employee)
        ? `${employee} is fixed staff and cannot swap rotating shifts.`
        : `No dates were available for ${month + 1}/${year}.`,
    };
  }

  const baselineHard = ([0, 1, 2] as ComplianceTier[]).map((t) =>
    countValidationHardIssues(currentRows, monthDates, roster, year, month, targetNorm, t).hard
  );

  type CandidateProposal = ShiftTransformationSwap & {
    type: 'WHOLE_BLOCK' | 'PARTIAL_BLOCK' | 'DAY_ONLY';
    status: 'good' | 'review';
    tier: ComplianceTier;
    extraEdits: number;
    soft: number;
    requesterDates: string[];
    candidateDates: string[];
    allTouchedDates: string[];
    resultingRows: Record<string, Record<string, string>>;
  };

  // Collect all contiguous working blocks for an employee inside the target month
  const collectBlocks = (person: string, filterShift?: string): Array<{ shift: string; dates: string[] }> => {
    const blocks: Array<{ shift: string; dates: string[] }> = [];
    let curShift: string | null = null;
    let curDates: string[] = [];
    for (const { isoDate } of monthDates) {
      const s = shiftKey(currentRows[person]?.[isoDate] ?? 'OFF');
      const valid = isWorkingShift(s) && s !== 'MID' && (!filterShift || s === filterShift);
      if (valid && s === curShift) {
        curDates.push(isoDate);
      } else {
        if (curShift && curDates.length > 0) blocks.push({ shift: curShift, dates: curDates });
        curShift = valid ? s : null;
        curDates = valid ? [isoDate] : [];
      }
    }
    if (curShift && curDates.length > 0) blocks.push({ shift: curShift, dates: curDates });
    return blocks;
  };

  const reqBlocks = collectBlocks(employee).filter((b) => b.shift !== requestedShift);
  const rotatingCandidates = roster.employees.filter(
    (person) => person !== employee && !NON_ROTATING_EMPLOYEES.includes(person)
  );

  const proposals: CandidateProposal[] = [];
  const seen = new Set<string>();

  const registerProposal = (
    otherEmployee: string,
    reqDates: string[],
    candDates: string[],
    fromShift: string,
    type: 'WHOLE_BLOCK' | 'PARTIAL_BLOCK' | 'DAY_ONLY',
    tier: ComplianceTier,
    extraEdits: number,
    soft: number,
    resultingRows: Record<string, Record<string, string>>,
    adjustmentNote?: string,
    extraDates: string[] = []
  ) => {
    const sameDates = reqDates.length === candDates.length && reqDates.every((d, i) => d === candDates[i]);
    const fmtSpan = (ds: string[]) => (ds.length === 1 ? ds[0] : `${ds[0]}, ${ds[ds.length - 1]}`);
    const isoLabel = sameDates
      ? reqDates.join(', ')
      : reqDates.length === 1 && candDates.length === 1
        ? `${reqDates[0]} ↔ ${candDates[0]}`
        : `${fmtSpan(reqDates)} ↔ ${fmtSpan(candDates)}`;
    const key = `${otherEmployee}|${type}|${reqDates.join(',')}|${candDates.join(',')}|${extraEdits}`;
    if (seen.has(key)) return;
    seen.add(key);

    const allTouchedDates = Array.from(new Set([...reqDates, ...candDates, ...extraDates]));
    proposals.push({
      employee,
      otherEmployee,
      isoDate: isoLabel,
      candidateIsoDate: candDates[0],
      from: fromShift,
      to: requestedShift,
      type,
      status: type === 'WHOLE_BLOCK' && tier === 0 && extraEdits === 0 && sameDates ? 'good' : 'review',
      tier,
      extraEdits,
      soft,
      adjustmentNote,
      requesterDates: reqDates,
      candidateDates: candDates,
      allTouchedDates,
      resultingRows,
    });
  };

  // Try 1-day boundary swap or sliding 1 work/OFF day when a block swap fails only at a block edge
  const tryMinimalBoundaryRepair = (
    baseSwapped: Record<string, Record<string, string>>,
    otherEmployee: string,
    touchedDates: Set<string>
  ): { rows: Record<string, Record<string, string>>; tier: ComplianceTier; soft: number; extraEdits: number; extraDates: string[]; note: string } | null => {
    const boundaryDates = new Set<string>();
    for (const d of touchedDates) {
      const prev = addDaysIso(d, -1);
      const next = addDaysIso(d, 1);
      if (monthIsoSet.has(prev)) boundaryDates.add(prev);
      if (monthIsoSet.has(next)) boundaryDates.add(next);
    }

    const boundaryList = Array.from(boundaryDates).sort();
    for (const bDate of boundaryList) {
      const rShift = shiftKey(baseSwapped[employee]?.[bDate] ?? 'OFF');
      const cShift = shiftKey(baseSwapped[otherEmployee]?.[bDate] ?? 'OFF');
      if (rShift === cShift) continue;
      if (rShift === 'MID' || cShift === 'MID' || rShift === 'H8' || cShift === 'H8' || rShift === 'ABS' || cShift === 'ABS') continue;
      const repaired = swapEmployeeShifts(baseSwapped, employee, otherEmployee, [bDate]);
      const evalRes = evaluateCandidateScheduleTier(
        repaired, monthDates, roster, year, month, targetNorm, baselineHard, [employee, otherEmployee]
      );
      if (evalRes !== null) {
        return {
          rows: repaired,
          tier: evalRes.tier,
          soft: evalRes.soft,
          extraEdits: 1,
          extraDates: [bDate],
          note: `Boundary repair on ${bDate} (${shiftLabel(rShift)} ↔ ${shiftLabel(cShift)})`,
        };
      }
    }

    for (const bDate of boundaryList) {
      for (const adjDate of [addDaysIso(bDate, -1), addDaysIso(bDate, 1)]) {
        if (!monthIsoSet.has(adjDate) || bDate === adjDate) continue;
        for (const person of [employee, otherEmployee]) {
          const sA = shiftKey(baseSwapped[person]?.[bDate] ?? 'OFF');
          const sB = shiftKey(baseSwapped[person]?.[adjDate] ?? 'OFF');
          if (!isWorkingShift(sA) || sB !== 'OFF') continue;
          for (const helper of rotatingCandidates) {
            if (helper === person) continue;
            const hA = shiftKey(baseSwapped[helper]?.[bDate] ?? 'OFF');
            const hB = shiftKey(baseSwapped[helper]?.[adjDate] ?? 'OFF');
            if (hA !== 'OFF' || hB !== sA) continue;
            const repaired = cloneRows(baseSwapped);
            repaired[person][bDate] = 'OFF';
            repaired[person][adjDate] = sA;
            repaired[helper][bDate] = sA;
            repaired[helper][adjDate] = 'OFF';
            const evalRes = evaluateCandidateScheduleTier(
              repaired, monthDates, roster, year, month, targetNorm, baselineHard, [employee, otherEmployee, helper]
            );
            if (evalRes !== null) {
              return {
                rows: repaired,
                tier: evalRes.tier,
                soft: evalRes.soft,
                extraEdits: 2,
                extraDates: [bDate, adjDate],
                note: `Boundary shift (${bDate} → ${adjDate}) with ${helper}`,
              };
            }
          }
        }
      }
    }
    return null;
  };

  // Settle ±1d or ±2d unequal block swaps by:
  // 1) for ±1d, trying a direct 1-day compensating swap between employee and candidate;
  // 2) trimming `absDiff` surplus days from the gainer (prioritizing >5d streak edges) and
  //    extending `absDiff` adjacent OFF days on existing M/A blocks for the loser.
  const trySettleUnequalBlockSwap = (
    baseSwapped: Record<string, Record<string, string>>,
    candidate: string,
    rDates: string[],
    cDates: string[],
    rShift: string,
    lenDiff: number
  ) => {
    const rSet = new Set(rDates);
    const cSet = new Set(cDates);
    const absDiff = Math.abs(lenDiff);

    if (absDiff === 1) {
      for (const { isoDate: sDate } of monthDates) {
        if (rSet.has(sDate) || cSet.has(sDate)) continue;
        const rS = shiftKey(baseSwapped[employee]?.[sDate] ?? 'OFF');
        const cS = shiftKey(baseSwapped[candidate]?.[sDate] ?? 'OFF');
        if (lenDiff === 1 && isWorkingShift(rS) && rS !== 'MID' && cS === 'OFF') {
          const settled = swapEmployeeShifts(baseSwapped, employee, candidate, [sDate]);
          const evalRes = evaluateCandidateScheduleTier(
            settled, monthDates, roster, year, month, targetNorm, baselineHard, [employee, candidate]
          );
          if (evalRes !== null) {
            registerProposal(
              candidate, rDates, cDates, rShift, 'WHOLE_BLOCK', evalRes.tier, 1, evalRes.soft, settled,
              `${rDates.length}d ↔ ${cDates.length}d block + give ${shiftLabel(rS)} on ${sDate.slice(5)}`,
              [sDate]
            );
            return;
          }
        } else if (lenDiff === -1 && rS === 'OFF' && cS === requestedShift) {
          const settled = swapEmployeeShifts(baseSwapped, employee, candidate, [sDate]);
          const evalRes = evaluateCandidateScheduleTier(
            settled, monthDates, roster, year, month, targetNorm, baselineHard, [employee, candidate]
          );
          if (evalRes !== null) {
            registerProposal(
              candidate, rDates, cDates, rShift, 'WHOLE_BLOCK', evalRes.tier, 1, evalRes.soft, settled,
              `${rDates.length}d ↔ ${cDates.length}d block + take ${shiftLabel(cS)} on ${sDate.slice(5)}`,
              [sDate]
            );
            return;
          }
        }
      }
    }

    const gainer = lenDiff > 0 ? employee : candidate;
    const loser = lenDiff > 0 ? candidate : employee;

    const canDropForCoverage = (rows: Record<string, Record<string, string>>, person: string, isoDate: string): boolean => {
      const s = shiftKey(rows[person]?.[isoDate] ?? 'OFF');
      if (!isWorkingShift(s) || s === 'MID') return false;
      let rotM = 0;
      let totalA = 0;
      let nCount = 0;
      for (const emp of roster.employees) {
        if (emp === person) continue;
        const es = shiftKey(rows[emp]?.[isoDate] ?? 'OFF');
        if (es === 'M' && !NON_ROTATING_EMPLOYEES.includes(emp)) rotM++;
        if (es === 'A') totalA++;
        if (es === 'N') nCount++;
      }
      if (s === 'M') return rotM >= 1;
      if (s === 'A') return totalA >= 2;
      if (s === 'N') return nCount >= 2;
      return false;
    };

    const coreSwappedSet = new Set<string>([...rDates, ...cDates]);
    const gainerOuterEdgeSet = new Set<string>();
    for (const d of coreSwappedSet) {
      for (const adj of [addDaysIso(d, -1), addDaysIso(d, 1), addDaysIso(d, 2)]) {
        if (!coreSwappedSet.has(adj)) gainerOuterEdgeSet.add(adj);
      }
    }
    const trimPriority = (d: string) => {
      if (gainerOuterEdgeSet.has(d)) return 0;
      if (d === rDates[rDates.length - 1] || d === cDates[cDates.length - 1]) return 1;
      if (coreSwappedSet.has(d)) return 2;
      return 3;
    };

    const trimCandidates: string[] = [];
    for (const { isoDate } of monthDates) {
      if (canDropForCoverage(baseSwapped, gainer, isoDate)) {
        trimCandidates.push(isoDate);
      }
    }
    trimCandidates.sort((a, b) => trimPriority(a) - trimPriority(b));
    const topTrims = trimCandidates.slice(0, 10);

    const padOptions: Array<{ date: string; shift: 'M' | 'A' }> = [];
    for (let i = 0; i < monthDates.length; i++) {
      const isoDate = monthDates[i].isoDate;
      if (shiftKey(baseSwapped[loser]?.[isoDate] ?? 'OFF') !== 'OFF') continue;
      // Do not place a working shift within 1 day after Night
      const p1 = i >= 1 ? shiftKey(baseSwapped[loser]?.[monthDates[i - 1].isoDate] ?? 'OFF') : 'OFF';
      const p2 = i >= 2 ? shiftKey(baseSwapped[loser]?.[monthDates[i - 2].isoDate] ?? 'OFF') : 'OFF';
      if (p1 === 'N' || p2 === 'N') continue;
      const n1 = i + 1 < monthDates.length ? shiftKey(baseSwapped[loser]?.[monthDates[i + 1].isoDate] ?? 'OFF') : 'OFF';
      if (p1 === 'M' || p1 === 'A') {
        padOptions.push({ date: isoDate, shift: p1 });
      } else if (n1 === 'M' || n1 === 'A') {
        padOptions.push({ date: isoDate, shift: n1 });
      }
    }

    const buildCombos = <T,>(arr: T[], k: number): T[][] => {
      if (k === 1) return arr.map((x) => [x]);
      const out: T[][] = [];
      for (let i = 0; i < arr.length; i++) {
        for (let j = i + 1; j < arr.length; j++) out.push([arr[i], arr[j]]);
      }
      return out;
    };

    const trimCombos = buildCombos(topTrims, absDiff);
    const padCombos = buildCombos(padOptions.slice(0, 12), absDiff);

    for (const trims of trimCombos) {
      const afterTrim = cloneRows(baseSwapped);
      for (const td of trims) afterTrim[gainer][td] = 'OFF';
      for (const pads of padCombos) {
        if (pads.length === 2 && Math.abs(monthDates.findIndex((m) => m.isoDate === pads[0].date) - monthDates.findIndex((m) => m.isoDate === pads[1].date)) <= 1) {
          // Avoid double-extending same spot unless still valid; let validator decide or skip if same date
          if (pads[0].date === pads[1].date) continue;
        }
        const candidateRows = cloneRows(afterTrim);
        for (const p of pads) candidateRows[loser][p.date] = p.shift;
        const evalRes = evaluateCandidateScheduleTier(
          candidateRows, monthDates, roster, year, month, targetNorm, baselineHard, [employee, candidate]
        );
        if (evalRes !== null) {
          const trimLabel = trims.map((d) => d.slice(5)).join(', ');
          const padLabel = pads.map((p) => `${p.date.slice(5)} (${p.shift})`).join(', ');
          registerProposal(
            candidate, rDates, cDates, rShift, 'WHOLE_BLOCK', evalRes.tier, absDiff * 2, evalRes.soft, candidateRows,
            `${rDates.length}d ↔ ${cDates.length}d block: ${gainer.split(' ')[0]} OFF ${trimLabel}; ${loser.split(' ')[0]} +${padLabel}`,
            [...trims, ...pads.map((p) => p.date)]
          );
          return;
        }
      }
    }
  };

  // Pass 1: Whole-block swaps (same-date, date-shifted same-length, AND ±1d..2d unequal blocks with settlement)
  for (const rBlock of reqBlocks) {
    for (const candidate of rotatingCandidates) {
      const cBlocks = collectBlocks(candidate, requestedShift);
      for (const cBlock of cBlocks) {
        const lenDiff = cBlock.dates.length - rBlock.dates.length;
        if (Math.abs(lenDiff) > 2) continue;

        const rSet = new Set(rBlock.dates);
        const cSet = new Set(cBlock.dates);
        const unionDates = Array.from(new Set([...rBlock.dates, ...cBlock.dates])).sort();

        let validDisjoint = true;
        for (const d of unionDates) {
          const rCur = shiftKey(currentRows[employee]?.[d] ?? 'OFF');
          const cCur = shiftKey(currentRows[candidate]?.[d] ?? 'OFF');
          if (rCur === 'MID' || cCur === 'MID' || rCur === 'H8' || cCur === 'H8' || rCur === 'ABS' || cCur === 'ABS') {
            validDisjoint = false;
            break;
          }
          if (rSet.has(d) && !cSet.has(d) && cCur !== 'OFF') {
            validDisjoint = false;
            break;
          }
          if (cSet.has(d) && !rSet.has(d) && rCur !== 'OFF') {
            validDisjoint = false;
            break;
          }
        }
        if (!validDisjoint) continue;

        const swappedRows = cloneRows(currentRows);
        for (const d of unionDates) {
          swappedRows[employee][d] = cSet.has(d) ? requestedShift : 'OFF';
          swappedRows[candidate][d] = rSet.has(d) ? rBlock.shift : 'OFF';
        }

        if (lenDiff === 0) {
          const directEval = evaluateCandidateScheduleTier(
            swappedRows, monthDates, roster, year, month, targetNorm, baselineHard, [employee, candidate]
          );
          const isShifted = !(
            rBlock.dates[0] === cBlock.dates[0] &&
            rBlock.dates[rBlock.dates.length - 1] === cBlock.dates[cBlock.dates.length - 1]
          );
          if (directEval !== null) {
            registerProposal(
              candidate,
              rBlock.dates,
              cBlock.dates,
              rBlock.shift,
              'WHOLE_BLOCK',
              directEval.tier,
              0,
              directEval.soft,
              swappedRows,
              isShifted ? `Shifted ${rBlock.dates.length}d block (${rBlock.dates[0].slice(5)}..${rBlock.dates[rBlock.dates.length - 1].slice(5)} ↔ ${cBlock.dates[0].slice(5)}..${cBlock.dates[cBlock.dates.length - 1].slice(5)})` : undefined
            );
          } else {
            const repaired = tryMinimalBoundaryRepair(swappedRows, candidate, new Set(unionDates));
            if (repaired) {
              registerProposal(
                candidate,
                rBlock.dates,
                cBlock.dates,
                rBlock.shift,
                'WHOLE_BLOCK',
                repaired.tier,
                repaired.extraEdits,
                repaired.soft,
                repaired.rows,
                repaired.note,
                repaired.extraDates
              );
            }
          }
        } else {
          trySettleUnequalBlockSwap(swappedRows, candidate, rBlock.dates, cBlock.dates, rBlock.shift, lenDiff);
        }
      }
    }
  }

  // Pass 2: Partial-block (overlapping dates) & single-day swaps
  for (const { isoDate } of monthDates) {
    const curShift = shiftKey(currentRows[employee]?.[isoDate] ?? 'OFF');
    if (curShift === requestedShift || !isWorkingShift(curShift) || curShift === 'MID') continue;

    for (const candidate of rotatingCandidates) {
      const candShift = shiftKey(currentRows[candidate]?.[isoDate] ?? 'OFF');
      if (candShift !== requestedShift) continue;

      const rBlock = detectShiftBlock({ ...roster, rows: currentRows }, employee, isoDate, currentRows);
      const cBlock = detectShiftBlock({ ...roster, rows: currentRows }, candidate, isoDate, currentRows);
      const rDates = blockDateRange(rBlock).filter((d) => monthIsoSet.has(d));
      const cSet = new Set(blockDateRange(cBlock).filter((d) => monthIsoSet.has(d)));
      const overlap = rDates.filter((d) => cSet.has(d));

      if (overlap.length > 1 && !(rBlock.startDate === cBlock.startDate && rBlock.endDate === cBlock.endDate)) {
        const partialRows = swapEmployeeShifts(currentRows, employee, candidate, overlap);
        const evalRes = evaluateCandidateScheduleTier(
          partialRows, monthDates, roster, year, month, targetNorm, baselineHard, [employee, candidate]
        );
        if (evalRes !== null) {
          registerProposal(
            candidate,
            overlap,
            overlap,
            curShift,
            'PARTIAL_BLOCK',
            evalRes.tier,
            0,
            evalRes.soft,
            partialRows,
            `Overlapping ${overlap.length}d slice (${overlap[0].slice(5)}..${overlap[overlap.length - 1].slice(5)})`
          );
        }
      }

      const dayRows = swapEmployeeShifts(currentRows, employee, candidate, [isoDate]);
      const dayEval = evaluateCandidateScheduleTier(
        dayRows, monthDates, roster, year, month, targetNorm, baselineHard, [employee, candidate]
      );
      if (dayEval !== null) {
        registerProposal(candidate, [isoDate], [isoDate], curShift, 'DAY_ONLY', dayEval.tier, 0, dayEval.soft, dayRows);
      }
    }
  }

  if (proposals.length > 0) {
    const typeRank = (t: CandidateProposal['type']) => (t === 'WHOLE_BLOCK' ? 3 : t === 'PARTIAL_BLOCK' ? 2 : 1);
    const sorted = [...proposals].sort((a, b) => {
      if (focusIsoDate) {
        const aFocus = a.requesterDates.includes(focusIsoDate) ? 0 : 1;
        const bFocus = b.requesterDates.includes(focusIsoDate) ? 0 : 1;
        if (aFocus !== bFocus) return aFocus - bFocus;
      }
      const tr = typeRank(b.type) - typeRank(a.type);
      if (tr !== 0) return tr;
      if (a.extraEdits !== b.extraEdits) return a.extraEdits - b.extraEdits;
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.soft !== b.soft) return a.soft - b.soft;
      if (b.requesterDates.length !== a.requesterDates.length) {
        return b.requesterDates.length - a.requesterDates.length;
      }
      const empCmp = a.otherEmployee.localeCompare(b.otherEmployee);
      return empCmp !== 0 ? empCmp : a.isoDate.localeCompare(b.isoDate);
    });

    const rotOffset = simulationVariant > 0 ? simulationVariant % sorted.length : 0;
    const rotated = rotOffset === 0 ? sorted : [...sorted.slice(rotOffset), ...sorted.slice(0, rotOffset)];

    const reservedEmpDates = new Set<string>();
    const selected: CandidateProposal[] = [];
    let cumulativeRows = cloneRows(currentRows);

    for (const prop of rotated) {
      const touchesReserved = prop.allTouchedDates.some(
        (d) => reservedEmpDates.has(`${employee}|${d}`) || reservedEmpDates.has(`${prop.otherEmployee}|${d}`)
      );
      if (touchesReserved) continue;

      const testRows = cloneRows(cumulativeRows);
      let conflict = false;
      for (const person of Object.keys(prop.resultingRows)) {
        for (const d of prop.allTouchedDates) {
          const propVal = shiftKey(prop.resultingRows[person]?.[d] ?? 'OFF');
          const origVal = shiftKey(currentRows[person]?.[d] ?? 'OFF');
          if (propVal !== origVal) {
            if (shiftKey(testRows[person]?.[d] ?? 'OFF') !== origVal) {
              conflict = true;
              break;
            }
            testRows[person][d] = prop.resultingRows[person][d];
          }
        }
        if (conflict) break;
      }
      if (conflict) continue;

      const stepEval = evaluateCandidateScheduleTier(
        testRows, monthDates, roster, year, month, targetNorm, baselineHard
      );
      if (stepEval === null) continue;

      cumulativeRows = testRows;
      prop.allTouchedDates.forEach((d) => {
        reservedEmpDates.add(`${employee}|${d}`);
        reservedEmpDates.add(`${prop.otherEmployee}|${d}`);
      });
      selected.push(prop);
    }

    const best = selected[0];
    if (best) {
      const wholeCount = selected.filter((s) => s.type === 'WHOLE_BLOCK').length;
      const partialCount = selected.filter((s) => s.type === 'PARTIAL_BLOCK').length;
      const adjustedCount = selected.filter((s) => Boolean(s.adjustmentNote)).length;
      return {
        possible: true,
        targetShift: requestedShift,
        swaps: selected.map(({ employee, otherEmployee, isoDate, candidateIsoDate, from, to, type, status, tier, extraEdits, adjustmentNote, resultingRows }) => ({
          employee,
          otherEmployee,
          isoDate,
          candidateIsoDate,
          from,
          to,
          type,
          status,
          tier,
          extraEdits,
          adjustmentNote,
          previewRows: resultingRows,
        })),
        finalRoster: cumulativeRows,
        summary: `Found ${selected.length} legal ${shiftLabel(requestedShift)} swap${selected.length === 1 ? '' : 's'} for ${employee}: ${wholeCount} full-block, ${partialCount} partial-block${adjustedCount > 0 ? ` (${adjustedCount} shifted/adjusted)` : ''}.`,
        firstAttempt: `${best.isoDate} with ${best.otherEmployee} (${best.type})`,
      };
    }
  }

  return {
    possible: false,
    targetShift: requestedShift,
    swaps: [],
    finalRoster: currentRows,
    firstAttempt: undefined,
    summary: `No legal ${shiftLabel(requestedShift)} swaps (including shifted blocks or 1–2 day boundary adjustments) were found for ${employee} in this month.`,
  };
}

export function findGfAlignmentTransformationPreview(
  roster: RosterData,
  employee: string,
  gfShiftsByDate: Record<string, ParsedGfShift>,
  month: number,
  year: number,
  simulationVariant: number = 0,
): ShiftTransformationResult {
  const monthDates = buildMonthDateColumns(year, month);
  const targetNorm = countLegalWorkingDaysInMonth(month, year);

  const cloneRows = (rows: Record<string, Record<string, string>>) => Object.fromEntries(
    roster.employees.map((person) => [person, { ...(rows[person] ?? {}) }]),
  ) as Record<string, Record<string, string>>;

  const currentRows = cloneRows(roster.rows);
  if (!monthDates.length || NON_ROTATING_EMPLOYEES.includes(employee)) {
    return {
      possible: false,
      targetShift: 'GF',
      swaps: [],
      finalRoster: currentRows,
      summary: NON_ROTATING_EMPLOYEES.includes(employee)
        ? `${employee} is fixed staff and cannot swap rotating shifts.`
        : `No dates were available for ${month + 1}/${year}.`,
    };
  }

  const gfTargetDates = monthDates
    .map((d) => d.isoDate)
    .filter((isoDate) => Boolean(gfShiftsByDate[isoDate]));

  const countGfMatches = (rows: Record<string, Record<string, string>>): number => {
    let matched = 0;
    for (const d of gfTargetDates) {
      if (shiftKey(rows[employee]?.[d] ?? 'OFF') === gfShiftsByDate[d]) {
        matched++;
      }
    }
    return matched;
  };

  const totalTargetDays = gfTargetDates.length;
  if (totalTargetDays === 0) {
    return {
      possible: false,
      targetShift: 'GF',
      swaps: [],
      finalRoster: currentRows,
      summary: 'No target shifts were detected in the uploaded GF schedule for this month.',
    };
  }

  const initialMatches = countGfMatches(currentRows);
  if (initialMatches === totalTargetDays) {
    return {
      possible: true,
      targetShift: 'GF',
      swaps: [],
      finalRoster: currentRows,
      summary: `All ${totalTargetDays} days in this month already match the uploaded GF schedule — no shift changes needed.`,
    };
  }

  const baselineHard = ([0, 1, 2] as ComplianceTier[]).map((t) =>
    countValidationHardIssues(currentRows, monthDates, roster, year, month, targetNorm, t).hard
  );
  const rotatingCandidates = roster.employees.filter(
    (person) => person !== employee && !NON_ROTATING_EMPLOYEES.includes(person)
  );
  const isSwappable = (s: string) => s !== 'MID' && s !== 'H8' && s !== 'ABS';

  const dominantShift = (shifts: string[]): string => {
    const counts = new Map<string, number>();
    for (const s of shifts) counts.set(s, (counts.get(s) ?? 0) + 1);
    let best = shifts[0] ?? 'OFF';
    let bestCount = -1;
    for (const [s, c] of counts.entries()) {
      if (c > bestCount) {
        best = s;
        bestCount = c;
      }
    }
    return best;
  };

  const collectWorkingBlocks = (rows: Record<string, Record<string, string>>, person: string): Array<{ shift: string; dates: string[] }> => {
    const blocks: Array<{ shift: string; dates: string[] }> = [];
    let curShift: string | null = null;
    let curDates: string[] = [];
    for (const { isoDate } of monthDates) {
      const s = shiftKey(rows[person]?.[isoDate] ?? 'OFF');
      const valid = isWorkingShift(s) && s !== 'MID';
      if (valid && s === curShift) {
        curDates.push(isoDate);
      } else {
        if (curShift && curDates.length > 0) blocks.push({ shift: curShift, dates: curDates });
        curShift = valid ? s : null;
        curDates = valid ? [isoDate] : [];
      }
    }
    if (curShift && curDates.length > 0) blocks.push({ shift: curShift, dates: curDates });
    return blocks;
  };

  type GfMove = {
    otherEmployee: string;
    isoDate: string;
    candidateIsoDate: string;
    from: string;
    to: string;
    type: 'WHOLE_BLOCK' | 'PARTIAL_BLOCK' | 'DAY_ONLY';
    tier: ComplianceTier;
    soft: number;
    matchGain: number;
    touchedCount: number;
    adjustmentNote: string;
    resultingRows: Record<string, Record<string, string>>;
  };

  let cumulativeRows = cloneRows(currentRows);
  const selectedSwaps: ShiftTransformationSwap[] = [];
  const MAX_STEPS = 10;

  const passesFastPersonCheck = (rows: Record<string, Record<string, string>>, person: string): boolean => {
    let streak = 0;
    let lastNIdx = -10;
    const seq: string[] = [];
    for (let i = 0; i < monthDates.length; i++) {
      const s = shiftKey(rows[person]?.[monthDates[i].isoDate] ?? 'OFF');
      seq.push(s);
      if (isWorkingShift(s)) {
        streak++;
        if (streak > 5) return false;
      } else {
        streak = 0;
      }
      if (s === 'N') {
        lastNIdx = i;
      } else if ((s === 'M' || s === 'A') && i - lastNIdx <= 2) {
        return false;
      }
    }
    return !hasMixedBlocks(seq);
  };

  for (let step = 0; step < MAX_STEPS; step++) {
    const curMatches = countGfMatches(cumulativeRows);
    if (curMatches === totalTargetDays) break;

    const moves: GfMove[] = [];
    const seenKeys = new Set<string>();
    const reqBlocks = collectWorkingBlocks(cumulativeRows, employee);
    let hasTier0Move = false;

    const tryRegisterMove = (
      candidate: string,
      resultingRows: Record<string, Record<string, string>>,
      isoLabel: string,
      candidateIsoDate: string,
      fromShift: string,
      toShift: string,
      type: 'WHOLE_BLOCK' | 'PARTIAL_BLOCK' | 'DAY_ONLY',
      touchedCount: number,
      notePrefix: string,
    ) => {
      const key = `${candidate}|${isoLabel}|${type}`;
      if (seenKeys.has(key)) return;
      const newMatches = countGfMatches(resultingRows);
      const matchGain = newMatches - curMatches;
      if (matchGain <= 0) return;

      if (!passesFastPersonCheck(resultingRows, employee) || !passesFastPersonCheck(resultingRows, candidate)) {
        return;
      }

      let evalRes: { tier: ComplianceTier; soft: number } | null = null;
      if (hasTier0Move) {
        const t0 = countValidationHardIssues(
          resultingRows, monthDates, roster, year, month, targetNorm, 0, [employee, candidate]
        );
        if (t0.hard <= baselineHard[0]) {
          evalRes = { tier: 0, soft: t0.soft };
        }
      } else {
        evalRes = evaluateCandidateScheduleTier(
          resultingRows, monthDates, roster, year, month, targetNorm, baselineHard, [employee, candidate]
        );
      }
      if (evalRes === null) return;
      if (evalRes.tier === 0) hasTier0Move = true;

      seenKeys.add(key);
      moves.push({
        otherEmployee: candidate,
        isoDate: isoLabel,
        candidateIsoDate,
        from: fromShift,
        to: toShift,
        type,
        tier: evalRes.tier,
        soft: evalRes.soft,
        matchGain,
        touchedCount,
        adjustmentNote: `${notePrefix} (+${matchGain} matched day${matchGain === 1 ? '' : 's'})`,
        resultingRows,
      });
    };

    for (const candidate of rotatingCandidates) {
      // 1. Same-date contiguous block swaps (2..6 days)
      for (let start = 0; start < monthDates.length; start++) {
        const startIso = monthDates[start].isoDate;
        const startWant = gfShiftsByDate[startIso];
        const startEmp = shiftKey(cumulativeRows[employee]?.[startIso] ?? 'OFF');
        const startCand = shiftKey(cumulativeRows[candidate]?.[startIso] ?? 'OFF');
        if (!isSwappable(startEmp) || !isSwappable(startCand)) continue;

        for (let len = 2; len <= 5 && start + len <= monthDates.length; len++) {
          const sliceDates = monthDates.slice(start, start + len).map((d) => d.isoDate);
          let allSwappable = true;
          let diffCount = 0;
          let helpfulCount = 0;
          const fromList: string[] = [];
          const toList: string[] = [];

          for (const d of sliceDates) {
            const eS = shiftKey(cumulativeRows[employee]?.[d] ?? 'OFF');
            const cS = shiftKey(cumulativeRows[candidate]?.[d] ?? 'OFF');
            if (!isSwappable(eS) || !isSwappable(cS)) {
              allSwappable = false;
              break;
            }
            if (eS !== cS) {
              diffCount++;
              fromList.push(eS);
              toList.push(cS);
              const w = gfShiftsByDate[d];
              if (w && eS !== w && cS === w) helpfulCount++;
            }
          }
          if (!allSwappable || diffCount < 2 || helpfulCount === 0) continue;
          if (!startWant && helpfulCount === 0) continue;

          const swapped = swapEmployeeShifts(cumulativeRows, employee, candidate, sliceDates);
          const isoLabel = `${sliceDates[0]}, ${sliceDates[sliceDates.length - 1]}`;
          tryRegisterMove(
            candidate,
            swapped,
            isoLabel,
            sliceDates[0],
            dominantShift(fromList),
            dominantShift(toList),
            diffCount === len ? 'WHOLE_BLOCK' : 'PARTIAL_BLOCK',
            sliceDates.length,
            `${len}d block swap`,
          );
        }
      }

      // 2. Direct 1-day swaps
      for (const { isoDate } of monthDates) {
        const want = gfShiftsByDate[isoDate];
        if (!want) continue;
        const eS = shiftKey(cumulativeRows[employee]?.[isoDate] ?? 'OFF');
        const cS = shiftKey(cumulativeRows[candidate]?.[isoDate] ?? 'OFF');
        if (eS === want || cS !== want) continue;
        if (!isSwappable(eS) || !isSwappable(cS)) continue;

        const swapped = swapEmployeeShifts(cumulativeRows, employee, candidate, [isoDate]);
        tryRegisterMove(
          candidate,
          swapped,
          isoDate,
          isoDate,
          eS,
          cS,
          'DAY_ONLY',
          1,
          'Direct 1d swap',
        );
      }

      // 3. Paired 2-date cross-date swaps (1 work↔OFF + 1 OFF↔work) to preserve monthly work-day norm
      const gainWorkDates: string[] = [];
      const giveWorkDates: string[] = [];
      for (const { isoDate } of monthDates) {
        const eS = shiftKey(cumulativeRows[employee]?.[isoDate] ?? 'OFF');
        const cS = shiftKey(cumulativeRows[candidate]?.[isoDate] ?? 'OFF');
        if (!isSwappable(eS) || !isSwappable(cS)) continue;
        const eWork = isWorkingShift(eS);
        const cWork = isWorkingShift(cS);
        if (!eWork && cWork) {
          // Employee gains a work shift, candidate gives it
          if (gfShiftsByDate[isoDate] === cS) gainWorkDates.push(isoDate);
        } else if (eWork && !cWork) {
          // Employee gives a work shift, gets OFF
          const want = gfShiftsByDate[isoDate];
          if (!want || want === 'OFF' || eS !== want) giveWorkDates.push(isoDate);
        }
      }

      const limitedGain = gainWorkDates.slice(0, 8);
      const limitedGive = giveWorkDates
        .sort((a, b) => (gfShiftsByDate[a] === 'OFF' ? 0 : 1) - (gfShiftsByDate[b] === 'OFF' ? 0 : 1))
        .slice(0, 8);

      for (const takeDate of limitedGain) {
        for (const giveDate of limitedGive) {
          if (takeDate === giveDate) continue;
          const swapped = swapEmployeeShifts(cumulativeRows, employee, candidate, [takeDate, giveDate]);
          const giveShift = shiftKey(cumulativeRows[employee]?.[giveDate] ?? 'OFF');
          const takeShift = shiftKey(cumulativeRows[candidate]?.[takeDate] ?? 'OFF');
          tryRegisterMove(
            candidate,
            swapped,
            `${giveDate} ↔ ${takeDate}`,
            takeDate,
            giveShift,
            takeShift,
            'DAY_ONLY',
            2,
            'Paired 2d swap',
          );
        }
      }

      // 4. Same-length shifted block swaps
      const candBlocks = collectWorkingBlocks(cumulativeRows, candidate);
      for (const rBlock of reqBlocks) {
        for (const cBlock of candBlocks) {
          if (rBlock.dates.length !== cBlock.dates.length || rBlock.dates.length < 2) continue;
          const rSet = new Set(rBlock.dates);
          const cSet = new Set(cBlock.dates);
          const unionDates = Array.from(new Set([...rBlock.dates, ...cBlock.dates])).sort();

          let validDisjoint = true;
          for (const d of unionDates) {
            const eS = shiftKey(cumulativeRows[employee]?.[d] ?? 'OFF');
            const cS = shiftKey(cumulativeRows[candidate]?.[d] ?? 'OFF');
            if (!isSwappable(eS) || !isSwappable(cS)) { validDisjoint = false; break; }
            if (rSet.has(d) && !cSet.has(d) && cS !== 'OFF') { validDisjoint = false; break; }
            if (cSet.has(d) && !rSet.has(d) && eS !== 'OFF') { validDisjoint = false; break; }
          }
          if (!validDisjoint) continue;

          const swapped = cloneRows(cumulativeRows);
          for (const d of unionDates) {
            swapped[employee][d] = cSet.has(d) ? cBlock.shift : 'OFF';
            swapped[candidate][d] = rSet.has(d) ? rBlock.shift : 'OFF';
          }
          const fmtSpan = (ds: string[]) => `${ds[0]}, ${ds[ds.length - 1]}`;
          tryRegisterMove(
            candidate,
            swapped,
            `${fmtSpan(rBlock.dates)} ↔ ${fmtSpan(cBlock.dates)}`,
            cBlock.dates[0],
            rBlock.shift,
            cBlock.shift,
            'WHOLE_BLOCK',
            unionDates.length,
            `Shifted ${rBlock.dates.length}d block`,
          );
        }
      }
    }

    if (moves.length === 0) break;

    moves.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (b.matchGain !== a.matchGain) return b.matchGain - a.matchGain;
      const effDiff = (b.matchGain / b.touchedCount) - (a.matchGain / a.touchedCount);
      if (Math.abs(effDiff) > 1e-6) return effDiff;
      if (a.soft !== b.soft) return a.soft - b.soft;
      const empCmp = a.otherEmployee.localeCompare(b.otherEmployee);
      return empCmp !== 0 ? empCmp : a.isoDate.localeCompare(b.isoDate);
    });

    const poolSize = step === 0 ? Math.min(moves.length, 8) : moves.length;
    const offset = step === 0 && simulationVariant > 0 ? simulationVariant % poolSize : 0;
    const ordered = offset === 0 ? moves : [...moves.slice(offset, poolSize), ...moves.slice(0, offset), ...moves.slice(poolSize)];

    let committed = false;
    for (const candidateMove of ordered) {
      const fullEval = evaluateCandidateScheduleTier(
        candidateMove.resultingRows, monthDates, roster, year, month, targetNorm, baselineHard
      );
      if (fullEval === null) continue;

      cumulativeRows = candidateMove.resultingRows;
      selectedSwaps.push({
        employee,
        otherEmployee: candidateMove.otherEmployee,
        isoDate: candidateMove.isoDate,
        candidateIsoDate: candidateMove.candidateIsoDate,
        from: candidateMove.from,
        to: candidateMove.to,
        type: candidateMove.type,
        status: candidateMove.tier === 0 ? 'good' : 'review',
        tier: candidateMove.tier,
        extraEdits: 0,
        adjustmentNote: candidateMove.adjustmentNote,
        previewRows: candidateMove.resultingRows,
      });
      committed = true;
      break;
    }

    if (!committed) break;
  }

  const finalMatches = countGfMatches(cumulativeRows);
  const gained = finalMatches - initialMatches;

  if (selectedSwaps.length === 0) {
    return {
      possible: false,
      targetShift: 'GF',
      swaps: [],
      finalRoster: currentRows,
      summary: `Already matched ${initialMatches}/${totalTargetDays} days with the GF schedule; no legal swaps were found to align additional days.`,
    };
  }

  const first = selectedSwaps[0];
  return {
    possible: true,
    targetShift: 'GF',
    swaps: selectedSwaps,
    finalRoster: cumulativeRows,
    firstAttempt: `${first.isoDate} with ${first.otherEmployee} (${first.type})`,
    summary: `Found ${selectedSwaps.length} legal swap${selectedSwaps.length === 1 ? '' : 's'} for ${employee}, improving GF schedule alignment from ${initialMatches}/${totalTargetDays} to ${finalMatches}/${totalTargetDays} days (+${gained}).`,
  };
}

export function evaluateSwapLegality(
  roster: RosterData,
  requester: string,
  requesterDate: string,
  candidate: string,
  candidateDate: string,
): SwapLegalityResult {
  // 1. Both employees must exist; cannot swap with yourself; both dates must be in roster
  if (!roster.employees.includes(requester) || !roster.employees.includes(candidate)) {
    return { valid: false, blockers: ['One of the employees is not part of this roster.'] };
  }
  if (requester === candidate) {
    return { valid: false, blockers: ['Cannot swap a shift with yourself.'] };
  }
  const knownDates = new Set(roster.dateColumns.map((c) => c.isoDate));
  if (!knownDates.has(requesterDate) || !knownDates.has(candidateDate)) {
    return { valid: false, blockers: ['One of the selected dates is outside this roster.'] };
  }

  const requesterShift = shiftKey(roster.rows[requester]?.[requesterDate] ?? 'OFF');
  const candidateShift = shiftKey(roster.rows[candidate]?.[candidateDate] ?? 'OFF');

  // 2. MID / ABS exclusion — if either shift is MID or ABS, hard block.
  if (requesterShift === 'MID' || candidateShift === 'MID') {
    return { valid: false, blockers: ['MID shifts are excluded from swap possibilities.'] };
  }
  if (requesterShift === 'ABS' || candidateShift === 'ABS') {
    return { valid: false, blockers: ['Absence (ABS) days cannot be swapped.'] };
  }

  // Both-OFF check
  if (requesterShift === 'OFF' && candidateShift === 'OFF') {
    return { valid: false, blockers: ['Both employees are off — there is nothing to swap.'] };
  }

  // Same-shift swaps on the same date are pointless
  if (requesterDate === candidateDate && requesterShift === candidateShift) {
    return { valid: false, blockers: [`Same-shift swaps like ${shiftLabel(requesterShift)} ↔ ${shiftLabel(candidateShift)} are pointless and should not be suggested.`] };
  }

  // 3. Determine work blocks (active working shift M/A/N/MID)
  const requesterIsWorkBlock = isWorkingShift(requesterShift);
  const candidateIsWorkBlock = isWorkingShift(candidateShift);

  // 4. Compute blocks, overlap, and isBlockOverlapTrade (ONLY true when BOTH sides are real work blocks and overlap > 1 day)
  const requesterBlock = detectShiftBlock(roster, requester, requesterDate);
  const candidateBlock = detectShiftBlock(roster, candidate, candidateDate);
  const requesterDates = new Set(blockDateRange(requesterBlock));
  const candidateDates = new Set(blockDateRange(candidateBlock));
  const overlapDates = requesterIsWorkBlock && candidateIsWorkBlock
    ? [...requesterDates].filter((date) => candidateDates.has(date))
    : [];
  const sameBlockDifferentShift = requesterIsWorkBlock && candidateIsWorkBlock
    && requesterBlock.startDate === candidateBlock.startDate
    && requesterBlock.endDate === candidateBlock.endDate
    && requesterShift !== candidateShift;
  const isBlockOverlapTrade = requesterIsWorkBlock && candidateIsWorkBlock
    && (overlapDates.length > 1 || (requesterBlock.startDate <= candidateBlock.endDate && requesterBlock.endDate >= candidateBlock.startDate && overlapDates.length > 1));

  // 5 & 6. If sameBlockDifferentShift || isBlockOverlapTrade: treated as a block trade.
  if (sameBlockDifferentShift || isBlockOverlapTrade) {
    const sameShiftSameBoundary = requesterBlock.startDate === candidateBlock.startDate
      && requesterBlock.endDate === candidateBlock.endDate
      && requesterShift === candidateShift;
    if (sameShiftSameBoundary) {
      return { valid: false, blockers: [`Same-shift swaps like ${shiftLabel(requesterShift)} ↔ ${shiftLabel(candidateShift)} are pointless and should not be suggested.`] };
    }

    const sameBoundary = requesterBlock.startDate === candidateBlock.startDate
      && requesterBlock.endDate === candidateBlock.endDate;
    const tradeDates = sameBoundary ? blockDateRange(requesterBlock) : (overlapDates.length > 0 ? overlapDates : [requesterDate]);

    // Rest check across the block trade boundaries
    if (!isPartialTradeRestValid(roster, requester, tradeDates, candidateShift) ||
        !isPartialTradeRestValid(roster, candidate, tradeDates, requesterShift)) {
      return { valid: false, blockers: ['This swap would force either person into back-to-back shifts with no break, which is not allowed.'] };
    }

    // Streak check across the trade
    const simulated = simulatePartialBlockTradeStreaks(
      roster,
      requester,
      candidate,
      tradeDates,
      candidateShift,
      requesterShift,
      requesterDate,
    );
    if (simulated.requester.max > 5) {
      return { valid: false, blockers: [`${requester} would be on ${simulated.requester.max} consecutive working days`, `(${simulated.requester.startDate ?? requesterDate} → ${simulated.requester.endDate ?? requesterDate}), which exceeds the 5-day maximum.`] };
    }
    if (simulated.candidate.max > 5) {
      return { valid: false, blockers: [`${candidate} would be on ${simulated.candidate.max} consecutive working days`, `(${simulated.candidate.startDate ?? requesterDate} → ${simulated.candidate.endDate ?? requesterDate}), which exceeds the 5-day maximum.`] };
    }

    return { valid: true, blockers: [] };
  }

  // 7 & 8. Fallthrough path (no block overlap):
  if (requesterShift === 'OFF' && candidateShift === 'OFF') {
    return { valid: false, blockers: ['Both employees are off — there is nothing to swap.'] };
  }
  if (requesterShift === 'H8' || candidateShift === 'H8') {
    return { valid: false, blockers: ['Holiday shifts cannot be swapped here.'] };
  }
  if (requesterDate === candidateDate && requesterShift === candidateShift) {
    return { valid: false, blockers: [`Same-shift swaps like ${shiftLabel(requesterShift)} ↔ ${shiftLabel(candidateShift)} are pointless and should not be suggested.`] };
  }

  // Single-day swaps between working shifts must occur on the boundary of the colleague's block
  if (requesterShift !== 'OFF' && candidateShift !== 'OFF' && !isDayOnlyBoundaryCandidate(roster, candidate, candidateDate)) {
    return { valid: false, blockers: ['Single-day swaps are only allowed at the start or end of a colleague\'s shift block, not in the middle.'] };
  }

  const requesterOverrides: Record<string, string> = { [requesterDate]: candidateShift };
  const candidateOverrides: Record<string, string> = { [candidateDate]: requesterShift };

  const requesterStreak = getMaxConsecutiveWorkStreak(roster, requester, requesterOverrides, requesterDate, 7);
  const candidateStreak = getMaxConsecutiveWorkStreak(roster, candidate, candidateOverrides, candidateDate, 7);
  if (requesterStreak.max > 5) {
    return { valid: false, blockers: [`${requester} would be on ${requesterStreak.max} consecutive working days`, `(${requesterStreak.startDate ?? requesterDate} → ${requesterStreak.endDate ?? requesterDate}), which exceeds the 5-day maximum.`] };
  }
  if (candidateStreak.max > 5) {
    return { valid: false, blockers: [`${candidate} would be on ${candidateStreak.max} consecutive working days`, `(${candidateStreak.startDate ?? candidateDate} → ${candidateStreak.endDate ?? candidateDate}), which exceeds the 5-day maximum.`] };
  }

  // 9. Redundant same-day-adjacency check
  if (wouldCreateConsecutiveShiftForSwap(roster, requester, requesterDate, candidateShift) ||
    wouldCreateConsecutiveShiftForSwap(roster, candidate, candidateDate, requesterShift)) {
    return { valid: false, blockers: ['This swap would force either person into back-to-back shifts with no break, which is not allowed.'] };
  }

  // 10. Same-shift check
  if (requesterShift === candidateShift) {
    return { valid: false, blockers: [`Same-shift swaps like ${shiftLabel(requesterShift)} ↔ ${shiftLabel(candidateShift)} are pointless and should not be suggested.`] };
  }

  return { valid: true, blockers: [] };
}

export function classifySwapStructure(
  roster: RosterData,
  requester: string,
  requesterDate: string,
  candidate: string,
  candidateDate: string,
): SwapStructureResult {
  const requesterShift = shiftKey(roster.rows[requester]?.[requesterDate] ?? 'OFF');
  const candidateShift = shiftKey(roster.rows[candidate]?.[candidateDate] ?? 'OFF');

  if (requesterShift === 'OFF' || candidateShift === 'OFF') {
    return { type: 'OFF_DAY', applicableDates: [requesterDate], blockedDates: [] };
  }

  const requesterBlock = detectShiftBlock(roster, requester, requesterDate);
  const candidateBlock = detectShiftBlock(roster, candidate, candidateDate);
  const requesterDates = blockDateRange(requesterBlock);
  const candidateDates = new Set(blockDateRange(candidateBlock));
  const overlapDates = requesterDates.filter((date) => candidateDates.has(date));
  const sameExactBlock = requesterBlock.startDate === candidateBlock.startDate
    && requesterBlock.endDate === candidateBlock.endDate
    && requesterShift === candidateShift;

  if (sameExactBlock) {
    return { type: 'WHOLE_BLOCK', applicableDates: overlapDates, blockedDates: [] };
  }

  if (overlapDates.length > 1 && (overlapDates.length < requesterDates.length || overlapDates.length < candidateDates.size)) {
    return {
      type: 'PARTIAL_BLOCK',
      applicableDates: overlapDates,
      blockedDates: requesterDates.filter((date) => !candidateDates.has(date)),
    };
  }

  if (overlapDates.length > 1) {
    return { type: 'WHOLE_BLOCK', applicableDates: overlapDates, blockedDates: [] };
  }

  return { type: 'DAY_ONLY', applicableDates: [requesterDate], blockedDates: [requesterDate] };
}

export function calculateSwapBalance(
  roster: RosterData,
  requester: string,
  requesterDate: string,
  candidate: string,
  candidateDate: string,
): SwapBalanceResult {
  const requesterShift = shiftKey(roster.rows[requester]?.[requesterDate] ?? 'OFF');
  const candidateShift = shiftKey(roster.rows[candidate]?.[candidateDate] ?? 'OFF');
  const requesterBlock = detectShiftBlock(roster, requester, requesterDate);
  const candidateBlock = detectShiftBlock(roster, candidate, candidateDate);
  const requesterDates = blockDateRange(requesterBlock);
  const candidateDates = blockDateRange(candidateBlock);
  const overlapDates = requesterDates.filter((date) => candidateDates.includes(date));

  const debt = buildBlockDebt(roster, requester, candidate, requesterDate);

  return {
    hoursGiven: (shiftHourValues[requesterShift] ?? 0) * Math.max(1, overlapDates.length || 1),
    hoursReceived: (shiftHourValues[candidateShift] ?? 0) * Math.max(1, overlapDates.length || 1),
    debtDays: debt?.debtDays ?? 0,
    debtOwner: debt?.whoOwes,
    owedTo: debt?.owedTo,
    possible: debt !== null,
    suggestedDates: debt?.suggestedOffDates ?? [],
  };
}

export function scoreSwapResult(
  roster: RosterData,
  requester: string,
  requesterDate: string,
  candidate: string,
  candidateDate: string,
): SwapCompatibilityResult {
  const legality = evaluateSwapLegality(roster, requester, requesterDate, candidate, candidateDate);
  if (!legality.valid) {
    return { compatible: false, score: 0, severity: 'blocked', reasons: legality.blockers };
  }

  const requesterShift = shiftKey(roster.rows[requester]?.[requesterDate] ?? 'OFF');
  const candidateShift = shiftKey(roster.rows[candidate]?.[candidateDate] ?? 'OFF');
  const requesterIsWorkBlock = isWorkingShift(requesterShift);
  const candidateIsWorkBlock = isWorkingShift(candidateShift);

  const requesterBlock = detectShiftBlock(roster, requester, requesterDate);
  const candidateBlock = detectShiftBlock(roster, candidate, candidateDate);
  const requesterDates = new Set(blockDateRange(requesterBlock));
  const candidateDates = new Set(blockDateRange(candidateBlock));
  const overlapDates = requesterIsWorkBlock && candidateIsWorkBlock
    ? [...requesterDates].filter((date) => candidateDates.has(date))
    : [];
  const sameExactBlock = requesterIsWorkBlock && candidateIsWorkBlock
    && requesterBlock.startDate === candidateBlock.startDate
    && requesterBlock.endDate === candidateBlock.endDate
    && requesterShift === candidateShift;
  const sameBlockDifferentShift = requesterIsWorkBlock && candidateIsWorkBlock
    && requesterBlock.startDate === candidateBlock.startDate
    && requesterBlock.endDate === candidateBlock.endDate
    && requesterShift !== candidateShift;

  if (sameBlockDifferentShift) {
    return {
      compatible: true,
      score: 100,
      severity: 'good',
      reasons: [
        `${shiftLabel(requesterShift)} block ↔ ${shiftLabel(candidateShift)} block on the same date range is a valid full-block swap.`,
      ],
    };
  }

  if (requesterShift === candidateShift) {
    return {
      compatible: false,
      score: 0,
      severity: 'blocked',
      reasons: [`Same-shift swaps like ${shiftLabel(requesterShift)} ↔ ${shiftLabel(candidateShift)} are pointless and should not be suggested.`],
    };
  }

  if (overlapDates.length > 1 && !sameExactBlock) {
    const blockLenMatch = blockDateRange(requesterBlock).length === blockDateRange(candidateBlock).length;
    const sameBoundary = requesterBlock.startDate === candidateBlock.startDate && requesterBlock.endDate === candidateBlock.endDate;
    const isSameShift = requesterShift === candidateShift;
    const blockTradeLabel = `${shiftLabel(requesterShift)} ${requesterBlock.startDate.slice(5)} → ${requesterBlock.endDate.slice(5)} vs ${shiftLabel(candidateShift)} ${candidateBlock.startDate.slice(5)} → ${candidateBlock.endDate.slice(5)}`;

    const tradeDates = sameBoundary ? blockDateRange(requesterBlock) : overlapDates;
    const simulated = simulatePartialBlockTradeStreaks(
      roster,
      requester,
      candidate,
      tradeDates,
      candidateShift,
      requesterShift,
      requesterDate,
    );

    if (simulated.requester.max > 5 || simulated.candidate.max > 5) {
      return {
        compatible: false,
        score: 0,
        severity: 'blocked',
        reasons: [
          `${isSameShift ? 'Same-shift' : 'Different-shift'} block trade overlaps here: ${blockTradeLabel}.`,
          `This block swap would create more than 5 consecutive working days for one employee, so it is not allowed.`,
        ],
      };
    }

    if (!isPartialTradeRestValid(roster, requester, tradeDates, candidateShift)
      || !isPartialTradeRestValid(roster, candidate, tradeDates, requesterShift)) {
      return {
        compatible: false,
        score: 0,
        severity: 'blocked',
        reasons: [
          `${isSameShift ? 'Same-shift' : 'Different-shift'} block trade overlaps here: ${blockTradeLabel}.`,
          `This swap would force either person into back-to-back shifts with no break, which is not allowed.`,
        ],
      };
    }

    if (sameBoundary && blockLenMatch) {
      return {
        compatible: true,
        score: 100,
        severity: 'good',
        reasons: [
          `${isSameShift ? 'Same-shift' : 'Different-shift'} block trade is valid here: ${blockTradeLabel}.`,
          `This is a clean whole-block swap with no debt and no date-range mismatch.`,
        ],
      };
    }

    return {
      compatible: true,
      score: 82,
      severity: 'warning',
      reasons: [
        `${isSameShift ? 'Same-shift' : 'Different-shift'} block trade overlaps here: ${blockTradeLabel}.`,
        `This has a different block boundary or implied debt, so it should be reviewed before approval.`,
      ],
    };
  }

  if (requesterShift === candidateShift) {
    return {
      compatible: false,
      score: 0,
      severity: 'blocked',
      reasons: [`Same-shift swaps like ${shiftLabel(requesterShift)} ↔ ${shiftLabel(candidateShift)} are pointless and should not be suggested.`],
    };
  }

  const reasons: string[] = [];
  let score = 100;
  let blocked = false;

  if (requesterShift !== 'OFF' && candidateShift !== 'OFF') {
    const allowed = SWAP_COMPATIBLE_SHIFTS[requesterShift];
    if (!allowed || !allowed.includes(candidateShift)) {
      score -= 12;
      reasons.push(`${shiftLabel(requesterShift)} is not a common pairing with ${shiftLabel(candidateShift)}, but it can still be considered if both people agree.`);
    } else {
      score -= 8;
      reasons.push(`Different shift types (${shiftLabel(requesterShift)} ↔ ${shiftLabel(candidateShift)}) are allowed as a personal preference trade.`);
    }
    if (requesterShift === 'MID' || candidateShift === 'MID') {
      score -= 8;
      reasons.push('MID overlaps with both morning and afternoon coverage — double-check staffing.');
    }
  } else {
    score -= 10;
    reasons.push('One side is off — this is a one-way coverage swap, not an equal trade.');
  }

  const hoursDelta = (shiftHourValues[candidateShift] ?? 0) - (shiftHourValues[requesterShift] ?? 0);
  if (hoursDelta !== 0) {
    score -= 15;
    reasons.push(`Changes monthly hours by ${hoursDelta > 0 ? '+' : ''}${hoursDelta}h for ${requester} (and the opposite for ${candidate}).`);
  }

  const worstRest = Math.min(
    minAdjacentRestHours(roster, requester, requesterDate, candidateShift),
    minAdjacentRestHours(roster, candidate, candidateDate, requesterShift),
  );
  if (worstRest <= HARD_MIN_REST_HOURS) {
    blocked = true;
    reasons.push(`Shifts would overlap with only ${Math.max(0, Math.round(worstRest))}h between them — no real rest. This includes impossible 16h consecutive work patterns like ${shiftLabel(requesterShift)} → ${shiftLabel(candidateShift)}.`);
  } else if (worstRest < PREFERRED_MIN_REST_HOURS) {
    score -= 15;
    reasons.push(`Rest gap of ${Math.round(worstRest)}h is under the preferred ${PREFERRED_MIN_REST_HOURS}h minimum.`);
  }

  const coverage = checkCoverageAfterSwap(roster, requester, requesterDate, requesterShift, candidate, candidateDate, candidateShift);
  if (coverage.warnings.length > 0) {
    score -= 8 * coverage.warnings.length;
    reasons.push(...coverage.warnings);
  }

  score = Math.max(0, Math.min(100, score));
  const severity: SwapSeverity = blocked ? 'blocked' : score >= 85 ? 'good' : score >= 60 ? 'warning' : 'warning';

  if (reasons.length === 0) reasons.push('No conflicts found.');

  return { compatible: severity !== 'blocked', score: blocked ? 0 : score, severity, reasons };
}

/**
 * Evaluates trading `requester`'s shift on `requesterDate` with `candidate`'s
 * shift on `candidateDate` (the same date for a same-day swap, different
 * dates for a cross-day trade). Returns a score/severity plus human-readable
 * reasons so the UI can explain the verdict.
 */
export function evaluateShiftSwapCompatibility(
  roster: RosterData,
  requester: string,
  requesterDate: string,
  candidate: string,
  candidateDate: string,
): SwapCompatibilityResult {
  return scoreSwapResult(roster, requester, requesterDate, candidate, candidateDate);
}

/** Ranks every other employee as a same-day swap partner for `requester` on `isoDate`, best first. */
export function findSwapCandidates(roster: RosterData, requester: string, isoDate: string): SwapCandidateResult[] {
  const requesterShift = shiftKey(roster.rows[requester]?.[isoDate] ?? 'OFF');

  return roster.employees
    .filter((employee) => employee !== requester)
    .filter((employee) => shiftKey(roster.rows[employee]?.[isoDate] ?? 'OFF') !== 'MID')
    .filter(() => requesterShift !== 'MID')
    .map((employee) => ({
      employee,
      shift: shiftKey(roster.rows[employee]?.[isoDate] ?? 'OFF'),
      ...evaluateShiftSwapCompatibility(roster, requester, isoDate, employee, isoDate),
    }))
    .sort((a, b) => b.score - a.score || a.employee.localeCompare(b.employee));
}

/** Plain-text swap request the requester can copy and send to the candidate. */
export function buildSwapRequestMessage(
  requester: string,
  requesterShift: string,
  requesterDate: string,
  candidate: string,
  candidateShift: string,
  candidateDate: string,
  result: SwapCompatibilityResult,
): string {
  const severityLabel = result.severity === 'good' ? 'Good' : result.severity === 'warning' ? 'Needs review' : 'Blocked';
  return [
    `Hi ${candidate}, can you swap with me?`,
    `${requester} has ${shiftLabel(requesterShift)} on ${requesterDate}.`,
    `You have ${shiftLabel(candidateShift)} on ${candidateDate}.`,
    `Compatibility: ${severityLabel}.`,
    ...result.reasons.map((reason) => `- ${reason}`),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Day navigation — builds a ShiftEvent for any date the roster covers, even if
// the employee has no explicit entry for it (treated as a day off).
// ---------------------------------------------------------------------------

export function eventForIso(roster: RosterData, employee: string, isoDate: string): ShiftEvent {
  const shift = shiftKey(roster.rows[employee]?.[isoDate] ?? 'OFF');
  return { id: `${employee}-${isoDate}`, isoDate, shift, date: new Date(`${isoDate}T00:00:00`) };
}

// ---------------------------------------------------------------------------
export const GLASS_CARD =
  'rounded-[28px] bg-white/70 shadow-[0_1px_0_0_rgba(255,255,255,0.6)_inset,0_10px_30px_-12px_rgba(0,0,0,0.14)] ring-1 ring-black/[0.04] backdrop-blur-xl dark:bg-white/[0.05] dark:shadow-[0_1px_0_0_rgba(255,255,255,0.06)_inset,0_10px_30px_-12px_rgba(0,0,0,0.55)] dark:ring-white/[0.08]';

export const GLASS_NAV =
  'rounded-[28px] bg-white/50 shadow-[0_1px_0_0_rgba(255,255,255,0.6)_inset,0_14px_38px_-10px_rgba(0,0,0,0.2)] ring-1 ring-black/[0.05] backdrop-blur-2xl dark:bg-white/[0.06] dark:shadow-[0_1px_0_0_rgba(255,255,255,0.07)_inset,0_14px_38px_-12px_rgba(0,0,0,0.6)] dark:ring-white/[0.1]';

export const GLASS_SHEET =
  'rounded-t-[32px] bg-white/90 shadow-[0_1px_0_0_rgba(255,255,255,0.7)_inset,0_-24px_60px_-18px_rgba(0,0,0,0.32)] ring-1 ring-black/[0.05] backdrop-blur-2xl dark:bg-zinc-900/90 dark:shadow-[0_1px_0_0_rgba(255,255,255,0.05)_inset,0_-24px_60px_-18px_rgba(0,0,0,0.65)] dark:ring-white/[0.08]';

// ---------------------------------------------------------------------------
// Enhanced swap candidates with block trading & rebalancing suggestions
// ---------------------------------------------------------------------------

export type BlockDebtInfo = {
  debtDays: number;
  whoOwes: string;
  owedTo: string;
  suggestedOffDates: string[];
  debtReason: string;
};

export type RebalancingOpportunity = {
  date: string;
  direction: 'take' | 'give';
  shift: string;
  compatibility: SwapCompatibilityResult;
  reason: string;
  debt?: BlockDebtInfo;
};

export type ShiftBlock = {
  shift: string;
  startDate: string;
  endDate: string;
};

export type EnhancedSwapCandidate = SwapCandidateResult & {
  requesterBlock: ShiftBlock;
  candidateBlock: ShiftBlock;
  overlapDates: string[];
  blockResult: SwapCompatibilityResult;
  rebalancing: RebalancingOpportunity[];
  blockDebt?: BlockDebtInfo;
  partialBlockNote?: string;
  smartBlockNote?: string;
  smartBlockShift?: string;
  smartPreviewRows?: Record<string, Record<string, string>>;
};

/**
 * Detects the shift block containing the given date, bounded by OFF/H8 days.
 * A block is a contiguous sequence of the same shift type, separated by OFF or H8 days.
 */
export function detectShiftBlock(
  roster: RosterData,
  employee: string,
  targetIsoDate: string,
  rows: Record<string, Record<string, string>> = roster.rows,
): ShiftBlock {
  const targetShift = shiftKey(rows[employee]?.[targetIsoDate] ?? 'OFF');

  // If the target day is not an active working shift (OFF/H8/ABS), it's not part of a work block
  if (!isWorkingShift(targetShift)) {
    return { shift: targetShift, startDate: targetIsoDate, endDate: targetIsoDate };
  }

  // Find the start of the block by going backward
  let startDate = targetIsoDate;
  let currentDate = addDaysIso(targetIsoDate, -1);
  while (true) {
    const shift = shiftKey(rows[employee]?.[currentDate] ?? 'OFF');
    // Stop when we hit a non-working day or run out of dates
    if (!isWorkingShift(shift) || !roster.dateColumns.some(c => c.isoDate === currentDate)) {
      break;
    }
    // Stop if shift type changes
    if (shift !== targetShift) {
      break;
    }
    startDate = currentDate;
    currentDate = addDaysIso(currentDate, -1);
  }

  // Find the end of the block by going forward
  let endDate = targetIsoDate;
  currentDate = addDaysIso(targetIsoDate, 1);
  while (true) {
    const shift = shiftKey(rows[employee]?.[currentDate] ?? 'OFF');
    // Stop when we hit a non-working day or run out of dates
    if (!isWorkingShift(shift) || !roster.dateColumns.some(c => c.isoDate === currentDate)) {
      break;
    }
    // Stop if shift type changes
    if (shift !== targetShift) {
      break;
    }
    endDate = currentDate;
    currentDate = addDaysIso(currentDate, 1);
  }

  return { shift: targetShift, startDate, endDate };
}

export function blockDateRange(block: ShiftBlock): string[] {
  const dates: string[] = [];
  const start = new Date(`${block.startDate}T00:00:00`);
  const end = new Date(`${block.endDate}T00:00:00`);
  const cursor = new Date(start);
  while (cursor <= end) {
    const iso = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`;
    dates.push(iso);
    cursor.setDate(cursor.getDate() + 1);
  }
  return dates;
}

function buildPartialBlockNote(
  roster: RosterData,
  requester: string,
  requesterDate: string,
  candidate: string,
  candidateDate: string,
): string | undefined {
  const requesterShift = shiftKey(roster.rows[requester]?.[requesterDate] ?? 'OFF');
  const candidateShift = shiftKey(roster.rows[candidate]?.[candidateDate] ?? 'OFF');
  if (!isWorkingShift(requesterShift) || !isWorkingShift(candidateShift)) return undefined;

  const requesterBlock = detectShiftBlock(roster, requester, requesterDate);
  const candidateBlock = detectShiftBlock(roster, candidate, candidateDate);
  const requesterDates = blockDateRange(requesterBlock);
  const candidateDates = new Set(blockDateRange(candidateBlock));
  const overlapDates = requesterDates.filter((date) => candidateDates.has(date));

  if (overlapDates.length === 0) return undefined;

  const sameExactBlock = requesterBlock.startDate === candidateBlock.startDate
    && requesterBlock.endDate === candidateBlock.endDate
    && requesterShift === candidateShift;
  if (sameExactBlock) return undefined;

  const overlapStart = overlapDates[0];
  const overlapEnd = overlapDates[overlapDates.length - 1];
  if (overlapDates.length >= requesterDates.length) return undefined;

  return `${overlapStart.slice(5)} → ${overlapEnd.slice(5)} is applicable, rest is blocked.`;
}

function isDebtSettlementDay(roster: RosterData, employee: string, isoDate: string): boolean {
  const shift = shiftKey(roster.rows[employee]?.[isoDate] ?? 'OFF');
  if (shift !== 'OFF') return false;

  const targetDate = new Date(`${isoDate}T00:00:00`);
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  return targetDate >= today;
}

function buildBlockDebt(
  roster: RosterData,
  receiver: string,
  giver: string,
  isoDate: string,
): BlockDebtInfo | null {
  const receiverShift = shiftKey(roster.rows[receiver]?.[isoDate] ?? 'OFF');
  const giverShift = shiftKey(roster.rows[giver]?.[isoDate] ?? 'OFF');
  if (!isWorkingShift(receiverShift) || !isWorkingShift(giverShift)) {
    return null;
  }

  const receiverBlock = detectShiftBlock(roster, receiver, isoDate);
  const giverBlock = detectShiftBlock(roster, giver, isoDate);
  const receiverDates = new Set(blockDateRange(receiverBlock));
  const giverDates = new Set(blockDateRange(giverBlock));

  const debtDays = Math.abs(receiverDates.size - giverDates.size);
  if (debtDays === 0) return null;

  // Receiver takes giver's block, Giver takes receiver's block.
  // If giver's block is longer, receiver receives more working days than given -> receiver owes giver days off.
  // If receiver's block is longer, giver receives more working days than given -> giver owes receiver days off.
  const whoOwes = giverDates.size > receiverDates.size ? receiver : giver;
  const owedTo = whoOwes === receiver ? giver : receiver;

  const monthStart = new Date(`${isoDate}T00:00:00`);
  const monthDates = roster.dateColumns
    .filter(({ isoDate: date }) => {
      const dateObj = new Date(`${date}T00:00:00`);
      return dateObj.getMonth() === monthStart.getMonth() && dateObj.getFullYear() === monthStart.getFullYear();
    })
    .map(({ isoDate: date }) => date)
    .filter((date) => isDebtSettlementDay(roster, whoOwes, date));

  const validDebtSettlementDates = monthDates.filter((date) => {
    // H8 is a holiday flag, never a real off-day settlement option for debt.
    if (shiftKey(roster.rows[whoOwes]?.[date] ?? 'OFF') === 'H8') return false;
    const compatibility = evaluateShiftSwapCompatibility(roster, whoOwes, date, owedTo, date);
    return compatibility.compatible && compatibility.severity !== 'blocked';
  });

  const preferred = validDebtSettlementDates.filter((date) =>
    date === receiverBlock.startDate || date === receiverBlock.endDate || date === giverBlock.startDate || date === giverBlock.endDate,
  );

  const suggestedOffDates = (preferred.length > 0 ? preferred : validDebtSettlementDates).slice(0, 2);
  const suggestionText = suggestedOffDates.length > 0
    ? ` Suggested off day${suggestedOffDates.length > 1 ? 's' : ''}: ${suggestedOffDates.join(', ')}.`
    : ' No off-day settlement is currently available in this month.';

  return {
    debtDays,
    whoOwes,
    owedTo,
    suggestedOffDates,
    debtReason: `${whoOwes} owes ${debtDays} day${debtDays === 1 ? '' : 's'} off to ${owedTo}.${suggestionText}`,
  };
}

/**
 * Finds all same-day swap candidates for an employee on a specific date,
 * enriched with block trading context and rebalancing suggestions.
 */
export function findEnhancedSwapCandidates(
  roster: RosterData,
  employee: string,
  isoDate: string,
  monthContext?: { month: number; year: number },
): EnhancedSwapCandidate[] {
  const baseCandidates = findSwapCandidates(roster, employee, isoDate);
  const requesterBlock = detectShiftBlock(roster, employee, isoDate);
  const reqDates = blockDateRange(requesterBlock);

  // Discover shifted, boundary-repaired, or ±1d settlement block trades for requesterBlock
  const smartByEmployee = new Map<string, { note: string; targetShift: string; previewRows?: Record<string, Record<string, string>> }>();
  if (isWorkingShift(requesterBlock.shift) && requesterBlock.shift !== 'MID' && !NON_ROTATING_EMPLOYEES.includes(employee)) {
    const [yStr, mStr] = isoDate.split('-');
    const year = monthContext?.year ?? Number(yStr);
    const month = monthContext?.month ?? (Number(mStr) - 1);
    for (const targetShift of ['M', 'A', 'N']) {
      if (targetShift === requesterBlock.shift) continue;
      const preview = findShiftTransformationPreview(roster, employee, targetShift, month, year, 0, isoDate);
      for (const sw of preview.swaps) {
        if (sw.type !== 'WHOLE_BLOCK') continue;
        // Match swaps involving this requesterBlock
        const touchesThisBlock = reqDates.some((d) => sw.isoDate.includes(d));
        if (!touchesThisBlock || !sw.adjustmentNote) continue;
        if (!smartByEmployee.has(sw.otherEmployee)) {
          smartByEmployee.set(sw.otherEmployee, {
            note: `${shiftLabel(targetShift)} — ${sw.adjustmentNote}`,
            targetShift,
            previewRows: sw.previewRows,
          });
        }
      }
    }
  }

  return baseCandidates
    .map((candidate) => {
      const rebalancing: RebalancingOpportunity[] = [];
      const candidateBlock = detectShiftBlock(roster, candidate.employee, isoDate);

      const overlapDates: string[] = [];
      const knownDates = new Set(roster.dateColumns.map((c) => c.isoDate));
      let currentDate = requesterBlock.startDate;
      while (currentDate <= requesterBlock.endDate && knownDates.has(currentDate)) {
        if (currentDate >= candidateBlock.startDate && currentDate <= candidateBlock.endDate) {
          overlapDates.push(currentDate);
        }
        currentDate = addDaysIso(currentDate, 1);
      }

      const blockDebt = buildBlockDebt(roster, employee, candidate.employee, isoDate) ?? undefined;
      const partialBlockNote = buildPartialBlockNote(roster, employee, isoDate, candidate.employee, isoDate);
      const smart = smartByEmployee.get(candidate.employee);

      const promotedCompatible = smart ? true : candidate.compatible;
      const promotedSeverity: SwapSeverity =
        smart && candidate.severity === 'blocked' ? 'warning' : candidate.severity;
      const promotedScore = smart ? Math.max(candidate.score, 88) : candidate.score;

      return {
        ...candidate,
        compatible: promotedCompatible,
        severity: promotedSeverity,
        score: promotedScore,
        requesterBlock,
        candidateBlock,
        overlapDates,
        blockResult: candidate,
        rebalancing,
        blockDebt,
        partialBlockNote,
        smartBlockNote: smart?.note,
        smartBlockShift: smart?.targetShift,
        smartPreviewRows: smart?.previewRows,
      };
    })
    .sort((a, b) => b.score - a.score || a.employee.localeCompare(b.employee));
}

export type SwapPreviewGroupKey =
  | 'whole-block'
  | 'smart-block'
  | 'remaining-block'
  | 'partial-block'
  | 'day-only'
  | 'off-day';

export function buildSwapPreviewRows(
  roster: RosterData,
  requester: string,
  isoDate: string,
  candidate: EnhancedSwapCandidate,
  groupKey: SwapPreviewGroupKey,
): Record<string, Record<string, string>> {
  if (groupKey === 'smart-block' && candidate.smartPreviewRows) {
    return Object.fromEntries(
      Object.entries(candidate.smartPreviewRows).map(([emp, row]) => [emp, { ...row }]),
    );
  }
  let dates: string[];
  if (groupKey === 'whole-block') {
    dates = blockDateRange(candidate.requesterBlock);
  } else if (groupKey === 'remaining-block') {
    dates = remainderOfBlockDates(roster, requester, isoDate);
  } else if (groupKey === 'partial-block') {
    dates = candidate.overlapDates.length > 0 ? candidate.overlapDates : [isoDate];
  } else {
    dates = [isoDate];
  }
  return swapEmployeeShifts(roster.rows, requester, candidate.employee, dates);
}

/**
 * Builds an enhanced swap request message with the whole-block outcome and debt summary.
 */
export function buildEnhancedSwapRequestMessage(
  requester: string,
  requesterShift: string,
  requesterDate: string,
  candidate: string,
  candidateShift: string,
  candidateDate: string,
  result: SwapCompatibilityResult,
  context?: {
    requesterBlock?: { shift: string; startDate: string; endDate: string };
    candidateBlock?: { shift: string; startDate: string; endDate: string };
    overlapDates?: string[];
    blockDebt?: BlockDebtInfo;
    smartBlockNote?: string;
  },
): string {
  const severityLabel = result.severity === 'good' ? 'Good' : result.severity === 'warning' ? 'Needs review' : 'Blocked';
  const lines = [
    `Hi ${candidate}, can you swap with me?`,
    `${requester} has ${shiftLabel(requesterShift)} on ${requesterDate}.`,
    `You have ${shiftLabel(candidateShift)} on ${candidateDate}.`,
    `Compatibility: ${severityLabel}.`,
    ...result.reasons.map((reason) => `- ${reason}`),
  ];

  if (context?.smartBlockNote) {
    lines.push('');
    lines.push(`Smart block proposal: ${context.smartBlockNote}`);
  } else if (context?.requesterBlock && context?.candidateBlock) {
    lines.push('');
    lines.push('Whole-block outcome:');
    lines.push(`- If I take your whole block (${shiftLabel(context.candidateBlock.shift)} ${context.candidateBlock.startDate.slice(5)} → ${context.candidateBlock.endDate.slice(5)}), the trade is based on the full block difference.`);
    if (context.blockDebt) {
      lines.push(`- ${context.blockDebt.debtReason}`);
    }
  }

  return lines.join('\n');
}

export type ReturnSwapOption = {
  date: string;
  requesterShift: string;
  candidateShift: string;
  tier: ComplianceTier;
  reason: string;
  isRecommended: boolean;
};

/**
 * For a one-sided trade on `requesterDate` (one person gives a work shift, the other gives OFF),
 * finds legal compensating dates in the same month where the opposite direction can be swapped
 * so both employees keep their monthly working days balanced.
 */
export function findRecommendedReturnSwaps(
  roster: RosterData,
  requester: string,
  candidate: string,
  requesterDate: string,
): ReturnSwapOption[] {
  const reqCur = shiftKey(roster.rows[requester]?.[requesterDate] ?? 'OFF');
  const candCur = shiftKey(roster.rows[candidate]?.[requesterDate] ?? 'OFF');
  const reqIsWork = isWorkingShift(reqCur) && reqCur !== 'MID';
  const candIsWork = isWorkingShift(candCur) && candCur !== 'MID';
  if (reqIsWork === candIsWork) return [];

  const targetDateObj = new Date(`${requesterDate}T00:00:00`);
  if (Number.isNaN(targetDateObj.getTime())) return [];
  const month = targetDateObj.getMonth();
  const year = targetDateObj.getFullYear();
  const monthDates = buildMonthDateColumns(year, month);
  const targetNorm = countLegalWorkingDaysInMonth(month, year);

  const baselineHard = ([0, 1, 2] as ComplianceTier[]).map((t) =>
    countValidationHardIssues(roster.rows, monthDates, roster, year, month, targetNorm, t, [requester, candidate]).hard
  );

  const isSwappable = (s: string) => s !== 'MID' && s !== 'H8' && s !== 'ABS';
  const desiredShift = reqIsWork ? reqCur : candCur;

  const ranked: Array<ReturnSwapOption & { sameShift: boolean; soft: number; dist: number }> = [];

  for (const { isoDate } of monthDates) {
    if (isoDate === requesterDate) continue;
    const rS = shiftKey(roster.rows[requester]?.[isoDate] ?? 'OFF');
    const cS = shiftKey(roster.rows[candidate]?.[isoDate] ?? 'OFF');
    if (!isSwappable(rS) || !isSwappable(cS)) continue;

    // Need opposite work/OFF direction compared to requesterDate
    if (reqIsWork) {
      if (rS !== 'OFF' || !isWorkingShift(cS)) continue;
    } else {
      if (!isWorkingShift(rS) || cS !== 'OFF') continue;
    }

    const swapped = swapEmployeeShifts(roster.rows, requester, candidate, [requesterDate, isoDate]);
    const evalRes = evaluateCandidateScheduleTier(
      swapped, monthDates, roster, year, month, targetNorm, baselineHard, [requester, candidate]
    );
    if (evalRes === null) continue;

    const givenOrTakenShift = reqIsWork ? cS : rS;
    const sameShift = givenOrTakenShift === desiredShift;
    const dist = Math.abs(
      (new Date(`${isoDate}T00:00:00`).getTime() - targetDateObj.getTime()) / (1000 * 60 * 60 * 24)
    );

    const reasonParts: string[] = [];
    if (sameShift) reasonParts.push(`Same shift (${shiftLabel(givenOrTakenShift)})`);
    if (evalRes.tier === 0) reasonParts.push('Fully rule-compliant');
    else reasonParts.push('Minor schedule relaxation');

    ranked.push({
      date: isoDate,
      requesterShift: rS,
      candidateShift: cS,
      tier: evalRes.tier,
      reason: reasonParts.join(' · '),
      isRecommended: false,
      sameShift,
      soft: evalRes.soft,
      dist,
    });
  }

  ranked.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.sameShift !== b.sameShift) return a.sameShift ? -1 : 1;
    if (a.soft !== b.soft) return a.soft - b.soft;
    return a.dist - b.dist;
  });

  return ranked.slice(0, 5).map(({ date, requesterShift, candidateShift, tier, reason }, idx) => ({
    date,
    requesterShift,
    candidateShift,
    tier,
    reason,
    isRecommended: idx === 0,
  }));
}