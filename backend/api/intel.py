from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Optional

import asyncpg
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from backend.auth.security import decode_access_token
from backend.db.queries import get_user_by_id, write_audit_log
from backend.intel.sources.kev import fetch_kev_catalog, KEV_URL


router = APIRouter(prefix="/api/v1/securityos/intel", tags=["Threat Intel"])
_bearer = HTTPBearer(auto_error=False)


def _utcnow() -> datetime:
    return datetime.now(tz=timezone.utc)


async def _require_user_if_db(request: Request) -> Optional[dict[str, Any]]:
    """
    If Postgres is configured (db_pool exists), require a valid JWT and return the user dict.
    In demo mode (no db), returns None and allows unauthenticated access.
    """
    pool = getattr(request.app.state, "db_pool", None)
    if pool is None:
        return None

    creds: Optional[HTTPAuthorizationCredentials] = await _bearer(request)
    if creds is None or not creds.credentials:
        raise HTTPException(status_code=401, detail="Missing Authorization bearer token")

    try:
        payload = decode_access_token(creds.credentials)
    except ValueError:
        raise HTTPException(status_code=401, detail="Invalid token")

    user_id = payload.get("sub")
    if not user_id:
        raise HTTPException(status_code=401, detail="Invalid token payload")

    async with pool.acquire() as conn:  # type: asyncpg.Connection
        user = await get_user_by_id(conn, user_id)
        if not user or user.get("disabled_at"):
            raise HTTPException(status_code=401, detail="User not found or disabled")
        return user


async def _ensure_kev_source(conn: asyncpg.Connection) -> dict[str, Any]:
    row = await conn.fetchrow(
        """
        INSERT INTO intel_sources (source_key, name, kind, url, enabled, refresh_interval_minutes)
        VALUES ($1, $2, $3, $4, TRUE, 30)
        ON CONFLICT (source_key) DO UPDATE SET
          name = EXCLUDED.name,
          kind = EXCLUDED.kind,
          url = EXCLUDED.url
        RETURNING source_key, name, kind, url, enabled, refresh_interval_minutes, last_fetched_at, last_success_at, last_error
        """,
        "cisa_kev",
        "CISA Known Exploited Vulnerabilities (KEV)",
        "kev_json",
        KEV_URL,
    )
    return dict(row)


async def _upsert_kev_items(conn: asyncpg.Connection, items: list[Any]) -> int:
    upserted = 0
    for it in items:
        published_at = it.published_at
        due_date = it.due_date_parsed
        # external_id is the CVE id for KEV
        row = await conn.fetchrow(
            """
            INSERT INTO intel_items (
              source_key, external_id, title, summary, published_at, url,
              vendor_project, product, due_date, required_action, known_ransomware_use,
              cve_ids, tags, raw
            )
            VALUES (
              'cisa_kev', $1, $2, $3, $4, $5,
              $6, $7, $8, $9, $10,
              $11::jsonb, $12::jsonb, $13::jsonb
            )
            ON CONFLICT (source_key, external_id) DO UPDATE SET
              title = EXCLUDED.title,
              summary = EXCLUDED.summary,
              published_at = EXCLUDED.published_at,
              url = EXCLUDED.url,
              vendor_project = EXCLUDED.vendor_project,
              product = EXCLUDED.product,
              due_date = EXCLUDED.due_date,
              required_action = EXCLUDED.required_action,
              known_ransomware_use = EXCLUDED.known_ransomware_use,
              cve_ids = EXCLUDED.cve_ids,
              tags = EXCLUDED.tags,
              raw = EXCLUDED.raw
            RETURNING id
            """,
            it.cve_id,
            it.vulnerability_name or it.cve_id,
            it.short_description,
            published_at,
            f"https://www.cisa.gov/known-exploited-vulnerabilities-catalog?search_api_fulltext={it.cve_id}",
            it.vendor_project,
            it.product,
            due_date,
            it.required_action,
            it.known_ransomware_campaign_use,
            [it.cve_id],
            ["kev"],
            it.raw,
        )
        if row:
            upserted += 1
    return upserted


@router.get("/sources", summary="List configured intel sources")
async def list_sources(request: Request):
    pool = getattr(request.app.state, "db_pool", None)
    if pool is None:
        return {
            "sources": [
                {
                    "source_key": "cisa_kev",
                    "name": "CISA Known Exploited Vulnerabilities (KEV)",
                    "kind": "kev_json",
                    "url": KEV_URL,
                    "enabled": True,
                    "refresh_interval_minutes": 30,
                }
            ]
        }

    await _require_user_if_db(request)
    async with pool.acquire() as conn:
        await _ensure_kev_source(conn)
        rows = await conn.fetch(
            "SELECT source_key, name, kind, url, enabled, refresh_interval_minutes, last_fetched_at, last_success_at, last_error "
            "FROM intel_sources ORDER BY source_key"
        )
    return {"sources": [dict(r) for r in rows]}


