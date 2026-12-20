"""Тесты адаптивного слоя progression + gemini-decision-2."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from services.ai_decider import should_redecide_live  # noqa: E402
from services.progression import DOWN, HOLD, UP, Suggestion, apply_ai_decision  # noqa: E402


def test_apply_ai_decision_modes_and_confidence():
    base = Suggestion(HOLD, 60.0)

    # Low confidence falls back cleanly to 2-for-2
    assert apply_ai_decision(base, {"mode": "PROGRESS_WEIGHT", "confidence": 0.55}, step=2.5, working_weight=60.0, base_reps=10) == base

    # All 5 modes at conf >= 0.70
    up = apply_ai_decision(base, {"mode": "PROGRESS_WEIGHT", "confidence": 0.88}, step=2.5, working_weight=60.0, base_reps=10)
    assert up == Suggestion(UP, 62.5, reason="ai_up")

    reps = apply_ai_decision(base, {"mode": "PROGRESS_REPS", "confidence": 0.75}, step=2.5, working_weight=10.0, base_reps=12)
    assert reps == Suggestion(HOLD, 10.0, reason="ai_reps", target_reps=14)

    hold = apply_ai_decision(base, {"mode": "HOLD", "confidence": 0.80}, step=2.5, working_weight=60.0, base_reps=10)
    assert hold == Suggestion(HOLD, 60.0, reason="ai_hold")

    light = apply_ai_decision(base, {"mode": "LIGHT_DAY", "confidence": 0.82}, step=2.5, working_weight=60.0, base_reps=10)
    assert light.action == DOWN and light.weight < 60.0 and light.reason == "ai_light"

    deload = apply_ai_decision(base, {"mode": "DELOAD", "confidence": 0.90}, step=2.5, working_weight=60.0, base_reps=10)
    assert deload.action == DOWN and deload.weight < 60.0 and deload.reason == "ai_deload"


def test_should_redecide_live_triggers():
    # Routine set in middle of exercise: no API call
    assert should_redecide_live(
        skipped=False, weight=60.0, reps=10, base_reps=10,
        expected_weight=60.0, step=2.5, done_sets_for_ex=1, target_sets=3,
    ) is False

    # Skip triggers live re-decision
    assert should_redecide_live(
        skipped=True, weight=0.0, reps=0, base_reps=10,
        expected_weight=60.0, step=2.5, done_sets_for_ex=1, target_sets=3,
    ) is True

    # Big shortfall or surplus triggers live re-decision
    assert should_redecide_live(
        skipped=False, weight=60.0, reps=8, base_reps=10,
        expected_weight=60.0, step=2.5, done_sets_for_ex=1, target_sets=3,
    ) is True
    assert should_redecide_live(
        skipped=False, weight=60.0, reps=12, base_reps=10,
        expected_weight=60.0, step=2.5, done_sets_for_ex=1, target_sets=3,
    ) is True

    # Manual weight change triggers live re-decision
    assert should_redecide_live(
        skipped=False, weight=65.0, reps=10, base_reps=10,
        expected_weight=60.0, step=2.5, done_sets_for_ex=1, target_sets=3,
    ) is True

    # Final set of exercise triggers live re-decision
    assert should_redecide_live(
        skipped=False, weight=60.0, reps=10, base_reps=10,
        expected_weight=60.0, step=2.5, done_sets_for_ex=3, target_sets=3,
    ) is True
