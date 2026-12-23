"""
Что предложить на следующей тренировке: повысить, держать или сбросить.

Никакой нейросети здесь нет и не нужно. Прогрессия — не задача предсказания,
а решение по правилам, и правила эти старше приложений: **двойная прогрессия**
(растим повторения внутри плана, добрал верх — растим вес) плюс страховка
**2-for-2** от NSCA (повышаем только если план закрыт ДВЕ тренировки подряд,
а не один удачный день).

Что здесь намеренно НЕ делается:

* Не спрашивается, тяжело ли далось (RPE/RIR). Такого поля в схеме нет, и пока
  его нет, «12 повторений» одинаково выглядят и когда мог ещё пять, и когда умер.
  Это главный недостающий вход, и он же — следующий шаг.
* Не выдумывается вес, которого нет в зале. Прибавка округляется вверх до сетки
  снаряда (services/equipment.py), поэтому на блоке предложение — это ровно
  «+1 блок», а не «+0.9 кг».
* Ничего не предлагается, пока упражнение делали один раз: 2-for-2 требует двух
  тренировок, и подменять его одной — значит предлагать по случайности.

Модуль чистый: ни FastAPI, ни ORM. План + два прошлых раза → предложение.
"""
import math
from dataclasses import dataclass
from typing import Sequence

# Насколько повышать: доля от рабочего веса, округлённая ВВЕРХ до сетки снаряда.
#
# Проценты, а не фиксированная прибавка, потому что +2.5 кг — это 2 % приседа
# и 30 % махов гантелями. Верхняя граница диапазона NSCA (2–10 %) не берётся:
# промахнуться вверх дороже, чем недобрать, — недобор стоит одной лишней недели,
# а перебор роняет подход и запускает деload.
PROGRESS_PCT = 0.025

# Насколько сбрасывать после двух проваленных тренировок. Классические 10 %.
DELOAD_PCT = 0.10

# На сколько повторений можно недобрать, чтобы это ещё не считалось провалом.
# 9 из 10 — обычный день, 7 из 10 — сигнал. Число выбрано симметрично 2-for-2:
# два повторения сверху — повод повысить, два снизу — повод насторожиться.
SHORTFALL = 2

UP = "up"
HOLD = "hold"
DOWN = "down"


@dataclass
class Suggestion:
    """Что подставить в поле веса и почему."""
    action: str
    weight: float
    reason: str | None = None
    target_reps: int | None = None


def round_to_step(value: float, step: float) -> float:
    """Ближайший достижимый на снаряде вес."""
    if step <= 0:
        return round(value, 2)
    return round(round(value / step) * step, 2)


def progress_step(working: float, step: float) -> float:
    """Прибавка: процент от рабочего веса, но не мельче шага снаряда."""
    if step <= 0:
        return 0.0
    return max(step, math.ceil(working * PROGRESS_PCT / step) * step)


def _cleared(sets: Sequence, target_sets: int, target_reps: int) -> bool:
    """
    План закрыт полностью.

    Пропущенных подходов здесь не видно — их отфильтровал слой данных (`_lifted`),
    им в «прошлый раз» нельзя. Поэтому пропуск ловится по КОЛИЧЕСТВУ: подходов
    пришло меньше, чем планировалось, значит план не закрыт.
    """
    return len(sets) >= target_sets and all(s.repetitions >= target_reps for s in sets)


def _failed(sets: Sequence, target_sets: int, target_reps: int) -> bool:
    """Провал: подходов меньше плана или где-то заметный недобор."""
    if not sets:
        return False
    if len(sets) < target_sets:
        return True
    return any(s.repetitions < target_reps - SHORTFALL for s in sets)


def suggest(
    target_sets: int,
    target_reps: int,
    step: float,
    previous: Sequence,
    before_previous: Sequence = (),
) -> Suggestion | None:
    """
    Предложение на ближайший подход.

    `previous` / `before_previous` — подходы этого упражнения из двух последних
    тренировок, где оно делалось (без пропущенных). Порядок между ними значения
    не имеет, важно только, закрыт ли в каждой план.

    None — предлагать нечего: упражнение новое, или все прошлые подходы без веса
    (свой вес без пояса — там растят повторения, а не килограммы, и план это уже
    и есть).
    """
    lifted = [s for s in previous if s.weight > 0]
    if not lifted:
        return None

    # Рабочий вес — максимальный из прошлого раза. Разминочных подходов у нас
    # не бывает: в плане только рабочие, и меньший вес означает, что подход
    # не дожали, а не что он лёгкий.
    working = max(s.weight for s in lifted)
    working_before = max((s.weight for s in before_previous if s.weight > 0), default=0.0)

    done_now = _cleared(previous, target_sets, target_reps)
    done_before = _cleared(before_previous, target_sets, target_reps)

    if done_now and done_before and working_before >= working:
        return Suggestion(UP, round_to_step(working + progress_step(working, step), step))

    if done_now:
        # План закрыт впервые. По 2-for-2 это ещё не повод повышать — подтверди.
        return Suggestion(HOLD, working)

    if _failed(previous, target_sets, target_reps) and _failed(before_previous, target_sets, target_reps):
        return Suggestion(DOWN, _deload(working, step))

    return Suggestion(HOLD, working)


