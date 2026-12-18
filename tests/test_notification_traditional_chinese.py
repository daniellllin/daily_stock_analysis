# -*- coding: utf-8 -*-
"""REPORT_LANGUAGE=zh-tw converts pushed notifications to Traditional Chinese (Taiwan)."""

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

for optional_module in ("litellm", "json_repair"):
    try:
        __import__(optional_module)
    except ModuleNotFoundError:
        sys.modules[optional_module] = mock.MagicMock()

import requests

from src.chinese_script import to_traditional_chinese
from src.config import Config
from src.notification import NotificationService
from src.notification_noise import reset_notification_noise_state
from src.report_language import (
    is_supported_report_language_value,
    is_traditional_chinese_report_language,
    normalize_report_language,
)

SIMPLIFIED = "📊 贵州茅台 股价 买入 观望 软件 信息"
TRADITIONAL = "📊 貴州茅台 股價 買入 觀望 軟體 資訊"


def _ok_response() -> requests.Response:
    response = requests.Response()
    response.status_code = 200
    response.json = lambda: {"ok": True}
    return response


def _telegram_config(**overrides) -> Config:
    return Config(
        stock_list=[],
        telegram_bot_token="123:abc",
        telegram_chat_id="42",
        **overrides,
    )


class ReportLanguageAliasTestCase(unittest.TestCase):
    def test_traditional_aliases_keep_zh_pipeline(self) -> None:
        for value in ("zh-tw", "ZH_TW", "zh-hant", "zh_hant"):
            self.assertTrue(is_supported_report_language_value(value), value)
            self.assertEqual(normalize_report_language(value), "zh", value)
            self.assertTrue(is_traditional_chinese_report_language(value), value)

    def test_other_languages_are_not_traditional(self) -> None:
        for value in (None, "", "zh", "zh-cn", "en", "ko"):
            self.assertFalse(is_traditional_chinese_report_language(value), value)

    def test_conversion_uses_taiwan_phrasing_and_is_idempotent(self) -> None:
        converted = to_traditional_chinese(SIMPLIFIED)
        self.assertEqual(converted, TRADITIONAL)
        self.assertEqual(to_traditional_chinese(converted), converted)
        self.assertIsNone(to_traditional_chinese(None))

    def test_conversion_keeps_common_tai_character(self) -> None:
        self.assertEqual(to_traditional_chinese("台积电 台股 新台币"), "台積電 台股 新台幣")


class ConfigParseTestCase(unittest.TestCase):
    @mock.patch("src.config.setup_env")
    @mock.patch.object(Config, "_parse_litellm_yaml", return_value=[])
    def _load(self, env_value, _mock_yaml, _mock_setup_env) -> Config:
        with tempfile.TemporaryDirectory() as temp_dir:
            env_path = Path(temp_dir) / ".env"
            env_path.write_text("", encoding="utf-8")
            env = {"ENV_FILE": str(env_path)}
            if env_value is not None:
                env["REPORT_LANGUAGE"] = env_value
            with mock.patch.dict(os.environ, env, clear=True):
                return Config._load_from_env()

    def test_zh_tw_enables_traditional_conversion(self) -> None:
        config = self._load("zh-tw")
        self.assertEqual(config.report_language, "zh")
        self.assertTrue(config.report_traditional_chinese)

    def test_default_and_zh_keep_simplified(self) -> None:
        for value in (None, "zh", "en"):
            config = self._load(value)
            self.assertFalse(config.report_traditional_chinese, value)


class NotificationConversionTestCase(unittest.TestCase):
    def setUp(self) -> None:
        reset_notification_noise_state()

    def _sent_texts(self, mock_post: mock.MagicMock) -> list:
        return [call.kwargs["json"]["text"] for call in mock_post.call_args_list]

    @mock.patch("src.notification.get_config")
    @mock.patch("requests.post")
    def test_send_converts_telegram_text(self, mock_post, mock_get_config) -> None:
        mock_get_config.return_value = _telegram_config(report_traditional_chinese=True)
        mock_post.return_value = _ok_response()

        self.assertTrue(NotificationService().send(SIMPLIFIED))

        texts = self._sent_texts(mock_post)
        self.assertTrue(texts)
        self.assertTrue(all("股價" in text and "股价" not in text for text in texts))

    @mock.patch("src.notification.get_config")
    @mock.patch("requests.post")
    def test_direct_channel_call_converts_text(self, mock_post, mock_get_config) -> None:
        # The pipeline's aggregate report path calls send_to_telegram() directly.
        mock_get_config.return_value = _telegram_config(report_traditional_chinese=True)
        mock_post.return_value = _ok_response()

        self.assertTrue(NotificationService().send_to_telegram(SIMPLIFIED))

        self.assertIn("貴州茅台", self._sent_texts(mock_post)[0])

    @mock.patch("src.notification.get_config")
    @mock.patch("requests.post")
    def test_default_config_sends_original_text(self, mock_post, mock_get_config) -> None:
        mock_get_config.return_value = _telegram_config()
        mock_post.return_value = _ok_response()

        self.assertTrue(NotificationService().send(SIMPLIFIED))

        texts = self._sent_texts(mock_post)
        self.assertTrue(texts)
        self.assertTrue(all("股价" in text for text in texts))


if __name__ == "__main__":
    unittest.main()
