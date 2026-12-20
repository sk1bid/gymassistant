"""
Чистый клиент и триггеры live-пересчёта для хостового сервиса `gym-decider`.

Не тянет никаких внешних HTTP-зависимостей (только stdlib `urllib.request`).
При любом таймауте или недоступности сервиса тихо возвращает None — тренировка
продолжается на детерминированной прогрессии `2-for-2` + `apply_readiness`.
"""
from __future__ import annotations

import asyncio
import json
import urllib.request


def should_redecide_live(
    *,
    skipped: bool,
    weight: float,
    reps: int,
    base_reps: int,
    expected_weight: float | None,
    step: float,
    done_sets_for_ex: int,
    target_sets: int,
) -> bool:
    """Решает, нужен ли live-пересчёт gemini-decision-2 после подхода."""
    if skipped:
        return True
    if reps < base_reps - 1 or reps >= base_reps + 2:
        return True
    if expected_weight and expected_weight > 0:
        if abs(float(weight) - float(expected_weight)) >= max(float(step), 0.5):
            return True
    if target_sets > 0 and done_sets_for_ex == target_sets:
        return True
    return False


def _post_json(url: str, payload: dict, timeout: float) -> dict | None:
    try:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=data,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=timeout) as resp:
            if resp.status != 200:
                return None
            out = json.loads(resp.read().decode("utf-8"))
            if isinstance(out, dict) and out.get("ok"):
                return out
    except Exception:
        return None
    return None


async def request_ai_plan(
    context: dict,
    *,
    url: str,
    timeout: float = 2.5,
) -> dict | None:
    """Асинхронно запрашивает план у `gym-decider` (без блокировки event loop)."""
    if not url:
        return None
    return await asyncio.to_thread(_post_json, url, context, timeout)