def _deload(working: float, step: float) -> float:
    """
    Сброс на 10 %, но обязательно НИЖЕ рабочего.

    Округление к сетке снаряда может вернуть тот же вес (на 20 кг со ступенью 5
    сброс даёт 18 → округляется обратно в 20), и тогда «понизить» не понизило бы
    ничего, а человек второй раз пошёл бы на тот же провал.
    """
    target = round_to_step(working * (1 - DELOAD_PCT), step)
    if target >= working:
        target = round(working - step, 2)
    return max(target, step if step > 0 else 0.0)



def apply_readiness(
    hint: Suggestion | None,
    readiness_zone: str | None,
    working_weight: float | None = None,
) -> Suggestion | None:
    """
    Адаптирует подсказку прогрессии под дневную готовность:
    в красный день (Readiness < 45) не предлагает повышение веса (UP → HOLD).
    """
    if hint is None or readiness_zone != "red":
        return hint
    if hint.action == UP:
        target = working_weight if (working_weight is not None and working_weight > 0) else hint.weight
        return Suggestion(HOLD, target, reason="readiness_red")
    if hint.action == HOLD:
        return Suggestion(HOLD, hint.weight, reason="readiness_red_light")
    return hint




def has_live_struggle(
    done_sets: Sequence,
    exercises_by_id: dict,
    prev_working_weights: dict[int, float] | None = None,
) -> bool:
    """True только если живые подходы текущей сессии реально доказали спад."""
    for s in done_sets or ():
        if bool(getattr(s, "skipped", False)):
            return True
        ex_id = getattr(s, "exercise_id", None)
        ex = exercises_by_id.get(ex_id) if ex_id is not None else None
        base_reps = int(getattr(ex, "base_reps", 0) or 0) if ex is not None else 0
        reps = int(getattr(s, "repetitions", 0) or 0)
        if base_reps > 0 and reps <= base_reps - SHORTFALL:
            return True
        if prev_working_weights and ex_id in prev_working_weights:
            prev_w = prev_working_weights[ex_id]
            w = float(getattr(s, "weight", 0.0) or 0.0)
            if prev_w and prev_w > 0 and 0 < w < float(prev_w):
                return True
    return False


def apply_ai_decision(
    hint: Suggestion | None,
    decision: dict | None,
    *,
    step: float,
    working_weight: float | None,
    base_reps: int,
    min_confidence: float = 0.70,
    allow_light: bool = True,
) -> Suggestion | None:
    """
    Накладывает адаптивное решение `gemini-decision-2` поверх базовой прогрессии 2-for-2.
    При отсутствии решения, низкой уверенности (< min_confidence) или нулевом весе
    бесшовно возвращает детерминированный `hint`.
    """
    if not decision or not working_weight or working_weight <= 0:
        return hint
    try:
        conf = float(decision.get("confidence") or 0.0)
    except (TypeError, ValueError):
        return hint
    if conf < min_confidence:
        return hint

    mode = str(decision.get("mode") or "").upper()
    if mode == "PROGRESS_WEIGHT":
        return Suggestion(
            UP,
            round_to_step(working_weight + progress_step(working_weight, step), step),
            reason="ai_up",
        )
    if mode == "PROGRESS_REPS":
        return Suggestion(
            HOLD,
            working_weight,
            reason="ai_reps",
            target_reps=max(1, int(base_reps)) + 2,
        )
    if mode == "HOLD":
        return Suggestion(HOLD, working_weight, reason="ai_hold")
    if mode == "LIGHT_DAY":
        if not allow_light:
            return Suggestion(HOLD, working_weight, reason="ai_test_weight")
        return Suggestion(DOWN, _deload(working_weight, step), reason="ai_light")
    if mode == "DELOAD":
        if not allow_light and (hint is None or hint.action != DOWN):
            return Suggestion(HOLD, working_weight, reason="ai_test_weight")
        return Suggestion(DOWN, _deload(working_weight, step), reason="ai_deload")
    return hint
