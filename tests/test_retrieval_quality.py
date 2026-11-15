"""Retrieval quality must not fall below the recorded baseline.

Floors come from benchmarks/retrieval-baseline-2026-11-15.txt and are raised as search improves.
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
    assert report["memories"]["recall_at_3"] >= 0.48, summary
    assert report["memories"]["mrr"] >= 0.42, summary
    assert report["knowledge"]["recall_at_3"] >= 0.80, summary
    assert report["knowledge"]["mrr"] >= 0.69, summary
    assert report["router"]["answered"] >= 0.11, summary


def test_keyword_queries_are_always_answered(report):
    assert report["memories"]["recall_at_3_by_category"]["keyword"] == 1.0
    assert report["knowledge"]["recall_at_3_by_category"]["keyword"] == 1.0
