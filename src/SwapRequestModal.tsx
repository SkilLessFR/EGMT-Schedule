import { useMemo } from 'react';
import { ArrowLeftRight, ArrowRight, CalendarRange, CheckCircle2, Eye, Sparkles, X } from 'lucide-react';
import type { RosterData } from './types';
import type { SwapChangeDetail, SwapRequestItem } from './swapNotificationService';
import { colorFor, hours, initials, isWorkingShift, shiftKey, shiftLabel } from './scheduleUtils';

interface SwapRequestModalProps {
  request: SwapRequestItem;
  roster: RosterData | null;
  currentEmployee: string;
  onClose: () => void;
  onDismiss: (request: SwapRequestItem) => void;
  onPreviewOnCalendar?: (
    previewRows: Record<string, Record<string, string>>,
    partner: string,
    groupLabel: string,
    note?: string,
  ) => void;
}

function formatShortDate(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00`);
  if (Number.isNaN(d.getTime())) return isoDate;
  return new Intl.DateTimeFormat('en', { weekday: 'short', month: 'short', day: 'numeric' }).format(d);
}

function ShiftPill({ code }: { code: string }) {
  const key = shiftKey(code);
  const c = colorFor(key);
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold ${c.bg} ${c.text}`}
      title={hours[key] ?? ''}
    >
      <span>{key}</span>
      <span className="font-medium opacity-80">({shiftLabel(key)})</span>
    </span>
  );
}

