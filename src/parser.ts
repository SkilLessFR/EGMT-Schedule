import type * as XLSX from 'xlsx';
import type { RosterData, ShiftEvent } from './types';
import { isRemovedEmployee } from './authConfig';

const monthNames = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const dateHeaderPattern = /^\s*(\d{1,2})\s*[-\s/]\s*([A-Za-z]{3,})(?:\s*[-\s/]\s*(\d{2}|\d{4}))?\b/;
const knownShiftCodes = new Set(['MID', 'OFF', 'ABS', 'AD', 'M', 'A', 'N', 'H8']);

interface HeaderDateToken {
  index: number;
  day: number;
  monthIndex: number;
  explicitYear?: number;
}

function toIso(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function parseHeaderToken(text: string): Omit<HeaderDateToken, 'index'> | null {
  const match = text.match(dateHeaderPattern);
  if (!match) return null;

  const day = Number(match[1]);
  const monthIndex = monthNames.findIndex((month) => match[2].toLowerCase().startsWith(month));
  if (monthIndex < 0 || day < 1 || day > 31) return null;

  let explicitYear: number | undefined;
  if (match[3]) {
    const rawYear = Number(match[3]);
    explicitYear = match[3].length === 2 ? 2000 + rawYear : rawYear;
  }

  return { day, monthIndex, explicitYear };
}

function extractYearFromText(text: string): number | null {
  const match = text.match(/(?:^|[^0-9])(20\d{2})(?:[^0-9]|$)/);
  return match ? Number(match[1]) : null;
}

function inferClosestYear(month: number, referenceDate = new Date()): number {
  const currentYear = referenceDate.getFullYear();
  const currentMonth = referenceDate.getMonth();
  let bestYear = currentYear;
  let bestDistance = Math.abs(month - currentMonth);

  for (const candidateYear of [currentYear - 1, currentYear + 1]) {
    const distance = Math.abs((candidateYear - currentYear) * 12 + (month - currentMonth));
    if (distance < bestDistance) {
      bestDistance = distance;
      bestYear = candidateYear;
    }
  }

  return bestYear;
}

function cellText(xlsx: typeof import('xlsx'), sheet: XLSX.WorkSheet, rowIndex: number, columnIndex: number) {
  const cell = sheet[xlsx.utils.encode_cell({ r: rowIndex, c: columnIndex })];
  return String(cell?.w ?? cell?.v ?? '').trim();
}

function normalizedCode(value: string) {
  return value.trim().toUpperCase();
}

function isKnownShiftCode(value: string) {
  return knownShiftCodes.has(normalizedCode(value));
}

function likelyName(value: unknown) {
  const text = String(value ?? '').trim();
  return Boolean(text) && !isKnownShiftCode(text) && /^[\p{L} .'-]{3,}$/u.test(text) && !/employee|equipment|morning|night|after|shift/i.test(text);
}

function rowHasShift(xlsx: typeof import('xlsx'), sheet: XLSX.WorkSheet, rowIndex: number, dateColumns: RosterData['dateColumns']) {
  return dateColumns.some(({ index }) => isKnownShiftCode(cellText(xlsx, sheet, rowIndex, index)));
}

function inferEmployeeColumn(xlsx: typeof import('xlsx'), sheet: XLSX.WorkSheet, range: XLSX.Range, headerRow: number, dateColumns: RosterData['dateColumns']) {
  for (let columnIndex = range.s.c; columnIndex <= range.e.c; columnIndex += 1) {
    if (/employee|name/i.test(cellText(xlsx, sheet, headerRow, columnIndex))) return columnIndex;
  }

  const firstDateColumn = Math.min(...dateColumns.map(({ index }) => index));
  let bestColumn = range.s.c;
  let bestScore = -1;

  for (let columnIndex = range.s.c; columnIndex < firstDateColumn; columnIndex += 1) {
    let score = 0;

    for (let rowIndex = headerRow + 1; rowIndex <= range.e.r; rowIndex += 1) {
      const value = cellText(xlsx, sheet, rowIndex, columnIndex);
      if (likelyName(value) && rowHasShift(xlsx, sheet, rowIndex, dateColumns)) score += 1;
    }

    if (score > bestScore) {
      bestScore = score;
      bestColumn = columnIndex;
    }
  }

  return bestColumn;
}

export async function parseRoster(file: File): Promise<RosterData> {
  const XLSX = await import('xlsx');
  const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: false });
  const sheetName = workbook.SheetNames[0];
  const sheet = workbook.Sheets[sheetName];
  const range = XLSX.utils.decode_range(sheet['!ref'] ?? 'A1:A1');

  let headerRow = -1;
  let headerTokens: HeaderDateToken[] = [];

  for (let rowIndex = range.s.r; rowIndex <= Math.min(range.e.r, range.s.r + 11); rowIndex += 1) {
    const detected: HeaderDateToken[] = [];

    for (let columnIndex = range.s.c; columnIndex <= range.e.c; columnIndex += 1) {
      const token = parseHeaderToken(cellText(XLSX, sheet, rowIndex, columnIndex));
      if (token) detected.push({ index: columnIndex, ...token });
    }

    if (detected.length >= 3) {
      headerRow = rowIndex;
      headerTokens = detected;
      break;
    }
  }

  if (headerRow < 0 || headerTokens.length === 0) throw new Error('Could not find the date header row. Make sure the top row contains dates like 1-Jul, 2-Jul, etc.');

  const monthCounts = headerTokens.reduce<Record<number, number>>((acc, token) => {
    acc[token.monthIndex] = (acc[token.monthIndex] ?? 0) + 1;
    return acc;
  }, {});
  const month = Number(Object.entries(monthCounts).sort((a, b) => b[1] - a[1])[0][0]);
  const year =
    headerTokens.find((token) => token.monthIndex === month && token.explicitYear !== undefined)?.explicitYear ??
    extractYearFromText(file.name) ??
    extractYearFromText(sheetName) ??
    inferClosestYear(month);

  // Keep only date columns belonging to the primary month/year so template padding columns do not bleed across months
  const dateColumns: RosterData['dateColumns'] = [];
  for (const token of headerTokens) {
    const tokenYear = token.explicitYear ?? year;
    if (token.monthIndex !== month || tokenYear !== year) continue;
    const date = new Date(tokenYear, token.monthIndex, token.day);
    if (date.getMonth() !== token.monthIndex || date.getDate() !== token.day) continue;
    dateColumns.push({ index: token.index, date, isoDate: toIso(date) });
  }

  if (dateColumns.length === 0) throw new Error('Could not resolve valid dates for the detected schedule month.');

  const employeeCol = inferEmployeeColumn(XLSX, sheet, range, headerRow, dateColumns);

  const employees: string[] = [];
  const parsedRows: RosterData['rows'] = {};

  for (let rowIndex = headerRow + 1; rowIndex <= range.e.r; rowIndex += 1) {
    const employee = cellText(XLSX, sheet, rowIndex, employeeCol);
    if (!likelyName(employee) || isRemovedEmployee(employee)) continue;

    const shifts: Record<string, string> = {};
    dateColumns.forEach(({ index, isoDate }) => {
      const value = cellText(XLSX, sheet, rowIndex, index);
      if (value) shifts[isoDate] = normalizedCode(value);
    });

    if (Object.keys(shifts).length) {
      employees.push(employee);
      parsedRows[employee] = shifts;
    }
  }

  if (!employees.length) throw new Error('No employee rows were found below the date header.');

  return { month, year, employees, rows: parsedRows, dateColumns, fileName: file.name };
}

