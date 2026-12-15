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

const OFF_SHIFT_ALIASES = new Set(['OFF', 'AD']);

export function shiftKey(shift: string): string {
  const code = shift.trim().toUpperCase();
  return OFF_SHIFT_ALIASES.has(code) ? 'OFF' : code;
}

export const FIXED_MID_EMPLOYEES = [
  'Palade Alexandru-Ionut'
];

export const FIXED_WEEKDAY_MA_EMPLOYEES = [
  'Tir George Cristian'
];

export const NON_ROTATING_EMPLOYEES = [
  ...FIXED_MID_EMPLOYEES,
  ...FIXED_WEEKDAY_MA_EMPLOYEES
];

export const ROMANIAN_HOLIDAYS_2026 = ROMANIAN_HOLIDAYS;

// Extra non-statutory dates on which fixed staff (Palade, Tir George) are scheduled OFF
export const FIXED_STAFF_EXEMPT_OFF_DATES = new Set<string>();

export const MONTHLY_WORKING_DAYS_2026: Record<number, number> = {
  0: 18, // Jan (22 weekdays minus Jan 1, 2, 6, 7 holidays)
  1: 20, // Feb
  2: 22, // Mar
  3: 20, // Apr
  4: 20, // May
  5: 21, // Jun
  6: 23, // Jul
  7: 21, // Aug
  8: 22, // Sep
  9: 22, // Oct
  10: 20, // Nov (20 in 11 Noiembrie.xlsx)
  11: 21  // Dec (21 statutory legal working days for 24/7 operations in 2026)
};

export const DAG_NEXT_SHIFT_ACT: readonly number[] = [1, 2, 0]; // A(0)->M(1), M(1)->N(2), N(2)->A(0)
export const DAG_LEAVE_CODES = new Set(['ABS', 'H8', 'CM']);
