"""Rerank search results using session profile, behind an absolute relevance floor.

THE FLOOR EXISTS BECAUSE RANKING ALONE CANNOT SAY "NO"
RRF fuses POSITIONS, not scores: a document ranked first by one retriever scores
1/61 whether it is a perfect match or the least bad of 720 wrong answers. The
rank-normalization below then divides by the best hit in this very result set, so
the top result takes the full relevance weight for every query ever asked. Nothing
downstream could express "no good match", and a full page came back for queries the
catalog cannot answer at all. Demoting junk does not fix that; refusing it does.

Mirrored byte-for-byte in the browser port
(``frontend/packages/edgereco-browser/src/engine/reranker.ts``); a test in
``tests/unit/reco/test_reranker.py`` reads that file and pins both constants,
because one rule written in two languages will otherwise diverge.
"""

from __future__ import annotations

from typing import Final, NamedTuple

from edgereco.catalog.models import SearchResult, SessionProfile
from edgereco.reco.ranking_config import DEFAULT_RANKING_CONFIG, ScoringWeights
from edgereco.reco.scorer import score_product
from edgereco.reco.word_match import WordMatch, match_words

#: Search intent is the primary signal. RRF is min-max scaled over the admitted set
#: (best hit 1, weakest 0) before this weight applies. RRF at k=60 is flat (rank 6
#: still scores ~0.9 of rank 1), so the old rule — divide by the best hit, weight
#: 0.2 — let retrieval vary by ~0.04 across a page while popularity (weight 0.4)
#: varied by up to 0.4: "stadium seat" led with car seat covers although both
#: retrievers put every Stadium Seats product first. A weight of 1 is at least the
#: sum of the query-independent signals (popularity 0.4 + freshness 0.1), so they can
#: reorder near-ties but never overturn the query. Pinned on both tiers by
#: tests/unit/reco/test_reranker.py.
SEARCH_RELEVANCE_WEIGHT: Final[float] = 1.0

#: What a product gains when its name or brand holds every word typed: as much again as the
#: whole range of fused relevance. Fusion counts looking alike twice as much as sharing words,
#: so a product sat below its look-alikes even when its own name was typed. 1 lifts a product
#: from the bottom of the fused range to the top; the browser twin says how 1 was chosen and
#: why it is added after the scaling. Pinned on both tiers by tests/unit/reco/test_reranker.py.
EVERY_WORD_WEIGHT: Final[float] = 1.0

#: The absolute semantic floor: the cosine below which a document is, empirically,
#: not an answer. CALIBRATED, NOT CHOSEN — 0.3970 is the highest cosine any document
#: reaches for a query the catalog cannot answer, measured over the golden set's 8
#: ``negative`` queries (576 candidate observations). The floor is that noise ceiling
#: rounded up to the next hundredth.
MIN_SEMANTIC_RELEVANCE: Final[float] = 0.4

#: The absolute lexical floor: any strictly-positive BM25 score is evidence. Same
#: rule, same 8 queries, which produced ZERO positive BM25 scores — the measured
#: lexical noise ceiling is 0. A hit means the query shares a discriminating term
#: with the product's indexed text, which is absolute evidence whatever the
#: embedding thinks. Honest limitation: those queries are nonsense words by
#: construction and so can never produce a BM25 hit, making this side of the floor
#: calibrated on a tautology. Dropping the lexical branch is not the safer option —
#: a semantic-only floor at 0.4 silences three real golden-set queries outright.
MIN_LEXICAL_RELEVANCE: Final[float] = 0.0


class RetrievalEvidence(NamedTuple):
    """What each retriever measured for one candidate, on its own absolute scale.

    ``None`` means "this retriever never scored it", which is not the same as 0.0.
    RRF and the rank-normalization both erase these magnitudes by design, so this is
    the only place they survive to reach the floor.
    """

    semantic: float | None
    """Cosine to the query embedding; None when the vector index did not return it."""

    lexical: float | None
    """BM25 score; None when the keyword index did not return it."""


def meets_relevance_floor(evidence: RetrievalEvidence | None) -> bool:
    """Does this candidate clear the floor on EITHER retriever?

    Hybrid retrieval produces two independent absolute signals and a document needs
    only one of them to be a defensible answer. Missing evidence is a refusal, not a
    pass: a candidate the caller cannot account for is dropped.
    """
    if evidence is None:
        return False
    if evidence.semantic is not None and evidence.semantic >= MIN_SEMANTIC_RELEVANCE:
        return True
    return evidence.lexical is not None and evidence.lexical > MIN_LEXICAL_RELEVANCE


def retrieval_evidence(
    keyword_hits: list[tuple[str, float]],
    vector_hits: list[tuple[str, float]],
) -> dict[str, RetrievalEvidence]:
    """Both retrievers' raw scores keyed by product id — the fusion input, unfused."""
    lexical = dict(keyword_hits)
    semantic = dict(vector_hits)
    return {
        pid: RetrievalEvidence(semantic=semantic.get(pid), lexical=lexical.get(pid))
        for pid in {**lexical, **semantic}
    }


def _retrieval_score(score: float, low: float, high: float) -> float:
    """Min-max scale non-negative RRF into the query-relevance component.

    No positive score means no scale (0.0); a flat set takes the full weight.
    """
    if high <= 0.0:
        return 0.0
    if high == low:
        return SEARCH_RELEVANCE_WEIGHT
    return SEARCH_RELEVANCE_WEIGHT * (max(0.0, score) - low) / (high - low)


def _retrieval_scores(
    admitted: list[SearchResult], matches: dict[str, WordMatch]
) -> dict[str, float]:
    """Each product's share of the fused range, plus the reward for holding every word typed."""
    scores = [max(0.0, result.score) for result in admitted]
    low, high = min(scores, default=0.0), max(scores, default=0.0)
    return {
        r.product.id: _retrieval_score(r.score, low, high)
        + EVERY_WORD_WEIGHT * matches[r.product.id].every_word
        for r in admitted
    }


def rerank(
    results: list[SearchResult],
    profile: SessionProfile,
    weights: ScoringWeights = DEFAULT_RANKING_CONFIG.scoring_weights,
) -> list[SearchResult]:
    """Personalize an already-selected recommendation candidate pool."""
    rescored = [score_product(r.product, profile, weights) for r in results]
    return sorted(rescored, key=lambda r: r.score, reverse=True)


def rerank_search(
    query: str,
    results: list[SearchResult],
    profile: SessionProfile,
    evidence: dict[str, RetrievalEvidence],
    weights: ScoringWeights = DEFAULT_RANKING_CONFIG.scoring_weights,
) -> list[SearchResult]:
    """Drop what fails the absolute floor, then blend retrieval with session signals.

    ``evidence`` is required, not defaulted: a caller that cannot say what the
    retrievers actually measured gets an empty page, never a silent full one. A product
    whose whole name was typed comes first whatever its score.
    """
    admitted = [r for r in results if meets_relevance_floor(evidence.get(r.product.id))]
    match = match_words(query)
    matches = {r.product.id: match(r.product) for r in admitted}
    retrieval = _retrieval_scores(admitted, matches)
    rescored = [
        score_product(r.product, profile, weights, retrieval=retrieval[r.product.id])
        for r in admitted
    ]
    return sorted(rescored, key=lambda r: (matches[r.product.id].whole_name, r.score), reverse=True)
