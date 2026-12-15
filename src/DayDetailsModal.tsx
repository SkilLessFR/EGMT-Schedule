import type React from 'react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, Activity, Users, ShieldAlert, Layers, ArrowLeftRight, Check, AlertCircle, XCircle, Send, Loader2, Eye, Sparkles, X } from 'lucide-react';
import type { RosterData, ShiftEvent } from './types';
import { sendSwapNotificationRequest } from './swapNotificationService';
import {
  type AllShiftsGroup,
  type DailyRoster,
  type EnhancedSwapCandidate,
  type ReturnSwapOption,
  type SwapPreviewGroupKey,
  type SwapSeverity,
  buildAllShiftsGroups,
  buildEnhancedSwapRequestMessage,
  buildSwapPreviewRows,
  findEnhancedSwapCandidates,
  findRecommendedReturnSwaps,
  groupForShift,
  initials,
  isDayOnlyBoundaryCandidate,
  isPartialBlockOverlapCandidate,
  isSwapRemainingOfBlockCandidate,
  isWholeBlockOverlapCandidate,
  isWorkingShift,
  shiftHours,
  shiftKey,
  shiftLabel,
  solidColorFor,
} from './scheduleUtils';

const AXIS_LOCK_THRESHOLD = 8;
const SWIPE_COMMIT_THRESHOLD = 70;
const SWIPE_EXIT_DURATION = 200;
const WHEEL_DELTA_THRESHOLD = 24;

// ---------------------------------------------------------------------------
// Presentational subcomponents
// ---------------------------------------------------------------------------

const EmployeeList = memo(function EmployeeList({ employees }: { employees: { name: string; suffix?: string }[] }) {
  return (
    <div className="space-y-2">
      {employees.map(({ name, suffix }) => (
        <div 
          key={`${name}-${suffix ?? ''}`} 
          className="flex items-center justify-between rounded-xl border border-white/10 bg-zinc-950/40 p-3 transition-all hover:bg-zinc-900/60"
        >
          <div className="flex items-center gap-3">
            <span className="flex size-7 shrink-0 items-center justify-center rounded bg-gradient-to-tr from-cyan-400 to-indigo-500 font-mono text-[10px] font-black text-black shadow-[0_0_10px_rgba(34,211,238,0.4)]">
              {initials(name)}
            </span>
            <span className="text-[14px] font-semibold tracking-wide text-zinc-100">{name}</span>
          </div>
          {suffix && (
            <span className="rounded bg-white/5 border border-white/5 px-2 py-0.5 font-mono text-[10px] uppercase text-cyan-400 tracking-wider">
              {suffix}
            </span>
          )}
        </div>
      ))}
    </div>
  );
});

const WorkingSection = memo(function WorkingSection({ group }: { group: ReturnType<typeof groupForShift> }) {
  return (
    <section className="cyber-panel-border rounded-2xl border border-white/10 bg-zinc-900/40 p-4">
      <div className="mb-3 flex items-center gap-2 border-b border-white/5 pb-2">
        <Users className="size-3.5 text-cyan-400" />
        <h3 className="font-mono text-[11px] font-black uppercase tracking-widest text-cyan-400">
          Assigned Personnel
        </h3>
      </div>
      {group && group.employees.length > 0 ? (
        <EmployeeList employees={group.employees}/>
      ) : (
        <p className="font-mono text-xs text-zinc-400 italic py-1">Standby status: No alternative assignments detected.</p>
      )}
    </section>
  );
});

