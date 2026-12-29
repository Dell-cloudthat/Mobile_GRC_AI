# SecurityOS API (Backend)

This repository contains a standalone **SecurityOS** FastAPI app in `backend/securityos_main.py`.

## Run (dev)

```bash
cd backend
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt

# SecurityOS API
uvicorn backend.securityos_main:app --reload --host 0.0.0.0 --port 8001
```

## Database

SecurityOS uses **PostgreSQL** when `DATABASE_URL` is set. On startup it initializes the schema from:
- `backend/database/securityos_schema.sql`

Without `DATABASE_URL`, the SecurityOS app falls back to demo/in-memory behavior for some routes (but community features require the DB).

## Threat Intel

Threat intel sources + ingestion state are stored in:
- `intel_sources`
- `intel_items`
- `intel_ingest_runs`

Key endpoints:
- `POST /api/v1/securityos/intel/refresh?source_key=cisa_kev&force=true|false`
- `GET /api/v1/securityos/intel/feed?source_key=cisa_kev&days=<n>&limit=<n>`

## Intel Community (Public Feed)

Community endpoints:
- `GET /api/v1/securityos/community/feed` (public read)
- `GET /api/v1/securityos/community/posts/{post_id}` (public read)
- `POST /api/v1/securityos/community/posts` (auth required)
- `POST /api/v1/securityos/community/posts/{post_id}/comments` (auth required)
- `POST /api/v1/securityos/community/posts/{post_id}/verify-request` (auth required)
- `POST /api/v1/securityos/community/posts/{post_id}/verify-approve` (moderator only)

### Moderator bootstrap

Verification checkmarks require a **moderator** approval.

1) Create a user via `POST /api/v1/securityos/auth/register` (or login).
2) Get your `user.id` from `GET /api/v1/securityos/auth/me`.
3) Insert a moderator role:

```sql
INSERT INTO community_user_roles (user_id, role)
VALUES ('<user_uuid>', 'moderator')
ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role;
```

### AI-assisted verification (MVP)

Current “AI-assisted” validation is deterministic:
- CVE extraction from post text
- Cross-check against ingested **CISA KEV** items (when available)
- Always provides NVD links as citations

The checkmark is still **human-gated** (moderator approval).

