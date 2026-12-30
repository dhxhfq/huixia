#!/usr/bin/env python3
"""绘匣自包含回归测试运行器。

流程：临时目录生成合成 PNG 夹具（220 张、2 个 LoRA、带工作流元数据）→ 无界面模式启动应用，
依次运行 4 套后端接口测试 → 关闭后以隔离数据目录启动界面，运行 6 套 UI 回归 → 清理临时目录。

用法：python scripts/run_tests.py [--exe PATH] [--skip-ui] [--keep]
依赖：Pillow；UI 阶段需要 Node 22+ 与 WebView2 Runtime。
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request


def _configure_utf8_stdio() -> None:
    """Windows 非中文代码页（如 CI 的 cp1252）下中文输出不报 UnicodeEncodeError。"""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError, OSError):
            pass


_configure_utf8_stdio()

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NATIVE = os.path.join(ROOT, "native")
UI_TESTS = os.path.join(ROOT, "native", "GalleryApp", "tests")


def long_path(p: str) -> str:
    """展开 Windows 8.3 短路径（如 USER~1），保证测试与 .NET 全路径比较一致。"""
    p = os.path.abspath(p)
    if os.name == "nt":
        buf = ctypes.create_unicode_buffer(32768)
        n = ctypes.windll.kernel32.GetLongPathNameW(p, buf, 32768)
        if 0 < n < 32768:
            return buf.value
    return p


def default_exe() -> str:
    candidates = [
        os.path.join(NATIVE, "publish", "绘匣.exe"),
        os.path.join(ROOT, "runtime", "app-native", "绘匣.exe"),
    ]
    for c in candidates:
        if os.path.isfile(c):
            return c
    raise FileNotFoundError("未找到绘匣.exe，请先执行 scripts/build.ps1 或 dotnet publish")


def build_fixture(images_dir: str, count: int = 220) -> None:
    from PIL import Image, PngImagePlugin

    folders = ["CommonStyle", "set_b"]
    for name in folders:
        os.makedirs(os.path.join(images_dir, name), exist_ok=True)

    # 合成 LoRA 权重占位文件：UI 回归需要本地卡片、勾选和右键删除入口；不会被 ComfyUI 加载。
    lora_dir = os.path.join(os.path.dirname(os.path.abspath(images_dir)), "models", "loras")
    os.makedirs(lora_dir, exist_ok=True)
    for lora_name in ("fixture_lora_a.safetensors", "fixture_lora_b.safetensors"):
        with open(os.path.join(lora_dir, lora_name), "wb") as f:
            f.write(b"HUIXIA_TEST_LORA_PLACEHOLDER")

    for i in range(count):
        if i < 40:
            sub = "CommonStyle"
        elif i < 80:
            sub = "set_b"
        else:
            sub = ""
        lora = "fixture_lora_a.safetensors" if i % 2 == 0 else "fixture_lora_b.safetensors"
        strength = 0.8 if i % 2 == 0 else 0.6
        prompt = {
            "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "fixture_base.safetensors"}},
            "2": {"class_type": "LoraLoader", "inputs": {"model": ["1", 0], "clip": ["1", 1], "lora_name": lora, "strength_model": strength, "strength_clip": 1.0}},
            "3": {"class_type": "CLIPTextEncode", "inputs": {"text": f"huixia fixture prompt {i:03d}, bamboo, 夜景" if i % 5 == 0 else f"huixia fixture prompt {i:03d}, bamboo", "clip": ["2", 1]}},
            "4": {"class_type": "CLIPTextEncode", "inputs": {"text": "low quality, blurry", "clip": ["2", 1]}},
            "5": {"class_type": "EmptyLatentImage", "inputs": {"width": 512, "height": 512, "batch_size": 1}},
            "6": {"class_type": "KSampler", "inputs": {"seed": 1000 + i, "steps": 20 if i % 3 else 28, "cfg": 7.0, "sampler_name": "euler", "scheduler": "normal", "denoise": 1.0, "model": ["2", 0], "positive": ["3", 0], "negative": ["4", 0], "latent_image": ["5", 0]}},
        }
        meta = PngImagePlugin.PngInfo()
        meta.add_text("prompt", json.dumps(prompt, ensure_ascii=False))
        meta.add_text("workflow", json.dumps({"nodes": [], "links": []}))
        img = Image.new("RGB", (96, 96), ((i * 37) % 256, (80 + i * 13) % 256, (160 + i * 7) % 256))
        out = os.path.join(images_dir, sub, f"huixia_fixture_{i:03d}.png")
        img.save(out, pnginfo=meta)
        # 保证 newest 排序下第一张为 fixture_219，其余按编号稳定倒序
        ts = 1_760_000_000 + i
        os.utime(out, (ts, ts))


def http_json(url: str, method: str = "GET", body: dict | None = None, timeout: int = 30):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
        ctype = resp.headers.get("Content-Type", "")
        return json.loads(raw.decode("utf-8")) if "json" in ctype else raw.decode("utf-8", "replace")


def read_last_port(log_path: str, start_offset: int) -> int | None:
    if not os.path.isfile(log_path):
        return None
    with open(log_path, "rb") as f:
        f.seek(start_offset)
        text = f.read().decode("utf-8", "replace")
    ports = re.findall(r"listening on (\d+)", text)
    return int(ports[-1]) if ports else None


def wait_for_server(log_path: str, start_offset: int, proc: subprocess.Popen, timeout: float = 90.0) -> str:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"应用进程提前退出，exit={proc.returncode}")
        port = read_last_port(log_path, start_offset)
        if port:
            base = f"http://127.0.0.1:{port}/infinite_image_browsing"
            try:
                http_json(base + "/api/version", timeout=3)
                return base
            except Exception:
                pass
        time.sleep(0.4)
    raise TimeoutError("等待应用本地服务超时")


def wait_for_cdp(port: int, proc: subprocess.Popen, timeout: float = 60.0) -> None:
    deadline = time.time() + timeout
    url = f"http://127.0.0.1:{port}/json/list"
    while time.time() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"界面进程提前退出，exit={proc.returncode}")
        try:
            with urllib.request.urlopen(url, timeout=2) as resp:
                targets = json.loads(resp.read().decode("utf-8"))
            if any(t.get("type") == "page" and "gallery" in (t.get("url") or "") for t in targets):
                return
        except Exception:
            pass
        time.sleep(0.5)
    raise TimeoutError("等待 WebView2 调试端口超时")


def stop_process(proc: subprocess.Popen | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                           capture_output=True, timeout=20)
        else:
            proc.terminate()
            proc.wait(timeout=10)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def run_one(script: str, env: dict, cwd: str) -> bool:
    print(f"\n>>> {os.path.relpath(script, ROOT)}", flush=True)
    cp = subprocess.run([sys.executable, "-B", "-E", script], env=env, cwd=cwd)
    ok = cp.returncode == 0
    print(f"<<< {'PASS' if ok else 'FAIL'} exit={cp.returncode}: {os.path.basename(script)}", flush=True)
    return ok


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", default="")
    parser.add_argument("--skip-ui", action="store_true")
    parser.add_argument("--keep", action="store_true", help="保留临时测试目录")
    parser.add_argument("--debug-port", type=int, default=9333)
    args = parser.parse_args()

    exe = os.path.abspath(args.exe) if args.exe else default_exe()
    if not os.path.isfile(exe):
        print("找不到应用可执行文件：" + exe)
        return 1

    base_tmp = long_path(tempfile.mkdtemp(prefix="huixia_selftest_"))
    data_dir = os.path.join(base_tmp, "data")
    images_dir = os.path.join(base_tmp, "images")
    recycle_dir = os.path.join(data_dir, "recycle")
    os.makedirs(data_dir, exist_ok=True)
    os.makedirs(images_dir, exist_ok=True)
    log_path = os.path.join(data_dir, "native", "app.log")

    env = os.environ.copy()
    env["HUIXIA_DATA_DIR"] = data_dir
    env["HUIXIA_RECYCLE_DIR"] = recycle_dir
    env["HUIXIA_DEBUG_PORT"] = str(args.debug_port)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"

    headless = None
    gui = None
    failed: list[str] = []
    try:
        print("生成合成测试夹具：220 张 PNG（2 个 LoRA，含 ComfyUI prompt 元数据）…", flush=True)
        build_fixture(images_dir, 220)

        print("启动无界面测试实例：" + exe, flush=True)
        log_offset = os.path.getsize(log_path) if os.path.isfile(log_path) else 0
        headless = subprocess.Popen([exe, "--headless"], env=env, cwd=base_tmp)
        base = wait_for_server(log_path, log_offset, headless)
        print("服务已就绪：" + base, flush=True)
        add = http_json(base + "/api/settings/bound_dirs", "POST", {"path": images_dir})
        assert add.get("ok"), f"绑定测试目录失败: {add}"
        total = 0
        for _ in range(60):
            res = http_json(base + "/api/search", "POST", {"limit": 1, "offset": 0})
            total = res.get("total", 0)
            if total >= 220:
                break
            time.sleep(0.5)
        assert total == 220, f"测试夹具索引数量异常: {total}"

        backend_tests = [
            os.path.join(NATIVE, "test_native_api.py"),
            os.path.join(NATIVE, "test_library_api.py"),
            os.path.join(NATIVE, "test_workflow_api.py"),
            os.path.join(NATIVE, "test_p0_p1.py"),
            os.path.join(NATIVE, "test_refine_api.py"),
            os.path.join(NATIVE, "test_organize_api.py"),
            os.path.join(NATIVE, "test_lora_api.py"),
        ]
        for script in backend_tests:
            if not run_one(script, env, ROOT):
                failed.append(os.path.basename(script))
        stop_process(headless)
        headless = None

        if not args.skip_ui and not failed:
            # 清掉无界面实例留下的 headless ready 日志并不必要：测试通过最新 listening 端口定位服务
            print("\n启动界面测试实例（隔离数据目录 + WebView2 调试端口）…", flush=True)
            gui_env = env.copy()
            gui_env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = f"--remote-debugging-port={args.debug_port}"
            log_offset = os.path.getsize(log_path) if os.path.isfile(log_path) else 0
            gui = subprocess.Popen([exe], env=gui_env, cwd=base_tmp)
            wait_for_server(log_path, log_offset, gui)
            wait_for_cdp(args.debug_port, gui)
            time.sleep(1.0)
            ui_tests = [
                "ui_smoke.mjs",
                "ui_context_menu_test.mjs",
                "ui_lightbox_test.mjs",
                "ui_shell_test.mjs",
                "ui_recipe_test.mjs",
                "ui_compare_test.mjs",
                "ui_comfy_test.mjs",
                "ui_refine_test.mjs",
                "ui_organize_test.mjs",
                "ui_persistence_test.mjs",
            ]
            for name in ui_tests:
                script = os.path.join(UI_TESTS, name)
                print(f"\n>>> ui/{name}", flush=True)
                cp = subprocess.run(["node", script], env=gui_env, cwd=ROOT)
                ok = cp.returncode == 0
                print(f"<<< {'PASS' if ok else 'FAIL'} exit={cp.returncode}: {name}", flush=True)
                if not ok:
                    failed.append(name)
            stop_process(gui)
            gui = None
    finally:
        stop_process(headless)
        stop_process(gui)
        if args.keep:
            print("已保留临时测试目录：" + base_tmp)
        else:
            for _ in range(5):
                shutil.rmtree(base_tmp, ignore_errors=True)
                if not os.path.exists(base_tmp):
                    break
                time.sleep(0.5)
            print("临时测试目录已清理:", not os.path.exists(base_tmp))

    if failed:
        print("\n失败用例：" + ", ".join(failed))
        return 1
    print("\nALL SELF-CONTAINED TESTS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())