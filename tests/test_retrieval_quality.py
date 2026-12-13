"""Retrieval quality must not fall below the recorded results.

Floors come from benchmarks/retrieval-after-search-rebuild-2026-11-15.txt and are raised as search improves.
The paraphrase queries need an embedding provider, so they are not expected to pass here.
"""
from pathlib import Path

import pytest

from holocore.retrieval_eval import format_report, run

CORPUS = Path(__file__).parent / "fixtures" / "retrieval"


@pytest.fixture(scope="module")
def report():
    return run(CORPUS)


def test_retrieval_quality_does_not_regress(report):
    summary = format_report(report)
    assert report["memories"]["recall_at_3"] >= 0.85, summary
    assert report["memories"]["mrr"] >= 0.78, summary
    assert report["knowledge"]["recall_at_3"] >= 0.80, summary
    assert report["knowledge"]["mrr"] >= 0.75, summary
    assert report["router"]["answered"] >= 0.85, summary
    assert report["router"]["expected_memory_returned"] >= 0.85, summary


def test_router_payload_stays_small(report):
    assert report["router"]["average_payload_chars"] <= 600, format_report(report)


def test_every_query_sharing_words_with_its_answer_is_found(report):
    for surface in ("memories", "knowledge"):
        by_category = report[surface]["recall_at_3_by_category"]
        for category in ("keyword", "question", "inflection", "arabic"):
            assert by_category[category] == 1.0, (surface, category)