@router.post("/refresh", summary="Refresh intel sources (server-side ingestion)")
async def refresh_sources(
    request: Request,
    source_key: str = Query("cisa_kev"),
    force: bool = Query(False),
):
    user = await _require_user_if_db(request)
    pool = getattr(request.app.state, "db_pool", None)
    if pool is None:
        # Demo mode: fetch live and return counts (no persistence)
        items = await fetch_kev_catalog()
        return {"mode": "demo", "source_key": "cisa_kev", "fetched": len(items), "upserted": 0}

    if source_key != "cisa_kev":
        raise HTTPException(status_code=400, detail="Unknown source_key (only cisa_kev is available in v1)")

    async with pool.acquire() as conn:
        src = await _ensure_kev_source(conn)

        # Basic throttle unless forced
        last = src.get("last_fetched_at")
        if not force and last and isinstance(last, datetime):
            min_interval = timedelta(minutes=int(src.get("refresh_interval_minutes") or 30))
            if _utcnow() - last < min_interval:
                return {"status": "skipped", "reason": "throttled", "source": src}

        run = await conn.fetchrow(
            "INSERT INTO intel_ingest_runs (source_key, status) VALUES ($1, 'running') RETURNING id::text AS id, started_at",
            "cisa_kev",
        )

        fetched_count = 0
        upserted_count = 0
        try:
            await conn.execute("UPDATE intel_sources SET last_fetched_at = NOW(), last_error = NULL WHERE source_key = $1", "cisa_kev")
            items = await fetch_kev_catalog()
            fetched_count = len(items)
            upserted_count = await _upsert_kev_items(conn, items)
            await conn.execute(
                "UPDATE intel_sources SET last_success_at = NOW(), last_error = NULL WHERE source_key = $1",
                "cisa_kev",
            )
            await conn.execute(
                "UPDATE intel_ingest_runs SET status = 'success', finished_at = NOW(), fetched_count = $2, upserted_count = $3 WHERE id = $1::uuid",
                run["id"],
                fetched_count,
                upserted_count,
            )
        except Exception as e:
            msg = str(e)
            await conn.execute("UPDATE intel_sources SET last_error = $2 WHERE source_key = $1", "cisa_kev", msg)
            await conn.execute(
                "UPDATE intel_ingest_runs SET status = 'error', finished_at = NOW(), fetched_count = $2, upserted_count = $3, error = $4 WHERE id = $1::uuid",
                run["id"],
                fetched_count,
                upserted_count,
                msg,
            )
            raise HTTPException(status_code=502, detail=f"Intel refresh failed: {msg}")
        finally:
            if user:
                # Global event: log without org_id
                await write_audit_log(
                    conn,
                    org_id=None,
                    org_user_id=None,
                    action="intel.refresh",
                    resource="cisa_kev",
                    detail={"fetched": fetched_count, "upserted": upserted_count, "force": force},
                    ip_address=request.client.host if request.client else None,
                    user_agent=request.headers.get("user-agent"),
                )

    return {"status": "success", "source_key": "cisa_kev", "fetched": fetched_count, "upserted": upserted_count}


@router.get("/feed", summary="Get the intel feed (ordered)")
async def get_feed(
    request: Request,
    source_key: str = Query("cisa_kev"),
    days: int = Query(0, ge=0, le=365),
    limit: int = Query(50, ge=1, le=200),
):
    pool = getattr(request.app.state, "db_pool", None)
    if pool is None:
        # Demo mode: live fetch and order by dateAdded desc
        items = await fetch_kev_catalog()
        out = []
        for it in items:
            out.append(
                {
                    "source_key": "cisa_kev",
                    "external_id": it.cve_id,
                    "cveID": it.cve_id,
                    "vendorProject": it.vendor_project,
                    "product": it.product,
                    "vulnerabilityName": it.vulnerability_name,
                    "dateAdded": it.date_added,
                    "shortDescription": it.short_description,
                    "requiredAction": it.required_action,
                    "dueDate": it.due_date,
                    "knownRansomwareCampaignUse": it.known_ransomware_campaign_use,
                    "notes": it.notes,
                }
            )
        out.sort(key=lambda x: (x.get("dateAdded") or ""), reverse=True)
        if days:
            cutoff = (_utcnow() - timedelta(days=days)).date().isoformat()
            out = [x for x in out if (x.get("dateAdded") or "") >= cutoff]
        return {"source_key": "cisa_kev", "items": out[:limit], "mode": "demo"}

    await _require_user_if_db(request)
    if source_key != "cisa_kev":
        raise HTTPException(status_code=400, detail="Unknown source_key (only cisa_kev is available in v1)")

    async with pool.acquire() as conn:
        await _ensure_kev_source(conn)
        where = ["source_key = $1"]
        args: list[Any] = [source_key]
        if days:
            where.append("published_at >= $2")
            args.append(_utcnow() - timedelta(days=days))

        q = (
            "SELECT external_id, vendor_project, product, title, summary, published_at, due_date, required_action, known_ransomware_use, raw "
            "FROM intel_items "
            f"WHERE {' AND '.join(where)} "
            "ORDER BY published_at DESC NULLS LAST, updated_at DESC "
            f"LIMIT {limit}"
        )
        rows = await conn.fetch(q, *args)

    items = []
    for r in rows:
        raw = r.get("raw") or {}
        date_added = None
        if r.get("published_at"):
            date_added = r["published_at"].date().isoformat()
        items.append(
            {
                "source_key": source_key,
                "external_id": r["external_id"],
                "cveID": r["external_id"],
                "vendorProject": r.get("vendor_project") or raw.get("vendorProject") or "",
                "product": r.get("product") or raw.get("product") or "",
                "vulnerabilityName": r.get("title") or raw.get("vulnerabilityName") or r["external_id"],
                "dateAdded": raw.get("dateAdded") or date_added,
                "shortDescription": r.get("summary") or raw.get("shortDescription") or "",
                "requiredAction": r.get("required_action") or raw.get("requiredAction") or "",
                "dueDate": raw.get("dueDate") or (r["due_date"].isoformat() if r.get("due_date") else None),
                "knownRansomwareCampaignUse": r.get("known_ransomware_use") or raw.get("knownRansomwareCampaignUse") or "",
                "notes": raw.get("notes") or "",
            }
        )

    return {"source_key": source_key, "items": items, "mode": "db"}

