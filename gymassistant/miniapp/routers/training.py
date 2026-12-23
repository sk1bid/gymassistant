"""Тренировочный процесс: старт, запись подходов, правка, завершение."""
from dataclasses import asdict
import asyncio
import json
import logging
import os
import uuid

from fastapi import APIRouter, HTTPException

from database.orm_extra import (
    orm_add_skipped_sets,
    orm_delete_set,
    orm_finish_training_session,
    orm_get_active_session,
    orm_get_exercise_history_6w,
    orm_get_prev_sets_by_identity,
    orm_get_sets_of_session,
    orm_start_rest_timer,
    orm_set_session_ai_plan,
    orm_set_session_feeling,
    orm_start_training_session,
    orm_stop_rest_timer,
    orm_update_set,
)
from database.orm_query import orm_add_set, orm_get_exercises, orm_get_program, orm_get_training_day
from database.engine import session_maker
from database.models import TrainingSession, User
from miniapp.db import Session
from miniapp.deps import CurrentUser
from miniapp.ownership import own_day, own_exercise, own_set, own_training_session
from database.orm_health import orm_get_health_metrics_window, orm_get_recent_sets_with_category
from miniapp.schemas import FeelingIn, FinishTrainingIn, SetEditIn, SetIn, SkipIn, StartTrainingIn
from services.ai_decider import request_ai_plan, should_redecide_live
from services.clock import now_in, resolve_tz, utcnow
from services.equipment import weight_step
from services.progression import suggest
from services.readiness import compute_readiness, compute_training_load
from miniapp.state import DEFAULT_CIRCULAR_ROUNDS, exercise_card, training_state
from services.workout import build_plan, current_step, done_counts, rest_after

router = APIRouter(prefix="/api/training", tags=["training"])

def _decider_url_for(user_id: int) -> str:
    url = os.getenv("GYM_DECIDER_URL", "").strip()
    if not url:
        return ""
    allow = os.getenv("GYM_DECIDER_USERS", "").strip()
    if allow:
        allowed_ids = {x.strip() for x in allow.split(",") if x.strip()}
        if str(user_id) not in allowed_ids:
            return ""
    return url


async def _refresh_ai_plan(
    session: Session, user, training, trigger: str
) -> bool:
    url = _decider_url_for(user.user_id)
    if not url or not training.training_day_id:
        return False
    exercises = await orm_get_exercises(session, training.training_day_id)
    if not exercises:
        return False
    tz = resolve_tz(user.timezone)
    metric_rows = await orm_get_health_metrics_window(session, user.user_id, days=35)
    readiness = compute_readiness(metric_rows, now_in(tz), tz)
    recent_sets = await orm_get_recent_sets_with_category(session, user.user_id, days=28)
    load = compute_training_load(recent_sets, utcnow(), readiness)
    done = await orm_get_sets_of_session(session, training.id)
    by_id = {e.id: e for e in exercises}

    ex_payload = []
    for ex in exercises:
        prev = await orm_get_prev_sets_by_identity(session, user.user_id, ex, training.id)
        before = await orm_get_prev_sets_by_identity(session, user.user_id, ex, training.id, back=2) if prev else []
        step = weight_step(getattr(ex, "equipment", "other"), getattr(ex, "weight_step", None))
        hint = suggest(ex.base_sets or 1, ex.base_reps or 1, step, prev, before)
        working_w = max((s.weight for s in prev if s.weight > 0), default=0.0) if prev else 0.0
        hist = await orm_get_exercise_history_6w(session, user.user_id, ex, training.id, limit_sessions=5)
        ex_payload.append({
            "id": ex.id,
            "name": ex.name,
            "equipment": getattr(ex, "equipment", "other"),
            "step": step,
            "base_sets": ex.base_sets or 1,
            "base_reps": ex.base_reps or 1,
            "working_weight": working_w,
            "baseline_action": hint.action if hint else None,
            "recent_sessions_6w": hist,
        })

    live_payload = [
        {
            "exercise_id": s.exercise_id,
            "name": by_id[s.exercise_id].name if s.exercise_id in by_id else "",
            "weight": s.weight,
            "reps": s.repetitions,
            "skipped": bool(s.skipped),
        }
        for s in done
    ]
    ctx = {
        "trigger": trigger,
        "pre_feeling": getattr(training, "pre_feeling", None),
        "readiness": {
            "score": readiness.score,
            "zone": readiness.zone,
            "latest_day": readiness.latest_day,
            "sleep_7d": readiness.sleep_7d,
            "caveats": readiness.caveats,
        },
        "training_load": {
            "acwr": load.acwr,
            "deload_recommended": load.deload_recommended,
            "deload_reasons": load.deload_reasons,
            "muscle_groups": [asdict(mg) for mg in load.muscle_groups if mg.sets_7d > 0 or mg.recovery_pct < 100],
        },
        "live_session": live_payload,
        "exercises": ex_payload,
    }
    plan_res = await request_ai_plan(ctx, url=url)
    if plan_res:
        plan_json = json.dumps(plan_res, ensure_ascii=False)
        await orm_set_session_ai_plan(session, training.id, plan_json)
        training.ai_plan = plan_json
        return True
    return False


