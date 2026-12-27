#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""PC Remote Session Helper — действия в интерактивной сессии пользователя.

Агент PCRemoteAgent работает от SYSTEM в сессии 0 и не может управлять
громкостью, экраном и окнами пользователя. Этот помощник запускается при
входе пользователя в его сессии и слушает только 127.0.0.1.

Запросы принимаются только с секретом, производным от токена агента.
Сторонние библиотеки не нужны: Python 3.8+, стандартная библиотека и
встроенные средства Windows (PowerShell/.NET, user32.dll).
"""

from __future__ import annotations

import base64
import ctypes
import hashlib
import hmac
import json
import logging
import logging.handlers
import mimetypes
import os
import queue
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlsplit

APP_VERSION = "1.1.9"
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE_DIR, "config.json")
LOG_PATH = os.path.join(BASE_DIR, "session_helper.log")
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
IS_WINDOWS = os.name == "nt"

DEFAULT_SESSION_PORT = 8767
BT_APP_NAME = "Bluetooth Audio Receiver"
BT_APP_ID_FALLBACK = "55746MarkSmirnov.BluetoothAudioReveicer_xwrbx6997tsfc!App"
BT_OPEN_BUTTON_ID = "OpenAudioPlaybackConnectionButtonButton"
BT_CLOSE_BUTTON_ID = "CloseAudioPlaybackConnectionButtonButton"
WARP_APP_NAME = "WARP AutoContinue"
WARP_EXE_NAME = "WARP AutoContinue.exe"

CLOUDFLARE_APP_NAME = "Cloudflare WARP"
WARP_CLI_NAME = "warp-cli.exe"
CLOUDFLARE_MODES = [
    {"id": "warp", "label": "WARP"},
    {"id": "doh", "label": "DNS через HTTPS (DoH)"},
    {"id": "warp+doh", "label": "WARP + DoH"},
    {"id": "dot", "label": "DNS через TLS (DoT)"},
    {"id": "warp+dot", "label": "WARP + DoT"},
    {"id": "proxy", "label": "Прокси (SOCKS5)"},
    {"id": "tunnel_only", "label": "Только туннель"},
]
_CLOUDFLARE_MODE_IDS = {item["id"] for item in CLOUDFLARE_MODES}
_CLOUDFLARE_MODE_LABELS = {item["id"]: item["label"] for item in CLOUDFLARE_MODES}
_CLOUDFLARE_MODE_ALIASES = {
    "warp": "warp",
    "doh": "doh",
    "warp+doh": "warp+doh",
    "warp+dns-over-https": "warp+doh",
    "warpwithdnsoverhttps": "warp+doh",
    "dns-over-https": "doh",
    "dnsoverhttps": "doh",
    "dot": "dot",
    "warp+dot": "warp+dot",
    "warp+dns-over-tls": "warp+dot",
    "warpwithdnsovertls": "warp+dot",
    "dns-over-tls": "dot",
    "dnsovertls": "dot",
    "proxy": "proxy",
    "tunnel_only": "tunnel_only",
    "tunnelonly": "tunnel_only",
}
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
SW_SHOWMINNOACTIVE = 7

CONFIG = {}
CATALOG_LOCK = threading.Lock()
CATALOG_CACHE = {"at": 0.0, "apps": []}
CATALOG_TTL = 300.0

MAX_UPLOAD_BYTES = 32 * 1024 * 1024 * 1024
FILE_ATTRIBUTE_HIDDEN = 0x2
RESERVED_NAMES = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}

log = logging.getLogger("pcremote.session")


# --------------------------------------------------------------------------
# Конфигурация и журнал
# --------------------------------------------------------------------------


def normalize_token(value):
    return re.sub(r"[^A-Z0-9]", "", (value or "").upper())


def load_config():
    config = {
        "port": 8765,
        "session_port": DEFAULT_SESSION_PORT,
        "discovery_port": 8766,
        "token": "",
    }
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8-sig") as handle:
            loaded = json.load(handle)
        if isinstance(loaded, dict):
            config.update(loaded)
    except (OSError, ValueError):
        pass
    try:
        config["session_port"] = int(config.get("session_port") or DEFAULT_SESSION_PORT)
    except (TypeError, ValueError):
        config["session_port"] = DEFAULT_SESSION_PORT
    return config


def session_secret():
    token = normalize_token(CONFIG.get("token", ""))
    return hmac.new(
        token.encode("ascii", "ignore"), b"pcremote-session-v1", hashlib.sha256
    ).hexdigest()


def setup_logging():
    log.setLevel(logging.INFO)
    log.handlers.clear()
    formatter = logging.Formatter("%(asctime)s [%(levelname)s] %(message)s")
    try:
        handler = logging.handlers.RotatingFileHandler(
            LOG_PATH, maxBytes=512 * 1024, backupCount=2, encoding="utf-8"
        )
        handler.setFormatter(formatter)
        log.addHandler(handler)
    except OSError:
        pass
    if sys.stderr is not None and sys.stderr.isatty():
        console = logging.StreamHandler()
        console.setFormatter(formatter)
        log.addHandler(console)


def current_session_id():
    try:
        session_id = ctypes.c_uint()
        ctypes.windll.kernel32.ProcessIdToSessionId(
            ctypes.windll.kernel32.GetCurrentProcessId(), ctypes.byref(session_id)
        )
        return int(session_id.value)
    except Exception:  # noqa: BLE001
        return -1


# --------------------------------------------------------------------------
# Ввод: клавиши, громкость, медиа
# --------------------------------------------------------------------------

user32 = ctypes.windll.user32 if IS_WINDOWS else None

KEYEVENTF_EXTENDEDKEY = 0x0001
KEYEVENTF_KEYUP = 0x0002

VK_MEDIA_NEXT = 0xB0
VK_MEDIA_PREV = 0xB1
VK_MEDIA_STOP = 0xB2
VK_MEDIA_PLAY_PAUSE = 0xB3
VK_VOLUME_MUTE = 0xAD
VK_VOLUME_DOWN = 0xAE
VK_VOLUME_UP = 0xAF

MEDIA_KEYS = {
    "next": (VK_MEDIA_NEXT, True),
    "prev": (VK_MEDIA_PREV, True),
    "previous": (VK_MEDIA_PREV, True),
    "stop": (VK_MEDIA_STOP, True),
    "play": (VK_MEDIA_PLAY_PAUSE, True),
    "pause": (VK_MEDIA_PLAY_PAUSE, True),
    "play_pause": (VK_MEDIA_PLAY_PAUSE, True),
    "toggle": (VK_MEDIA_PLAY_PAUSE, True),
}

MODIFIERS = {
    "ctrl": 0x11,
    "control": 0x11,
    "alt": 0x12,
    "shift": 0x10,
    "win": 0x5B,
    "windows": 0x5B,
    "meta": 0x5B,
}

SPECIAL_KEYS = {
    "enter": (0x0D, False),
    "return": (0x0D, False),
    "esc": (0x1B, False),
    "escape": (0x1B, False),
    "tab": (0x09, False),
    "space": (0x20, False),
    "backspace": (0x08, False),
    "delete": (0x2E, True),
    "del": (0x2E, True),
    "insert": (0x2D, True),
    "ins": (0x2D, True),
    "home": (0x24, True),
    "end": (0x23, True),
    "pageup": (0x21, True),
    "pgup": (0x21, True),
    "pagedown": (0x22, True),
    "pgdn": (0x22, True),
    "up": (0x26, True),
    "down": (0x28, True),
    "left": (0x25, True),
    "right": (0x27, True),
    "printscreen": (0x2C, True),
    "prtsc": (0x2C, True),
    "pause": (0x13, False),
    "capslock": (0x14, False),
    "numlock": (0x90, True),
    "scrolllock": (0x91, False),
    "minus": (0xBD, False),
    "-": (0xBD, False),
    "plus": (0xBB, False),
    "=": (0xBB, False),
    "comma": (0xBC, False),
    ",": (0xBC, False),
    "period": (0xBE, False),
    ".": (0xBE, False),
    "slash": (0xBF, False),
    "/": (0xBF, False),
    "backslash": (0xDC, False),
    "\\": (0xDC, False),
    "semicolon": (0xBA, False),
    ";": (0xBA, False),
    "quote": (0xDE, False),
    "'": (0xDE, False),
    "bracketleft": (0xDB, False),
    "[": (0xDB, False),
    "bracketright": (0xDD, False),
    "]": (0xDD, False),
    "grave": (0xC0, False),
    "`": (0xC0, False),
}


def key_event(vk, extended=False, up=False):
    if not user32:
        return
    flags = (KEYEVENTF_EXTENDEDKEY if extended else 0) | (
        KEYEVENTF_KEYUP if up else 0
    )
    user32.keybd_event(int(vk), 0, flags, 0)


def tap_key(vk, extended=False, delay=0.025):
    key_event(vk, extended, False)
    time.sleep(delay)
    key_event(vk, extended, True)


def send_media(key):
    spec = MEDIA_KEYS.get(str(key or "").strip().lower())
    if not spec:
        return False, "Неизвестная медиа-клавиша"
    tap_key(spec[0], spec[1], 0.03)
    return True, "Медиа-клавиша отправлена"


def send_volume(steps, mute=False):
    if mute:
        tap_key(VK_VOLUME_MUTE, True, 0.03)
        return True, "Звук переключён"
    try:
        count = int(steps)
    except (TypeError, ValueError):
        return False, "Неверное число шагов громкости"
    count = max(-20, min(20, count))
    if count == 0:
        return False, "Укажите шаг громкости"
    vk = VK_VOLUME_UP if count > 0 else VK_VOLUME_DOWN
    for _ in range(abs(count)):
        tap_key(vk, True, 0.02)
        time.sleep(0.03)
    return True, "Громкость " + ("увеличена" if count > 0 else "уменьшена")


def parse_combo(combo):
    text = str(combo or "").strip()
    if not text:
        raise ValueError("Пустое сочетание клавиш")
    parts = [part.strip().lower() for part in re.split(r"\s*\+\s*", text) if part.strip()]
    if not parts:
        raise ValueError("Пустое сочетание клавиш")
    if len(parts) > 5:
        raise ValueError("Слишком много клавиш в сочетании")

    modifiers = []
    key_vk = None
    key_extended = False
    for part in parts:
        if part in MODIFIERS:
            modifiers.append(MODIFIERS[part])
            continue
        if part in SPECIAL_KEYS:
            key_vk, key_extended = SPECIAL_KEYS[part]
            continue
        match = re.fullmatch(r"f([1-9]|1[0-9]|2[0-4])", part)
        if match:
            key_vk, key_extended = 0x70 + int(match.group(1)) - 1, False
            continue
        if len(part) == 1 and part.isascii() and part.isalnum():
            key_vk, key_extended = ord(part.upper()), False
            continue
        raise ValueError("Неизвестная клавиша: " + part)

    if key_vk is None:
        raise ValueError("В сочетании нет основной клавиши")
    if not modifiers and not (0x70 <= key_vk <= 0x87):
        raise ValueError("Добавьте Ctrl, Alt, Shift или Win")
    return modifiers, key_vk, key_extended


def send_hotkey(combo):
    try:
        modifiers, key_vk, key_extended = parse_combo(combo)
    except ValueError as error:
        return False, str(error)
    for modifier in modifiers:
        key_event(modifier, False, False)
        time.sleep(0.02)
    tap_key(key_vk, key_extended, 0.03)
    for modifier in reversed(modifiers):
        key_event(modifier, False, True)
        time.sleep(0.02)
    return True, "Горячие клавиши отправлены"


MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_MIDDLEDOWN = 0x0020
MOUSEEVENTF_MIDDLEUP = 0x0040
MOUSEEVENTF_WHEEL = 0x0800
MOUSEEVENTF_HWHEEL = 0x01000
KEYEVENTF_UNICODE = 0x0004
INPUT_KEYBOARD = 1
ULONG_PTR = ctypes.c_size_t


class _MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", ctypes.c_long),
        ("dy", ctypes.c_long),
        ("mouseData", ctypes.c_ulong),
        ("dwFlags", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("dwExtraInfo", ULONG_PTR),
    ]


class _KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", ctypes.c_ushort),
        ("wScan", ctypes.c_ushort),
        ("dwFlags", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("dwExtraInfo", ULONG_PTR),
    ]


class _INPUT_UNION(ctypes.Union):
    _fields_ = [("mi", _MOUSEINPUT), ("ki", _KEYBDINPUT)]


class _INPUT(ctypes.Structure):
    _fields_ = [("type", ctypes.c_ulong), ("u", _INPUT_UNION)]


class _POINT(ctypes.Structure):
    _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]


INPUT_LOCK = threading.Lock()
BUTTON_FLAGS = {
    "left": (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    "right": (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
    "middle": (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
}

if user32:
    try:
        user32.mouse_event.argtypes = [
            ctypes.c_ulong,
            ctypes.c_long,
            ctypes.c_long,
            ctypes.c_ulong,
            ctypes.c_void_p,
        ]
        user32.mouse_event.restype = None
        user32.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]
        user32.SetCursorPos.restype = ctypes.c_bool
        user32.GetCursorPos.argtypes = [ctypes.POINTER(_POINT)]
        user32.GetCursorPos.restype = ctypes.c_bool
        user32.SendInput.argtypes = [
            ctypes.c_uint,
            ctypes.POINTER(_INPUT),
            ctypes.c_int,
        ]
        user32.SendInput.restype = ctypes.c_uint
    except Exception:  # noqa: BLE001
        pass


def _clamp_coord(value):
    try:
        return max(0.0, min(1.0, float(value)))
    except (TypeError, ValueError):
        return None


def _mouse_event(flags, dx=0, dy=0, data=0):
    if not user32:
        return
    user32.mouse_event(
        int(flags), int(dx), int(dy), ctypes.c_ulong(int(data) & 0xFFFFFFFF), None
    )


def move_cursor_norm(x, y):
    if not user32:
        return False
    nx = _clamp_coord(x)
    ny = _clamp_coord(y)
    if nx is None or ny is None:
        return False
    vx, vy, vw, vh = capture_rect()
    if vw <= 0 or vh <= 0:
        return False
    px = int(vx + round(nx * (vw - 1)))
    py = int(vy + round(ny * (vh - 1)))
    try:
        return bool(user32.SetCursorPos(px, py))
    except Exception:  # noqa: BLE001
        return False


def mouse_click(button="left", count=1):
    spec = BUTTON_FLAGS.get(str(button or "left").lower())
    if not spec:
        return False, "Неизвестная кнопка мыши"
    try:
        clicks = int(count or 1)
    except (TypeError, ValueError):
        clicks = 1
    clicks = 2 if clicks >= 2 else 1
    for index in range(clicks):
        _mouse_event(spec[0])
        time.sleep(0.03)
        _mouse_event(spec[1])
        if index + 1 < clicks:
            time.sleep(0.07)
    return True, ""


def mouse_button(button, down):
    spec = BUTTON_FLAGS.get(str(button or "left").lower())
    if not spec:
        return False, "Неизвестная кнопка мыши"
    _mouse_event(spec[0] if down else spec[1])
    return True, ""


def mouse_scroll(delta=0, hdelta=0):
    if not user32:
        return False, "Только для Windows"
    try:
        vertical = int(delta or 0)
    except (TypeError, ValueError):
        vertical = 0
    try:
        horizontal = int(hdelta or 0)
    except (TypeError, ValueError):
        horizontal = 0
    vertical = max(-2400, min(2400, vertical))
    horizontal = max(-2400, min(2400, horizontal))
    if vertical:
        _mouse_event(MOUSEEVENTF_WHEEL, 0, 0, vertical)
    if horizontal:
        # Windows HWHEEL положителен при прокрутке вправо.
        _mouse_event(MOUSEEVENTF_HWHEEL, 0, 0, horizontal)
    return True, ""


def send_unicode_text(text):
    if not user32:
        return False, "Только для Windows"
    value = str(text or "")[:1500]
    if not value:
        return True, ""
    try:
        units = value.encode("utf-16-le")
    except UnicodeEncodeError:
        units = value.encode("utf-16-le", "replace")
    events = []
    index = 0
    while index + 1 < len(units):
        code = units[index] | (units[index + 1] << 8)
        index += 2
        if 0xD800 <= code <= 0xDBFF and index + 1 < len(units):
            low = units[index] | (units[index + 1] << 8)
            if 0xDC00 <= low <= 0xDFFF:
                index += 2
                events.append((code, KEYEVENTF_UNICODE))
                events.append((low, KEYEVENTF_UNICODE))
                events.append((low, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP))
                events.append((code, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP))
                continue
        events.append((code, KEYEVENTF_UNICODE))
        events.append((code, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP))
    if not events:
        return True, ""
    inputs = (_INPUT * len(events))()
    for position, (scan, flags) in enumerate(events):
        inputs[position].type = INPUT_KEYBOARD
        inputs[position].u.ki = _KEYBDINPUT(0, scan, flags, 0, 0)
    sent = user32.SendInput(len(events), inputs, ctypes.sizeof(_INPUT))
    if int(sent) != len(events):
        return False, "Windows не принял ввод текста (возможно, активно окно администратора)"
    return True, ""


def send_special_key(name):
    token = str(name or "").strip().lower()
    if not token:
        return False, "Пустая клавиша"
    if token in SPECIAL_KEYS:
        vk, extended = SPECIAL_KEYS[token]
        tap_key(vk, extended, 0.03)
        return True, ""
    match = re.fullmatch(r"f([1-9]|1[0-9]|2[0-4])", token)
    if match:
        tap_key(0x70 + int(match.group(1)) - 1, False, 0.03)
        return True, ""
    if token in MODIFIERS:
        tap_key(MODIFIERS[token], token in ("win", "windows", "meta"), 0.03)
        return True, ""
    return False, "Неизвестная клавиша: " + token


def input_control(data):
    if not IS_WINDOWS or not user32:
        return False, "Только для Windows"
    action = str(data.get("action") or "").strip().lower()
    if action == "move":
        return (True, "") if move_cursor_norm(data.get("x"), data.get("y")) else (False, "Не удалось переместить курсор")
    if action == "click":
        if "x" in data and "y" in data:
            if not move_cursor_norm(data.get("x"), data.get("y")):
                return False, "Не удалось переместить курсор"
        with INPUT_LOCK:
            ok, message = mouse_click(data.get("button"), data.get("count", 1))
        return ok, message
    if action in ("down", "up"):
        if "x" in data and "y" in data:
            move_cursor_norm(data.get("x"), data.get("y"))
        with INPUT_LOCK:
            return mouse_button(data.get("button"), action == "down")
    if action == "scroll":
        with INPUT_LOCK:
            return mouse_scroll(data.get("delta", 0), data.get("hdelta", 0))
    if action in ("text", "type"):
        with INPUT_LOCK:
            return send_unicode_text(data.get("text"))
    if action == "key":
        with INPUT_LOCK:
            return send_special_key(data.get("key"))
    if action == "combo":
        with INPUT_LOCK:
            return send_hotkey(data.get("combo"))
    return False, "Неизвестное действие ввода"


HWND_BROADCAST = 0xFFFF
WM_SYSCOMMAND = 0x0112
SC_MONITORPOWER = 0xF170
ES_CONTINUOUS = 0x80000000
ES_DISPLAY_REQUIRED = 0x00000002

MONITOR_LOCK = threading.Lock()
MONITOR_STATE = {
    "off_at": 0.0,
    "on_at": 0.0,
    "timeout": 900,
    "timeout_at": 0.0,
}


class _GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", ctypes.c_ulong),
        ("Data2", ctypes.c_ushort),
        ("Data3", ctypes.c_ushort),
        ("Data4", ctypes.c_ubyte * 8),
    ]


class _LASTINPUTINFO(ctypes.Structure):
    _fields_ = [("cbSize", ctypes.c_uint), ("dwTime", ctypes.c_uint)]


def _guid(value):
    return _GUID.from_buffer_copy(uuid.UUID(value).bytes_le)


POWER_VIDEO_SUBGROUP = _guid("7516b95f-f776-4464-8c53-06167f40cc99")
POWER_VIDEO_TIMEOUT = _guid("3c0bc021-c8a8-4e07-a973-6b14cbcb2b7e")


def monitor_idle_seconds():
    """Сколько секунд прошло с последнего ввода пользователя."""
    if not user32:
        return 0.0
    try:
        info = _LASTINPUTINFO()
        info.cbSize = ctypes.sizeof(info)
        if not user32.GetLastInputInfo(ctypes.byref(info)):
            return 0.0
        kernel32 = ctypes.windll.kernel32
        kernel32.GetTickCount64.restype = ctypes.c_ulonglong
        current = int(kernel32.GetTickCount64()) & 0xFFFFFFFF
        elapsed = (current - int(info.dwTime)) & 0xFFFFFFFF
        return elapsed / 1000.0
    except Exception:  # noqa: BLE001
        return 0.0


def monitor_timeout_seconds():
    """Таймаут отключения экрана из активной схемы питания (или 15 минут)."""
    now = time.time()
    with MONITOR_LOCK:
        cached_at = float(MONITOR_STATE["timeout_at"])
        cached = int(MONITOR_STATE["timeout"])
    if cached_at and now - cached_at < 120:
        return cached

    timeout = 900
    scheme = ctypes.POINTER(_GUID)()
    try:
        powr = ctypes.windll.powrprof
        powr.PowerGetActiveScheme.restype = ctypes.c_ulong
        powr.PowerGetActiveScheme.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.POINTER(_GUID)),
        ]
        for reader in (powr.PowerReadACValue, powr.PowerReadDCValue):
            reader.restype = ctypes.c_ulong
            reader.argtypes = [
                ctypes.c_void_p,
                ctypes.POINTER(_GUID),
                ctypes.POINTER(_GUID),
                ctypes.POINTER(_GUID),
                ctypes.POINTER(ctypes.c_ulong),
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_ulong),
            ]
        if powr.PowerGetActiveScheme(None, ctypes.byref(scheme)) == 0 and scheme:
            for reader in (powr.PowerReadACValue, powr.PowerReadDCValue):
                value_type = ctypes.c_ulong()
                size = ctypes.c_ulong(4)
                value = ctypes.c_ulong(0)
                rc = reader(
                    None,
                    scheme,
                    ctypes.byref(POWER_VIDEO_SUBGROUP),
                    ctypes.byref(POWER_VIDEO_TIMEOUT),
                    ctypes.byref(value_type),
                    ctypes.byref(value),
                    ctypes.byref(size),
                )
                if rc == 0 and size.value == 4 and 0 <= int(value.value) <= 86400:
                    timeout = int(value.value)
                    break
    except Exception:  # noqa: BLE001
        pass
    finally:
        if scheme:
            try:
                ctypes.windll.kernel32.LocalFree(ctypes.cast(scheme, ctypes.c_void_p))
            except Exception:  # noqa: BLE001
                pass

    with MONITOR_LOCK:
        MONITOR_STATE["timeout"] = timeout
        MONITOR_STATE["timeout_at"] = now
    return timeout


def monitor_off():
    if not user32:
        return False, "Только для Windows"
    try:
        user32.SendMessageW(HWND_BROADCAST, WM_SYSCOMMAND, SC_MONITORPOWER, 2)
        with MONITOR_LOCK:
            MONITOR_STATE["off_at"] = time.time()
            MONITOR_STATE["on_at"] = 0.0
        return True, "Монитор выключен"
    except Exception as error:  # noqa: BLE001
        log.error("Не удалось выключить монитор: %s", error)
        return False, "Не удалось выключить монитор"


def monitor_on():
    if not user32:
        return False, "Только для Windows"
    try:
        user32.SendMessageW(HWND_BROADCAST, WM_SYSCOMMAND, SC_MONITORPOWER, -1)
        try:
            user32.mouse_event.argtypes = [
                ctypes.c_ulong,
                ctypes.c_long,
                ctypes.c_long,
                ctypes.c_ulong,
                ctypes.c_void_p,
            ]
            user32.mouse_event(MOUSEEVENTF_MOVE, 1, 0, 0, None)
            time.sleep(0.05)
            user32.mouse_event(MOUSEEVENTF_MOVE, -1, 0, 0, None)
        except Exception:  # noqa: BLE001
            pass
        try:
            kernel32 = ctypes.windll.kernel32
            kernel32.SetThreadExecutionState.restype = ctypes.c_ulong
            kernel32.SetThreadExecutionState.argtypes = [ctypes.c_ulong]
            kernel32.SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED)
            time.sleep(0.15)
            kernel32.SetThreadExecutionState(ES_CONTINUOUS)
        except Exception:  # noqa: BLE001
            pass
        with MONITOR_LOCK:
            MONITOR_STATE["on_at"] = time.time()
            MONITOR_STATE["off_at"] = 0.0
        return True, "Монитор включён"
    except Exception as error:  # noqa: BLE001
        log.error("Не удалось включить монитор: %s", error)
        return False, "Не удалось включить монитор"


def monitor_state():
    now = time.time()
    idle = monitor_idle_seconds()
    timeout = monitor_timeout_seconds()
    last_input_at = now - idle
    with MONITOR_LOCK:
        off_at = float(MONITOR_STATE["off_at"])
        on_at = float(MONITOR_STATE["on_at"])
    if off_at and last_input_at > off_at + 0.75:
        # Пользователь снова коснулся клавиатуры/мыши — экран уже горит.
        off_at = 0.0
        with MONITOR_LOCK:
            MONITOR_STATE["off_at"] = 0.0
    if off_at:
        is_on = False
    else:
        since = max(last_input_at, on_at)
        is_on = timeout <= 0 or (now - since) < timeout
    return {
        "monitor_on": bool(is_on),
        "explicit_off": bool(off_at),
        "idle_seconds": round(max(0.0, idle), 1),
        "timeout_seconds": int(timeout),
    }


# --------------------------------------------------------------------------
# Запуск PowerShell
# --------------------------------------------------------------------------


def run_powershell(script, timeout=25):
    encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    command = [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        encoded,
    ]
    try:
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            creationflags=CREATE_NO_WINDOW,
        )
    except subprocess.TimeoutExpired:
        return None, "PowerShell не ответил вовремя"
    except Exception as error:  # noqa: BLE001
        return None, "Не удалось запустить PowerShell: " + str(error)
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip()
        if len(detail) > 600:
            detail = detail[-600:]
        return None, detail or "PowerShell завершился с ошибкой"
    return (result.stdout or "").strip(), None


def parse_last_json(text):
    if not text:
        return None
    for line in reversed(text.splitlines()):
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            try:
                return json.loads(line)
            except ValueError:
                continue
    return None


# --------------------------------------------------------------------------
# Скриншот экрана (GDI + PNG, без PowerShell)
# --------------------------------------------------------------------------


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ("biSize", ctypes.c_uint32),
        ("biWidth", ctypes.c_int32),
        ("biHeight", ctypes.c_int32),
        ("biPlanes", ctypes.c_uint16),
        ("biBitCount", ctypes.c_uint16),
        ("biCompression", ctypes.c_uint32),
        ("biSizeImage", ctypes.c_uint32),
        ("biXPelsPerMeter", ctypes.c_int32),
        ("biYPelsPerMeter", ctypes.c_int32),
        ("biClrUsed", ctypes.c_uint32),
        ("biClrImportant", ctypes.c_uint32),
    ]


class BITMAPINFO(ctypes.Structure):
    _fields_ = [("bmiHeader", BITMAPINFOHEADER), ("bmiColors", ctypes.c_uint32 * 3)]


def png_chunk(tag, data):
    return (
        struct.pack(">I", len(data))
        + tag
        + data
        + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    )


def encode_png(width, height, rgb):
    stride = width * 3
    raw = bytearray((stride + 1) * height)
    for row in range(height):
        target = row * (stride + 1)
        raw[target] = 0
        raw[target + 1 : target + 1 + stride] = rgb[row * stride : (row + 1) * stride]
    compressed = zlib.compress(bytes(raw), 6)
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + png_chunk(b"IHDR", header)
        + png_chunk(b"IDAT", compressed)
        + png_chunk(b"IEND", b"")
    )


def capture_screen_png(max_side=3840):
    if not IS_WINDOWS:
        return False, "Только для Windows"

    user32 = ctypes.windll.user32
    gdi32 = ctypes.windll.gdi32
    try:
        user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    except Exception:  # noqa: BLE001
        try:
            user32.SetProcessDPIAware()
        except Exception:  # noqa: BLE001
            pass

    user32.GetDC.restype = ctypes.c_void_p
    user32.GetDC.argtypes = [ctypes.c_void_p]
    user32.ReleaseDC.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    gdi32.CreateCompatibleDC.restype = ctypes.c_void_p
    gdi32.CreateCompatibleDC.argtypes = [ctypes.c_void_p]
    gdi32.CreateCompatibleBitmap.restype = ctypes.c_void_p
    gdi32.CreateCompatibleBitmap.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int]
    gdi32.SelectObject.restype = ctypes.c_void_p
    gdi32.SelectObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    gdi32.BitBlt.argtypes = [
        ctypes.c_void_p,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_void_p,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_uint32,
    ]
    gdi32.StretchBlt.argtypes = [
        ctypes.c_void_p,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_void_p,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_uint32,
    ]
    gdi32.SetStretchBltMode.argtypes = [ctypes.c_void_p, ctypes.c_int]
    gdi32.GetDIBits.argtypes = [
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_uint,
        ctypes.c_uint,
        ctypes.c_void_p,
        ctypes.POINTER(BITMAPINFO),
        ctypes.c_uint,
    ]
    gdi32.DeleteObject.argtypes = [ctypes.c_void_p]
    gdi32.DeleteDC.argtypes = [ctypes.c_void_p]

    vx = user32.GetSystemMetrics(76)
    vy = user32.GetSystemMetrics(77)
    vw = user32.GetSystemMetrics(78)
    vh = user32.GetSystemMetrics(79)
    if vw <= 0 or vh <= 0:
        vx, vy = 0, 0
        vw = user32.GetSystemMetrics(0)
        vh = user32.GetSystemMetrics(1)
    if vw <= 0 or vh <= 0:
        return False, "Не удалось определить размер экрана"

    scale = min(1.0, float(max_side) / float(max(vw, vh)))
    tw = max(1, int(vw * scale))
    th = max(1, int(vh * scale))

    src_dc = user32.GetDC(0)
    mem_dc = gdi32.CreateCompatibleDC(src_dc)
    bmp = gdi32.CreateCompatibleBitmap(src_dc, vw, vh)
    old_bmp = gdi32.SelectObject(mem_dc, bmp)
    gdi32.BitBlt(mem_dc, 0, 0, vw, vh, src_dc, vx, vy, 0x00CC0020)

    target_dc = mem_dc
    target_bmp = bmp
    old_target = old_bmp
    small_dc = None
    small_bmp = None
    if tw != vw or th != vh:
        small_dc = gdi32.CreateCompatibleDC(src_dc)
        small_bmp = gdi32.CreateCompatibleBitmap(src_dc, tw, th)
        old_small = gdi32.SelectObject(small_dc, small_bmp)
        gdi32.SetStretchBltMode(small_dc, 4)  # HALFTONE
        gdi32.StretchBlt(
            small_dc, 0, 0, tw, th, mem_dc, 0, 0, vw, vh, 0x00CC0020
        )
        target_dc = small_dc
        target_bmp = small_bmp
        old_target = old_small

    gdi32.SelectObject(target_dc, old_target)
    info = BITMAPINFO()
    info.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
    info.bmiHeader.biWidth = tw
    info.bmiHeader.biHeight = -th
    info.bmiHeader.biPlanes = 1
    info.bmiHeader.biBitCount = 32
    info.bmiHeader.biCompression = 0
    buffer = ctypes.create_string_buffer(tw * th * 4)
    copied = gdi32.GetDIBits(
        target_dc, target_bmp, 0, th, buffer, ctypes.byref(info), 0
    )

    gdi32.DeleteObject(target_bmp)
    if small_dc is not None:
        gdi32.DeleteDC(small_dc)
    gdi32.DeleteObject(bmp)
    gdi32.DeleteDC(mem_dc)
    user32.ReleaseDC(0, src_dc)

    if not copied:
        return False, "GetDIBits не смог прочитать изображение"

    bgra = buffer.raw
    rgb = bytearray(tw * th * 3)
    # Slice assignment выполняется в C и в разы быстрее по-пиксельного цикла.
    rgb[0::3] = bgra[2::4]
    rgb[1::3] = bgra[1::4]
    rgb[2::3] = bgra[0::4]

    data = encode_png(tw, th, rgb)
    log.info("Скриншот создан: %sx%s, %s байт", tw, th, len(data))
    return True, {
        "ok": True,
        "mime": "image/png",
        "size": len(data),
        "dimensions": f"{tw}x{th}",
        "image": base64.b64encode(data).decode("ascii"),
    }


# --------------------------------------------------------------------------
# Трансляция экрана (GDI → JPEG, MJPEG-поток для режима управления)
# --------------------------------------------------------------------------

from io import BytesIO

SCREEN_STREAM_LOCK = threading.Lock()
_PIL_IMAGE = None
_PIL_CHECKED = False


def pillow_image():
    global _PIL_IMAGE, _PIL_CHECKED
    if not _PIL_CHECKED:
        _PIL_CHECKED = True
        try:
            from PIL import Image as _Image
            _PIL_IMAGE = _Image
        except Exception:  # noqa: BLE001
            _PIL_IMAGE = None
    return _PIL_IMAGE


def ensure_dpi_aware():
    if not IS_WINDOWS:
        return
    try:
        ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
        return
    except Exception:  # noqa: BLE001
        pass
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:  # noqa: BLE001
        pass


def screen_rect():
    """Виртуальный рабочий стол в физических пикселях: (x, y, width, height)."""
    if not IS_WINDOWS:
        return (0, 0, 0, 0)
    try:
        u32 = ctypes.windll.user32
        vx = int(u32.GetSystemMetrics(76))
        vy = int(u32.GetSystemMetrics(77))
        vw = int(u32.GetSystemMetrics(78))
        vh = int(u32.GetSystemMetrics(79))
        if vw <= 0 or vh <= 0:
            vx, vy = 0, 0
            vw = int(u32.GetSystemMetrics(0))
            vh = int(u32.GetSystemMetrics(1))
        return (vx, vy, vw, vh)
    except Exception:  # noqa: BLE001
        return (0, 0, 0, 0)


class ScreenGrabber:
    """Один раз создаёт GDI-ресурсы и быстро снимает кадр через BitBlt."""

    def __init__(self, vx, vy, vw, vh):
        self.vx = int(vx)
        self.vy = int(vy)
        self.vw = int(vw)
        self.vh = int(vh)
        self.user32 = ctypes.windll.user32
        self.gdi32 = ctypes.windll.gdi32
        self.user32.GetDC.restype = ctypes.c_void_p
        self.user32.GetDC.argtypes = [ctypes.c_void_p]
        self.user32.ReleaseDC.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        self.gdi32.CreateCompatibleDC.restype = ctypes.c_void_p
        self.gdi32.CreateCompatibleDC.argtypes = [ctypes.c_void_p]
        self.gdi32.CreateCompatibleBitmap.restype = ctypes.c_void_p
        self.gdi32.CreateCompatibleBitmap.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int]
        self.gdi32.SelectObject.restype = ctypes.c_void_p
        self.gdi32.SelectObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        self.gdi32.BitBlt.argtypes = [
            ctypes.c_void_p,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_void_p,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_uint32,
        ]
        self.gdi32.GetDIBits.argtypes = [
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_uint,
            ctypes.c_uint,
            ctypes.c_void_p,
            ctypes.POINTER(BITMAPINFO),
            ctypes.c_uint,
        ]
        self.gdi32.DeleteObject.argtypes = [ctypes.c_void_p]
        self.gdi32.DeleteDC.argtypes = [ctypes.c_void_p]

        self.src_dc = self.user32.GetDC(0)
        self.mem_dc = self.gdi32.CreateCompatibleDC(self.src_dc)
        self.bmp = self.gdi32.CreateCompatibleBitmap(self.src_dc, self.vw, self.vh)
        self.old_bmp = self.gdi32.SelectObject(self.mem_dc, self.bmp)
        self.info = BITMAPINFO()
        self.info.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        self.info.bmiHeader.biWidth = self.vw
        self.info.bmiHeader.biHeight = -self.vh
        self.info.bmiHeader.biPlanes = 1
        self.info.bmiHeader.biBitCount = 32
        self.info.bmiHeader.biCompression = 0
        self.buffer = ctypes.create_string_buffer(self.vw * self.vh * 4)

    def grab(self):
        if not self.mem_dc or not self.bmp:
            return None
        try:
            ok = self.gdi32.BitBlt(
                self.mem_dc,
                0,
                0,
                self.vw,
                self.vh,
                self.src_dc,
                self.vx,
                self.vy,
                0x00CC0020,
            )
            if not ok:
                return None
            self.gdi32.SelectObject(self.mem_dc, self.old_bmp)
            copied = self.gdi32.GetDIBits(
                self.mem_dc,
                self.bmp,
                0,
                self.vh,
                self.buffer,
                ctypes.byref(self.info),
                0,
            )
            self.gdi32.SelectObject(self.mem_dc, self.bmp)
            if not copied:
                return None
            return self.buffer.raw
        except Exception:  # noqa: BLE001
            return None

    def close(self):
        try:
            if self.mem_dc and self.old_bmp:
                self.gdi32.SelectObject(self.mem_dc, self.old_bmp)
            if self.bmp:
                self.gdi32.DeleteObject(self.bmp)
            if self.mem_dc:
                self.gdi32.DeleteDC(self.mem_dc)
            if self.src_dc:
                self.user32.ReleaseDC(0, self.src_dc)
        except Exception:  # noqa: BLE001
            pass
        self.src_dc = None
        self.mem_dc = None
        self.bmp = None


def encode_screen_jpeg(grabber, max_side=1280, quality=58):
    Image = pillow_image()
    if Image is None:
        return None, 0, 0
    bgra = grabber.grab()
    if not bgra:
        return None, 0, 0
    try:
        image = Image.frombuffer(
            "RGB", (grabber.vw, grabber.vh), bgra, "raw", "BGRX", 0, 1
        )
        tw, th = grabber.vw, grabber.vh
        longest = max(tw, th)
        if longest > max_side:
            scale = float(max_side) / float(longest)
            tw = max(1, int(round(tw * scale)))
            th = max(1, int(round(th * scale)))
            resample = getattr(getattr(Image, "Resampling", Image), "BILINEAR", 2)
            image = image.resize((tw, th), resample)
        output = BytesIO()
        image.save(
            output,
            format="JPEG",
            quality=int(quality),
            subsampling=2,
            optimize=False,
        )
        return output.getvalue(), tw, th
    except Exception:  # noqa: BLE001
        log.exception("Не удалось закодировать кадр экрана")
        return None, 0, 0


def capture_rect():
    """Основной монитор: (x, y, width, height)."""
    if not IS_WINDOWS:
        return (0, 0, 0, 0)
    try:
        u32 = ctypes.windll.user32
        w = int(u32.GetSystemMetrics(0))
        h = int(u32.GetSystemMetrics(1))
        if w > 0 and h > 0:
            return (0, 0, w, h)
    except Exception:  # noqa: BLE001
        pass
    return screen_rect()


_FFMPEG_LOCK = threading.Lock()
_FFMPEG_STATE = {"checked": False, "path": ""}


def find_ffmpeg():
    """Ищет ffmpeg (нужен для быстрой трансляции через Desktop Duplication)."""
    with _FFMPEG_LOCK:
        if _FFMPEG_STATE["checked"]:
            return _FFMPEG_STATE["path"]
        _FFMPEG_STATE["checked"] = True
        if str(os.environ.get("PCREMOTE_STREAM_BACKEND") or "").strip().lower() in (
            "gdi",
            "gdi_only",
        ):
            return ""
        candidates = []
        for raw in (
            CONFIG.get("ffmpeg_path"),
            os.environ.get("PCREMOTE_FFMPEG"),
        ):
            value = str(raw or "").strip()
            if value:
                candidates.append(os.path.expandvars(os.path.expanduser(value)))
        try:
            import imageio_ffmpeg  # type: ignore

            candidates.append(imageio_ffmpeg.get_ffmpeg_exe())
        except Exception:  # noqa: BLE001
            pass
        which = shutil.which("ffmpeg")
        if which:
            candidates.append(which)
        for candidate in candidates:
            try:
                if candidate and os.path.isfile(candidate):
                    _FFMPEG_STATE["path"] = candidate
                    return candidate
            except OSError:
                continue
        return ""


def screen_target_size(width, height, max_side):
    longest = max(int(width), int(height), 1)
    scale = min(1.0, float(max_side) / float(longest))
    tw = max(2, int(round(width * scale)))
    th = max(2, int(round(height * scale)))
    if tw % 2:
        tw -= 1
    if th % 2:
        th -= 1
    return max(2, tw), max(2, th)


def screen_stream_info():
    vx, vy, vw, vh = capture_rect()
    ffmpeg = find_ffmpeg()
    pillow_ok = pillow_image() is not None
    backend = "dda" if ffmpeg else ("gdi" if pillow_ok else "none")
    return {
        "ok": True,
        "x": vx,
        "y": vy,
        "width": vw,
        "height": vh,
        "fps": 40,
        "backend": backend,
        "ffmpeg": bool(ffmpeg),
        "jpeg": pillow_ok,
        "available": bool(IS_WINDOWS and (ffmpeg or pillow_ok)),
    }


def mjpeg_frame_reader(pipe, frames):
    """Читает JPEG-кадры из image2pipe ffmpeg и складывает в очередь."""
    buffer = bytearray()
    try:
        while True:
            chunk = pipe.read(65536)
            if not chunk:
                break
            buffer.extend(chunk)
            while True:
                start = buffer.find(b"\xff\xd8")
                if start < 0:
                    if len(buffer) > 2:
                        del buffer[:-2]
                    break
                if start:
                    del buffer[:start]
                end = buffer.find(b"\xff\xd9", 2)
                if end < 0:
                    if len(buffer) > 8 * 1024 * 1024:
                        del buffer[:]
                    break
                frame = bytes(buffer[: end + 2])
                del buffer[: end + 2]
                try:
                    frames.put(frame, timeout=1.0)
                except queue.Full:
                    # Получатель не успевает читать: пропускаем кадр, чтобы не копить задержку.
                    pass
    except Exception as error:  # noqa: BLE001
        try:
            frames.put(error, timeout=0.2)
        except Exception:  # noqa: BLE001
            pass
    finally:
        try:
            frames.put(None, timeout=0.2)
        except queue.Full:
            try:
                frames.get_nowait()
                frames.put_nowait(None)
            except Exception:  # noqa: BLE001
                pass
        except Exception:  # noqa: BLE001
            pass


def stop_process(process):
    if process is None:
        return
    try:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                process.kill()
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
    except Exception:  # noqa: BLE001
        pass


# --------------------------------------------------------------------------
# Каталог программ
# --------------------------------------------------------------------------

SKIP_NAME = re.compile(
    r"^(uninstall|удалить|readme|read me|help|справка|website|сайт|документация|documentation)",
    re.IGNORECASE,
)


def normalize_name(value):
    return re.sub(r"\s+", " ", str(value or "").replace("ё", "е").replace("Ё", "Е")).strip().lower()


def shortcut_roots():
    roots = []
    program_data = os.environ.get("ProgramData", r"C:\ProgramData")
    app_data = os.environ.get("APPDATA", "")
    roots.append(os.path.join(program_data, "Microsoft", "Windows", "Start Menu", "Programs"))
    if app_data:
        roots.append(os.path.join(app_data, "Microsoft", "Windows", "Start Menu", "Programs"))
    return [root for root in roots if root and os.path.isdir(root)]


def collect_shortcuts():
    apps = []
    for root in shortcut_roots():
        for dirpath, _dirnames, filenames in os.walk(root):
            for filename in filenames:
                extension = os.path.splitext(filename)[1].lower()
                if extension not in (".lnk", ".url", ".appref-ms"):
                    continue
                name = os.path.splitext(filename)[0].strip()
                if not name or SKIP_NAME.match(name):
                    continue
                target = os.path.join(dirpath, filename)
                apps.append({"name": name, "kind": "shortcut", "target": target})
    return apps


def start_menu_apps():
    script = (
        "$ErrorActionPreference='SilentlyContinue'; "
        "Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress"
    )
    output, error = run_powershell(script, timeout=20)
    if error or not output:
        return []
    text = output.strip()
    if not text.startswith("["):
        text = "[" + text + "]"
    try:
        data = json.loads(text)
    except ValueError:
        return []
    apps = []
    for item in data:
        if not isinstance(item, dict):
            continue
        name = str(item.get("Name") or "").strip()
        app_id = str(item.get("AppID") or "").strip()
        if not name or not app_id or SKIP_NAME.match(name):
            continue
        apps.append({"name": name, "kind": "uwp", "target": app_id})
    return apps


def build_catalog(force=False):
    now = time.time()
    with CATALOG_LOCK:
        if not force and CATALOG_CACHE["apps"] and now - CATALOG_CACHE["at"] < CATALOG_TTL:
            return CATALOG_CACHE["apps"]

    combined = collect_shortcuts() + start_menu_apps()
    unique = {}
    for app in combined:
        key = normalize_name(app["name"])
        if not key:
            continue
        # UWP-приложения важнее ярлыков с тем же именем.
        if key not in unique or app["kind"] == "uwp":
            app_id = hashlib.sha1(
                (app["kind"] + "|" + app["target"]).encode("utf-8", "ignore")
            ).hexdigest()[:16]
            unique[key] = {
                "id": app_id,
                "name": app["name"],
                "kind": app["kind"],
                "target": app["target"],
            }
    apps = sorted(unique.values(), key=lambda item: normalize_name(item["name"]))
    with CATALOG_LOCK:
        CATALOG_CACHE["apps"] = apps
        CATALOG_CACHE["at"] = now
    log.info("Каталог программ: %s", len(apps))
    return apps


def score_app(name, query):
    normalized = normalize_name(name)
    if not query:
        return 1
    if normalized == query:
        return 100
    if normalized.startswith(query):
        return 80
    if any(word.startswith(query) for word in normalized.split()):
        return 60
    if query in normalized:
        return 40
    # Простой поиск по подпоследовательности: "хром" найдёт "Google Chrome".
    position = 0
    for character in query:
        position = normalized.find(character, position)
        if position < 0:
            return 0
        position += 1
    return 10


def search_apps(query, force=False, limit=60):
    apps = build_catalog(force=force)
    normalized = normalize_name(query)
    if not normalized:
        return apps[:limit]
    scored = []
    for app in apps:
        score = score_app(app["name"], normalized)
        if score > 0:
            scored.append((score, app))
    scored.sort(key=lambda item: (-item[0], normalize_name(item[1]["name"])))
    return [
        {key: app[key] for key in ("id", "name", "kind")}
        for _score, app in scored[:limit]
    ]


def launch_app(app_id):
    apps = build_catalog()
    app = next((item for item in apps if item["id"] == app_id), None)
    if app is None:
        apps = build_catalog(force=True)
        app = next((item for item in apps if item["id"] == app_id), None)
    if app is None:
        return False, "Программа не найдена. Обновите список"
    try:
        if app["kind"] == "uwp":
            subprocess.Popen(
                ["explorer.exe", "shell:AppsFolder\\" + app["target"]],
                close_fds=True,
                creationflags=CREATE_NO_WINDOW,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        else:
            os.startfile(app["target"])
        log.info("Запуск программы: %s (%s)", app["name"], app["kind"])
        return True, "Запускаю: " + app["name"]
    except Exception as error:  # noqa: BLE001
        log.error("Не удалось запустить %s: %s", app["name"], error)
        return False, "Не удалось запустить: " + str(error)


# --------------------------------------------------------------------------
# WARP AutoContinue (программа пользователя)
# --------------------------------------------------------------------------


def warp_path_candidates():
    configured = str(CONFIG.get("warp_app") or "").strip()
    candidates = []
    if configured:
        candidates.append(os.path.expandvars(os.path.expanduser(configured)))
    home = os.path.expanduser("~")
    if home:
        folders = (
            "Desktop",
            os.path.join("OneDrive", "Desktop"),
            os.path.join("OneDrive", "Рабочий стол"),
            "Рабочий стол",
        )
        candidates.extend(os.path.join(home, folder, WARP_EXE_NAME) for folder in folders)
    return candidates


def find_warp_path():
    for path in warp_path_candidates():
        if path and os.path.isfile(path):
            return path
    return ""


def process_images():
    """Возвращает список (pid, полный путь к exe) для процессов пользователя."""
    if not IS_WINDOWS:
        return []
    try:
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        psapi = ctypes.WinDLL("psapi", use_last_error=True)
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.QueryFullProcessImageNameW.argtypes = [
            wintypes.HANDLE,
            wintypes.DWORD,
            wintypes.LPWSTR,
            ctypes.POINTER(wintypes.DWORD),
        ]
        kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL
        psapi.EnumProcesses.argtypes = [
            ctypes.POINTER(wintypes.DWORD),
            wintypes.DWORD,
            ctypes.POINTER(wintypes.DWORD),
        ]
        psapi.EnumProcesses.restype = wintypes.BOOL
    except Exception:  # noqa: BLE001
        return []

    capacity = 1024
    count = 0
    pids = None
    while capacity <= 65536:
        pids = (wintypes.DWORD * capacity)()
        needed = wintypes.DWORD()
        if not psapi.EnumProcesses(pids, ctypes.sizeof(pids), ctypes.byref(needed)):
            return []
        count = int(needed.value) // ctypes.sizeof(wintypes.DWORD)
        if count < capacity:
            break
        capacity *= 2

    images = []
    if pids is None:
        return images
    for index in range(count):
        pid = int(pids[index])
        if pid <= 0:
            continue
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            continue
        try:
            size = wintypes.DWORD(1024)
            buffer = ctypes.create_unicode_buffer(size.value)
            if kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)):
                images.append((pid, buffer.value))
        finally:
            kernel32.CloseHandle(handle)
    return images


def warp_pids():
    target = find_warp_path()
    target_path = os.path.normcase(os.path.abspath(target)) if target else ""
    exe_name = WARP_EXE_NAME.lower()
    pids = []
    for pid, image in process_images():
        image_path = os.path.normcase(os.path.abspath(image)) if image else ""
        if not image_path:
            continue
        if image_path == target_path or os.path.basename(image_path) == exe_name:
            pids.append(pid)
    return pids


def warp_status():
    path = find_warp_path()
    pids = warp_pids()
    return {
        "ok": True,
        "name": WARP_APP_NAME,
        "running": bool(pids),
        "available": bool(path or pids),
        "pid": pids[0] if pids else None,
        "pids": pids,
        "path": path,
    }


def start_warp():
    status = warp_status()
    if status["running"]:
        return True, "WARP AutoContinue уже работает", status
    path = status["path"]
    if not path:
        return False, "WARP AutoContinue не найден на ПК", status
    try:
        options = {
            "cwd": os.path.dirname(path),
            "close_fds": True,
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
        }
        if IS_WINDOWS:
            startupinfo = subprocess.STARTUPINFO()
            startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
            startupinfo.wShowWindow = SW_SHOWMINNOACTIVE
            options["startupinfo"] = startupinfo
        process = subprocess.Popen([path], **options)
    except Exception as error:  # noqa: BLE001
        log.error("Не удалось запустить WARP AutoContinue: %s", error)
        return False, "Не удалось запустить: " + str(error), status
    for _ in range(24):
        time.sleep(0.25)
        status = warp_status()
        if status["running"]:
            log.info("WARP AutoContinue запущен (PID %s)", status["pid"])
            return True, "WARP AutoContinue включён", status
        if process.poll() is not None:
            break
    log.warning("WARP AutoContinue не появился после запуска")
    return False, "Программа не запустилась", warp_status()


def stop_warp():
    status = warp_status()
    if not status["running"]:
        return True, "WARP AutoContinue уже выключен", status
    for pid in status["pids"]:
        try:
            subprocess.run(
                ["taskkill.exe", "/PID", str(pid)],
                capture_output=True,
                timeout=10,
                creationflags=CREATE_NO_WINDOW,
            )
        except Exception as error:  # noqa: BLE001
            log.warning("taskkill %s: %s", pid, error)
    deadline = time.time() + 4.0
    while time.time() < deadline:
        time.sleep(0.25)
        status = warp_status()
        if not status["running"]:
            log.info("WARP AutoContinue закрыт")
            return True, "WARP AutoContinue выключен", status
    for pid in status["pids"]:
        try:
            subprocess.run(
                ["taskkill.exe", "/F", "/PID", str(pid)],
                capture_output=True,
                timeout=10,
                creationflags=CREATE_NO_WINDOW,
            )
        except Exception as error:  # noqa: BLE001
            log.warning("taskkill /F %s: %s", pid, error)
    time.sleep(0.4)
    status = warp_status()
    if status["running"]:
        return False, "Не удалось закрыть WARP AutoContinue", status
    log.info("WARP AutoContinue закрыт принудительно")
    return True, "WARP AutoContinue выключен", status


def warp_control(action):
    action = str(action or "toggle").strip().lower()
    if action == "status":
        return True, "", warp_status()
    if action == "toggle":
        action = "stop" if warp_status()["running"] else "start"
    if action == "start":
        return start_warp()
    if action == "stop":
        return stop_warp()
    return False, "Неизвестное действие", warp_status()


# --------------------------------------------------------------------------
# Cloudflare WARP / Cloudflare One (warp-cli)
# --------------------------------------------------------------------------


def cloudflare_cli_candidates():
    configured = str(CONFIG.get("warp_cli") or CONFIG.get("cloudflare_cli") or "").strip()
    candidates = []
    if configured:
        candidates.append(os.path.expandvars(os.path.expanduser(configured)))
    which = shutil.which("warp-cli") or shutil.which(WARP_CLI_NAME)
    if which:
        candidates.append(which)
    roots = [
        os.environ.get("ProgramFiles") or r"C:\Program Files",
        os.environ.get("ProgramFiles(x86)") or r"C:\Program Files (x86)",
        os.environ.get("LOCALAPPDATA") or "",
    ]
    for root in roots:
        if not root:
            continue
        candidates.append(os.path.join(root, "Cloudflare", "Cloudflare WARP", WARP_CLI_NAME))
    seen = set()
    result = []
    for path in candidates:
        if not path:
            continue
        norm = os.path.normcase(os.path.abspath(path))
        if norm in seen:
            continue
        seen.add(norm)
        result.append(path)
    return result


def find_cloudflare_cli():
    for path in cloudflare_cli_candidates():
        if path and os.path.isfile(path):
            return path
    return ""


def _run_cloudflare_cli(args, timeout=20):
    path = find_cloudflare_cli()
    if not path:
        return None, "", "Cloudflare WARP не найден на ПК", path
    try:
        completed = subprocess.run(
            [path, *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            creationflags=CREATE_NO_WINDOW if IS_WINDOWS else 0,
        )
    except FileNotFoundError:
        return None, "", "Cloudflare WARP не найден на ПК", path
    except subprocess.TimeoutExpired:
        return None, "", "Cloudflare WARP не ответил вовремя", path
    except Exception as error:  # noqa: BLE001
        return None, "", "Ошибка запуска warp-cli: " + str(error), path

    output = "\n".join(
        part for part in [(completed.stdout or "").strip(), (completed.stderr or "").strip()] if part
    ).strip()
    return completed, output, "", path


def _normalize_cloudflare_mode(value):
    raw = str(value or "").strip()
    if not raw:
        return ""
    lowered = raw.lower().replace("_", "-").replace(" ", "")
    compact = lowered.replace("+", "+")
    aliases = {
        "warp": "warp",
        "doh": "doh",
        "dns-over-https": "doh",
        "dnsoverhttps": "doh",
        "warp+doh": "warp+doh",
        "warp+dns-over-https": "warp+doh",
        "warpwithdnsoverhttps": "warp+doh",
        "dot": "dot",
        "dns-over-tls": "dot",
        "dnsovertls": "dot",
        "warp+dot": "warp+dot",
        "warp+dns-over-tls": "warp+dot",
        "warpwithdnsovertls": "warp+dot",
        "proxy": "proxy",
        "tunnelonly": "tunnel_only",
        "tunnel-only": "tunnel_only",
    }
    if compact in aliases:
        return aliases[compact]
    # internal names from settings
    if "warpwithdnsoverhttps" in compact:
        return "warp+doh"
    if "warpwithdnsovertls" in compact:
        return "warp+dot"
    if "dnsoverhttps" in compact:
        return "doh"
    if "dnsovertls" in compact:
        return "dot"
    if "tunnelonly" in compact:
        return "tunnel_only"
    if compact == "warp":
        return "warp"
    return ""


def _parse_cloudflare_status(output):
    text = str(output or "")
    status = ""
    reason = ""
    for raw_line in text.splitlines():
        line = raw_line.strip()
        lower = line.lower()
        if lower.startswith("status update:"):
            status = line.split(":", 1)[1].strip()
        elif lower.startswith("reason:"):
            reason = line.split(":", 1)[1].strip()
    return status, reason


def _parse_cloudflare_mode(output):
    for raw_line in str(output or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if "mode:" not in line.lower():
            continue
        value = line.split(":", 1)[1].strip()
        # Mode line can be "Mode: WarpWithDnsOverHttps" or "Mode: Warp"
        normalized = _normalize_cloudflare_mode(value)
        if normalized:
            return normalized, value
        # Try tokenizing e.g. "WarpWithDnsOverHttps"
        token = value.split()[0].strip() if value else ""
        normalized = _normalize_cloudflare_mode(token)
        if normalized:
            return normalized, value
    return "", ""


def _cloudflare_connected(status_text):
    status = str(status_text or "").strip().lower()
    if not status:
        return False
    if "disconnected" in status:
        return False
    if "connecting" in status:
        return False
    return status.startswith("connected") or "connected" in status


def cloudflare_status():
    path = find_cloudflare_cli()
    if not path:
        return {
            "ok": True,
            "name": CLOUDFLARE_APP_NAME,
            "installed": False,
            "available": False,
            "connected": False,
            "status": "",
            "reason": "",
            "mode": "",
            "mode_label": "",
            "mode_raw": "",
            "modes": CLOUDFLARE_MODES,
            "path": "",
            "error": "Cloudflare WARP не найден на ПК",
        }

    status_proc, status_out, status_err, _ = _run_cloudflare_cli(["status"], timeout=15)
    settings_proc, settings_out, settings_err, _ = _run_cloudflare_cli(["settings"], timeout=15)

    status_text, reason = _parse_cloudflare_status(status_out)
    mode, mode_raw = _parse_cloudflare_mode(settings_out)

    error = ""
    if status_proc is None and settings_proc is None:
        error = status_err or settings_err or "Cloudflare WARP не ответил"
    elif status_proc is not None and status_proc.returncode != 0 and not status_text:
        error = status_out or "Не удалось получить статус Cloudflare WARP"
    elif settings_proc is not None and settings_proc.returncode != 0 and not mode and not error:
        # settings may fail on some configs; don't hide status
        pass

    return {
        "ok": True,
        "name": CLOUDFLARE_APP_NAME,
        "installed": True,
        "available": True,
        "connected": _cloudflare_connected(status_text),
        "status": status_text,
        "reason": reason,
        "mode": mode,
        "mode_label": _CLOUDFLARE_MODE_LABELS.get(mode, mode_raw or mode),
        "mode_raw": mode_raw,
        "modes": CLOUDFLARE_MODES,
        "path": path,
        "error": error,
    }


def cloudflare_control(action, mode=None):
    action = str(action or "status").strip().lower()
    if action == "status":
        status = cloudflare_status()
        return bool(status.get("installed")), "", status

    if action in ("toggle",):
        current = cloudflare_status()
        if not current.get("installed"):
            return False, current.get("error") or "Cloudflare WARP не найден на ПК", current
        action = "disconnect" if current.get("connected") else "connect"

    if action == "set_mode":
        requested = _normalize_cloudflare_mode(mode)
        if requested not in _CLOUDFLARE_MODE_IDS:
            status = cloudflare_status()
            return False, "Неизвестный режим Cloudflare WARP", status
        proc, output, err, _ = _run_cloudflare_cli(["mode", requested], timeout=20)
        if proc is None:
            status = cloudflare_status()
            status["error"] = err
            return False, err, status
        if proc.returncode != 0:
            status = cloudflare_status()
            msg = output or err or "Не удалось изменить режим"
            status["error"] = msg
            return False, msg, status
        time.sleep(0.4)
        status = cloudflare_status()
        label = _CLOUDFLARE_MODE_LABELS.get(requested, requested)
        return True, "Режим: " + label, status

    if action == "connect":
        proc, output, err, _ = _run_cloudflare_cli(["connect"], timeout=25)
        if proc is None:
            status = cloudflare_status()
            status["error"] = err
            return False, err, status
        if proc.returncode != 0:
            status = cloudflare_status()
            msg = output or err or "Не удалось подключить Cloudflare WARP"
            status["error"] = msg
            return False, msg, status
        # wait a bit for status to settle
        deadline = time.time() + 8.0
        status = cloudflare_status()
        while time.time() < deadline:
            if status.get("connected"):
                break
            time.sleep(0.7)
            status = cloudflare_status()
        if not status.get("connected"):
            # may still be connecting; report current state but not as hard failure
            msg = "Команда отправлена: " + (status.get("status") or "подключение")
            return True, msg, status
        return True, "Cloudflare WARP подключён", status

    if action == "disconnect":
        proc, output, err, _ = _run_cloudflare_cli(["disconnect"], timeout=25)
        if proc is None:
            status = cloudflare_status()
            status["error"] = err
            return False, err, status
        if proc.returncode != 0:
            status = cloudflare_status()
            msg = output or err or "Не удалось отключить Cloudflare WARP"
            status["error"] = msg
            return False, msg, status
        deadline = time.time() + 8.0
        status = cloudflare_status()
        while time.time() < deadline:
            if not status.get("connected"):
                break
            time.sleep(0.7)
            status = cloudflare_status()
        if status.get("connected"):
            msg = "Команда отправлена: " + (status.get("status") or "отключение")
            return True, msg, status
        return True, "Cloudflare WARP отключён", status

    status = cloudflare_status()
    return False, "Неизвестное действие Cloudflare WARP", status


# --------------------------------------------------------------------------
# Bluetooth Audio Receiver (UWP)
# --------------------------------------------------------------------------


def find_bt_app_id():
    for app in build_catalog():
        if normalize_name(app["name"]) == normalize_name(BT_APP_NAME):
            return app["target"]
    return BT_APP_ID_FALLBACK


BT_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class PcRemoteWin32 {
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string lpClassName, string lpWindowName);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
'@
$action = '__ACTION__'
$appId = '__APPID__'
$windowName = 'Bluetooth Audio Receiver'
$previousForeground = [IntPtr]::Zero
$launched = $false

function Find-BtWindow {
  $hwnd = [PcRemoteWin32]::FindWindow('ApplicationFrameWindow', $windowName)
  if ($hwnd -eq [IntPtr]::Zero) {
    $hwnd = [PcRemoteWin32]::FindWindow('Windows.UI.Core.CoreWindow', $windowName)
  }
  return $hwnd
}

$hwnd = Find-BtWindow
if ($hwnd -eq [IntPtr]::Zero -and $action -ne 'status') {
  $previousForeground = [PcRemoteWin32]::GetForegroundWindow()
  $launched = $true
  Start-Process explorer.exe -ArgumentList ('shell:AppsFolder\' + $appId)
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 300
    $hwnd = Find-BtWindow
    if ($hwnd -ne [IntPtr]::Zero) { break }
  }
}

if ($hwnd -eq [IntPtr]::Zero) {
  [pscustomobject]@{ ok = $true; running = $false; state = 'Приложение не запущено'; button = ''; enabled = $false } | ConvertTo-Json -Compress
  exit 0
}

$isMinimized = [PcRemoteWin32]::IsIconic($hwnd)
if ($action -eq 'status' -and $isMinimized) {
  [pscustomobject]@{
    ok = $true
    running = $true
    state = 'Свёрнуто'
    minimized = $true
    openEnabled = $true
    closeEnabled = $true
    button = ''
    enabled = $false
  } | ConvertTo-Json -Compress
  exit 0
}

if ($action -eq 'open' -or $action -eq 'close') {
  [PcRemoteWin32]::ShowWindow($hwnd, 9) | Out-Null
  [PcRemoteWin32]::SetForegroundWindow($hwnd) | Out-Null
  Start-Sleep -Milliseconds 700
}

if ($action -eq 'check') {
  $restoreMinimized = $false

  # UWP-приложение не отдаёт дерево UI Automation, пока окно свёрнуто.
  # На время проверки показываем его без активации далеко за пределами
  # экрана, затем возвращаем в свёрнутое состояние.
  if ($isMinimized -or $launched) {
    if ($previousForeground -eq [IntPtr]::Zero) {
      $previousForeground = [PcRemoteWin32]::GetForegroundWindow()
    }
    $rect = New-Object PcRemoteWin32+RECT
    $width = 420
    $height = 520
    if ([PcRemoteWin32]::GetWindowRect($hwnd, [ref]$rect)) {
      $rectWidth = $rect.Right - $rect.Left
      $rectHeight = $rect.Bottom - $rect.Top
      if ($rectWidth -gt 0) { $width = $rectWidth }
      if ($rectHeight -gt 0) { $height = $rectHeight }
    }
    [PcRemoteWin32]::ShowWindow($hwnd, 4) | Out-Null
    if ([PcRemoteWin32]::IsIconic($hwnd)) {
      [PcRemoteWin32]::ShowWindow($hwnd, 9) | Out-Null
    }
    [PcRemoteWin32]::SetWindowPos(
      $hwnd,
      [IntPtr]::Zero,
      -32000,
      -32000,
      $width,
      $height,
      0x0054
    ) | Out-Null
    $restoreMinimized = $true
    Start-Sleep -Milliseconds 450
    if ($launched) {
      Start-Sleep -Milliseconds 1200
    }
  }

  try {
    $win = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    $stateElement = $null
    $openButton = $null
    $closeButton = $null
    $attempts = if ($launched) { 20 } else { 10 }
    for ($i = 0; $i -lt $attempts; $i++) {
      $stateElement = $win.FindFirst(
        [System.Windows.Automation.TreeScope]::Descendants,
        (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'ConnectionState'))
      )
      $openButton = $win.FindFirst(
        [System.Windows.Automation.TreeScope]::Descendants,
        (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, '__OPENID__'))
      )
      $closeButton = $win.FindFirst(
        [System.Windows.Automation.TreeScope]::Descendants,
        (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, '__CLOSEID__'))
      )
      if ($stateElement -or $openButton -or $closeButton) { break }
      Start-Sleep -Milliseconds 250
    }
    $state = if ($stateElement) { $stateElement.Current.Name } else { '' }
    [pscustomobject]@{
      ok = $true
      running = $true
      state = $state
      openEnabled = if ($openButton) { $openButton.Current.IsEnabled } else { $false }
      closeEnabled = if ($closeButton) { $closeButton.Current.IsEnabled } else { $false }
      button = ''
      enabled = $false
      launched = $launched
    } | ConvertTo-Json -Compress
  } finally {
    if ($restoreMinimized) {
      [PcRemoteWin32]::ShowWindow($hwnd, 6) | Out-Null
      if ($launched -and $previousForeground -ne [IntPtr]::Zero) {
        [PcRemoteWin32]::SetForegroundWindow($previousForeground) | Out-Null
      }
    }
  }
  exit 0
}

$win = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$stateElement = $win.FindFirst(
  [System.Windows.Automation.TreeScope]::Descendants,
  (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'ConnectionState'))
)
$state = if ($stateElement) { $stateElement.Current.Name } else { '' }

if ($action -eq 'status') {
  $openButton = $win.FindFirst(
    [System.Windows.Automation.TreeScope]::Descendants,
    (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, '__OPENID__'))
  )
  $closeButton = $win.FindFirst(
    [System.Windows.Automation.TreeScope]::Descendants,
    (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, '__CLOSEID__'))
  )
  [pscustomobject]@{
    ok = $true
    running = $true
    state = $state
    openEnabled = if ($openButton) { $openButton.Current.IsEnabled } else { $false }
    closeEnabled = if ($closeButton) { $closeButton.Current.IsEnabled } else { $false }
    button = ''
    enabled = $false
  } | ConvertTo-Json -Compress
  exit 0
}

$buttonId = if ($action -eq 'open') { '__OPENID__' } else { '__CLOSEID__' }
$button = $win.FindFirst(
  [System.Windows.Automation.TreeScope]::Descendants,
  (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $buttonId))
)
if (-not $button) {
  [pscustomobject]@{ ok = $false; running = $true; state = $state; button = ''; enabled = $false; error = 'Кнопка не найдена' } | ConvertTo-Json -Compress
  exit 0
}

$enabled = $button.Current.IsEnabled
$buttonName = $button.Current.Name
if (-not $enabled) {
  [pscustomobject]@{ ok = $false; running = $true; state = $state; button = $buttonName; enabled = $false; error = 'Кнопка недоступна: сначала выберите устройство в приложении' } | ConvertTo-Json -Compress
  exit 0
}

$pattern = $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
$pattern.Invoke()
Start-Sleep -Milliseconds 900

$stateElement = $win.FindFirst(
  [System.Windows.Automation.TreeScope]::Descendants,
  (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'ConnectionState'))
)
$newState = if ($stateElement) { $stateElement.Current.Name } else { $state }
[pscustomobject]@{ ok = $true; running = $true; state = $newState; button = $buttonName; enabled = $true; error = '' } | ConvertTo-Json -Compress
"""


