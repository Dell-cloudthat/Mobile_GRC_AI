from __future__ import annotations

from typing import Optional

import asyncpg
from fastapi import Depends, HTTPException, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from backend.auth.security import decode_access_token
from backend.db.pool import get_pool
from backend.db.queries import get_user_by_id, get_org_user


_bearer = HTTPBearer(auto_error=False)


async def require_user(
    request: Request,
    creds: Optional[HTTPAuthorizationCredentials] = Depends(_bearer),
) -> dict:
    if creds is None or not creds.credentials:
        raise HTTPException(status_code=401, detail="Missing Authorization bearer token")

    try:
        payload = decode_access_token(creds.credentials)
    except ValueError:
        raise HTTPException(status_code=401, detail="Invalid token")

    user_id = payload.get("sub")
    if not user_id:
        raise HTTPException(status_code=401, detail="Invalid token payload")

    pool = get_pool(request)
    async with pool.acquire() as conn:  # type: asyncpg.Connection
        user = await get_user_by_id(conn, user_id)
        if not user or user.get("disabled_at"):
            raise HTTPException(status_code=401, detail="User not found or disabled")
        return user


async def require_org_user_role(
    request: Request,
    org_id: str,
    user: dict = Depends(require_user),
    allowed_roles: Optional[set[str]] = None,
) -> dict:
    pool = get_pool(request)
    async with pool.acquire() as conn:
        org_user = await get_org_user(conn, org_id=org_id, user_id=user["id"])

    if not org_user:
        raise HTTPException(status_code=403, detail="No access to organization")

    if allowed_roles and org_user["role"] not in allowed_roles:
        raise HTTPException(status_code=403, detail="Insufficient role for this action")

    return org_user


async def require_org_user(request: Request, org_id: str, user: dict = Depends(require_user)) -> dict:
    return await require_org_user_role(request, org_id, user=user, allowed_roles=None)


async def require_org_admin(request: Request, org_id: str, user: dict = Depends(require_user)) -> dict:
    return await require_org_user_role(request, org_id, user=user, allowed_roles={"owner", "admin"})

