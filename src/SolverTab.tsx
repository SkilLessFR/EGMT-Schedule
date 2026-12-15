import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Eye,
  Heart,
  Loader2,
  Send,
  Sparkles,
  UploadCloud,
} from 'lucide-react';
import type { RosterData } from './types';
import {
  colorFor,
  GLASS_CARD,
  initials,
  isNationalHoliday,
  shiftKey,
} from './scheduleUtils';
import { parseGirlfriendScheduleImage, type ParsedGfShift } from './gfScheduleParser';
import { sendSwapNotificationRequest } from './swapNotificationService';
import {
  solveShiftGoalsAsync,
  type ShiftSolverResult,
  type SolverGoalMode,
  type SolverSolution,
  type SolverSwapStep,
} from './schedule/shiftSolver';

export interface SolverPreviewSwapPayload {
  rows: Record<string, Record<string, string>>;
  partner: string;
  groupLabel: string;
  note?: string;
}

export interface SolverTabProps {
  roster: RosterData | null;
  currentMonth: number;
  currentYear: number;
  selectedEmployee: string;
  authenticatedEmployee: string | null;
  isAlexandruStoian: boolean;
  glassCardClass?: string;
  onOpenEmployeePicker: () => void;
  onPrevMonth: () => void;
  onNextMonth: () => void;
  onJumpToMonth: (month: number, year: number) => void;
  onPreviewSwap: (preview: SolverPreviewSwapPayload) => void;
}

type DateGoalShift = 'OFF' | 'M' | 'A' | 'N';

const DATE_GOAL_CYCLE: (DateGoalShift | null)[] = [null, 'OFF', 'M', 'A', 'N'];
const WEEKDAY_HEADERS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

function buildMonthGridDays(month: number, year: number): Date[] {
  const first = new Date(year, month, 1);
  const startOffset = (first.getDay() + 6) % 7;
  const start = new Date(year, month, 1 - startOffset);
  return Array.from(
    { length: 42 },
    (_, index) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + index),
  );
}

function toIsoDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function goalBadgeClasses(goal: DateGoalShift): string {
  switch (goal) {
    case 'M':
      return 'bg-green-500 text-white';
    case 'A':
      return 'bg-orange-500 text-white';
    case 'N':
      return 'bg-purple-500 text-white';
    case 'OFF':
      return 'bg-blue-500 text-white';
  }
}

