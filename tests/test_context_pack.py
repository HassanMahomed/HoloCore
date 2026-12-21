import json

import pytest

from holocore.context_pack import build_context
from holocore.engine import HoloCoreEngine
from holocore.mcp_server import TOOLS, call
from holocore.models import Result


def test_context_budget_and_citations():
    results = [Result("CHECK", "Missing", "Check the folder", ""),
               Result("ATLAS", "Queue", "class", "queue.py"),
               Result("ATLAS", "Retry", "class", "retry.py"),
               Result("ARCHIVE", "Queue policy", "Use Redis", "queue.md"),
               Result("MEMORIES", "Memory 1", "Use   Redis", "session"),
               Result("MEMORIES", "Memory 2", "Timeout " * 50, "other")]
    short = build_context(results, "one", 256)
    assert short["characters"] == len(short["evidence"]) <= 256
    assert short["duplicates"] == short["clipped"] == 1
    assert "queue.md" in short["evidence"] and "Memory 2" in short["evidence"]
    assert short["warnings"] and "Memory 1" not in short["evidence"]
    assert build_context(results, "one", 1600)["included"] == 4
    assert build_context(results[:1], "one", 256)["status"] == "no_evidence"
    assert build_context([Result("MEMORIES", "m", "x", "a" * 300)], "one", 256)["status"] == "budget_too_small"


def test_context_mcp_reruns_once_per_request_and_uses_active_project(tmp_path, monkeypatch):
    engine = HoloCoreEngine(tmp_path)
    monkeypatch.setattr(engine, "ensure_atlas", lambda: {"fresh": True})
    engine._inbox_synced = True
    calls = []

    def search(query, world, atlas_status=None):
        calls.append((query, world))
        return [Result("ARCHIVE", "policy", str(len(calls)), "policy.md")]

    monkeypatch.setattr(engine.router, "search", search)
    assert any(t["name"] == "holocore_context" for t in TOOLS)
    for n in (1, 2):
        pack = call(engine, "holocore_context", {"query": "policy"})
        assert pack["project"] == engine.router.world_id
        assert pack["evidence"].endswith(str(n))
    for bad in (0, 255, 12001, "256", None):
        with pytest.raises(ValueError):
            engine.context("policy", bad)
    assert calls == [("policy", None)] * 2
    engine.router.memories.close()


def test_context_cli(tmp_path, monkeypatch, capsys):
    from holocore.cli import main
    monkeypatch.setattr("sys.argv", ["holocore", "--root", str(tmp_path), "context", "retry", "--max-chars", "350"])
    monkeypatch.setattr(HoloCoreEngine, "search", lambda self, query: [Result("ATLAS", query, "function", "a.py")])
    assert main() == 0
    assert "retry" in json.loads(capsys.readouterr().out)["evidence"]
