/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { ActiveStaff, Timesheet } from '../types';
import { formatBelgianDate } from './leaveService';
import { formatBelgianTimeHM, getBelgianDateString } from './belgianTime';

export interface FreelanceShiftRow {
  id: string;
  date: string; // YYYY-MM-DD
  dateFormatted: string; // DD/MM/YYYY
  weekdayShort: string; // ma, di, wo, do, vr, za, zo
  clockInStr: string; // HH:mm
  clockOutStr: string | null; // HH:mm or null
  durationMinutes: number | null;
  durationFormatted: string; // "7u 30m" or "Open"
  decimalHours: number | null; // 7.5
  decimalHoursBE: string; // "7,50" or "-"
  isOpen: boolean;
}

export interface FreelanceStaffSummary {
  staffKey: string;
  staffId: string;
  staffName: string;
  role: string;
  shifts: FreelanceShiftRow[];
  workedDays: number;
  completedShiftsCount: number;
  openShiftsCount: number;
  totalMinutes: number;
  totalFormatted: string; // "84u 30m"
  totalDecimalHours: number;
  totalDecimalHoursBE: string; // "84,50"
}

export interface FreelanceMonthlyReport {
  month: string; // YYYY-MM
  monthLabel: string; // e.g. "november 2026"
  staffSummaries: FreelanceStaffSummary[];
  grandTotalMinutes: number;
  grandTotalFormatted: string;
  grandTotalDecimalHoursBE: string;
  totalShifts: number;
  totalOpenShifts: number;
}

const DUTCH_MONTHS = [
  'januari', 'februari', 'maart', 'april', 'mei', 'juni',
  'juli', 'augustus', 'september', 'oktober', 'november', 'december'
];

const DUTCH_WEEKDAYS_SHORT = ['zo', 'ma', 'di', 'wo', 'do', 'vr', 'za'];

export function formatMonthLabelNL(monthYYYYMM: string): string {
  const parts = (monthYYYYMM || '').split('-');
  if (parts.length !== 2) return monthYYYYMM || 'Alle periodes';
  const year = Number(parts[0]);
  const monthIdx = Number(parts[1]) - 1;
  if (isNaN(year) || isNaN(monthIdx) || monthIdx < 0 || monthIdx > 11) {
    return monthYYYYMM;
  }
  return `${DUTCH_MONTHS[monthIdx]} ${year}`;
}

export function formatMinutesAsHM(minutes: number): string {
  const safe = Math.max(0, Math.round(minutes));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return `${h}u ${m.toString().padStart(2, '0')}m`;
}

export function formatDecimalHoursBE(minutes: number): string {
  const dec = Math.max(0, minutes) / 60;
  return dec.toFixed(2).replace('.', ',');
}

function getWeekdayShortNL(dateStr: string): string {
  if (!dateStr || dateStr.length < 10) return '-';
  const [y, m, d] = dateStr.split('-').map(Number);
  if (isNaN(y) || isNaN(m) || isNaN(d)) return '-';
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return DUTCH_WEEKDAYS_SHORT[dt.getUTCDay()] || '-';
}

/**
 * Builds a structured monthly freelance summary grouped per nurse/staff member.
 */
