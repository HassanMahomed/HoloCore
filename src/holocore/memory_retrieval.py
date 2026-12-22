"""Provider-neutral scoped retrieval for project Memories.

Semantic providers are optional. The deterministic lexical scorer remains the
baseline and is also used when an embedding provider is unavailable.
"""
from __future__ import annotations

import math
import json
import os
import re
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Sequence

from .memories import MemoryShard, MemoryStore


@dataclass(frozen=True)
class RetrievalResult:
    shard: MemoryShard
    score: float
    method: str
    matched_terms: tuple[str, ...]
    similarity: float = 0.0  # Cosine similarity to the query when an embedding was compared.

    @property
    def content(self) -> str: return self.shard.content


class OpenAICompatibleEmbedder:
    """Optional OpenAI-compatible embeddings endpoint; local retrieval remains the fallback."""
    def __init__(self, base_url: str, model: str, *, api_key_env: str = "HOLOCORE_EMBEDDING_API_KEY", timeout: float = 30.0):
        self.base_url, self.model, self.api_key_env, self.timeout = base_url, model, api_key_env, timeout

    def embed_many(self, texts: Sequence[str]) -> list[Sequence[float]]:
        """Embed several texts in one request."""
        headers = {"Content-Type": "application/json"}
        key = os.getenv(self.api_key_env)
        if key: headers["Authorization"] = f"Bearer {key}"
        url = self.base_url.rstrip("/")
        if not url.endswith("/embeddings"): url += "/embeddings"
        request = urllib.request.Request(url, json.dumps({"model": self.model, "input": list(texts)}).encode(), headers=headers, method="POST")
        with urllib.request.urlopen(request, timeout=self.timeout) as response:
            data = json.loads(response.read().decode())
        return [item["embedding"] for item in sorted(data["data"], key=lambda item: item.get("index", 0))]

    def __call__(self, text: str) -> Sequence[float]:
        return self.embed_many([text])[0]


def _tokens(value: str) -> list[str]:
    return re.findall(r"[\w-]+", value.casefold(), re.UNICODE)


class MemoryRetriever:
    """Keyword search, plus meaning-based search over stored embeddings when a provider is set."""

    RRF_K = 60        # Reciprocal-rank-fusion constant: how quickly a lower rank loses weight.
    EMBED_BATCH = 64  # Memories embedded per request, and the most a single search will catch up on.
    CANDIDATES = 50

    def __init__(self, memories: MemoryStore, embedder: Callable[[str], Sequence[float]] | None = None):
        self.memories, self.embedder = memories, embedder

    @property
    def model(self) -> str:
        return str(getattr(self.embedder, "model", "custom"))

    @staticmethod
    def _cosine(a: Sequence[float], b: Sequence[float]) -> float:
        if len(a) != len(b) or not a or not any(a) or not any(b): return 0.0
        return sum(x * y for x, y in zip(a, b)) / (math.sqrt(sum(x*x for x in a)) * math.sqrt(sum(y*y for y in b)))

    def _embed(self, texts: Sequence[str]) -> list[Sequence[float] | None]:
        many = getattr(self.embedder, "embed_many", None)
        return list(many(texts)) if many else [self.embedder(text) for text in texts]

    def embed_missing(self, *, world: str, limit: int | None = None) -> int:
        """Embed and store memories that have no vector yet; returns how many were stored."""
        if self.embedder is None:
            return 0
        stored = 0
        while limit is None or stored < limit:
            batch = self.memories.unembedded(world=world, model=self.model, limit=self.EMBED_BATCH)
            if not batch:
                break
            vectors = {shard_id: vector for (shard_id, _), vector in zip(batch, self._embed([text for _, text in batch])) if vector}
            if not vectors:
                break  # The provider returned nothing usable; do not loop on the same batch.
            self.memories.store_vectors(self.model, vectors)
            stored += len(vectors)
        return stored

    def search(self, query: str, *, world: str, sector: str | None = None, limit: int = 10,
               metadata: Mapping[str, Any] | None = None, route_hint: str | None = None,
               min_score: float = 0.0) -> list[RetrievalResult]:
        query_terms = set(_tokens(query)); metadata = metadata or {}
        lexical = self.memories.search(query, world=world, sector=sector, limit=self.CANDIDATES)
        shards = {item.id: item for item in lexical}
        lexical_rank = {item.id: rank for rank, item in enumerate(lexical, start=1)}
        similarity: dict[str, float] = {}
        if self.embedder:
            try:
                self.embed_missing(world=world, limit=self.EMBED_BATCH)
                query_vector = self._embed([query])[0]
                scored = [(self._cosine(query_vector, vector), shard_id) for shard_id, vector in self.memories.vectors(world=world, model=self.model, sector=sector)]
                similarity = {shard_id: score for score, shard_id in sorted(scored, reverse=True)[: self.CANDIDATES] if score > 0}
            except (OSError, RuntimeError, ValueError, TypeError, KeyError):
                self.embedder = None  # Provider unavailable: keyword search still answers.
        semantic_rank = {shard_id: rank for rank, shard_id in enumerate(sorted(similarity, key=lambda key: (-similarity[key], key)), start=1)}
        results: list[RetrievalResult] = []
        for shard_id in {*lexical_rank, *semantic_rank}:
            item = shards.get(shard_id) or self.memories.get_shard(shard_id)
            if route_hint and item.route_hint != route_hint: continue
            if any(item.metadata.get(key) != value for key, value in metadata.items()): continue
            # Reciprocal rank fusion: a memory ranked well by either method rises, by both rises most.
            score = sum(1 / (self.RRF_K + ranks[shard_id]) for ranks in (lexical_rank, semantic_rank) if shard_id in ranks)
            method = "hybrid" if shard_id in lexical_rank and shard_id in semantic_rank else ("semantic" if shard_id in semantic_rank else "lexical")
            if score >= min_score:
                results.append(RetrievalResult(item, score, method, tuple(sorted(query_terms.intersection(_tokens(item.content)))), similarity.get(shard_id, 0.0)))
        results.sort(key=lambda result: (-result.score, result.shard.id))
        return results[:limit]

    retrieve = search


AnimusRetriever = MemoryRetriever
SemanticRetriever = MemoryRetriever

__all__ = ["MemoryRetriever", "AnimusRetriever", "OpenAICompatibleEmbedder", "RetrievalResult", "SemanticRetriever"]