export function remapRosterYear(roster: RosterData, newYear: number): RosterData {
  if (roster.year === newYear) return roster;

  const isoRemap = new Map<string, string>();
  const dateColumns: RosterData['dateColumns'] = [];

  for (const col of roster.dateColumns) {
    const day = col.date.getDate();
    const updatedDate = new Date(newYear, roster.month, day);
    if (updatedDate.getMonth() !== roster.month || updatedDate.getDate() !== day) continue;
    const newIso = toIso(updatedDate);
    isoRemap.set(col.isoDate, newIso);
    dateColumns.push({ index: col.index, date: updatedDate, isoDate: newIso });
  }

  const rows: RosterData['rows'] = {};
  for (const [emp, empShifts] of Object.entries(roster.rows)) {
    const updatedShifts: Record<string, string> = {};
    for (const [oldIso, shift] of Object.entries(empShifts)) {
      const newIso = isoRemap.get(oldIso);
      if (newIso) updatedShifts[newIso] = shift;
    }
    rows[emp] = updatedShifts;
  }

  return {
    ...roster,
    year: newYear,
    dateColumns,
    rows,
  };
}

export function eventsForEmployee(roster: RosterData, employee: string): ShiftEvent[] {
  const shifts = roster.rows[employee] ?? {};
  return roster.dateColumns
    .filter(({ isoDate }) => shifts[isoDate])
    .map(({ date, isoDate }) => ({ id: `${employee}-${isoDate}`, date, isoDate, shift: shifts[isoDate] }));
}

export function mergeRosters(existing: RosterData, incoming: RosterData): RosterData {
  const employeeSet = new Set<string>(
    [...existing.employees, ...incoming.employees].filter((emp) => !isRemovedEmployee(emp))
  );
  const employees = Array.from(employeeSet);

  const dateMap = new Map<string, RosterData['dateColumns'][number]>();
  for (const col of existing.dateColumns) {
    dateMap.set(col.isoDate, col);
  }
  for (const col of incoming.dateColumns) {
    dateMap.set(col.isoDate, col);
  }

  const dateColumns = Array.from(dateMap.values())
    .sort((a, b) => a.isoDate.localeCompare(b.isoDate))
    .map((col, index) => ({ ...col, index }));

  const incomingDateSet = new Set(incoming.dateColumns.map((col) => col.isoDate));

  const rows: Record<string, Record<string, string>> = {};
  for (const emp of employees) {
    const existingEmpRows = { ...(existing.rows[emp] ?? {}) };
    const incomingEmpRows = incoming.rows[emp] ?? {};

    // Incoming schedule has complete authority over all dates in its dateColumns.
    // If an incoming cell is empty or 'OFF', any stale shift from a prior month preview is removed.
    for (const isoDate of incomingDateSet) {
      if (incomingEmpRows[isoDate] && incomingEmpRows[isoDate] !== 'OFF') {
        existingEmpRows[isoDate] = incomingEmpRows[isoDate];
      } else {
        delete existingEmpRows[isoDate];
      }
    }

    rows[emp] = existingEmpRows;
  }

  const fileName = existing.fileName && !existing.fileName.includes(incoming.fileName)
    ? `${existing.fileName}, ${incoming.fileName}`
    : incoming.fileName;

  return {
    fileName,
    month: incoming.month,
    year: incoming.year,
    employees,
    dateColumns,
    rows,
  };
}

