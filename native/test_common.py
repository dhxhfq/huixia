"""测试公共路径配置：所有测试通过环境变量定位隔离数据目录，不依赖作者本机路径。"""
import ctypes
import os
import sys


def _configure_utf8_stdio() -> None:
    """Windows 非中文代码页（如 CI 的 cp1252）下中文输出不报 UnicodeEncodeError。"""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError, OSError):
            pass


_configure_utf8_stdio()


def long_path(p: str) -> str:
    p = os.path.abspath(p)
    if os.name == "nt":
        buf = ctypes.create_unicode_buffer(32768)
        n = ctypes.windll.kernel32.GetLongPathNameW(p, buf, 32768)
        if 0 < n < 32768:
            return buf.value
    return p


ROOT = long_path(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DATA_DIR = long_path(os.environ.get("HUIXIA_DATA_DIR") or os.path.join(ROOT, "runtime", "data"))
NATIVE_DIR = os.path.join(DATA_DIR, "native")
APP_LOG = os.path.join(NATIVE_DIR, "app.log")
DB_PATH = os.path.join(NATIVE_DIR, "gallery.db")
BACKUP_DIR = os.path.join(NATIVE_DIR, "backups")
THUMBS_DIR = os.path.join(NATIVE_DIR, "thumbs")
RECYCLE_DIR = long_path(os.environ.get("HUIXIA_RECYCLE_DIR") or os.path.join(DATA_DIR, "recycle"))