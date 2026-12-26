"""Offline runtime probe. No WeChat connection, capture, user input or API calls."""
import importlib.util
import json
import sys


def available(name):
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, AttributeError, ValueError):
        return False


def check_ocr():
    for package in ("winsdk", "winrt"):
        try:
            from importlib import import_module
            language = import_module(package + ".windows.globalization").Language
            engine = import_module(package + ".windows.media.ocr").OcrEngine
            import_module(package + ".windows.graphics.imaging")
            import_module(package + ".windows.storage.streams")
            if engine.try_create_from_language(language("zh-Hans-CN")):
                return True
        except Exception:
            continue
    return False


def diagnose():
    try:
        from inspect import signature
        from PIL import ImageGrab
        can_capture = "window" in signature(ImageGrab.grab).parameters
    except Exception:
        can_capture = False
    return [
        ["Windows / Python 3.10+", sys.platform == "win32" and sys.version_info >= (3, 10)],
        ["微信读取组件 wechatauto", available("wechatauto")],
        ["长文本 zstandard", available("zstandard")],
        ["键鼠与窗口 pywin32 / psutil", all(available(m) for m in (
            "win32api", "win32gui", "win32clipboard", "win32process", "pythoncom", "psutil"))],
        ["后台控件 uiautomation", available("uiautomation")],
        ["图像分析 numpy / Pillow", available("numpy") and available("PIL")],
        ["浮窗复核 Pillow 11.2.1+", can_capture],
        ["简体中文 OCR", check_ocr()],
    ]


if __name__ == "__main__":
    print(json.dumps(diagnose()))
