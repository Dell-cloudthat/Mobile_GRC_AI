from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timezone
from typing import Any, Optional

import httpx


KEV_URL = "https://raw.githubusercontent.com/cisagov/kev-data/main/known_exploited_vulnerabilities.json"


def _parse_date(value: Optional[str]) -> Optional[date]:
    if not value:
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None


def _parse_dt_from_date(value: Optional[str]) -> Optional[datetime]:
    d = _parse_date(value)
    if not d:
        return None
    return datetime(d.year, d.month, d.day, tzinfo=timezone.utc)


@dataclass(frozen=True)
class KevItem:
    cve_id: str
    vendor_project: str
    product: str
    vulnerability_name: str
    date_added: Optional[str]
    short_description: str
    required_action: str
    due_date: Optional[str]
    known_ransomware_campaign_use: str
    notes: str
    raw: dict[str, Any]

    @property
    def published_at(self) -> Optional[datetime]:
        return _parse_dt_from_date(self.date_added)

    @property
    def due_date_parsed(self) -> Optional[date]:
        return _parse_date(self.due_date)


async def fetch_kev_catalog(*, timeout_s: float = 20.0) -> list[KevItem]:
    async with httpx.AsyncClient(timeout=timeout_s, follow_redirects=True) as client:
        res = await client.get(KEV_URL, headers={"Accept": "application/json"})
        res.raise_for_status()
        data = res.json()

    vulns = data.get("vulnerabilities") or []
    items: list[KevItem] = []
    for v in vulns:
        cve = (v.get("cveID") or "").strip()
        if not cve:
            continue
        items.append(
            KevItem(
                cve_id=cve,
                vendor_project=(v.get("vendorProject") or "").strip(),
                product=(v.get("product") or "").strip(),
                vulnerability_name=(v.get("vulnerabilityName") or "").strip(),
                date_added=(v.get("dateAdded") or "").strip() or None,
                short_description=(v.get("shortDescription") or "").strip(),
                required_action=(v.get("requiredAction") or "").strip(),
                due_date=(v.get("dueDate") or "").strip() or None,
                known_ransomware_campaign_use=(v.get("knownRansomwareCampaignUse") or "").strip(),
                notes=(v.get("notes") or "").strip(),
                raw=v,
            )
        )
    return items

