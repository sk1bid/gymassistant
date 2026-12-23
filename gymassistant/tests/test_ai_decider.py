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


def test_apply_ai_decision_allow_light_guard():
    base = Suggestion(HOLD, 60.0)
    # Without live struggle, LIGHT_DAY is clamped to testing working weight first
    res = apply_ai_decision(
        base, {"mode": "LIGHT_DAY", "confidence": 0.90},
        step=2.5, working_weight=60.0, base_reps=10, allow_light=False,
    )
    assert res == Suggestion(HOLD, 60.0, reason="ai_test_weight")

    # Non-2-for-2 DELOAD is also clamped when no live struggle
    res_d = apply_ai_decision(
        base, {"mode": "DELOAD", "confidence": 0.90},
        step=2.5, working_weight=60.0, base_reps=10, allow_light=False,
    )
    assert res_d == Suggestion(HOLD, 60.0, reason="ai_test_weight")

    # 2-for-2 DELOAD (hint.action == DOWN) is still allowed
    down_base = Suggestion(DOWN, 55.0)
    res_d2 = apply_ai_decision(
        down_base, {"mode": "DELOAD", "confidence": 0.90},
        step=2.5, working_weight=60.0, base_reps=10, allow_light=False,
    )
    assert res_d2.action == DOWN and res_d2.reason == "ai_deload"

    # Once live struggle is proven, LIGHT_DAY is allowed
    res_l = apply_ai_decision(
        base, {"mode": "LIGHT_DAY", "confidence": 0.90},
        step=2.5, working_weight=60.0, base_reps=10, allow_light=True,
    )
    assert res_l.action == DOWN and res_l.reason == "ai_light"


def test_has_live_struggle():
    from types import SimpleNamespace
    from services.progression import has_live_struggle

    ex_map = {1: SimpleNamespace(base_reps=10)}
    assert has_live_struggle([], ex_map, {1: 60.0}) is False
    # Clean set at working weight
    s_ok = SimpleNamespace(exercise_id=1, weight=60.0, repetitions=10, skipped=False)
    assert has_live_struggle([s_ok], ex_map, {1: 60.0}) is False
    # Skipped set
    s_skip = SimpleNamespace(exercise_id=1, weight=0.0, repetitions=0, skipped=True)
    assert has_live_struggle([s_skip], ex_map, {1: 60.0}) is True
    # Shortfall >= 2 reps
    s_short = SimpleNamespace(exercise_id=1, weight=60.0, repetitions=8, skipped=False)
    assert has_live_struggle([s_short], ex_map, {1: 60.0}) is True
    # Manual weight drop below previous working weight
    s_drop = SimpleNamespace(exercise_id=1, weight=55.0, repetitions=10, skipped=False)
    assert has_live_struggle([s_drop], ex_map, {1: 60.0}) is True


def test_ai_decider_circuit_breaker(monkeypatch):
    import urllib.request
    from services import ai_decider

    ai_decider.reset_circuit_breaker()
    calls = {"n": 0}

    def fail_open(self, req, timeout=0):
        calls["n"] += 1
        raise OSError("proxy down")

    monkeypatch.setattr(urllib.request.OpenerDirector, "open", fail_open)
    assert ai_decider._post_json("http://127.0.0.1:1/decide", {"x": 1}, 0.1) is None
    assert ai_decider._post_json("http://127.0.0.1:1/decide", {"x": 1}, 0.1) is None
    assert calls["n"] == 2
    # Circuit is now open — 3rd call must skip network completely
    assert ai_decider._post_json("http://127.0.0.1:1/decide", {"x": 1}, 0.1) is None
    assert calls["n"] == 2
    ai_decider.reset_circuit_breaker()