def bluetooth_control(action):
    action = str(action or "check").strip().lower()
    if action not in ("open", "close", "status", "check"):
        return False, "Неизвестное действие Bluetooth"
    script = (
        BT_SCRIPT.replace("__ACTION__", action)
        .replace("__APPID__", find_bt_app_id())
        .replace("__OPENID__", BT_OPEN_BUTTON_ID)
        .replace("__CLOSEID__", BT_CLOSE_BUTTON_ID)
    )
    output, error = run_powershell(script, timeout=30)
    if error:
        return False, "Не удалось управлять Bluetooth-приёмником: " + error
    data = parse_last_json(output)
    if not data:
        return False, "Не удалось разобрать ответ Bluetooth-приёмника"
    if not data.get("ok"):
        return False, data.get("error") or "Команда не выполнена"
    if action in ("status", "check"):
        return True, data
    state = data.get("state") or ""
    message = "Соединение открыто" if action == "open" else "Соединение закрыто"
    if state:
        message += ": " + state
    return True, {"message": message, "state": state, "running": data.get("running")}


# --------------------------------------------------------------------------
# Файлы
# --------------------------------------------------------------------------

FILE_ROOTS_LOCK = threading.Lock()
FILE_ROOTS_CACHE = {"at": 0.0, "items": []}
FILE_ROOTS_TTL = 30.0


