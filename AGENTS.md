# AGENTS.md — правила и карта проекта GYM.assistant

> **Навигация:** подробный разбор архитектуры и решений — [ONBOARDING.md](ONBOARDING.md), гибридная схема и таймер в БД — [gymassistant/miniapp/README.md](gymassistant/miniapp/README.md).
> **Правило документации:** журнал сессий здесь **не ведём** — историю хранит `git log`. Обновляй `AGENTS.md` только при изменении инвариантов, архитектуры или рабочих команд.

## Архитектура вкратце

Монорепо из двух процессов над общей PostgreSQL 16 (SQLAlchemy 2.0 async, `database/orm_query.py`, `orm_extra.py`, `orm_notify.py`, `orm_health.py`):
- **Mini App (`gymassistant/miniapp/`)** — FastAPI + Vanilla ES-модули без сборки (`miniapp/static/`), весь пользовательский UI (тренировка, программы, каталог, история, графики, настройки уведомлений). Авторизация — локальный HMAC-SHA256 `X-Init-Data` (`miniapp/auth.py`).
- **Telegram Bot (`gymassistant/app.py`)** — aiogram 3 (polling через хостовый `sing-box` SOCKS5 `10.42.0.1:11083`), точка входа (`/start`, `/app`, `MenuButtonWebApp`) и единственный канал уведомлений: `workers/rest_notifier.py` (тик 5с) и `workers/notifier.py` (тик 60с + `services/notifications.py`).
- **Health-Sync (`gymassistant/scripts/sync_health.py`)** — k8s CronJob `gym-health-sync` (ежечасно), забирает метрики Apple Health из `hae-server` (`ns: health-export`) и делает upsert в `health_metric` для Grafana (`ns: monitoring`, дашборд `gym-health`).

ML-стека (`press_api/`, `predictor.py`, `neiro_api.py`) в проекте нет — прогрессия весов (`services/progression.py`) полностью детерминированная (NSCA 2-for-2).

## Незыблемые правила (инварианты)

1. **Пинг отдыха = удалить старое + отправить новое**, никогда не `editMessageText` (edit не даёт пуша и вибрации).
2. **Stateless-тренировка:** текущее состояние не хранится между запросами — план (`build_plan`) минус записанные `Set` = текущий шаг (`services/workout.py`, `miniapp/state.py`).
3. **Владение ресурсами:** любым ID с фронта не верим — всегда проверяем через `miniapp/ownership.py`.
4. **Время и часовые пояса:** в БД только naive-UTC; календарь считается в поясе клиента (`X-Timezone`, сохраняется в `user.timezone` для воркера уведомлений).
5. **Уведомления — claim before send:** сперва вставляем запись в `notification` по уникальному ключу `(user_id, kind, dedup)`, и только потом вызываем `bot.send_message`.
6. **Ограничения уведомлений:** ≤ 1 ambient-уведомление в сутки, тихие часы `22:00–07:00` в поясе пользователя; напоминание о тренировке (`day`) — исключение.
7. **Каталог пресетов:** `gymassistant/miniapp/seed.py` — единственный источник правды по именам, категориям и снаряду; база догоняется при старте.
8. **Схема БД и два контура:** прод (`postgres` в `gym-prod`) и тест (`gym-miniapp-db` в `gym-prod`) — **разные БД**; миграции Alembic нужно применять к обеим. На старте `missing_schema()` роняет приложение, если БД отстаёт от `models.py`.
9. **CI/CD и деплой:** прод деплоится пушем в `origin/main` (`.github/workflows/deploy.yaml`: pytest → GHCR → Job `gym-migrate` → apply манифестов). Прокси бота в live-кластере — хостовый `sing-box` (`socks5://10.42.0.1:11083`), не `ss-client`.
10. **Кеш Mini App:** при правке `miniapp/static/styles.css` бампать `?v=N` в `MINIAPP_URL` (`k8s/bot-prod.yaml`).
11. **Grafana и HAE:** после любого `kubectl apply` ConfigMap дашбордов обязательно делать `kubectl -n monitoring rollout restart deploy/grafana` (hot-reload ненадёжен). В `health_metric` уникальность включает `source` — следить за форматом строки `source` из HAE; энергия в БД хранится в кДж (в запросах делится на `4.184` для ккал).
12. **Секреты:** никогда не коммитить `.env`, `miniapp/.token`, `xray-config.json`, `ss-bot-config` и реальные пароли в `docker-compose.yml` / `k8s/`.

## Ключевые команды

```bash
# Тесты (из gymassistant/, в локальном venv)
pytest tests/ -q

# Локальный запуск Mini App (из gymassistant/)
DB_URL=sqlite+aiosqlite:///./demo.db MINIAPP_BOT_TOKEN=<token> uvicorn miniapp.main:app --port 8099

# Миграции Alembic (из gymassistant/)
DB_URL=<url> alembic upgrade head
alembic revision --autogenerate -m "<msg>"

# Рестарт test-пода после правок Python на сервере
kubectl -n gym-prod rollout restart deploy/gym-miniapp-test

# Рестарт Grafana после правки ConfigMap дашборда
kubectl -n monitoring rollout restart deploy/grafana
```

## Раскладка ключевых каталогов

- `gymassistant/app.py`, `handlers/`, `workers/` — бот и фоновые воркеры
- `gymassistant/miniapp/` (`main.py`, `auth.py`, `deps.py`, `ownership.py`, `seed.py`, `routers/`, `static/`) — Mini App backend + SPA
- `gymassistant/database/` (`models.py`, `engine.py`, `orm_query.py`, `orm_extra.py`, `orm_notify.py`, `orm_health.py`) — БД и ORM
- `gymassistant/services/` (`clock.py`, `workout.py`, `equipment.py`, `progression.py`, `progress.py`, `notifications.py`, `health_sync.py`) — доменная логика
- `gymassistant/alembic/` — миграции, `gymassistant/tests/` — 148 тестов, `gymassistant/k8s/` — манифесты k3s
