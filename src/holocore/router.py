from __future__ import annotations

from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .memories import MemoryStore
from .archive import ArchiveView
from .atlas import Atlas
from .config import Config
from .models import Result
from .memory_retrieval import MemoryRetriever, OpenAICompatibleEmbedder
from .text_search import coverage


class RouteLoopError(RuntimeError):
    """Raised when a unified search attempts to route back into itself."""


@dataclass(frozen=True)
class RoutePlan:
    """A checked, immutable execution plan for one unified search."""

    query: str
    world: str
    folders_ready: bool
    missing_paths: tuple[str, ...]
    atlas_state: str
    atlas_fresh: bool
    use_atlas: bool
    use_archive: bool
    use_memories: bool
    phases: tuple[str, ...]

    @property
    def use_animus(self) -> bool:
        """Compatibility alias for callers using the pre-v1 field name."""
        return self.use_memories


_ROUTE_STACK: ContextVar[tuple[tuple[str, str], ...]] = ContextVar("holocore_route_stack", default=())


class Router:
    """Check-first router; selected subsystems execute once without recursion."""

    # Every source is searched once per request. A Knowledge or Memories hit is returned only
    # when it covers enough of the question, so code questions stay small without keyword gates.
    MIN_COVERAGE = 0.5
    MIN_RELATIVE_SCORE = 0.5
    MAX_ATLAS_RESULTS = 3
    MAX_ARCHIVE_RESULTS = 2
    MAX_ARCHIVE_SNIPPET_CHARS = 400
    MAX_MEMORY_RESULTS = 3
    MAX_MEMORY_SNIPPET_CHARS = 300
    # A recorded decision or preference is worth more than a session summary or a raw source chunk.
    MEMORY_KIND_WEIGHT = {"decision": 1.3, "preference": 1.15, "fact": 1.0, "entity": 0.8, "summary": 0.8}
    RAW_SOURCE_WEIGHT = 0.6

    def __init__(self, root: Path, config: Config | None = None):
        self.root = root.resolve()
        self.config = config or Config.load(root=self.root)
        self.archive = ArchiveView(self.config.vault, index_path=self.config.state_dir / "knowledge-index.db")
        self.atlas = Atlas(
            self.root,
            output=self.config.atlas_graph_path,
            runtime_output=self.config.atlas_path,
            knowledge_roots={"archive": self.config.vault},
        )
        self.memories = MemoryStore(self.config.memory_path)
        self.animus = self.memories  # v1 compatibility alias
        embedding = (self.config.llm or {}).get("embedding") if self.config.llm else None
        self.retriever = MemoryRetriever(self.memories, OpenAICompatibleEmbedder(str(embedding["base_url"]), str(embedding["model"])) if isinstance(embedding, dict) and embedding.get("base_url") and embedding.get("model") else None)
        # How alike a memory must be to the question (0 to 1) to count as relevant with no shared words.
        self.min_similarity = float(embedding.get("min_similarity", 0.5)) if isinstance(embedding, dict) else 0.5
        self.world_id = self.config.world_id or self.root.name
        self.last_plan: RoutePlan | None = None

    def ensure_memory_scope(self) -> None:
        """Create the active Memories scope only immediately before a memory write/read."""
        self.memories.create_world(self.world_id, self.root.name, {"root": str(self.root)})
        for sector in ("general", "project", "conversations", "sources"):
            self.memories.create_sector(self.world_id, sector)

    def plan(self, query: str, world: str | None = None, *, atlas_status: dict[str, Any] | None = None) -> RoutePlan:
        """Check required folders and Atlas freshness before building a read route.

        A caller that has just checked freshness passes ``atlas_status`` so it is not computed twice.
        """
        scope = world or self.world_id
        required_paths = (self.config.state_dir, self.config.vault)
        missing_paths = tuple(str(path) for path in required_paths if not path.is_dir())
        atlas_status = atlas_status or self.atlas.freshness()
        plan = RoutePlan(
            query=query,
            world=scope,
            folders_ready=not missing_paths,
            missing_paths=missing_paths,
            atlas_state=str(atlas_status.get("state", "unknown")),
            atlas_fresh=bool(atlas_status.get("fresh")),
            use_atlas=bool(atlas_status.get("fresh")),
            use_archive=True,
            use_memories=True,
            phases=("check", "atlas", "archive", "memories", "sources"),
        )
        self.last_plan = plan
        return plan

    @classmethod
    def _relevant(cls, scored: list[tuple[float, float, Any]], limit: int) -> list[Any]:
        """Keep ranked (score, coverage, hit) entries that are about the question."""
        best = max((score for score, _, _ in scored), default=0.0)
        kept = [hit for score, covered, hit in scored
                if covered >= cls.MIN_COVERAGE and score >= best * cls.MIN_RELATIVE_SCORE]
        return kept[:limit]

    def _memory_hits(self, query: str, scope: str) -> list[tuple[float, float, Any]]:
        try:
            if self.retriever.embedder is None:
                hits = self.memories.search(query, world=scope)
                scored = [(float(hit.score), coverage(query, str(hit.content)), hit) for hit in hits]
            else:
                # With embeddings, a memory also counts as relevant when its meaning is close enough.
                scored = [
                    (hit.score, max(coverage(query, hit.content), 1.0 if hit.similarity >= self.min_similarity else 0.0), hit.shard)
                    for hit in self.retriever.search(query, world=scope)
                ]
        except KeyError:  # Nothing has been remembered for this project yet; reading must not create it.
            return []
        return sorted(((score * self._memory_weight(hit), covered, hit) for score, covered, hit in scored), key=lambda item: -item[0])

    def _memory_weight(self, hit: Any) -> float:
        if hit.route_hint == "raw-source":
            return self.RAW_SOURCE_WEIGHT
        return self.MEMORY_KIND_WEIGHT.get(str(hit.metadata.get("memory_kind", "")), 1.0)

    def search(self, query: str, world: str | None = None, *, atlas_status: dict[str, Any] | None = None) -> list[Result]:
        scope = world or self.world_id
        route_key = (query.casefold(), scope.casefold())
        stack = _ROUTE_STACK.get()
        if route_key in stack:
            raise RouteLoopError(f"recursive HoloCore route rejected for query: {query}")
        token = _ROUTE_STACK.set((*stack, route_key))
        try:
            plan = self.plan(query, scope, atlas_status=atlas_status)
            results: list[Result] = []
            if not plan.folders_ready:
                results.append(Result("CHECK", "Required folders missing", "Run holocore init before relying on project knowledge.", "; ".join(plan.missing_paths)))
            atlas_hits: list[dict[str, Any]] = []
            if plan.use_atlas:
                atlas_hits = self.atlas.search(query)[: self.MAX_ATLAS_RESULTS]
                for hit in atlas_hits:
                    results.append(Result("ATLAS", hit.get("label", hit["id"]), hit.get("kind", "signal"), hit.get("source_file", "")))
            else:
                results.append(Result("CHECK", f"Atlas {plan.atlas_state}", "Run atlas-refresh before relying on structural context.", str(self.atlas.output)))

            # Code Map names widen the Knowledge search; relevance is still judged against the question itself.
            hints = [str(hit.get(field, "")) for hit in atlas_hits for field in ("label", "qualified_name", "source_file") if hit.get(field)]
            archive_hits = self.archive.search(query, extra_terms=hints)
            scored = [(float(hit.get("score", 0.0)), float(hit.get("coverage", 0.0)), hit) for hit in archive_hits]
            for hit in self._relevant(scored, self.MAX_ARCHIVE_RESULTS):
                results.append(Result("ARCHIVE", hit["title"], str(hit.get("snippet", ""))[: self.MAX_ARCHIVE_SNIPPET_CHARS], hit["path"]))

            for hit in self._relevant(self._memory_hits(query, scope), self.MAX_MEMORY_RESULTS):
                source = hit.provenance[0].source_ref if hit.provenance else ""
                results.append(Result("MEMORIES", f"Memory {hit.id}", str(hit.content)[: self.MAX_MEMORY_SNIPPET_CHARS], source))
            return results
        finally:
            _ROUTE_STACK.reset(token)


__all__ = ["RouteLoopError", "RoutePlan", "Router"]
