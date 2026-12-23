"""
Состояние тренировки.

Собирается из БД при каждом запросе, а не хранится между ними. Это не лень, а
осознанный выбор: в боте «где мы сейчас» жило в FSM (MemoryStorage), и рестарт пода
обрывал тренировку на середине. Здесь план тренировки — это упражнения дня, факт —
записанные подходы; текущий шаг вычисляется как первое расхождение между ними
(services/workout.py). Закрыли Mini App, перезапустили под, открыли с другого
телефона — шаг тот же.
"""
import json

from sqlalchemy.ext.asyncio import AsyncSession

from database.models import TrainingSession, User
from database.orm_extra import (
    orm_get_max_weight_by_identity,
    orm_get_prev_sets_by_identity,
    orm_get_rest_timer,
    orm_get_sets_of_session,
)
from database.orm_query import orm_get_exercises, orm_get_program, orm_get_training_day
from miniapp.serializers import day_json, exercise_json, rest_json
from database.orm_health import orm_get_health_metrics_window
from services.clock import now_in, resolve_tz
from services.progression import apply_ai_decision, apply_readiness, has_live_struggle, suggest
from services.readiness import compute_readiness
from services.workout import DEFAULT_CIRCULAR_ROUNDS, build_plan, current_step, done_counts


async def exercise_card(
    session: AsyncSession,
    user_id: int,
    exercise,
    current_session_id=None,
    target_sets: int | None = None,
    readiness_zone: str | None = None,
    ai_decision: dict | None = None,
    allow_light: bool = True,
) -> dict:
    """
    Карточка упражнения на экране подхода: рекорд и что было в прошлый раз.

    Всё — по личности упражнения, а не по строке Exercise: «Жим лёжа» в старой и новой
    программе это одно упражнение, поэтому рекорды больше не обнуляются при переезде.
    """
    previous = await orm_get_prev_sets_by_identity(session, user_id, exercise, current_session_id)
    record = await orm_get_max_weight_by_identity(session, user_id, exercise)

    card = exercise_json(exercise)

    # Позапрошлый раз нужен только подсказке и только когда прошлый вообще был:
    # правило 2-for-2 повышает вес, лишь если план закрыт две тренировки подряд.
    before = (
        await orm_get_prev_sets_by_identity(session, user_id, exercise, current_session_id, back=2)
        if previous else []
    )
    hint = suggest(
        target_sets or exercise.base_sets or 1,
        exercise.base_reps or 1,
        card["step"],
        previous,
        before,
    )
    working_w = max((s.weight for s in previous if s.weight > 0), default=None) if previous else None
    hint = apply_readiness(hint, readiness_zone, working_w)
    hint = apply_ai_decision(
        hint,
        ai_decision,
        step=card["step"],
        working_weight=working_w,
        base_reps=exercise.base_reps or 1,
        allow_light=allow_light,
    )

    suggest_json = None
    if hint:
        suggest_json = {"action": hint.action, "weight": hint.weight}
        if hint.reason:
            suggest_json["reason"] = hint.reason
        if hint.target_reps is not None:
            suggest_json["target_reps"] = hint.target_reps

    return {
        **card,
        "record": record,
        "prev": [{"weight": s.weight, "reps": s.repetitions} for s in previous],
        # Что подставить в поле веса. null — предлагать нечего (упражнение новое
        # или все прошлые подходы без веса).
        "suggest": suggest_json,
    }


