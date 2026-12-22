"""Shared full-text query building for Memories and Knowledge (SQLite FTS5)."""
from __future__ import annotations

import re

# Stemming for English, diacritic folding for everything else.
FTS_TOKENIZER = "porter unicode61 remove_diacritics 2"

# Words that say nothing about the topic. They are dropped from a query only when
# other words remain, so a query made entirely of them still searches.
STOPWORDS = frozenset(
    """
    a about after again all also am an and any are as at be because been before being both but by can
    could did do does doing done down each few for from had has have having he her here hers him his
    how i if in into is it its just me more most my no nor not now of off on once only or other our
    out over own same she should so some such than that the their them then there these they this
    those through to too under until up us very was we were what when where which while who whom why
    will with would you your
    في من على إلى الى عن أن ان إن ما هل هذا هذه ذلك التي الذي كان كانت هو هي مع أو او ثم قد لا لم لن
    """.split()
)

_ARABIC = re.compile(r"[؀-ۿ]")


def query_terms(query: str) -> list[str]:
    """Distinct lower-cased search terms, without stopwords when anything else remains."""
    terms = list(dict.fromkeys(term.casefold() for term in re.findall(r"\w+", query, re.UNICODE)))
    meaningful = [term for term in terms if term not in STOPWORDS]
    return meaningful or terms


def _variants(term: str) -> list[str]:
    """Arabic attaches the definite article to the word, so match with and without it."""
    if not _ARABIC.search(term):
        return [term]
    bare = term[2:] if term.startswith("ال") and len(term) > 4 else term
    return list(dict.fromkeys((term, bare, "ال" + bare)))


def match_expression(query: str, extra_terms: list[str] | None = None) -> str:
    """Build an FTS5 MATCH expression that ranks rows containing any of the query's terms."""
    terms = query_terms(query)
    for term in extra_terms or []:
        terms.extend(item for item in query_terms(term) if item not in terms)
    quoted = [f'"{variant}"' for term in terms for variant in _variants(term)]
    return " OR ".join(dict.fromkeys(quoted))


def _stem(word: str) -> str:
    """Rough English stem, enough to treat "jobs"/"job" and "retrying"/"retried" as the same word."""
    for suffix in ("ing", "ies", "ied", "ed", "es", "s"):
        if word.endswith(suffix) and len(word) - len(suffix) >= 3:
            stem = word[: -len(suffix)]
            return stem + "y" if suffix in ("ies", "ied") else stem
    return word


def coverage(query: str, text: str) -> float:
    """Share of the query's meaningful terms that appear in *text* (0.0 to 1.0).

    Used to decide whether a hit is about the question at all, independent of ranking scores.
    """
    terms = query_terms(query)
    if not terms:
        return 0.0
    stems = {_stem(word) for word in re.findall(r"\w+", text.casefold(), re.UNICODE)}
    found = sum(any(_stem(variant) in stems for variant in _variants(term)) for term in terms)
    return found / len(terms)


__all__ = ["FTS_TOKENIZER", "STOPWORDS", "coverage", "match_expression", "query_terms"]
