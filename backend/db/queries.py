from __future__ import annotations

import hashlib
import secrets
from datetime import datetime, timezone
from typing import Any, Optional

import asyncpg


def _now() -> datetime:
    return datetime.now(tz=timezone.utc)


def _row_to_dict(row: Optional[asyncpg.Record]) -> Optional[dict[str, Any]]:
    if row is None:
        return None
    return dict(row)


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def generate_invite_token() -> tuple[str, str]:
    """
    Returns (token_prefix, token_plaintext).
    Token plaintext is returned once; only its hash should be stored.
    """
    token = secrets.token_urlsafe(32)
    return token[:8], token


async def write_audit_log(
    conn: asyncpg.Connection,
    *,
    org_id: Optional[str],
    org_user_id: Optional[str],
    action: str,
    resource: Optional[str],
    detail: dict[str, Any],
    ip_address: Optional[str],
    user_agent: Optional[str],
) -> None:
    await conn.execute(
        "INSERT INTO audit_log (org_id, user_id, action, resource, detail, ip_address, user_agent) "
        "VALUES ($1::uuid, $2::uuid, $3, $4, $5::jsonb, $6::inet, $7)",
        org_id,
        org_user_id,
        action,
        resource,
        detail,
        ip_address,
        user_agent,
    )


async def get_user_by_email(conn: asyncpg.Connection, email: str) -> Optional[dict[str, Any]]:
    row = await conn.fetchrow(
        "SELECT id::text, email, name, password_hash, disabled_at, created_at, updated_at "
        "FROM users WHERE lower(email) = lower($1)",
        email,
    )
    return _row_to_dict(row)


async def get_user_by_id(conn: asyncpg.Connection, user_id: str) -> Optional[dict[str, Any]]:
    row = await conn.fetchrow(
        "SELECT id::text, email, name, password_hash, disabled_at, created_at, updated_at "
        "FROM users WHERE id = $1::uuid",
        user_id,
    )
    return _row_to_dict(row)


async def create_user(
    conn: asyncpg.Connection,
    *,
    email: str,
    name: Optional[str],
    password_hash: str,
) -> dict[str, Any]:
    row = await conn.fetchrow(
        "INSERT INTO users (email, name, password_hash) "
        "VALUES ($1, $2, $3) "
        "RETURNING id::text, email, name, disabled_at, created_at, updated_at",
        email,
        name,
        password_hash,
    )
    return dict(row)


async def create_org(
    conn: asyncpg.Connection,
    *,
    name: str,
    plan: str = "solo",
    is_msp: bool = False,
    msp_parent_id: Optional[str] = None,
) -> dict[str, Any]:
    row = await conn.fetchrow(
        "INSERT INTO organizations (name, plan, is_msp, msp_parent_id) "
        "VALUES ($1, $2, $3, $4::uuid) "
        "RETURNING id::text AS id, name, plan, is_msp, msp_parent_id::text AS msp_parent_id, created_at, updated_at",
        name,
        plan,
        is_msp,
        msp_parent_id,
    )
    return dict(row)

async def get_org_by_id(conn: asyncpg.Connection, *, org_id: str) -> Optional[dict[str, Any]]:
    row = await conn.fetchrow(
        "SELECT id::text AS id, name, slug, plan, is_msp, msp_parent_id::text AS msp_parent_id, "
        "industry, employee_count, email_provider, cloud_providers, sensitive_data, contact_email, notes, "
        "created_at, updated_at, deleted_at "
        "FROM organizations WHERE id = $1::uuid AND deleted_at IS NULL",
        org_id,
    )
    return _row_to_dict(row)


async def update_org_profile(
    conn: asyncpg.Connection,
    *,
    org_id: str,
    business_name: str,
    industry: str,
    employee_count: str,
    email_provider: str,
    cloud_providers: list[str],
    sensitive_data: list[str],
    regulatory_exposure: list[str],
    has_insurance: Optional[bool],
) -> dict[str, Any]:
    # Note: regulatory_exposure + has_insurance are currently not persisted in schema.
    row = await conn.fetchrow(
        "UPDATE organizations SET "
        "name = $2, industry = $3, employee_count = $4, email_provider = $5, "
        "cloud_providers = $6::jsonb, sensitive_data = $7::jsonb "
        "WHERE id = $1::uuid "
        "RETURNING id::text AS id, name, industry, employee_count, email_provider, cloud_providers, sensitive_data, updated_at",
        org_id,
        business_name,
        industry,
        employee_count,
        email_provider,
        cloud_providers,
        sensitive_data,
    )
    if not row:
        return {}
    return dict(row)


async def list_control_statuses(conn: asyncpg.Connection, *, org_id: str) -> dict[str, Any]:
    rows = await conn.fetch(
        "SELECT control_id, status, notes, evidence_source, last_checked "
        "FROM control_statuses WHERE org_id = $1::uuid",
        org_id,
    )
    statuses: dict[str, Any] = {}
    for r in rows:
        statuses[r["control_id"]] = {
            "status": r["status"],
            "notes": r["notes"],
            "evidence_source": r["evidence_source"],
            "last_checked": r["last_checked"].isoformat() if r["last_checked"] else None,
        }
    return statuses