def shell_folder(csidl, fallback):
    """Возвращает настоящий путь папки Windows с учётом OneDrive."""
    if IS_WINDOWS:
        try:
            buffer = ctypes.create_unicode_buffer(260)
            result = ctypes.windll.shell32.SHGetFolderPathW(None, csidl, None, 0, buffer)
            if result == 0 and buffer.value:
                return buffer.value
        except Exception:  # noqa: BLE001 — путь нужен только для удобства
            pass
    return fallback


def build_file_roots():
    home = os.path.expanduser("~")
    candidates = [
        ("desktop", "Рабочий стол", shell_folder(0x10, os.path.join(home, "Desktop"))),
        ("downloads", "Загрузки", shell_folder(0x3E, os.path.join(home, "Downloads"))),
        ("documents", "Документы", shell_folder(0x05, os.path.join(home, "Documents"))),
        ("pictures", "Изображения", shell_folder(0x27, os.path.join(home, "Pictures"))),
        ("videos", "Видео", shell_folder(0x0E, os.path.join(home, "Videos"))),
        ("music", "Музыка", shell_folder(0x0B, os.path.join(home, "Music"))),
        ("home", "Домашняя папка", home),
    ]
    roots = []
    seen = set()
    for key, label, path in candidates:
        if not path:
            continue
        try:
            if not os.path.isdir(path):
                continue
        except OSError:
            continue
        normalized = os.path.normcase(os.path.normpath(path))
        if normalized in seen:
            continue
        seen.add(normalized)
        roots.append({"id": key, "label": label, "path": path})
    if IS_WINDOWS:
        try:
            mask = int(ctypes.windll.kernel32.GetLogicalDrives())
        except Exception:  # noqa: BLE001
            mask = 0
        for index, letter in enumerate("ABCDEFGHIJKLMNOPQRSTUVWXYZ"):
            if not mask & (1 << index):
                continue
            path = letter + ":\\"
            try:
                if not os.path.isdir(path):
                    continue
            except OSError:
                continue
            roots.append({"id": "drive_" + letter, "label": "Диск " + letter, "path": path})
    return roots


