from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any, Optional

import asyncpg
from fastapi import APIRouter, HTTPException, Query, Request, Depends
from pydantic import BaseModel

from backend.auth.deps import require_user
from backend.db.pool import get_pool
from backend.db.queries import write_audit_log


router = APIRouter(prefix="/api/v1/securityos/community", tags=["Intel Community"])


_CVE_RE = re.compile(r"\bCVE-\d{4}-\d{4,7}\b", re.IGNORECASE)


def _utcnow() -> datetime:
    return datetime.now(tz=timezone.utc)


def _extract_cves(text: str) -> list[str]:
    found = {m.group(0).upper() for m in _CVE_RE.finditer(text or "")}
    return sorted(found)


def _extract_links(text: str) -> list[str]:
    # Simple URL matcher; we intentionally do not auto-fetch or trust these links.
    urls = re.findall(r"https?://[^\s)]+", text or "")
    out: list[str] = []
    for u in urls:
        u = u.strip().rstrip(".,;")
        if u and u not in out:
            out.append(u)
    return out[:20]


async def _is_moderator(conn: asyncpg.Connection, user_id: str) -> bool:
    row = await conn.fetchrow(
        "SELECT 1 FROM community_user_roles WHERE user_id = $1::uuid AND role = 'moderator'",
        user_id,
    )
    return bool(row)


async def _run_auto_validation(conn: asyncpg.Connection, *, body: str, cve_ids: list[str]) -> tuple[Optional[float], str, list[dict[str, Any]]]:
    """
    Deterministic “AI-assisted” validation:
    - Parse CVEs
    - Cross-reference against KEV items already ingested (if present)
    - Provide citations (KEV + NVD links)
    """
    citations: list[dict[str, Any]] = []
    if not cve_ids:
        return 0.15, "No CVEs detected in the post. Add a CVE (e.g. CVE-2026-1234) for stronger verification.", citations

    # KEV lookup (if intel_items has KEV ingestion)
    kev_hits: list[dict[str, Any]] = []
    rows = await conn.fetch(
        "SELECT external_id, url, published_at, due_date FROM intel_items WHERE source_key = 'cisa_kev' AND external_id = ANY($1::text[])",
        cve_ids,
    )
    for r in rows:
        kev_hits.append(dict(r))

    for cve in cve_ids:
        citations.append({"source": "NVD", "url": f"https://nvd.nist.gov/vuln/detail/{cve}", "note": "Reference entry"})

    if kev_hits:
        for h in kev_hits[:10]:
            citations.append({"source": "CISA KEV", "url": h.get("url"), "note": f"{h.get('external_id')} is in KEV (exploited in the wild)"})
        conf = 0.85 if len(kev_hits) >= 1 else 0.55
        summary = f"Detected {len(cve_ids)} CVE(s). {len(kev_hits)} CVE(s) match CISA KEV (known exploited)."
        return conf, summary, citations

    summary = f"Detected {len(cve_ids)} CVE(s), but none matched the current KEV catalog in our feed."
    return 0.55, summary, citations


async def _rate_limit(
    conn: asyncpg.Connection,
    *,
    key_column: str,
    key_user_id: str,
    table: str,
    window_seconds: int,
    max_events: int,
    action_label: str,
) -> None:
    """
    Basic DB-backed throttling to reduce abuse for public/community endpoints.
    """
    # Note: table and key_column are static call-site strings; do not pass user input here.
    q = (
        f"SELECT COUNT(1) FROM {table} "
        f"WHERE {key_column} = $1::uuid AND created_at >= (NOW() - ($2 * INTERVAL '1 second'))"
    )
    count = await conn.fetchval(q, key_user_id, window_seconds)
    if int(count or 0) >= max_events:
        raise HTTPException(status_code=429, detail=f"Rate limited: too many {action_label} requests. Please wait and try again.")


class PostCreate(BaseModel):
    title: Optional[str] = None
    body: str
    tags: Optional[list[str]] = None


class CommentCreate(BaseModel):
    body: str


class ReportCreate(BaseModel):
    reason: str
    detail: Optional[str] = None


class VerifyRequestCreate(BaseModel):
    note: Optional[str] = None


class VerifyDecision(BaseModel):
    decision_note: Optional[str] = None


