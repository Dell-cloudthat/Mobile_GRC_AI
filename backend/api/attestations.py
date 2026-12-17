"""
SecurityOS Attestations API

Manages third-party coverage attestations — explicit, authenticated
confirmations that a named security platform covers a set of controls.

Routes:
  POST   /api/v1/securityos/organizations/{org_id}/attestations
  GET    /api/v1/securityos/organizations/{org_id}/attestations
  GET    /api/v1/securityos/organizations/{org_id}/attestations/{attest_id}
  POST   /api/v1/securityos/organizations/{org_id}/attestations/{attest_id}/revoke
  GET    /api/v1/securityos/organizations/{org_id}/attestations/expiring
  GET    /api/v1/securityos/organizations/{org_id}/attestations/recommendations
  GET    /api/v1/securityos/providers
  GET    /api/v1/securityos/providers/{provider_id}
"""

from datetime import datetime, timezone
from typing import List, Optional, Any

import asyncpg
from fastapi import APIRouter, HTTPException, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field

from backend.evidence.attestation import (
    AttestationType, AttestationScope,
    CONFIRMATION_PHRASE, ALLOWED_VALIDITY_DAYS, DEFAULT_VALIDITY_DAYS,
    create_attestation, days_until_expiry, is_expiring_soon, to_dict,
)
from backend.evidence.third_party_coverage import (
    PROVIDERS, PROVIDERS_BY_ID, PROVIDERS_BY_CATEGORY,
    recommend_attestation_groups, serialize_provider,
)
from backend.auth.security import decode_access_token
from backend.db.queries import (
    get_org_user,
    get_attestation,
    insert_attestation,
    list_attestations,
    revoke_attestation_row,
    write_audit_log,
)

router = APIRouter(prefix="/api/v1/securityos", tags=["Attestations"])
_bearer = HTTPBearer(auto_error=False)

# Demo-mode fallback when DATABASE_URL is not set.
_attestations_fallback: dict[str, dict[str, dict[str, Any]]] = {}


async def _require_org_access(request: Request, org_id: str) -> Optional[dict]:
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
        org_user = await get_org_user(conn, org_id=org_id, user_id=user_id)
        if not org_user:
            raise HTTPException(status_code=403, detail="No access to organization")
        return org_user


def _serialize_attestation_row(att: dict) -> dict:
    now = datetime.now(tz=timezone.utc)
    expires_at = att.get("expires_at")
    effective_at = att.get("effective_at")
    created_at = att.get("created_at")
    updated_at = att.get("updated_at")
    revoked_at = att.get("revoked_at")

    def _iso(v):
        return v.isoformat() if hasattr(v, "isoformat") and v is not None else v

    expires_dt = expires_at if isinstance(expires_at, datetime) else None
    if expires_dt is None and isinstance(expires_at, str):
        try:
            expires_dt = datetime.fromisoformat(expires_at)
        except ValueError:
            expires_dt = None

    status = att.get("status")
    if status not in ("revoked",) and expires_dt and now > expires_dt:
        status = "expired"

    days_left = None
    if expires_dt:
        days_left = max(0, (expires_dt - now).days)

    return {
        **att,
        "status": status,
        "effective_at": _iso(effective_at),
        "expires_at": _iso(expires_at),
        "created_at": _iso(created_at),
        "updated_at": _iso(updated_at),
        "revoked_at": _iso(revoked_at),
        "days_until_expiry": days_left,
        "expiring_soon": days_left is not None and 0 < days_left <= 14,
    }


# ── Pydantic models ───────────────────────────────────────────────────────────

class AttestationCreate(BaseModel):
    # Who is attesting (derived from JWT when DB is configured; optional for demo mode)
    attested_by_name: Optional[str] = Field(None, min_length=1, max_length=200)
    attested_by_email: Optional[str] = Field(None, min_length=1, max_length=200)

    # What is being attested
    source_provider_id: Optional[str] = None   # ID from the provider catalog
    source_name: str = Field(..., min_length=1, max_length=200)
    source_description: str = Field(..., min_length=1, max_length=2000)
    control_ids: List[str] = Field(..., min_length=1)

    # Confirmation — user must send "ATTEST" exactly
    confirmation_phrase: str = Field(..., description='Must be exactly "ATTEST"')

    # Scope and type
    attestation_type: str = AttestationType.THIRD_PARTY_PLATFORM
    scope_type: str = AttestationScope.EVIDENCE_SOURCE
    validity_days: int = DEFAULT_VALIDITY_DAYS


class RevokeRequest(BaseModel):
    revoked_by_name: Optional[str] = Field(None, min_length=1)
    reason: Optional[str] = None


