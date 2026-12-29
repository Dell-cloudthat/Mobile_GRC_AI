const DEFAULT_API_URL = import.meta?.env?.VITE_SECURITYOS_API_URL || 'http://localhost:8001';

async function apiFetch(path, { method = 'GET', token = null, body = null, apiUrl = DEFAULT_API_URL } = {}) {
  const res = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  let data = null;
  try {
    data = await res.json();
  } catch {
    // ignore
  }

  if (!res.ok) {
    const msg = data?.detail || data?.message || `Request failed (${res.status})`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }

  return data;
}

export async function authRegister({ email, password, name = null, orgName = null, apiUrl }) {
  return apiFetch('/api/v1/securityos/auth/register', {
    method: 'POST',
    apiUrl,
    body: { email, password, name, org_name: orgName },
  });
}

export async function authLogin({ email, password, apiUrl }) {
  return apiFetch('/api/v1/securityos/auth/login', { method: 'POST', apiUrl, body: { email, password } });
}

export async function authMe({ token, apiUrl }) {
  return apiFetch('/api/v1/securityos/auth/me', { method: 'GET', apiUrl, token });
}

export async function updateProfile({ token, orgId, profile, apiUrl }) {
  return apiFetch(`/api/v1/securityos/organizations/${orgId}/profile`, { method: 'POST', apiUrl, token, body: profile });
}

export async function bulkUpdateStatuses({ token, orgId, updates, apiUrl }) {
  return apiFetch(`/api/v1/securityos/organizations/${orgId}/statuses/bulk`, { method: 'PUT', apiUrl, token, body: { updates } });
}

export async function patchStatus({ token, orgId, controlId, status, notes = null, apiUrl }) {
  return apiFetch(`/api/v1/securityos/organizations/${orgId}/statuses`, {
    method: 'PATCH',
    apiUrl,
    token,
    body: { control_id: controlId, status, notes },
  });
}

export async function getScore({ token, orgId, apiUrl }) {
  return apiFetch(`/api/v1/securityos/organizations/${orgId}/score`, { method: 'GET', apiUrl, token });
}

// ── Threat Intel ──────────────────────────────────────────────────────────────

export async function listIntelSources({ token, apiUrl }) {
  return apiFetch('/api/v1/securityos/intel/sources', { method: 'GET', apiUrl, token });
}

export async function refreshIntel({ token, apiUrl, sourceKey = 'cisa_kev', force = false }) {
  const qs = new URLSearchParams();
  if (sourceKey) qs.set('source_key', sourceKey);
  if (force) qs.set('force', 'true');
  return apiFetch(`/api/v1/securityos/intel/refresh?${qs.toString()}`, { method: 'POST', apiUrl, token });
}

export async function getIntelFeed({ token, apiUrl, sourceKey = 'cisa_kev', days = 0, limit = 80 }) {
  const qs = new URLSearchParams();
  if (sourceKey) qs.set('source_key', sourceKey);
  if (days) qs.set('days', String(days));
  if (limit) qs.set('limit', String(limit));
  return apiFetch(`/api/v1/securityos/intel/feed?${qs.toString()}`, { method: 'GET', apiUrl, token });
}

// ── Intel Community ───────────────────────────────────────────────────────────

export async function getCommunityFeed({ apiUrl, before = null, limit = 25 }) {
  const qs = new URLSearchParams();
  if (limit) qs.set('limit', String(limit));
  if (before) qs.set('before', before);
  return apiFetch(`/api/v1/securityos/community/feed?${qs.toString()}`, { method: 'GET', apiUrl });
}

export async function createCommunityPost({ apiUrl, token, title = null, body, tags = [] }) {
  return apiFetch('/api/v1/securityos/community/posts', { method: 'POST', apiUrl, token, body: { title, body, tags } });
}

export async function getCommunityPost({ apiUrl, postId }) {
  return apiFetch(`/api/v1/securityos/community/posts/${postId}`, { method: 'GET', apiUrl });
}

export async function addCommunityComment({ apiUrl, token, postId, body }) {
  return apiFetch(`/api/v1/securityos/community/posts/${postId}/comments`, { method: 'POST', apiUrl, token, body: { body } });
}

export async function toggleCommunityLike({ apiUrl, token, postId }) {
  return apiFetch(`/api/v1/securityos/community/posts/${postId}/like`, { method: 'POST', apiUrl, token });
}

export async function reportCommunityPost({ apiUrl, token, postId, reason, detail = null }) {
  return apiFetch(`/api/v1/securityos/community/posts/${postId}/report`, { method: 'POST', apiUrl, token, body: { reason, detail } });
}

export async function requestCommunityVerification({ apiUrl, token, postId, note = null }) {
  return apiFetch(`/api/v1/securityos/community/posts/${postId}/verify-request`, { method: 'POST', apiUrl, token, body: { note } });
}