export function buildFreelanceMonthlyReport(
  timesheets: Timesheet[],
  staffList: ActiveStaff[],
  monthYYYYMM: string,
  staffFilterId: string = 'all'
): FreelanceMonthlyReport {
  const staffById = new Map<string, ActiveStaff>();
  const staffByName = new Map<string, ActiveStaff>();
  staffList.forEach(s => {
    staffById.set(s.id, s);
    staffByName.set(s.name.trim().toLowerCase(), s);
  });

  const matching = (timesheets || []).filter(ts => {
    if (!ts || ts.deleted) return false;
    const dateVal = ts.date || '';
    if (monthYYYYMM && !dateVal.startsWith(monthYYYYMM)) return false;
    if (staffFilterId !== 'all') {
      const targetStaff = staffById.get(staffFilterId);
      const idMatches = ts.staffId === staffFilterId;
      const nameMatches = targetStaff
        ? (ts.staffName || '').trim().toLowerCase() === targetStaff.name.trim().toLowerCase()
        : false;
      if (!idMatches && !nameMatches) return false;
    }
    return true;
  });

  const groups = new Map<string, {
    staffId: string;
    staffName: string;
    role: string;
    shifts: FreelanceShiftRow[];
    days: Set<string>;
    totalMinutes: number;
    completedShiftsCount: number;
    openShiftsCount: number;
  }>();

  matching.forEach(ts => {
    const matchedStaff =
      staffById.get(ts.staffId) ||
      staffByName.get((ts.staffName || '').trim().toLowerCase());

    const resolvedId = matchedStaff?.id || ts.staffId || ts.staffName || 'onbekend';
    const resolvedName = matchedStaff?.name || ts.staffName || 'Onbekende medewerker';
    const resolvedRole = matchedStaff?.role || 'Verpleegkundige';
    const groupKey = resolvedName.trim().toLowerCase();

    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        staffId: resolvedId,
        staffName: resolvedName,
        role: resolvedRole,
        shifts: [],
        days: new Set<string>(),
        totalMinutes: 0,
        completedShiftsCount: 0,
        openShiftsCount: 0
      });
    }

    const group = groups.get(groupKey)!;
    const dateStr = ts.date || '';
    if (dateStr) group.days.add(dateStr);

    const clockInStr = ts.clockIn ? formatBelgianTimeHM(ts.clockIn) : '--:--';
    const clockOutStr = ts.clockOut ? formatBelgianTimeHM(ts.clockOut) : null;

    let durationMinutes: number | null = null;
    let durationFormatted = 'Nog ingeklokt';
    let decimalHours: number | null = null;
    let decimalHoursBE = '-';
    const isOpen = !ts.clockOut;

    if (ts.clockIn && ts.clockOut) {
      const inMs = new Date(ts.clockIn).getTime();
      const outMs = new Date(ts.clockOut).getTime();
      if (!isNaN(inMs) && !isNaN(outMs) && outMs >= inMs) {
        durationMinutes = Math.floor((outMs - inMs) / 60000);
        durationFormatted = formatMinutesAsHM(durationMinutes);
        decimalHours = Number((durationMinutes / 60).toFixed(2));
        decimalHoursBE = formatDecimalHoursBE(durationMinutes);
        group.totalMinutes += durationMinutes;
        group.completedShiftsCount += 1;
      }
    } else {
      group.openShiftsCount += 1;
    }

    group.shifts.push({
      id: ts.id,
      date: dateStr,
      dateFormatted: dateStr ? formatBelgianDate(dateStr) : '-',
      weekdayShort: getWeekdayShortNL(dateStr),
      clockInStr,
      clockOutStr,
      durationMinutes,
      durationFormatted,
      decimalHours,
      decimalHoursBE,
      isOpen
    });
  });

  const staffSummaries: FreelanceStaffSummary[] = Array.from(groups.entries())
    .map(([staffKey, g]) => {
      // Chronological ascending order (1st -> 31st) for clean invoice verification
      g.shifts.sort((a, b) => {
        if (a.date !== b.date) return a.date.localeCompare(b.date);
        return a.clockInStr.localeCompare(b.clockInStr);
      });

      return {
        staffKey,
        staffId: g.staffId,
        staffName: g.staffName,
        role: g.role,
        shifts: g.shifts,
        workedDays: g.days.size,
        completedShiftsCount: g.completedShiftsCount,
        openShiftsCount: g.openShiftsCount,
        totalMinutes: g.totalMinutes,
        totalFormatted: formatMinutesAsHM(g.totalMinutes),
        totalDecimalHours: Number((g.totalMinutes / 60).toFixed(2)),
        totalDecimalHoursBE: formatDecimalHoursBE(g.totalMinutes)
      };
    })
    .sort((a, b) => a.staffName.localeCompare(b.staffName, 'nl-BE'));

  const grandTotalMinutes = staffSummaries.reduce((acc, s) => acc + s.totalMinutes, 0);
  const totalShifts = staffSummaries.reduce((acc, s) => acc + s.shifts.length, 0);
  const totalOpenShifts = staffSummaries.reduce((acc, s) => acc + s.openShiftsCount, 0);

  return {
    month: monthYYYYMM,
    monthLabel: formatMonthLabelNL(monthYYYYMM),
    staffSummaries,
    grandTotalMinutes,
    grandTotalFormatted: formatMinutesAsHM(grandTotalMinutes),
    grandTotalDecimalHoursBE: formatDecimalHoursBE(grandTotalMinutes),
    totalShifts,
    totalOpenShifts
  };
}

