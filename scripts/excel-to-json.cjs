#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const XLSX = require('xlsx');

const monthNames = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const dateHeaderPattern = /^\s*(\d{1,2})\s*[-\s/]\s*([A-Za-z]{3,})(?:\s*[-\s/]\s*(\d{2}|\d{4}))?\b/;
const knownShiftCodes = new Set(['MID', 'OFF', 'M', 'A', 'N', 'H8']);


function toIso(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function maxIsoDate(dateColumns) {
  return (dateColumns ?? []).reduce(
    (max, col) => (col?.isoDate && col.isoDate > max ? col.isoDate : max),
    ''
  );
}
function parseHeaderToken(text) {
  const match = text.match(dateHeaderPattern);
  if (!match) return null;

  const day = Number(match[1]);
  const monthIndex = monthNames.findIndex((month) => match[2].toLowerCase().startsWith(month));
  if (monthIndex < 0 || day < 1 || day > 31) return null;

  let explicitYear;
  if (match[3]) {
    const rawYear = Number(match[3]);
    explicitYear = match[3].length === 2 ? 2000 + rawYear : rawYear;
  }

  return { day, monthIndex, explicitYear };
}
function extractYearFromText(text) {
  const match = String(text ?? '').match(/(?:^|[^0-9])(20\d{2})(?:[^0-9]|$)/);
  return match ? Number(match[1]) : null;
}
function inferClosestYear(month, referenceDate = new Date()) {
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
function cellText(sheet, rowIndex, columnIndex) {
  const cell = sheet[XLSX.utils.encode_cell({ r: rowIndex, c: columnIndex })];
  return String(cell?.w ?? cell?.v ?? '').trim();
}
function normalizedCode(value) {
  return value.trim().toUpperCase();
}
function isKnownShiftCode(value) {
  return knownShiftCodes.has(normalizedCode(value));
}
function likelyName(value) {
  const text = String(value ?? '').trim();
  return Boolean(text) && !isKnownShiftCode(text) && /^[\p{L} .'-]{3,}$/u.test(text) && !/employee|equipment|morning|night|after|shift/i.test(text);
}
function rowHasShift(sheet, rowIndex, dateColumns) {
  return dateColumns.some(({ index }) => isKnownShiftCode(cellText(sheet, rowIndex, index)));
}
function inferEmployeeColumn(sheet, range, headerRow, dateColumns) {
  for (let columnIndex = range.s.c; columnIndex <= range.e.c; columnIndex += 1) {
    if (/employee|name/i.test(cellText(sheet, headerRow, columnIndex))) return columnIndex;
  }

  const firstDateColumn = Math.min(...dateColumns.map(({ index }) => index));
  let bestColumn = range.s.c;
  let bestScore = -1;

  for (let columnIndex = range.s.c; columnIndex < firstDateColumn; columnIndex += 1) {
    let score = 0;

    for (let rowIndex = headerRow + 1; rowIndex <= range.e.r; rowIndex += 1) {
      const value = cellText(sheet, rowIndex, columnIndex);
      if (likelyName(value) && rowHasShift(sheet, rowIndex, dateColumns)) score += 1;
    }

    if (score > bestScore) {
      bestScore = score;
      bestColumn = columnIndex;
    }
  }

  return bestColumn;
}
function parseWorkbook(workbook, fileName = '') {
  const sheetName = workbook.SheetNames[0];
  const sheet = workbook.Sheets[sheetName];
  const range = XLSX.utils.decode_range(sheet['!ref'] ?? 'A1:A1');

  let headerRow = -1;
  let headerTokens = [];

  for (let rowIndex = range.s.r; rowIndex <= Math.min(range.e.r, range.s.r + 11); rowIndex += 1) {
    const detected = [];

    for (let columnIndex = range.s.c; columnIndex <= range.e.c; columnIndex += 1) {
      const token = parseHeaderToken(cellText(sheet, rowIndex, columnIndex));
      if (token) detected.push({ index: columnIndex, ...token });
    }

    if (detected.length >= 3) {
      headerRow = rowIndex;
      headerTokens = detected;
      break;
    }
  }

  if (headerRow < 0 || headerTokens.length === 0) throw new Error('Could not find the date header row. Make sure the top row contains dates like 1-Jul, 2-Jul, etc.');

  const monthCounts = headerTokens.reduce((acc, token) => {
    acc[token.monthIndex] = (acc[token.monthIndex] ?? 0) + 1;
    return acc;
  }, {});
  const month = Number(Object.entries(monthCounts).sort((a, b) => b[1] - a[1])[0][0]);
  const year =
    headerTokens.find((token) => token.monthIndex === month && token.explicitYear !== undefined)?.explicitYear ??
    extractYearFromText(fileName) ??
    extractYearFromText(sheetName) ??
    inferClosestYear(month);

  // Filter date columns to primary month/year so preview/padding columns don't bleed across months
  const dateColumns = [];
  for (const token of headerTokens) {
    const tokenYear = token.explicitYear ?? year;
    if (token.monthIndex !== month || tokenYear !== year) continue;
    const date = new Date(tokenYear, token.monthIndex, token.day);
    if (date.getMonth() !== token.monthIndex || date.getDate() !== token.day) continue;
    dateColumns.push({ index: token.index, date, isoDate: toIso(date) });
  }

  if (dateColumns.length === 0) throw new Error('Could not resolve valid dates for the detected schedule month.');

  const employeeCol = inferEmployeeColumn(sheet, range, headerRow, dateColumns);
  const employees = [];
  const rows = {};

  for (let rowIndex = headerRow + 1; rowIndex <= range.e.r; rowIndex += 1) {
    const employee = cellText(sheet, rowIndex, employeeCol);
    if (!likelyName(employee)) continue;

    const shifts = {};
    dateColumns.forEach(({ index, isoDate }) => {
      const value = cellText(sheet, rowIndex, index);
      if (value) shifts[isoDate] = normalizedCode(value);
    });

    if (Object.keys(shifts).length) {
      employees.push(employee);
      rows[employee] = shifts;
    }
  }

  if (!employees.length) throw new Error('No employee rows were found below the date header.');

  return {
    month,
    year,
    employees,
    rows,
    dateColumns: dateColumns.map(({ index, date, isoDate }) => ({ index, date: toIso(date), isoDate })),
  };
}

const input = process.argv[2];
if (!input) {
  console.error('Usage: npm run import -- path/to/roster.xlsx');
  process.exit(1);
}

const workbook = XLSX.readFile(input, { cellDates: false });
const currentFileName = path.basename(input);
const newSchedule = parseWorkbook(workbook, currentFileName);

const output = path.resolve('public/schedule.json');
fs.mkdirSync(path.dirname(output), { recursive: true });

let finalSchedule = {
  month: newSchedule.month,
  year: newSchedule.year,
  employees: [],
  rows: {},
  dateColumns: [],
  fileNames: [] // Track all files merged into this schedule
};

let existingMonth;
let existingYear;

// 1. If an existing schedule exists, read it first
if (fs.existsSync(output)) {
  try {
    const existingRaw = fs.readFileSync(output, 'utf8');
    if (existingRaw.trim()) {
      const existingData = JSON.parse(existingRaw);

      existingMonth = existingData.month;
      existingYear = existingData.year;
      finalSchedule.employees = Array.isArray(existingData.employees) ? existingData.employees : [];
      finalSchedule.rows = existingData.rows && typeof existingData.rows === 'object' ? existingData.rows : {};
      finalSchedule.dateColumns = Array.isArray(existingData.dateColumns) ? existingData.dateColumns : [];

      // Preserve history of files imported
      if (Array.isArray(existingData.fileNames)) {
        finalSchedule.fileNames = existingData.fileNames;
      } else if (existingData.fileName) {
        finalSchedule.fileNames = [existingData.fileName];
      }
    }
  } catch (e) {
    console.warn("Could not read or parse existing schedule.json, creating a fresh one:", e.message);
  }
}

// 2. Track the new file name if it hasn't been logged yet
if (!finalSchedule.fileNames.includes(currentFileName)) {
  finalSchedule.fileNames.push(currentFileName);
}

// 3. Merge Employees (latest month is authoritative; older imports keep existing roster)
const existingMaxDate = maxIsoDate(finalSchedule.dateColumns);
const incomingMaxDate = maxIsoDate(newSchedule.dateColumns);
const existingHasNewerDates = Boolean(existingMaxDate && (!incomingMaxDate || existingMaxDate > incomingMaxDate));

if (existingHasNewerDates) {
  finalSchedule.month = existingMonth ?? newSchedule.month;
  finalSchedule.year = existingYear ?? newSchedule.year;
} else {
  finalSchedule.month = newSchedule.month ?? existingMonth;
  finalSchedule.year = newSchedule.year ?? existingYear;
}

const authoritativeEmployees =
  existingHasNewerDates && finalSchedule.employees.length > 0
    ? finalSchedule.employees
    : newSchedule.employees.length > 0
      ? newSchedule.employees
      : finalSchedule.employees;
finalSchedule.employees = Array.from(new Set(authoritativeEmployees));

const activeEmployeeSet = new Set(finalSchedule.employees);
for (const employee of Object.keys(finalSchedule.rows)) {
  if (!activeEmployeeSet.has(employee)) {
    delete finalSchedule.rows[employee];
  }
}

// 4. Merge Rows (Shifts per employee)
const incomingDateSet = new Set(newSchedule.dateColumns.map(d => d.isoDate));

for (const employee of finalSchedule.employees) {
  if (!finalSchedule.rows[employee]) {
    finalSchedule.rows[employee] = {};
  }
  const newShifts = newSchedule.rows[employee] ?? {};
  for (const isoDate of incomingDateSet) {
    if (newShifts[isoDate] && newShifts[isoDate] !== 'OFF') {
      finalSchedule.rows[employee][isoDate] = newShifts[isoDate];
    } else {
      delete finalSchedule.rows[employee][isoDate];
    }
  }
}

// 5. Merge dateColumns list safely
const seenDates = new Set(finalSchedule.dateColumns.map(d => d.isoDate));
newSchedule.dateColumns.forEach(col => {
  if (!seenDates.has(col.isoDate)) {
    finalSchedule.dateColumns.push(col);
    seenDates.add(col.isoDate);
  }
});

// Sort date columns so the UI receives them chronologically
finalSchedule.dateColumns.sort((a, b) => a.isoDate.localeCompare(b.isoDate));

// Clean up old legacy single property if it hung around
delete finalSchedule.fileName;

// 6. Save the merged schedule
fs.writeFileSync(output, `${JSON.stringify(finalSchedule, null, 2)}\n`);
console.log(`Successfully merged ${currentFileName} into ${output}`);
console.log(`Total active employees now tracked: ${finalSchedule.employees.length}`);