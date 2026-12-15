import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Calendar,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Eye,
  Heart,
  Loader2,
  Send,
  ShieldCheck,
  Sparkles,
  Target,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import type { RosterData } from './types';
import {
  colorFor,
  GLASS_CARD,
  initials,
  isNationalHoliday,
  shiftKey,
  shiftLabel,
} from './scheduleUtils';
import { parseGirlfriendScheduleImage, type ParsedGfShift } from './gfScheduleParser';
import { sendSwapNotificationRequest } from './swapNotificationService';
import {
  solveShiftGoalsAsync,
  type ShiftCounts,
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
type CalendarDiffMode = 'diff' | 'after' | 'before';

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

function formatShortDate(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00`);
  if (Number.isNaN(d.getTime())) return isoDate;
  return new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' }).format(d);
}

function formatSwapTypeLabel(type: SolverSwapStep['type']): string {
  switch (type) {
    case 'WHOLE_BLOCK':
      return 'Full Block';
    case 'PARTIAL_BLOCK':
      return 'Partial Block';
    case 'PAIRED_SWAP':
      return 'Paired Swap';
    case 'DAY_ONLY':
      return 'Single Day';
    default:
      return 'Swap';
  }
}

function goalBadgeClasses(goal: DateGoalShift): string {
  switch (goal) {
    case 'M':
      return 'bg-green-500 text-white shadow-sm shadow-green-500/25';
    case 'A':
      return 'bg-orange-500 text-white shadow-sm shadow-orange-500/25';
    case 'N':
      return 'bg-purple-500 text-white shadow-sm shadow-purple-500/25';
    case 'OFF':
      return 'bg-sky-500 text-white shadow-sm shadow-sky-500/25';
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
    confidence: 'high' | 'medium' | 'low';
    coloredDaysCount: number;
  } | null>(null);
  const [isParsingGf, setIsParsingGf] = useState(false);
  const [gfError, setGfError] = useState<string | null>(null);

  // Solver execution state
  const [isSolving, setIsSolving] = useState(false);
  const [progress, setProgress] = useState<{ depth: number; evaluated: number; bestScore: number } | null>(null);
  const [solverResult, setSolverResult] = useState<ShiftSolverResult | null>(null);
  const [selectedSolutionIdx, setSelectedSolutionIdx] = useState(0);
  const [calendarDiffMode, setCalendarDiffMode] = useState<CalendarDiffMode>('diff');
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
    setProgress(null);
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

  const sortedDateGoalEntries = useMemo(
    () => Object.entries(dateGoals).sort(([a], [b]) => a.localeCompare(b)),
    [dateGoals],
  );

  const activeSolution: SolverSolution | null = useMemo(() => {
    if (!solverResult || solverResult.solutions.length === 0) return null;
    return solverResult.solutions[selectedSolutionIdx] ?? solverResult.solutions[0];
  }, [solverResult, selectedSolutionIdx]);

  const runSolver = useCallback(
    async (overrideGfShifts?: Record<string, ParsedGfShift>) => {
      if (!roster || !selectedEmployee) return;

      if (goalMode === 'GF_ALIGNMENT' && !overrideGfShifts && !gfSchedule) {
        gfFileInputRef.current?.click();
        return;
      }

      if (goalMode === 'DATE_GOALS' && Object.keys(dateGoals).length === 0) {
        setSolverResult({
          possible: false,
          mode: 'DATE_GOALS',
          solutions: [],
          elapsedMs: 0,
          error: 'Select at least one day on the calendar grid below to set a target shift or OFF day.',
        });
        return;
      }

      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      setIsSolving(true);
      setProgress({ depth: 0, evaluated: 0, bestScore: 0 });
      setSolverResult(null);
      setSelectedSolutionIdx(0);
      setSentStepKeys({});

      try {
        const result = await solveShiftGoalsAsync({
          roster,
          employee: selectedEmployee,
          month: currentMonth,
          year: currentYear,
          mode: goalMode,
          targetShift: goalMode === 'SHIFT_FOCUS' ? targetShift : undefined,
          dateGoals: goalMode === 'DATE_GOALS' ? dateGoals : undefined,
          gfShiftsByDate:
            goalMode === 'GF_ALIGNMENT' ? (overrideGfShifts ?? gfSchedule?.shiftsByDate) : undefined,
          beamWidth: 6,
          maxDepth: 6,
          timeBudgetMs: 1800,
          maxSolutions: 4,
          signal: controller.signal,
          onProgress: (info) => {
            if (!controller.signal.aborted) {
              setProgress(info);
            }
          },
        });

        if (!controller.signal.aborted) {
          setSolverResult(result);
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setSolverResult({
            possible: false,
            mode: goalMode,
            solutions: [],
            elapsedMs: 0,
            error: err instanceof Error ? err.message : 'Solver failed unexpectedly.',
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
        confidence: parsed.confidence,
        coloredDaysCount: parsed.coloredDaysCount,
      });
      setGoalMode('GF_ALIGNMENT');
      // Auto-solve immediately with freshly parsed schedule
      await runSolver(parsed.shiftsByDate);
    } catch (err) {
      setGfError(err instanceof Error ? err.message : 'Failed to parse GF schedule image.');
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

  return (
    <div className="w-full px-4 pb-48 pt-4 sm:px-5 lg:px-0 lg:pb-8">
      {/* Header & Month Navigator */}
      <div className="mb-4 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h1 className="text-[26px] font-bold tracking-tight sm:text-[30px]">Shift Solver</h1>
            <p className="text-[12px] text-zinc-500 dark:text-zinc-400 sm:text-[13px]">
              Multi-step rule-compliant schedule rebalancing
            </p>
          </div>

          <div className="flex items-center gap-1 rounded-2xl border border-zinc-950/5 dark:border-white/10 bg-zinc-950/5 dark:bg-white/5 p-1">
            <button
              type="button"
              onClick={onPrevMonth}
              className="flex size-8 items-center justify-center rounded-xl text-zinc-600 dark:text-zinc-300 hover:bg-zinc-950/5 dark:hover:bg-white/10 active:scale-95 transition-all cursor-pointer"
              title="Previous month"
            >
              <ChevronLeft className="size-4" />
            </button>
            <span className="px-2 text-[12px] font-semibold text-zinc-700 dark:text-zinc-200 whitespace-nowrap">
              {shortMonthTitle}
            </span>
            <button
              type="button"
              onClick={onNextMonth}
              className="flex size-8 items-center justify-center rounded-xl text-zinc-600 dark:text-zinc-300 hover:bg-zinc-950/5 dark:hover:bg-white/10 active:scale-95 transition-all cursor-pointer"
              title="Next month"
            >
              <ChevronRight className="size-4" />
            </button>
          </div>
        </div>

        {!hasRosterForCurrentMonth && (
          <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-3 text-[12px] text-amber-600 dark:text-amber-400 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <AlertCircle className="size-4 shrink-0" />
              <span className="truncate">No roster for {monthTitle}</span>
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
              className="shrink-0 rounded-xl bg-amber-500/20 px-2.5 py-1 text-[11px] font-bold text-amber-600 dark:text-amber-300 hover:bg-amber-500/30 transition-colors cursor-pointer"
            >
              Jump to Active Month
            </button>
          </div>
        )}

        {/* Configuration Card */}
        <div className={`p-4 ${glassCardClass} space-y-4`}>
          {/* Employee Profile Row */}
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="flex size-10 shrink-0 items-center justify-center rounded-2xl bg-blue-500/10 text-blue-600 dark:text-blue-400 font-mono text-[13px] font-bold">
                {initials(selectedEmployee)}
              </div>
              <div className="min-w-0">
                <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                  Employee Profile
                </p>
                <p className="text-[15px] font-bold text-zinc-900 dark:text-zinc-100 truncate" title={selectedEmployee}>
                  {selectedEmployee}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenEmployeePicker}
              className="shrink-0 rounded-xl bg-zinc-950/5 dark:bg-white/10 px-3 py-1.5 text-[11px] font-bold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-950/10 dark:hover:bg-white/15 transition-colors cursor-pointer"
            >
              Change
            </button>
          </div>

          {/* Goal Mode Segmented Tabs */}
          <div className="border-t border-zinc-950/5 dark:border-white/5 pt-3.5">
            <label className="block text-[10px] font-bold uppercase tracking-wider text-zinc-400 mb-2">
              Optimization Goal
            </label>
            <div className={`grid ${isAlexandruStoian ? 'grid-cols-3' : 'grid-cols-2'} gap-1.5 rounded-2xl bg-zinc-950/5 dark:bg-white/5 p-1`}>
              <button
                type="button"
                onClick={() => {
                  setGoalMode('SHIFT_FOCUS');
                  setSolverResult(null);
                }}
                className={`flex items-center justify-center gap-1.5 rounded-xl py-2 px-2 text-[12px] font-bold transition-all cursor-pointer ${
                  goalMode === 'SHIFT_FOCUS'
                    ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white shadow-sm'
                    : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200'
                }`}
              >
                <Sparkles className="size-3.5 shrink-0" />
                <span className="truncate">Shift Focus</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setGoalMode('DATE_GOALS');
                  setSolverResult(null);
                }}
                className={`flex items-center justify-center gap-1.5 rounded-xl py-2 px-2 text-[12px] font-bold transition-all cursor-pointer ${
                  goalMode === 'DATE_GOALS'
                    ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white shadow-sm'
                    : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200'
                }`}
              >
                <Target className="size-3.5 shrink-0" />
                <span className="truncate">
                  Date / OFF{sortedDateGoalEntries.length > 0 ? ` (${sortedDateGoalEntries.length})` : ''}
                </span>
              </button>

              {isAlexandruStoian && (
                <button
                  type="button"
                  onClick={() => {
                    setGoalMode('GF_ALIGNMENT');
                    setSolverResult(null);
                  }}
                  className={`flex items-center justify-center gap-1.5 rounded-xl py-2 px-2 text-[12px] font-bold transition-all cursor-pointer ${
                    goalMode === 'GF_ALIGNMENT'
                      ? 'bg-pink-500 text-white shadow-sm shadow-pink-500/25'
                      : 'text-pink-600 dark:text-pink-300 hover:bg-pink-500/10'
                  }`}
                >
                  <Heart className="size-3.5 shrink-0" />
                  <span className="truncate">GF Schedule</span>
                </button>
              )}
            </div>

            {/* Mode-Specific Controls */}
            {goalMode === 'SHIFT_FOCUS' && (
              <div className="mt-3 grid grid-cols-3 gap-2">
                {([
                  { code: 'M', label: 'Morning', sub: '06:00–14:00' },
                  { code: 'A', label: 'Afternoon', sub: '14:00–22:00' },
                  { code: 'N', label: 'Night', sub: '22:00–06:00' },
                ] as const).map(({ code, label, sub }) => {
                  const isSelected = targetShift === code;
                  return (
                    <button
                      key={code}
                      type="button"
                      onClick={() => {
                        setTargetShift(code);
                        setSolverResult(null);
                      }}
                      className={`flex flex-col items-center justify-center py-2.5 px-2 rounded-xl text-center transition-all cursor-pointer ${
                        isSelected
                          ? 'bg-blue-500 text-white font-bold shadow-md shadow-blue-500/20 scale-[1.02]'
                          : 'bg-zinc-950/5 dark:bg-white/5 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-950/10 dark:hover:bg-white/10'
                      }`}
                    >
                      <span className="text-[15px] font-bold leading-none">{code}</span>
                      <span className="mt-1 text-[11px] font-semibold leading-tight">{label}</span>
                      <span className="mt-0.5 text-[9px] opacity-75">{sub}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {goalMode === 'DATE_GOALS' && (
              <div className="mt-3 space-y-3">
                <div className="flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
                  <span>Tap any day to cycle: None → OFF → M → A → N</span>
                  {sortedDateGoalEntries.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setDateGoals({});
                        setSolverResult(null);
                      }}
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-rose-500 hover:text-rose-400 cursor-pointer"
                    >
                      <Trash2 className="size-3" />
                      Clear all
                    </button>
                  )}
                </div>

                {/* Compact Interactive Month Grid */}
                <div className="overflow-hidden rounded-2xl border border-zinc-950/10 dark:border-white/10 bg-zinc-950/[0.02] dark:bg-white/[0.02]">
                  <div className="grid grid-cols-7 border-b border-zinc-950/5 dark:border-white/5 text-center text-[10px] font-semibold text-zinc-400">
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
                          className={`flex flex-col items-center justify-center py-1.5 px-0.5 min-h-[46px] border-b ${
                            !isRightCol ? 'border-r' : ''
                          } border-zinc-950/[0.05] dark:border-white/[0.05] transition-colors ${
                            !inMonth
                              ? 'opacity-20 cursor-default'
                              : goal
                              ? 'bg-blue-500/10 dark:bg-blue-500/15 cursor-pointer'
                              : 'hover:bg-zinc-950/5 dark:hover:bg-white/5 cursor-pointer'
                          }`}
                        >
                          <span
                            className={`text-[11px] font-semibold leading-none ${
                              isHoliday
                                ? 'text-red-500 font-bold'
                                : 'text-zinc-700 dark:text-zinc-300'
                            }`}
                          >
                            {day.getDate()}
                          </span>

                          {inMonth && (
                            goal ? (
                              <span
                                className={`mt-1 rounded-full px-1.5 py-[1px] text-[9px] font-extrabold leading-none ${goalBadgeClasses(goal)}`}
                              >
                                {goal}
                              </span>
                            ) : (
                              <span className="mt-1 text-[9px] font-medium text-zinc-400 dark:text-zinc-500 leading-none">
                                {currentShift === 'OFF' ? '·' : currentShift}
                              </span>
                            )
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Selected Goal Chips */}
                {sortedDateGoalEntries.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {sortedDateGoalEntries.map(([dayIso, goal]) => (
                      <span
                        key={dayIso}
                        className="inline-flex items-center gap-1.5 rounded-full border border-zinc-950/10 dark:border-white/10 bg-zinc-950/5 dark:bg-white/5 px-2.5 py-1 text-[11px] font-semibold text-zinc-700 dark:text-zinc-200"
                      >
                        <span>{formatShortDate(dayIso)}:</span>
                        <span className={`rounded-full px-1.5 py-0.5 text-[9px] font-extrabold ${goalBadgeClasses(goal)}`}>
                          {goal}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setDateGoals((prev) => {
                              const next = { ...prev };
                              delete next[dayIso];
                              return next;
                            });
                            setSolverResult(null);
                          }}
                          className="text-zinc-400 hover:text-zinc-700 dark:hover:text-white cursor-pointer"
                          title="Remove date goal"
                        >
                          <X className="size-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            {isAlexandruStoian && goalMode === 'GF_ALIGNMENT' && (
              <div className="mt-3 space-y-2.5">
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

                {!gfSchedule ? (
                  <button
                    type="button"
                    disabled={isParsingGf}
                    onClick={() => {
                      setGfError(null);
                      gfFileInputRef.current?.click();
                    }}
                    className="w-full flex flex-col items-center justify-center gap-1.5 rounded-2xl border border-dashed border-pink-500/40 bg-pink-500/5 hover:bg-pink-500/10 py-4 px-3 text-center transition-colors cursor-pointer"
                  >
                    {isParsingGf ? (
                      <Loader2 className="size-5 animate-spin text-pink-500" />
                    ) : (
                      <UploadCloud className="size-5 text-pink-500" />
                    )}
                    <span className="text-[12px] font-bold text-pink-600 dark:text-pink-300">
                      {isParsingGf ? 'Reading GF Schedule Screenshot...' : 'Upload Her Schedule Screenshot'}
                    </span>
                    <span className="text-[10px] text-zinc-500 dark:text-zinc-400">
                      Matches your shifts & OFF days to align with hers
                    </span>
                  </button>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-pink-500/25 bg-pink-500/10 px-3 py-2.5 text-[11px]">
                    <div className="flex items-center gap-2 min-w-0">
                      <Heart className="size-3.5 shrink-0 text-pink-500" />
                      <span className="font-semibold text-pink-700 dark:text-pink-200 truncate">
                        {gfSchedule.fileName}
                      </span>
                      <span className="shrink-0 rounded-full bg-pink-500/20 px-2 py-0.5 text-[10px] font-bold text-pink-700 dark:text-pink-200">
                        {gfSchedule.confidence} · {gfSchedule.coloredDaysCount}d
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={isParsingGf}
                      onClick={() => gfFileInputRef.current?.click()}
                      className="shrink-0 rounded-lg bg-pink-500/20 px-2.5 py-1 font-bold text-pink-700 dark:text-pink-200 hover:bg-pink-500/30 transition-colors cursor-pointer"
                    >
                      {isParsingGf ? 'Reading...' : 'Re-upload'}
                    </button>
                  </div>
                )}

                {gfError && (
                  <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] font-medium text-rose-600 dark:text-rose-400">
                    {gfError}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Solve / Cancel Action Row */}
          <div className="border-t border-zinc-950/5 dark:border-white/5 pt-3.5 space-y-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={isSolving || !roster || !selectedEmployee}
                onClick={() => runSolver()}
                className={`flex-1 flex items-center justify-center gap-2 rounded-2xl py-3 text-[14px] font-bold text-white shadow-lg active:scale-[0.98] transition-all cursor-pointer disabled:opacity-60 ${
                  goalMode === 'GF_ALIGNMENT'
                    ? 'bg-pink-500 hover:bg-pink-600 shadow-pink-500/25'
                    : 'bg-blue-500 hover:bg-blue-600 shadow-blue-500/25'
                }`}
              >
                {isSolving ? <Loader2 className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
                <span>{isSolving ? 'Searching Solutions...' : 'Find Solution'}</span>
              </button>

              {isSolving && (
                <button
                  type="button"
                  onClick={handleCancelSolve}
                  className="flex items-center justify-center gap-1.5 rounded-2xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-[13px] font-bold text-rose-600 dark:text-rose-400 hover:bg-rose-500/20 active:scale-[0.98] transition-all cursor-pointer"
                >
                  <X className="size-4" />
                  <span>Cancel</span>
                </button>
              )}
            </div>

            {isSolving && progress && (
              <div className="flex items-center justify-between text-[11px] font-mono text-zinc-500 dark:text-zinc-400 px-1">
                <span>Depth {progress.depth} · {progress.evaluated} states evaluated</span>
                <span>Best score: {progress.bestScore}</span>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Results Section */}
      {solverResult && (
        <div className="space-y-4">
          {/* No Solution / Error / Aborted Banner */}
          {(!solverResult.possible || !activeSolution) && (
            <div
              className={`p-4 rounded-2xl border ${
                solverResult.aborted
                  ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                  : 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-400'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-bold text-[15px]">
                  <AlertCircle className="size-5 shrink-0" />
                  <span>{solverResult.aborted ? 'Search Cancelled' : 'No Solution Found'}</span>
                </div>
                <span className="text-[11px] font-mono opacity-75">{Math.round(solverResult.elapsedMs)}ms</span>
              </div>
              <p className="mt-1.5 text-[12px] leading-relaxed opacity-90">
                {solverResult.error ||
                  'No rule-compliant swap chain could satisfy the selected goals within the search budget. Try fewer date constraints or another shift target.'}
              </p>
            </div>
          )}

          {/* Active Solution View */}
          {solverResult.possible && activeSolution && (
            <>
              {/* Alternative Solution Path Selector */}
              {solverResult.solutions.length > 1 && (
                <div className="flex items-center gap-2 overflow-x-auto pb-1 no-scrollbar">
                  {solverResult.solutions.map((sol, idx) => {
                    const isActive = idx === selectedSolutionIdx;
                    return (
                      <button
                        key={sol.id}
                        type="button"
                        onClick={() => setSelectedSolutionIdx(idx)}
                        className={`shrink-0 flex items-center gap-1.5 rounded-2xl px-3.5 py-2 text-[12px] font-bold transition-all cursor-pointer border ${
                          isActive
                            ? 'border-blue-500 bg-blue-500 text-white shadow-md shadow-blue-500/20'
                            : 'border-zinc-950/10 dark:border-white/10 bg-zinc-950/5 dark:bg-white/5 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-950/10 dark:hover:bg-white/10'
                        }`}
                      >
                        <span>Option {idx + 1}</span>
                        <span className={`text-[10px] font-medium ${isActive ? 'text-blue-100' : 'text-zinc-400'}`}>
                          · {sol.label}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Compliance & Before/After Summary Card */}
              <div className={`p-4 ${glassCardClass} space-y-3.5`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {activeSolution.tier === 0 && activeSolution.isFullyCompliant ? (
                      <CheckCircle2 className="size-5 shrink-0 text-emerald-500" />
                    ) : (
                      <AlertTriangle className="size-5 shrink-0 text-amber-500" />
                    )}
                    <span className="font-bold text-[15px] text-zinc-900 dark:text-zinc-100">
                      {activeSolution.label}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-bold ${
                        activeSolution.tier === 0 && activeSolution.isFullyCompliant
                          ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                          : 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                      }`}
                    >
                      <ShieldCheck className="size-3" />
                      {activeSolution.tier === 0 && activeSolution.isFullyCompliant
                        ? 'Tier 0 Compliant'
                        : `Tier ${activeSolution.tier} Review`}
                    </span>

                    <span className="rounded-full bg-blue-500/15 px-2.5 py-0.5 text-[10px] font-bold text-blue-600 dark:text-blue-300">
                      {activeSolution.score} / {activeSolution.maxScore} targets
                    </span>

                    <span className="text-[10px] font-mono text-zinc-400">
                      {Math.round(solverResult.elapsedMs)}ms
                    </span>
                  </div>
                </div>

                <p className="text-[12px] leading-relaxed text-zinc-600 dark:text-zinc-300">
                  {activeSolution.summary}
                </p>

                {/* Before -> After 4-column Shift Count Delta Pills */}
                <div className="grid grid-cols-4 gap-2 pt-1">
                  {(['M', 'A', 'N', 'OFF'] as (keyof ShiftCounts)[]).map((code) => {
                    const before = activeSolution.beforeCounts[code];
                    const after = activeSolution.afterCounts[code];
                    const delta = after - before;
                    const c = colorFor(code);
                    return (
                      <div
                        key={code}
                        className="rounded-xl border border-zinc-950/5 dark:border-white/5 bg-zinc-950/[0.03] dark:bg-white/[0.03] p-2 text-center"
                      >
                        <div className="flex items-center justify-center gap-1">
                          <span className={`rounded px-1.5 py-0.5 text-[10px] font-extrabold ${code === 'OFF' ? 'bg-zinc-500/15 text-zinc-600 dark:text-zinc-300' : `${c.bg} ${c.text}`}`}>
                            {code}
                          </span>
                          {delta !== 0 && (
                            <span
                              className={`text-[10px] font-bold ${
                                delta > 0
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-rose-500 dark:text-rose-400'
                              }`}
                            >
                              {delta > 0 ? `+${delta}` : delta}
                            </span>
                          )}
                        </div>
                        <div className="mt-1 flex items-center justify-center gap-1 text-[12px] font-mono font-bold text-zinc-800 dark:text-zinc-200">
                          <span className="text-zinc-400">{before}</span>
                          <ArrowRight className="size-3 text-zinc-400" />
                          <span>{after}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {activeSolution.warnings.length > 0 && (
                  <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 p-2.5 text-[11px] text-amber-700 dark:text-amber-300 space-y-1">
                    {activeSolution.warnings.map((w, idx) => (
                      <div key={idx} className="flex items-start gap-1.5">
                        <AlertTriangle className="size-3.5 shrink-0 mt-0.5" />
                        <span>{w}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Swap Step Cards */}
              {activeSolution.swaps.length > 0 && (
                <div className={`p-4 ${glassCardClass}`}>
                  <div className="flex items-center justify-between mb-3">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-zinc-400">
                      Swap Steps ({activeSolution.swaps.length})
                    </span>
                    <span className="text-[10px] text-zinc-400 font-mono">
                      {activeSolution.swaps.filter((s) => s.status === 'good').length} optimal
                    </span>
                  </div>

                  <div className="space-y-2.5">
                    {activeSolution.swaps.map((step) => {
                      const stepKey = `${step.stepIndex}-${step.otherEmployee}-${step.primaryDate}`;
                      const isSending = sendingStepKey === stepKey;
                      const sentMessage = sentStepKeys[stepKey];

                      return (
                        <div
                          key={stepKey}
                          className="rounded-2xl border border-zinc-950/5 dark:border-white/10 bg-zinc-950/[0.03] dark:bg-white/5 p-3.5 text-[13px] space-y-2.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-blue-500/15 text-[10px] font-extrabold text-blue-600 dark:text-blue-400">
                                {step.stepIndex + 1}
                              </span>
                              <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-zinc-950/10 dark:bg-white/10 text-[10px] font-bold">
                                {initials(step.otherEmployee)}
                              </div>
                              <span className="font-semibold truncate text-zinc-900 dark:text-zinc-100">
                                {step.otherEmployee}
                              </span>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              <span className="rounded-full bg-zinc-950/5 dark:bg-white/10 px-2 py-0.5 text-[10px] font-semibold text-zinc-600 dark:text-zinc-300">
                                {formatSwapTypeLabel(step.type)}
                              </span>
                              <span
                                className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                                  step.status === 'good'
                                    ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                                    : 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                                }`}
                              >
                                Tier {step.tier}
                              </span>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
                            <span className="rounded-lg bg-blue-500/10 px-2 py-0.5 text-blue-600 dark:text-blue-400 font-bold">
                              {shiftLabel(step.from)} → {shiftLabel(step.to)}
                            </span>
                            <span className="text-zinc-500 dark:text-zinc-400">{step.isoDateLabel}</span>
                          </div>

                          <p className="text-[12px] font-medium text-zinc-700 dark:text-zinc-200 leading-snug">
                            {step.description}
                          </p>

                          {/* One-Click Actions */}
                          <div className="flex flex-wrap items-center gap-2 pt-1">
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
                              className="flex items-center gap-1.5 rounded-xl border border-cyan-500/30 bg-cyan-500/10 px-3 py-1.5 text-[11px] font-bold text-cyan-700 dark:text-cyan-300 hover:bg-cyan-500/20 active:scale-95 transition-all cursor-pointer"
                            >
                              <Eye className="size-3.5" />
                              <span>Preview</span>
                            </button>

                            <button
                              type="button"
                              disabled={isSending || Boolean(sentMessage)}
                              onClick={() => handleSendStepRequest(step)}
                              className={`flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[11px] font-bold active:scale-95 transition-all cursor-pointer disabled:cursor-default ${
                                sentMessage
                                  ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30'
                                  : 'bg-blue-500 hover:bg-blue-600 text-white shadow-sm shadow-blue-500/20'
                              }`}
                            >
                              {isSending ? (
                                <Loader2 className="size-3.5 animate-spin" />
                              ) : sentMessage ? (
                                <Check className="size-3.5" />
                              ) : (
                                <Send className="size-3.5" />
                              )}
                              <span>{sentMessage ? 'Sent' : isSending ? 'Sending...' : 'Send Request'}</span>
                            </button>

                            {sentMessage && (
                              <span className="text-[10px] text-emerald-600 dark:text-emerald-400 truncate">
                                {sentMessage}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Interactive Before / After / Diff Calendar */}
              <div className={`overflow-hidden ${glassCardClass}`}>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-950/5 dark:border-white/5 px-4 py-3">
                  <div>
                    <h3 className="flex items-center gap-1.5 text-[13px] font-bold text-zinc-900 dark:text-zinc-100">
                      <Calendar className="size-4 text-blue-500" />
                      <span>Schedule Diff Preview</span>
                    </h3>
                    <p className="text-[11px] text-zinc-400">
                      {monthTitle} · Blue highlights indicate changed shifts
                    </p>
                  </div>

                  {/* Diff / After / Before Toggle */}
                  <div className="flex items-center gap-1 rounded-xl bg-zinc-950/5 dark:bg-white/5 p-1 text-[11px] font-bold">
                    {([
                      { id: 'diff', label: 'Diff' },
                      { id: 'after', label: 'After' },
                      { id: 'before', label: 'Before' },
                    ] as const).map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setCalendarDiffMode(tab.id)}
                        className={`rounded-lg px-2.5 py-1 transition-all cursor-pointer ${
                          calendarDiffMode === tab.id
                            ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white shadow-sm'
                            : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200'
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="w-full">
                  <div className="grid grid-cols-7 border-b border-zinc-950/5 dark:border-white/5 bg-zinc-950/[0.02] dark:bg-white/[0.02] text-center text-[10px] font-semibold text-zinc-400">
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
                      const displayedShift = calendarDiffMode === 'before' ? origShift : finalShift;
                      const isOff = displayedShift === 'OFF';
                      const colors = colorFor(displayedShift);
                      const isRightColumn = (idx + 1) % 7 === 0;
                      const isHoliday = isNationalHoliday(dayIso);
                      const dateGoal = dateGoals[dayIso];
                      const gfShift = gfSchedule?.shiftsByDate[dayIso];

                      return (
                        <div
                          key={dayIso}
                          className={`flex flex-col items-center justify-center p-1 min-h-[50px] sm:min-h-[54px] border-b ${
                            !isRightColumn ? 'border-r' : ''
                          } border-zinc-950/[0.05] dark:border-white/[0.06] transition-colors ${
                            !isCurrentMonth
                              ? 'opacity-25 bg-zinc-950/[0.02] dark:bg-white/[0.02]'
                              : isChanged && calendarDiffMode !== 'before'
                              ? 'bg-blue-500/10 dark:bg-blue-500/15'
                              : isHoliday
                              ? 'bg-red-500/5'
                              : ''
                          }`}
                        >
                          <span
                            className={`text-[12px] font-semibold ${
                              !isCurrentMonth
                                ? 'text-zinc-400 dark:text-zinc-500'
                                : isHoliday
                                ? 'text-red-500 font-bold'
                                : 'text-zinc-800 dark:text-zinc-200'
                            }`}
                          >
                            {day.getDate()}
                          </span>

                          {calendarDiffMode === 'diff' && isChanged ? (
                            <span
                              className={`mt-0.5 inline-flex items-center justify-center rounded-full px-1.5 py-[1px] text-[9px] font-extrabold leading-none ring-1 ring-blue-500/70 ${
                                finalShift === 'OFF'
                                  ? 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300'
                                  : `${colors.bg} ${colors.text}`
                              }`}
                            >
                              {origShift}→{finalShift}
                            </span>
                          ) : isOff ? (
                            <span
                              className={`mt-1 size-1.5 rounded-full ${
                                isChanged && calendarDiffMode === 'after'
                                  ? 'bg-blue-500 ring-2 ring-blue-500/40'
                                  : 'bg-zinc-300 dark:bg-zinc-600'
                              }`}
                            />
                          ) : (
                            <span
                              className={`mt-0.5 inline-flex items-center justify-center rounded-full px-1.5 py-[1px] text-[9px] font-bold leading-none ${colors.bg} ${colors.text} ${
                                isChanged && calendarDiffMode === 'after' ? 'ring-2 ring-blue-500 font-extrabold' : ''
                              }`}
                            >
                              {displayedShift}
                            </span>
                          )}

                          {isCurrentMonth && goalMode === 'GF_ALIGNMENT' && gfShift && (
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

                          {isCurrentMonth && goalMode === 'DATE_GOALS' && dateGoal && (
                            <span
                              className={`mt-0.5 text-[8px] font-bold leading-none ${
                                finalShift === dateGoal
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-amber-500'
                              }`}
                            >
                              {finalShift === dateGoal ? '✓' : `→${dateGoal}`}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
