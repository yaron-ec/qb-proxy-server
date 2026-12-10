/**
 * HandoffEstimatesPanel.test.jsx — regression coverage for the October 2026
 * production incident: this panel used to offer a SECOND "Sync from
 * Handoff" button that called the direct Handoff REST API
 * (POST /handoff/sync-estimates-for-lead), which always fails for this
 * installation with "EXTERNAL BLOCKER — OFFICIAL HANDOFF API KEY REQUIRED"
 * since EC has no Handoff API key and is not pursuing a direct Handoff API
 * connection (CLAUDE.md's "Handoff → QuickBooks → CRM estimate sync"
 * section). The panel's approved architecture is QB-only: estimates are
 * matched and ingested via the QuickBooks estimate sync cron / the
 * per-lead QB sync button, never a direct Handoff API call from here.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import HandoffEstimatesPanel from './HandoffEstimatesPanel';

const listEstimates = vi.fn();
const getPdfUrl = vi.fn();
vi.mock('@/api/railway', () => ({
  handoffEstimates: { list: (...args) => listEstimates(...args), getPdfUrl: (...args) => getPdfUrl(...args) },
}));

const syncQBEstimatesForLead = vi.fn();
const diagnoseLeadEstimates = vi.fn();
const fetchEstimatePdf = vi.fn();
vi.mock('@/lib/railwayClient', () => ({
  syncQBEstimatesForLead: (...args) => syncQBEstimatesForLead(...args),
  diagnoseLeadEstimates: (...args) => diagnoseLeadEstimates(...args),
  fetchEstimatePdf: (...args) => fetchEstimatePdf(...args),
  normalizeIntegrationError: (e) => String(e?.message || e),
}));

const lead = { id: 'lead-1' };

beforeEach(() => {
  listEstimates.mockReset().mockResolvedValue({ items: [] });
  syncQBEstimatesForLead.mockReset().mockResolvedValue({ success: true });
  diagnoseLeadEstimates.mockReset();
  fetchEstimatePdf.mockReset();
  getPdfUrl.mockReset();
  sessionStorage.clear();
});

describe('HandoffEstimatesPanel — no direct Handoff API dependency in the normal workflow', () => {
  it('never offers a "Sync from Handoff" control — only Diagnose and Sync from QuickBooks', async () => {
    render(<HandoffEstimatesPanel lead={lead} onLeadUpdate={vi.fn()} />);
    await waitFor(() => expect(listEstimates).toHaveBeenCalled());

    expect(screen.queryByTitle('Sync from Handoff')).toBeNull();
    expect(screen.getByTitle('Sync from QuickBooks')).toBeInTheDocument();
    expect(screen.getByTitle('Diagnose QB match')).toBeInTheDocument();
  });

  it('auto-sync on load calls only the QuickBooks sync path, never the Handoff API', async () => {
    render(<HandoffEstimatesPanel lead={lead} onLeadUpdate={vi.fn()} />);
    await waitFor(() => expect(syncQBEstimatesForLead).toHaveBeenCalledWith('lead-1'));
  });

  it('empty state ("No estimates yet") never shows an "EXTERNAL BLOCKER" / Handoff API key message', async () => {
    listEstimates.mockResolvedValue({ items: [] });
    render(<HandoffEstimatesPanel lead={lead} onLeadUpdate={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('No estimates yet')).toBeInTheDocument());
    expect(screen.queryByText(/EXTERNAL BLOCKER/i)).toBeNull();
    expect(screen.queryByText(/HANDOFF_API_KEY/i)).toBeNull();
  });

  it('a lead with estimates already loaded from QuickBooks renders them without any Handoff API call', async () => {
    listEstimates.mockResolvedValue({
      items: [{
        id: 'est-1', qb_estimate_id: 'QB1', qb_estimate_number: 'EST-100',
        sync_source: 'QuickBooks', match_status: 'matched', estimate_amount: 5000,
        estimate_date: '2026-10-01', document_title: 'Kitchen Remodel Estimate',
      }],
    });
    render(<HandoffEstimatesPanel lead={lead} onLeadUpdate={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Kitchen Remodel Estimate')).toBeInTheDocument());
    expect(screen.getByText('EST-100')).toBeInTheDocument();
  });
});

describe('HandoffEstimatesPanel — PDF view/download/retry (December 2026 "stuck Saving PDF..." fix)', () => {
  const readyEstimate = {
    id: 'est-ready', qb_estimate_id: 'QB1', qb_estimate_number: 'EST-100',
    sync_source: 'QuickBooks', match_status: 'matched', estimate_amount: 5000,
    estimate_date: '2026-10-01', document_title: 'Kitchen Remodel Estimate',
    pdf_status: 'ready', pdf_url: '/api/v1/handoff-estimates/est-ready/pdf', pdf_available: true,
  };
  const pendingEstimate = {
    ...readyEstimate, id: 'est-pending', pdf_status: 'pending', pdf_url: null, pdf_available: false,
  };
  const failedEstimate = {
    ...readyEstimate, id: 'est-failed', pdf_status: 'failed', pdf_url: null, pdf_available: false,
  };
  // December 2026 production incident (Deena Novak's two estimates):
  // pdf_status='ready' from the OLD, pre-R2-storage code path, with no
  // file ever actually stored — the server now reports pdf_available:
  // false for this shape, and the UI must treat it exactly like a failure
  // (Retry PDF, never a green "ready" badge or View/Download buttons that
  // 409 pdf_not_ready on click).
  const staleReadyEstimate = {
    ...readyEstimate, id: 'est-stale-ready', pdf_status: 'ready', pdf_available: false,
  };

  it('a ready estimate renders real View PDF / Download buttons, never the old bare QuickBooks-app link', async () => {
    listEstimates.mockResolvedValue({ items: [readyEstimate] });
    render(<HandoffEstimatesPanel lead={lead} onLeadUpdate={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('View PDF')).toBeInTheDocument());
    expect(screen.getByText('Download')).toBeInTheDocument();
  });

  it('clicking View PDF fetches a fresh signed URL through the authenticated API and opens it — never a bare unauthenticated link', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => {});
    getPdfUrl.mockResolvedValue({ url: 'https://signed.example.com/estimate.pdf?sig=abc' });
    listEstimates.mockResolvedValue({ items: [readyEstimate] });
    render(<HandoffEstimatesPanel lead={lead} onLeadUpdate={vi.fn()} />);
    const viewBtn = await screen.findByText('View PDF');
    viewBtn.closest('button').click();
    await waitFor(() => expect(getPdfUrl).toHaveBeenCalledWith('est-ready', 'inline'));
    await waitFor(() => expect(openSpy).toHaveBeenCalledWith('https://signed.example.com/estimate.pdf?sig=abc', '_blank', 'noopener,noreferrer'));
    openSpy.mockRestore();
  });

  it('clicking Download requests the attachment disposition', async () => {
    vi.spyOn(window, 'open').mockImplementation(() => {});
    getPdfUrl.mockResolvedValue({ url: 'https://signed.example.com/estimate.pdf?sig=abc' });
    listEstimates.mockResolvedValue({ items: [readyEstimate] });
    render(<HandoffEstimatesPanel lead={lead} onLeadUpdate={vi.fn()} />);
    const downloadBtn = await screen.findByText('Download');
    downloadBtn.closest('button').click();
    await waitFor(() => expect(getPdfUrl).toHaveBeenCalledWith('est-ready', 'attachment'));
  });

  it('a view/download failure shows a clear error, never an indefinite loading state', async () => {
    getPdfUrl.mockRejectedValue(new Error('pdf_not_ready'));
    listEstimates.mockResolvedValue({ items: [readyEstimate] });
    render(<HandoffEstimatesPanel lead={lead} onLeadUpdate={vi.fn()} />);
    const viewBtn = await screen.findByText('View PDF');
    viewBtn.closest('button').click();
    await waitFor(() => expect(screen.getByText(/pdf_not_ready/)).toBeInTheDocument());
  });

  it('a pending estimate shows a clickable retry, never an indefinite spinner with no escape', async () => {
    listEstimates.mockResolvedValue({ items: [pendingEstimate] });
    render(<HandoffEstimatesPanel lead={lead} onLeadUpdate={vi.fn()} />);
    const retryBtn = await screen.findByText(/Saving PDF… \(click to retry now\)/);
    expect(retryBtn.closest('button')).not.toBeNull();
  });

  it('a failed estimate shows Retry PDF, and retrying calls fetchEstimatePdf again', async () => {
    fetchEstimatePdf.mockResolvedValue({ ok: true, pdf_status: 'ready' });
    listEstimates.mockResolvedValue({ items: [failedEstimate] });
    render(<HandoffEstimatesPanel lead={lead} onLeadUpdate={vi.fn()} />);
    const retryBtn = await screen.findByText('Retry PDF');
    retryBtn.click();
    await waitFor(() => expect(fetchEstimatePdf).toHaveBeenCalledWith('est-failed'));
  });

  it('a failed estimate shows exactly one action button, never both Save PDF and Retry PDF at once', async () => {
    listEstimates.mockResolvedValue({ items: [failedEstimate] });
    render(<HandoffEstimatesPanel lead={lead} onLeadUpdate={vi.fn()} />);
    await screen.findByText('Retry PDF');
    expect(screen.queryByText('Save PDF')).toBeNull();
  });

  it('a "ready" estimate with no file actually stored (pdf_available: false) never shows the green PDF badge or View/Download — only Retry PDF', async () => {
    listEstimates.mockResolvedValue({ items: [staleReadyEstimate] });
    render(<HandoffEstimatesPanel lead={lead} onLeadUpdate={vi.fn()} />);
    await screen.findByText('Retry PDF');
    expect(screen.queryByText('View PDF')).toBeNull();
    expect(screen.queryByText('Download')).toBeNull();
    expect(screen.queryByText('PDF')).toBeNull();
  });

  it('retrying a stale-ready estimate calls fetchEstimatePdf and reloads the list', async () => {
    fetchEstimatePdf.mockResolvedValue({ ok: true, pdf_status: 'ready' });
    listEstimates.mockResolvedValue({ items: [staleReadyEstimate] });
    render(<HandoffEstimatesPanel lead={lead} onLeadUpdate={vi.fn()} />);
    const retryBtn = await screen.findByText('Retry PDF');
    retryBtn.click();
    await waitFor(() => expect(fetchEstimatePdf).toHaveBeenCalledWith('est-stale-ready'));
    await waitFor(() => expect(listEstimates.mock.calls.length).toBeGreaterThan(1));
  });
});
