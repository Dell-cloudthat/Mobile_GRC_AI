import { useEffect, useMemo, useState } from 'react';
import { useApp } from '../../SecurityOSApp';
import {
  addCommunityComment,
  createCommunityPost,
  getCommunityFeed,
  getCommunityPost,
  requestCommunityVerification,
  toggleCommunityLike,
} from '../../lib/securityosApi';
import { MessageCircle, Heart, CheckCircle2, Send, ShieldCheck, AlertTriangle } from 'lucide-react';

function formatAgo(iso) {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  const d = Math.floor(h / 24);
  return `${d}d`;
}

function VerifiedBadge({ status }) {
  if (status === 'verified') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-300 border border-emerald-500/20 font-semibold">
        <CheckCircle2 size={12} /> Verified
      </span>
    );
  }
  if (status === 'pending') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-indigo-600/10 text-indigo-300 border border-indigo-500/20 font-semibold">
        <ShieldCheck size={12} /> Pending
      </span>
    );
  }
  if (status === 'rejected') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-red-500/10 text-red-300 border border-red-500/20 font-semibold">
        <AlertTriangle size={12} /> Rejected
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-400 font-semibold">
      Unverified
    </span>
  );
}

export default function ThreatIntelCommunityView() {
  const { backend } = useApp();
  const configuredApiUrl = backend?.apiUrl || import.meta?.env?.VITE_SECURITYOS_API_URL || null;
  const apiUrl = configuredApiUrl || 'http://localhost:8001';
  const token = backend?.token || null;

  const [composer, setComposer] = useState({ title: '', body: '', tags: '' });
  const [posting, setPosting] = useState(false);
  const [postErr, setPostErr] = useState(null);

  const [feed, setFeed] = useState({ items: [], next_before: null });
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState(null);

  const [activePostId, setActivePostId] = useState(null);
  const [thread, setThread] = useState({ post: null, comments: [], loading: false, err: null, commentBody: '', sending: false });

  async function loadFeed({ reset = false } = {}) {
    setErr(null);
    setLoading(true);
    try {
      const before = reset ? null : feed.next_before;
      const res = await getCommunityFeed({ apiUrl, before, limit: 25 });
      setFeed(prev => ({
        items: reset ? (res.items || []) : [...(prev.items || []), ...(res.items || [])],
        next_before: res.next_before || null,
      }));
    } catch (e) {
      setErr(e?.message || 'Failed to load community feed');
    } finally {
      setLoading(false);
    }
  }

  async function openThread(postId) {
    setActivePostId(postId);
    setThread(t => ({ ...t, loading: true, err: null }));
    try {
      const res = await getCommunityPost({ apiUrl, postId });
      setThread(t => ({ ...t, loading: false, post: res.post, comments: res.comments || [] }));
    } catch (e) {
      setThread(t => ({ ...t, loading: false, err: e?.message || 'Failed to load comments' }));
    }
  }

  async function sendComment() {
    if (!token) return;
    const body = (thread.commentBody || '').trim();
    if (!body) return;
    setThread(t => ({ ...t, sending: true }));
    try {
      await addCommunityComment({ apiUrl, token, postId: activePostId, body });
      const res = await getCommunityPost({ apiUrl, postId: activePostId });
      setThread(t => ({ ...t, sending: false, commentBody: '', post: res.post, comments: res.comments || [] }));
    } catch (e) {
      setThread(t => ({ ...t, sending: false, err: e?.message || 'Failed to send comment' }));
    }
  }

  async function toggleLike(postId) {
    if (!token) return;
    try {
      await toggleCommunityLike({ apiUrl, token, postId });
      // refresh feed item counts quickly
      const res = await getCommunityFeed({ apiUrl, before: null, limit: 25 });
      setFeed(prev => ({ ...prev, items: res.items || prev.items }));
    } catch {
      // ignore
    }
  }

  async function requestVerify(postId) {
    if (!token) return;
    try {
      await requestCommunityVerification({ apiUrl, token, postId });
      await loadFeed({ reset: true });
      if (activePostId === postId) await openThread(postId);
    } catch {
      // ignore
    }
  }

  async function submitPost() {
    setPostErr(null);
    if (!token) {
      setPostErr('Sign in via Settings → Backend Sync to post to the community.');
      return;
    }
    const body = (composer.body || '').trim();
    if (body.length < 3) {
      setPostErr('Post is too short.');
      return;
    }
    setPosting(true);
    try {
      const tags = (composer.tags || '')
        .split(',')
        .map(t => t.trim())
        .filter(Boolean)
        .slice(0, 10);
      await createCommunityPost({ apiUrl, token, title: composer.title || null, body, tags });
      setComposer({ title: '', body: '', tags: '' });
      await loadFeed({ reset: true });
    } catch (e) {
      setPostErr(e?.message || 'Failed to post');
    } finally {
      setPosting(false);
    }
  }

  useEffect(() => {
    if (!configuredApiUrl) return;
    loadFeed({ reset: true });
  }, [configuredApiUrl]); // eslint-disable-line

  const hasMore = useMemo(() => Boolean(feed.next_before), [feed.next_before]);

  if (!configuredApiUrl) {
    return (
      <div className="rounded-2xl bg-slate-900 border border-slate-800 p-4">
        <p className="text-white font-bold text-sm">Community</p>
        <p className="text-xs text-slate-400 mt-1">
          Community requires a configured backend API. Go to <span className="text-slate-200 font-semibold">Settings → Backend Sync</span> and set your API URL.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Composer */}
      <div className="rounded-2xl bg-slate-900 border border-slate-800 p-4 space-y-3">
        <div className="flex items-center justify-between">
          <p className="text-white font-bold text-sm">Community</p>
          <p className="text-[10px] text-slate-500">Public feed · Verified posts get a checkmark after review</p>
        </div>
        <input
          value={composer.title}
          onChange={(e) => setComposer(s => ({ ...s, title: e.target.value }))}
          placeholder="Title (optional)"
          className="w-full bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
        />
        <textarea
          value={composer.body}
          onChange={(e) => setComposer(s => ({ ...s, body: e.target.value }))}
          placeholder="Post an intel item, a fix you tried, or a question… Include CVE IDs to help verification."
          rows={4}
          className="w-full bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 resize-none"
        />
        <input
          value={composer.tags}
          onChange={(e) => setComposer(s => ({ ...s, tags: e.target.value }))}
          placeholder="Tags (comma-separated) e.g. ransomware, patching, splunk"
          className="w-full bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
        />
        {postErr && <p className="text-xs text-red-300">{postErr}</p>}
        <button
          disabled={posting}
          onClick={submitPost}
          className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-semibold transition-colors"
        >
          {posting ? 'Posting…' : 'Post to community'}
        </button>
      </div>

      {/* Feed */}
      {err && (
        <div className="rounded-xl bg-red-500/10 border border-red-500/25 p-3 text-xs text-red-300">
          {err}
        </div>
      )}

      <div className="space-y-3">
        {(feed.items || []).map(p => (
          <div key={p.id} className="rounded-2xl bg-slate-900 border border-slate-800 p-4 space-y-2">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-white font-bold text-sm truncate">{p.title || 'Threat Intel'}</p>
                <p className="text-[11px] text-slate-500 mt-0.5">{p.author_name} · {formatAgo(p.created_at)} ago</p>
              </div>
              <VerifiedBadge status={p.verification_status} />
            </div>
            <p className="text-xs text-slate-300 leading-relaxed whitespace-pre-wrap">
              {(p.body || '').slice(0, 500)}{(p.body || '').length > 500 ? '…' : ''}
            </p>

            {p.ai_summary && (
              <div className="rounded-xl bg-slate-800/40 border border-slate-700/50 p-3">
                <p className="text-[10px] text-slate-500 uppercase tracking-wider font-medium mb-1">AI-assisted validation</p>
                <p className="text-xs text-slate-300">{p.ai_summary}</p>
                {typeof p.ai_confidence === 'number' && (
                  <p className="text-[10px] text-slate-500 mt-1">Confidence: {(p.ai_confidence * 100).toFixed(0)}%</p>
                )}
              </div>
            )}

            <div className="flex items-center justify-between pt-1">
              <button
                onClick={() => openThread(p.id)}
                className="text-xs text-indigo-400 hover:text-indigo-300 flex items-center gap-1"
              >
                <MessageCircle size={14} /> {p.comment_count || 0}
              </button>
              <div className="flex items-center gap-3">
                <button
                  onClick={() => toggleLike(p.id)}
                  className={`text-xs flex items-center gap-1 ${token ? 'text-slate-300 hover:text-white' : 'text-slate-600'}`}
                  title={token ? 'Like' : 'Sign in to like'}
                >
                  <Heart size={14} /> {p.like_count || 0}
                </button>
                <button
                  onClick={() => requestVerify(p.id)}
                  className={`text-xs flex items-center gap-1 ${token ? 'text-slate-300 hover:text-white' : 'text-slate-600'}`}
                  title={token ? 'Request verification' : 'Sign in to request verification'}
                >
                  <ShieldCheck size={14} /> Verify
                </button>
              </div>
            </div>
          </div>
        ))}

        {loading && <p className="text-xs text-slate-500 text-center">Loading…</p>}
        {hasMore && !loading && (
          <button
            onClick={() => loadFeed({ reset: false })}
            className="w-full py-2.5 rounded-xl bg-slate-900 border border-slate-800 hover:border-slate-700 text-slate-300 text-xs font-semibold transition-colors"
          >
            Load more
          </button>
        )}
      </div>

      {/* Thread modal-ish */}
      {activePostId && (
        <div className="fixed inset-0 bg-black/60 flex items-end justify-center p-3 z-50">
          <div className="w-full max-w-md rounded-2xl bg-slate-950 border border-slate-800 overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
              <p className="text-white font-bold text-sm">Comments</p>
              <button onClick={() => { setActivePostId(null); setThread({ post: null, comments: [], loading: false, err: null, commentBody: '', sending: false }); }} className="text-xs text-slate-400 hover:text-white">Close</button>
            </div>
            <div className="max-h-[60vh] overflow-y-auto px-4 py-4 space-y-3">
              {thread.loading && <p className="text-xs text-slate-500">Loading…</p>}
              {thread.err && <p className="text-xs text-red-300">{thread.err}</p>}
              {thread.post && (
                <div className="rounded-xl bg-slate-900 border border-slate-800 p-3">
                  <p className="text-xs text-white font-semibold">{thread.post.title || 'Threat Intel'}</p>
                  <p className="text-[10px] text-slate-500 mt-0.5">{thread.post.author_name} · {formatAgo(thread.post.created_at)} ago</p>
                  <p className="text-xs text-slate-300 mt-2 whitespace-pre-wrap">{thread.post.body}</p>
                </div>
              )}
              {(thread.comments || []).map(c => (
                <div key={c.id} className="rounded-xl bg-slate-900 border border-slate-800 p-3">
                  <p className="text-[11px] text-slate-400">{c.author_name} · {formatAgo(c.created_at)} ago</p>
                  <p className="text-xs text-slate-200 mt-1 whitespace-pre-wrap">{c.body}</p>
                </div>
              ))}
            </div>
            <div className="px-4 py-3 border-t border-slate-800">
              {!token ? (
                <p className="text-xs text-slate-500">Sign in via Settings → Backend Sync to comment.</p>
              ) : (
                <div className="flex items-center gap-2">
                  <input
                    value={thread.commentBody}
                    onChange={(e) => setThread(t => ({ ...t, commentBody: e.target.value }))}
                    placeholder="Write a comment…"
                    className="flex-1 bg-slate-900 border border-slate-800 rounded-xl px-3 py-2 text-sm text-white placeholder-slate-600 focus:outline-none focus:border-indigo-500"
                  />
                  <button
                    onClick={sendComment}
                    disabled={thread.sending}
                    className="w-10 h-10 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 flex items-center justify-center text-white"
                    title="Send"
                  >
                    <Send size={16} />
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