_bg_tasks: set[asyncio.Task] = set()


def _schedule_ai_refresh_bg(user_id: int, training_id: uuid.UUID, trigger: str) -> None:
    if not _decider_url_for(user_id):
        return

    async def _runner() -> None:
        try:
            async with session_maker() as bg_session:
                bg_user = await bg_session.get(User, user_id)
                bg_training = await bg_session.get(TrainingSession, training_id)
                if not bg_user or not bg_training or bg_training.finished_at is not None:
                    return
                await _refresh_ai_plan(bg_session, bg_user, bg_training, trigger=trigger)
        except Exception as exc:
            logging.warning("background ai refresh failed (%s): %s", trigger, exc)

    task = asyncio.create_task(_runner())
    _bg_tasks.add(task)
    task.add_done_callback(_bg_tasks.discard)



def parse_session_id(session_id: str) -> uuid.UUID:
    """
    Строка → UUID.

    Колонка объявлена UUID, и на SQLite строка роняет вставку с
    'str' object has no attribute 'hex'. На Postgres она проходила — поэтому баг
    в боте (user_private.py клал туда str(...)) годами никто не замечал.
    """
    try:
        return uuid.UUID(session_id)
    except ValueError:
        raise HTTPException(400, "битый id тренировки")


@router.post("/start")
async def start(body: StartTrainingIn, user: CurrentUser, session: Session):
    """
    Начинает тренировку.

    Если незавершённая по этому дню уже есть — возвращает её, а не заводит вторую:
    две открытые вкладки не должны превращаться в две тренировки.
    """
    day = await own_day(session, user.user_id, body.training_day_id)

    if not await orm_get_exercises(session, day.id):
        raise HTTPException(400, "в этом дне нет упражнений")

    active = await orm_get_active_session(session, user.user_id)
    if active:
        if active.training_day_id == day.id:
            return await training_state(session, user, active)
        # Тренировка по другому дню, брошенная и не закрытая. Двух одновременных
        # тренировок не бывает, а если оставить её висеть, /training/state потом
        # не сможет однозначно сказать, какая из них текущая.
        await orm_finish_training_session(session, active.id)

    started = await orm_start_training_session(session, user.user_id, day.id, note="Mini App")
    _schedule_ai_refresh_bg(user.user_id, started.id, trigger="start")
    return await training_state(session, user, started)




