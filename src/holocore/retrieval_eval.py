"""Measure retrieval quality and latency against a fixed corpus and golden queries.

The corpus is loaded into a throwaway folder, never into the user's Home.
"""
from __future__ import annotations

import json
import statistics
import tempfile
import time
from pathlib import Path
from typing import Any, Callable

from .config import Config
from .router import Router

TOP_K = 3


def _rank(returned: list[str], expected: list[str]) -> int | None:
    """1-based position of the first expected item, or None when absent."""
    for position, item in enumerate(returned, start=1):
        if item in expected:
            return position
    return None


def _summary(rows: list[dict[str, Any]]) -> dict[str, Any]:
    if not rows:
        return {"queries": 0}
    ranks = [row["rank"] for row in rows]
    times = sorted(row["ms"] for row in rows)
    by_category: dict[str, list[int | None]] = {}
    for row in rows:
        by_category.setdefault(row["category"], []).append(row["rank"])
    return {
        "queries": len(rows),
        "recall_at_1": round(sum(rank == 1 for rank in ranks) / len(rows), 3),
        "recall_at_3": round(sum(rank is not None for rank in ranks) / len(rows), 3),
        "mrr": round(sum(1 / rank for rank in ranks if rank) / len(rows), 3),
        "p50_ms": round(statistics.median(times), 2),
        "p95_ms": round(times[min(len(times) - 1, int(len(times) * 0.95))], 2),
        "recall_at_3_by_category": {
            name: round(sum(rank is not None for rank in values) / len(values), 3)
            for name, values in sorted(by_category.items())
        },
        "missed": [row["id"] for row in rows if row["rank"] is None],
    }


def _measure(queries: list[dict[str, Any]], expected_key: str, search: Callable[[str], list[str]]) -> dict[str, Any]:
    rows = []
    for item in queries:
        expected = item[expected_key]
        if not expected:
            continue
        started = time.perf_counter()
        returned = search(item["query"])
        elapsed = (time.perf_counter() - started) * 1000
        rows.append({"id": item["id"], "category": item["category"], "rank": _rank(returned, expected), "ms": elapsed})
    return _summary(rows)


def run(corpus_dir: str | Path) -> dict[str, Any]:
    """Load the corpus into a temporary project and score every search surface."""
    corpus_dir = Path(corpus_dir)
    corpus = json.loads((corpus_dir / "corpus.json").read_text(encoding="utf-8"))
    queries = json.loads((corpus_dir / "golden.json").read_text(encoding="utf-8"))["queries"]

    with tempfile.TemporaryDirectory(prefix="holocore-eval-", ignore_cleanup_errors=True) as temporary:
        base = Path(temporary)
        root, vault, state = base / "project", base / "knowledge", base / "state"
        for relative, text in corpus.get("source_files", {}).items():
            target = root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text, encoding="utf-8")
        for note in corpus["notes"]:
            target = vault / note["path"]
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(note["body"], encoding="utf-8")
        state.mkdir(parents=True)

        router = Router(root, Config(vault=vault, state_dir=state))
        try:
            router.ensure_memory_scope()
            world = router.world_id
            key_by_id: dict[str, str] = {}
            for memory in corpus["memories"]:
                raw = memory["kind"] == "raw"
                shard = router.memories.ingest(
                    memory["content"], world=world, sector="sources" if raw else "conversations",
                    source_ref=f"eval:{memory['key']}",
                    route_hint="raw-source" if raw else "distilled-memory",
                    metadata={"memory_kind": memory["kind"]},
                )
                key_by_id[shard.id] = memory["key"]
            router.atlas.refresh()

            def memory_search(query: str) -> list[str]:
                return [key_by_id[hit.id] for hit in router.memories.search(query, world=world, limit=TOP_K)]

            def knowledge_search(query: str) -> list[str]:
                return [hit["path"] for hit in router.archive.search(query, limit=TOP_K)]

            payload_chars: list[int] = []

            def routed(query: str) -> list[str]:
                found = []
                results = router.search(query)
                payload_chars.append(sum(len(r.source) + len(r.title) + len(r.text) + len(r.location) for r in results))
                for result in results:
                    if result.source == "ARCHIVE":
                        found.append(result.location)
                    elif result.source == "MEMORIES":
                        found.append(key_by_id.get(result.title.removeprefix("Memory "), ""))
                return found

            def routed_memories(query: str) -> list[str]:
                return [item for item in routed(query) if not item.endswith(".md")]

            # Position is not meaningful across sources, so the router reports presence only.
            everything = [{**item, "any": [*item["memories"], *item["notes"]]} for item in queries]
            router_any = _measure(everything, "any", routed)
            average_payload = round(sum(payload_chars) / len(payload_chars))
            router_memory = _measure(queries, "memories", routed_memories)
            report = {
                "corpus": {"memories": len(corpus["memories"]), "notes": len(corpus["notes"]), "queries": len(queries)},
                "memories": _measure(queries, "memories", memory_search),
                "knowledge": _measure(queries, "notes", knowledge_search),
                "router": {
                    "queries": router_any["queries"],
                    "answered": router_any["recall_at_3"],
                    "expected_memory_returned": router_memory["recall_at_3"],
                    "memory_missed": router_memory["missed"],
                    "average_payload_chars": average_payload,
                    "p50_ms": router_any["p50_ms"],
                    "p95_ms": router_any["p95_ms"],
                    "missed": router_any["missed"],
                },
            }
        finally:
            router.memories.close()
    return report


def format_report(report: dict[str, Any]) -> str:
    lines = [
        f"Corpus: {report['corpus']['memories']} memories, {report['corpus']['notes']} notes, {report['corpus']['queries']} queries",
        "",
    ]
    for name in ("memories", "knowledge"):
        part = report[name]
        lines.append(
            f"{name.capitalize():10} recall@1 {part['recall_at_1']:.3f}  recall@3 {part['recall_at_3']:.3f}  "
            f"MRR {part['mrr']:.3f}  p50 {part['p50_ms']} ms  p95 {part['p95_ms']} ms  ({part['queries']} queries)"
        )
        lines.append("           by category: " + ", ".join(f"{key} {value:.2f}" for key, value in part["recall_at_3_by_category"].items()))
        lines.append("           missed: " + (", ".join(part["missed"]) or "none"))
    router = report["router"]
    lines.append(
        f"{'Router':10} answered {router['answered']:.3f}  expected memory returned {router['expected_memory_returned']:.3f}  "
        f"p50 {router['p50_ms']} ms  p95 {router['p95_ms']} ms  ({router['queries']} queries)"
    )
    lines.append(f"           average payload: {router['average_payload_chars']} characters per query")
    lines.append("           missed: " + (", ".join(router["missed"]) or "none"))
    lines.append("           expected memory missed: " + (", ".join(router["memory_missed"]) or "none"))
    return "\n".join(lines)


__all__ = ["format_report", "run"]
