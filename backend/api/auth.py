from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Optional

import asyncpg
from fastapi import APIRouter, HTTPException, Request, Depends
from pydantic import BaseModel, Field

from backend.auth.security import create_access_token, hash_password, verify_password
from backend.auth.deps import require_org_admin, require_user
from backend.db.pool import get_pool
from backend.db.queries import (
    accept_invite,
    add_org_user,
    create_invite,
    create_org,
    create_user,
    get_invite_by_token,
    get_user_by_email,
    list_org_invites,
    list_user_orgs,
    write_audit_log,
)


router = APIRouter(prefix="/api/v1/securityos/auth", tags=["Auth"])


class RegisterRequest(BaseModel):
    email: str = Field(..., min_length=3, max_length=320)
    password: str = Field(..., min_length=8, max_length=200)
    name: Optional[str] = Field(None, max_length=200)
    org_name: Optional[str] = Field(None, max_length=200)


class LoginRequest(BaseModel):
    email: str = Field(..., min_length=3, max_length=320)
    password: str = Field(..., min_length=1, max_length=200)


class AcceptInviteRequest(BaseModel):
    token: str = Field(..., min_length=16, max_length=2048)
    password: Optional[str] = Field(None, min_length=8, max_length=200)
    name: Optional[str] = Field(None, max_length=200)

class CreateInviteRequest(BaseModel):
    email: str = Field(..., min_length=3, max_length=320)
    role: str = Field("viewer")
    validity_days: int = Field(14, ge=1, le=90)


@router.post("/register", summary="Register a new user (optionally creates an org)")
async def register(req: RegisterRequest, request: Request):
    pool = get_pool(request)
    async with pool.acquire() as conn:  # type: asyncpg.Connection
        existing = await get_user_by_email(conn, req.email)
        if existing:
            raise HTTPException(status_code=409, detail="Email already registered")

        user = await create_user(
            conn,
            email=req.email,
            name=req.name,
            password_hash=hash_password(req.password),
        )

        if req.org_name:
            org = await create_org(conn, name=req.org_name, plan="solo", is_msp=False)
            org_user = await add_org_user(
                conn,
                org_id=org["id"],
                user_id=user["id"],
                email=user["email"],
                name=user.get("name"),
                role="owner",
            )
            await write_audit_log(
                conn,
                org_id=org["id"],
                org_user_id=org_user["id"],
                action="org.create",
                resource=org["id"],
                detail={"org_name": req.org_name, "plan": "solo"},
                ip_address=request.client.host if request.client else None,
                user_agent=request.headers.get("user-agent"),
            )

        orgs = await list_user_orgs(conn, user_id=user["id"])

    active_org_id = orgs[0]["org_id"] if orgs else None
    token = create_access_token(sub=user["id"], org_id=active_org_id)
    return {"access_token": token, "token_type": "bearer", "user": {"id": user["id"], "email": user["email"], "name": user.get("name")}, "orgs": orgs}


@router.post("/login", summary="Login and return an access token")
async def login(req: LoginRequest, request: Request):
    pool = get_pool(request)
    async with pool.acquire() as conn:
        user = await get_user_by_email(conn, req.email)
        if not user or user.get("disabled_at"):
            raise HTTPException(status_code=401, detail="Invalid credentials")
        if not verify_password(req.password, user["password_hash"]):
            raise HTTPException(status_code=401, detail="Invalid credentials")
        orgs = await list_user_orgs(conn, user_id=user["id"])

    active_org_id = orgs[0]["org_id"] if orgs else None
    token = create_access_token(sub=user["id"], org_id=active_org_id)
    return {"access_token": token, "token_type": "bearer", "user": {"id": user["id"], "email": user["email"], "name": user.get("name")}, "orgs": orgs}