@router.get("/feed", summary="Public community feed (latest posts)")
async def feed(
    request: Request,
    limit: int = Query(25, ge=1, le=50),
    before: Optional[str] = Query(None, description="Cursor: ISO timestamp; returns posts created before this time"),
):
    pool = get_pool(request)
    before_dt: Optional[datetime] = None
    if before:
        try:
            before_dt = datetime.fromisoformat(before.replace("Z", "+00:00"))
            if before_dt.tzinfo is None:
                before_dt = before_dt.replace(tzinfo=timezone.utc)
        except ValueError:
            raise HTTPException(status_code=400, detail="Invalid before cursor (use ISO timestamp)")

    async with pool.acquire() as conn:
        q = (
            "SELECT p.id::text, p.title, p.body, p.tags, p.cve_ids, p.links, p.status, p.verification_status, "
            "p.verified_at, p.ai_confidence, p.ai_summary, p.created_at, "
            "p.author_name, "
            "(SELECT COUNT(1) FROM community_comments c WHERE c.post_id = p.id AND c.status = 'active') AS comment_count, "
            "(SELECT COUNT(1) FROM community_post_reactions r WHERE r.post_id = p.id AND r.reaction = 'like') AS like_count "
            "FROM community_posts p "
            "WHERE p.status = 'active' "
        )
        args: list[Any] = []
        if before_dt:
            q += "AND p.created_at < $1 "
            args.append(before_dt)
        q += "ORDER BY p.created_at DESC LIMIT %d" % limit
        rows = await conn.fetch(q, *args)

    items = []
    for r in rows:
        items.append(dict(r))

    next_before = items[-1]["created_at"].isoformat() if items else None
    return {"items": items, "next_before": next_before}


@router.post("/posts", summary="Create a post (authenticated)")
async def create_post(payload: PostCreate, request: Request, user: dict = Depends(require_user)):
    body = (payload.body or "").strip()
    if len(body) < 3:
        raise HTTPException(status_code=422, detail="Post body too short")
    if len(body) > 5000:
        raise HTTPException(status_code=422, detail="Post body too long")

    title = (payload.title or "").strip() or None
    tags = [t.strip().lower() for t in (payload.tags or []) if t and t.strip()][:20]
    cve_ids = _extract_cves(body + " " + (title or ""))
    links = _extract_links(body)

    pool = get_pool(request)
    async with pool.acquire() as conn:
        await _rate_limit(
            conn,
            key_column="author_user_id",
            key_user_id=user["id"],
            table="community_posts",
            window_seconds=60,
            max_events=3,
            action_label="post",
        )
        ai_conf, ai_summary, citations = await _run_auto_validation(conn, body=body, cve_ids=cve_ids)
        row = await conn.fetchrow(
            """
            INSERT INTO community_posts (
              author_user_id, author_name, author_email,
              title, body, tags, cve_ids, links,
              ai_confidence, ai_summary, ai_citations, ai_last_run_at
            )
            VALUES (
              $1::uuid, $2, $3,
              $4, $5, $6::jsonb, $7::jsonb, $8::jsonb,
              $9, $10, $11::jsonb, NOW()
            )
            RETURNING id::text, created_at
            """,
            user["id"],
            user.get("name") or user["email"].split("@")[0],
            user["email"],
            title,
            body,
            tags,
            cve_ids,
            links,
            ai_conf,
            ai_summary,
            citations,
        )
        await write_audit_log(
            conn,
            org_id=None,
            org_user_id=None,
            action="community.post.create",
            resource=row["id"],
            detail={"cve_ids": cve_ids, "tags": tags},
            ip_address=request.client.host if request.client else None,
            user_agent=request.headers.get("user-agent"),
        )
    return {"id": row["id"], "created_at": row["created_at"].isoformat()}


@router.get("/posts/{post_id}", summary="Get a post and its comments (public)")
async def get_post(post_id: str, request: Request, limit_comments: int = Query(50, ge=1, le=200)):
    pool = get_pool(request)
    async with pool.acquire() as conn:
        post = await conn.fetchrow(
            "SELECT id::text, title, body, tags, cve_ids, links, status, verification_status, verified_at, "
            "ai_confidence, ai_summary, ai_citations, ai_last_run_at, created_at, author_name "
            "FROM community_posts WHERE id = $1::uuid",
            post_id,
        )
        if not post or post["status"] != "active":
            raise HTTPException(status_code=404, detail="Post not found")
        comments = await conn.fetch(
            "SELECT id::text, body, author_name, created_at "
            "FROM community_comments WHERE post_id = $1::uuid AND status = 'active' "
            "ORDER BY created_at ASC LIMIT %d" % limit_comments,
            post_id,
        )
    return {"post": dict(post), "comments": [dict(c) for c in comments]}


