import { useState } from "react";
import { X, Download, Loader2, AlertTriangle } from "lucide-react";
import * as railwayLeadsExport from "@/api/railway/leadsExport";

/**
 * LeadsExportPanel — "Export Leads" modal on the Leads page (Part B of the
 * "CRM — Final Estimate Follow-Up Business Logic and Leads Export"
 * business directive).
 *
 * Authorization is enforced entirely server-side
 * (lib/leadsExport.js/routes/leadsExport.js reusing
 * routes/leads.js#resolveOwnerScope) — this component never decides who
 * can see what; it only lets the caller pick a scope/filter set and
 * downloads whatever the backend is willing to return for their role.
 *
 * Export is CSV-only in this pass (Google Sheets export, when built, will
 * add a second button here calling a separate backend route — it has no
 * dependency on this file's CSV path, so shipping this first is safe).
 */
const PROJECT_TYPES = ['Roofing', 'Siding', 'Windows', 'Kitchen', 'Bathroom', 'Addition', 'Other'];

export default function LeadsExportPanel({ onClose, currentFilters = {}, selectedLeadIds = [] }) {
  const [scope, setScope] = useState(selectedLeadIds.length ? 'selected' : 'filtered');
  const [status, setStatus] = useState(currentFilters.status || 'all');
  const [source, setSource] = useState(currentFilters.source || 'all');
  const [projectType, setProjectType] = useState('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [downloading, setDownloading] = useState(false);
  const [sheetsLoading, setSheetsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [sheetUrl, setSheetUrl] = useState(null);

  const currentFilterSet = () => scope === 'selected'
    ? { leadIds: selectedLeadIds }
    : scope === 'all'
      ? {}
      : { status, source, projectType, dateFrom: dateFrom || undefined, dateTo: dateTo || undefined };

  const handleExport = async () => {
    setDownloading(true);
    setError(null);
    try {
      const blob = await railwayLeadsExport.downloadCsv(currentFilterSet());
      const dateStr = new Date().toISOString().slice(0, 10);
      railwayLeadsExport.triggerBlobDownload(blob, `leads-export-${dateStr}.csv`);
      onClose();
    } catch (e) {
      setError(e.message || 'Export failed.');
    } finally {
      setDownloading(false);
    }
  };

  const handleSheetsExport = async () => {
    setSheetsLoading(true);
    setError(null);
    setSheetUrl(null);
    try {
      const res = await railwayLeadsExport.exportToSheets(currentFilterSet());
      setSheetUrl(res.url);
    } catch (e) {
      // Every lib/leadsExportSheets.js failure (missing DWD scope, an
      // unrecognized impersonation mailbox, the Sheets/Drive API not yet
      // enabled on the Google Cloud project, …) sends a real, specific
      // `message` describing exactly what's wrong and what to do about it
      // — preferring it over the bare error CODE (e.g. "unexpected_error")
      // means a future new backend failure mode reaches the user with its
      // real explanation with no frontend change needed here.
      setError(e?.data?.message || e.message || 'Google Sheets export failed.');
    } finally {
      setSheetsLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-xl w-full max-w-md" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
          <h2 className="text-sm font-bold text-slate-900">Export Leads</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-4 space-y-4">
          <div>
            <p className="text-xs font-semibold text-slate-500 mb-1.5">Which leads?</p>
            <div className="space-y-1.5">
              <label className="flex items-center gap-2 text-sm text-slate-700">
                <input type="radio" checked={scope === 'all'} onChange={() => setScope('all')} className="accent-amber-600" />
                All leads I'm authorized to view
              </label>
              <label className="flex items-center gap-2 text-sm text-slate-700">
                <input type="radio" checked={scope === 'filtered'} onChange={() => setScope('filtered')} className="accent-amber-600" />
                Leads matching filters below
              </label>
              <label className={`flex items-center gap-2 text-sm ${selectedLeadIds.length ? 'text-slate-700' : 'text-slate-300'}`}>
                <input type="radio" checked={scope === 'selected'} disabled={!selectedLeadIds.length} onChange={() => setScope('selected')} className="accent-amber-600" />
                Only selected leads ({selectedLeadIds.length})
              </label>
            </div>
          </div>

          {scope === 'filtered' && (
            <div className="grid grid-cols-2 gap-2">
              <select value={status} onChange={(e) => setStatus(e.target.value)} className="col-span-2 px-2 py-1.5 border border-slate-200 rounded-lg text-sm text-slate-700">
                <option value="all">Any status</option>
                <option value="New">New</option>
                <option value="Appointment scheduled">Appointment scheduled</option>
                <option value="Canceled – Waiting for Reschedule">Canceled – Waiting for Reschedule</option>
                <option value="Sold">Sold</option>
                <option value="Lost">Lost</option>
                <option value="DNQ">DNQ</option>
                <option value="Cancelled">Cancelled</option>
              </select>
              <select value={source} onChange={(e) => setSource(e.target.value)} className="px-2 py-1.5 border border-slate-200 rounded-lg text-sm text-slate-700">
                <option value="all">Any source</option>
                <option value="Website">Website</option>
                <option value="Meta">Meta</option>
                <option value="Referral">Referral</option>
              </select>
              <select value={projectType} onChange={(e) => setProjectType(e.target.value)} className="px-2 py-1.5 border border-slate-200 rounded-lg text-sm text-slate-700">
                <option value="all">Any project type</option>
                {PROJECT_TYPES.map(pt => <option key={pt} value={pt}>{pt}</option>)}
              </select>
              <label className="text-xs text-slate-500 flex flex-col gap-0.5">
                From
                <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="px-2 py-1.5 border border-slate-200 rounded-lg text-sm text-slate-700" />
              </label>
              <label className="text-xs text-slate-500 flex flex-col gap-0.5">
                To
                <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="px-2 py-1.5 border border-slate-200 rounded-lg text-sm text-slate-700" />
              </label>
            </div>
          )}

          {error && (
            <div className="flex items-start gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
              {error}
            </div>
          )}

          {sheetUrl && (
            <div className="flex items-start gap-2 text-xs text-green-700 bg-green-50 border border-green-200 rounded-lg px-3 py-2">
              Spreadsheet created —{' '}
              <a href={sheetUrl} target="_blank" rel="noopener noreferrer" className="underline font-semibold">
                open it in Google Sheets
              </a>
              . It's private to your own Google account — no one else was given access.
            </div>
          )}

          <p className="text-[11px] text-slate-400">
            A CSV download is saved only to your device; a Sheets export creates a private, new spreadsheet in your own Google Drive. Neither is shared or emailed to anyone automatically.
          </p>
        </div>

        <div className="px-5 py-3 border-t border-slate-100 flex justify-end gap-2">
          <button onClick={onClose} className="px-3 py-1.5 text-sm font-semibold text-slate-600 hover:bg-slate-50 rounded-lg">
            Cancel
          </button>
          <button
            onClick={handleSheetsExport}
            disabled={sheetsLoading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-amber-300 text-amber-700 hover:bg-amber-50 disabled:opacity-50 text-sm font-semibold rounded-lg"
          >
            {sheetsLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
            {sheetsLoading ? 'Creating…' : 'Export to Sheets'}
          </button>
          <button
            onClick={handleExport}
            disabled={downloading}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white text-sm font-semibold rounded-lg"
          >
            {downloading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
            {downloading ? 'Downloading…' : 'Download CSV'}
          </button>
        </div>
      </div>
    </div>
  );
}
