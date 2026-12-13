from pathlib import Path

import pytest

from holocore.router import RouteLoopError, Router


def _fresh(router: Router, monkeypatch) -> None:
    monkeypatch.setattr(router.atlas, "freshness", lambda: {"state": "fresh", "fresh": True})


def test_router_checks_then_searches_every_source_once_in_order(tmp_path: Path, monkeypatch) -> None:
    router = Router(tmp_path)
    calls: list[str] = []
    monkeypatch.setattr(router.atlas, "freshness", lambda: calls.append("check") or {"state": "fresh", "fresh": True})
    monkeypatch.setattr(router.atlas, "search", lambda q: calls.append("atlas") or [{"id": "symbol:router", "label": "Router", "kind": "class", "source_file": "src/router.py"}])
    monkeypatch.setattr(router.archive, "search", lambda q, extra_terms=None: calls.append("archive") or [])
    monkeypatch.setattr(router.memories, "search", lambda q, world=None, sector=None: calls.append("memories") or [])

    router.search("dependency path")

    assert calls == ["check", "atlas", "archive", "memories"]
    assert router.last_plan is not None
    assert router.last_plan.use_archive and router.last_plan.use_memories


def test_router_uses_graph_context_for_one_corresponding_archive_search(tmp_path: Path, monkeypatch) -> None:
    router = Router(tmp_path)
    _fresh(router, monkeypatch)
    archive_calls: list[tuple[str, list[str]]] = []
    monkeypatch.setattr(router.atlas, "search", lambda q: [{"id": "symbol:auth", "label": "AuthService", "qualified_name": "app.auth.AuthService", "source_file": "src/auth.py", "kind": "class"}])
    monkeypatch.setattr(router.archive, "search", lambda q, extra_terms=None: archive_calls.append((q, extra_terms)) or [])

    router.search("architecture login dependency")

    assert len(archive_calls) == 1
    query, hints = archive_calls[0]
    assert query == "architecture login dependency"
    assert "AuthService" in hints and "src/auth.py" in hints


def test_router_returns_only_hits_that_are_about_the_question(tmp_path: Path, monkeypatch) -> None:
    router = Router(tmp_path)
    _fresh(router, monkeypatch)
    monkeypatch.setattr(router.atlas, "search", lambda q: [])
    monkeypatch.setattr(router.archive, "search", lambda q, extra_terms=None: [
        {"title": "queue-architecture", "path": "wiki/queue-architecture.md", "snippet": "Jobs run on Redis Streams.", "score": 9.0, "coverage": 1.0},
        {"title": "glossary", "path": "wiki/glossary.md", "snippet": "queue, deploy, label", "score": 8.0, "coverage": 0.25},
        {"title": "old-notes", "path": "wiki/old-notes.md", "snippet": "job queue", "score": 1.0, "coverage": 1.0},
    ])
    router.ensure_memory_scope()
    for kind, text in (("decision", "The job queue runs on Redis Streams."), ("fact", "The office coffee machine is descaled monthly.")):
        router.memories.ingest(text, world=router.world_id, sector="conversations", source_ref=f"t:{kind}", metadata={"memory_kind": kind})

    results = router.search("which job queue do we run?")

    assert [r.location for r in results if r.source == "ARCHIVE"] == ["wiki/queue-architecture.md"]
    assert [r.text for r in results if r.source == "MEMORIES"] == ["The job queue runs on Redis Streams."]
    router.memories.close()


def test_router_search_does_not_create_a_memory_scope(tmp_path: Path, monkeypatch) -> None:
    router = Router(tmp_path)
    _fresh(router, monkeypatch)
    monkeypatch.setattr(router.atlas, "search", lambda q: [])

    assert all(result.source == "CHECK" for result in router.search("anything at all"))
    assert router.memories.status()["worlds"] == 0
    router.memories.close()


def test_stale_atlas_is_reported_and_not_searched(tmp_path: Path, monkeypatch) -> None:
    router = Router(tmp_path)
    calls: list[str] = []
    monkeypatch.setattr(router.atlas, "freshness", lambda: calls.append("check") or {"state": "stale", "fresh": False})
    monkeypatch.setattr(router.atlas, "search", lambda q: calls.append("atlas") or [])
    monkeypatch.setattr(router.archive, "search", lambda q, extra_terms=None: calls.append("archive") or [])

    results = router.search("dependency path")

    assert calls == ["check", "archive"]
    assert any(result.source == "CHECK" and result.title == "Atlas stale" for result in results)


def test_recursive_route_is_rejected_instead_of_looping(tmp_path: Path, monkeypatch) -> None:
    router = Router(tmp_path)
    _fresh(router, monkeypatch)
    monkeypatch.setattr(router.atlas, "search", lambda q: router.search(q))

    with pytest.raises(RouteLoopError, match="recursive HoloCore route rejected"):
        router.search("dependency path")
