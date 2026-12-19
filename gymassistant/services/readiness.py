"""
Детерминированное ядро готовности к тренировке и мышечного восстановления.

Модуль чистый: без SQLAlchemy, HTTP и LLM. На вход — строки из `health_metric`
и подходы за последние 28 дней, на выход — воспроизводимый скор готовности
(0–100 + светофор), оговорки качества данных (caveats) и статус мышечных групп.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
import statistics
from typing import Iterable, Mapping
from zoneinfo import ZoneInfo

DEFAULT_MEV_MRV: dict[str, tuple[int, int, int]] = {
    "Ноги": (8, 14, 20),
    "Спина": (10, 16, 22),
    "Грудь": (8, 14, 20),
    "Дельты": (8, 14, 20),
    "Руки": (6, 12, 18),
    "Пресс": (4, 10, 16),
}
LARGE_MUSCLE_GROUPS = frozenset({"Ноги", "Спина", "Грудь"})


def source_rank(source: str | None) -> int:
    """Приоритет источника при дедупликации за сутки: Watch > iPhone > Xiaomi > Google Health."""
    s = (source or "").lower()
    if "watch" in s:
        return 0
    if "iphone" in s:
        return 1
    if "xiaomi" in s:
        return 2
    if "google" in s:
        return 3
    return 4


def _clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, v))


def _row_get(row, key: str, default=None):
    if isinstance(row, Mapping):
        return row.get(key, default)
    return getattr(row, key, default)


def _to_local_dt(measured_at: datetime, tz: ZoneInfo) -> datetime:
    if measured_at.tzinfo is None:
        return measured_at.replace(tzinfo=timezone.utc).astimezone(tz)
    return measured_at.astimezone(tz)


@dataclass(frozen=True)
class ReadinessReport:
    score: int | None
    zone: str  # "green" | "yellow" | "red" | "unknown"
    components: dict[str, float] = field(default_factory=dict)
    caveats: list[str] = field(default_factory=list)
    hrv_granularity: str = "daily_aggregate"
    latest_date: str | None = None
    stale_days: int | None = None
    baselines_30d: dict[str, float | None] = field(default_factory=dict)
    sleep_7d: dict[str, float | int | None] = field(default_factory=dict)
    latest_day: dict[str, float | int | str | bool | None] = field(default_factory=dict)


@dataclass(frozen=True)
class MuscleGroupStatus:
    category: str
    hours_since_last: float | None
    recovery_pct: int
    sets_7d: int
    sets_last_session: int
    mev: int
    mav: int
    mrv: int


@dataclass(frozen=True)
class TrainingLoadReport:
    tonnage_7d_kg: float
    tonnage_28d_weekly_avg_kg: float
    acwr: float | None
    active_weeks_28d: int
    deload_recommended: bool
    deload_reasons: list[str]
    muscle_groups: list[MuscleGroupStatus]
    caveats: list[str] = field(default_factory=list)


def compute_readiness(
    metric_rows: Iterable,
    now_local: datetime,
    tz: ZoneInfo,
) -> ReadinessReport:
    """Рассчитывает Readiness 0–100 из плоских строк `health_metric`."""
    # Дедупликация по (name, field, local_day) с приоритетом источника
    best_scalar: dict[tuple[str, str, str], tuple[int, float, datetime]] = {}
    sleep_parts: dict[tuple[str, str], dict[str, float]] = {}
    bedtime_mins_14d: list[float] = []
    night_hrv_by_day: dict[str, list[float]] = {}
    all_hrv_by_day: dict[str, list[float]] = {}
    has_subdaily_hrv = False

    bedtime_cutoff = (now_local.date() - timedelta(days=14)).isoformat()

    for row in metric_rows or ():
        name = _row_get(row, "name")
        fld = _row_get(row, "field")
        measured_at = _row_get(row, "measured_at")
        value = _row_get(row, "value")
        source = _row_get(row, "source") or ""
        if not name or not fld or measured_at is None or value is None:
            continue

        val = float(value)
        local_dt = _to_local_dt(measured_at, tz)
        day = local_dt.date().isoformat()
        rank = source_rank(source)

        if name == "sleep_analysis":
            if fld in ("core", "deep", "rem", "awake"):
                cur = sleep_parts.setdefault((day, source), {"core": 0.0, "deep": 0.0, "rem": 0.0, "awake": 0.0})
                cur[fld] = max(cur[fld], val)
            elif fld == "sleep_start_ts" and day >= bedtime_cutoff and val > 0:
                s_dt = datetime.fromtimestamp(val, tz=timezone.utc).astimezone(tz)
                m = s_dt.hour * 60 + s_dt.minute
                if m >= 12 * 60:
                    m -= 24 * 60
                bedtime_mins_14d.append(float(m))
            continue

        if name == "heart_rate_variability" and fld == "qty" and val > 0:
            all_hrv_by_day.setdefault(day, []).append(val)
            if local_dt.hour < 7 or (local_dt.hour == 7 and local_dt.minute <= 30):
                night_hrv_by_day.setdefault(day, []).append(val)
                if local_dt.hour != 0 or local_dt.minute != 0 or local_dt.second != 0:
                    has_subdaily_hrv = True
            continue

        key = (name, fld, day)
        prev = best_scalar.get(key)
        if prev is None or rank < prev[0] or (rank == prev[0] and local_dt > prev[2]):
            best_scalar[key] = (rank, val, local_dt)

    if not has_subdaily_hrv and any(len(v) >= 2 for v in night_hrv_by_day.values()):
        has_subdaily_hrv = True
    hrv_granularity = "nocturnal_samples" if has_subdaily_hrv else "daily_aggregate"

    # Длительность сна по дням
    sleep_daily: dict[str, dict[str, float]] = {}
    for (day, _src), parts in sleep_parts.items():
        tot = parts["core"] + parts["deep"] + parts["rem"]
        if tot <= 0:
            continue
        if day not in sleep_daily or tot > sleep_daily[day]["sleep_hrs"]:
            sleep_daily[day] = {
                "sleep_hrs": round(tot, 2),
                "deep_rem_hrs": round(parts["deep"] + parts["rem"], 2),
            }

    rhr_by_day = {
        day: val
        for (name, fld, day), (_r, val, _dt) in best_scalar.items()
        if name == "resting_heart_rate" and fld == "qty" and val > 0
    }
    temp_by_day = {
        day: val
        for (name, fld, day), (_r, val, _dt) in best_scalar.items()
        if name == "apple_sleeping_wrist_temperature" and fld == "qty" and 30.0 <= val <= 42.0
    }
    steps_by_day = {
        day: val
        for (name, fld, day), (_r, val, _dt) in best_scalar.items()
        if name == "step_count" and fld == "qty" and val >= 0
    }

    hrv_medians = [statistics.median(v) for v in night_hrv_by_day.values() if v]
    if len(hrv_medians) < 3:
        hrv_medians = [statistics.median(v) for v in all_hrv_by_day.values() if v]
    hrv_mean = statistics.mean(hrv_medians) if hrv_medians else None
    hrv_sd = max(3.0, statistics.stdev(hrv_medians)) if len(hrv_medians) >= 4 else None

    rhr_mean = statistics.mean(rhr_by_day.values()) if rhr_by_day else None
    temp_mean = statistics.mean(temp_by_day.values()) if len(temp_by_day) >= 4 else None
    bedtime_sd_min = round(statistics.stdev(bedtime_mins_14d), 1) if len(bedtime_mins_14d) >= 4 else None

    last7_dates = [(now_local.date() - timedelta(days=i)).isoformat() for i in range(7)]
    last7_sleeps = [sleep_daily[d]["sleep_hrs"] for d in last7_dates if d in sleep_daily]
    sleep_debt_7d = (
        round(max(0.0, sum(max(-1.0, 7.5 - s) for s in last7_sleeps)), 2)
        if last7_sleeps else None
    )

    all_dates = sorted(set(sleep_daily) | set(night_hrv_by_day) | set(rhr_by_day) | set(steps_by_day))
    latest_date = all_dates[-1] if all_dates else None
    stale_days = (now_local.date() - date.fromisoformat(latest_date)).days if latest_date else None

    caveats: list[str] = []
    if hrv_granularity == "daily_aggregate":
        caveats.append("HRV агрегирован за сутки (00:00), а не по ночным сэмплам")
    if stale_days is not None and stale_days > 2:
        caveats.append(f"Данные здоровья устарели на {stale_days} дн.")

    if not latest_date or (stale_days is not None and stale_days > 2):
        return ReadinessReport(
            score=None,
            zone="unknown",
            caveats=caveats or ["Нет свежих данных здоровья за последние 2 дня"],
            hrv_granularity=hrv_granularity,
            latest_date=latest_date,
            stale_days=stale_days,
        )

    # Самые свежие значения (сегодня или вчера)
    today_iso = now_local.date().isoformat()
    yest_iso = (now_local.date() - timedelta(days=1)).isoformat()
    ref_day = today_iso if (today_iso in sleep_daily or today_iso in night_hrv_by_day or today_iso in rhr_by_day) else latest_date

    nh = night_hrv_by_day.get(ref_day, [])
    hrv_val = round(statistics.median(nh), 1) if nh else None
    hrv_z = (
        round((hrv_val - hrv_mean) / hrv_sd, 2)
        if (hrv_val is not None and hrv_mean is not None and hrv_sd)
        else None
    )
    rhr_val = round(rhr_by_day[ref_day], 1) if ref_day in rhr_by_day else None
    rhr_delta = round(rhr_val - rhr_mean, 1) if (rhr_val is not None and rhr_mean is not None) else None
    sl = sleep_daily.get(ref_day)
    sleep_hrs = sl["sleep_hrs"] if sl else None

    temp_val = temp_by_day.get(ref_day) or temp_by_day.get(yest_iso)
    temp_delta = round(temp_val - temp_mean, 2) if (temp_val is not None and temp_mean is not None) else None

    weights: dict[str, tuple[float, float]] = {}
    if hrv_z is not None:
        weights["hrv"] = (0.35, _clamp(75.0 + hrv_z * 20.0, 5.0, 100.0))
    if rhr_delta is not None:
        weights["rhr"] = (0.20, _clamp(80.0 - rhr_delta * 8.0, 5.0, 100.0))
    if sleep_hrs is not None:
        base_sleep = _clamp(85.0 + (sleep_hrs - 7.5) * 18.0, 15.0, 100.0)
        debt_pen = min(25.0, max(0.0, float(sleep_debt_7d or 0.0)) * 5.0)
        reg_pen = 6.0 if (bedtime_sd_min is not None and bedtime_sd_min > 60.0) else 0.0
        weights["sleep"] = (0.30, _clamp(base_sleep - debt_pen - reg_pen, 10.0, 100.0))
    if temp_delta is not None:
        weights["wrist_temp"] = (0.15, _clamp(95.0 - max(0.0, abs(temp_delta) - 0.15) * 85.0, 10.0, 100.0))

    if len(weights) < 2:
        caveats.append("Недостаточно базовых сигналов (<2) для расчёта готовности")
        return ReadinessReport(
            score=None,
            zone="unknown",
            components={k: round(v[1], 1) for k, v in weights.items()},
            caveats=caveats,
            hrv_granularity=hrv_granularity,
            latest_date=latest_date,
            stale_days=stale_days,
        )

    total_w = sum(w for w, _ in weights.values())
    raw_score = sum(w * s for w, s in weights.values()) / total_w

    red_flag = False
    if hrv_z is not None and rhr_delta is not None and hrv_z <= -1.5 and rhr_delta >= 4.0:
        red_flag = True
        caveats.append("Красный флаг: провал HRV и скачок пульса покоя")
    if temp_delta is not None and rhr_delta is not None and temp_delta >= 0.7 and rhr_delta >= 4.0:
        red_flag = True
        caveats.append("Красный флаг: рост температуры запястья и пульса покоя")

    if red_flag:
        raw_score = min(raw_score, 42.0)

    score = int(round(_clamp(raw_score, 0.0, 100.0)))
    zone = "green" if score >= 70 else ("yellow" if score >= 45 else "red")

    return ReadinessReport(
        score=score,
        zone=zone,
        components={k: round(v[1], 1) for k, v in weights.items()},
        caveats=caveats,
        hrv_granularity=hrv_granularity,
        latest_date=latest_date,
        stale_days=stale_days,
        baselines_30d={
            "night_hrv_mean_ms": round(hrv_mean, 1) if hrv_mean else None,
            "night_hrv_sd_ms": round(hrv_sd, 1) if hrv_sd else None,
            "rhr_mean_bpm": round(rhr_mean, 1) if rhr_mean else None,
            "wrist_temp_mean_c": round(temp_mean, 2) if temp_mean else None,
        },
        sleep_7d={
            "nights_recorded": len(last7_sleeps),
            "avg_sleep_hrs": round(statistics.mean(last7_sleeps), 2) if last7_sleeps else None,
            "sleep_debt_hrs_vs_7_5": sleep_debt_7d,
            "bedtime_sd_min_14d": bedtime_sd_min,
        },
        latest_day={
            "date": ref_day,
            "sleep_hrs": sleep_hrs,
            "night_hrv_ms": hrv_val,
            "hrv_z_score": hrv_z,
            "rhr_bpm": rhr_val,
            "rhr_delta_bpm": rhr_delta,
            "wrist_temp_delta_c": temp_delta,
            "steps": round(steps_by_day[ref_day]) if ref_day in steps_by_day else None,
        },
    )


def compute_training_load(
    set_rows: Iterable[Mapping],
    now_utc: datetime,
    readiness: ReadinessReport | None = None,
) -> TrainingLoadReport:
    """Рассчитывает восстановление мышечных групп (0–100%), сеты 7д, ACWR и флаг deload."""
    cutoff_7d = now_utc - timedelta(days=7)
    cutoff_28d = now_utc - timedelta(days=28)

    tonnage_7d = 0.0
    tonnage_by_week: dict[int, float] = {0: 0.0, 1: 0.0, 2: 0.0, 3: 0.0}
    sets_7d_by_cat: dict[str, int] = {}
    last_session_by_cat: dict[str, tuple[datetime, dict]] = {}

    for row in set_rows or ():
        if row.get("skipped"):
            continue
        session_dt = row.get("session_date")
        if session_dt is None:
            continue
        if session_dt.tzinfo is not None:
            session_dt = session_dt.astimezone(timezone.utc).replace(tzinfo=None)
        if session_dt < cutoff_28d:
            continue

        weight = float(row.get("weight") or 0.0)
        reps = int(row.get("repetitions") or 0)
        tonnage = weight * reps if weight > 0 and reps > 0 else 0.0
        age_days = max(0.0, (now_utc - session_dt).total_seconds() / 86400.0)
        week_idx = min(3, int(age_days // 7))
        tonnage_by_week[week_idx] += tonnage
        if session_dt >= cutoff_7d:
            tonnage_7d += tonnage

        cat = str(row.get("category") or "Прочее")
        if session_dt >= cutoff_7d:
            sets_7d_by_cat[cat] = sets_7d_by_cat.get(cat, 0) + 1

        sid = str(row.get("session_id") or session_dt.isoformat())
        prev = last_session_by_cat.get(cat)
        if prev is None or session_dt > prev[0]:
            last_session_by_cat[cat] = (session_dt, {"sid": sid, "sets": 1})
        elif prev[1]["sid"] == sid:
            prev[1]["sets"] += 1

    active_weeks = sum(1 for v in tonnage_by_week.values() if v > 0)
    tonnage_28d_avg = sum(tonnage_by_week.values()) / max(1, active_weeks)

    caveats: list[str] = []
    acwr: float | None = None
    if active_weeks < 3 or tonnage_28d_avg <= 0:
        caveats.append("Мало тренировочных недель (<3) за 28 дней для точного ACWR")
    else:
        acwr = round(tonnage_7d / tonnage_28d_avg, 2)

    all_cats = sorted(set(DEFAULT_MEV_MRV) | set(sets_7d_by_cat) | set(last_session_by_cat))
    muscle_groups: list[MuscleGroupStatus] = []
    for cat in all_cats:
        mev, mav, mrv = DEFAULT_MEV_MRV.get(cat, (6, 12, 18))
        last_info = last_session_by_cat.get(cat)
        if last_info is None:
            hrs = None
            rec_pct = 100
            last_sets = 0
        else:
            hrs = round(max(0.0, (now_utc - last_info[0]).total_seconds() / 3600.0), 1)
            last_sets = last_info[1]["sets"]
            window_h = 72.0 if cat in LARGE_MUSCLE_GROUPS else 48.0
            if last_sets >= 6:
                window_h += 12.0
            rec_pct = int(round(_clamp((hrs / window_h) * 100.0, 0.0, 100.0)))

        muscle_groups.append(MuscleGroupStatus(
            category=cat,
            hours_since_last=hrs,
            recovery_pct=rec_pct,
            sets_7d=sets_7d_by_cat.get(cat, 0),
            sets_last_session=last_sets,
            mev=mev,
            mav=mav,
            mrv=mrv,
        ))

    deload_reasons: list[str] = []
    r_zone = readiness.zone if readiness else "unknown"
    if acwr is not None and acwr > 1.35 and r_zone in ("yellow", "red"):
        deload_reasons.append(f"Высокий ACWR ({acwr}) на фоне сниженной готовности ({r_zone})")
    if r_zone == "red":
        deload_reasons.append("Красная зона готовности (Readiness < 45 или красный флаг)")
    over_mrv = [mg.category for mg in muscle_groups if mg.sets_7d > mg.mrv]
    if over_mrv:
        deload_reasons.append(f"Превышен MRV по группам: {', '.join(over_mrv)}")

    return TrainingLoadReport(
        tonnage_7d_kg=round(tonnage_7d, 1),
        tonnage_28d_weekly_avg_kg=round(tonnage_28d_avg, 1),
        acwr=acwr,
        active_weeks_28d=active_weeks,
        deload_recommended=bool(deload_reasons),
        deload_reasons=deload_reasons,
        muscle_groups=muscle_groups,
        caveats=caveats,
    )
