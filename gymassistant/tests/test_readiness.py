"""Тесты детерминированного ядра готовности и мышечного восстановления."""
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from services.progression import HOLD, UP, Suggestion, apply_readiness  # noqa: E402
from services.readiness import compute_readiness, compute_training_load, source_rank  # noqa: E402

TZ = ZoneInfo("Asia/Novosibirsk")


def _row(name, field, local_dt, value, source="Apple Watch — Артем"):
    utc_naive = local_dt.astimezone(timezone.utc).replace(tzinfo=None)
    return {
        "name": name,
        "field": field,
        "measured_at": utc_naive,
        "value": float(value),
        "source": source,
    }


def test_source_rank_priority():
    assert source_rank("Apple Watch — Артем") < source_rank("iPhone")
    assert source_rank("iPhone") < source_rank("Xiaomi Home")
    assert source_rank("Xiaomi Home") < source_rank("Google Health")


def test_compute_readiness_green_and_red_flag():
    now_local = datetime(2026, 12, 19, 10, 0, tzinfo=TZ)
    rows = []
    for i in range(1, 20):
        d = datetime(2026, 12, 19, 0, 0, tzinfo=TZ) - timedelta(days=i)
        rows.append(_row("heart_rate_variability", "qty", d.replace(hour=3, minute=15), 82.0 + (i % 3)))
        rows.append(_row("resting_heart_rate", "qty", d, 55.0))
        rows.append(_row("sleep_analysis", "core", d, 5.0))
        rows.append(_row("sleep_analysis", "deep", d, 1.2))
        rows.append(_row("sleep_analysis", "rem", d, 1.6))
        rows.append(_row("apple_sleeping_wrist_temperature", "qty", d, 35.6))

    # Сегодня: красный флаг (HRV просел, RHR вырос на +6)
    today = datetime(2026, 12, 19, 0, 0, tzinfo=TZ)
    rows.append(_row("heart_rate_variability", "qty", today.replace(hour=3, minute=30), 55.0))
    rows.append(_row("resting_heart_rate", "qty", today, 61.5))
    rows.append(_row("sleep_analysis", "core", today, 4.5))
    rows.append(_row("sleep_analysis", "deep", today, 0.9))
    rows.append(_row("sleep_analysis", "rem", today, 1.1))

    rep = compute_readiness(rows, now_local, TZ)
    assert rep.hrv_granularity == "nocturnal_samples"
    assert rep.zone == "red"
    assert rep.score is not None and rep.score <= 42
    assert any("Красный флаг" in c for c in rep.caveats)


def test_compute_readiness_daily_aggregate_caveat():
    now_local = datetime(2026, 12, 19, 10, 0, tzinfo=TZ)
    rows = []
    for i in range(6):
        d = datetime(2026, 12, 19, 0, 0, tzinfo=TZ) - timedelta(days=i)
        rows.append(_row("heart_rate_variability", "qty", d, 80.0))
        rows.append(_row("resting_heart_rate", "qty", d, 56.0))
        rows.append(_row("sleep_analysis", "core", d, 5.0))
        rows.append(_row("sleep_analysis", "deep", d, 1.2))
        rows.append(_row("sleep_analysis", "rem", d, 1.5))

    rep = compute_readiness(rows, now_local, TZ)
    assert rep.hrv_granularity == "daily_aggregate"
    assert rep.zone == "green"
    assert any("HRV агрегирован" in c for c in rep.caveats)


def test_compute_training_load_and_apply_readiness():
    now_utc = datetime(2026, 12, 19, 12, 0)
    sets = []
    for w in range(4):
        dt_w = now_utc - timedelta(days=w * 7 + 1)
        for _ in range(4):
            sets.append({
                "session_id": f"s-{w}",
                "session_date": dt_w,
                "weight": 80.0,
                "repetitions": 10,
                "skipped": False,
                "category": "Ноги",
            })

    load = compute_training_load(sets, now_utc)
    assert load.acwr == 1.0
    legs = next(m for m in load.muscle_groups if m.category == "Ноги")
    assert legs.sets_7d == 4
    assert legs.recovery_pct < 100

    hint = Suggestion(UP, 62.5)
    capped = apply_readiness(hint, "red", working_weight=60.0)
    assert capped == Suggestion(HOLD, 60.0, reason="readiness_red")
    assert apply_readiness(hint, "green", working_weight=60.0) == hint