@router.post("/feeling")
async def set_feeling(body: FeelingIn, user: CurrentUser, session: Session):
    """Сохраняет самочувствие перед тренировкой (1..5) и пересчитывает ai_plan."""
    training = await own_training_session(session, user.user_id, parse_session_id(body.session_id))
    if training.finished_at is not None:
        raise HTTPException(400, "тренировка уже завершена")
    await orm_set_session_feeling(session, training.id, body.feeling)
    training.pre_feeling = body.feeling
    applied = await _refresh_ai_plan(session, user, training, trigger="feeling")
    data = await training_state(session, user, training)
    data["ai_applied"] = applied
    return data

@router.get("/state")
async def state(user: CurrentUser, session: Session):
    """Текущая тренировка, если она идёт. Ею же приложение восстанавливается после закрытия."""
    active = await orm_get_active_session(session, user.user_id)
    if not active:
        return {"ok": True, "session_id": None}
    return await training_state(session, user, active)


async def _program_for_training(session: Session, user: CurrentUser, training):
    day = await orm_get_training_day(session, training.training_day_id)
    program_id = day.training_program_id if day else user.actual_program_id
    return await orm_get_program(session, program_id) if program_id else None


@router.post("/set")
async def add_set(body: SetIn, user: CurrentUser, session: Session):
    """
    Записывает подход и сразу ставит таймер отдыха.

    Таймер — строка в БД, дальше его ведёт воркер в процессе бота. Поэтому пинг
    придёт, даже если Mini App закрыт и телефон лежит экраном вниз на скамье, —
    а именно так тренировка и проходит.
    """
    training = await own_training_session(session, user.user_id, parse_session_id(body.session_id))
    if training.finished_at is not None:
        raise HTTPException(400, "тренировка уже завершена")

    exercise = await own_exercise(session, user.user_id, body.exercise_id)
    if exercise.training_day_id != training.training_day_id:
        raise HTTPException(400, "упражнение не из этого дня")

    program = await _program_for_training(session, user, training)
    exercises = await orm_get_exercises(session, training.training_day_id)
    plan = build_plan(exercises, (program.circular_rounds if program else None) or DEFAULT_CIRCULAR_ROUNDS)
    done_before = await orm_get_sets_of_session(session, training.id)
    closed = _step_for_exercise(plan, done_before, exercise.id)
    if closed is None:
        cur = current_step(plan, done_before)
        # Станция текущего круга уже записана — второй подход в тот же круг означал бы
        # отдых не от той станции и «досрочно закрытый» следующий круг.
        if cur is not None and cur.is_circuit and any(
            s.block_index == cur.block_index and s.exercise_id == exercise.id for s in plan
        ):
            raise HTTPException(400, "эта станция в текущем круге уже записана")
        closed = cur

    await orm_add_set(session, {
        "exercise_id": exercise.id,
        "weight": body.weight,
        "repetitions": body.reps,
        "training_session_id": training.id,   # UUID, а не строка — см. parse_session_id
    })

    if _decider_url_for(user.user_id):
        done_ex_count = sum(1 for s in done_before if s.exercise_id == exercise.id) + 1
        ex_step = weight_step(getattr(exercise, "equipment", "other"), getattr(exercise, "weight_step", None))
        expected_w = None
        if getattr(training, "ai_plan", None):
            try:
                prev_sets = await orm_get_prev_sets_by_identity(session, user.user_id, exercise, training.id)
                expected_w = max((s.weight for s in prev_sets if s.weight > 0), default=None) if prev_sets else None
            except Exception:
                expected_w = None
        if should_redecide_live(
            skipped=False,
            weight=body.weight,
            reps=body.reps,
            base_reps=exercise.base_reps or 1,
            expected_weight=expected_w,
            step=ex_step,
            done_sets_for_ex=done_ex_count,
            target_sets=(closed.total_sets if closed else (exercise.base_sets or 1)),
        ):
            _schedule_ai_refresh_bg(user.user_id, training.id, trigger="live_set")

    await _schedule_rest(
        session, user, training,
        closed=closed, program=program, exercises=exercises, plan=plan,
    )
    return await training_state(session, user, training)


