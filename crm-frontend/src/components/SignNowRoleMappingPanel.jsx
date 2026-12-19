import { useState, useEffect, useCallback } from "react";
import * as railwaySignnow from "@/api/railway/signnow";
import { useToast } from "@/components/ui/use-toast";
import { Loader2, Save, RefreshCw, AlertTriangle, CheckCircle2, ChevronDown, ChevronRight } from "lucide-react";

const CRM_ROLE_LABELS = {
  customer: 'Customer',
  company_rep: 'Company Representative (signs)',
  company_no_signature: 'Company (no signature required)',
};

/**
 * SignNowRoleMappingPanel — the one-time, admin-reviewed-and-saved-per-
 * template role mapping screen (the actual fix for "recipient information
 * and signing-field assignments are not being reliably populated" — see
 * lib/signnowRoleMapping.js's header for the full root-cause writeup).
 *
 * Every real SignNow role name is shown exactly as SignNow has it — a role
 * name is sometimes a stale, unrelated person's own email address baked
 * into the template itself (a SignNow account data-hygiene issue, not a
 * bug here) — it is NEVER parsed or treated as an actual email/identity;
 * only the dropdown selection below decides what that role means.
 *
 * suggestions are a pre-fill ONLY, never auto-applied — an admin must
 * explicitly pick (or confirm) a role for EVERY row and click Save before
 * this template is treated as "fully configured" and /prepare starts
 * auto-building a multi-recipient invite from it.
 */