async def training_state(session: AsyncSession, user: User, training_session: TrainingSession) -> dict:
    """Всё, что нужно экрану тренировки, одним объектом."""
    day = await orm_get_training_day(session, training_session.training_day_id)
    program_id = day.training_program_id if day else user.actual_program_id
    program = await orm_get_program(session, program_id) if program_id else None
    rounds = program.circular_rounds if program else DEFAULT_CIRCULAR_ROUNDS

    exercises = await orm_get_exercises(session, day.id) if day else []
    by_id = {e.id: e for e in exercises}

    plan = build_plan(exercises, rounds)
    done = await orm_get_sets_of_session(session, training_session.id)
    ai_plan_data = None
    if getattr(training_session, "ai_plan", None):
        try:
            parsed = json.loads(training_session.ai_plan)
            if isinstance(parsed, dict):
                ai_plan_data = parsed
        except Exception:
            ai_plan_data = None
    ai_exercises = (ai_plan_data or {}).get("exercises") or {}
    prev_working_weights: dict[int, float] = {}
    for ex_id in {s.exercise_id for s in done}:
        ex_obj = by_id.get(ex_id)
        if not ex_obj:
            continue
        prev_sets = await orm_get_prev_sets_by_identity(session, user.user_id, ex_obj, training_session.id)
        if prev_sets:
            pw = max((ps.weight for ps in prev_sets if ps.weight > 0), default=0.0)
            if pw > 0:
                prev_working_weights[ex_id] = pw
    live_struggle = has_live_struggle(done, by_id, prev_working_weights)
    metric_rows = await orm_get_health_metrics_window(session, user.user_id, days=35)
    if metric_rows:
        tz = resolve_tz(user.timezone)
        readiness_zone = compute_readiness(metric_rows, now_in(tz), tz).zone
    else:
        readiness_zone = "unknown"
    step = current_step(plan, done)

    current = None
    circuit = None
    if step is not None:
        # Место упражнения в своём блоке. Нужно круговым: «круг 1 из 3» говорит,
        # какой круг, но не сколько снарядов осталось пройти внутри него, — а именно
        # это и хочется знать, стоя между тремя станциями. Порядок берём из плана,
        # он же порядок выполнения.
        block: list[int] = []
        for planned in plan:
            if planned.block_index == step.block_index and planned.exercise_id not in block:
                block.append(planned.exercise_id)

        if step.is_circuit:
            # Для круговой отдаём карточки всех станций блока сразу: пользователь видит
            # весь круг на одном экране и может выполнить свободную станцию вне очереди.
            by_ex_sets: dict[int, list] = {}
            for s in done:
                by_ex_sets.setdefault(s.exercise_id, []).append(s)

            stations = []
            current_card = None
            for ex_id in block:
                card = await exercise_card(
                    session, user.user_id, by_id[ex_id],
                    current_session_id=training_session.id,
                    target_sets=step.total_rounds,
                    readiness_zone=readiness_zone,
                    ai_decision=ai_exercises.get(str(ex_id)),
                    allow_light=live_struggle,
                )
                if ex_id == step.exercise_id:
                    current_card = card
                ex_sets = by_ex_sets.get(ex_id, [])
                # Подход этого упражнения в текущем круге (1-based round_number).
                round_set = ex_sets[step.round_number - 1] if len(ex_sets) >= step.round_number else None
                stations.append({
                    "exercise": card,
                    "done": round_set is not None,
                    "skipped": bool(round_set and round_set.skipped),
                    "set": {
                        "id": round_set.id,
                        "weight": round_set.weight,
                        "reps": round_set.repetitions,
                        "skipped": round_set.skipped,
                    } if round_set else None,
                    "is_current": ex_id == step.exercise_id,
                })

            circuit = {
                "block_index": step.block_index,
                "round_number": step.round_number,
                "total_rounds": step.total_rounds,
                "stations": stations,
            }
        else:
            current_card = await exercise_card(
                session, user.user_id, by_id[step.exercise_id],
                current_session_id=training_session.id,
                readiness_zone=readiness_zone,
                ai_decision=ai_exercises.get(str(step.exercise_id)),
                    allow_light=live_struggle,
            )

        current = {
            "exercise": current_card,
            "set_number": step.set_number,
            "total_sets": step.total_sets,
            "is_circuit": step.is_circuit,
            "round_number": step.round_number,
            "total_rounds": step.total_rounds,
            "exercise_number": block.index(step.exercise_id) + 1,
            "total_exercises": len(block),
        }

    # Честный статус каждого шага плана по факту выполненных exercise_id, а не по
    # индексу i < len(done): иначе при свободном порядке в круге план врал бы.
    remaining = done_counts(done)
    plan_json = []
    for s in plan:
        left = remaining.get(s.exercise_id, 0)
        is_done = left > 0
        if is_done:
            remaining[s.exercise_id] = left - 1
        plan_json.append({
            "exercise_id": s.exercise_id,
            "name": by_id[s.exercise_id].name,
            "set_number": s.set_number,
            "total_sets": s.total_sets,
            "is_circuit": s.is_circuit,
            "round_number": s.round_number,
            "total_rounds": s.total_rounds,
            "done": is_done,
        })

    timer = await orm_get_rest_timer(session, user.user_id)

    return {
        "ok": True,
        "session_id": str(training_session.id),
        "pre_feeling": getattr(training_session, "pre_feeling", None),
        "ai_tone": (ai_plan_data or {}).get("session_tone"),
        "day": day_json(day) if day else None,
        "finished": step is None,
        "progress": {"done": len(done), "total": len(plan)},
        "current": current,
        "circuit": circuit,
        "plan": plan_json,
        "sets": [
            {
                "id": s.id,
                "exercise_id": s.exercise_id,
                # Упражнение могли удалить из дня уже после того, как подход записан.
                "name": by_id[s.exercise_id].name if s.exercise_id in by_id else "—",
                "weight": s.weight,
                "reps": s.repetitions,
                # Пропущенный подход экран показывает, но иначе: он занимает своё
                # место в тренировке, а результата за ним нет.
                "skipped": s.skipped,
            }
            for s in done
        ],
        "rest": rest_json(timer),
    }
