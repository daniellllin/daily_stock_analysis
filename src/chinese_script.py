# -*- coding: utf-8 -*-
"""Simplified -> Traditional Chinese (Taiwan) conversion for outgoing notifications.

Enabled by ``REPORT_LANGUAGE=zh-tw`` (or ``zh-hant``). Analysis, prompts and stored
reports stay in Simplified Chinese; only the text pushed to notification channels
is converted with OpenCC's ``s2twp`` profile (Taiwan characters and phrasing).
"""

from __future__ import annotations

import logging
import threading
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

_OPENCC_PROFILE = "s2twp"
_converter_lock = threading.Lock()
_converter: Optional[Callable[[str], str]] = None
_converter_unavailable = False


def _get_converter() -> Optional[Callable[[str], str]]:
    global _converter, _converter_unavailable
    if _converter is not None or _converter_unavailable:
        return _converter
    with _converter_lock:
        if _converter is None and not _converter_unavailable:
            try:
                from opencc import OpenCC

                _converter = OpenCC(_OPENCC_PROFILE).convert
            except Exception as exc:  # pragma: no cover - depends on install state
                _converter_unavailable = True
                logger.warning(
                    "Traditional Chinese conversion unavailable (install opencc-python-reimplemented): %s",
                    exc,
                )
    return _converter


def to_traditional_chinese(text: Any) -> Any:
    """Convert Simplified Chinese text to Taiwan Traditional Chinese.

    Non-string or empty input is returned unchanged. If OpenCC is not installed the
    original text is returned and a warning is logged once, so delivery never fails
    because of conversion.
    """
    if not isinstance(text, str) or not text:
        return text
    converter = _get_converter()
    if converter is None:
        return text
    try:
        # s2twp maps every 台 to 臺 (臺積電, 新臺幣); everyday Taiwan usage keeps 台.
        return converter(text).replace("臺", "台")
    except Exception as exc:  # pragma: no cover - defensive
        logger.warning("Traditional Chinese conversion failed, sending original text: %s", exc)
        return text
