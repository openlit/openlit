"""
Pydantic models for offline evaluation results returned by the OpenLIT server.
"""

import sys
from typing import List, Optional, Dict, Any

from pydantic import BaseModel, Field


def _is_tty() -> bool:
    try:
        return sys.stderr.isatty()
    except Exception:
        return False


def _c(code: str, text: str) -> str:
    if _is_tty():
        return f"\033[{code}m{text}\033[0m"
    return text


class OfflineEvaluation(BaseModel):
    """A single evaluation result for one eval type."""

    type: str = ""
    score: float = 0.0
    verdict: str = ""
    classification: str = ""
    explanation: str = ""


class ContextInfo(BaseModel):
    """Context matching information from the rule engine."""

    rule_matched: bool = False
    matching_rule_ids: List[str] = Field(default_factory=list)
    context_entity_ids: List[str] = Field(default_factory=list)
    user_contexts_count: int = 0


class OfflineEvalResult(BaseModel):
    """Result of a single offline evaluation containing all eval scores."""

    success: bool = False
    evaluations: List[OfflineEvaluation] = Field(default_factory=list)
    context_applied: Optional[ContextInfo] = None
    metadata: Optional[Dict[str, Any]] = None
    error: Optional[str] = None

    @property
    def passed(self) -> bool:
        """True only if the evaluation succeeded and every eval type returned 'no'.

        An empty ``evaluations`` list, or a verdict other than 'yes'/'no' (a missing
        verdict, 'error', ...), is not a pass: nothing was verified, so ``passed`` is False.
        """
        if not self.success or not self.evaluations:
            return False
        return all(e.verdict.lower() == "no" for e in self.evaluations)

    @property
    def failed_evals(self) -> List[OfflineEvaluation]:
        """Evaluations that returned a 'yes' verdict (i.e. detected an issue)."""
        return [e for e in self.evaluations if e.verdict.lower() == "yes"]

    @property
    def inconclusive_evals(self) -> List[OfflineEvaluation]:
        """Evaluations whose verdict is neither 'yes' nor 'no' (nothing was decided)."""
        return [e for e in self.evaluations if e.verdict.lower() not in ("yes", "no")]

    def summary(self) -> str:
        """Formatted terminal summary of the evaluation result."""
        lines: List[str] = []
        if not self.success:
            lines.append(
                _c("31", f"Evaluation failed: {self.error or 'unknown error'}")
            )
            return "\n".join(lines)

        if self.failed_evals:
            status = _c("31", "FAILED")
        elif self.passed:
            status = _c("32", "PASSED")
        else:
            status = _c("33", "INCONCLUSIVE")
        lines.append(f"\n{_c('1', 'OpenLIT Offline Evaluation')} — {status}")
        lines.append(_c("2", "─" * 50))

        if not self.evaluations:
            lines.append(_c("33", "  No evaluations were returned."))

        for e in self.evaluations:
            verdict = e.verdict.lower()
            if verdict == "no":
                flag = _c("32", "✓")
            elif verdict == "yes":
                flag = _c("31", "✗")
            else:
                flag = _c("33", "?")
            lines.append(
                f"  {flag} {_c('1', e.type)}: score={e.score:.2f}  "
                f"verdict={e.verdict}  class={e.classification}"
            )
            if e.explanation:
                lines.append(f"    {_c('2', e.explanation[:200])}")

        if self.context_applied and self.context_applied.rule_matched:
            lines.append(
                f"\n  {_c('36', 'Context')}: {len(self.context_applied.context_entity_ids)} "
                f"entities from {len(self.context_applied.matching_rule_ids)} rules"
            )
        if self.context_applied and self.context_applied.user_contexts_count > 0:
            lines.append(
                f"  {_c('36', 'User contexts')}: {self.context_applied.user_contexts_count}"
            )

        if self.metadata:
            model = self.metadata.get("model", "")
            if model:
                lines.append(f"  {_c('2', f'Model: {model}')}")
            run_id = self.metadata.get("runId")
            if run_id:
                lines.append(f"  {_c('2', f'Run: {run_id}')}")

        lines.append("")
        return "\n".join(lines)


class EvalType(BaseModel):
    """An evaluation type configured in the OpenLIT dashboard."""

    id: str
    label: str = ""
    description: str = ""
    enabled: bool = False
    is_custom: bool = False
    threshold_score: Optional[float] = None


def _is_inconclusive(result: OfflineEvalResult) -> bool:
    """A result that ran but neither passed nor returned a 'yes' verdict."""
    return result.success and not result.passed and not result.failed_evals


class BatchEvalResult(BaseModel):
    """Aggregated result of evaluating a batch of prompt/response pairs."""

    results: List[OfflineEvalResult] = Field(default_factory=list)
    run_id: Optional[str] = None

    @property
    def all_passed(self) -> bool:
        """True if the batch is non-empty and every item passed."""
        return bool(self.results) and all(r.passed for r in self.results)

    @property
    def pass_rate(self) -> float:
        """Fraction of items that passed (0.0 for empty batches)."""
        if not self.results:
            return 0.0
        return sum(1 for r in self.results if r.passed) / len(self.results)

    def aggregate_summary(self) -> str:
        """Formatted terminal summary of the batch evaluation."""
        lines: List[str] = []
        total = len(self.results)
        passed = sum(1 for r in self.results if r.passed)
        # An item that ran and returned no "yes" but did not pass (no evaluations, or a
        # verdict other than yes/no) is undecided, not a detected failure.
        inconclusive = sum(1 for r in self.results if _is_inconclusive(r))
        failed = total - passed - inconclusive

        if self.all_passed:
            status = _c("32", "ALL PASSED")
        else:
            parts = []
            if failed:
                parts.append(_c("31", f"{failed} FAILED"))
            if inconclusive:
                parts.append(_c("33", f"{inconclusive} INCONCLUSIVE"))
            status = ", ".join(parts) if parts else _c("31", f"{failed} FAILED")
        lines.append(f"\n{_c('1', 'OpenLIT Batch Evaluation')} — {status}")
        lines.append(_c("2", "═" * 50))
        counts = (
            f"  Total: {total}  Passed: {_c('32', str(passed))}  "
            f"Failed: {_c('31', str(failed))}  "
        )
        if inconclusive:
            counts += f"Inconclusive: {_c('33', str(inconclusive))}  "
        lines.append(counts + f"Rate: {self.pass_rate:.0%}")
        if self.run_id:
            lines.append(f"  Run ID: {self.run_id}")
        lines.append(_c("2", "─" * 50))

        for i, r in enumerate(self.results):
            if r.passed:
                flag = _c("32", "✓")
            elif _is_inconclusive(r):
                flag = _c("33", "?")
            else:
                flag = _c("31", "✗")
            if r.success:
                types_str = ", ".join(e.type for e in r.evaluations)
                lines.append(f"  {flag} [{i + 1}/{total}] {types_str}")
            else:
                lines.append(f"  {flag} [{i + 1}/{total}] Error: {r.error}")

        lines.append("")
        return "\n".join(lines)
