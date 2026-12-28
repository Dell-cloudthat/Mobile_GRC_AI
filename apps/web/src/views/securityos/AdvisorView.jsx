import { useEffect, useMemo, useState } from 'react';
import { useApp } from '../../SecurityOSApp';
import { CONTROLS_CATALOG, STATUS } from '../../data/controls';
import { parseBomCsvAsync } from '../../lib/importers/bomCsv';
import { extractTextFromFile } from '../../lib/importers/rfpExtract';
import { buildRfpDraft, guessQuestionListFromText } from '../../data/rfpMapping';
import { FileUp, Shield, FileText, Download, Radar, AlertTriangle, ChevronRight } from 'lucide-react';
import { fetchKev, computeKevRelevance } from '../../lib/threatIntel/kev';

function Section({ title, icon: Icon, children }) {
  return (
    <div className="rounded-2xl bg-slate-900 border border-slate-800 overflow-hidden">
      <div className="px-5 py-4 border-b border-slate-800 flex items-center gap-2">
        {Icon && <Icon size={16} className="text-indigo-400" />}
        <h2 className="text-white font-bold text-sm">{title}</h2>
      </div>
      <div className="px-5 py-5">{children}</div>
    </div>
  );
}

function downloadText(filename, text) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export default function AdvisorView({ onBack }) {
  const { statuses, profile, setProfile, setInventory, inventory, setView, intel } = useApp();

  const [bomState, setBomState] = useState(null);
  const [rfpState, setRfpState] = useState(null);
  const [loadingRfp, setLoadingRfp] = useState(false);
  const [error, setError] = useState(null);
  const [kev, setKev] = useState({ items: [], fetchedAt: null, err: null });

  const coveredControls = useMemo(() => new Set(bomState?.coveredControls || []), [bomState]);

  const coverageSummary = useMemo(() => {
    const covered = [];
    const gaps = [];
    const unknown = [];
    for (const c of CONTROLS_CATALOG) {
      const st = statuses?.[c.id]?.status || STATUS.UNKNOWN;
      const isCovered = coveredControls.has(c.id);
      const row = { id: c.id, short: c.short_name, status: st, covered: isCovered };
      if (isCovered) covered.push(row);
      else if (st === STATUS.FAIL) gaps.push(row);
      else if (st === STATUS.UNKNOWN) unknown.push(row);
    }
    return { covered, gaps, unknown };
  }, [statuses, coveredControls]);

  const rfpDraft = useMemo(() => {
    if (!rfpState?.questions?.length) return null;
    return buildRfpDraft({ questions: rfpState.questions, statusesByControlId: statuses || {} });
  }, [rfpState, statuses]);

  // Threat intel (KEV) — lightweight, cached in localStorage by fetchKev()
  useEffect(() => {
    let alive = true;
    fetchKev()
      .then(res => { if (alive) setKev({ items: res.items || [], fetchedAt: res.fetchedAt, err: null }); })
      .catch(e => { if (alive) setKev({ items: [], fetchedAt: null, err: e?.message || 'Failed to load threat intel' }); });
    return () => { alive = false; };
  }, []);

  const intelSummary = useMemo(() => {
    const invRows = inventory?.rows || bomState?.rows || [];
    const items = kev.items || [];
    const enriched = items.map(v => ({ v, rel: computeKevRelevance({ vuln: v, inventoryRows: invRows, statusesByControlId: statuses || {} }) }));
    const relevant = enriched.filter(x => (x.rel?.score || 0) > 0);
    const new7d = enriched.filter(x => {
      const t = Date.parse(x.v.dateAdded || '');
      return Number.isFinite(t) && t >= (Date.now() - 7 * 86400000);
    });
    const relevantNew = relevant.filter(x => {
      const t = Date.parse(x.v.dateAdded || '');
      return Number.isFinite(t) && t >= (Date.now() - 7 * 86400000);
    });
    const seen = new Set(intel?.lastSeenKevCves || []);
    const unseenRelevant = relevant.filter(x => !seen.has(x.v.cveID));
    return {
      total: items.length,
      relevant: relevant.length,
      relevantNew: relevantNew.length,
      unseenRelevant: unseenRelevant.length,
      sample: relevant.slice(0, 2).map(x => x.v),
      error: kev.err,
    };
  }, [kev, inventory, bomState, statuses, intel]);

  function update(key, value) {
    setProfile((p) => ({ ...p, [key]: value }));
  }

  async function handleBomFile(file) {
    setError(null);
    if (!file) return;
    const text = await file.text();
    const parsed = await parseBomCsvAsync(text);
    setBomState({
      ...parsed,
      filename: file.name,
      uploadedAt: new Date().toISOString(),
    });
    setInventory?.({ ...parsed, filename: file.name, uploadedAt: new Date().toISOString() });
  }

  async function handleRfpFile(file) {
    setError(null);
    if (!file) return;
    setLoadingRfp(true);
    try {
      const text = await extractTextFromFile(file);
      const questions = guessQuestionListFromText(text);
      setRfpState({
        filename: file.name,
        uploadedAt: new Date().toISOString(),
        text,
        questions,
      });
    } catch (e) {
      setError(e?.message || 'Failed to extract RFP text');
    } finally {
      setLoadingRfp(false);
    }
  }

  async function loadSampleBom() {
    setError(null);
    const sample = [
      'vendor,product,version,category,notes',
      'Microsoft,Defender for Business,,edr,Endpoint protection',
      'Okta,Identity Cloud,,iam,SSO + MFA',
      'Veeam,Backup & Replication,,backup,Backups',
      'Splunk,Enterprise Security,,siem,Central logging',
      'Cisco,Duo MFA,,iam,MFA',
      'CrowdStrike,Falcon,,edr,EDR',
    ].join('\n');
    const parsed = await parseBomCsvAsync(sample);
    setBomState({ ...parsed, filename: 'sample-bom.csv', uploadedAt: new Date().toISOString() });
    setInventory?.({ ...parsed, filename: 'sample-bom.csv', uploadedAt: new Date().toISOString() });
  }

  function loadSampleRfp() {
    setError(null);
    const text = [
      'Security Questionnaire / RFP',
      '',
      '1) Do you enforce Multi-Factor Authentication (MFA) for all users and administrators?',
      '2) Do you maintain endpoint protection / EDR on all devices?',
      '3) Are backups configured and tested with regular restore tests?',
      '4) Do you have an incident response plan and evidence of annual review?',
      '5) Do you centralize security logging / SIEM and retain logs?',
      '6) Do you encrypt all company laptops and mobile devices?',
    ].join('\n');
    const questions = guessQuestionListFromText(text);
    setRfpState({ filename: 'sample-rfp.txt', uploadedAt: new Date().toISOString(), text, questions });
  }

  function exportRfpMd() {
    if (!rfpDraft) return;
    const org = profile?.businessName || 'Organization';
    const lines = [
      `# SecurityOS RFP Response Draft`,
      ``,
      `Organization: ${org}`,
      `Generated: ${new Date().toISOString()}`,
      ``,
      `## Responses`,
      ...rfpDraft.flatMap(r => ([
        `### ${r.index}. ${r.question}`,
        ``,
        `**Mapped controls:** ${r.mapped.length ? r.mapped.join(', ') : 'Unmapped'}`,
        ``,
        `**Response:** ${r.answer}`,
        ``,
        `**Evidence:** ${r.evidence_note}`,
        ``,
      ])),
    ];
    downloadText(`rfp-response-${Date.now()}.md`, lines.join('\n'));
  }

  return (
    <div className="flex flex-col min-h-full">
      <div className="flex-1 overflow-y-auto px-5 pt-12 pb-5 space-y-5">
        <div>
          <p className="text-xs text-slate-500 uppercase tracking-wider">Virtual Compliance CISO</p>
          <h1 className="text-white font-bold text-xl">Advisor</h1>
          <p className="text-slate-400 text-sm mt-1">
            Upload what you have (BOM/SBOM + RFP) and get a coverage view and a draft response.
          </p>
        </div>

        {/* Threat intel first-page alert */}
        <div className="rounded-2xl bg-slate-900 border border-slate-800 overflow-hidden">
          <button
            onClick={() => setView?.('intel')}
            className="w-full px-5 py-4 flex items-start justify-between gap-3 hover:bg-slate-800/30 transition-colors text-left"
          >
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-2xl bg-indigo-600/15 border border-indigo-500/20 flex items-center justify-center shrink-0">
                <Radar size={18} className="text-indigo-400" />
              </div>
              <div className="min-w-0">
                <p className="text-white font-bold text-sm">Threat Intel Alerts</p>
                {intelSummary.error ? (
                  <p className="text-xs text-red-300 mt-0.5 flex items-center gap-1">
                    <AlertTriangle size={12} /> {intelSummary.error}
                  </p>
                ) : (
                  <p className="text-xs text-slate-400 mt-0.5">
                    {intelSummary.unseenRelevant > 0
                      ? `${intelSummary.unseenRelevant} new relevant exploited vuln${intelSummary.unseenRelevant !== 1 ? 's' : ''} to review`
                      : `${intelSummary.relevant} relevant exploited vuln${intelSummary.relevant !== 1 ? 's' : ''} matched to your environment`}
                  </p>
                )}
                <p className="text-[10px] text-slate-600 mt-1">
                  Source: CISA KEV (exploited in the wild). We flag items based on your BOM + missing controls.
                </p>
              </div>
            </div>
            <ChevronRight size={16} className="text-slate-600 mt-1 shrink-0" />
          </button>
        </div>

        {/* Quick profile fields used for attribution */}
        <Section title="Advisor setup (who is verifying)" icon={Shield}>
          <div className="space-y-3">
            <div>
              <label className="block text-xs text-slate-500 mb-1.5">Owner / verifier name</label>
              <input
                value={profile.ownerName ?? ''}
                onChange={e => update('ownerName', e.target.value)}
                placeholder="e.g. Jane Smith"
                className="w-full bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-500 mb-1.5">Owner / verifier email</label>
              <input
                value={profile.ownerEmail ?? ''}
                onChange={e => update('ownerEmail', e.target.value)}
                placeholder="e.g. jane@company.com"
                className="w-full bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
              />
            </div>
            <p className="text-[10px] text-slate-600">
              This identity is used for “Verified by” attribution in fixes and reports (mobile demo-safe).
            </p>
          </div>
        </Section>

        {/* BOM upload */}
        <Section title="1) Upload BOM/SBOM (CSV)" icon={FileUp}>
          <div className="space-y-3">
            <input
              type="file"
              accept=".csv,text/csv"
              onChange={e => handleBomFile(e.target.files?.[0] || null)}
              className="block w-full text-xs text-slate-300 file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border-0 file:bg-indigo-600 file:text-white file:text-xs file:font-semibold hover:file:bg-indigo-500"
            />
            <button
              type="button"
              onClick={loadSampleBom}
              className="w-full py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition-colors"
            >
              Use sample BOM (demo)
            </button>
            <div className="rounded-xl bg-slate-800/50 border border-slate-700 p-3 text-xs text-slate-400">
              CSV columns supported: <span className="text-slate-200 font-semibold">vendor</span>, <span className="text-slate-200 font-semibold">product</span>, <span className="text-slate-200 font-semibold">version</span> (optional), <span className="text-slate-200 font-semibold">category</span> (optional), <span className="text-slate-200 font-semibold">notes</span> (optional)
            </div>

            {bomState && (
              <div className="space-y-2">
                <p className="text-xs text-slate-300">
                  Loaded <span className="text-white font-semibold">{bomState.rows.length}</span> item(s) from <span className="text-white font-semibold">{bomState.filename}</span>
                </p>
                <div className="grid grid-cols-3 gap-2 text-center">
                  <div className="bg-slate-800 rounded-xl p-2.5">
                    <p className="text-lg font-bold text-white">{bomState.providers.length}</p>
                    <p className="text-[10px] text-slate-500 mt-0.5">Matched tools</p>
                  </div>
                  <div className="bg-slate-800 rounded-xl p-2.5">
                    <p className="text-lg font-bold text-white">{bomState.coveredControls.length}</p>
                    <p className="text-[10px] text-slate-500 mt-0.5">Controls covered</p>
                  </div>
                  <div className="bg-slate-800 rounded-xl p-2.5">
                    <p className="text-lg font-bold text-white">{bomState.parseErrors.length}</p>
                    <p className="text-[10px] text-slate-500 mt-0.5">Parse warnings</p>
                  </div>
                </div>
              </div>
            )}
          </div>
        </Section>

        {/* RFP upload */}
        <Section title="2) Upload RFP (PDF/DOCX)" icon={FileText}>
          <div className="space-y-3">
            <input
              type="file"
              accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              onChange={e => handleRfpFile(e.target.files?.[0] || null)}
              className="block w-full text-xs text-slate-300 file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border-0 file:bg-indigo-600 file:text-white file:text-xs file:font-semibold hover:file:bg-indigo-500"
            />
            <button
              type="button"
              onClick={loadSampleRfp}
              className="w-full py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition-colors"
            >
              Use sample RFP (demo)
            </button>
            {loadingRfp && <p className="text-xs text-slate-400">Extracting text…</p>}
            {rfpState && (
              <div className="rounded-xl bg-slate-800/50 border border-slate-700 p-3">
                <p className="text-xs text-slate-300">
                  Extracted <span className="text-white font-semibold">{(rfpState.text || '').length.toLocaleString()}</span> characters from <span className="text-white font-semibold">{rfpState.filename}</span>
                </p>
                <p className="text-[10px] text-slate-500 mt-1">
                  Detected <span className="text-slate-200 font-semibold">{rfpState.questions.length}</span> question/candidate lines for mapping.
                </p>
              </div>
            )}
            {error && <p className="text-xs text-red-400">{error}</p>}
          </div>
        </Section>

        {/* Outputs */}
        <Section title="3) Outputs (coverage + RFP draft)" icon={Download}>
          <div className="space-y-4">
            {/* Coverage vs need */}
            <div className="rounded-xl bg-slate-900/60 border border-slate-800 p-3">
              <p className="text-xs font-semibold text-white mb-2">Coverage vs need (controls)</p>
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="bg-slate-800 rounded-xl p-2.5">
                  <p className="text-lg font-bold text-white">{coverageSummary.covered.length}</p>
                  <p className="text-[10px] text-slate-500 mt-0.5">Covered by BOM</p>
                </div>
                <div className="bg-slate-800 rounded-xl p-2.5">
                  <p className="text-lg font-bold text-red-400">{coverageSummary.gaps.length}</p>
                  <p className="text-[10px] text-slate-500 mt-0.5">Failing gaps</p>
                </div>
                <div className="bg-slate-800 rounded-xl p-2.5">
                  <p className="text-lg font-bold text-slate-300">{coverageSummary.unknown.length}</p>
                  <p className="text-[10px] text-slate-500 mt-0.5">Unverified</p>
                </div>
              </div>
              <p className="text-[10px] text-slate-600 mt-2">
                This is a first-pass mapping based on your uploaded BOM/SBOM and the built-in provider coverage catalog.
              </p>
            </div>

            {/* RFP response draft */}
            <div className="rounded-xl bg-slate-900/60 border border-slate-800 p-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-semibold text-white">RFP response draft</p>
                <button
                  onClick={exportRfpMd}
                  disabled={!rfpDraft}
                  className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-semibold transition-colors"
                >
                  Download .md
                </button>
              </div>
              {!rfpDraft ? (
                <p className="text-xs text-slate-500 mt-2">Upload an RFP to generate a mapped response draft.</p>
              ) : (
                <div className="space-y-2 mt-3">
                  {rfpDraft.slice(0, 6).map(r => (
                    <div key={r.index} className="rounded-xl bg-slate-800/60 border border-slate-700 p-3">
                      <p className="text-xs text-white font-semibold">{r.index}. {r.question}</p>
                      <p className="text-[10px] text-slate-500 mt-1">
                        Mapped: {r.mapped.length ? r.mapped.join(', ') : 'Unmapped'}
                      </p>
                      <p className="text-xs text-slate-300 mt-2">{r.answer}</p>
                    </div>
                  ))}
                  {rfpDraft.length > 6 && (
                    <p className="text-[10px] text-slate-600 text-center">+{rfpDraft.length - 6} more questions in export</p>
                  )}
                </div>
              )}
            </div>
          </div>
        </Section>
      </div>
    </div>
  );
}