async def _schedule_rest(
    session: Session,
    user: CurrentUser,
    training,
    *,
    closed=None,
    program=None,
    exercises=None,
    plan=None,
):
    """Ставит отдых, положенный после только что закрытого шага."""
    if program is None:
        program = await _program_for_training(session, user, training)
    if not program:
        return

    if exercises is None:
        exercises = await orm_get_exercises(session, training.training_day_id)
    if plan is None:
        plan = build_plan(exercises, program.circular_rounds or DEFAULT_CIRCULAR_ROUNDS)
    done = await orm_get_sets_of_session(session, training.id)

    following = current_step(plan, done)
    if following is None:
        # Последний подход дня — отдыхать не от чего.
        await orm_stop_rest_timer(session, user.user_id)
        return

    if closed is None:
        closed = plan[min(len(done), len(plan)) - 1] if done else None
    if closed is None:
        return

    seconds = rest_after(closed, following, program)
    if seconds <= 0:
        return

    names = {e.id: e.name for e in exercises}
    by_id = {e.id: e for e in exercises}
    unit_word = f"круг {following.round_number}" if following.is_circuit else f"подход {following.set_number}"
    label = f"{names.get(following.exercise_id, '')} — {unit_word}"
    target = await _target_of(session, user, training, by_id.get(following.exercise_id), following, done)
    await orm_start_rest_timer(
        session,
        user_id=user.user_id,
        chat_id=user.user_id,  # приватный чат с ботом: chat_id совпадает с user_id
        seconds=seconds,
        # Колонка — String(150), а имя своего упражнения может занять все 150.
        next_up=(f"{label}: {target}" if target else label)[:150],
    )


def _step_for_exercise(plan, done, exercise_id: int):
    """
    Находит шаг для exercise_id: либо текущий по порядку, либо любую
    незавершённую станцию текущего круга (в круговой порядок свободный).
    """
    cur = current_step(plan, done)
    if cur is None:
        return None
    if cur.exercise_id == exercise_id:
        return cur
    if cur.is_circuit:
        counts = done_counts(done)
        for s in plan:
            if (
                s.block_index == cur.block_index
                and s.round_number == cur.round_number
                and s.exercise_id == exercise_id
                and counts.get(exercise_id, 0) < cur.round_number
            ):
                return s
    return None


async def _target_of(session: Session, user, training, exercise, following, done) -> str | None:
    """
    Что делать на следующем подходе: «60 кг × 8» (на блоке — «55 × 8», без «кг»).

    Пинг бота читают с заблокированного экрана, и одного названия мало: чтобы
    повесить блины, нужен вес. Правило то же, чем экран подхода предзаполняет
    поля (startingWeight в workout.js): сегодняшний подход → подсказка прогрессии →
    прошлый раз. Иначе в чате и в приложении стояли бы разные числа.
    """
    if exercise is None:
        return None

    card = await exercise_card(
        session, user.user_id, exercise, training.id,
        target_sets=following.total_rounds if following.is_circuit else None,
    )
    previous = card["prev"]
    was = (previous[following.set_number - 1] if len(previous) >= following.set_number
           else previous[-1] if previous else None)

    today = [s for s in done if s.exercise_id == exercise.id and not s.skipped]
    if today:
        weight = today[-1].weight
    elif card["suggest"]:
        weight = card["suggest"]["weight"]
    elif was:
        weight = was["weight"]
    else:
        return None   # новое упражнение: число было бы выдуманным

    reps = was["reps"] if was else exercise.base_reps
    if not weight:
        return f"× {reps}"
    if card["equipment"] == "stack":
        return f"{weight:g} × {reps}"
    return f"{weight:g} кг × {reps}"


