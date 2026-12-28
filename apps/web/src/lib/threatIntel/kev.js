const KEV_URL = 'https://raw.githubusercontent.com/cisagov/kev-data/main/known_exploited_vulnerabilities.json';
const STORAGE_KEY = 'securityos_threat_intel_kev_v1';

function safeJsonParse(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function matchKevToInventory(vuln, inventoryRows = []) {
  const vVendor = norm(vuln.vendorProject);
  const vProduct = norm(vuln.product);
  const vName = norm(vuln.vulnerabilityName);

  for (const row of (inventoryRows || [])) {
    const vendor = norm(row.vendor);
    const product = norm(row.product);
    if (!vendor && !product) continue;

    // vendor match
    if (vendor && vVendor && (vVendor.includes(vendor) || vendor.includes(vVendor))) {
      if (!product) return true;
      if (vProduct && (vProduct.includes(product) || product.includes(vProduct))) return true;
      if (vName && product && vName.includes(product)) return true;
    }

    // product-only match (weak, but helpful for small BOMs)
    if (product && vProduct && (vProduct.includes(product) || product.includes(vProduct))) return true;
    if (product && vName && vName.includes(product)) return true;
  }
  return false;
}

export function deriveControlsImpactedByKev(_vuln) {
  // v1: keep this high-level and deterministic.
  // KEV implies patch hygiene + IR readiness at minimum.
  return [
    'CTRL-DEV-002', // Patch management / currency
    'CTRL-NET-002', // Logging / audit trail
    'CTRL-ORG-002', // Incident response
  ];
}

export function computeKevRelevance({ vuln, inventoryRows, statusesByControlId }) {
  const inventoryMatch = matchKevToInventory(vuln, inventoryRows);
  const impactedControls = deriveControlsImpactedByKev(vuln);

  const missingControls = impactedControls.filter(id => {
    const st = statusesByControlId?.[id]?.status;
    return st === 'fail' || st === 'unknown' || !st;
  });

  const score = (inventoryMatch ? 3 : 0) + (missingControls.length ? 1 : 0);

  return {
    inventoryMatch,
    impactedControls,
    missingControls,
    score,
  };
}

export function normalizeKevCatalog(json) {
  const list = json?.vulnerabilities || [];
  return list.map(v => ({
    cveID: v.cveID,
    vendorProject: v.vendorProject,
    product: v.product,
    vulnerabilityName: v.vulnerabilityName,
    dateAdded: v.dateAdded,
    shortDescription: v.shortDescription,
    requiredAction: v.requiredAction,
    dueDate: v.dueDate,
    knownRansomwareCampaignUse: v.knownRansomwareCampaignUse,
    notes: v.notes,
  })).filter(v => v.cveID);
}

export async function fetchKev({ force = false } = {}) {
  const now = Date.now();
  const cached = safeJsonParse(localStorage.getItem(STORAGE_KEY));

  // Cache for 30 minutes
  if (!force && cached?.fetchedAt && (now - cached.fetchedAt) < 30 * 60 * 1000 && Array.isArray(cached.items)) {
    return { items: cached.items, fetchedAt: cached.fetchedAt, source: 'cache' };
  }

  const res = await fetch(KEV_URL, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Threat intel fetch failed (${res.status})`);
  const json = await res.json();
  const items = normalizeKevCatalog(json);

  const payload = { fetchedAt: now, items };
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(payload)); } catch {}

  return { items, fetchedAt: now, source: 'network' };
}