# ── Provider endpoints ────────────────────────────────────────────────────────

@router.get("/providers", summary="List all third-party security providers")
def list_providers(category: Optional[str] = None):
    """
    Return the full third-party provider catalog.
    Optionally filter by category: edr, iam, backup, email, siem, firewall, training, mdr, mdm, vuln
    """
    providers = PROVIDERS
    if category:
        providers = [p for p in providers if p.category == category]
    return {
        "providers": [serialize_provider(p) for p in providers],
        "total": len(providers),
        "categories": sorted(set(p.category for p in PROVIDERS)),
    }


@router.get("/providers/{provider_id}", summary="Get one provider and its coverage")
def get_provider(provider_id: str):
    """Return full details for one third-party provider."""
    provider = PROVIDERS_BY_ID.get(provider_id)
    if not provider:
        raise HTTPException(status_code=404, detail=f"Provider '{provider_id}' not found")
    return serialize_provider(provider)


# ── Attestation CRUD ──────────────────────────────────────────────────────────

@router.post(
    "/organizations/{org_id}/attestations",
    status_code=201,
    summary="Create a new attestation",
)
async def create_org_attestation(org_id: str, payload: AttestationCreate, request: Request):
    """
    Create a new third-party coverage attestation.

    The user MUST send confirmation_phrase = "ATTEST" exactly (case-sensitive).
    The server sets all timestamps — browser timestamps are ignored.
    Multiple controls can be covered by a single attestation.
    """
    # Enforce the confirmation phrase — server-side check
    if payload.confirmation_phrase.strip() != CONFIRMATION_PHRASE:
        raise HTTPException(
            status_code=422,
            detail=f'Invalid confirmation phrase. You must type "{CONFIRMATION_PHRASE}" exactly.',
        )

    if payload.validity_days not in ALLOWED_VALIDITY_DAYS:
        raise HTTPException(
            status_code=422,
            detail=f"validity_days must be one of {ALLOWED_VALIDITY_DAYS}.",
        )

    # Validate provider ID if supplied
    if payload.source_provider_id:
        if not PROVIDERS_BY_ID.get(payload.source_provider_id):
            raise HTTPException(
                status_code=404,
                detail=f"Provider '{payload.source_provider_id}' not found in the coverage catalog.",
            )

    org_user = await _require_org_access(request, org_id)

    created_by_name = (org_user.get("name") if org_user else None) or payload.attested_by_name
    created_by_email = (org_user.get("email") if org_user else None) or payload.attested_by_email
    created_by_user_id = org_user["id"] if org_user else None

    if not created_by_name or not created_by_email:
        raise HTTPException(status_code=422, detail="Attester identity is required")

    try:
        attest = create_attestation(
            organization_id=org_id,
            created_by_user_id=created_by_user_id,
            created_by_name=created_by_name,
            created_by_email=created_by_email,
            attestation_type=payload.attestation_type,
            scope_type=payload.scope_type,
            control_ids=payload.control_ids,
            source_provider_id=payload.source_provider_id,
            source_name=payload.source_name,
            source_description=payload.source_description,
            validity_days=payload.validity_days,
            ip_address=request.client.host if request.client else None,
            user_agent=request.headers.get("user-agent"),
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))

    pool = getattr(request.app.state, "db_pool", None)
    if pool is None:
        _attestations_fallback.setdefault(org_id, {})[attest.id] = to_dict(attest)
    else:
        async with pool.acquire() as conn:  # type: asyncpg.Connection
            await insert_attestation(
                conn,
                attestation={
                    "id": attest.id,
                    "organization_id": org_id,
                    "created_by_user_id": created_by_user_id,
                    "created_by_name": created_by_name,
                    "created_by_email": created_by_email,
                    "attestation_type": attest.attestation_type.value,
                    "scope_type": attest.scope_type.value,
                    "control_ids": attest.control_ids,
                    "source_provider_id": attest.source_provider_id,
                    "source_name": attest.source_name,
                    "source_description": attest.source_description,
                    "statement": attest.statement,
                    "confirmation_phrase": attest.confirmation_phrase,
                    "status": attest.status.value,
                    "effective_at": attest.effective_at,
                    "expires_at": attest.expires_at,
                    "validity_days": attest.validity_days,
                    "ip_address": request.client.host if request.client else None,
                    "user_agent": request.headers.get("user-agent"),
                    "metadata": attest.metadata,
                },
            )
            await write_audit_log(
                conn,
                org_id=org_id,
                org_user_id=created_by_user_id,
                action="attestation.create",
                resource=attest.id,
                detail={"control_ids": attest.control_ids, "source_name": attest.source_name, "source_provider_id": attest.source_provider_id},
                ip_address=request.client.host if request.client else None,
                user_agent=request.headers.get("user-agent"),
            )

    return {
        "attestation": to_dict(attest),
        "control_ids_attested": attest.control_ids,
        "message": (
            f"Attestation created. {len(attest.control_ids)} control(s) now show "
            f"Attested Third-Party coverage. Expires in {attest.validity_days} days."
        ),
    }