@router.get("/me", summary="Get the current user and their org memberships")
async def me(request: Request, user: dict = Depends(require_user)):
    pool = get_pool(request)
    async with pool.acquire() as conn:
        orgs = await list_user_orgs(conn, user_id=user["id"])
    return {"user": {"id": user["id"], "email": user["email"], "name": user.get("name")}, "orgs": orgs}


@router.post("/accept-invite", summary="Accept an organization invite")
async def accept_invite_route(req: AcceptInviteRequest, request: Request):
    pool = get_pool(request)
    async with pool.acquire() as conn:
        invite = await get_invite_by_token(conn, token=req.token)
        if not invite:
            raise HTTPException(status_code=404, detail="Invite not found")
        if invite.get("revoked_at"):
            raise HTTPException(status_code=410, detail="Invite revoked")
        if invite.get("accepted_at"):
            raise HTTPException(status_code=409, detail="Invite already accepted")
        expires_at = invite.get("expires_at")
        if expires_at and expires_at < datetime.now(tz=timezone.utc):
            raise HTTPException(status_code=410, detail="Invite expired")

        # Ensure a user exists for the invited email
        user = await get_user_by_email(conn, invite["email"])
        if not user:
            if not req.password:
                raise HTTPException(status_code=422, detail="Password required to create a new account")
            user = await create_user(conn, email=invite["email"], name=req.name, password_hash=hash_password(req.password))

        org_user = await add_org_user(
            conn,
            org_id=invite["org_id"],
            user_id=user["id"],
            email=user["email"],
            name=user.get("name"),
            role=invite["role"],
            invited_by=invite.get("created_by"),
        )
        await accept_invite(conn, invite_id=invite["id"], accepted_by_org_user_id=org_user["id"])
        await write_audit_log(
            conn,
            org_id=invite["org_id"],
            org_user_id=org_user["id"],
            action="org.invite.accept",
            resource=invite["id"],
            detail={"email": invite["email"], "role": invite["role"]},
            ip_address=request.client.host if request.client else None,
            user_agent=request.headers.get("user-agent"),
        )
        orgs = await list_user_orgs(conn, user_id=user["id"])

    token = create_access_token(sub=user["id"], org_id=invite["org_id"])
    return {"access_token": token, "token_type": "bearer", "user": {"id": user["id"], "email": user["email"], "name": user.get("name")}, "orgs": orgs}


@router.get("/orgs/{org_id}/invites", summary="List invites for an org (admin only)")
async def list_invites(org_id: str, request: Request, _org_user: dict = Depends(require_org_admin)):
    pool = get_pool(request)
    async with pool.acquire() as conn:
        invites = await list_org_invites(conn, org_id=org_id, include_revoked=False)
    return {"org_id": org_id, "invites": invites, "total": len(invites)}


@router.post("/orgs/{org_id}/invites", summary="Create an invite for an org (admin only)")
async def create_invite_route(org_id: str, payload: CreateInviteRequest, request: Request, org_user: dict = Depends(require_org_admin)):
    expires_at = datetime.now(tz=timezone.utc) + timedelta(days=payload.validity_days)
    pool = get_pool(request)
    async with pool.acquire() as conn:
        invite = await create_invite(
            conn,
            org_id=org_id,
            email=payload.email,
            role=payload.role,
            created_by_org_user_id=org_user["id"],
            expires_at=expires_at,
        )
        await write_audit_log(
            conn,
            org_id=org_id,
            org_user_id=org_user["id"],
            action="org.invite.create",
            resource=invite["id"],
            detail={"email": payload.email, "role": payload.role, "expires_at": expires_at.isoformat()},
            ip_address=request.client.host if request.client else None,
            user_agent=request.headers.get("user-agent"),
        )
    # Return the plaintext token ONCE to deliver out-of-band (email/SMS/etc).
    return {
        "org_id": org_id,
        "invite": {k: v for k, v in invite.items() if k != "token"},
        "token": invite["token"],
        "message": "Invite created. Deliver the token out-of-band; it cannot be retrieved again.",
    }

