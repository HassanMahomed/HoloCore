"""Time memory ingest and search as the store grows. Not part of the test suite.

Usage: python benchmarks/scale_search.py [sizes...]     (default: 1000 10000 50000)
"""
from __future__ import annotations

import random
import statistics
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from holocore.memories import MemoryStore  # noqa: E402

WORDS = (
    "parcel route courier label webhook queue database deploy token cache retry worker schema index "
    "migration timeout latency bucket region tenant invoice customer address barcode scanner batch "
    "report export import session cookie header payload gateway limit backoff ledger audit snapshot"
).split()
QUERIES = ("webhook retry backoff", "what did we decide about the database schema", "courier address cache", "zebra printer")


def sentence(rng: random.Random, number: int) -> str:
    return f"Note {number}: " + " ".join(rng.choice(WORDS) for _ in range(rng.randint(12, 40))) + "."


def measure(size: int) -> str:
    rng = random.Random(size)
    with tempfile.TemporaryDirectory(prefix="holocore-scale-", ignore_cleanup_errors=True) as temporary:
        store = MemoryStore(Path(temporary) / "animus.db")
        try:
            store.create_world("bench", "bench", {})
            store.create_sector("bench", "general")
            started = time.perf_counter()
            for number in range(size):
                store.ingest(sentence(rng, number), world="bench", sector="general", source_ref=f"bench:{number}")
            ingest = time.perf_counter() - started
            timings = []
            for _ in range(5):
                for query in QUERIES:
                    started = time.perf_counter()
                    store.search(query, world="bench", limit=10)
                    timings.append((time.perf_counter() - started) * 1000)
            timings.sort()
        finally:
            store.close()
    return (
        f"{size:>7} memories  ingest {ingest:7.1f} s ({ingest / size * 1000:5.2f} ms each)  "
        f"search p50 {statistics.median(timings):8.1f} ms  p95 {timings[int(len(timings) * 0.95) - 1]:8.1f} ms"
    )


if __name__ == "__main__":
    for value in [int(arg) for arg in sys.argv[1:]] or [1000, 10000, 50000]:
        print(measure(value), flush=True)