export default function SwapRequestModal({
  request,
  roster,
  currentEmployee,
  onClose,
  onDismiss,
  onPreviewOnCalendar,
}: SwapRequestModalProps) {
  const changes: SwapChangeDetail[] = useMemo(() => {
    if (request.preview?.changes && request.preview.changes.length > 0) {
      return request.preview.changes;
    }
    return [
      {
        date: request.date,
        recipientBefore: request.candidateShift || 'OFF',
        recipientAfter: request.requesterShift || 'OFF',
        requesterBefore: request.requesterShift || 'OFF',
        requesterAfter: request.candidateShift || 'OFF',
      },
    ];
  }, [request]);

  const analysis = useMemo(() => {
    let recWorkBefore = 0;
    let recWorkAfter = 0;
    let reqWorkBefore = 0;
    let reqWorkAfter = 0;
    const recOffGained: string[] = [];
    const reqOffGained: string[] = [];
    const recShiftsTaken: string[] = [];
    const reqShiftsTaken: string[] = [];

    for (const ch of changes) {
      const rb = shiftKey(ch.recipientBefore);
      const ra = shiftKey(ch.recipientAfter);
      const qb = shiftKey(ch.requesterBefore);
      const qa = shiftKey(ch.requesterAfter);

      if (isWorkingShift(rb)) recWorkBefore++;
      if (isWorkingShift(ra)) {
        recWorkAfter++;
        if (ra !== rb) recShiftsTaken.push(`${shiftLabel(ra)} on ${formatShortDate(ch.date)}`);
      } else if (isWorkingShift(rb) && !isWorkingShift(ra)) {
        recOffGained.push(formatShortDate(ch.date));
      }

      if (isWorkingShift(qb)) reqWorkBefore++;
      if (isWorkingShift(qa)) {
        reqWorkAfter++;
        if (qa !== qb) reqShiftsTaken.push(`${shiftLabel(qa)} on ${formatShortDate(ch.date)}`);
      } else if (isWorkingShift(qb) && !isWorkingShift(qa)) {
        reqOffGained.push(formatShortDate(ch.date));
      }
    }

    const recWorkDiff = recWorkAfter - recWorkBefore;
    const reqWorkDiff = reqWorkAfter - reqWorkBefore;

    const recipientBenefits: string[] = [];
    if (recWorkDiff === 0) {
      recipientBenefits.push('Keeps your total monthly working days unchanged (balanced 1-for-1 trade).');
    } else if (recWorkDiff < 0) {
      recipientBenefits.push(`Reduces your working days by ${Math.abs(recWorkDiff)} day(s) in this period.`);
    } else {
      recipientBenefits.push(`Adds ${recWorkDiff} working day(s) to your schedule (check if you want extra hours).`);
    }

    if (recOffGained.length > 0) {
      recipientBenefits.push(`Gives you ${recOffGained.length === 1 ? 'a day' : `${recOffGained.length} days`} OFF on ${recOffGained.join(', ')}.`);
    }
    if (recShiftsTaken.length > 0) {
      recipientBenefits.push(`You cover ${recShiftsTaken.slice(0, 2).join(', ')}${recShiftsTaken.length > 2 ? ` (+${recShiftsTaken.length - 2} more)` : ''}.`);
    }
    if (changes.length > 1) {
      recipientBenefits.push(`Swaps ${changes.length} days together so your shift block stays clean and continuous.`);
    }

    const requesterBenefits: string[] = [];
    if (reqOffGained.length > 0) {
      requesterBenefits.push(`Frees up ${reqOffGained.join(', ')} as OFF for ${request.fromEmployee.split(' ')[0]}.`);
    }
    if (reqShiftsTaken.length > 0) {
      requesterBenefits.push(`${request.fromEmployee.split(' ')[0]} gets ${reqShiftsTaken.slice(0, 2).join(', ')}${reqShiftsTaken.length > 2 ? ` (+${reqShiftsTaken.length - 2} more)` : ''}.`);
    }
    if (reqWorkDiff === 0) {
      requesterBenefits.push(`Keeps ${request.fromEmployee.split(' ')[0]}'s monthly working days balanced as well.`);
    }

    if (request.preview?.reasons) {
      for (const r of request.preview.reasons.slice(0, 3)) {
        if (!recipientBenefits.includes(r)) recipientBenefits.push(r);
      }
    }

    return { recipientBenefits, requesterBenefits };
  }, [changes, request]);

  const previewRows = useMemo(() => {
    if (!roster) return null;
    const nextRows: Record<string, Record<string, string>> = Object.fromEntries(
      roster.employees.map((emp) => [emp, { ...(roster.rows[emp] ?? {}) }]),
    );
    const recEmp = roster.employees.includes(currentEmployee) ? currentEmployee : request.toEmployee;
    const reqEmp = request.fromEmployee;
    if (!nextRows[recEmp]) nextRows[recEmp] = {};
    if (!nextRows[reqEmp]) nextRows[reqEmp] = {};

    for (const ch of changes) {
      nextRows[recEmp][ch.date] = ch.recipientAfter;
      nextRows[reqEmp][ch.date] = ch.requesterAfter;
    }
    return nextRows;
  }, [roster, currentEmployee, request, changes]);

  const dateHeadline =
    changes.length === 1
      ? formatShortDate(changes[0].date)
      : `${formatShortDate(changes[0].date)} – ${formatShortDate(changes[changes.length - 1].date)} (${changes.length} days)`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/45 backdrop-blur-sm p-0 sm:p-4 animate-fadeIn"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-t-3xl sm:rounded-3xl border border-zinc-950/10 dark:border-white/15 bg-white/95 dark:bg-zinc-900/95 shadow-2xl p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex size-11 shrink-0 items-center justify-center rounded-2xl bg-cyan-500/15 text-cyan-600 dark:text-cyan-400">
              <ArrowLeftRight className="size-5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[18px] font-bold text-zinc-900 dark:text-zinc-100">
                  Shift Swap Proposal
                </h2>
                {request.preview?.groupLabel && (
                  <span className="rounded-full bg-cyan-500/15 px-2 py-0.5 text-[10px] font-bold text-cyan-700 dark:text-cyan-300">
                    {request.preview.groupLabel}
                  </span>
                )}
              </div>
              <p className="text-[12px] text-zinc-500 dark:text-zinc-400 truncate">
                From <strong className="text-zinc-800 dark:text-zinc-200">{request.fromEmployee}</strong> · {dateHeadline}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl p-1.5 text-zinc-400 hover:bg-zinc-950/5 dark:hover:bg-white/10 hover:text-zinc-700 dark:hover:text-zinc-200 transition-colors cursor-pointer"
            aria-label="Close"
          >
            <X className="size-5" />
          </button>
        </div>

        {/* Plain-English Explanation */}
        <div className="rounded-2xl border border-cyan-500/25 bg-cyan-500/10 p-3.5 space-y-1.5">
          <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-cyan-700 dark:text-cyan-300">
            <CalendarRange className="size-3.5" />
            <span>What This Swap Means</span>
          </div>
          <p className="text-[13px] text-zinc-800 dark:text-zinc-100 leading-relaxed">
            <strong>{request.fromEmployee}</strong> wants to trade{' '}
            {changes.length === 1 ? (
              <>
                their <strong>{shiftLabel(changes[0].requesterBefore)}</strong> for your{' '}
                <strong>{shiftLabel(changes[0].recipientBefore)}</strong> on{' '}
                <strong>{formatShortDate(changes[0].date)}</strong>.
              </>
            ) : (
              <>
                <strong>{changes.length} days</strong> ({dateHeadline}) with you.
              </>
            )}
          </p>
          {request.preview?.note && (
            <p className="text-[12px] text-cyan-800 dark:text-cyan-200/90 leading-snug">
              {request.preview.note}
            </p>
          )}
        </div>

        {/* Before -> After Schedule Preview */}
        <div className="rounded-2xl border border-zinc-950/10 dark:border-white/10 bg-zinc-950/[0.02] dark:bg-white/[0.03] p-3.5 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-zinc-400">
              Schedule Preview ({changes.length} {changes.length === 1 ? 'Day' : 'Days'})
            </span>
            <span className="text-[11px] text-zinc-400">Before → After</span>
          </div>

          <div className="space-y-2">
            {changes.map((ch) => (
              <div
                key={ch.date}
                className="rounded-xl border border-zinc-950/5 dark:border-white/10 bg-white/80 dark:bg-zinc-900/60 p-2.5 space-y-2"
              >
                <div className="text-[12px] font-bold text-zinc-800 dark:text-zinc-100">
                  {formatShortDate(ch.date)}
                </div>

                {/* Recipient row */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-zinc-700 dark:text-zinc-200">
                    <span className="flex size-5 items-center justify-center rounded-md bg-blue-500/15 text-[9px] font-bold text-blue-600 dark:text-blue-300">
                      {initials(currentEmployee || request.toEmployee)}
                    </span>
                    You
                  </span>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <ShiftPill code={ch.recipientBefore} />
                    <ArrowRight className="size-3.5 text-zinc-400" />
                    <ShiftPill code={ch.recipientAfter} />
                  </div>
                </div>

                {/* Requester row */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                  <span className="inline-flex items-center gap-1.5 font-medium text-zinc-500 dark:text-zinc-400">
                    <span className="flex size-5 items-center justify-center rounded-md bg-zinc-500/15 text-[9px] font-bold text-zinc-600 dark:text-zinc-300">
                      {initials(request.fromEmployee)}
                    </span>
                    {request.fromEmployee.split(' ')[0]}
                  </span>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <ShiftPill code={ch.requesterBefore} />
                    <ArrowRight className="size-3.5 text-zinc-400" />
                    <ShiftPill code={ch.requesterAfter} />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Mutual Benefits */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div className="rounded-2xl border border-emerald-500/25 bg-emerald-500/10 p-3 space-y-1.5">
            <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-300">
              <CheckCircle2 className="size-3.5" />
              <span>How It Benefits You</span>
            </div>
            <ul className="space-y-1 text-[12px] text-emerald-900 dark:text-emerald-100/90">
              {analysis.recipientBenefits.map((item, idx) => (
                <li key={idx} className="leading-snug">• {item}</li>
              ))}
            </ul>
          </div>

          <div className="rounded-2xl border border-blue-500/25 bg-blue-500/10 p-3 space-y-1.5">
            <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-blue-700 dark:text-blue-300">
              <Sparkles className="size-3.5" />
              <span>How It Helps {request.fromEmployee.split(' ')[0]}</span>
            </div>
            <ul className="space-y-1 text-[12px] text-blue-900 dark:text-blue-100/90">
              {analysis.requesterBenefits.map((item, idx) => (
                <li key={idx} className="leading-snug">• {item}</li>
              ))}
            </ul>
          </div>
        </div>

        {/* Actions */}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {previewRows && onPreviewOnCalendar && (
            <button
              type="button"
              onClick={() => {
                onPreviewOnCalendar(
                  previewRows,
                  request.fromEmployee,
                  request.preview?.groupLabel || 'Incoming Swap',
                  request.preview?.note,
                );
                onClose();
              }}
              className="flex-1 flex items-center justify-center gap-1.5 rounded-2xl bg-cyan-600 hover:bg-cyan-500 py-2.5 px-4 text-[13px] font-bold text-white shadow-md shadow-cyan-500/20 active:scale-[0.98] transition-all cursor-pointer"
            >
              <Eye className="size-4" />
              Preview on Full Calendar
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              onDismiss(request);
              onClose();
            }}
            className="rounded-2xl border border-zinc-950/10 dark:border-white/15 px-4 py-2.5 text-[13px] font-bold text-zinc-600 dark:text-zinc-300 hover:bg-zinc-950/5 dark:hover:bg-white/5 transition-all cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      </div>
    </div>
  );
}