@router.post("/skip")
async def skip(body: SkipIn, user: CurrentUser, session: Session):
    """
    Подход не сделан: не хватило сил, занят снаряд, заболело плечо.

    До этого уйти с упражнения было нельзя вовсе. Шаг тренировки — первое расхождение
    между планом и записанными подходами, а значит план двигался ТОЛЬКО записанным
    подходом: не смог третий — либо пиши его, соврав про вес, либо бросай тренировку
    целиком. Пропуск закрывает дыру, ничего не меняя в самой конструкции: это обычная
    строка, которая двигает план наравне с выполненной, но в статистику не идёт.

    Отдых ставится обычный. Он положен и после неудачной попытки (человеку надо
    отдышаться), и при уходе на другое упражнение — длительность в обоих случаях
    считает rest_after по тому, каким оказался следующий шаг.
    """
    training = await own_training_session(session, user.user_id, parse_session_id(body.session_id))
    if training.finished_at is not None:
        raise HTTPException(400, "тренировка уже завершена")

    exercise = await own_exercise(session, user.user_id, body.exercise_id)
    if exercise.training_day_id != training.training_day_id:
        raise HTTPException(400, "упражнение не из этого дня")

    program = await _program_for_training(session, user, training)
    exercises = await orm_get_exercises(session, training.training_day_id)
    plan = build_plan(exercises, (program.circular_rounds if program else None) or DEFAULT_CIRCULAR_ROUNDS)
    done = await orm_get_sets_of_session(session, training.id)

    step = current_step(plan, done)
    if step is None:
        raise HTTPException(400, "тренировка уже отработана")

    # Пропускать можно текущий шаг или любую незавершённую станцию текущего круга.
    target_step = _step_for_exercise(plan, done, exercise.id)
    if target_step is None:
        raise HTTPException(400, "это не текущее упражнение")

    count = 1
    if body.whole_exercise:
        planned = sum(1 for s in plan if s.exercise_id == exercise.id)
        count = planned - done_counts(done).get(exercise.id, 0)

    await orm_add_skipped_sets(session, training.id, exercise.id, count)
    if _decider_url_for(user.user_id):
        _schedule_ai_refresh_bg(user.user_id, training.id, trigger="live_skip")
    await _schedule_rest(
        session, user, training,
        closed=target_step, program=program, exercises=exercises, plan=plan,
    )

    return await training_state(session, user, training)


@router.patch("/set/{set_id}")
async def edit_set(set_id: int, body: SetEditIn, user: CurrentUser, session: Session):
    """Правка уже записанного подхода — промахнуться по степперу проще простого."""
    await own_set(session, user.user_id, set_id)
    await orm_update_set(session, set_id, body.weight, body.reps)
    return await _state_or_ok(session, user)


@router.delete("/set/{set_id}")
async def delete_set(set_id: int, user: CurrentUser, session: Session):
    await own_set(session, user.user_id, set_id)
    await orm_delete_set(session, set_id)
    return await _state_or_ok(session, user)


async def _state_or_ok(session: Session, user: CurrentUser):
    """Подход могли править и из истории, когда никакая тренировка не идёт."""
    active = await orm_get_active_session(session, user.user_id)
    if not active:
        return {"ok": True}
    return await training_state(session, user, active)


@router.post("/finish")
async def finish(body: FinishTrainingIn, user: CurrentUser, session: Session):
    """Завершение — штатное или досрочное; для БД это одно и то же."""
    training = await own_training_session(session, user.user_id, parse_session_id(body.session_id))

    await orm_finish_training_session(session, training.id)
    await orm_stop_rest_timer(session, user.user_id)

    # Итог — про сделанное, поэтому пропущенные подходы в него не идут. Тренировка,
    # где всё пропущено, честно показывает нули, а не «10 подходов, 0 кг».
    lifted = [s for s in await orm_get_sets_of_session(session, training.id) if not s.skipped]
    return {
        "ok": True,
        "sets": len(lifted),
        "exercises": len({s.exercise_id for s in lifted}),
        "volume": sum(s.weight * s.repetitions for s in lifted),
    }