@router.post("/posts/{post_id}/comments", summary="Add a comment (authenticated)")
async def add_comment(post_id: str, payload: CommentCreate, request: Request, user: dict = Depends(require_user)):
    body = (payload.body or "").strip()
    if len(body) < 1:
        raise HTTPException(status_code=422, detail="Comment body too short")
    if len(body) > 2000:
        raise HTTPException(status_code=422, detail="Comment body too long")

    pool = get_pool(request)
    async with pool.acquire() as conn:
        await _rate_limit(
            conn,
            key_column="author_user_id",
            key_user_id=user["id"],
            table="community_comments",
            window_seconds=60,
            max_events=10,
            action_label="comment",
        )
        exists = await conn.fetchrow("SELECT 1 FROM community_posts WHERE id = $1::uuid AND status = 'active'", post_id)
        if not exists:
            raise HTTPException(status_code=404, detail="Post not found")
        row = await conn.fetchrow(
            """
            INSERT INTO community_comments (post_id, author_user_id, author_name, author_email, body)
            VALUES ($1::uuid, $2::uuid, $3, $4, $5)
            RETURNING id::text, created_at
            """,
            post_id,
            user["id"],
            user.get("name") or user["email"].split("@")[0],
            user["email"],
            body,
        )
        await write_audit_log(
            conn,
            org_id=None,
            org_user_id=None,
            action="community.comment.create",
            resource=row["id"],
            detail={"post_id": post_id},
            ip_address=request.client.host if request.client else None,
            user_agent=request.headers.get("user-agent"),
        )
    return {"id": row["id"], "created_at": row["created_at"].isoformat()}


@router.post("/posts/{post_id}/like", summary="Like/unlike a post (authenticated)")
async def toggle_like(post_id: str, request: Request, user: dict = Depends(require_user)):
    pool = get_pool(request)
    async with pool.acquire() as conn:
        exists = await conn.fetchrow("SELECT 1 FROM community_posts WHERE id = $1::uuid AND status = 'active'", post_id)
        if not exists:
            raise HTTPException(status_code=404, detail="Post not found")
        prior = await conn.fetchrow(
            "SELECT 1 FROM community_post_reactions WHERE post_id = $1::uuid AND user_id = $2::uuid AND reaction = 'like'",
            post_id,
            user["id"],
        )
        if prior:
            await conn.execute(
                "DELETE FROM community_post_reactions WHERE post_id = $1::uuid AND user_id = $2::uuid AND reaction = 'like'",
                post_id,
                user["id"],
            )
            return {"liked": False}
        await conn.execute(
            "INSERT INTO community_post_reactions (post_id, user_id, reaction) VALUES ($1::uuid, $2::uuid, 'like') ON CONFLICT DO NOTHING",
            post_id,
            user["id"],
        )
        return {"liked": True}


@router.post("/posts/{post_id}/report", summary="Report a post (authenticated)")
async def report_post(post_id: str, payload: ReportCreate, request: Request, user: dict = Depends(require_user)):
    reason = (payload.reason or "").strip()
    if not reason:
        raise HTTPException(status_code=422, detail="Reason required")

    pool = get_pool(request)
    async with pool.acquire() as conn:
        await _rate_limit(
            conn,
            key_column="reporter_user_id",
            key_user_id=user["id"],
            table="community_reports",
            window_seconds=60,
            max_events=5,
            action_label="report",
        )
        exists = await conn.fetchrow("SELECT 1 FROM community_posts WHERE id = $1::uuid", post_id)
        if not exists:
            raise HTTPException(status_code=404, detail="Post not found")
        row = await conn.fetchrow(
            "INSERT INTO community_reports (post_id, reporter_user_id, reason, detail) VALUES ($1::uuid, $2::uuid, $3, $4) RETURNING id::text",
            post_id,
            user["id"],
            reason,
            payload.detail,
        )
        await write_audit_log(
            conn,
            org_id=None,
            org_user_id=None,
            action="community.post.report",
            resource=row["id"],
            detail={"post_id": post_id, "reason": reason},
            ip_address=request.client.host if request.client else None,
            user_agent=request.headers.get("user-agent"),
        )
    return {"report_id": row["id"], "status": "open"}


