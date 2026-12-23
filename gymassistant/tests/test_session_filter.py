"""Тесты фильтрации случайных/тестовых 1-подходных сессий."""
from datetime import datetime, timedelta
import sys
from pathlib import Path

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from database.models import (  # noqa: E402
    AdminExercises,
    Base,
    Exercise,
    ExerciseCategory,
    Set,
    TrainingDay,
    TrainingProgram,
    TrainingSession,
    User,
)
from database.orm_extra import (  # noqa: E402
    orm_get_exercise_history_6w,
    orm_get_exercise_progress,
    orm_get_max_weight_by_identity,
    orm_get_prev_sets_by_identity,
    orm_get_sessions_summary,
)


@pytest.mark.anyio
async def test_fake_one_set_session_filtered_from_multi_exercise_day():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    sm = async_sessionmaker(engine, expire_on_commit=False)

    now = datetime.utcnow()
    async with sm() as s:
        u = User(user_id=101, name="Test", weight=80)
        cat = ExerciseCategory(name="Грудь")
        s.add_all([u, cat])
        await s.flush()

        a1 = AdminExercises(name="Брусья", category_id=cat.id, description="", equipment="bodyweight")
        a2 = AdminExercises(name="Тяга", category_id=cat.id, description="", equipment="stack")
        prog = TrainingProgram(user_id=u.user_id, name="P")
        s.add_all([a1, a2, prog])
        await s.flush()

        day = TrainingDay(training_program_id=prog.id, day_of_week="Воскресенье")
        s.add(day)
        await s.flush()

        ex1 = Exercise(name="Брусья", description="", position=1, training_day_id=day.id, admin_exercise_id=a1.id, base_sets=3, base_reps=10)
        ex2 = Exercise(name="Тяга", description="", position=2, training_day_id=day.id, admin_exercise_id=a2.id, base_sets=3, base_reps=10)
        s.add_all([ex1, ex2])
        await s.flush()

        # Настоящая сессия: 3 подхода на Брусьях (40x10, 40x8, 35x9)
        real_s = TrainingSession(
            user_id=u.user_id, training_day_id=day.id,
            date=now - timedelta(days=10), finished_at=now - timedelta(days=10) + timedelta(minutes=50),
        )
        # Фейковая сессия: 1 случайный клик (45x10)
        fake_s = TrainingSession(
            user_id=u.user_id, training_day_id=day.id,
            date=now - timedelta(days=2), finished_at=now - timedelta(days=2) + timedelta(minutes=1),
        )
        # Текущая пустая сессия
        cur_s = TrainingSession(user_id=u.user_id, training_day_id=day.id, date=now)
        s.add_all([real_s, fake_s, cur_s])
        await s.flush()

        s.add_all([
            Set(exercise_id=ex1.id, weight=40.0, repetitions=10, training_session_id=real_s.id, skipped=False),
            Set(exercise_id=ex1.id, weight=40.0, repetitions=8, training_session_id=real_s.id, skipped=False),
            Set(exercise_id=ex1.id, weight=35.0, repetitions=9, training_session_id=real_s.id, skipped=False),
            Set(exercise_id=ex1.id, weight=45.0, repetitions=10, training_session_id=fake_s.id, skipped=False),
        ])
        await s.commit()

        prev = await orm_get_prev_sets_by_identity(s, u.user_id, ex1, cur_s.id)
        assert [(x.weight, x.repetitions) for x in prev] == [(40.0, 10), (40.0, 8), (35.0, 9)]

        summary = await orm_get_sessions_summary(s, u.user_id)
        assert len(summary) == 1 and summary[0].id == real_s.id

        progress = await orm_get_exercise_progress(s, u.user_id, ex1)
        assert len(progress) == 1 and progress[0].max_weight == 40.0

        rec = await orm_get_max_weight_by_identity(s, u.user_id, ex1)
        assert rec == 40.0

        h6 = await orm_get_exercise_history_6w(s, u.user_id, ex1, cur_s.id)
        assert len(h6) == 1 and h6[0]["max_w"] == 40.0

    await engine.dispose()


@pytest.mark.anyio
async def test_single_exercise_one_set_day_is_preserved():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    sm = async_sessionmaker(engine, expire_on_commit=False)

    now = datetime.utcnow()
    async with sm() as s:
        u = User(user_id=202, name="Single", weight=80)
        cat = ExerciseCategory(name="Грудь")
        s.add_all([u, cat])
        await s.flush()

        a1 = AdminExercises(name="Жим", category_id=cat.id, description="", equipment="barbell")
        prog = TrainingProgram(user_id=u.user_id, name="P1")
        s.add_all([a1, prog])
        await s.flush()

        day = TrainingDay(training_program_id=prog.id, day_of_week="Понедельник")
        s.add(day)
        await s.flush()

        ex1 = Exercise(name="Жим", description="", position=1, training_day_id=day.id, admin_exercise_id=a1.id, base_sets=1, base_reps=5)
        s.add(ex1)
        await s.flush()

        one = TrainingSession(
            user_id=u.user_id, training_day_id=day.id,
            date=now - timedelta(days=3), finished_at=now - timedelta(days=3),
        )
        cur = TrainingSession(user_id=u.user_id, training_day_id=day.id, date=now)
        s.add_all([one, cur])
        await s.flush()

        s.add(Set(exercise_id=ex1.id, weight=100.0, repetitions=5, training_session_id=one.id, skipped=False))
        await s.commit()

        prev = await orm_get_prev_sets_by_identity(s, u.user_id, ex1, cur.id)
        assert [(x.weight, x.repetitions) for x in prev] == [(100.0, 5)]
        assert len(await orm_get_sessions_summary(s, u.user_id)) == 1
        assert await orm_get_max_weight_by_identity(s, u.user_id, ex1) == 100.0

    await engine.dispose()