@router.get(
    "/organizations/{org_id}/attestations",
    summary="List all attestations for an org",
)
async def list_org_attestations(
    org_id: str,
    request: Request,
    status: Optional[str] = None,        # "active" | "expired" | "revoked"
    include_expired: bool = False,
):
    """
    Return all attestations for an organization.
    Refreshes expiry status before returning.
    """
    await _require_org_access(request, org_id)
    pool = getattr(request.app.state, "db_pool", None)
    if pool is None:
        results = list((_attestations_fallback.get(org_id) or {}).values())
    else:
        async with pool.acquire() as conn:  # type: asyncpg.Connection
            rows = await list_attestations(conn, org_id=org_id, status=status, include_expired=include_expired)
        results = [_serialize_attestation_row(r) for r in rows]

    # Apply filters for demo fallback (DB query already handles most filtering)
    if status:
        results = [a for a in results if a.get("status") == status]
    if not include_expired and not status:
        results = [a for a in results if a.get("status") != "expired"]

    # Sort: active first, then by expiry date ascending
    results.sort(key=lambda a: (
        0 if a["status"] == "active" else 1 if a["status"] == "expired" else 2,
        a["expires_at"] or "",
    ))

    active_count  = sum(1 for a in results if a["status"] == "active")
    expired_count = sum(1 for a in results if a["status"] == "expired")
    revoked_count = sum(1 for a in results if a["status"] == "revoked")

    return {
        "org_id": org_id,
        "attestations": results,
        "total": len(results),
        "active": active_count,
        "expired": expired_count,
        "revoked": revoked_count,
    }


@router.get(
    "/organizations/{org_id}/attestations/expiring",
    summary="List attestations expiring soon",
)
async def list_expiring_attestations(org_id: str, request: Request):
    """Return active attestations that expire within the warning window (default 14 days)."""
    await _require_org_access(request, org_id)
    pool = getattr(request.app.state, "db_pool", None)
    if pool is None:
        rows = list((_attestations_fallback.get(org_id) or {}).values())
        decorated = [_serialize_attestation_row(r) for r in rows]
    else:
        async with pool.acquire() as conn:  # type: asyncpg.Connection
            rows = await list_attestations(conn, org_id=org_id, status=None, include_expired=True)
        decorated = [_serialize_attestation_row(r) for r in rows]

    expiring = [a for a in decorated if a.get("status") == "active" and a.get("expiring_soon")]
    expiring.sort(key=lambda a: a.get("days_until_expiry") or 999999)
    return {"org_id": org_id, "expiring": expiring, "total": len(expiring)}


@router.get(
    "/organizations/{org_id}/attestations/recommendations",
    summary="Suggest grouped attestations for failing controls",
)
def get_attestation_recommendations(org_id: str, control_ids: str = ""):
    """
    Given a comma-separated list of failing/unknown control IDs, suggest
    which third-party providers could cover them via grouped attestation.
    """
    ids = [c.strip() for c in control_ids.split(",") if c.strip()] if control_ids else []
    if not ids:
        return {"recommendations": [], "message": "Provide control_ids as a comma-separated query parameter."}

    groups = recommend_attestation_groups(ids)

    return {
        "failing_control_ids": ids,
        "recommendations": [
            {
                "provider": serialize_provider(g["provider"]),
                "covered_controls": g["covered_controls"],
                "coverage_count": g["coverage_count"],
                "message": (
                    f"{g['provider'].name} could cover {g['coverage_count']} of your "
                    f"failing control(s) with one attestation."
                ),
            }
            for g in groups
        ],
        "total": len(groups),
    }


@router.get(
    "/organizations/{org_id}/attestations/{attest_id}",
    summary="Get one attestation",
)
async def get_org_attestation(org_id: str, attest_id: str, request: Request):
    """Return a single attestation record with current status."""
    await _require_org_access(request, org_id)
    pool = getattr(request.app.state, "db_pool", None)
    if pool is None:
        attest = (_attestations_fallback.get(org_id) or {}).get(attest_id)
    else:
        async with pool.acquire() as conn:  # type: asyncpg.Connection
            attest = await get_attestation(conn, org_id=org_id, attest_id=attest_id)
    if not attest:
        raise HTTPException(status_code=404, detail=f"Attestation '{attest_id}' not found")
    return _serialize_attestation_row(attest)