def file_roots():
    now = time.time()
    with FILE_ROOTS_LOCK:
        cached = FILE_ROOTS_CACHE["items"]
        if cached and now - FILE_ROOTS_CACHE["at"] < FILE_ROOTS_TTL:
            return [dict(item) for item in cached]
    items = build_file_roots()
    with FILE_ROOTS_LOCK:
        FILE_ROOTS_CACHE["at"] = now
        FILE_ROOTS_CACHE["items"] = items
    return [dict(item) for item in items]


def resolve_path(value):
    raw = str(value or "").strip().strip('"')
    if "\x00" in raw:
        raise ValueError("Недопустимый путь")
    if not raw:
        roots = file_roots()
        if roots:
            return roots[0]["path"]
        return os.path.expanduser("~")
    raw = os.path.expandvars(os.path.expanduser(raw))
    return os.path.abspath(raw)


def safe_filename(value):
    name = str(value or "").replace("\\", "/").rsplit("/", 1)[-1].strip()
    name = re.sub(r'[\x00-\x1f<>:"/\\|?*]', "_", name).strip(" .")
    if not name:
        name = "file"
    base, extension = os.path.splitext(name)
    if base.upper() in RESERVED_NAMES:
        base = "_" + base
    if len(base) > 180:
        base = base[:180]
    if len(extension) > 20:
        extension = extension[:20]
    return (base + extension) or "file"