const AllShiftsSection = memo(function AllShiftsSection({ groups, expanded, onToggle }: { groups: AllShiftsGroup[]; expanded: boolean; onToggle: () => void }) {
  const [hasEverExpanded, setHasEverExpanded] = useState(expanded);
  useEffect(() => {
    if (expanded) setHasEverExpanded(true);
  }, [expanded]);

  return (
    <section className="cyber-panel-border rounded-2xl border border-white/10 bg-zinc-900/40">
      <button
        onClick={onToggle}
        className="flex min-h-12 w-full items-center justify-between px-4 py-3 text-left transition hover:bg-white/5"
        aria-expanded={expanded}
      >
        <div className="flex items-center gap-2">
          <Layers className="size-3.5 text-fuchsia-400" />
          <span className="font-mono text-[11px] font-black uppercase tracking-widest text-zinc-200">
            Timeline Overview
          </span>
        </div>
        <ChevronDown className={`size-4 shrink-0 text-fuchsia-400 transition-transform duration-300 ${expanded ? 'rotate-180' : ''}`}/>
      </button>
      <div className={`grid transition-[grid-template-rows] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
        <div className="overflow-hidden">
          {hasEverExpanded && (
            <div className="space-y-4 px-4 pb-4 pt-2 border-t border-white/5">
              {groups.length === 0 && <p className="font-mono text-xs text-zinc-500">System idle.</p>}
              {groups.map((group) => (
                <div key={group.code} className="space-y-2">
                  <div className="flex items-center gap-2">
                    <span className={`inline-block size-1.5 shrink-0 rounded-full shadow-[0_0_8px_currentColor] ${solidColorFor(group.code)}`}/>
                    <h4 className="font-mono text-[11px] font-bold uppercase tracking-wider text-zinc-400">{group.label}</h4>
                  </div>
                  <div className="grid grid-cols-1 gap-1">
                    {group.employees.map((name) => (
                      <div key={name} className="rounded-lg bg-zinc-950/50 border border-white/5 px-3 py-2 font-sans text-[13px] text-zinc-300">
                        {name}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
});

const SEVERITY_STYLES: Record<SwapSeverity, { label: string; text: string; ring: string; Icon: typeof Check }> = {
  good: { label: 'Good', text: 'text-lime-400', ring: 'ring-lime-500/30', Icon: Check },
  warning: { label: 'Review', text: 'text-amber-400', ring: 'ring-amber-500/30', Icon: AlertCircle },
  blocked: { label: 'Blocked', text: 'text-red-400', ring: 'ring-red-500/30', Icon: XCircle },
};

export type SwapPreviewRequest = {
  rows: Record<string, Record<string, string>>;
  partner: string;
  groupLabel: string;
  note?: string;
};

const SwapCandidateRow = memo(function SwapCandidateRow({
  candidate,
  expanded,
  onToggle,
  onSend,
  onPreview,
  isSending,
  isSent,
}: {
  candidate: EnhancedSwapCandidate;
  expanded: boolean;
  onToggle: () => void;
  onSend: () => void;
  onPreview?: () => void;
  isSending: boolean;
  isSent: boolean;
}) {
  const { label, text, ring, Icon } = SEVERITY_STYLES[candidate.severity];
  const isReview = candidate.severity === 'warning';

  // Get the most specific, helpful note
  const displayShift = candidate.smartBlockShift ?? candidate.shift;
  const note = candidate.smartBlockNote
    || candidate.partialBlockNote
    || candidate.blockDebt?.debtReason
    || (candidate.reasons.length > 0 ? candidate.reasons[0] : null);

  return (
    <div className={`rounded-xl border border-white/5 bg-zinc-950/50 ring-1 ${ring} transition-colors`}>
      <div className="flex w-full items-center gap-1.5 px-3 py-2">
        <button
          type="button"
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center justify-between gap-2 py-0.5 text-left cursor-pointer"
          aria-expanded={expanded}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className={`inline-block size-1.5 shrink-0 rounded-full shadow-[0_0_8px_currentColor] ${solidColorFor(displayShift)}`}/>
            <span className="truncate font-sans text-[13px] text-zinc-200">{candidate.employee}</span>
            <span className="shrink-0 font-mono text-[9px] uppercase tracking-wider text-zinc-500">{shiftLabel(displayShift)}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Icon className={`size-3.5 ${text}`} />
            <span className={`font-mono text-[10px] font-black uppercase tracking-wider ${text}`}>{label}</span>
            <ChevronDown className={`size-3.5 text-zinc-500 transition-transform duration-300 ${expanded ? 'rotate-180' : ''}`}/>
          </div>
        </button>
        {onPreview && (
          <button
            type="button"
            onClick={onPreview}
            title={`Preview schedule after swapping with ${candidate.employee}`}
            className="flex shrink-0 items-center gap-1 rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-2 py-1 font-mono text-[10px] font-bold uppercase tracking-wider text-cyan-300 transition-all hover:bg-cyan-500/20 active:scale-95 cursor-pointer"
          >
            <Eye className="size-3" />
            <span>Preview</span>
          </button>
        )}
      </div>
      {expanded && (
        <div className="space-y-3 border-t border-white/5 px-3 pb-3 pt-2.5">
          {isReview ? (
            note && (
              <div className="rounded-xl border border-amber-500/20 bg-amber-500/10 p-2.5">
                <p className="font-mono text-[10px] font-bold uppercase tracking-wider text-amber-400">Note</p>
                <p className="mt-1 text-[12px] leading-relaxed text-zinc-200">{note}</p>
              </div>
            )
          ) : (
            <div className="rounded-xl border border-lime-500/20 bg-lime-500/10 p-2.5">
              <p className="font-mono text-[10px] font-bold uppercase tracking-wider text-lime-400">Direct Swap</p>
              <p className="mt-1 text-[12px] leading-relaxed text-zinc-200">
                {note ?? 'Direct 1:1 shift swap with no schedule conflicts.'}
              </p>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {onPreview && (
              <button
                type="button"
                onClick={onPreview}
                className="flex items-center gap-1.5 rounded-xl border border-cyan-500/35 bg-cyan-500/15 px-3.5 py-2 font-mono text-[11px] font-black uppercase tracking-wider text-cyan-300 transition-all hover:bg-cyan-500/25 active:scale-95 cursor-pointer"
              >
                <Eye className="size-3.5" />
                <span>Preview Change</span>
              </button>
            )}
            <button
              onClick={onSend}
              disabled={isSending}
              className={`flex items-center gap-2 rounded-xl px-3.5 py-2 font-mono text-[11px] font-black uppercase tracking-wider transition-all active:scale-95 cursor-pointer ${
                isSent
                  ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                  : 'bg-blue-600 hover:bg-blue-500 text-white shadow-md shadow-blue-500/20'
              }`}
            >
              {isSending ? (
                <>
                  <Loader2 className="size-3.5 animate-spin" />
                  <span>Sending...</span>
                </>
              ) : isSent ? (
                <>
                  <Check className="size-3.5 text-emerald-400" />
                  <span>Request Sent!</span>
                </>
              ) : (
                <>
                  <Send className="size-3.5" />
                  <span>Send Request</span>
                </>
              )}
            </button>
            {isSent ? (
              <span className="font-mono text-[10px] text-emerald-400 animate-fadeIn">
                ✓ Sent to {candidate.employee}'s phone
              </span>
            ) : (
              <span className="font-mono text-[10px] text-zinc-500">
                Notifies {candidate.employee}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

const SwapFinderSection = memo(function SwapFinderSection({
  candidates,
  requesterMessageParts,
  roster,
  expanded,
  onToggle,
  onPreviewSwap,
}: {
  candidates: EnhancedSwapCandidate[];
  requesterMessageParts: { requester: string; requesterShift: string; requesterDate: string } | null;
  roster: RosterData | null;
  expanded: boolean;
  onToggle: () => void;
  onPreviewSwap?: (preview: SwapPreviewRequest) => void;
}) {
  const [expandedEmployee, setExpandedEmployee] = useState<string | null>(null);
  const [sendingEmployee, setSendingEmployee] = useState<string | null>(null);
  const [sentEmployees, setSentEmployees] = useState<Set<string>>(new Set());
  const [notificationToast, setNotificationToast] = useState<string | null>(null);
  const [hasEverExpanded, setHasEverExpanded] = useState(expanded);
  const [pendingOneSidedPrompt, setPendingOneSidedPrompt] = useState<{
    candidate: EnhancedSwapCandidate;
    groupKey: SwapPreviewGroupKey;
    groupLabel: string;
    options: ReturnSwapOption[];
    selectedReturnDate: string | null;
  } | null>(null);

  useEffect(() => {
    if (expanded) setHasEverExpanded(true);
  }, [expanded]);

  const executeSend = useCallback(async (
    candidate: EnhancedSwapCandidate,
    groupKey: SwapPreviewGroupKey,
    groupLabel: string,
    returnOption: ReturnSwapOption | null = null,
  ) => {
    if (!requesterMessageParts) return;
    const { requester, requesterShift, requesterDate } = requesterMessageParts;
    setSendingEmployee(candidate.employee);

    const effectiveCandShift = candidate.smartBlockShift ?? candidate.shift;
    let message = buildEnhancedSwapRequestMessage(
      requester,
      requesterShift,
      requesterDate,
      candidate.employee,
      effectiveCandShift,
      requesterDate,
      candidate,
      {
        requesterBlock: candidate.requesterBlock,
        candidateBlock: candidate.candidateBlock,
        overlapDates: candidate.overlapDates,
        blockDebt: candidate.blockDebt,
        smartBlockNote: candidate.smartBlockNote,
      },
    );

    const changes: Array<{
      date: string;
      recipientBefore: string;
      recipientAfter: string;
      requesterBefore: string;
      requesterAfter: string;
    }> = [];

    if (roster) {
      const previewRows = buildSwapPreviewRows(roster, requester, requesterDate, candidate, groupKey);
      for (const col of roster.dateColumns) {
        const d = col.isoDate;
        const recBefore = roster.rows[candidate.employee]?.[d] || 'OFF';
        const recAfter = previewRows[candidate.employee]?.[d] || 'OFF';
        const reqBefore = roster.rows[requester]?.[d] || 'OFF';
        const reqAfter = previewRows[requester]?.[d] || 'OFF';
        if (recBefore !== recAfter || reqBefore !== reqAfter) {
          changes.push({
            date: d,
            recipientBefore: recBefore,
            recipientAfter: recAfter,
            requesterBefore: reqBefore,
            requesterAfter: reqAfter,
          });
        }
      }
    }

    if (changes.length === 0) {
      changes.push({
        date: requesterDate,
        recipientBefore: effectiveCandShift,
        recipientAfter: requesterShift,
        requesterBefore: requesterShift,
        requesterAfter: effectiveCandShift,
      });
    }

    let finalGroupLabel = groupLabel;
    let finalNote = candidate.smartBlockNote || candidate.partialBlockNote || candidate.blockDebt?.debtReason;

    if (returnOption) {
      if (!changes.some((c) => c.date === returnOption.date)) {
        changes.push({
          date: returnOption.date,
          recipientBefore: returnOption.candidateShift,
          recipientAfter: returnOption.requesterShift,
          requesterBefore: returnOption.requesterShift,
          requesterAfter: returnOption.candidateShift,
        });
      }
      changes.sort((a, b) => a.date.localeCompare(b.date));
      finalGroupLabel = 'Balanced 2-Day Trade';
      finalNote = `In return, ${requester.split(' ')[0]} and ${candidate.employee.split(' ')[0]} also swap ${returnOption.date} (${shiftLabel(returnOption.requesterShift)} ↔ ${shiftLabel(returnOption.candidateShift)}) to keep monthly work days balanced.`;
      message = `${message}\n\nReturn shift proposed on ${returnOption.date}: ${shiftLabel(returnOption.requesterShift)} ↔ ${shiftLabel(returnOption.candidateShift)} (${returnOption.reason}).`;
    }

    try {
      await sendSwapNotificationRequest({
        fromEmployee: requester,
        toEmployee: candidate.employee,
        date: requesterDate,
        requesterShift,
        candidateShift: effectiveCandShift,
        message,
        preview: {
          groupLabel: finalGroupLabel,
          note: finalNote,
          reasons: returnOption ? [returnOption.reason, ...candidate.reasons] : candidate.reasons,
          changes,
        },
      });

      setSentEmployees((prev) => new Set(prev).add(candidate.employee));
      setNotificationToast(`Notification sent to ${candidate.employee}'s phone!`);
      setTimeout(() => setNotificationToast(null), 4000);
    } catch {
      setNotificationToast(`Failed to send request.`);
      setTimeout(() => setNotificationToast(null), 3000);
    } finally {
      setSendingEmployee(null);
    }
  }, [requesterMessageParts, roster]);

  const handleSend = useCallback((
    candidate: EnhancedSwapCandidate,
    groupKey: SwapPreviewGroupKey,
    groupLabel: string,
  ) => {
    if (!requesterMessageParts) return;
    const { requester, requesterShift, requesterDate } = requesterMessageParts;
    const effectiveCandShift = candidate.smartBlockShift ?? candidate.shift;
    const isOneSided = groupKey === 'off-day' && isWorkingShift(requesterShift) !== isWorkingShift(effectiveCandShift);

    if (isOneSided && roster) {
      const options = findRecommendedReturnSwaps(roster, requester, candidate.employee, requesterDate);
      setPendingOneSidedPrompt({
        candidate,
        groupKey,
        groupLabel,
        options,
        selectedReturnDate: options[0]?.date ?? null,
      });
      return;
    }

    void executeSend(candidate, groupKey, groupLabel, null);
  }, [requesterMessageParts, roster, executeSend]);

  const groups = useMemo(() => {
    const requestedDate = requesterMessageParts?.requesterDate;
    const requester = requesterMessageParts?.requester;
    const requesterShift = requesterMessageParts?.requesterShift;

    // Hide blocked candidates entirely from the UI list.
    const eligible = candidates.filter((candidate) => candidate.severity !== 'blocked');

    const isRequesterOff = requesterShift === 'OFF';

    const wholeBlock = eligible.filter((candidate) => {
      if (isRequesterOff || candidate.shift === 'OFF' || !requestedDate || !roster || !requester) return false;
      return isWholeBlockOverlapCandidate(roster, requester, requestedDate, candidate.employee, requestedDate);
    });

    const smartBlock = eligible.filter((candidate) => {
      if (isRequesterOff) return false;
      if (wholeBlock.some((c) => c.employee === candidate.employee)) return false;
      return Boolean(candidate.smartBlockNote);
    });

    const remainingBlock = eligible.filter((candidate) => {
      if (isRequesterOff || candidate.shift === 'OFF' || !requestedDate || !roster || !requester) return false;
      if (wholeBlock.some((c) => c.employee === candidate.employee)) return false;
      if (smartBlock.some((c) => c.employee === candidate.employee)) return false;
      return isSwapRemainingOfBlockCandidate(roster, requester, requestedDate, candidate.employee, requestedDate);
    });

    const partialBlock = eligible.filter((candidate) => {
      if (isRequesterOff || candidate.shift === 'OFF' || !requestedDate || !roster || !requester) return false;
      if (wholeBlock.some((c) => c.employee === candidate.employee)) return false;
      if (smartBlock.some((c) => c.employee === candidate.employee)) return false;
      if (remainingBlock.some((c) => c.employee === candidate.employee)) return false;
      return isPartialBlockOverlapCandidate(roster, requester, requestedDate, candidate.employee, requestedDate);
    });

    const dayOnly = eligible.filter((candidate) => {
      if (isRequesterOff || candidate.shift === 'OFF' || !requestedDate || !roster) return false;
      if (wholeBlock.some((c) => c.employee === candidate.employee)) return false;
      if (smartBlock.some((c) => c.employee === candidate.employee)) return false;
      if (remainingBlock.some((c) => c.employee === candidate.employee)) return false;
      if (partialBlock.some((c) => c.employee === candidate.employee)) return false;
      return isDayOnlyBoundaryCandidate(roster, candidate.employee, requestedDate);
    });

    const offDay = eligible.filter((candidate) => {
      if (smartBlock.some((c) => c.employee === candidate.employee)) return false;
      return candidate.shift === 'OFF' || isRequesterOff;
    });

    return [
      { key: 'whole-block' as SwapPreviewGroupKey, label: 'Whole Block', items: wholeBlock },
      { key: 'smart-block' as SwapPreviewGroupKey, label: 'Shifted / Adjusted Block', items: smartBlock },
      { key: 'remaining-block' as SwapPreviewGroupKey, label: 'Remaining Block', items: remainingBlock },
      { key: 'partial-block' as SwapPreviewGroupKey, label: 'Partial Block', items: partialBlock },
      { key: 'day-only' as SwapPreviewGroupKey, label: 'Single Day', items: dayOnly },
      { key: 'off-day' as SwapPreviewGroupKey, label: 'Off Day', items: offDay },
    ];
  }, [candidates, requesterMessageParts, roster]);

  const totalCandidates = groups.reduce((sum, group) => sum + group.items.length, 0);

  return (
    <section className="cyber-panel-border rounded-2xl border border-white/10 bg-zinc-900/40">
      <button
        onClick={onToggle}
        className="flex min-h-12 w-full items-center justify-between px-4 py-3 text-left transition hover:bg-white/5"
        aria-expanded={expanded}
      >
        <div className="flex items-center gap-2">
          <ArrowLeftRight className="size-3.5 text-lime-400" />
          <span className="font-mono text-[11px] font-black uppercase tracking-widest text-zinc-200">
            Find A Swap
          </span>
          {totalCandidates > 0 && (
            <span className="font-mono text-[9px] uppercase tracking-wider text-zinc-500">
              {totalCandidates} option{totalCandidates === 1 ? '' : 's'}
            </span>
          )}
        </div>
        <ChevronDown className={`size-4 shrink-0 text-lime-400 transition-transform duration-300 ${expanded ? 'rotate-180' : ''}`}/>
      </button>
      <div className={`grid transition-[grid-template-rows] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
        <div className="overflow-hidden">
          {hasEverExpanded && (
            <div className="space-y-4 px-4 pb-4 pt-2 border-t border-white/5">
              {notificationToast && (
                <div className="flex items-center gap-2 rounded-xl bg-emerald-500/10 border border-emerald-500/20 p-2.5 font-mono text-[11px] text-emerald-400 animate-fadeIn">
                  <Check className="size-4 shrink-0 text-emerald-400" />
                  <span>{notificationToast}</span>
                </div>
              )}

              {pendingOneSidedPrompt && requesterMessageParts && (
                <div className="rounded-2xl border border-amber-500/35 bg-amber-500/10 p-3.5 space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-[12px] font-bold text-amber-300 flex items-center gap-1.5">
                        <Sparkles className="size-3.5" />
                        One-Sided Trade — Give or Take a Shift in Return?
                      </p>
                      <p className="mt-0.5 text-[11px] text-zinc-300 leading-snug">
                        On <strong>{requesterMessageParts.requesterDate}</strong>,{' '}
                        {isWorkingShift(requesterMessageParts.requesterShift) ? (
                          <>you give <strong>{shiftLabel(requesterMessageParts.requesterShift)}</strong> and take <strong>OFF</strong> from <strong>{pendingOneSidedPrompt.candidate.employee}</strong>.</>
                        ) : (
                          <>you take <strong>{shiftLabel(pendingOneSidedPrompt.candidate.shift)}</strong> and give <strong>OFF</strong> to <strong>{pendingOneSidedPrompt.candidate.employee}</strong>.</>
                        )}
                        {' '}Select a return shift to keep both schedules balanced, or send as a one-sided trade:
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setPendingOneSidedPrompt(null)}
                      className="rounded-lg p-1 text-zinc-400 hover:bg-white/10 hover:text-zinc-200 cursor-pointer"
                      aria-label="Cancel"
                    >
                      <X className="size-4" />
                    </button>
                  </div>

                  <div className="space-y-1.5">
                    {pendingOneSidedPrompt.options.length > 0 ? (
                      pendingOneSidedPrompt.options.map((opt) => {
                        const isSelected = pendingOneSidedPrompt.selectedReturnDate === opt.date;
                        return (
                          <button
                            key={opt.date}
                            type="button"
                            onClick={() =>
                              setPendingOneSidedPrompt((prev) => (prev ? { ...prev, selectedReturnDate: opt.date } : prev))
                            }
                            className={`w-full flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-[12px] transition-all cursor-pointer ${
                              isSelected
                                ? 'border-cyan-400 bg-cyan-500/20 text-white'
                                : 'border-white/10 bg-zinc-900/60 text-zinc-300 hover:bg-white/5'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 font-semibold">
                                <span>{opt.date}</span>
                                <span className="font-mono text-[11px] text-cyan-300">
                                  {shiftLabel(opt.requesterShift)} ↔ {shiftLabel(opt.candidateShift)}
                                </span>
                                {opt.isRecommended && (
                                  <span className="rounded-full bg-emerald-500/20 px-1.5 py-0.5 text-[9px] font-bold text-emerald-300">
                                    Recommended
                                  </span>
                                )}
                              </div>
                              <p className="text-[10px] text-zinc-400 truncate">{opt.reason}</p>
                            </div>
                            <span className={`size-4 shrink-0 rounded-full border flex items-center justify-center ${isSelected ? 'border-cyan-400 bg-cyan-500' : 'border-zinc-500'}`}>
                              {isSelected && <Check className="size-2.5 text-white" />}
                            </span>
                          </button>
                        );
                      })
                    ) : (
                      <p className="text-[11px] text-zinc-400 italic">
                        No balanced return-shift dates were found in this month.
                      </p>
                    )}

                    <button
                      type="button"
                      onClick={() =>
                        setPendingOneSidedPrompt((prev) => (prev ? { ...prev, selectedReturnDate: null } : prev))
                      }
                      className={`w-full flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-[12px] transition-all cursor-pointer ${
                        pendingOneSidedPrompt.selectedReturnDate === null
                          ? 'border-amber-400 bg-amber-500/20 text-white'
                          : 'border-white/10 bg-zinc-900/60 text-zinc-300 hover:bg-white/5'
                      }`}
                    >
                      <div>
                        <div className="font-semibold">One-sided trade only (no return shift)</div>
                        <p className="text-[10px] text-zinc-400">Send just the single-day request without offering/taking a return shift</p>
                      </div>
                      <span className={`size-4 shrink-0 rounded-full border flex items-center justify-center ${pendingOneSidedPrompt.selectedReturnDate === null ? 'border-amber-400 bg-amber-500' : 'border-zinc-500'}`}>
                        {pendingOneSidedPrompt.selectedReturnDate === null && <Check className="size-2.5 text-white" />}
                      </span>
                    </button>
                  </div>

                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setPendingOneSidedPrompt(null)}
                      className="rounded-xl border border-white/10 px-3 py-1.5 text-[11px] font-semibold text-zinc-300 hover:bg-white/5 cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const prompt = pendingOneSidedPrompt;
                        const chosenOption = prompt.selectedReturnDate
                          ? prompt.options.find((o) => o.date === prompt.selectedReturnDate) ?? null
                          : null;
                        setPendingOneSidedPrompt(null);
                        void executeSend(prompt.candidate, prompt.groupKey, prompt.groupLabel, chosenOption);
                      }}
                      className="flex items-center gap-1.5 rounded-xl bg-cyan-600 hover:bg-cyan-500 px-3.5 py-1.5 text-[11px] font-bold text-white shadow-sm cursor-pointer"
                    >
                      <Send className="size-3" />
                      {pendingOneSidedPrompt.selectedReturnDate ? 'Send Balanced Swap' : 'Send One-Sided Trade'}
                    </button>
                  </div>
                </div>
              )}

              {groups.some((group) => group.items.length > 0) ? (
                groups
                  .filter((group) => group.items.length > 0)
                  .map((group) => (
                    <div key={group.key} className="space-y-2">
                      <div className="flex items-center justify-between border-b border-white/5 pb-1">
                        <span className="font-mono text-[10px] font-black uppercase tracking-wider text-zinc-300">
                          {group.label}
                        </span>
                        <span className="font-mono text-[9px] uppercase tracking-wider text-zinc-500">
                          {group.items.length}
                        </span>
                      </div>

                      <div className="space-y-1.5">
                        {group.items.map((candidate) => (
                          <SwapCandidateRow
                            key={`${group.key}-${candidate.employee}`}
                            candidate={candidate}
                            expanded={expandedEmployee === `${group.key}-${candidate.employee}`}
                            onToggle={() => setExpandedEmployee((current) => (current === `${group.key}-${candidate.employee}` ? null : `${group.key}-${candidate.employee}`))}
                            onSend={() => handleSend(candidate, group.key, group.label)}
                            onPreview={onPreviewSwap && roster && requesterMessageParts ? () => {
                              const rows = buildSwapPreviewRows(
                                roster,
                                requesterMessageParts.requester,
                                requesterMessageParts.requesterDate,
                                candidate,
                                group.key,
                              );
                              onPreviewSwap({
                                rows,
                                partner: candidate.employee,
                                groupLabel: group.label,
                                note: candidate.smartBlockNote || candidate.partialBlockNote || candidate.blockDebt?.debtReason,
                              });
                            } : undefined}
                            isSending={sendingEmployee === candidate.employee}
                            isSent={sentEmployees.has(candidate.employee)}
                          />
                        ))}
                      </div>
                    </div>
                  ))
              ) : (
                <p className="font-mono text-xs text-zinc-400 italic py-1">No swap candidates available for this day.</p>
              )}
            </div>
          )}

          {pendingOneSidedPrompt && requesterMessageParts && (
            <div className="mt-3 rounded-2xl border border-amber-500/35 bg-amber-500/10 p-3.5 space-y-2.5">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-[12px] font-bold text-amber-300 flex items-center gap-1.5">
                    <Sparkles className="size-3.5" />
                    One-Sided Trade — Give or Take a Shift in Return?
                  </p>
                  <p className="mt-0.5 text-[11px] text-zinc-300 leading-snug">
                    On <strong>{requesterMessageParts.requesterDate}</strong>,{' '}
                    {isWorkingShift(requesterMessageParts.requesterShift) ? (
                      <>you give <strong>{shiftLabel(requesterMessageParts.requesterShift)}</strong> and take <strong>OFF</strong> from <strong>{pendingOneSidedPrompt.candidate.employee}</strong>.</>
                    ) : (
                      <>you take <strong>{shiftLabel(pendingOneSidedPrompt.candidate.shift)}</strong> and give <strong>OFF</strong> to <strong>{pendingOneSidedPrompt.candidate.employee}</strong>.</>
                    )}
                    {' '}Select a return shift to keep both schedules balanced, or send as a one-sided trade:
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setPendingOneSidedPrompt(null)}
                  className="rounded-lg p-1 text-zinc-400 hover:bg-white/10 hover:text-zinc-200 cursor-pointer"
                  aria-label="Cancel"
                >
                  <X className="size-4" />
                </button>
              </div>

              <div className="space-y-1.5">
                {pendingOneSidedPrompt.options.length > 0 ? (
                  pendingOneSidedPrompt.options.map((opt) => {
                    const isSelected = pendingOneSidedPrompt.selectedReturnDate === opt.date;
                    return (
                      <button
                        key={opt.date}
                        type="button"
                        onClick={() =>
                          setPendingOneSidedPrompt((prev) => (prev ? { ...prev, selectedReturnDate: opt.date } : prev))
                        }
                        className={`w-full flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-[12px] transition-all cursor-pointer ${
                          isSelected
                            ? 'border-cyan-400 bg-cyan-500/20 text-white'
                            : 'border-white/10 bg-zinc-900/60 text-zinc-300 hover:bg-white/5'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 font-semibold">
                            <span>{opt.date}</span>
                            <span className="font-mono text-[11px] text-cyan-300">
                              {shiftLabel(opt.requesterShift)} ↔ {shiftLabel(opt.candidateShift)}
                            </span>
                            {opt.isRecommended && (
                              <span className="rounded-full bg-emerald-500/20 px-1.5 py-0.5 text-[9px] font-bold text-emerald-300">
                                Recommended
                              </span>
                            )}
                          </div>
                          <p className="text-[10px] text-zinc-400 truncate">{opt.reason}</p>
                        </div>
                        <span className={`size-4 shrink-0 rounded-full border flex items-center justify-center ${isSelected ? 'border-cyan-400 bg-cyan-500' : 'border-zinc-500'}`}>
                          {isSelected && <Check className="size-2.5 text-white" />}
                        </span>
                      </button>
                    );
                  })
                ) : (
                  <p className="text-[11px] text-zinc-400 italic">
                    No balanced return-shift dates were found in this month.
                  </p>
                )}

                <button
                  type="button"
                  onClick={() =>
                    setPendingOneSidedPrompt((prev) => (prev ? { ...prev, selectedReturnDate: null } : prev))
                  }
                  className={`w-full flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-[12px] transition-all cursor-pointer ${
                    pendingOneSidedPrompt.selectedReturnDate === null
                      ? 'border-amber-400 bg-amber-500/20 text-white'
                      : 'border-white/10 bg-zinc-900/60 text-zinc-300 hover:bg-white/5'
                  }`}
                >
                  <div>
                    <div className="font-semibold">One-sided trade only (no return shift)</div>
                    <p className="text-[10px] text-zinc-400">Send just the single-day request without offering/taking a return shift</p>
                  </div>
                  <span className={`size-4 shrink-0 rounded-full border flex items-center justify-center ${pendingOneSidedPrompt.selectedReturnDate === null ? 'border-amber-400 bg-amber-500' : 'border-zinc-500'}`}>
                    {pendingOneSidedPrompt.selectedReturnDate === null && <Check className="size-2.5 text-white" />}
                  </span>
                </button>
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setPendingOneSidedPrompt(null)}
                  className="rounded-xl border border-white/10 px-3 py-1.5 text-[11px] font-semibold text-zinc-300 hover:bg-white/5 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const prompt = pendingOneSidedPrompt;
                    const chosenOption = prompt.selectedReturnDate
                      ? prompt.options.find((o) => o.date === prompt.selectedReturnDate) ?? null
                      : null;
                    setPendingOneSidedPrompt(null);
                    void executeSend(prompt.candidate, prompt.groupKey, prompt.groupLabel, chosenOption);
                  }}
                  className="flex items-center gap-1.5 rounded-xl bg-cyan-600 hover:bg-cyan-500 px-3.5 py-1.5 text-[11px] font-bold text-white shadow-sm cursor-pointer"
                >
                  <Send className="size-3" />
                  {pendingOneSidedPrompt.selectedReturnDate ? 'Send Balanced Swap' : 'Send One-Sided Trade'}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
});

// ---------------------------------------------------------------------------
// Main modal
// ---------------------------------------------------------------------------

type DayDetailsModalProps = {
  event: ShiftEvent | null;
  dailyRoster: DailyRoster | undefined;
  roster: RosterData | null;
  selectedEmployee: string;
  canGoPrev: boolean;
  canGoNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onPreviewSwap?: (preview: SwapPreviewRequest) => void;
};

export default function DayDetailsModal({ event, dailyRoster, roster, selectedEmployee, canGoPrev, canGoNext, onPrev, onNext, onClose, onPreviewSwap }: DayDetailsModalProps) {
  const open = event != null;

  const [cachedEvent, setCachedEvent] = useState<ShiftEvent | null>(event);
  const [cachedDailyRoster, setCachedDailyRoster] = useState<DailyRoster | undefined>(dailyRoster);

  useEffect(() => {
    if (event) {
      setCachedEvent(event);
      setCachedDailyRoster(dailyRoster);
    } else {
      const timer = window.setTimeout(() => {
        setCachedEvent(null);
        setCachedDailyRoster(undefined);
      }, 420);
      return () => window.clearTimeout(timer);
    }
  }, [event, dailyRoster]);

  const displayEvent = event ?? cachedEvent;
  const displayDailyRoster = dailyRoster ?? cachedDailyRoster;

  const workingGroup = useMemo(() => displayEvent ? groupForShift(displayEvent.shift, displayDailyRoster, selectedEmployee) : null, [displayEvent, displayDailyRoster, selectedEmployee]);
  const allShiftsGroups = useMemo(() => buildAllShiftsGroups(displayDailyRoster), [displayDailyRoster]);
  const [swapCandidates, setSwapCandidates] = useState<EnhancedSwapCandidate[]>([]);

  useEffect(() => {
    if (!roster || !displayEvent || !selectedEmployee) {
      setSwapCandidates([]);
      return;
    }
    const current = new Date(displayEvent.date);
    const frameId = window.requestAnimationFrame(() => {
      const results = findEnhancedSwapCandidates(roster, selectedEmployee, displayEvent.isoDate, {
        month: current.getMonth(),
        year: current.getFullYear(),
      });
      setSwapCandidates(results);
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [roster, displayEvent?.isoDate, selectedEmployee]);
  const swapMessageParts = useMemo(
    () => displayEvent ? { requester: selectedEmployee, requesterShift: shiftKey(displayEvent.shift), requesterDate: displayEvent.isoDate } : null,
    [displayEvent, selectedEmployee],
  );

  const dayLabel = useMemo(() => displayEvent ? new Intl.DateTimeFormat('en', { month: 'long', day: 'numeric' }).format(displayEvent.date) : '', [displayEvent]);
  const fullDateLabel = useMemo(
    () => displayEvent ? displayEvent.date.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }) : '',
    [displayEvent],
  );

  const [allShiftsExpanded, setAllShiftsExpanded] = useState(false);
  const [swapExpanded, setSwapExpanded] = useState(false);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current) {
      setAllShiftsExpanded(false);
      setSwapExpanded(false);
    }
    wasOpen.current = open;
  }, [open]);

  // Desktop gets a centered dialog instead of a mobile bottom sheet, and skips the swipe-to-dismiss gesture.
  const [isDesktop, setIsDesktop] = useState(() => typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const handleChange = () => setIsDesktop(mq.matches);
    handleChange();
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
  }, []);

  const [isDraggingState, setIsDraggingState] = useState(false);
  const backdropRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  const dragStartRef = useRef<{ x: number; y: number; scrollTop: number } | null>(null);
  const lastPosRef = useRef<{ x: number; y: number; time: number }>({ x: 0, y: 0, time: 0 });
  const velocityYRef = useRef(0);
  const activeAxisRef = useRef<'x' | 'y' | null>(null);
  const hasMovedRef = useRef(false);
  const isDraggingRef = useRef(false);
  const animatingRef = useRef(false);
  const dragPointerId = useRef<number | null>(null);
  const capturedPointerId = useRef<number | null>(null);
  const suppressNextClickRef = useRef(false);

  useEffect(() => {
    const swallowGhostClick = (e: MouseEvent) => {
      if (!suppressNextClickRef.current) return;
      suppressNextClickRef.current = false;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('click', swallowGhostClick, true);
    return () => window.removeEventListener('click', swallowGhostClick, true);
  }, []);

  const commitSwipe = useCallback((direction: 'next' | 'prev') => {
    if (animatingRef.current || !contentRef.current) return;
    animatingRef.current = true;
    contentRef.current.style.transition = 'transform 200ms cubic-bezier(0.32, 0.72, 0, 1)';
    contentRef.current.style.transform = `translateX(${direction === 'next' ? -window.innerWidth : window.innerWidth}px)`;
    window.setTimeout(() => {
      if (direction === 'next') onNext(); else onPrev();
      if (contentRef.current) {
        contentRef.current.style.transition = 'none';
        contentRef.current.style.transform = 'translateX(0px)';
      }
      animatingRef.current = false;
    }, SWIPE_EXIT_DURATION);
  }, [onNext, onPrev]);

  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    if (animatingRef.current || isDesktop) return;
    dragStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      scrollTop: contentRef.current?.scrollTop ?? 0,
    };
    lastPosRef.current = { x: e.clientX, y: e.clientY, time: performance.now() };
    velocityYRef.current = 0;
    activeAxisRef.current = null;
    hasMovedRef.current = false;
    isDraggingRef.current = true;
    dragPointerId.current = e.pointerId;
  }, [isDesktop]);

  useEffect(() => {
    const handleMove = (e: PointerEvent) => {
      if (!isDraggingRef.current || !dragStartRef.current) return;
      const start = dragStartRef.current;
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;

      const now = performance.now();
      const dt = now - lastPosRef.current.time;
      if (dt > 0) {
        velocityYRef.current = (e.clientY - lastPosRef.current.y) / dt;
      }
      lastPosRef.current = { x: e.clientX, y: e.clientY, time: now };

      if (!activeAxisRef.current) {
        if (Math.abs(dx) < AXIS_LOCK_THRESHOLD && Math.abs(dy) < AXIS_LOCK_THRESHOLD) return;
        activeAxisRef.current = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      }

      if (activeAxisRef.current === 'x') {
        hasMovedRef.current = true;
        setIsDraggingState(true);
        if (contentRef.current) {
          const blocked = (dx > 0 && !canGoPrev) || (dx < 0 && !canGoNext);
          const appliedX = blocked ? dx * 0.35 : dx;
          contentRef.current.style.transition = 'none';
          contentRef.current.style.transform = `translateX(${appliedX}px)`;
        }
        return;
      }

      if (activeAxisRef.current === 'y') {
        const startedAtTop = start.scrollTop <= 0;
        // If swiping up (dy <= 0) or started scrolled down, allow native smooth scroll
        if (!startedAtTop || dy <= 0) return;

        // User is at top and deliberately pulling down
        if (dy > 10) {
          hasMovedRef.current = true;
          setIsDraggingState(true);
          e.preventDefault();

          // Damped smooth pull (0.85 resistance)
          const appliedY = dy * 0.85;
          if (sheetRef.current) {
            sheetRef.current.style.transition = 'none';
            sheetRef.current.style.transform = `translateY(${appliedY}px)`;
          }
          if (backdropRef.current) {
            const progress = Math.max(0, Math.min(1, 1 - appliedY / (window.innerHeight * 0.65)));
            backdropRef.current.style.transition = 'none';
            backdropRef.current.style.opacity = progress.toString();
          }
        }
      }
    };

    const handleUp = () => {
      if (!isDraggingRef.current) return;
      isDraggingRef.current = false;
      setIsDraggingState(false);

      if (capturedPointerId.current != null && sheetRef.current?.hasPointerCapture(capturedPointerId.current)) {
        try {
          sheetRef.current.releasePointerCapture(capturedPointerId.current);
        } catch {}
      }
      capturedPointerId.current = null;
      dragPointerId.current = null;

      const start = dragStartRef.current;
      const axis = activeAxisRef.current;
      const hasMoved = hasMovedRef.current;
      const velocityY = velocityYRef.current;

      dragStartRef.current = null;
      activeAxisRef.current = null;

      // Suppress accidental button click if finger moved more than threshold
      if (hasMoved) {
        suppressNextClickRef.current = true;
        window.setTimeout(() => {
          suppressNextClickRef.current = false;
        }, 80);
      }

      if (axis === 'x' && contentRef.current && start) {
        const currentDx = lastPosRef.current.x - start.x;
        if (currentDx <= -SWIPE_COMMIT_THRESHOLD && canGoNext) {
          commitSwipe('next');
        } else if (currentDx >= SWIPE_COMMIT_THRESHOLD && canGoPrev) {
          commitSwipe('prev');
        } else {
          contentRef.current.style.transition = 'transform 300ms cubic-bezier(0.22, 1, 0.36, 1)';
          contentRef.current.style.transform = 'translateX(0px)';
        }
      }

      if (axis === 'y' && sheetRef.current && start) {
        const currentDy = lastPosRef.current.y - start.y;
        // Requires deliberate downward flick or intentional 120px drag
        const isFlickDown = velocityY > 0.85 && currentDy > 60;
        const isDragDownPassed = currentDy > 120;

        if (isFlickDown || isDragDownPassed) {
          // Controlled, smooth dismiss
          animatingRef.current = true;
          sheetRef.current.style.transition = 'transform 380ms cubic-bezier(0.22, 1, 0.36, 1)';
          sheetRef.current.style.transform = 'translateY(100%)';
          if (backdropRef.current) {
            backdropRef.current.style.transition = 'opacity 300ms ease';
            backdropRef.current.style.opacity = '0';
          }
          window.setTimeout(() => {
            onClose();
            animatingRef.current = false;
          }, 350);
        } else {
          // Smooth, cushioned spring back to original position
          sheetRef.current.style.transition = 'transform 380ms cubic-bezier(0.22, 1, 0.36, 1)';
          sheetRef.current.style.transform = 'translateY(0px)';
          if (backdropRef.current) {
            backdropRef.current.style.transition = 'opacity 300ms ease';
            backdropRef.current.style.opacity = '1';
          }
        }
      }
    };

    window.addEventListener('pointermove', handleMove, { passive: false });
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
    };
  }, [canGoPrev, canGoNext, commitSwipe, onClose]);

  useEffect(() => {
    if (open) {
      if (sheetRef.current && !isDesktop) {
        sheetRef.current.style.transition = 'transform 350ms cubic-bezier(0.32, 0.72, 0, 1)';
        sheetRef.current.style.transform = 'translateY(0px)';
      }
      if (backdropRef.current) {
        backdropRef.current.style.transition = 'opacity 300ms ease';
        backdropRef.current.style.opacity = '1';
      }
    } else {
      if (sheetRef.current && !isDesktop) {
        sheetRef.current.style.transition = 'transform 300ms cubic-bezier(0.32, 0.72, 0, 1)';
        sheetRef.current.style.transform = 'translateY(100%)';
      }
      if (backdropRef.current) {
        backdropRef.current.style.transition = 'opacity 250ms ease';
        backdropRef.current.style.opacity = '0';
      }
      const timer = window.setTimeout(() => {
        suppressNextClickRef.current = false;
      }, 50);
      return () => window.clearTimeout(timer);
    }
  }, [open, isDesktop]);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft' && canGoPrev) onPrev();
      else if (e.key === 'ArrowRight' && canGoNext) onNext();
      else if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, canGoPrev, canGoNext, onPrev, onNext, onClose]);

  const handleWheel = useCallback((e: React.WheelEvent) => {
    if (animatingRef.current) return;
    if (Math.abs(e.deltaX) < WHEEL_DELTA_THRESHOLD || Math.abs(e.deltaX) < Math.abs(e.deltaY)) return;
    if (e.deltaX > 0 && canGoNext) commitSwipe('next');
    else if (e.deltaX < 0 && canGoPrev) commitSwipe('prev');
  }, [canGoNext, canGoPrev, commitSwipe]);

  const toggleAllShiftsExpanded = useCallback(() => setAllShiftsExpanded((v) => !v), []);
  const toggleSwapExpanded = useCallback(() => setSwapExpanded((v) => !v), []);

  return (
    <>
      {/* Absolute Dark Deep Backdrop Overlay */}
      <div
        ref={backdropRef}
        onClick={onClose}
        className={`fixed inset-0 z-40 bg-zinc-950/70 backdrop-blur-md transition-opacity duration-300 ${
          open ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      />

      {/* Main Liquid Cyber Glass Sheet Structure */}
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-hidden={!open}
        onPointerDown={handlePointerDown}
        style={{
          transform: isDesktop
            ? `translate(-50%, -50%) scale(${open ? 1 : 0.95})`
            : (open ? 'translateY(0px)' : 'translateY(100%)'),
          opacity: isDesktop ? (open ? 1 : 0) : undefined,
          transition: isDesktop
            ? 'transform 300ms cubic-bezier(0.16, 1, 0.3, 1), opacity 250ms ease'
            : 'transform 350ms cubic-bezier(0.32, 0.72, 0, 1)',
        }}
        className={`fixed inset-x-0 bottom-0 z-50 mx-auto flex max-h-[92vh] w-full max-w-[430px] flex-col overflow-hidden rounded-t-[36px] border-t border-x border-white/20 bg-zinc-950/80 text-white shadow-[0_-20px_60px_rgba(0,0,0,0.8)] backdrop-blur-3xl lg:inset-x-auto lg:bottom-auto lg:left-1/2 lg:top-1/2 lg:max-h-[85vh] lg:max-w-2xl lg:rounded-[28px] lg:border lg:shadow-[0_20px_80px_rgba(0,0,0,0.7)] ${
          open ? '' : 'pointer-events-none'
        } ${isDraggingState ? 'select-none' : ''}`}
      >
        
        {/* PHYSICAL LIQUID ENGINE: Moving organic elements trapped beneath the sheet */}
        <div className="absolute inset-0 -z-10 overflow-hidden opacity-50 mix-blend-screen pointer-events-none">
          <div className="liquid-blob-1 absolute -top-12 -left-12 size-52 rounded-full bg-cyan-500/30" />
          <div className="liquid-blob-2 absolute top-1/3 -right-20 size-64 rounded-full bg-fuchsia-500/25" />
          <div className="liquid-blob-1 absolute -bottom-16 left-1/4 size-48 rounded-full bg-indigo-500/30" />
        </div>

        {/* Top Control Notch Bar */}
        <div className="flex shrink-0 flex-col items-center pb-1 pt-3 lg:hidden" style={{ touchAction: 'none' }}>
          <div className="h-1 w-14 rounded-full bg-white/20" />
        </div>

        {displayEvent && (
          <>
            {/* Header Telemetry Navigation Block */}
            <div className="flex shrink-0 items-center justify-between px-3 pb-2 border-b border-white/10" style={{ touchAction: 'none' }}>
              <button
                onClick={onPrev}
                disabled={!canGoPrev}
                className="flex h-9 items-center gap-1 rounded-xl px-2.5 font-mono text-[11px] font-black tracking-wider text-cyan-400 transition-all hover:bg-white/5 active:scale-95 disabled:pointer-events-none disabled:opacity-10"
              >
                <ChevronLeft className="size-4" />
                PREV
              </button>
              
              <div className="flex items-center gap-2 rounded-lg bg-zinc-900/60 border border-white/10 px-3 py-1">
                <Activity className="size-3.5 text-fuchsia-400 animate-pulse" />
                <p className="font-mono text-[11px] font-black tracking-widest text-zinc-100 uppercase">{dayLabel}</p>
              </div>

              <button
                onClick={onNext}
                disabled={!canGoNext}
                className="flex h-9 items-center gap-1 rounded-xl px-2.5 font-mono text-[11px] font-black tracking-wider text-cyan-400 transition-all hover:bg-white/5 active:scale-95 disabled:pointer-events-none disabled:opacity-10"
              >
                NEXT
                <ChevronRight className="size-4" />
              </button>
            </div>

            {/* Scrollable Container Body */}
            <div
              ref={contentRef}
              onWheel={handleWheel}
              style={{
                overscrollBehaviorY: 'contain',
                WebkitOverflowScrolling: 'touch',
                touchAction: 'pan-y',
                paddingBottom: 'max(2rem, env(safe-area-inset-bottom))',
              }}
              className="overflow-y-auto px-5 pt-3"
            >
              <p className="font-mono text-[10px] uppercase tracking-widest text-zinc-400 text-center mb-3">
                Index // <span className="text-zinc-200">{fullDateLabel}</span>
              </p>

              {/* Liquid-Frosted Glass Hero Shift Badge */}
              <div className="cyber-panel-border relative my-4 overflow-hidden rounded-2xl bg-zinc-950/40 p-6 text-center border border-white/20 shadow-2xl">
                {/* Dynamic colored ambient backing syncs with actual code styles color */}
                <div className={`absolute -inset-10 -z-10 opacity-30 blur-2xl ${solidColorFor(displayEvent.shift)}`} />
                <div className="absolute inset-0 bg-gradient-to-b from-white/10 to-transparent mix-blend-overlay" />
                
                <div className="text-glow text-[38px] font-black tracking-tight uppercase leading-none text-white">
                  {shiftLabel(displayEvent.shift)}
                </div>
                <div className="mt-2 font-mono text-xs font-black tracking-widest text-zinc-300 uppercase">
                  {shiftHours(displayEvent.shift)}
                </div>
              </div>

              {/* Main Structural Information Groups */}
              <div className="space-y-4">
                <WorkingSection group={workingGroup}/>
                <SwapFinderSection candidates={swapCandidates} requesterMessageParts={swapMessageParts} roster={roster} expanded={swapExpanded} onToggle={toggleSwapExpanded} onPreviewSwap={onPreviewSwap}/>
                <AllShiftsSection groups={allShiftsGroups} expanded={allShiftsExpanded} onToggle={toggleAllShiftsExpanded}/>
              </div>

              {/* Modern Flush Close System Button */}
              <button
                onClick={onClose}
                className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl border border-red-500/30 bg-red-950/20 py-3.5 font-mono text-xs font-black uppercase tracking-widest text-red-400 transition-all hover:bg-red-500/20 active:scale-98"
              >
                <ShieldAlert className="size-4" />
                Close Operational Log
              </button>
            </div>
          </>
        )}
      </div>
    </>
  );
}