@router.post(
    "/organizations/{org_id}/attestations/{attest_id}/revoke",
    summary="Revoke an attestation",
)
async def revoke_org_attestation(org_id: str, attest_id: str, payload: RevokeRequest, request: Request):
    """
    Revoke an attestation. Sets status=REVOKED with revoked_at timestamp.
    Does not delete the record — preserves full audit history.
    The calling system should re-evaluate affected controls after revocation.
    """
    org_user = await _require_org_access(request, org_id)
    revoked_by_name = (org_user.get("name") if org_user else None) or payload.revoked_by_name
    revoked_by_user_id = org_user["id"] if org_user else None

    if not revoked_by_name:
        raise HTTPException(status_code=422, detail="Revoker identity is required")

    pool = getattr(request.app.state, "db_pool", None)
    if pool is None:
        attest = (_attestations_fallback.get(org_id) or {}).get(attest_id)
        if not attest:
            raise HTTPException(status_code=404, detail=f"Attestation '{attest_id}' not found")
        if attest.get("status") == "revoked":
            raise HTTPException(status_code=409, detail="Attestation is already revoked.")
        attest = {**attest, "status": "revoked", "revoked_at": datetime.now(tz=timezone.utc).isoformat(), "revoked_by_name": revoked_by_name, "revoke_reason": payload.reason}
        _attestations_fallback.setdefault(org_id, {})[attest_id] = attest
        affected = attest.get("control_ids") or []
        return {
            "attestation_id": attest_id,
            "status": "revoked",
            "revoked_at": attest.get("revoked_at"),
            "revoked_by_name": revoked_by_name,
            "affected_controls": affected,
            "message": (
                f"Attestation revoked. {len(affected)} control(s) will revert "
                "to unverified status. Re-attest or connect an integration to restore coverage."
            ),
        }

    async with pool.acquire() as conn:  # type: asyncpg.Connection
        updated = await revoke_attestation_row(
            conn,
            org_id=org_id,
            attest_id=attest_id,
            revoked_by_user_id=revoked_by_user_id,
            revoked_by_name=revoked_by_name,
            reason=payload.reason,
        )
        if not updated:
            existing = await get_attestation(conn, org_id=org_id, attest_id=attest_id)
            if not existing:
                raise HTTPException(status_code=404, detail=f"Attestation '{attest_id}' not found")
            raise HTTPException(status_code=409, detail="Attestation is already revoked.")
        await write_audit_log(
            conn,
            org_id=org_id,
            org_user_id=revoked_by_user_id,
            action="attestation.revoke",
            resource=attest_id,
            detail={"reason": payload.reason},
            ip_address=request.client.host if request.client else None,
            user_agent=request.headers.get("user-agent"),
        )

    return {
        "attestation_id": attest_id,
        "status": "revoked",
        "revoked_at": updated.get("revoked_at").isoformat() if updated.get("revoked_at") else None,
        "revoked_by_name": updated.get("revoked_by_name"),
        "message": "Attestation revoked.",
    }


@router.get(
    "/organizations/{org_id}/attestations/{attest_id}/reconfirm",
    summary="Get reconfirmation prompt for an expiring attestation",
)
async def get_reconfirm_prompt(org_id: str, attest_id: str, request: Request):
    """
    Return the context needed to reconfirm an expiring attestation.
    The client should show the original attestation context and prompt
    for a fresh ATTEST confirmation.
    """
    await _require_org_access(request, org_id)
    pool = getattr(request.app.state, "db_pool", None)
    if pool is None:
        attest = (_attestations_fallback.get(org_id) or {}).get(attest_id)
    else:
        async with pool.acquire() as conn:  # type: asyncpg.Connection
            attest = await get_attestation(conn, org_id=org_id, attest_id=attest_id)
    if not attest:
        raise HTTPException(status_code=404, detail=f"Attestation '{attest_id}' not found")
    decorated = _serialize_attestation_row(attest)
    return {
        "attestation": decorated,
        "reconfirm_required": decorated.get("status") in ("expired",) or decorated.get("expiring_soon"),
        "confirmation_phrase": CONFIRMATION_PHRASE,
        "validity_options": ALLOWED_VALIDITY_DAYS,
        "default_validity_days": DEFAULT_VALIDITY_DAYS,
    }