async def upsert_control_status(
    conn: asyncpg.Connection,
    *,
    org_id: str,
    control_id: str,
    status: str,
    notes: Optional[str],
    evidence_source: str,
    updated_by: Optional[str],
) -> dict[str, Any]:
    row = await conn.fetchrow(
        "INSERT INTO control_statuses (org_id, control_id, status, notes, evidence_source, updated_by, last_checked) "
        "VALUES ($1::uuid, $2, $3, $4, $5, $6::uuid, NOW()) "
        "ON CONFLICT (org_id, control_id) DO UPDATE SET "
        "status = EXCLUDED.status, notes = EXCLUDED.notes, evidence_source = EXCLUDED.evidence_source, "
        "updated_by = EXCLUDED.updated_by, last_checked = EXCLUDED.last_checked "
        "RETURNING control_id, status, notes, evidence_source, last_checked",
        org_id,
        control_id,
        status,
        notes,
        evidence_source,
        updated_by,
    )
    return dict(row)


async def add_org_user(
    conn: asyncpg.Connection,
    *,
    org_id: str,
    user_id: str,
    email: str,
    name: Optional[str],
    role: str,
    invited_by: Optional[str] = None,
) -> dict[str, Any]:
    row = await conn.fetchrow(
        "INSERT INTO organization_users (org_id, user_id, email, name, role, invited_by, accepted_at) "
        "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::uuid, $7) "
        "ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role "
        "RETURNING id::text, org_id::text, user_id::text, email, name, role, invited_by::text, accepted_at, created_at, updated_at",
        org_id,
        user_id,
        email,
        name,
        role,
        invited_by,
        _now(),
    )
    return dict(row)


async def list_user_orgs(conn: asyncpg.Connection, *, user_id: str) -> list[dict[str, Any]]:
    rows = await conn.fetch(
        "SELECT o.id::text AS org_id, o.name AS org_name, o.plan, o.is_msp, o.msp_parent_id::text AS msp_parent_id, "
        "ou.id::text AS org_user_id, ou.role "
        "FROM organization_users ou "
        "JOIN organizations o ON o.id = ou.org_id "
        "WHERE ou.user_id = $1::uuid AND o.deleted_at IS NULL "
        "ORDER BY o.created_at ASC",
        user_id,
    )
    return [dict(r) for r in rows]

async def get_org_user(
    conn: asyncpg.Connection,
    *,
    org_id: str,
    user_id: str,
) -> Optional[dict[str, Any]]:
    row = await conn.fetchrow(
        "SELECT id::text, org_id::text, user_id::text, email, name, role, invited_by::text, "
        "accepted_at, created_at, updated_at "
        "FROM organization_users WHERE org_id = $1::uuid AND user_id = $2::uuid",
        org_id,
        user_id,
    )
    return _row_to_dict(row)


async def create_invite(
    conn: asyncpg.Connection,
    *,
    org_id: str,
    email: str,
    role: str,
    created_by_org_user_id: Optional[str],
    expires_at: Optional[datetime],
) -> dict[str, Any]:
    prefix, token = generate_invite_token()
    token_h = hash_token(token)

    row = await conn.fetchrow(
        "INSERT INTO organization_invites (org_id, email, role, token_prefix, token_hash, created_by, expires_at) "
        "VALUES ($1::uuid, $2, $3, $4, $5, $6::uuid, $7) "
        "RETURNING id::text, org_id::text, email, role, token_prefix, created_by::text, created_at, expires_at, accepted_at, revoked_at",
        org_id,
        email,
        role,
        prefix,
        token_h,
        created_by_org_user_id,
        expires_at,
    )
    result = dict(row)
    result["token"] = token
    return result


async def get_invite_by_token(conn: asyncpg.Connection, *, token: str) -> Optional[dict[str, Any]]:
    token_h = hash_token(token)
    row = await conn.fetchrow(
        "SELECT id::text, org_id::text, email, role, token_prefix, created_by::text, created_at, expires_at, "
        "accepted_at, accepted_by::text, revoked_at, revoked_by::text "
        "FROM organization_invites WHERE token_hash = $1",
        token_h,
    )
    return _row_to_dict(row)


async def accept_invite(
    conn: asyncpg.Connection,
    *,
    invite_id: str,
    accepted_by_org_user_id: str,
) -> None:
    await conn.execute(
        "UPDATE organization_invites "
        "SET accepted_at = COALESCE(accepted_at, NOW()), accepted_by = $2::uuid "
        "WHERE id = $1::uuid AND revoked_at IS NULL",
        invite_id,
        accepted_by_org_user_id,
    )