export default function SignNowRoleMappingPanel({ templateId, templateName, defaultCollapsed = true }) {
  const { toast } = useToast();
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [rows, setRows] = useState([]); // [{ signnow_role_name, display_label, crm_role, signing_order }]
  const [liveRolesError, setLiveRolesError] = useState(null);
  const [fullyConfigured, setFullyConfigured] = useState(false);
  const [companySignerConfigured, setCompanySignerConfigured] = useState(false);

  const load = useCallback(async () => {
    if (!templateId) return;
    setLoading(true);
    try {
      const res = await railwaySignnow.getRoleMappings(templateId);
      const saved = new Map((res?.mappings || []).map((m) => [m.signnow_role_name, m]));
      const liveRoles = res?.live_roles || [];
      const suggestions = new Map((res?.suggestions || []).map((s) => [s.signnow_role_name, s.suggested_crm_role]));
      setRows(
        liveRoles.map((r) => {
          const existing = saved.get(r.name);
          return {
            signnow_role_name: r.name,
            display_label: existing?.display_label || '',
            crm_role: existing?.crm_role || suggestions.get(r.name) || '',
            signing_order: r.signing_order || existing?.signing_order || '',
          };
        })
      );
      setLiveRolesError(res?.live_roles_error || null);
      setFullyConfigured(!!res?.fully_configured);
      setCompanySignerConfigured(!!res?.company_signer_configured);
      setLoaded(true);
    } catch (e) {
      toast({ title: 'Failed to load role mappings', description: e.message, variant: 'destructive' });
    } finally {
      setLoading(false);
    }
  }, [templateId, toast]);

  useEffect(() => {
    if (!collapsed && !loaded) load();
  }, [collapsed, loaded, load]);

  const updateRow = (idx, patch) => {
    setRows(rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  };

  const save = async () => {
    const incomplete = rows.some((r) => !r.crm_role);
    if (incomplete) {
      toast({ title: 'Every role needs a Customer / Company Representative selection before saving', variant: 'destructive' });
      return;
    }
    setSaving(true);
    try {
      const res = await railwaySignnow.setRoleMappings(templateId, rows);
      toast({ title: 'Role mapping saved', description: `${res.mappings.length} role(s) configured for ${templateName || 'this template'}.`, duration: 3000 });
      await load();
    } catch (e) {
      toast({ title: 'Failed to save role mapping', description: e.message, variant: 'destructive' });
    } finally {
      setSaving(false);
    }
  };

  if (!templateId) return null;

  return (
    <div className="border border-slate-200 rounded-lg overflow-hidden">
      <button
        type="button"
        onClick={() => setCollapsed((c) => !c)}
        className="w-full flex items-center justify-between gap-2 px-4 py-3 bg-white hover:bg-slate-50 transition-colors text-left"
      >
        <div className="flex items-center gap-2 min-w-0">
          {collapsed ? <ChevronRight className="w-4 h-4 text-slate-400 flex-shrink-0" /> : <ChevronDown className="w-4 h-4 text-slate-400 flex-shrink-0" />}
          <span className="text-sm font-semibold text-slate-700 truncate">{templateName || templateId}</span>
        </div>
        {loaded && (
          fullyConfigured ? (
            <span className="flex items-center gap-1 text-[10px] font-bold text-green-700 bg-green-50 border border-green-200 px-2 py-0.5 rounded-full flex-shrink-0">
              <CheckCircle2 className="w-3 h-3" /> Configured
            </span>
          ) : (
            <span className="text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full flex-shrink-0">
              Needs review
            </span>
          )
        )}
      </button>

      {!collapsed && (
        <div className="px-4 pb-4 pt-1 space-y-3 border-t border-slate-100">
          <div className="flex items-center justify-end">
            <button onClick={load} disabled={loading} className="flex items-center gap-1.5 text-xs font-semibold text-slate-600 border border-slate-200 px-3 py-1.5 rounded-lg hover:bg-slate-50 transition-colors disabled:opacity-50">
              {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              Refresh
            </button>
          </div>

          {liveRolesError === 'signnow_not_configured' ? null : liveRolesError ? (
            <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-xs text-amber-700">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" /> Could not read this template's live roles: {liveRolesError}
            </div>
          ) : rows.length === 0 ? (
            <div className="text-xs text-slate-400 bg-slate-50 px-3 py-2 rounded border border-slate-100">
              No roles found on this template yet — a document must be prepared from it at least once (or it has no signer roles defined in SignNow at all).
            </div>
          ) : null}

          {!companySignerConfigured && rows.some((r) => r.crm_role === 'company_rep') && (
            <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-xs text-amber-700">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
              No Company Signer is configured yet (see "Company Signer" above) — sending will fall back to this SignNow account's own connected identity until one is set.
            </div>
          )}

          <div className="space-y-2">
            {rows.map((r, idx) => (
              <div key={r.signnow_role_name} className="flex items-center gap-2 border border-slate-100 rounded-lg p-2">
                <div className="flex-1 min-w-0">
                  <div className="text-xs font-mono text-slate-700 truncate" title={r.signnow_role_name}>{r.signnow_role_name}</div>
                  <div className="text-[10px] text-slate-400">Live SignNow role name — never treated as an email/identity</div>
                </div>
                <input
                  type="text"
                  value={r.display_label}
                  onChange={(e) => updateRow(idx, { display_label: e.target.value })}
                  placeholder="Display label (optional)"
                  className="w-40 flex-shrink-0 border border-slate-200 rounded px-2 py-1.5 text-xs focus:outline-none focus:border-orange"
                />
                <select
                  value={r.crm_role}
                  onChange={(e) => updateRow(idx, { crm_role: e.target.value })}
                  className="w-56 flex-shrink-0 border border-slate-200 rounded px-2 py-1.5 text-xs focus:outline-none focus:border-orange"
                >
                  <option value="">— Select —</option>
                  {Object.entries(CRM_ROLE_LABELS).map(([key, label]) => (
                    <option key={key} value={key}>{label}</option>
                  ))}
                </select>
              </div>
            ))}
          </div>

          {rows.length > 0 && (
            <button onClick={save} disabled={saving} className="flex items-center gap-2 bg-orange text-white px-4 py-1.5 text-xs font-bold rounded-lg hover:bg-orange/90 transition-colors disabled:opacity-50">
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
              Save Role Mapping
            </button>
          )}

          <p className="text-[10px] text-slate-400">
            Every role on this template must be mapped before a document prepared from it auto-builds and invites every signer — an unconfigured role falls back to the historical single-customer invite instead of guessing.
          </p>
        </div>
      )}
    </div>
  );
}
