"""Тесты тонкого Telegram-бота: /start, /app и состав роутеров без legacy чат-меню."""
import os
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

import pytest

_TMP_DB = Path(tempfile.mkdtemp()) / "bot.db"
os.environ.setdefault("DB_URL", f"sqlite+aiosqlite:///{_TMP_DB}")
os.environ.setdefault("TOKEN", "123:TEST")
os.environ.setdefault("MINIAPP_BOT_TOKEN", "123:TEST")

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import app as bot_app  # noqa: E402
from handlers import miniapp_entry  # noqa: E402


@pytest.fixture(scope="session")
def anyio_backend():
    return "asyncio"


def test_dispatcher_has_only_active_routers():
    assert bot_app.dp.sub_routers == [
        miniapp_entry.router,
        bot_app.rest_router,
        bot_app.notify_router,
    ]


@pytest.mark.anyio
async def test_open_app_sends_webapp_button(monkeypatch):
    monkeypatch.setattr(miniapp_entry, "MINIAPP_URL", "https://example.test/gym/")
    replies = []

    class DummyMessage:
        chat = SimpleNamespace(type="private")

        async def answer(self, text, reply_markup=None):
            replies.append((text, reply_markup))

    await miniapp_entry.open_app(DummyMessage())
    assert len(replies) == 1
    _text, markup = replies[0]
    btn = markup.inline_keyboard[0][0]
    assert btn.web_app.url == "https://example.test/gym/"
