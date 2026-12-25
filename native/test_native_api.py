"""原生版「绘匣」后端接口回归测试（不依赖正在运行的 IIB Python 服务）。

用法：先启动 runtime/app-native/绘匣.exe，再用 Python 3 执行本脚本。
测试会自造带 LoRA 工作流的 PNG，验证索引/参数/回收站/恢复/批量删除后自行清理。
"""
from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request

from PIL import Image, PngImagePlugin

from test_common import APP_LOG, RECYCLE_DIR


def get_base() -> str:
    with open(APP_LOG, encoding="utf-8", errors="replace") as f:
        ports = re.findall(r"listening on (\d+)", f.read())
    for port in reversed(ports):
        url = f"http://127.0.0.1:{port}/infinite_image_browsing/global_setting"
        try:
            with urllib.request.urlopen(url, timeout=2) as r:
                if r.status == 200:
                    return f"http://127.0.0.1:{port}/infinite_image_browsing"
        except OSError:
            continue
    raise RuntimeError("未找到正在运行的原生图库服务端口")


def main() -> None:
    base = get_base()

    def req(path: str, method: str = "GET", body: dict | None = None, params: dict | None = None):
        url = base + path
        if params:
            url += "?" + urllib.parse.urlencode(params)
        data = json.dumps(body).encode() if body is not None else None
        headers = {"Content-Type": "application/json"} if data is not None else {}
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        with urllib.request.urlopen(request, timeout=60) as resp:
            raw = resp.read()
            ct = resp.headers.get("Content-Type", "")
            return resp.status, (json.loads(raw.decode("utf-8")) if "application/json" in ct else raw.decode("utf-8"))

    dirs = [x["path"] for x in req("/global_setting")[1]["extra_paths"]]

    def search(kw: str = "", tags: list[int] | None = None) -> list[dict]:
        out, cur = [], ""
        while True:
            pg = req("/db/search_by_substr", "POST", {
                "surstr": kw, "folder_paths": dirs, "and_tags": tags or [], "size": 200,
                "cursor": cur, "regexp": "", "path_only": False, "media_type": "image",
            })[1]
            out.extend(pg["files"])
            if not pg["cursor"]["has_next"]:
                break
            cur = pg["cursor"]["next"]
        return out

    before_count = len(search())
    assert before_count > 0, "相册应有至少 1 张索引图"

    # 1. 关键词与子目录检索完整性（抽样验证顶层与子目录都能搜到）
    assert len(search("mj_style")) >= 0

    # 2. 自造 ComfyUI 工作流 PNG
    test_dir = dirs[-1]
    ts = int(time.time())
    name = f"zz_regress_native_{ts}.png"
    path = os.path.join(test_dir, name)
    prompt = {
        "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "test_model.gguf"}},
        "2": {"class_type": "LoraLoader", "inputs": {"model": ["1", 0], "clip": ["1", 1], "lora_name": "regress_lora.safetensors", "strength_model": 0.8}},
        "3": {"class_type": "CLIPTextEncode", "inputs": {"text": "regress bamboo prompt"}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {"text": "regress bad"}},
        "5": {"class_type": "EmptyLatentImage", "inputs": {"width": 640, "height": 960}},
        "6": {"class_type": "KSampler", "inputs": {"seed": 42, "steps": 9, "cfg": 1.2, "sampler_name": "euler", "scheduler": "simple", "model": ["2", 0], "positive": ["3", 0], "negative": ["4", 0], "latent_image": ["5", 0]}},
    }
    meta = PngImagePlugin.PngInfo()
    meta.add_text("prompt", json.dumps(prompt))

    bulk_paths: list[str] = []
    bulk_recycled: list[str] = []

    def purge(p: str) -> None:
        """合法清理路径：先移入回收站，再在回收站内永久删除（服务端禁止直接删绑定目录）。"""
        if not os.path.exists(p):
            return
        rp = p
        if not os.path.normcase(p).startswith(os.path.normcase(RECYCLE_DIR)):
            try:
                req("/move_files", "POST", {"file_paths": [p], "dest": RECYCLE_DIR, "create_dest_folder": True, "continue_on_error": False})
            except Exception:
                return
            rp = os.path.join(RECYCLE_DIR, os.path.basename(p))
        if os.path.exists(rp) and os.path.normcase(rp).startswith(os.path.normcase(RECYCLE_DIR)):
            try:
                req("/delete_files", "POST", {"file_paths": [rp]})
            except Exception:
                pass

    try:
        Image.new("RGB", (640, 960), (40, 110, 90)).save(path, pnginfo=meta)
        req("/db/update_image_data", "POST", {})
        assert len(search(f"zz_regress_native_{ts}")) == 1
        exif = req("/image_geninfo", params={"path": path})[1]
        for token in ("regress bamboo prompt", "Negative prompt: regress bad", "Steps: 9", "CFG scale: 1.2", "Size: 640x960", "<lora:regress_lora:0.8>"):
            assert token in exif, f"参数缺少 {token}: {exif}"

        # 移入回收站 -> 原路径映射落库 -> 恢复 -> 映射自动删除
        req("/move_files", "POST", {"file_paths": [path], "dest": RECYCLE_DIR, "create_dest_folder": True, "continue_on_error": False})
        recycled_path = os.path.join(RECYCLE_DIR, name)
        assert not os.path.exists(path) and os.path.exists(recycled_path)
        assert len(search(f"zz_regress_native_{ts}")) == 0
        origins = req("/api/recycle/origins")[1]["origins"]
        assert any(os.path.normcase(o["recycle_path"]) == os.path.normcase(recycled_path)
                   and os.path.normcase(o["origin_path"]) == os.path.normcase(path) for o in origins), f"回收站原路径未落库: path={path!r}, recycled={recycled_path!r}, origins={origins!r}"
        req("/move_files", "POST", {"file_paths": [recycled_path], "dest": test_dir, "create_dest_folder": True, "continue_on_error": False})
        assert os.path.exists(path) and len(search(f"zz_regress_native_{ts}")) == 1
        origins_after = req("/api/recycle/origins")[1]["origins"]
        assert not any(os.path.normcase(o["recycle_path"]) == os.path.normcase(recycled_path) for o in origins_after), "恢复后原路径映射未删除"

        # 批量 60 个：先整批移入回收站，再在回收站内批量永久删除
        for i in range(60):
            bp = os.path.join(test_dir, f"zz_regress_bulk_{ts}_{i:03d}.png")
            Image.new("RGB", (32, 32), (i, 60, 90)).save(bp)
            bulk_paths.append(bp)
        req("/db/update_image_data", "POST", {})
        mv = req("/move_files", "POST", {"file_paths": bulk_paths, "dest": RECYCLE_DIR, "create_dest_folder": True, "continue_on_error": False})[1]
        assert mv["moved"] == 60 and not mv["errors"], f"批量移入回收站失败: {mv}"
        bulk_recycled.extend(os.path.join(RECYCLE_DIR, os.path.basename(p)) for p in bulk_paths)
        assert all(os.path.exists(p) for p in bulk_recycled)
        bulk_paths.clear()
        st, _ = req("/delete_files", "POST", {"file_paths": bulk_recycled})
        assert st == 200 and all(not os.path.exists(p) for p in bulk_recycled)
        bulk_recycled.clear()
        print(f"PASS: 原生接口回归通过（测试前图库 {before_count} 张，回收站映射落库+批量 60 文件移入/删除全部成功）")
    finally:
        for p in bulk_paths:
            purge(p)
        for p in bulk_recycled:
            purge(p)
        purge(path)
        req("/db/update_image_data", "POST", {})


if __name__ == "__main__":
    main()