@router.post("/posts/{post_id}/verify-request", summary="Request verification (authenticated)")
async def request_verification(post_id: str, payload: VerifyRequestCreate, request: Request, user: dict = Depends(require_user)):
    pool = get_pool(request)
    async with pool.acquire() as conn:
        await _rate_limit(
            conn,
            key_column="requested_by_user_id",
            key_user_id=user["id"],
            table="community_verification_requests",
            window_seconds=60,
            max_events=3,
            action_label="verification",
        )
        post = await conn.fetchrow(
            "SELECT id, body, title FROM community_posts WHERE id = $1::uuid AND status = 'active'",
            post_id,
        )
        if not post:
            raise HTTPException(status_code=404, detail="Post not found")

        cves = _extract_cves((post.get("title") or "") + " " + (post.get("body") or ""))
        ai_conf, ai_summary, citations = await _run_auto_validation(conn, body=post.get("body") or "", cve_ids=cves)

        await conn.execute(
            "UPDATE community_posts SET verification_status = 'pending', ai_confidence = $2, ai_summary = $3, ai_citations = $4::jsonb, ai_last_run_at = NOW() "
            "WHERE id = $1::uuid",
            post_id,
            ai_conf,
            ai_summary,
            citations,
        )
        row = await conn.fetchrow(
            "INSERT INTO community_verification_requests (post_id, requested_by_user_id, note) VALUES ($1::uuid, $2::uuid, $3) RETURNING id::text",
            post_id,
            user["id"],
            payload.note,
        )
        await write_audit_log(
            conn,
            org_id=None,
            org_user_id=None,
            action="community.verify.request",
            resource=row["id"],
            detail={"post_id": post_id, "cve_ids": cves, "ai_confidence": float(ai_conf or 0)},
            ip_address=request.client.host if request.client else None,
            user_agent=request.headers.get("user-agent"),
        )
    return {"request_id": row["id"], "status": "pending"}


@router.post("/posts/{post_id}/verify-approve", summary="Approve verification (moderator only)")
async def approve_verification(post_id: str, payload: VerifyDecision, request: Request, user: dict = Depends(require_user)):
    pool = get_pool(request)
    async with pool.acquire() as conn:
        if not await _is_moderator(conn, user["id"]):
            raise HTTPException(status_code=403, detail="Moderator role required")

        post = await conn.fetchrow("SELECT id FROM community_posts WHERE id = $1::uuid", post_id)
        if not post:
            raise HTTPException(status_code=404, detail="Post not found")

        await conn.execute(
            "UPDATE community_posts SET verification_status = 'verified', verified_at = NOW(), verified_by_user_id = $2::uuid WHERE id = $1::uuid",
            post_id,
            user["id"],
        )
        await conn.execute(
            "UPDATE community_verification_requests SET status = 'approved', decided_by_user_id = $2::uuid, decided_at = NOW(), decision_note = $3 "
            "WHERE post_id = $1::uuid AND status = 'pending'",
            post_id,
            user["id"],
            payload.decision_note,
        )
        await write_audit_log(
            conn,
            org_id=None,
            org_user_id=None,
            action="community.verify.approve",
            resource=post_id,
            detail={"decision_note": payload.decision_note},
            ip_address=request.client.host if request.client else None,
            user_agent=request.headers.get("user-agent"),
        )
    return {"status": "verified"}


@router.post("/posts/{post_id}/verify-reject", summary="Reject verification (moderator only)")
async def reject_verification(post_id: str, payload: VerifyDecision, request: Request, user: dict = Depends(require_user)):
    pool = get_pool(request)
    async with pool.acquire() as conn:
        if not await _is_moderator(conn, user["id"]):
            raise HTTPException(status_code=403, detail="Moderator role required")

        post = await conn.fetchrow("SELECT id FROM community_posts WHERE id = $1::uuid", post_id)
        if not post:
            raise HTTPException(status_code=404, detail="Post not found")

        await conn.execute(
            "UPDATE community_posts SET verification_status = 'rejected' WHERE id = $1::uuid",
            post_id,
        )
        await conn.execute(
            "UPDATE community_verification_requests SET status = 'rejected', decided_by_user_id = $2::uuid, decided_at = NOW(), decision_note = $3 "
            "WHERE post_id = $1::uuid AND status = 'pending'",
            post_id,
            user["id"],
            payload.decision_note,
        )
        await write_audit_log(
            conn,
            org_id=None,
            org_user_id=None,
            action="community.verify.reject",
            resource=post_id,
            detail={"decision_note": payload.decision_note},
            ip_address=request.client.host if request.client else None,
            user_agent=request.headers.get("user-agent"),
        )
    return {"status": "rejected"}

