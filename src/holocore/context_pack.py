"""Build a compact brief from a single HoloCore search without re-querying sources."""
from __future__ import annotations

from .models import Result


def build_context(results: list[Result], project: str, max_chars: int) -> dict:
    """Keep citations with their excerpts and preserve the ranking within each source."""
    names = {"ARCHIVE": "Knowledge", "MEMORIES": "Memory", "ATLAS": "Code Map"}
    warnings = [hit.title + " — " + hit.text for hit in results if hit.source == "CHECK"]
    groups = {key: [] for key in names}
    seen = set()
    duplicates = 0
    for source in names:
        for hit in results:
            if hit.source != source:
                continue
            text = " ".join(hit.text.split())
            if not text:
                continue
            # A code symbol's 'text' may just be 'function'. Distinct locations matter.
            key = (hit.title, hit.location, text) if source == "ATLAS" else (text,)
            if key in seen:
                duplicates += 1
                continue
            seen.add(key)
            citation = " · ".join(part for part in (names[source], hit.title, hit.location) if part)
            groups[source].append((citation, text))

    # Give each source a turn before spending space on additional hits.
    brief = ""
    included = omitted = clipped = 0
    for rank in range(max(map(len, groups.values()))):
        for group in groups.values():
            if rank >= len(group):
                continue
            citation, text = group[rank]
            heading = ("\n\n" if brief else "") + citation + "\n"
            available = max_chars - len(brief) - len(heading)
            if available < min(len(text), 48):
                omitted += 1
                continue
            if len(text) > available:
                text = text[:available - 1].rstrip() + "…"
                clipped += 1
            brief += heading + text
            included += 1
    return {"project": project, "evidence": brief, "characters": len(brief), "included": included,
            "duplicates": duplicates, "omitted": omitted, "clipped": clipped, "warnings": warnings,
            "status": "ok" if included else "budget_too_small" if omitted else "no_evidence"}
