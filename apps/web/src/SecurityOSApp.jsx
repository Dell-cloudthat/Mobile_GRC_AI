import { useState, useEffect, createContext, useContext, useCallback, useMemo } from 'react';
import OnboardingView from './views/securityos/OnboardingView';
import AnalysisView from './views/securityos/AnalysisView';
import SecurityProfileView from './views/securityos/SecurityProfileView';
import FixRoadmapView from './views/securityos/FixRoadmapView';
import ReportView from './views/securityos/ReportView';
import FixView from './views/securityos/FixView';
import AttestView from './views/securityos/AttestView';
import RiskView from './views/securityos/RiskView';
import CopilotView from './views/securityos/CopilotView';
import AdvisorView from './views/securityos/AdvisorView';
import GlobalView from './views/securityos/GlobalView';
import SettingsView from './views/securityos/SettingsView';
import ThreatIntelView from './views/securityos/ThreatIntelView';
import { calculateScore, buildDemoStatuses } from './data/scoring';
import { loadCatalog } from './data/controls';
import { Shield, Map, Bot, Settings, Wand2, Radar } from 'lucide-react';
import { patchStatus } from './lib/securityosApi';

// ── App Context ───────────────────────────────────────────────────────────────
export const AppContext = createContext(null);
export const useApp = () => useContext(AppContext);

const STORAGE_KEY_V2 = 'securityos_v2';
const STORAGE_KEY_V3 = 'securityos_v3';
const BACKEND_KEY_V1 = 'securityos_backend_v1';

function loadState() {
  try {
    const rawV3 = localStorage.getItem(STORAGE_KEY_V3);
    if (rawV3) return JSON.parse(rawV3);

    const rawV2 = localStorage.getItem(STORAGE_KEY_V2);
    if (!rawV2) return null;
    const v2 = JSON.parse(rawV2);
    if (!v2) return null;

    // v2 → v3 migration (single-tenant → multi-tenant)
    const tenantId = 'tenant-1';
    const migrated = {
      activeTenantId: tenantId,
      tenants: [{
        id: tenantId,
        name: v2?.profile?.businessName || 'Tenant 1',
        profile: v2?.profile ?? null,
        statuses: v2?.statuses ?? null,
      }],
    };
    try { localStorage.setItem(STORAGE_KEY_V3, JSON.stringify(migrated)); } catch {}
    return migrated;
  } catch { return null; }
}

function saveState(state) {
  try { localStorage.setItem(STORAGE_KEY_V3, JSON.stringify(state)); } catch {}
}

