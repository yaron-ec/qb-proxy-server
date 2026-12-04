/**
 * LeadsExportPanel.test.jsx — the "Export Leads" modal on the Leads page
 * (Part B of the "CRM — Final Estimate Follow-Up Business Logic and Leads
 * Export" business directive). Backend authorization/column correctness
 * is covered by test/leadsExport.test.js (pure) and
 * test/integration/leadsExport.int.test.js (real Postgres) — this file
 * covers only the modal's own UI behavior.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import LeadsExportPanel from "./LeadsExportPanel";

const downloadCsv = vi.fn();
const triggerBlobDownload = vi.fn();
const exportToSheets = vi.fn();
vi.mock("@/api/railway/leadsExport", () => ({
  downloadCsv: (...a) => downloadCsv(...a),
  triggerBlobDownload: (...a) => triggerBlobDownload(...a),
  exportToSheets: (...a) => exportToSheets(...a),
}));

beforeEach(() => {
  downloadCsv.mockReset();
  triggerBlobDownload.mockReset();
  exportToSheets.mockReset();
  downloadCsv.mockResolvedValue(new Blob(['x'], { type: 'text/csv' }));
  exportToSheets.mockResolvedValue({ url: 'https://docs.google.com/spreadsheets/d/FAKE/edit', row_count: 3 });
});

describe("LeadsExportPanel", () => {
  it("defaults to 'filtered' scope when no selection exists, and 'selected' when selectedLeadIds is non-empty", () => {
    const { unmount } = render(<LeadsExportPanel onClose={() => {}} />);
    expect(screen.getByLabelText(/Leads matching filters below/i)).toBeChecked();
    unmount();

    render(<LeadsExportPanel onClose={() => {}} selectedLeadIds={["a", "b"]} />);
    expect(screen.getByLabelText(/Only selected leads \(2\)/i)).toBeChecked();
  });

  it("disables the 'Only selected leads' radio when there is no selection", () => {
    render(<LeadsExportPanel onClose={() => {}} selectedLeadIds={[]} />);
    expect(screen.getByLabelText(/Only selected leads \(0\)/i)).toBeDisabled();
  });

  it("shows the additional filter controls only when 'filtered' scope is chosen", () => {
    render(<LeadsExportPanel onClose={() => {}} />);
    expect(screen.getByText(/Any status/i)).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(/All leads I'm authorized to view/i));
    expect(screen.queryByText(/Any status/i)).not.toBeInTheDocument();
  });

  it("clicking Download CSV calls downloadCsv with the filtered scope's filters and triggers a blob download", async () => {
    render(<LeadsExportPanel onClose={() => {}} currentFilters={{ status: 'New', source: 'Website' }} />);
    fireEvent.click(screen.getByText(/Download CSV/i));
    await waitFor(() => expect(downloadCsv).toHaveBeenCalledTimes(1));
    expect(downloadCsv.mock.calls[0][0]).toMatchObject({ status: 'New', source: 'Website' });
    await waitFor(() => expect(triggerBlobDownload).toHaveBeenCalledTimes(1));
  });

  it("clicking Download CSV with 'selected' scope passes exactly the given leadIds, ignoring other filters", async () => {
    render(<LeadsExportPanel onClose={() => {}} selectedLeadIds={["lead-1", "lead-2"]} currentFilters={{ status: 'Sold' }} />);
    fireEvent.click(screen.getByText(/Download CSV/i));
    await waitFor(() => expect(downloadCsv).toHaveBeenCalledTimes(1));
    expect(downloadCsv.mock.calls[0][0]).toEqual({ leadIds: ["lead-1", "lead-2"] });
  });

  it("'all' scope passes an empty filter object", async () => {
    render(<LeadsExportPanel onClose={() => {}} />);
    fireEvent.click(screen.getByLabelText(/All leads I'm authorized to view/i));
    fireEvent.click(screen.getByText(/Download CSV/i));
    await waitFor(() => expect(downloadCsv).toHaveBeenCalledTimes(1));
    expect(downloadCsv.mock.calls[0][0]).toEqual({});
  });

  it("shows a specific error message and never calls triggerBlobDownload when the backend export fails", async () => {
    downloadCsv.mockRejectedValue(new Error("forbidden"));
    render(<LeadsExportPanel onClose={() => {}} />);
    fireEvent.click(screen.getByText(/Download CSV/i));
    await waitFor(() => expect(screen.getByText(/forbidden/i)).toBeInTheDocument());
    expect(triggerBlobDownload).not.toHaveBeenCalled();
  });

  it("calls onClose after a successful export", async () => {
    const onClose = vi.fn();
    render(<LeadsExportPanel onClose={onClose} />);
    fireEvent.click(screen.getByText(/Download CSV/i));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("clicking Export to Sheets calls exportToSheets and shows a link to the created spreadsheet", async () => {
    render(<LeadsExportPanel onClose={() => {}} currentFilters={{ status: 'New' }} />);
    fireEvent.click(screen.getByText(/Export to Sheets/i));
    await waitFor(() => expect(exportToSheets).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/open it in Google Sheets/i)).toBeInTheDocument();
    expect(downloadCsv).not.toHaveBeenCalled();
  });

  it("shows a clear, actionable message when Sheets export isn't configured yet, without ever claiming success", async () => {
    exportToSheets.mockRejectedValue(Object.assign(new Error('SHEETS_SCOPE_NOT_CONFIGURED'), {
      data: { error: 'SHEETS_SCOPE_NOT_CONFIGURED', message: 'Google Sheets export is not yet authorized — a Google Workspace admin must add drive.file.' },
    }));
    render(<LeadsExportPanel onClose={() => {}} />);
    fireEvent.click(screen.getByText(/Export to Sheets/i));
    await waitFor(() => expect(screen.getByText(/drive\.file/i)).toBeInTheDocument());
    expect(screen.queryByText(/open it in Google Sheets/i)).not.toBeInTheDocument();
  });

  it("shows the backend's real, specific message for ANY Sheets failure code (e.g. SHEETS_API_NOT_ENABLED), never the bare error code", async () => {
    exportToSheets.mockRejectedValue(Object.assign(new Error('SHEETS_API_NOT_ENABLED'), {
      data: { error: 'SHEETS_API_NOT_ENABLED', message: 'Google Sheets export failed: the sheets.googleapis.com API is not enabled for this installation\'s Google Cloud project (project 16651702368). Enable it at https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=16651702368.' },
    }));
    render(<LeadsExportPanel onClose={() => {}} />);
    fireEvent.click(screen.getByText(/Export to Sheets/i));
    await waitFor(() => expect(screen.getByText(/console\.developers\.google\.com/i)).toBeInTheDocument());
    expect(screen.queryByText(/^unexpected_error$/i)).not.toBeInTheDocument();
  });

  it("falls back to e.message only when the backend sends no structured message at all", async () => {
    exportToSheets.mockRejectedValue(Object.assign(new Error('Network request failed'), { data: {} }));
    render(<LeadsExportPanel onClose={() => {}} />);
    fireEvent.click(screen.getByText(/Export to Sheets/i));
    await waitFor(() => expect(screen.getByText(/Network request failed/i)).toBeInTheDocument());
  });

  it("the Cancel button closes the panel without exporting", () => {
    const onClose = vi.fn();
    render(<LeadsExportPanel onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(downloadCsv).not.toHaveBeenCalled();
  });
});
