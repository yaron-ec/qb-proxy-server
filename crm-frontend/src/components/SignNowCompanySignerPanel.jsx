import { useState, useEffect, useCallback } from "react";
import * as railwaySignnow from "@/api/railway/signnow";
import { useToast } from "@/components/ui/use-toast";
import { Loader2, Save, UserCheck } from "lucide-react";

/**
 * SignNowCompanySignerPanel — the real, stable person who signs as this
 * installation's authorized company representative on a SignNow document
 * (e.g. a Notice of Completion's company-side signature role) — never
 * "whoever happens to be logged in." See
 * lib/signnowRoleMapping.js#getCompanySignerConfig/setCompanySignerConfig.
 *
 * Until this is set, a template role mapped to "Company Representative"
 * falls back to this SignNow account's own connected identity
 * (getUserInfo()) — a reasonable default, but not necessarily the right
 * legal signer for every installation, which is why this exists as its
 * own explicit, one-time setting rather than something only ever inferred.
 */
export default function SignNowCompanySignerPanel() {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [savedMeta, setSavedMeta] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await railwaySignnow.getCompanySigner();
      setName(res?.name || '');
      setEmail(res?.email || '');
      setSavedMeta(res?.updated_by ? { updated_by: res.updated_by, updated_at: res.updated_at } : null);
    } catch (e) {
      toast({ title: 'Failed to load company signer', description: e.message, variant: 'destructive' });
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => { load(); }, [load]);

  const save = async () => {
    setSaving(true);
    try {
      const res = await railwaySignnow.setCompanySigner(name.trim() || null, email.trim() || null);
      setSavedMeta(res?.updated_by ? { updated_by: res.updated_by, updated_at: res.updated_at } : null);
      toast({ title: 'Company signer saved', duration: 3000 });
    } catch (e) {
      toast({ title: 'Failed to save company signer', description: e.message, variant: 'destructive' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
      <div className="flex items-center gap-2">
        <UserCheck className="w-4 h-4 text-slate-500" />
        <h3 className="text-sm font-bold text-slate-700">Company Signer</h3>
      </div>
      <p className="text-xs text-slate-400">
        The real, stable person who signs as EC Construction Group's authorized representative on a SignNow document — never whichever staff member happens to be logged in.
      </p>
      {loading ? (
        <Loader2 className="w-4 h-4 animate-spin text-slate-400" />
      ) : (
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Full name (e.g. Yaron Dahan)"
            className="flex-1 min-w-0 border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-orange"
          />
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="Email address"
            className="flex-1 min-w-0 border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-orange"
          />
          <button onClick={save} disabled={saving} className="flex items-center justify-center gap-2 bg-orange text-white px-4 py-2 text-sm font-bold rounded-lg hover:bg-orange/90 transition-colors disabled:opacity-50 flex-shrink-0">
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            Save
          </button>
        </div>
      )}
      {savedMeta && (
        <p className="text-[10px] text-slate-400">Last set by {savedMeta.updated_by} on {new Date(savedMeta.updated_at).toLocaleString()}.</p>
      )}
    </div>
  );
}