def unique_file_path(folder, name):
    candidate = os.path.join(folder, name)
    if not os.path.exists(candidate):
        return candidate
    base, extension = os.path.splitext(name)
    for index in range(1, 10000):
        candidate = os.path.join(folder, "{0} ({1}){2}".format(base, index, extension))
        if not os.path.exists(candidate):
            return candidate
    raise ValueError("Не удалось подобрать имя файла")


def list_directory(value):
    path = resolve_path(value)
    if not os.path.isdir(path):
        raise ValueError("Папка не найдена")
    entries = []
    truncated = False
    try:
        with os.scandir(path) as iterator:
            for entry in iterator:
                try:
                    status = entry.stat()
                    is_dir = entry.is_dir()
                except OSError:
                    continue
                name = entry.name
                hidden = bool(getattr(status, "st_file_attributes", 0) & FILE_ATTRIBUTE_HIDDEN)
                if name.startswith("."):
                    hidden = True
                entries.append(
                    {
                        "name": name,
                        "path": entry.path,
                        "is_dir": bool(is_dir),
                        "size": 0 if is_dir else int(status.st_size),
                        "mtime": int(status.st_mtime),
                        "hidden": hidden,
                    }
                )
    except PermissionError as error:
        raise ValueError("Нет доступа к папке") from error
    entries.sort(key=lambda item: (not item["is_dir"], item["name"].casefold()))
    if len(entries) > 1200:
        entries = entries[:1200]
        truncated = True
    parent = os.path.dirname(path)
    if os.path.normcase(parent) == os.path.normcase(path):
        parent = ""
    return {
        "ok": True,
        "path": path,
        "parent": parent,
        "entries": entries,
        "truncated": truncated,
        "roots": file_roots(),
    }


