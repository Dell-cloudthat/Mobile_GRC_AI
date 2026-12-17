import { CONTROLS_CATALOG } from './controls';

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s\-_/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Minimal keyword-to-control mapping for v1 RFP drafts.
 * This is intentionally small and high-signal; expand with feedback.
 */
const RULES = [
  { keywords: ['multi factor', 'mfa', '2fa', 'two factor'], controls: ['CTRL-ID-001'] },
  { keywords: ['admin mfa', 'privileged'], controls: ['CTRL-ID-002'] },
  { keywords: ['inactive', 'dormant account'], controls: ['CTRL-ID-003'] },
  { keywords: ['password manager', 'password policy'], controls: ['CTRL-ID-004'] },
  { keywords: ['ss0', 'single sign-on', 'sso'], controls: ['CTRL-ID-005'] },

  { keywords: ['encryption', 'full disk', 'bitlocker', 'filevault'], controls: ['CTRL-DEV-001'] },
  { keywords: ['patch', 'patching', 'updates', 'vulnerability management'], controls: ['CTRL-DEV-002'] },
  { keywords: ['edr', 'endpoint protection', 'antivirus', 'defender', 'crowdstrike', 'sentinelone'], controls: ['CTRL-DEV-003'] },
  { keywords: ['screen lock', 'timeout', 'auto lock'], controls: ['CTRL-DEV-004'] },
  { keywords: ['asset inventory', 'device inventory'], controls: ['CTRL-DEV-005'] },

  { keywords: ['backup', 'backups', 'ransomware recovery'], controls: ['CTRL-DATA-003'] },
  { keywords: ['restore test', 'backup test', 'disaster recovery test'], controls: ['CTRL-DATA-004'] },
  { keywords: ['data retention', 'retention'], controls: ['CTRL-DATA-005'] },

  { keywords: ['logging', 'audit log', 'siem', 'sentinel', 'splunk'], controls: ['CTRL-NET-002'] },
  { keywords: ['admin access', 'least privilege', 'privileged access'], controls: ['CTRL-NET-004'] },
  { keywords: ['network segmentation', 'firewall'], controls: ['CTRL-NET-005'] },

  { keywords: ['security policy'], controls: ['CTRL-ORG-001'] },
  { keywords: ['incident response', 'ir plan', 'breach response'], controls: ['CTRL-ORG-002'] },
  { keywords: ['training', 'awareness', 'phishing training'], controls: ['CTRL-ORG-003'] },
  { keywords: ['vendor', 'third party', 'supplier'], controls: ['CTRL-ORG-004'] },
  { keywords: ['risk assessment', 'risk register'], controls: ['CTRL-ORG-005'] },
];

export function mapRfpQuestionToControls(questionText) {
  const q = norm(questionText);
  const controls = new Set();
  for (const rule of RULES) {
    if (rule.keywords.some(k => q.includes(norm(k)))) {
      rule.controls.forEach(c => controls.add(c));
    }
  }
  return [...controls];
}

export function guessQuestionListFromText(text) {
  const raw = String(text || '');
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

  // Prefer explicit question marks
  const qmark = lines.filter(l => l.includes('?') && l.length >= 12 && l.length <= 240);
  if (qmark.length >= 3) return qmark.slice(0, 80);

  // Fall back to numbered / bulleted items
  const bullets = lines
    .filter(l => /^(\d+[\).\s]|[-*•]\s)/.test(l) && l.length >= 12 && l.length <= 240)
    .map(l => l.replace(/^(\d+[\).\s]|[-*•]\s)+/, '').trim());

  if (bullets.length) return bullets.slice(0, 80);

  // Last resort: take first N lines
  return lines.slice(0, 40);
}

export function buildRfpDraft({ questions, statusesByControlId }) {
  const byId = Object.fromEntries((CONTROLS_CATALOG || []).map(c => [c.id, c]));
  const rows = questions.map((q, idx) => {
    const controls = mapRfpQuestionToControls(q);
    const statusSet = controls.map(c => statusesByControlId?.[c]?.status).filter(Boolean);
    const hasFail = statusSet.includes('fail');
    const hasUnknown = statusSet.includes('unknown') || statusSet.length === 0;
    const hasPassAll = controls.length > 0 && statusSet.length === controls.length && statusSet.every(s => s === 'pass');

    const answer = hasPassAll
      ? 'Yes — implemented and verified.'
      : hasFail
        ? 'In progress — planned remediation is in the SecurityOS roadmap.'
        : hasUnknown
          ? 'Partially — evidence is not fully verified yet.'
          : 'In progress.';

    const mapped = controls.map(id => `${id}${byId[id]?.short_name ? ` (${byId[id].short_name})` : ''}`);

    return {
      index: idx + 1,
      question: q,
      controls,
      mapped,
      answer,
      evidence_note: controls.length ? 'Evidence available in SecurityOS control report and attestations.' : 'Needs manual review / mapping.',
    };
  });

  return rows;
}

