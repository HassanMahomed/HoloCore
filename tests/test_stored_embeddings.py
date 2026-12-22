"""Embeddings are computed once, stored, and combined with keyword ranking."""
from pathlib import Path

import pytest

from holocore.memories import MemoryStore
from holocore.memory_retrieval import MemoryRetriever
from holocore.router import Router

# A toy embedding space: axis 0 is "storage", axis 1 is "sign-in", axis 2 is everything else.
SPACE = {
    "We decided to use PostgreSQL for the shipment store.": [1.0, 0.0, 0.0],
    "Authentication uses JWT access tokens.": [0.0, 1.0, 0.0],
    "The office coffee machine is descaled monthly.": [0.0, 0.0, 1.0],
    "where do we keep delivery records?": [0.9, 0.1, 0.0],
    "how do people sign in?": [0.1, 0.9, 0.0],
}


class CountingEmbedder:
    model = "toy"

    def __init__(self):
        self.calls: list[str] = []
        self.fail = False

    def __call__(self, text: str):
        if self.fail:
            raise OSError("provider down")
        self.calls.append(text)
        return SPACE.get(text, [0.0, 0.0, 1.0])


@pytest.fixture
def store(tmp_path: Path):
    memories = MemoryStore(tmp_path / "animus.db")
    memories.create_world("w")
    memories.create_sector("w", "conversations")
    for index, text in enumerate(list(SPACE)[:3]):
        memories.ingest(text, world="w", sector="conversations", source_ref=f"t:{index}")
    yield memories
    memories.close()


def test_stored_text_is_embedded_once_across_searches(store):
    embedder = CountingEmbedder()
    retriever = MemoryRetriever(store, embedder)
    first = retriever.search("where do we keep delivery records?", world="w")
    second = retriever.search("how do people sign in?", world="w")
    assert first[0].content.startswith("We decided to use PostgreSQL") and first[0].method == "semantic"
    assert second[0].content.startswith("Authentication uses JWT")
    # Three memories embedded once, plus one call per query.
    assert len(embedder.calls) == 5
    assert retriever.embed_missing(world="w") == 0


def test_a_memory_found_by_words_and_meaning_ranks_first(store):
    retriever = MemoryRetriever(store, CountingEmbedder())
    hits = retriever.search("PostgreSQL shipment store", world="w")
    assert hits[0].method in {"hybrid", "lexical"} and "PostgreSQL" in hits[0].content


def test_forgetting_a_memory_removes_its_embedding(store):
    retriever = MemoryRetriever(store, CountingEmbedder())
    retriever.embed_missing(world="w")
    target = store.search("PostgreSQL", world="w")[0].id
    store.forget(target, world="w")
    assert target not in {shard_id for shard_id, _ in store.vectors(world="w", model="toy")}
    assert store.search("PostgreSQL", world="w") == []


def test_provider_failure_falls_back_to_keyword_search(store):
    embedder = CountingEmbedder()
    embedder.fail = True
    hits = MemoryRetriever(store, embedder).search("PostgreSQL", world="w")
    assert hits and hits[0].method == "lexical"


def test_router_returns_a_paraphrase_match_only_with_embeddings(tmp_path: Path, monkeypatch):
    router = Router(tmp_path)
    monkeypatch.setattr(router.atlas, "freshness", lambda: {"state": "fresh", "fresh": True})
    monkeypatch.setattr(router.atlas, "search", lambda q: [])
    router.ensure_memory_scope()
    for index, text in enumerate(list(SPACE)[:3]):
        router.memories.ingest(text, world=router.world_id, sector="conversations", source_ref=f"t:{index}")
    question = "where do we keep delivery records?"

    assert [r for r in router.search(question) if r.source == "MEMORIES"] == []

    router.retriever.embedder = CountingEmbedder()
    found = [r.text for r in router.search(question) if r.source == "MEMORIES"]
    assert found == ["We decided to use PostgreSQL for the shipment store."]
    router.memories.close()
