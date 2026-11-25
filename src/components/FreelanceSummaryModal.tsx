/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState, useEffect } from 'react';
import { ActiveStaff, Timesheet } from '../types';
import {
  buildFreelanceMonthlyReport,
  buildFreelancePlainText,
  downloadFreelanceCsv,
  printFreelanceSummary
} from '../services/freelanceExportService';
import { getBelgianDateString } from '../services/belgianTime';
import {
  X,
  FileSpreadsheet,
  Copy,
  Check,
  Printer,
  AlertTriangle,
  Clock,
  RefreshCw,
  CheckCircle,
  Users
} from 'lucide-react';

interface FreelanceSummaryModalProps {
  isOpen: boolean;
  onClose: () => void;
  timesheets: Timesheet[];
  staffList: ActiveStaff[];
  initialMonth?: string;
  initialStaffId?: string;
  hasFullTimesheetHistory?: boolean;
  isLoadingFullTimesheetHistory?: boolean;
  onLoadFullTimesheetHistory?: () => Promise<number>;
  onNotify?: (message: string, type: 'success' | 'info' | 'warning') => void;
}

export const FreelanceSummaryModal: React.FC<FreelanceSummaryModalProps> = ({
  isOpen,
  onClose,
  timesheets,
  staffList,
  initialMonth,
  initialStaffId = 'all',
  hasFullTimesheetHistory = false,
  isLoadingFullTimesheetHistory = false,
  onLoadFullTimesheetHistory,
  onNotify
}) => {
  const defaultMonth = getBelgianDateString().slice(0, 7);
  const [selectedMonth, setSelectedMonth] = useState<string>(initialMonth || defaultMonth);
  const [selectedStaffId, setSelectedStaffId] = useState<string>(initialStaffId || 'all');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setSelectedMonth(initialMonth || getBelgianDateString().slice(0, 7));
      setSelectedStaffId(initialStaffId || 'all');
      setCopied(false);
    }
  }, [isOpen, initialMonth, initialStaffId]);

  const report = useMemo(
    () => buildFreelanceMonthlyReport(timesheets, staffList, selectedMonth, selectedStaffId),
    [timesheets, staffList, selectedMonth, selectedStaffId]
  );

  // Detect if the chosen month is older than the currently loaded live 400-shift window
  const oldestLoadedDate = useMemo(() => {
    if (!timesheets || timesheets.length === 0) return '';
    return timesheets.reduce((min, ts) => {
      const d = ts.date || '';
      if (!d) return min;
      return !min || d < min ? d : min;
    }, '');
  }, [timesheets]);

  const mayNeedFullHistory =
    !hasFullTimesheetHistory &&
    Boolean(onLoadFullTimesheetHistory) &&
    (timesheets.length >= 380 || (oldestLoadedDate && selectedMonth && `${selectedMonth}-01` <= oldestLoadedDate));

  if (!isOpen) return null;

  const handleDownloadCsv = () => {
    if (report.staffSummaries.length === 0) {
      onNotify?.('Geen tiktijden beschikbaar voor deze maand om te exporteren.', 'warning');
      return;
    }
    downloadFreelanceCsv(report);
    onNotify?.(`Freelance CSV-overzicht voor ${report.monthLabel} gedownload.`, 'success');
  };

  const handleCopyText = async () => {
    if (report.staffSummaries.length === 0) {
      onNotify?.('Geen tiktijden beschikbaar om te kopiëren.', 'warning');
      return;
    }
    try {
      await navigator.clipboard.writeText(buildFreelancePlainText(report));
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
      onNotify?.('Freelance urenoverzicht gekopieerd naar klembord.', 'success');
    } catch {
      onNotify?.('Kopiëren naar klembord mislukt.', 'warning');
    }
  };

  const handlePrintPdf = () => {
    if (report.staffSummaries.length === 0) {
      onNotify?.('Geen tiktijden beschikbaar om af te drukken.', 'warning');
      return;
    }
    printFreelanceSummary(report);
  };

  const handleLoadHistory = async () => {
    if (!onLoadFullTimesheetHistory) return;
    try {
      const count = await onLoadFullTimesheetHistory();
      onNotify?.(`Volledig historiek geladen (${count} tiktijden). Overzicht is bijgewerkt.`, 'success');
    } catch {
      onNotify?.('Kon volledig historiek niet laden.', 'warning');
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-xl bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center text-indigo-300">
              <FileSpreadsheet className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-bold tracking-tight">Freelance Maandoverzicht &amp; Facturatie Export</h2>
              <p className="text-xs text-slate-300">
                Uren per verpleegkundige (u:m &amp; decimale uren) klaar voor factuurcontrole
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl text-slate-300 hover:text-white hover:bg-white/10 transition cursor-pointer"
            title="Sluiten"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Filter & Export Controls */}
        <div className="px-6 py-3.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <div className="flex items-center gap-2">
              <label className="font-bold text-slate-600">Maand:</label>
              <input
                type="month"
                value={selectedMonth}
                onChange={e => setSelectedMonth(e.target.value)}
                className="px-2.5 py-1.5 rounded-lg border border-indigo-300 bg-white font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-200"
              />
            </div>

            <div className="flex items-center gap-2">
              <label className="font-bold text-slate-600">Medewerker:</label>
              <select
                value={selectedStaffId}
                onChange={e => setSelectedStaffId(e.target.value)}
                className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white font-semibold text-slate-800 max-w-[200px]"
              >
                <option value="all">Alle medewerkers</option>
                {staffList.map(s => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleDownloadCsv}
              disabled={report.staffSummaries.length === 0}
              className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-bold text-xs flex items-center gap-1.5 transition shadow-xs cursor-pointer disabled:cursor-not-allowed"
            >
              <FileSpreadsheet className="h-3.5 w-3.5" />
              <span>Download Excel / CSV</span>
            </button>

            <button
              type="button"
              onClick={handleCopyText}
              disabled={report.staffSummaries.length === 0}
              className="px-3 py-1.5 rounded-lg bg-white hover:bg-slate-100 disabled:opacity-50 text-slate-700 border border-slate-300 font-bold text-xs flex items-center gap-1.5 transition cursor-pointer disabled:cursor-not-allowed"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
              <span>{copied ? 'Gekopieerd!' : 'Kopieer Tekst'}</span>
            </button>

            <button
              type="button"
              onClick={handlePrintPdf}
              disabled={report.staffSummaries.length === 0}
              className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-bold text-xs flex items-center gap-1.5 transition shadow-xs cursor-pointer disabled:cursor-not-allowed"
            >
              <Printer className="h-3.5 w-3.5" />
              <span>Afdrukken / PDF</span>
            </button>
          </div>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto p-6 space-y-4">
          {/* History safeguard warning */}
          {mayNeedFullHistory && (
            <div className="p-3.5 rounded-xl bg-indigo-50 border border-indigo-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-indigo-950">
              <div className="flex items-start gap-2">
                <Clock className="h-4 w-4 text-indigo-600 shrink-0 mt-0.5" />
                <span>
                  Standaard zijn enkel de 400 recentste tiktijden geladen. Laad het volledige historiek om zeker te zijn dat alle shifts van <strong>{report.monthLabel}</strong> volledig meegeteld worden.
                </span>
              </div>
              <button
                type="button"
                onClick={handleLoadHistory}
                disabled={isLoadingFullTimesheetHistory}
                className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs flex items-center gap-1.5 shrink-0 transition cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${isLoadingFullTimesheetHistory ? 'animate-spin' : ''}`} />
                <span>{isLoadingFullTimesheetHistory ? 'Laden...' : 'Laad volledig historiek'}</span>
              </button>
            </div>
          )}

          {/* Open / Forgotten clock-out warning */}
          {report.totalOpenShifts > 0 && (
            <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-300 flex items-start gap-2.5 text-xs text-amber-950">
              <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
              <div>
                <strong>Let op: {report.totalOpenShifts} openstaande shift(s) zonder uittiktijd in {report.monthLabel}.</strong>
                <p className="text-amber-800 mt-0.5">
                  Shifts zonder uittiktijd worden nog niet meegeteld in de totaaluren. Vul de vergeten uittijd eerst aan in het tiktijden-overzicht vóór definitieve facturatie.
                </p>
              </div>
            </div>
          )}

          {/* Empty state */}
          {report.staffSummaries.length === 0 ? (
            <div className="py-12 text-center border-2 border-dashed border-slate-200 rounded-2xl text-slate-400">
              <Users className="h-8 w-8 mx-auto mb-2 opacity-40" />
              <p className="font-bold text-slate-600 text-sm">Geen tiktijden gevonden voor {report.monthLabel}</p>
              <p className="text-xs mt-1">Kies een andere maand of laad het volledige historiek indien het een oudere maand betreft.</p>
            </div>
          ) : (
            <>
              {/* Grand Total Bar */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Periode</div>
                  <div className="text-base font-bold text-slate-900 capitalize mt-0.5">{report.monthLabel}</div>
                  <div className="text-[11px] text-slate-500">{report.staffSummaries.length} medewerker(s) &bull; {report.totalShifts} shifts</div>
                </div>
                <div className="p-3.5 rounded-xl bg-indigo-50 border border-indigo-200">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-indigo-500">Totaal (Uren &amp; Minuten)</div>
                  <div className="text-xl font-extrabold text-indigo-950 mt-0.5">{report.grandTotalFormatted}</div>
                  <div className="text-[11px] text-indigo-700">Afgeronde werktijden</div>
                </div>
                <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-emerald-600">Facturatie Totaal (Decimaal)</div>
                  <div className="text-xl font-extrabold text-emerald-950 mt-0.5">{report.grandTotalDecimalHoursBE} uur</div>
                  <div className="text-[11px] text-emerald-700">Klaar voor freelance factuurcheck</div>
                </div>
              </div>

              {/* Per-Nurse Breakdown Cards */}
              <div className="space-y-4">
                {report.staffSummaries.map(staffSum => (
                  <div key={staffSum.staffKey} className="border border-slate-200 rounded-xl overflow-hidden shadow-2xs">
                    <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          <h3 className="font-bold text-slate-900 text-sm">{staffSum.staffName}</h3>
                          <span className="text-[11px] text-slate-500 font-medium">{staffSum.role}</span>
                          {staffSum.openShiftsCount > 0 && (
                            <span className="px-2 py-0.5 rounded-md bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-bold">
                              {staffSum.openShiftsCount} open shift(s)
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-500 mt-0.5">
                          {staffSum.workedDays} werkdagen &bull; {staffSum.completedShiftsCount} afgeronde shifts
                        </p>
                      </div>

                      <div className="text-right">
                        <div className="text-base font-extrabold text-slate-900">{staffSum.totalFormatted}</div>
                        <div className="text-xs font-bold text-indigo-700">{staffSum.totalDecimalHoursBE} decimale uren</div>
                      </div>
                    </div>

                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-white border-b border-slate-100 text-[10px] uppercase tracking-wider text-slate-400">
                          <tr>
                            <th className="py-2 px-4 font-bold">Datum</th>
                            <th className="py-2 px-3 font-bold">Dag</th>
                            <th className="py-2 px-3 font-bold">Tik In</th>
                            <th className="py-2 px-3 font-bold">Tik Uit</th>
                            <th className="py-2 px-3 font-bold text-right">Duur</th>
                            <th className="py-2 px-4 font-bold text-right">Decimaal</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {staffSum.shifts.map(sh => (
                            <tr key={sh.id} className={sh.isOpen ? 'bg-amber-50/60' : 'hover:bg-slate-50/70'}>
                              <td className="py-2 px-4 font-medium text-slate-800">{sh.dateFormatted}</td>
                              <td className="py-2 px-3 text-slate-500 capitalize">{sh.weekdayShort}</td>
                              <td className="py-2 px-3 font-mono text-slate-700">{sh.clockInStr}</td>
                              <td className="py-2 px-3 font-mono">
                                {sh.clockOutStr ? (
                                  <span className="text-slate-700">{sh.clockOutStr}</span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-bold">
                                    Uittijd ontbreekt
                                  </span>
                                )}
                              </td>
                              <td className="py-2 px-3 text-right font-bold text-slate-800">{sh.durationFormatted}</td>
                              <td className="py-2 px-4 text-right font-mono font-bold text-indigo-700">
                                {sh.isOpen ? '-' : `${sh.decimalHoursBE} u`}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-between text-xs text-slate-500 shrink-0">
          <span className="flex items-center gap-1.5">
            {hasFullTimesheetHistory ? (
              <>
                <CheckCircle className="h-3.5 w-3.5 text-emerald-600" />
                <span>Volledig historiek actief</span>
              </>
            ) : (
              <span>Belgisch Excel-formaat (puntkomma &amp; komma-decimalen)</span>
            )}
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg bg-slate-200 hover:bg-slate-300 text-slate-800 font-bold transition cursor-pointer"
          >
            Sluiten
          </button>
        </div>
      </div>
    </div>
  );
};