export default function SolverTab({
  roster,
  currentMonth,
  currentYear,
  selectedEmployee,
  authenticatedEmployee,
  isAlexandruStoian,
  glassCardClass = GLASS_CARD,
  onOpenEmployeePicker,
  onPrevMonth,
  onNextMonth,
  onJumpToMonth,
  onPreviewSwap,
}: SolverTabProps) {
  const [goalMode, setGoalMode] = useState<SolverGoalMode>('SHIFT_FOCUS');
  const [targetShift, setTargetShift] = useState<'M' | 'A' | 'N'>('M');
  const [dateGoals, setDateGoals] = useState<Record<string, DateGoalShift>>({});

  // GF Schedule state (exclusive to Stoian Alexandru-Gabriel)
  const gfFileInputRef = useRef<HTMLInputElement | null>(null);
  const [gfSchedule, setGfSchedule] = useState<{
    shiftsByDate: Record<string, ParsedGfShift>;
    fileName: string;
  } | null>(null);
  const [isParsingGf, setIsParsingGf] = useState(false);
  const [gfError, setGfError] = useState<string | null>(null);

  // Solver execution state
  const [isSolving, setIsSolving] = useState(false);
  const [solverResult, setSolverResult] = useState<ShiftSolverResult | null>(null);
  const [selectedSolutionIdx, setSelectedSolutionIdx] = useState(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Swap request send tracking
  const [sendingStepKey, setSendingStepKey] = useState<string | null>(null);
  const [sentStepKeys, setSentStepKeys] = useState<Record<string, string>>({});

  // Reset GF mode if employee changes away from Stoian Alexandru-Gabriel
  useEffect(() => {
    if (!isAlexandruStoian && goalMode === 'GF_ALIGNMENT') {
      setGoalMode('SHIFT_FOCUS');
    }
  }, [isAlexandruStoian, goalMode]);

  // Clear stale results and abort active search when month, year, or employee changes
  useEffect(() => {
    abortControllerRef.current?.abort();
    setIsSolving(false);
    setSolverResult(null);
    setSelectedSolutionIdx(0);
    setDateGoals({});
    setSentStepKeys({});
  }, [currentMonth, currentYear, selectedEmployee]);

  // Abort on unmount
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const monthTitle = useMemo(
    () => new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric' }).format(new Date(currentYear, currentMonth)),
    [currentMonth, currentYear],
  );

  const shortMonthTitle = useMemo(
    () => new Intl.DateTimeFormat('en', { month: 'short', year: 'numeric' }).format(new Date(currentYear, currentMonth)),
    [currentMonth, currentYear],
  );

  const hasRosterForCurrentMonth = useMemo(() => {
    if (!roster) return false;
    return roster.dateColumns.some((col) => {
      const d = new Date(`${col.isoDate}T00:00:00`);
      return d.getMonth() === currentMonth && d.getFullYear() === currentYear;
    });
  }, [roster, currentMonth, currentYear]);

  const gridDays = useMemo(() => buildMonthGridDays(currentMonth, currentYear), [currentMonth, currentYear]);
  const pickedDaysCount = useMemo(() => Object.keys(dateGoals).length, [dateGoals]);

  const activeSolution: SolverSolution | null = useMemo(() => {
    if (!solverResult || solverResult.solutions.length === 0) return null;
    return solverResult.solutions[selectedSolutionIdx] ?? solverResult.solutions[0];
  }, [solverResult, selectedSolutionIdx]);

  const runSolver = useCallback(
    async (overrideGfShifts?: Record<string, ParsedGfShift>, modeOverride?: SolverGoalMode) => {
      if (!roster || !selectedEmployee) return;
      const effectiveMode = modeOverride ?? goalMode;

      if (effectiveMode === 'GF_ALIGNMENT' && !overrideGfShifts && !gfSchedule) {
        gfFileInputRef.current?.click();
        return;
      }

      if (effectiveMode === 'DATE_GOALS' && Object.keys(dateGoals).length === 0) {
        setSolverResult({
          possible: false,
          mode: 'DATE_GOALS',
          solutions: [],
          elapsedMs: 0,
          error: 'Tap at least one day on the calendar to pick a shift or OFF day.',
        });
        return;
      }

      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      setIsSolving(true);
      setSolverResult(null);
      setSelectedSolutionIdx(0);
      setSentStepKeys({});

      try {
        const result = await solveShiftGoalsAsync({
          roster,
          employee: selectedEmployee,
          month: currentMonth,
          year: currentYear,
          mode: effectiveMode,
          targetShift: effectiveMode === 'SHIFT_FOCUS' ? targetShift : undefined,
          dateGoals: effectiveMode === 'DATE_GOALS' ? dateGoals : undefined,
          gfShiftsByDate:
            effectiveMode === 'GF_ALIGNMENT' ? (overrideGfShifts ?? gfSchedule?.shiftsByDate) : undefined,
          beamWidth: 6,
          maxDepth: 6,
          timeBudgetMs: 1800,
          maxSolutions: 4,
          signal: controller.signal,
        });

        if (!controller.signal.aborted) {
          setSolverResult(result);
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setSolverResult({
            possible: false,
            mode: effectiveMode,
            solutions: [],
            elapsedMs: 0,
            error: err instanceof Error ? err.message : 'Something went wrong while finding swaps.',
          });
        }
      } finally {
        if (abortControllerRef.current === controller) {
          setIsSolving(false);
        }
      }
    },
    [roster, selectedEmployee, goalMode, targetShift, dateGoals, gfSchedule, currentMonth, currentYear],
  );

  const handleCancelSolve = () => {
    abortControllerRef.current?.abort();
    setIsSolving(false);
  };

  const handleCycleDateGoal = (dayIso: string) => {
    setDateGoals((prev) => {
      const current = prev[dayIso] ?? null;
      const idx = DATE_GOAL_CYCLE.indexOf(current);
      const next = DATE_GOAL_CYCLE[(idx + 1) % DATE_GOAL_CYCLE.length];
      const updated = { ...prev };
      if (next === null) {
        delete updated[dayIso];
      } else {
        updated[dayIso] = next;
      }
      return updated;
    });
    setSolverResult(null);
  };

  const handleGfUpload = async (file: File) => {
    setIsParsingGf(true);
    setGfError(null);
    try {
      const parsed = await parseGirlfriendScheduleImage(file, currentYear, currentMonth);
      setGfSchedule({
        shiftsByDate: parsed.shiftsByDate,
        fileName: file.name,
      });
      setGoalMode('GF_ALIGNMENT');
      await runSolver(parsed.shiftsByDate, 'GF_ALIGNMENT');
    } catch (err) {
      setGfError(err instanceof Error ? err.message : 'Could not read that schedule image.');
    } finally {
      setIsParsingGf(false);
    }
  };

  const handleSendStepRequest = async (step: SolverSwapStep) => {
    const key = `${step.stepIndex}-${step.otherEmployee}-${step.primaryDate}`;
    if (sendingStepKey || sentStepKeys[key]) return;

    setSendingStepKey(key);
    try {
      const sender = authenticatedEmployee || selectedEmployee;
      const res = await sendSwapNotificationRequest({
        fromEmployee: sender,
        toEmployee: step.otherEmployee,
        date: step.primaryDate,
        requesterShift: step.from,
        candidateShift: step.to,
        message: `Hi ${step.otherEmployee.split(' ')[0]}, would you like to swap (${step.isoDateLabel})? ${step.description}`,
        preview: {
          groupLabel: `Step ${step.stepIndex + 1} · ${step.isoDateLabel}`,
          note: step.description,
          changes: step.changes.map((c) => ({
            date: c.date,
            recipientBefore: c.partnerBefore,
            recipientAfter: c.partnerAfter,
            requesterBefore: c.requesterBefore,
            requesterAfter: c.requesterAfter,
          })),
        },
      });
      setSentStepKeys((prev) => ({
        ...prev,
        [key]: res.message || `Sent to ${step.otherEmployee}`,
      }));
    } finally {
      setSendingStepKey(null);
    }
  };

  const isGfMode = isAlexandruStoian && goalMode === 'GF_ALIGNMENT';
  const hasMultipleSolutions = Boolean(solverResult?.possible && solverResult.solutions.length > 1);

  return (
    <div className="mx-auto w-full max-w-2xl px-4 pb-44 pt-5 sm:px-5 lg:px-0 lg:pb-10 space-y-5">
      {/* Header & Month Switcher */}
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-[28px] font-bold tracking-tight text-zinc-900 dark:text-white">
          Shift Solver
        </h1>

        <div className="flex items-center gap-0.5 rounded-full border border-zinc-950/10 dark:border-white/10 bg-zinc-950/[0.04] dark:bg-white/[0.06] p-1">
          <button
            type="button"
            onClick={onPrevMonth}
            className="flex size-7 items-center justify-center rounded-full text-zinc-600 dark:text-zinc-300 hover:bg-white/80 dark:hover:bg-white/10 active:scale-95 transition-all cursor-pointer"
            title="Previous month"
          >
            <ChevronLeft className="size-4" />
          </button>
          <span className="px-2.5 text-[13px] font-semibold text-zinc-800 dark:text-zinc-100 whitespace-nowrap">
            {shortMonthTitle}
          </span>
          <button
            type="button"
            onClick={onNextMonth}
            className="flex size-7 items-center justify-center rounded-full text-zinc-600 dark:text-zinc-300 hover:bg-white/80 dark:hover:bg-white/10 active:scale-95 transition-all cursor-pointer"
            title="Next month"
          >
            <ChevronRight className="size-4" />
          </button>
        </div>
      </div>

      {!hasRosterForCurrentMonth && (
        <div className="flex items-center justify-between gap-3 rounded-2xl border border-amber-500/25 bg-amber-500/10 px-4 py-3 text-[13px] text-amber-700 dark:text-amber-300">
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="size-4 shrink-0" />
            <span className="truncate">No schedule loaded for {monthTitle}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              if (roster && roster.dateColumns.length > 0) {
                const lastCol = roster.dateColumns[roster.dateColumns.length - 1];
                const d = new Date(`${lastCol.isoDate}T00:00:00`);
                onJumpToMonth(d.getMonth(), d.getFullYear());
              }
            }}
            className="shrink-0 rounded-full bg-amber-500/20 px-3 py-1 text-[12px] font-semibold hover:bg-amber-500/30 transition-colors cursor-pointer"
          >
            Jump to Active
          </button>
        </div>
      )}

      {/* Simple Setup Card */}
      <div className={`rounded-2xl ${glassCardClass} divide-y divide-zinc-950/5 dark:divide-white/5`}>
        {/* Employee Row */}
        <div className="flex items-center justify-between gap-3 px-4 py-3.5">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-blue-500/15 text-[12px] font-bold text-blue-600 dark:text-blue-400">
              {initials(selectedEmployee)}
            </div>
            <p className="truncate text-[15px] font-semibold text-zinc-900 dark:text-zinc-100" title={selectedEmployee}>
              {selectedEmployee}
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenEmployeePicker}
            className="shrink-0 rounded-full bg-zinc-950/[0.06] dark:bg-white/10 px-3 py-1 text-[12px] font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-950/10 dark:hover:bg-white/15 active:scale-95 transition-all cursor-pointer"
          >
            Change
          </button>
        </div>

        {/* Goal Selector Row */}
        <div className="p-4 space-y-3.5">
          <div className="flex items-center gap-1.5 rounded-xl bg-zinc-950/[0.05] dark:bg-white/[0.06] p-1">
            {([
              { code: 'M', label: 'M', title: 'Morning' },
              { code: 'A', label: 'A', title: 'Afternoon' },
              { code: 'N', label: 'N', title: 'Night' },
            ] as const).map(({ code, label, title }) => {
              const active = goalMode === 'SHIFT_FOCUS' && targetShift === code;
              return (
                <button
                  key={code}
                  type="button"
                  title={title}
                  onClick={() => {
                    setGoalMode('SHIFT_FOCUS');
                    setTargetShift(code);
                    setSolverResult(null);
                  }}
                  className={`flex-1 rounded-lg py-2 text-[13px] font-semibold transition-all cursor-pointer ${
                    active
                      ? 'bg-blue-500 text-white shadow-sm'
                      : 'text-zinc-600 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-white'
                  }`}
                >
                  {label}
                </button>
              );
            })}

            <button
              type="button"
              onClick={() => {
                setGoalMode('DATE_GOALS');
                setSolverResult(null);
              }}
              className={`flex-[1.5] rounded-lg py-2 px-2 text-[13px] font-semibold transition-all cursor-pointer whitespace-nowrap ${
                goalMode === 'DATE_GOALS'
                  ? 'bg-blue-500 text-white shadow-sm'
                  : 'text-zinc-600 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-white'
              }`}
            >
              Pick Days{pickedDaysCount > 0 ? ` (${pickedDaysCount})` : ''}
            </button>

            {isAlexandruStoian && (
              <button
                type="button"
                onClick={() => {
                  setGoalMode('GF_ALIGNMENT');
                  setSolverResult(null);
                  setGfError(null);
                  gfFileInputRef.current?.click();
                }}
                className={`flex items-center justify-center gap-1 rounded-lg py-2 px-3 text-[13px] font-semibold transition-all cursor-pointer ${
                  goalMode === 'GF_ALIGNMENT'
                    ? 'bg-pink-500 text-white shadow-sm'
                    : 'text-pink-600 dark:text-pink-400 hover:bg-pink-500/10'
                }`}
                title="GF Schedule"
              >
                <Heart className="size-3.5 shrink-0" />
                <span>GF</span>
              </button>
            )}
          </div>

          {/* Hidden GF file input */}
          {isAlexandruStoian && (
            <input
              ref={gfFileInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={async (e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (!file) return;
                await handleGfUpload(file);
              }}
            />
          )}

          {/* Pick Days Mini Calendar */}
          {goalMode === 'DATE_GOALS' && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between px-0.5 text-[12px] text-zinc-500 dark:text-zinc-400">
                <span>Tap a day: OFF → M → A → N</span>
                {pickedDaysCount > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setDateGoals({});
                      setSolverResult(null);
                    }}
                    className="font-semibold text-blue-500 hover:text-blue-400 cursor-pointer"
                  >
                    Clear
                  </button>
                )}
              </div>

              <div className="overflow-hidden rounded-xl border border-zinc-950/10 dark:border-white/10 bg-zinc-950/[0.02] dark:bg-white/[0.02]">
                <div className="grid grid-cols-7 border-b border-zinc-950/5 dark:border-white/5 text-center text-[11px] font-medium text-zinc-400">
                  {WEEKDAY_HEADERS.map((d, idx) => (
                    <div key={`${d}-${idx}`} className="py-1.5">
                      {d}
                    </div>
                  ))}
                </div>
                <div className="grid grid-cols-7">
                  {gridDays.map((day, idx) => {
                    const dayIso = toIsoDate(day);
                    const inMonth = day.getMonth() === currentMonth;
                    const goal = dateGoals[dayIso];
                    const currentShift = shiftKey(roster?.rows[selectedEmployee]?.[dayIso] ?? 'OFF');
                    const isRightCol = (idx + 1) % 7 === 0;
                    const isHoliday = isNationalHoliday(dayIso);

                    return (
                      <button
                        key={dayIso}
                        type="button"
                        disabled={!inMonth}
                        onClick={() => inMonth && handleCycleDateGoal(dayIso)}
                        className={`flex flex-col items-center justify-center py-1.5 min-h-[44px] border-b ${
                          !isRightCol ? 'border-r' : ''
                        } border-zinc-950/[0.05] dark:border-white/[0.05] transition-colors ${
                          !inMonth
                            ? 'opacity-20 cursor-default'
                            : goal
                            ? 'bg-blue-500/10 dark:bg-blue-500/15 cursor-pointer'
                            : 'hover:bg-zinc-950/[0.04] dark:hover:bg-white/[0.04] cursor-pointer'
                        }`}
                      >
                        <span
                          className={`text-[12px] font-medium leading-none ${
                            isHoliday
                              ? 'text-red-500 font-semibold'
                              : 'text-zinc-700 dark:text-zinc-300'
                          }`}
                        >
                          {day.getDate()}
                        </span>

                        {inMonth && (
                          goal ? (
                            <span
                              className={`mt-1 rounded-full px-1.5 py-[1px] text-[9px] font-bold leading-none ${goalBadgeClasses(goal)}`}
                            >
                              {goal}
                            </span>
                          ) : (
                            <span className="mt-1 text-[9px] text-zinc-400 dark:text-zinc-500 leading-none">
                              {currentShift === 'OFF' ? '·' : currentShift}
                            </span>
                          )
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* GF Schedule Compact Status */}
          {isGfMode && (
            <div className="space-y-2">
              {gfSchedule ? (
                <div className="flex items-center justify-between gap-2 rounded-xl bg-pink-500/10 px-3 py-2 text-[12px]">
                  <div className="flex items-center gap-2 min-w-0 text-pink-700 dark:text-pink-300">
                    <Heart className="size-3.5 shrink-0 text-pink-500" />
                    <span className="truncate font-medium">{gfSchedule.fileName}</span>
                  </div>
                  <button
                    type="button"
                    disabled={isParsingGf}
                    onClick={() => gfFileInputRef.current?.click()}
                    className="shrink-0 rounded-full bg-pink-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-pink-600 dark:text-pink-300 hover:bg-pink-500/25 cursor-pointer"
                  >
                    {isParsingGf ? 'Reading...' : 'Change'}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={isParsingGf}
                  onClick={() => {
                    setGfError(null);
                    gfFileInputRef.current?.click();
                  }}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-pink-500/40 bg-pink-500/5 py-3 text-[13px] font-semibold text-pink-600 dark:text-pink-300 hover:bg-pink-500/10 transition-colors cursor-pointer"
                >
                  {isParsingGf ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <UploadCloud className="size-4" />
                  )}
                  <span>{isParsingGf ? 'Reading schedule...' : 'Upload GF Schedule Screenshot'}</span>
                </button>
              )}

              {gfError && (
                <p className="px-1 text-[12px] text-rose-500 dark:text-rose-400">{gfError}</p>
              )}
            </div>
          )}

          {/* Primary Action Button */}
          <div className="flex items-center gap-2 pt-0.5">
            {isSolving ? (
              <button
                type="button"
                onClick={handleCancelSolve}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-zinc-950/[0.06] dark:bg-white/10 py-3 text-[14px] font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-950/10 dark:hover:bg-white/15 active:scale-[0.99] transition-all cursor-pointer"
              >
                <Loader2 className="size-4 animate-spin text-blue-500" />
                <span>Cancel</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={!roster || !selectedEmployee || isParsingGf}
                  onClick={() => runSolver()}
                  className={`flex flex-1 items-center justify-center gap-2 rounded-xl py-3 text-[14px] font-semibold text-white shadow-sm active:scale-[0.99] transition-all cursor-pointer disabled:opacity-50 ${
                    isGfMode
                      ? 'bg-pink-500 hover:bg-pink-600'
                      : 'bg-blue-500 hover:bg-blue-600'
                  }`}
                >
                  <Sparkles className="size-4" />
                  <span>Find Swaps</span>
                </button>

                {hasMultipleSolutions && solverResult && (
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedSolutionIdx((prev) => (prev + 1) % solverResult.solutions.length)
                    }
                    className="shrink-0 rounded-xl bg-zinc-950/[0.06] dark:bg-white/10 px-4 py-3 text-[14px] font-semibold text-zinc-800 dark:text-zinc-100 hover:bg-zinc-950/10 dark:hover:bg-white/15 active:scale-[0.99] transition-all cursor-pointer"
                  >
                    Try Another
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Results (only shown after solving) */}
      {solverResult && (
        <div className="space-y-4">
          {/* 1-line Status Banner */}
          {!solverResult.possible || !activeSolution ? (
            <div
              className={`flex items-center gap-2.5 rounded-2xl border px-4 py-3 text-[13px] font-medium ${
                solverResult.aborted
                  ? 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                  : 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-400'
              }`}
            >
              <AlertCircle className="size-4 shrink-0" />
              <span className="truncate">
                {solverResult.aborted
                  ? 'Search cancelled.'
                  : solverResult.error || 'No swaps found for that goal. Try another option.'}
              </span>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2.5 rounded-2xl border border-emerald-500/25 bg-emerald-500/10 px-4 py-3 text-[13px] font-medium text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="size-4 shrink-0 text-emerald-500" />
                <span className="truncate">{activeSolution.summary}</span>
              </div>

              {/* Segmented Option Pill (when multiple solutions exist) */}
              {solverResult.solutions.length > 1 && (
                <div className="flex items-center gap-1 rounded-xl bg-zinc-950/[0.05] dark:bg-white/[0.06] p-1">
                  {solverResult.solutions.map((sol, idx) => {
                    const isActive = idx === selectedSolutionIdx;
                    return (
                      <button
                        key={sol.id}
                        type="button"
                        onClick={() => setSelectedSolutionIdx(idx)}
                        className={`flex-1 rounded-lg py-1.5 text-[12px] font-semibold transition-all cursor-pointer ${
                          isActive
                            ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white shadow-sm'
                            : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200'
                        }`}
                      >
                        {idx === 0 ? 'Best' : `Option ${idx + 1}`}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Grouped Swap List */}
              {activeSolution.swaps.length > 0 && (
                <div className={`rounded-2xl ${glassCardClass} divide-y divide-zinc-950/5 dark:divide-white/5`}>
                  {activeSolution.swaps.map((step) => {
                    const stepKey = `${step.stepIndex}-${step.otherEmployee}-${step.primaryDate}`;
                    const isSending = sendingStepKey === stepKey;
                    const sentMessage = sentStepKeys[stepKey];

                    return (
                      <div
                        key={stepKey}
                        className="flex items-center justify-between gap-3 px-4 py-3"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-zinc-950/[0.06] dark:bg-white/10 text-[11px] font-bold text-zinc-700 dark:text-zinc-200">
                            {initials(step.otherEmployee)}
                          </div>
                          <div className="min-w-0">
                            <p className="truncate text-[14px] font-semibold text-zinc-900 dark:text-zinc-100">
                              {step.otherEmployee}
                            </p>
                            <p className="truncate text-[12px] text-zinc-500 dark:text-zinc-400">
                              {step.isoDateLabel} · {step.from} → {step.to}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              onPreviewSwap({
                                rows: step.rowsAfterStep,
                                partner: step.otherEmployee,
                                groupLabel: `Step ${step.stepIndex + 1} · ${step.isoDateLabel}`,
                                note: step.description,
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-full bg-zinc-950/[0.06] dark:bg-white/10 px-2.5 py-1.5 text-[12px] font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-950/10 dark:hover:bg-white/15 active:scale-95 transition-all cursor-pointer"
                          >
                            <Eye className="size-3.5" />
                            <span>Preview</span>
                          </button>

                          <button
                            type="button"
                            disabled={isSending || Boolean(sentMessage)}
                            onClick={() => handleSendStepRequest(step)}
                            className={`inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-[12px] font-semibold active:scale-95 transition-all cursor-pointer disabled:cursor-default ${
                              sentMessage
                                ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                                : 'bg-blue-500 hover:bg-blue-600 text-white'
                            }`}
                          >
                            {isSending ? (
                              <Loader2 className="size-3.5 animate-spin" />
                            ) : sentMessage ? (
                              <Check className="size-3.5" />
                            ) : (
                              <Send className="size-3.5" />
                            )}
                            <span>{sentMessage ? 'Sent' : isSending ? 'Sending' : 'Send'}</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Resulting Schedule Calendar */}
              <div className={`overflow-hidden rounded-2xl ${glassCardClass}`}>
                <div className="flex items-center justify-between border-b border-zinc-950/5 dark:border-white/5 px-4 py-3">
                  <span className="text-[14px] font-semibold text-zinc-900 dark:text-zinc-100">
                    {monthTitle}
                  </span>
                  <span className="text-[12px] text-zinc-400">
                    Blue = changed
                  </span>
                </div>

                <div className="grid grid-cols-7 border-b border-zinc-950/5 dark:border-white/5 text-center text-[11px] font-medium text-zinc-400">
                  {WEEKDAY_HEADERS.map((day, i) => (
                    <div key={`${day}-${i}`} className="py-2">
                      {day}
                    </div>
                  ))}
                </div>

                <div className="grid grid-cols-7 text-center">
                  {gridDays.map((day, idx) => {
                    const dayIso = toIsoDate(day);
                    const origShift = shiftKey(roster?.rows[selectedEmployee]?.[dayIso] ?? 'OFF');
                    const finalShift = shiftKey(activeSolution.finalRows[selectedEmployee]?.[dayIso] ?? 'OFF');
                    const isCurrentMonth = day.getMonth() === currentMonth;
                    const isChanged = isCurrentMonth && finalShift !== origShift;
                    const isOff = finalShift === 'OFF';
                    const colors = colorFor(finalShift);
                    const isRightColumn = (idx + 1) % 7 === 0;
                    const isHoliday = isNationalHoliday(dayIso);
                    const gfShift = gfSchedule?.shiftsByDate[dayIso];

                    return (
                      <div
                        key={dayIso}
                        className={`flex flex-col items-center justify-center p-1 min-h-[48px] border-b ${
                          !isRightColumn ? 'border-r' : ''
                        } border-zinc-950/[0.05] dark:border-white/[0.05] ${
                          !isCurrentMonth
                            ? 'opacity-20'
                            : isChanged
                            ? 'bg-blue-500/10 dark:bg-blue-500/15 ring-1 ring-inset ring-blue-500/40'
                            : ''
                        }`}
                      >
                        <span
                          className={`text-[12px] font-medium leading-none ${
                            !isCurrentMonth
                              ? 'text-zinc-400'
                              : isHoliday
                              ? 'text-red-500 font-semibold'
                              : 'text-zinc-800 dark:text-zinc-200'
                          }`}
                        >
                          {day.getDate()}
                        </span>

                        {isOff ? (
                          <span
                            className={`mt-1.5 size-1.5 rounded-full ${
                              isChanged
                                ? 'bg-blue-500 ring-2 ring-blue-500/30'
                                : 'bg-zinc-300 dark:bg-zinc-600'
                            }`}
                          />
                        ) : (
                          <span
                            className={`mt-1 inline-flex items-center justify-center rounded-full px-1.5 py-[1px] text-[9px] font-bold leading-none ${colors.bg} ${colors.text} ${
                              isChanged ? 'ring-1 ring-blue-500' : ''
                            }`}
                          >
                            {finalShift}
                          </span>
                        )}

                        {isCurrentMonth && isGfMode && gfShift && (
                          <span
                            className={`mt-0.5 text-[8px] font-semibold leading-none ${
                              finalShift === gfShift
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-pink-500/80 dark:text-pink-400/80'
                            }`}
                          >
                            GF:{gfShift}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
