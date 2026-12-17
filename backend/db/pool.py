from __future__ import annotations

import os
from typing import Optional

import asyncpg
from fastapi import HTTPException, Request


def database_url() -> Optional[str]:
    url = os.environ.get("DATABASE_URL")
    return url.strip() if url and url.strip() else None


async def create_pool() -> Optional[asyncpg.Pool]:
    url = database_url()
    if not url:
        return None
    return await asyncpg.create_pool(url, min_size=1, max_size=10, command_timeout=30)


async def close_pool(pool: Optional[asyncpg.Pool]) -> None:
    if pool is None:
        return
    await pool.close()


def get_pool(request: Request) -> asyncpg.Pool:
    pool = getattr(request.app.state, "db_pool", None)
    if pool is None:
        raise HTTPException(status_code=503, detail="Database not configured (DATABASE_URL not set)")
    return pool