function escapeCsvCell(value: string | number): string {
  const str = String(value ?? '');
  if (str.includes(';') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Downloads a Belgian Excel-compatible CSV (UTF-8 BOM, semicolon delimiter, comma decimals)
 * containing both the per-nurse summary and the full shift-by-shift breakdown.
 */
export function downloadFreelanceCsv(report: FreelanceMonthlyReport): void {
  const lines: string[] = [];

  lines.push(`Huidcentrum Gent - Freelance Urenoverzicht;${escapeCsvCell(report.monthLabel)}`);
  lines.push(`Aangemaakt op;${escapeCsvCell(formatBelgianDate(getBelgianDateString()))}`);
  lines.push('');

  // Section 1: Summary per nurse
  lines.push('SAMENVATTING PER MEDEWERKER');
  lines.push('Medewerker;Functie;Gewerkte dagen;Afgeronde shifts;Open shifts;Totaal (u:m);Totaal (decimale uren)');
  report.staffSummaries.forEach(s => {
    lines.push([
      escapeCsvCell(s.staffName),
      escapeCsvCell(s.role),
      s.workedDays,
      s.completedShiftsCount,
      s.openShiftsCount,
      escapeCsvCell(s.totalFormatted),
      escapeCsvCell(s.totalDecimalHoursBE)
    ].join(';'));
  });
  lines.push([
    'TOTAAL',
    '',
    '',
    report.totalShifts - report.totalOpenShifts,
    report.totalOpenShifts,
    escapeCsvCell(report.grandTotalFormatted),
    escapeCsvCell(report.grandTotalDecimalHoursBE)
  ].join(';'));

  lines.push('');
  lines.push('DETAILOVERZICHT PER SHIFT');
  lines.push('Medewerker;Datum;Dag;Tik In;Tik Uit;Duur (u:m);Decimale uren;Status');

  report.staffSummaries.forEach(s => {
    s.shifts.forEach(sh => {
      lines.push([
        escapeCsvCell(s.staffName),
        escapeCsvCell(sh.dateFormatted),
        escapeCsvCell(sh.weekdayShort),
        escapeCsvCell(sh.clockInStr),
        escapeCsvCell(sh.clockOutStr || '-'),
        escapeCsvCell(sh.durationFormatted),
        escapeCsvCell(sh.decimalHoursBE),
        escapeCsvCell(sh.isOpen ? 'OPEN (uittijd ontbreekt)' : 'Afgerond')
      ].join(';'));
    });
  });

  const csvContent = '\uFEFF' + lines.join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const safeMonth = report.month || 'alle-periodes';
  const staffSuffix =
    report.staffSummaries.length === 1
      ? `-${report.staffSummaries[0].staffName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
      : '';
  a.href = url;
  a.download = `HCG-Freelance-Uren-${safeMonth}${staffSuffix}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Generates clean copyable text ready to paste into an email or accounting note.
 */
export function buildFreelancePlainText(report: FreelanceMonthlyReport): string {
  const lines: string[] = [];
  lines.push(`HUIDCENTRUM GENT — FREELANCE URENOVERZICHT (${report.monthLabel.toUpperCase()})`);
  lines.push('================================================================');
  lines.push('');

  report.staffSummaries.forEach(s => {
    lines.push(`${s.staffName} (${s.role})`);
    lines.push(`Totaal: ${s.totalFormatted} (${s.totalDecimalHoursBE} uur) | ${s.workedDays} werkdagen | ${s.completedShiftsCount} shifts${s.openShiftsCount > 0 ? ` | LET OP: ${s.openShiftsCount} open shift(s)` : ''}`);
    lines.push('----------------------------------------------------------------');
    s.shifts.forEach(sh => {
      const outLabel = sh.clockOutStr || 'OPEN!';
      const decLabel = sh.isOpen ? 'uittijd ontbreekt' : `${sh.durationFormatted} (${sh.decimalHoursBE} u)`;
      lines.push(`  ${sh.weekdayShort} ${sh.dateFormatted}  |  ${sh.clockInStr} - ${outLabel}  |  ${decLabel}`);
    });
    lines.push('');
  });

  if (report.staffSummaries.length > 1) {
    lines.push('================================================================');
    lines.push(`ALGEMEEN TOTAAL: ${report.grandTotalFormatted} (${report.grandTotalDecimalHoursBE} uur)`);
  }

  return lines.join('\n');
}

function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Prints or saves the freelance monthly summary as PDF via an isolated hidden iframe
 * (avoids window.open so it works seamlessly inside iframes and desktop browsers).
 */
export function printFreelanceSummary(report: FreelanceMonthlyReport): void {
  const generatedDate = formatBelgianDate(getBelgianDateString());

  const summaryRowsHtml = report.staffSummaries
    .map(
      s => `
      <tr>
        <td style="font-weight:700;">${escapeHtml(s.staffName)}</td>
        <td>${escapeHtml(s.role)}</td>
        <td style="text-align:center;">${s.workedDays}</td>
        <td style="text-align:center;">${s.completedShiftsCount}${s.openShiftsCount > 0 ? ` <span style="color:#b45309;font-weight:700;">(+${s.openShiftsCount} open)</span>` : ''}</td>
        <td style="text-align:right;font-weight:700;">${escapeHtml(s.totalFormatted)}</td>
        <td style="text-align:right;font-weight:700;color:#1e3a8a;">${escapeHtml(s.totalDecimalHoursBE)} u</td>
      </tr>
    `
    )
    .join('');

  const detailSectionsHtml = report.staffSummaries
    .map(
      s => `
      <div class="staff-block">
        <div class="staff-header">
          <div>
            <h3>${escapeHtml(s.staffName)}</h3>
            <span class="muted">${escapeHtml(s.role)} &bull; ${s.workedDays} werkdagen</span>
          </div>
          <div class="staff-total">
            <div>${escapeHtml(s.totalFormatted)}</div>
            <div class="dec">${escapeHtml(s.totalDecimalHoursBE)} decimale uren</div>
          </div>
        </div>
        <table>
          <thead>
            <tr>
              <th>Datum</th>
              <th>Dag</th>
              <th>Tik In</th>
              <th>Tik Uit</th>
              <th style="text-align:right;">Duur</th>
              <th style="text-align:right;">Decimaal</th>
            </tr>
          </thead>
          <tbody>
            ${s.shifts
              .map(
                sh => `
              <tr class="${sh.isOpen ? 'open-row' : ''}">
                <td>${escapeHtml(sh.dateFormatted)}</td>
                <td style="text-transform:capitalize;">${escapeHtml(sh.weekdayShort)}</td>
                <td class="mono">${escapeHtml(sh.clockInStr)}</td>
                <td class="mono">${sh.clockOutStr ? escapeHtml(sh.clockOutStr) : '<span class="warn">Uittijd ontbreekt</span>'}</td>
                <td style="text-align:right;font-weight:600;">${escapeHtml(sh.durationFormatted)}</td>
                <td style="text-align:right;" class="mono">${sh.isOpen ? '-' : `${escapeHtml(sh.decimalHoursBE)} u`}</td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      </div>
    `
    )
    .join('');

  const html = `<!DOCTYPE html>
<html lang="nl">
<head>
  <meta charset="UTF-8" />
  <title>Huidcentrum Gent - Freelance Urenoverzicht ${escapeHtml(report.monthLabel)}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0f172a; margin: 0; padding: 28px; font-size: 12px; line-height: 1.45; }
    .header { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 2px solid #0f172a; padding-bottom: 12px; margin-bottom: 20px; }
    .header h1 { margin: 0; font-size: 20px; letter-spacing: -0.02em; }
    .header p { margin: 2px 0 0; color: #475569; font-size: 12px; }
    .meta { text-align: right; font-size: 11px; color: #475569; }
    h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em; color: #334155; margin: 18px 0 8px; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 14px; }
    th, td { border-bottom: 1px solid #e2e8f0; padding: 6px 8px; text-align: left; }
    th { background: #f8fafc; font-size: 10px; text-transform: uppercase; letter-spacing: 0.04em; color: #475569; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .muted { color: #64748b; font-size: 11px; }
    .warn { color: #b45309; font-weight: 700; }
    .open-row { background: #fffbeb; }
    .total-row td { background: #eef2ff; border-top: 2px solid #4338ca; font-weight: 800; }
    .staff-block { margin-top: 20px; page-break-inside: avoid; border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px; }
    .staff-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px; }
    .staff-header h3 { margin: 0; font-size: 15px; }
    .staff-total { text-align: right; font-weight: 800; font-size: 14px; }
    .staff-total .dec { font-size: 11px; color: #1d4ed8; font-weight: 700; }
    @media print { body { padding: 10px; } }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h1>Huidcentrum Gent</h1>
      <p>Freelance Maandoverzicht Gewerkte Uren &mdash; <strong>${escapeHtml(report.monthLabel)}</strong></p>
    </div>
    <div class="meta">
      <div>Opgemaakt op: ${escapeHtml(generatedDate)}</div>
      <div>Tijdzone: Europe/Brussels</div>
    </div>
  </div>

  <h2>Samenvatting per medewerker</h2>
  <table>
    <thead>
      <tr>
        <th>Medewerker</th>
        <th>Functie</th>
        <th style="text-align:center;">Dagen</th>
        <th style="text-align:center;">Shifts</th>
        <th style="text-align:right;">Uren (u:m)</th>
        <th style="text-align:right;">Facturatie (decimaal)</th>
      </tr>
    </thead>
    <tbody>
      ${summaryRowsHtml}
      <tr class="total-row">
        <td colspan="4">Algemeen Totaal (${escapeHtml(report.monthLabel)})</td>
        <td style="text-align:right;">${escapeHtml(report.grandTotalFormatted)}</td>
        <td style="text-align:right;color:#1e3a8a;">${escapeHtml(report.grandTotalDecimalHoursBE)} u</td>
      </tr>
    </tbody>
  </table>

  <h2>Detailoverzicht per shift</h2>
  ${detailSectionsHtml}
</body>
</html>`;

  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  document.body.appendChild(iframe);

  const iframeDoc = iframe.contentWindow?.document;
  if (!iframeDoc) {
    document.body.removeChild(iframe);
    return;
  }

  iframeDoc.open();
  iframeDoc.write(html);
  iframeDoc.close();

  setTimeout(() => {
    try {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
    } finally {
      setTimeout(() => {
        if (iframe.parentNode) {
          iframe.parentNode.removeChild(iframe);
        }
      }, 1500);
    }
  }, 250);
}
