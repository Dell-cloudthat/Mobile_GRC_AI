import { PROVIDERS } from '../../data/thirdPartyProviders';

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function bestProviderMatch({ vendor, product }) {
  const v = norm(vendor);
  const p = norm(product);
  if (!v && !p) return null;

  const scored = PROVIDERS.map(pr => {
    const n = norm(pr.name);
    const prod = norm(pr.product || '');
    let score = 0;
    if (v && (n.includes(v) || v.includes(n))) score += 3;
    if (p && (prod.includes(p) || p.includes(prod))) score += 2;
    if (v && p && (norm(`${pr.name} ${pr.product || ''}`).includes(`${v} ${p}`))) score += 2;
    return { pr, score };
  }).sort((a, b) => b.score - a.score);

  return scored[0]?.score >= 3 ? scored[0].pr : null;
}

export function parseBomCsv(text) {
  // Lazy-load papaparse so the initial mobile bundle stays small.
  // Vite will code-split this into a separate chunk.
  // eslint-disable-next-line no-undef
  const Papa = globalThis.__securityos_papaparse;
  if (!Papa) {
    throw new Error('CSV parser not initialized');
  }

  const parsed = Papa.parse(text, {
    header: true,
    skipEmptyLines: true,
    dynamicTyping: false,
  });

  const rows = (parsed.data || []).map((r, idx) => {
    const vendor = r.vendor || r.Vendor || r.VENDOR || r.company || r.Company || '';
    const product = r.product || r.Product || r.PRODUCT || r.tool || r.Tool || '';
    const version = r.version || r.Version || r.VERSION || '';
    const category = r.category || r.Category || r.CATEGORY || '';
    const notes = r.notes || r.Notes || r.NOTES || '';

    const provider = bestProviderMatch({ vendor, product });
    return {
      id: `inv-${idx}-${Date.now().toString(16)}`,
      vendor: String(vendor || '').trim(),
      product: String(product || '').trim(),
      version: String(version || '').trim(),
      category: String(category || '').trim(),
      notes: String(notes || '').trim(),
      matchedProviderId: provider?.id || null,
      matchedProviderName: provider ? `${provider.name}${provider.product ? ` (${provider.product})` : ''}` : null,
      matchedControls: provider?.controls || [],
      matchedIcon: provider?.icon || null,
    };
  }).filter(r => r.vendor || r.product);

  const covered = new Set();
  const byProvider = new Map();
  for (const r of rows) {
    for (const c of (r.matchedControls || [])) covered.add(c);
    if (r.matchedProviderId) {
      const cur = byProvider.get(r.matchedProviderId) || { providerId: r.matchedProviderId, name: r.matchedProviderName, icon: r.matchedIcon, controls: new Set(), items: [] };
      (r.matchedControls || []).forEach(x => cur.controls.add(x));
      cur.items.push(r);
      byProvider.set(r.matchedProviderId, cur);
    }
  }

  const providers = [...byProvider.values()].map(p => ({
    providerId: p.providerId,
    name: p.name,
    icon: p.icon,
    controls: [...p.controls],
    items: p.items,
  }));

  return {
    rows,
    providers,
    coveredControls: [...covered],
    parseErrors: parsed.errors || [],
  };
}

export async function parseBomCsvAsync(text) {
  if (!globalThis.__securityos_papaparse) {
    const mod = await import('papaparse');
    globalThis.__securityos_papaparse = mod.default || mod;
  }
  return parseBomCsv(text);
}

