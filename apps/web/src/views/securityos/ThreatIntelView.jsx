import { useEffect, useMemo, useState } from 'react';
import { useApp } from '../../SecurityOSApp';
import { fetchKev, computeKevRelevance } from '../../lib/threatIntel/kev';
import { getIntelFeed, refreshIntel } from '../../lib/securityosApi';
import { AlertTriangle, RefreshCw, ChevronLeft, ExternalLink, Shield } from 'lucide-react';

const sevBadge = (knownRansomwareCampaignUse) => {
  if (String(knownRansomwareCampaignUse || '').toLowerCase() === 'known') {
    return 'bg-red-500/15 text-red-400';
  }
  return 'bg-slate-800 text-slate-400';
};

function openUrl(url) {
  try { window.open(url, '_blank', 'noopener,noreferrer'); } catch {}
}

export default function ThreatIntelView({ onBack }) {
  const { statuses, inventory, setIntel, intel, backend, catalog } = useApp();
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState(null);
  const [items, setItems] = useState([]);
  const [fetchedAt, setFetchedAt] = useState(null);
  const [filter, setFilter] = useState('relevant'); // relevant | all | new

  async function load(force = false) {
    setErr(null);
    setLoading(true);
    try {
      // Prefer backend pipeline when configured; fall back to direct KEV fetch for demo.
      if (backend?.apiUrl && backend?.token) {
        if (force) {
          try { await refreshIntel({ apiUrl: backend.apiUrl, token: backend.token, sourceKey: 'cisa_kev', force: true }); } catch {}
        }
        const res = await getIntelFeed({ apiUrl: backend.apiUrl, token: backend.token, sourceKey: 'cisa_kev', limit: 200 });
        setItems(res.items || []);
        setFetchedAt(Date.now());
      } else {
        const res = await fetchKev({ force });
        setItems(res.items);
        setFetchedAt(res.fetchedAt);
      }
    } catch (e) {
      setErr(e?.message || 'Failed to load threat intel');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(false); }, []);

  const enriched = useMemo(() => {
    const invRows = inventory?.rows || [];
    return (items || []).map(v => {
      const rel = computeKevRelevance({ vuln: v, inventoryRows: invRows, statusesByControlId: statuses });
      return { ...v, relevance: rel };
    });
  }, [items, inventory, statuses]);

  const controlById = useMemo(() => {
    const map = new Map();
    for (const c of (catalog || [])) map.set(c.id, c);
    return map;
  }, [catalog]);

  const now = Date.now();
  const sevenDaysAgo = now - 7 * 86400000;
  const filtered = useMemo(() => {
    const list = [...enriched];
    const withDate = list.map(v => ({ ...v, _t: Date.parse(v.dateAdded || '') || 0 }));
    let out = withDate;
    if (filter === 'relevant') out = withDate.filter(v => v.relevance?.score > 0);
    if (filter === 'new') out = withDate.filter(v => v._t >= sevenDaysAgo);
    return out.sort((a, b) => (b.relevance?.score ?? 0) - (a.relevance?.score ?? 0) || (b._t - a._t));
  }, [enriched, filter]);

  // Mark as "seen" so the home alert can show "new since last view"
  useEffect(() => {
    if (!items?.length) return;
    const cves = items.slice(0, 500).map(v => v.cveID).filter(Boolean);
    setIntel?.({ ...(intel || {}), lastSeenKevCves: cves, lastSeenAt: new Date().toISOString() });
  }, [items]); // eslint-disable-line

  const updatedLabel = fetchedAt ? new Date(fetchedAt).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : '—';

  return (
    <div className="flex flex-col min-h-full">
      <div className="flex items-center gap-3 px-4 pt-12 pb-4 border-b border-slate-800">
        <button
          onClick={onBack}
          className="w-9 h-9 rounded-xl bg-slate-800 flex items-center justify-center text-slate-400 hover:text-white shrink-0"
        >
          <ChevronLeft size={18} />
        </button>
        <div className="flex-1 min-w-0">
          <p className="text-xs text-slate-500 uppercase tracking-wider">Threat Intelligence</p>
          <h1 className="text-white font-bold text-base truncate">Known Exploited Vulnerabilities</h1>
          <p className="text-[10px] text-slate-600 mt-0.5">Updated: {updatedLabel}</p>
        </div>
        <button
          disabled={loading}
          onClick={() => load(true)}
          className="w-9 h-9 rounded-xl bg-slate-800 flex items-center justify-center text-slate-400 hover:text-white disabled:opacity-40 shrink-0"
          title="Refresh"
        >
          <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-5 py-5 space-y-4">
        {/* Filters */}
        <div className="flex gap-2">
          {[
            { id: 'relevant', label: 'Relevant' },
            { id: 'new', label: 'New (7d)' },
            { id: 'all', label: 'All' },
          ].map(x => (
            <button
              key={x.id}
              onClick={() => setFilter(x.id)}
              className={`px-3 py-2 rounded-xl text-xs font-semibold border transition-colors ${
                filter === x.id
                  ? 'bg-indigo-600/15 border-indigo-500/25 text-indigo-300'
                  : 'bg-slate-900 border-slate-800 text-slate-400 hover:border-slate-700'
              }`}
            >
              {x.label}
            </button>
          ))}
        </div>

        {err && (
          <div className="rounded-xl bg-red-500/10 border border-red-500/25 p-3 flex items-start gap-2">
            <AlertTriangle size={14} className="text-red-400 mt-0.5 shrink-0" />
            <p className="text-xs text-red-300">{err}</p>
          </div>
        )}

        {/* Items */}
        {filtered.slice(0, 80).map(v => {
          const rel = v.relevance || {};
          const isRelevant = (rel.score || 0) > 0;
          const controls = rel.impactedControls || [];
          const missing = rel.missingControls || [];
          const cmmc = Array.from(new Set(
            controls.flatMap(id => (controlById.get(id)?.framework_mappings?.cmmc_2 || []))
          ));

          return (
            <div key={v.cveID} className="rounded-2xl bg-slate-900 border border-slate-800 p-4 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-white font-bold text-sm">{v.cveID}</p>
                  <p className="text-xs text-slate-400 mt-0.5 truncate">{v.vendorProject} · {v.product}</p>
                </div>
                <span className={`text-[10px] px-2 py-0.5 rounded-full font-semibold ${sevBadge(v.knownRansomwareCampaignUse)}`}>
                  {String(v.knownRansomwareCampaignUse || 'Unknown').toUpperCase()}
                </span>
              </div>

              {v.shortDescription && (
                <p className="text-xs text-slate-300 leading-relaxed">{v.shortDescription}</p>
              )}

              <div className="flex flex-wrap gap-1.5 pt-1">
                {isRelevant && (
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-600/15 text-indigo-300 font-semibold">
                    Relevant to your environment
                  </span>
                )}
                {v.dateAdded && (
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-400">
                    Added {v.dateAdded}
                  </span>
                )}
                {v.dueDate && (
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-400">
                    Due {v.dueDate}
                  </span>
                )}
              </div>

              {/* Controls impact */}
              <div className="pt-2 border-t border-slate-800">
                <p className="text-[10px] text-slate-500 uppercase tracking-wider font-medium mb-1.5 flex items-center gap-1">
                  <Shield size={10} className="text-slate-500" /> Controls impacted
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {controls.map(id => (
                    <span key={id} className={`text-[10px] px-2 py-0.5 rounded-full ${
                      missing.includes(id) ? 'bg-red-500/10 text-red-300 border border-red-500/20' : 'bg-slate-800 text-slate-400'
                    }`}>
                      {id}
                    </span>
                  ))}
                </div>
                {missing.length > 0 && (
                  <p className="text-[10px] text-slate-500 mt-2">
                    Flagged because you have gaps in {missing.join(', ')}.
                  </p>
                )}
              </div>

              {cmmc.length > 0 && (
                <div className="pt-2 border-t border-slate-800">
                  <p className="text-[10px] text-slate-500 uppercase tracking-wider font-medium mb-1.5">
                    CMMC 2.0 (L2) practices impacted
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {cmmc.slice(0, 10).map(p => (
                      <span key={p} className="text-[10px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-400">
                        {p}
                      </span>
                    ))}
                    {cmmc.length > 10 && (
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-500">
                        +{cmmc.length - 10} more
                      </span>
                    )}
                  </div>
                </div>
              )}

              {v.requiredAction && (
                <div className="rounded-xl bg-slate-800/40 border border-slate-700/50 p-3">
                  <p className="text-[10px] text-slate-500 uppercase tracking-wider font-medium mb-1">Recommended action</p>
                  <p className="text-xs text-slate-300 leading-relaxed">{v.requiredAction}</p>
                </div>
              )}

              <div className="flex items-center justify-end pt-1">
                <button
                  onClick={() => openUrl(`https://nvd.nist.gov/vuln/detail/${v.cveID}`)}
                  className="text-xs text-indigo-400 hover:text-indigo-300 flex items-center gap-1"
                >
                  View CVE <ExternalLink size={12} />
                </button>
              </div>
            </div>
          );
        })}

        {filtered.length === 0 && !loading && (
          <div className="rounded-2xl bg-slate-900 border border-slate-800 p-5 text-center">
            <p className="text-sm text-slate-300 font-semibold">No items in this view.</p>
            <p className="text-xs text-slate-500 mt-1">
              Try “All” or upload a BOM so relevance matching can work.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

