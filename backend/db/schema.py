from __future__ import annotations

from pathlib import Path

import asyncpg


_SCHEMA_PATH = Path(__file__).parent.parent / "database" / "securityos_schema.sql"


async def init_securityos_schema(pool: asyncpg.Pool) -> None:
    """
    Initialize (idempotently) the SecurityOS schema.

    This is a lightweight alternative to Alembic for MVP: the schema file uses
    CREATE TABLE IF NOT EXISTS and guarded trigger creation blocks.
    """
    sql = _SCHEMA_PATH.read_text(encoding="utf-8")
    async with pool.acquire() as conn:
        await conn.execute(sql)