async def list_org_invites(conn: asyncpg.Connection, *, org_id: str, include_revoked: bool = False) -> list[dict[str, Any]]:
    where = "org_id = $1::uuid"
    if not include_revoked:
        where += " AND revoked_at IS NULL"

    rows = await conn.fetch(
        "SELECT id::text, org_id::text, email, role, token_prefix, created_by::text, created_at, expires_at, "
        "accepted_at, accepted_by::text, revoked_at, revoked_by::text "
        f"FROM organization_invites WHERE {where} "
        "ORDER BY created_at DESC",
        org_id,
    )
    return [dict(r) for r in rows]


async def insert_attestation(conn: asyncpg.Connection, *, attestation: dict[str, Any]) -> dict[str, Any]:
    row = await conn.fetchrow(
        "INSERT INTO attestations ("
        "id, organization_id, created_by_user_id, created_by_name, created_by_email, "
        "attestation_type, scope_type, control_ids, source_provider_id, source_name, source_description, "
        "statement, confirmation_phrase, status, effective_at, expires_at, validity_days, "
        "ip_address, user_agent, metadata"
        ") VALUES ("
        "$1, $2::uuid, $3::uuid, $4, $5, "
        "$6, $7, $8::jsonb, $9, $10, $11, "
        "$12, $13, $14, $15::timestamptz, $16::timestamptz, $17, "
        "$18::inet, $19, $20::jsonb"
        ") "
        "RETURNING id, organization_id::text AS organization_id, status, effective_at, expires_at, validity_days, created_at, updated_at",
        attestation["id"],
        attestation["organization_id"],
        attestation.get("created_by_user_id"),
        attestation["created_by_name"],
        attestation["created_by_email"],
        attestation["attestation_type"],
        attestation["scope_type"],
        attestation["control_ids"],
        attestation.get("source_provider_id"),
        attestation["source_name"],
        attestation["source_description"],
        attestation["statement"],
        attestation.get("confirmation_phrase", "ATTEST"),
        attestation.get("status", "active"),
        attestation.get("effective_at"),
        attestation.get("expires_at"),
        attestation.get("validity_days", 90),
        attestation.get("ip_address"),
        attestation.get("user_agent"),
        attestation.get("metadata", {}),
    )
    return dict(row)


async def list_attestations(conn: asyncpg.Connection, *, org_id: str, status: Optional[str], include_expired: bool) -> list[dict[str, Any]]:
    clauses = ["organization_id = $1::uuid"]
    args: list[Any] = [org_id]
    if status:
        clauses.append("status = $2")
        args.append(status)
    elif not include_expired:
        clauses.append("status != 'expired'")
    where = " AND ".join(clauses)

    rows = await conn.fetch(
        "SELECT id, organization_id::text AS organization_id, created_by_user_id::text AS created_by_user_id, "
        "created_by_name, created_by_email, attestation_type, scope_type, control_ids, source_provider_id, "
        "source_name, source_description, statement, confirmation_phrase, status, effective_at, expires_at, "
        "validity_days, created_at, updated_at, revoked_at, revoked_by_user_id::text AS revoked_by_user_id, "
        "revoked_by_name, revoke_reason, ip_address::text AS ip_address, user_agent, metadata "
        f"FROM attestations WHERE {where} ORDER BY created_at DESC",
        *args,
    )
    return [dict(r) for r in rows]


async def get_attestation(conn: asyncpg.Connection, *, org_id: str, attest_id: str) -> Optional[dict[str, Any]]:
    row = await conn.fetchrow(
        "SELECT id, organization_id::text AS organization_id, created_by_user_id::text AS created_by_user_id, "
        "created_by_name, created_by_email, attestation_type, scope_type, control_ids, source_provider_id, "
        "source_name, source_description, statement, confirmation_phrase, status, effective_at, expires_at, "
        "validity_days, created_at, updated_at, revoked_at, revoked_by_user_id::text AS revoked_by_user_id, "
        "revoked_by_name, revoke_reason, ip_address::text AS ip_address, user_agent, metadata "
        "FROM attestations WHERE organization_id = $1::uuid AND id = $2",
        org_id,
        attest_id,
    )
    return _row_to_dict(row)


async def revoke_attestation_row(
    conn: asyncpg.Connection,
    *,
    org_id: str,
    attest_id: str,
    revoked_by_user_id: Optional[str],
    revoked_by_name: str,
    reason: Optional[str],
) -> Optional[dict[str, Any]]:
    row = await conn.fetchrow(
        "UPDATE attestations SET status='revoked', revoked_at = NOW(), revoked_by_user_id = $3::uuid, "
        "revoked_by_name = $4, revoke_reason = $5 "
        "WHERE organization_id = $1::uuid AND id = $2 AND status != 'revoked' "
        "RETURNING id, organization_id::text AS organization_id, status, revoked_at, revoked_by_name, revoke_reason",
        org_id,
        attest_id,
        revoked_by_user_id,
        revoked_by_name,
        reason,
    )
    return _row_to_dict(row)

