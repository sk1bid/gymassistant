"""Тренировочный процесс: старт, запись подходов, правка, завершение."""
import uuid

from fastapi import APIRouter, HTTPException

from database.orm_extra import (
    orm_add_skipped_sets,
    orm_delete_set,
    orm_finish_training_session,
    orm_get_active_session,
    orm_get_sets_of_session,
    orm_start_rest_timer,
    orm_start_training_session,
    orm_stop_rest_timer,
    orm_update_set,
)
from database.orm_query import orm_add_set, orm_get_exercises, orm_get_program, orm_get_training_day
from miniapp.db import Session
from miniapp.deps import CurrentUser
from miniapp.ownership import own_day, own_exercise, own_set, own_training_session
from miniapp.schemas import FinishTrainingIn, SetEditIn, SetIn, SkipIn, StartTrainingIn
from miniapp.state import DEFAULT_CIRCULAR_ROUNDS, exercise_card, training_state
from services.workout import build_plan, current_step, done_counts, rest_after

router = APIRouter(prefix="/api/training", tags=["training"])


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
    return await training_state(session, user, started)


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
    closed = current_step(plan, done_before)

    await orm_add_set(session, {
        "exercise_id": exercise.id,
        "weight": body.weight,
        "repetitions": body.reps,
        "training_session_id": training.id,   # UUID, а не строка — см. parse_session_id
    })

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
    label = f"{names.get(following.exercise_id, '')} — подход {following.set_number}"
    target = await _target_of(session, user, training, by_id.get(following.exercise_id), following, done)
    await orm_start_rest_timer(
        session,
        user_id=user.user_id,
        chat_id=user.user_id,  # приватный чат с ботом: chat_id совпадает с user_id
        seconds=seconds,
        # Колонка — String(150), а имя своего упражнения может занять все 150.
        next_up=(f"{label}: {target}" if target else label)[:150],
    )


def _blocks_word(n: int) -> str:
    if n % 10 == 1 and n % 100 != 11:
        return f"{n} блок"
    if 2 <= n % 10 <= 4 and not 12 <= n % 100 <= 14:
        return f"{n} блока"
    return f"{n} блоков"


async def _target_of(session: Session, user, training, exercise, following, done) -> str | None:
    """
    Что делать на следующем подходе: «60 кг × 8».

    Пинг бота читают с заблокированного экрана, и одного названия мало: чтобы
    повесить блины, нужен вес. Правило то же, чем экран подхода предзаполняет
    поля (startingWeight в workout.js): сегодняшний подход → подсказка прогрессии →
    прошлый раз. Иначе в чате и в приложении стояли бы разные числа.
    """
    if exercise is None:
        return None

    card = await exercise_card(session, user.user_id, exercise, training.id)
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
    if card["equipment"] == "stack" and card["step"] > 0:
        return f"{_blocks_word(max(0, round(weight / card['step'])))} × {reps}"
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

    # Пропускать можно только текущий шаг. Дело не в строгости: подходы обязаны
    # ложиться в порядке плана — на этом стоит и вычисление шага, и определение
    # только что закрытого шага в _schedule_rest. Пропуск в середине плана сломал бы
    # и то, и другое.
    if step.exercise_id != exercise.id:
        raise HTTPException(400, "это не текущее упражнение")

    count = 1
    if body.whole_exercise:
        planned = sum(1 for s in plan if s.exercise_id == exercise.id)
        count = planned - done_counts(done).get(exercise.id, 0)

    await orm_add_skipped_sets(session, training.id, exercise.id, count)
    await _schedule_rest(
        session, user, training,
        closed=step, program=program, exercises=exercises, plan=plan,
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