# --------------------------------------------------------------------------
# HTTP-сервер
# --------------------------------------------------------------------------


class SessionHandler(BaseHTTPRequestHandler):
    server_version = "PCRemoteSession/" + APP_VERSION
    sys_version = ""

    def do_GET(self):  # noqa: N802
        self.handle_request("GET")

    def do_POST(self):  # noqa: N802
        self.handle_request("POST")

    def send_json(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def read_json(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length > 65536:
            raise ValueError("Слишком большой запрос")
        raw = self.rfile.read(length) if length else b"{}"
        try:
            data = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as error:
            raise ValueError("Неверный JSON") from error
        return data if isinstance(data, dict) else {}

    def send_file(self, value):
        path = resolve_path(value)
        if not os.path.isfile(path):
            self.send_json(404, {"ok": False, "error": "Файл не найден"})
            return
        try:
            size = os.path.getsize(path)
        except OSError as error:
            self.send_json(404, {"ok": False, "error": "Файл недоступен: " + str(error)})
            return
        name = os.path.basename(path)
        content_type = mimetypes.guess_type(name)[0] or "application/octet-stream"
        ascii_name = name.encode("ascii", "replace").decode("ascii").replace('"', "_")
        encoded_name = quote(name, safe="")
        try:
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(size))
            self.send_header(
                "Content-Disposition",
                'attachment; filename="{0}"; filename*=UTF-8\'\'{1}'.format(
                    ascii_name, encoded_name
                ),
            )
            self.send_header("X-File-Name", encoded_name)
            self.send_header("X-File-Size", str(size))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            with open(path, "rb") as handle:
                while True:
                    chunk = handle.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            log.info("Скачивание прервано: %s", name)
        except OSError as error:
            log.warning("Не удалось отдать файл %s: %s", path, error)

    def begin_mjpeg(self, tw, th, rect, backend, fps):
        self.close_connection = True
        try:
            self.connection.settimeout(8.0)
        except Exception:  # noqa: BLE001
            pass
        self.send_response(200)
        self.send_header(
            "Content-Type", "multipart/x-mixed-replace; boundary=pcremoteframe"
        )
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Connection", "close")
        self.send_header("X-Frame-Width", str(tw))
        self.send_header("X-Frame-Height", str(th))
        self.send_header("X-Screen-X", str(rect[0]))
        self.send_header("X-Screen-Y", str(rect[1]))
        self.send_header("X-Screen-Width", str(rect[2]))
        self.send_header("X-Screen-Height", str(rect[3]))
        self.send_header("X-Capture-Backend", backend)
        self.send_header("X-Target-FPS", str(fps))
        self.end_headers()

    def write_mjpeg_frame(self, jpeg):
        head = (
            "--pcremoteframe\r\n"
            "Content-Type: image/jpeg\r\n"
            "Content-Length: {0}\r\n\r\n".format(len(jpeg))
        ).encode("ascii")
        self.wfile.write(head)
        self.wfile.write(jpeg)
        self.wfile.write(b"\r\n")
        self.wfile.flush()

    def stream_via_dda(self, ffmpeg, rect, fps, max_side, quality):
        """Быстрый поток 40+ FPS: ffmpeg ddagrab (Desktop Duplication) -> JPEG."""
        tw, th = screen_target_size(rect[2], rect[3], max_side)
        qscale = max(2, min(20, int(round((100 - quality) / 5.0))))
        capture_rate = max(60, min(120, fps))
        command = [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            "ddagrab=output_idx=0:framerate={0}".format(capture_rate),
            "-vf",
            "hwdownload,format=bgra,scale={0}:{1}:flags=fast_bilinear,fps={2}".format(
                tw, th, fps
            ),
            "-c:v",
            "mjpeg",
            "-q:v",
            str(qscale),
            "-f",
            "image2pipe",
            "pipe:1",
        ]
        process = None
        error_file = None
        started = False
        frames = queue.Queue(maxsize=8)
        try:
            error_file = tempfile.TemporaryFile()
            process = subprocess.Popen(
                command,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=error_file,
                bufsize=0,
                creationflags=CREATE_NO_WINDOW if IS_WINDOWS else 0,
            )
            threading.Thread(
                target=mjpeg_frame_reader,
                args=(process.stdout, frames),
                daemon=True,
                name="pcremote-mjpeg-reader",
            ).start()

            first = None
            deadline = time.time() + 12.0
            while first is None:
                remaining = deadline - time.time()
                if remaining <= 0:
                    break
                try:
                    item = frames.get(timeout=min(0.5, remaining))
                except queue.Empty:
                    if process.poll() is not None:
                        break
                    continue
                if isinstance(item, bytes):
                    first = item
                    break
                if isinstance(item, Exception):
                    raise RuntimeError("ffmpeg: " + str(item))
                break
            if not first:
                error_file.seek(0)
                details = error_file.read(1500).decode("utf-8", "replace").strip()
                log.warning("ddagrab не запустился, перехожу на GDI: %s", details[:500])
                return False

            self.begin_mjpeg(tw, th, rect, "dda", fps)
            started = True
            self.write_mjpeg_frame(first)
            log.info(
                "Трансляция DDA: %sx%s -> %sx%s, fps=%s, q:v=%s",
                rect[2],
                rect[3],
                tw,
                th,
                fps,
                qscale,
            )
            while True:
                try:
                    item = frames.get(timeout=6.0)
                except queue.Empty:
                    log.warning("ffmpeg перестал отдавать кадры")
                    break
                if not isinstance(item, bytes):
                    if isinstance(item, Exception):
                        log.warning("Ошибка чтения кадров ffmpeg: %s", item)
                    break
                self.write_mjpeg_frame(item)
            return True
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError) as error:
            if started:
                log.info("Трансляция DDA остановлена клиентом: %s", error)
            return started
        except OSError as error:
            if started:
                log.info("Трансляция DDA остановлена: %s", error)
                return True
            log.warning("Не удалось запустить DDA-трансляцию: %s", error)
            return False
        except Exception as error:  # noqa: BLE001
            if started:
                log.info("Трансляция DDA завершена: %s", error)
                return True
            log.warning("Ошибка DDA-трансляции: %s", error)
            return False
        finally:
            stop_process(process)
            if process is not None:
                try:
                    if process.stdout is not None:
                        process.stdout.close()
                except Exception:  # noqa: BLE001
                    pass
            if error_file is not None:
                try:
                    error_file.close()
                except Exception:  # noqa: BLE001
                    pass

    def stream_via_gdi(self, rect, fps, max_side, quality):
        if pillow_image() is None:
            self.send_json(
                503,
                {
                    "ok": False,
                    "error": "Для трансляции экрана нужен ffmpeg (imageio-ffmpeg) или Pillow (pip install Pillow)",
                },
            )
            return
        grabber = None
        started = False
        try:
            grabber = ScreenGrabber(*rect)
            frame, tw, th = encode_screen_jpeg(grabber, max_side, quality)
            if not frame:
                raise RuntimeError("Не удалось получить кадр экрана")
            self.begin_mjpeg(tw, th, rect, "gdi", fps)
            started = True
            self.write_mjpeg_frame(frame)
            log.info(
                "Трансляция GDI: %sx%s -> %sx%s, fps=%s, quality=%s",
                rect[2],
                rect[3],
                tw,
                th,
                fps,
                quality,
            )
            interval = 1.0 / float(fps)
            next_frame = time.perf_counter() + interval
            while True:
                delay = next_frame - time.perf_counter()
                if delay > 0:
                    time.sleep(delay)
                else:
                    next_frame = time.perf_counter()
                next_frame += interval
                frame, _tw, _th = encode_screen_jpeg(grabber, max_side, quality)
                if not frame:
                    time.sleep(0.02)
                    continue
                self.write_mjpeg_frame(frame)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError):
            log.info("Трансляция GDI остановлена клиентом")
        except OSError as error:
            if started:
                log.info("Трансляция GDI остановлена: %s", error)
            else:
                log.warning("Не удалось запустить GDI-трансляцию: %s", error)
                try:
                    self.send_json(500, {"ok": False, "error": str(error)})
                except Exception:  # noqa: BLE001
                    pass
        except Exception as error:  # noqa: BLE001
            log.warning("Ошибка GDI-трансляции: %s", error)
            if not started:
                try:
                    self.send_json(500, {"ok": False, "error": str(error)})
                except Exception:  # noqa: BLE001
                    pass
        finally:
            if grabber is not None:
                grabber.close()

    def stream_screen(self, query):
        if not IS_WINDOWS:
            self.send_json(501, {"ok": False, "error": "Только для Windows"})
            return
        try:
            fps = int(float((query.get("fps") or ["40"])[0]))
        except (TypeError, ValueError):
            fps = 40
        try:
            max_side = int(float((query.get("max") or ["1024"])[0]))
        except (TypeError, ValueError):
            max_side = 1024
        try:
            quality = int(float((query.get("quality") or ["58"])[0]))
        except (TypeError, ValueError):
            quality = 58
        fps = max(10, min(60, fps))
        max_side = max(640, min(1920, max_side))
        quality = max(30, min(85, quality))

        if not SCREEN_STREAM_LOCK.acquire(timeout=3.0):
            self.send_json(409, {"ok": False, "error": "Поток экрана уже открыт"})
            return
        try:
            ensure_dpi_aware()
            rect = capture_rect()
            if rect[2] <= 0 or rect[3] <= 0:
                self.send_json(500, {"ok": False, "error": "Не удалось определить размер экрана"})
                return
            ffmpeg = find_ffmpeg()
            if ffmpeg and self.stream_via_dda(ffmpeg, rect, fps, max_side, quality):
                return
            self.stream_via_gdi(rect, fps, max_side, quality)
        finally:
            SCREEN_STREAM_LOCK.release()

    def receive_upload(self, folder_value, name_value):
        folder = resolve_path(folder_value)
        if not os.path.isdir(folder):
            raise ValueError("Папка для сохранения не найдена")
        content_type = (self.headers.get("Content-Type") or "").lower()
        if content_type.startswith("multipart/"):
            raise ValueError("Этот формат загрузки не поддерживается")
        transfer_encoding = (self.headers.get("Transfer-Encoding") or "").lower()
        if transfer_encoding and transfer_encoding != "identity":
            raise ValueError("Chunked-загрузка не поддерживается")
        length_header = self.headers.get("Content-Length")
        if length_header is None:
            raise ValueError("Не указан размер файла")
        try:
            length = int(length_header)
        except ValueError as error:
            raise ValueError("Неверный размер файла") from error
        if length < 0 or length > MAX_UPLOAD_BYTES:
            raise ValueError("Файл слишком большой")
        raw_name = str(name_value or "").strip()
        name = safe_filename(raw_name)
        if (not raw_name) or (not name) or (name == "file"):
            stamp = time.strftime("%Y%m%d-%H%M%S")
            name = f"upload-{stamp}-{uuid.uuid4().hex[:6]}.bin"
        try:
            free = shutil.disk_usage(folder).free
        except OSError:
            free = 0
        if free and length > free - 32 * 1024 * 1024:
            raise ValueError("На диске ПК недостаточно места")
        target = unique_file_path(folder, name)
        temp = os.path.join(folder, ".pcremote-upload-" + uuid.uuid4().hex + ".part")
        log.info("Загружаем файл: %s (%s байт) в %s", os.path.basename(target), length, folder)
        try:
            with open(temp, "wb") as handle:
                remaining = length
                while remaining > 0:
                    chunk = self.rfile.read(min(262144, remaining))
                    if not chunk:
                        raise ValueError("Загрузка оборвалась")
                    handle.write(chunk)
                    remaining -= len(chunk)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp, target)
        except Exception:
            try:
                if os.path.exists(temp):
                    os.remove(temp)
            except OSError:
                pass
            raise
        log.info("Файл сохранён: %s", target)
        return {
            "ok": True,
            "path": target,
            "name": os.path.basename(target),
            "folder": folder,
            "size": length,
        }

    def handle_request(self, method):
        client = self.client_address[0]
        if client not in ("127.0.0.1", "::1"):
            self.send_json(403, {"ok": False, "error": "Только локальный доступ"})
            return

        parsed = urlsplit(self.path)
        path = parsed.path.rstrip("/") or "/"
        query = parse_qs(parsed.query)

        if path == "/health" and method == "GET":
            self.send_json(
                200,
                {
                    "ok": True,
                    "app": "pcremote-session",
                    "version": APP_VERSION,
                    "user": os.environ.get("USERNAME", ""),
                    "session_id": current_session_id(),
                },
            )
            return

        provided = self.headers.get("X-Session-Secret") or ""
        if not hmac.compare_digest(provided, session_secret()):
            self.send_json(401, {"ok": False, "error": "Неверный секрет сессии"})
            return

        try:
            if path == "/screen/info" and method == "GET":
                self.send_json(200, screen_stream_info())
                return

            if path == "/screen/stream" and method == "GET":
                self.stream_screen(query)
                return

            if path == "/input" and method == "POST":
                data = self.read_json()
                ok, message = input_control(data)
                self.send_json(
                    200 if ok else 400,
                    {"ok": ok, "message": message, "error": None if ok else message},
                )
                return

            if path == "/files" and method == "GET":
                folder = (query.get("path") or [""])[0]
                self.send_json(200, list_directory(folder))
                return

            if path == "/file" and method == "GET":
                self.send_file((query.get("path") or [""])[0])
                return

            if path == "/file" and method == "POST":
                folder = (query.get("path") or [""])[0]
                name = (query.get("name") or [""])[0]
                self.send_json(200, self.receive_upload(folder, name))
                return

            if path == "/volume" and method == "POST":
                data = self.read_json()
                ok, message = send_volume(data.get("steps", 0), bool(data.get("mute")))
                self.send_json(200 if ok else 400, {"ok": ok, "message": message, "error": None if ok else message})
                return

            if path == "/media" and method == "POST":
                data = self.read_json()
                ok, message = send_media(data.get("key"))
                self.send_json(200 if ok else 400, {"ok": ok, "message": message, "error": None if ok else message})
                return

            if path == "/hotkey" and method == "POST":
                data = self.read_json()
                ok, message = send_hotkey(data.get("combo"))
                self.send_json(200 if ok else 400, {"ok": ok, "message": message, "error": None if ok else message})
                return

            if path == "/monitor_off" and method == "POST":
                ok, message = monitor_off()
                self.send_json(200 if ok else 500, {"ok": ok, "message": message, "error": None if ok else message})
                return

            if path == "/monitor_on" and method == "POST":
                ok, message = monitor_on()
                self.send_json(200 if ok else 500, {"ok": ok, "message": message, "error": None if ok else message})
                return

            if path == "/monitor_state" and method == "GET":
                self.send_json(200, {"ok": True, **monitor_state()})
                return

            if path == "/screenshot" and method == "GET":
                ok, result = capture_screen_png()
                if ok:
                    self.send_json(200, result)
                else:
                    self.send_json(500, {"ok": False, "error": result})
                return

            if path == "/apps" and method == "GET":
                query_text = (query.get("q") or [""])[0]
                force = (query.get("refresh") or ["0"])[0] in ("1", "true", "yes")
                apps = search_apps(query_text, force=force)
                self.send_json(200, {"ok": True, "apps": apps, "count": len(apps)})
                return

            if path == "/launch" and method == "POST":
                data = self.read_json()
                ok, message = launch_app(str(data.get("id") or ""))
                self.send_json(200 if ok else 400, {"ok": ok, "message": message, "error": None if ok else message})
                return

            if path == "/warp" and method == "GET":
                self.send_json(200, warp_status())
                return

            if path == "/warp" and method == "POST":
                data = self.read_json()
                ok, message, status = warp_control(data.get("action"))
                self.send_json(
                    200 if ok else 500,
                    {**status, "ok": ok, "message": message, "error": None if ok else message},
                )
                return

            if path == "/cloudflare" and method == "GET":
                self.send_json(200, cloudflare_status())
                return

            if path == "/cloudflare" and method == "POST":
                data = self.read_json()
                ok, message, status = cloudflare_control(data.get("action"), data.get("mode"))
                self.send_json(
                    200 if ok else 500,
                    {**status, "ok": ok, "message": message, "error": None if ok else message},
                )
                return

            if path == "/bt" and method == "POST":
                data = self.read_json()
                ok, result = bluetooth_control(data.get("action"))
                if ok and isinstance(result, dict):
                    self.send_json(200, {"ok": True, **result})
                elif ok:
                    self.send_json(200, {"ok": True, "message": result})
                else:
                    self.send_json(400, {"ok": False, "error": result})
                return

            self.send_json(404, {"ok": False, "error": "Неизвестная команда"})
        except ValueError as error:
            self.send_json(400, {"ok": False, "error": str(error)})
        except Exception as error:  # noqa: BLE001
            log.exception("Ошибка обработки %s %s", method, path)
            self.send_json(500, {"ok": False, "error": "Внутренняя ошибка: " + str(error)})

    def log_message(self, fmt, *args):
        log.info("%s - %s", self.client_address[0], fmt % args)


def serve():
    global CONFIG
    CONFIG = load_config()
    secret = session_secret()
    if not secret or len(secret) < 32:
        log.error("В config.json нет токена — помощник не запущен")
        return 1
    port = int(CONFIG.get("session_port", DEFAULT_SESSION_PORT))
    log.info(
        "Помощник сессии запускается: user=%s session=%s TCP=%s",
        os.environ.get("USERNAME", ""),
        current_session_id(),
        port,
    )
    try:
        server = ThreadingHTTPServer(("127.0.0.1", port), SessionHandler)
    except OSError as error:
        log.error("Не удалось занять TCP %s: %s", port, error)
        return 1
    server.daemon_threads = True
    log.info("Помощник сессии слушает 127.0.0.1:%s", port)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


def main():
    setup_logging()
    if not IS_WINDOWS:
        print("Помощник сессии работает только в Windows", file=sys.stderr)
        return 1
    return serve()


if __name__ == "__main__":
    raise SystemExit(main())