function loadBackend() {
  try {
    const raw = localStorage.getItem(BACKEND_KEY_V1);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function saveBackend(state) {
  try {
    if (!state) localStorage.removeItem(BACKEND_KEY_V1);
    else localStorage.setItem(BACKEND_KEY_V1, JSON.stringify(state));
  } catch {}
}

const DEFAULT_PROFILE = {
  businessName: '', industry: '', employeeCount: '',
  emailProvider: '', cloudProviders: [], sensitiveData: [],
};

function makeId(prefix = 'tenant') {
  try {
    // eslint-disable-next-line no-undef
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return `${prefix}-${crypto.randomUUID()}`;
  } catch {}
  return `${prefix}-${Math.random().toString(16).slice(2)}-${Date.now().toString(16)}`;
}

function normalizeTenant(t) {
  const profile = t?.profile ?? DEFAULT_PROFILE;
  const statuses = t?.statuses ?? buildDemoStatuses();
  const name = t?.name ?? profile.businessName ?? 'Tenant';
  const attestations = t?.attestations ?? [];
  const assignments = t?.assignments ?? {};
  const auditEvents = t?.auditEvents ?? [];
  const inventory = t?.inventory ?? null; // { rows, providers, coveredControls, filename, uploadedAt }
  const intel = t?.intel ?? { lastSeenKevCves: [] };
  return { id: t?.id ?? makeId('tenant'), name, profile, statuses, attestations, assignments, auditEvents, inventory, intel };
}

// ── Bottom Nav ────────────────────────────────────────────────────────────────
const NAV = [
  { id: 'advisor',  label: 'Advisor',  icon: Wand2 },
  { id: 'intel',    label: 'Intel',    icon: Radar },
  { id: 'profile',  label: 'Profile',  icon: Shield },
  { id: 'roadmap',  label: 'Roadmap',  icon: Map },
  { id: 'copilot',  label: 'Copilot',  icon: Bot },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export default function SecurityOSApp() {
  const saved = loadState();
  const catalog = loadCatalog();
  const [backend, setBackend] = useState(() => loadBackend());

  const [tenants, setTenants] = useState(() => {
    const initial = saved?.tenants?.length ? saved.tenants.map(normalizeTenant) : null;
    if (initial) return initial;
    return [{
      id: 'tenant-1',
      name: 'Tenant 1',
      profile: DEFAULT_PROFILE,
      statuses: buildDemoStatuses(),
    }];
  });
  const [activeTenantId, setActiveTenantId] = useState(() => saved?.activeTenantId ?? tenants?.[0]?.id ?? 'tenant-1');
  const [view, setView] = useState('advisor');
  const [fixControlId, setFixControlId] = useState(null);
  const [attestControlId, setAttestControlId] = useState(null);
  const [phase, setPhase] = useState(saved ? 'app' : 'onboarding');
  const [riskOpen, setRiskOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [activeFramework, setActiveFramework] = useState('all');
  const [copilotInitialPrompt, setCopilotInitialPrompt] = useState(null);

  // Ensure active tenant id always points to an existing tenant.
  useEffect(() => {
    if (!tenants.length) return;
    if (tenants.some(t => t.id === activeTenantId)) return;
    setActiveTenantId(tenants[0].id);
  }, [tenants, activeTenantId]);

  const activeTenant = useMemo(() => {
    if (!tenants.length) return null;
    return tenants.find(t => t.id === activeTenantId) ?? tenants[0];
  }, [tenants, activeTenantId]);

  const profile = activeTenant?.profile ?? DEFAULT_PROFILE;
  const statuses = activeTenant?.statuses ?? {};
  const attestations = activeTenant?.attestations ?? [];
  const assignments = activeTenant?.assignments ?? {};
  const auditEvents = activeTenant?.auditEvents ?? [];
  const inventory = activeTenant?.inventory ?? null;
  const intel = activeTenant?.intel ?? { lastSeenKevCves: [] };

  const scoring = calculateScore(statuses, profile, catalog);

  useEffect(() => {
    saveState({ tenants, activeTenantId });
  }, [tenants, activeTenantId]);

  useEffect(() => {
    saveBackend(backend);
  }, [backend]);

  const updateStatus = useCallback((controlId, status, notes = null, evidenceSource = 'manual') => {
    setTenants(prev => prev.map(t => {
      if (t.id !== activeTenantId) return t;
      const prevEntry = (t.statuses ?? {})[controlId] ?? {};
      const actorName = (t.profile?.ownerName || t.profile?.businessName || 'Account Owner');
      const actorEmail = t.profile?.ownerEmail || '';
      const nowIso = new Date().toISOString();
      const nextStatuses = {
        ...(t.statuses ?? {}),
        [controlId]: {
          ...prevEntry,
          status,
          notes,
          evidence_source: evidenceSource,
          last_checked: nowIso,
          verified_by_name: actorName,
          verified_by_email: actorEmail,
        },
      };
      const nextEvents = [
        ...(t.auditEvents ?? []),
        {
          id: `evt-${Math.random().toString(16).slice(2)}-${Date.now().toString(16)}`,
          type: 'control.status.update',
          at: nowIso,
          actor: { name: actorName, email: actorEmail },
          controlId,
          from: prevEntry?.status ?? null,
          to: status,
          evidence_source: evidenceSource,
          notes,
        },
      ];
      return { ...t, statuses: nextStatuses, auditEvents: nextEvents };
    }));

    if (backend?.token && backend?.orgId) {
      patchStatus({
        apiUrl: backend.apiUrl,
        token: backend.token,
        orgId: backend.orgId,
        controlId,
        status,
        notes,
      }).catch(() => {
        // best-effort sync; user can re-sync from Settings
      });
    }
  }, [activeTenantId, backend]);

  const setProfile = useCallback((updater) => {
    setTenants(prev => prev.map(t => {
      if (t.id !== activeTenantId) return t;
      const nextProfile = typeof updater === 'function' ? updater(t.profile ?? DEFAULT_PROFILE) : updater;
      return { ...t, profile: nextProfile ?? DEFAULT_PROFILE, name: nextProfile?.businessName || t.name };
    }));
  }, [activeTenantId]);

  function completeOnboarding() {
    setPhase('analysis');
  }

  function completeAnalysis() {
    setPhase('app');
  }

  function openFix(controlId) {
    setFixControlId(controlId);
  }

  function openCopilotWithPrompt(prompt) {
    setCopilotInitialPrompt(prompt);
    setView('copilot');
    setFixControlId(null);
  }

  function clearCopilotPrompt() {
    setCopilotInitialPrompt(null);
  }

  function openFixForTenant(tenantId, controlId) {
    setActiveTenantId(tenantId);
    setFixControlId(controlId);
  }

  function closeFix() {
    setFixControlId(null);
  }

  function openAttest(controlId = null) {
    setAttestControlId(controlId || '__any__');
    setFixControlId(null);
  }

  function closeAttest() {
    setAttestControlId(null);
  }

  const addAttestation = useCallback((attestation) => {
    setTenants(prev => prev.map(t => {
      if (t.id !== activeTenantId) return t;
      const actorName = (t.profile?.ownerName || t.profile?.businessName || 'Account Owner');
      const actorEmail = t.profile?.ownerEmail || '';
      const nowIso = new Date().toISOString();
      const normalized = {
        ...attestation,
        attesterName: attestation?.attesterName || actorName,
        attesterEmail: attestation?.attesterEmail || actorEmail,
        attestedAt: attestation?.attestedAt || nowIso,
        createdAt: attestation?.createdAt || nowIso,
      };
      const nextEvents = [
        ...(t.auditEvents ?? []),
        {
          id: `evt-${Math.random().toString(16).slice(2)}-${Date.now().toString(16)}`,
          type: 'attestation.create',
          at: normalized.attestedAt,
          actor: { name: normalized.attesterName, email: normalized.attesterEmail },
          attestationId: normalized.id,
          providerName: normalized.providerName,
          controlIds: normalized.controlIds || [],
          expiresAt: normalized.expiresAt,
          status: normalized.status,
        },
      ];
      return { ...t, attestations: [...(t.attestations ?? []), normalized], auditEvents: nextEvents };
    }));
  }, [activeTenantId]);

  const setAssignment = useCallback((controlId, data) => {
    setTenants(prev => prev.map(t => {
      if (t.id !== activeTenantId) return t;
      const nextAssignments = data
        ? { ...(t.assignments ?? {}), [controlId]: data }
        : Object.fromEntries(Object.entries(t.assignments ?? {}).filter(([k]) => k !== controlId));
      return { ...t, assignments: nextAssignments };
    }));
  }, [activeTenantId]);

  function openRisk() {
    setRiskOpen(true);
  }

  function closeRisk() {
    setRiskOpen(false);
  }

  function openReport() {
    setReportOpen(true);
  }

  function closeReport() {
    setReportOpen(false);
  }

  const addTenant = useCallback((name = 'New Tenant', seed = 'demo') => {
    const id = makeId('tenant');
    const profile = { ...DEFAULT_PROFILE, businessName: name };
    const statuses = seed === 'empty' ? {} : buildDemoStatuses();
    setTenants(prev => [...prev, { id, name, profile, statuses }]);
    setActiveTenantId(id);
    setView('global');
  }, []);

  const removeTenant = useCallback((tenantId) => {
    setTenants(prev => {
      if (prev.length <= 1) return prev; // always keep at least one tenant
      const next = prev.filter(t => t.id !== tenantId);
      if (tenantId === activeTenantId) setActiveTenantId(next[0]?.id ?? prev[0]?.id);
      return next.length ? next : prev;
    });
  }, [activeTenantId]);

  const renameTenant = useCallback((tenantId, name) => {
    setTenants(prev => prev.map(t => (t.id === tenantId ? { ...t, name, profile: { ...(t.profile ?? DEFAULT_PROFILE), businessName: name } } : t)));
  }, []);

  const switchTenant = useCallback((tenantId) => {
    setActiveTenantId(tenantId);
  }, []);

  const ctx = {
    // Active tenant data (backwards-compatible with existing views)
    profile,
    setProfile,
    statuses,
    updateStatus,
    scoring,
    catalog,
    openFix,
    openFixForTenant,
    openRisk,
    openCopilotWithPrompt,
    clearCopilotPrompt,

    // Attestation APIs
    attestations,
    openAttest,
    closeAttest,
    addAttestation,

    // Assignment APIs
    assignments,
    setAssignment,

    // Audit / verification history (demo + reporting)
    auditEvents,

    // BOM/SBOM inventory (for matching + threat intel relevance)
    inventory,
    setInventory: (inv) => setTenants(prev => prev.map(t => (t.id === activeTenantId ? { ...t, inventory: inv } : t))),

    // Threat intel per-tenant prefs
    intel,
    setIntel: (next) => setTenants(prev => prev.map(t => (t.id === activeTenantId ? { ...t, intel: next } : t))),

    // Report
    openReport,
    closeReport,

    // Framework filtering
    activeFramework,
    setFramework: setActiveFramework,

    // Copilot deep-link
    copilotInitialPrompt,

    // Multi-tenant APIs
    tenants,
    activeTenantId,
    switchTenant,
    addTenant,
    removeTenant,
    renameTenant,
    setView,
    view,

    // Backend sync
    backend,
    setBackend,
  };

  // ── Render phases ──────────────────────────────────────────────────────────
  if (phase === 'onboarding') {
    return (
      <OnboardingView
        profile={profile}
        setProfile={setProfile}
        onComplete={completeOnboarding}
      />
    );
  }

  if (phase === 'analysis') {
    return <AnalysisView profile={profile} onComplete={completeAnalysis} />;
  }

  // ── Main App ───────────────────────────────────────────────────────────────
  return (
    <AppContext.Provider value={ctx}>
      <div className="flex flex-col h-screen bg-slate-950 text-white overflow-hidden max-w-lg mx-auto">
        {/* Main content */}
        <main className="flex-1 overflow-y-auto">
          {reportOpen ? (
            <ReportView onBack={closeReport} />
          ) : attestControlId ? (
            <AttestView
              preSelectedControlIds={attestControlId !== '__any__' ? [attestControlId] : []}
              onBack={closeAttest}
            />
          ) : fixControlId ? (
            <FixView controlId={fixControlId} onBack={closeFix} />
          ) : riskOpen ? (
            <RiskView onBack={closeRisk} />
          ) : (
            <>
              {view === 'profile'  && <SecurityProfileView />}
              {view === 'roadmap'  && <FixRoadmapView />}
              {view === 'copilot'  && <CopilotView />}
              {view === 'global'   && <GlobalView />}
              {view === 'advisor'  && <AdvisorView />}
              {view === 'intel'    && <ThreatIntelView onBack={() => setView('advisor')} />}
              {view === 'settings' && <SettingsView />}
            </>
          )}
        </main>

        {/* Bottom nav — always visible */}
        {!fixControlId && !attestControlId && !riskOpen && !reportOpen && (
          <nav className="flex border-t border-slate-800 bg-slate-900 shrink-0">
            {NAV.map(({ id, label, icon: Icon }) => {
              const active = view === id;
              return (
                <button
                  key={id}
                  onClick={() => setView(id)}
                  className={`flex-1 flex flex-col items-center py-3 gap-0.5 transition-colors ${
                    active ? 'text-indigo-400' : 'text-slate-500 hover:text-slate-300'
                  }`}
                >
                  <Icon size={20} />
                  <span className="text-[10px] font-medium">{label}</span>
                </button>
              );
            })}
          </nav>
        )}
      </div>
    </AppContext.Provider>
  );
}

// ── Score Ring SVG ────────────────────────────────────────────────────────────
export function ScoreRing({ score, size = 80, strokeWidth = 6 }) {
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const progress = circumference - (score / 100) * circumference;
  const color = score >= 90 ? '#22c55e' : score >= 75 ? '#6366f1' : score >= 60 ? '#f59e0b' : score >= 40 ? '#f97316' : '#ef4444';

  return (
    <svg width={size} height={size} className="rotate-[-90deg]">
      <circle cx={size/2} cy={size/2} r={radius} fill="none" stroke="#1e293b" strokeWidth={strokeWidth} />
      <circle cx={size/2} cy={size/2} r={radius} fill="none" stroke={color} strokeWidth={strokeWidth}
        strokeDasharray={circumference} strokeDashoffset={progress} strokeLinecap="round"
        style={{ transition: 'stroke-dashoffset 1s ease' }} />
    </svg>
  );
}
