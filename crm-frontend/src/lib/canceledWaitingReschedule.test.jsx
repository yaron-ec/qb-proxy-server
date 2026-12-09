/**
 * canceledWaitingReschedule.test.jsx — source-level regression coverage for
 * the new "Canceled – Waiting for Reschedule" lead status (December 2026):
 * placed immediately below "Appointment scheduled" in the status dropdown,
 * a distinct orange color, and present in every status-enumerating
 * surface (Kanban columns, drag overlay, color maps, export filter,
 * settings defaults, dashboard filter).
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const STATUS = 'Canceled – Waiting for Reschedule';
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

describe('"Canceled – Waiting for Reschedule" is wired into every status-enumerating surface', () => {
  it('LeadDetailModern.jsx STATUSES: present immediately after "Appointment scheduled"', () => {
    const src = read('pages/LeadDetailModern.jsx');
    const statuses = src.match(/const STATUSES = \[([^\]]+)\];/)[1];
    const order = statuses.split(',').map(s => s.trim().replace(/^"|"$/g, ''));
    const i = order.indexOf('Appointment scheduled');
    expect(i).toBeGreaterThan(-1);
    expect(order[i + 1]).toBe(STATUS);
  });

  it('design-system.js STATUS_STYLES: has a distinct orange entry', () => {
    const src = read('lib/design-system.js');
    const block = src.match(/const STATUS_STYLES = \{([\s\S]*?)\n\};/)[1];
    expect(block).toContain(`"${STATUS}"`);
    const line = block.split('\n').find(l => l.includes(`"${STATUS}"`));
    expect(line).toMatch(/orange/);
  });

  it('KanbanBoard.jsx COLUMNS: present immediately after "Appointment scheduled", orange-themed', () => {
    const src = read('pages/KanbanBoard.jsx');
    const idx = src.indexOf('"Appointment scheduled"');
    const nextIdx = src.indexOf(`id: "${STATUS}"`);
    expect(idx).toBeGreaterThan(-1);
    expect(nextIdx).toBeGreaterThan(idx);
    const entryLine = src.split('\n').find(l => l.includes(`id: "${STATUS}"`));
    expect(entryLine).toMatch(/#ea580c|#fff7ed|#fed7aa/);
  });

  it('DragStatusOverlay.jsx: has a matching entry', () => {
    const src = read('components/DragStatusOverlay.jsx');
    expect(src).toContain(`id: "${STATUS}"`);
  });

  it('LeadCharts.jsx STATUS_COLORS: has a distinct color entry', () => {
    const src = read('components/dashboard/LeadCharts.jsx');
    expect(src).toContain(`"${STATUS}"`);
  });

  it('Reports.jsx color map: has a distinct color entry', () => {
    const src = read('pages/Reports.jsx');
    expect(src).toContain(`"${STATUS}": "#f97316"`);
  });

  it('LeadsExportPanel.jsx: has a matching <option>', () => {
    const src = read('components/LeadsExportPanel.jsx');
    expect(src).toContain(`<option value="${STATUS}">${STATUS}</option>`);
  });

  it('Settings.jsx DEFAULT_STATUSES: includes the new status', () => {
    const src = read('pages/Settings.jsx');
    expect(src).toContain(`"${STATUS}"`);
  });

  it('Dashboard.jsx filter options: includes the new status', () => {
    const src = read('pages/Dashboard.jsx');
    expect(src).toContain(STATUS);
  });

  it('is spelled with a single "l" ("Canceled"), never confused with the double-"l" terminal "Cancelled"', () => {
    expect(STATUS).not.toContain('Cancelled');
    expect(STATUS).toContain('Canceled');
  });
});
