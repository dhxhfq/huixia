"""v1.5.0 整理与效率接口回归：目录监听自动入库、重复/近似重复/变体、细化预设、智能相册、队列只读、模型健康检查、批量细化护栏。

自造临时目录与图片并在 finally 中回收站清理，不触碰已有用户图片与数据。
"""
from __future__ import annotations

import json
import os
import re
import shutil
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

from PIL import Image, PngImagePlugin

from test_common import APP_LOG, RECYCLE_DIR

BASE = None


def req(path: str, method: str = "GET", body: dict | None = None, params: dict | None = None, expect_ok: bool = True):
    url = BASE + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    r = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r, timeout=60) as resp:
            raw = resp.read()
            ct = resp.headers.get("Content-Type", "")
            return resp.status, (json.loads(raw.decode("utf-8")) if "application/json" in ct else raw.decode("utf-8"))
    except urllib.error.HTTPError as e:
        text = e.read().decode("utf-8", "replace")
        if expect_ok:
            raise AssertionError(f"{method} {path} -> HTTP {e.code}: {text[:300]}")
        return e.code, text


def find_base() -> str:
    log = open(APP_LOG, encoding="utf-8", errors="replace").read()
    for port in reversed(re.findall(r"listening on (\d+)", log)):
        b = f"http://127.0.0.1:{port}/infinite_image_browsing"
        try:
            with urllib.request.urlopen(b + "/global_setting", timeout=2):
                return b
        except OSError:
            pass
    raise RuntimeError("未找到运行中的原生服务")


def save_png(path: str, img: Image.Image, prompt: dict | None = None):
    meta = PngImagePlugin.PngInfo()
    if prompt is not None:
        meta.add_text("prompt", json.dumps(prompt, ensure_ascii=False))
    img.save(path, pnginfo=meta)


def variant_prompt(text: str, seed: int) -> dict:
    return {
        "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "fixture_base.safetensors"}},
        "2": {"class_type": "CLIPTextEncode", "inputs": {"text": text, "clip": ["1", 1]}},
        "3": {"class_type": "EmptyLatentImage", "inputs": {"width": 64, "height": 64, "batch_size": 1}},
        "4": {"class_type": "KSampler", "inputs": {"seed": seed, "steps": 20, "cfg": 7.0, "sampler_name": "euler", "scheduler": "normal", "denoise": 1.0, "model": ["1", 0], "positive": ["2", 0], "negative": ["2", 0], "latent_image": ["3", 0]}},
    }


def search_keyword(kw: str) -> dict:
    body = {"keyword": kw, "folder_paths": [], "and_tags": [], "not_tags": [], "statuses": [], "ratings": [], "offset": 0, "limit": 50, "sort": "newest"}
    return req("/api/search", "POST", body)[1]


def cleanup_paths(paths: list[str], recycle_paths: list[str]):
    if paths:
        try:
            req("/move_files", "POST", {"file_paths": paths, "dest": RECYCLE_DIR, "create_dest_folder": True, "continue_on_error": True}, expect_ok=False)
        except Exception:
            pass
    for rp in recycle_paths:
        if os.path.isfile(rp):
            try:
                req("/delete_files", "POST", {"file_paths": [rp]}, expect_ok=False)
            except Exception:
                pass


def main():
    global BASE
    BASE = find_base()
    tag = uuid.uuid4().hex[:8]
    tmp_dir = os.path.abspath(tempfile.mkdtemp(prefix="huixia_org_"))
    created_files: list[str] = []
    recycle_expected: list[str] = []
    preset_id = 0
    smart_id = 0
    try:
        # ---- 1. 目录监听自动入库（不手动触发 update_image_data） ----
        base_img = Image.new("RGB", (64, 64))
        for y in range(64):
            for x in range(64):
                base_img.putpixel((x, y), (x * 3 % 256, y * 3 % 256, 120))
        dup_a = os.path.join(tmp_dir, f"zzorg_{tag}_dup_a.png")
        dup_b = os.path.join(tmp_dir, f"zzorg_{tag}_dup_b.png")
        base_img.save(dup_a)
        shutil.copyfile(dup_a, dup_b)  # 字节完全一致 -> 精确重复
        near_a = os.path.join(tmp_dir, f"zzorg_{tag}_near_a.png")
        near_b = os.path.join(tmp_dir, f"zzorg_{tag}_near_b.png")
        base_img.save(near_a)
        bright = base_img.point(lambda v: min(255, v + 4))
        save_png(near_b, bright)  # 轻微提亮 -> dHash 相同/极近，但文件指纹不同
        var_a = os.path.join(tmp_dir, f"zzorg_{tag}_var_a.png")
        var_b = os.path.join(tmp_dir, f"zzorg_{tag}_var_b.png")
        vtext = f"huixia organize variant {tag}, bamboo, night"
        save_png(var_a, Image.new("RGB", (64, 64), (30, 60, 90)), variant_prompt(vtext, 111))
        save_png(var_b, Image.new("RGB", (64, 64), (200, 120, 40)), variant_prompt(vtext, 222))
        # 纯色图 dHash/aHash 与其他纯色图完全一致，只有画幅不同 -> 不应被判为近似重复（画幅一致性护栏）
        near_c = os.path.join(tmp_dir, f"zzorg_{tag}_near_c.png")
        save_png(near_c, Image.new("RGB", (64, 32), (30, 60, 90)))
        created_files += [dup_a, dup_b, near_a, near_b, var_a, var_b, near_c]

        req("/api/settings/bound_dirs", "POST", {"path": tmp_dir, "op": "add"})
        deadline = time.time() + 15
        found = 0
        while time.time() < deadline:
            found = search_keyword(f"zzorg_{tag}")["total"]
            if found >= 7:
                break
            time.sleep(0.4)
        assert found >= 7, f"绑定目录后索引数不足: {found}"
        st0 = req("/api/sync/status")[1]
        watch_new = os.path.join(tmp_dir, f"zzorg_{tag}_watch_new.png")
        save_png(watch_new, Image.new("RGB", (48, 48), (11, 22, 33)))
        created_files.append(watch_new)
        deadline = time.time() + 15
        watch_found = 0
        version_changed = False
        while time.time() < deadline:
            watch_found = search_keyword(f"zzorg_{tag}_watch_new")["total"]
            st1 = req("/api/sync/status")[1]
            version_changed = st1.get("version") != st0.get("version")
            if watch_found >= 1 and version_changed:
                break
            time.sleep(0.4)
        assert watch_found >= 1, "目录监听未自动把新图入库"
        assert version_changed, "同步版本号未递增"
        watcher_state = st1.get("watcher") or {}
        assert watcher_state.get("active", 0) >= 1, f"监听状态异常: {watcher_state}"
        assert not watcher_state.get("missing"), f"监听目录被误判缺失: {watcher_state}"
        # 触发一次事件后空闲期必须停止同步，不能每 1.5 秒无限自续期
        deadline = time.time() + 6
        while time.time() < deadline:
            wst = req("/api/sync/status")[1].get("watcher") or {}
            if not wst.get("pending") and not wst.get("running"):
                break
            time.sleep(0.25)
        idle_a = req("/api/sync/status")[1]["last_sync_ms"]
        time.sleep(3.2)
        idle_b = req("/api/sync/status")[1]["last_sync_ms"]
        assert idle_a == idle_b, f"监听空闲后仍在反复同步: {idle_a} -> {idle_b}"
        print(f"[OK] 目录监听自动入库 + 版本探测: version {st0.get('version')} -> {st1.get('version')}; 健康状态 active={watcher_state.get('active')}; 空闲同步已停止")

        # ---- 2. 重复 / 近似重复 / 同提示词变体 ----
        req("/api/duplicates/scan", "POST", {})
        deadline = time.time() + 40
        while time.time() < deadline:
            st = req("/api/duplicates/status")[1]
            if not st.get("running"):
                break
            time.sleep(0.3)
        assert not req("/api/duplicates/status")[1].get("running"), "哈希扫描超时"
        d = req("/api/duplicates", params={"threshold": 8})[1]
        assert d["indexed_hashes"] >= 6, f"哈希索引不足: {d['indexed_hashes']}"
        exact_names = {f["name"] for g in d["exact"] for f in g["files"]}
        near_names = {f["name"] for g in d["near"] for f in g["files"]}
        variant_names = {f["name"] for g in d["variants"] for f in g["files"]}
        assert os.path.basename(dup_a) in exact_names and os.path.basename(dup_b) in exact_names, f"精确重复未检出: {exact_names}"
        assert os.path.basename(near_a) in near_names and os.path.basename(near_b) in near_names, f"近似重复未检出: {near_names}"
        assert os.path.basename(near_c) not in near_names, f"画幅不同的图不应被判为近似重复: {near_names}"
        assert os.path.basename(var_a) in variant_names and os.path.basename(var_b) in variant_names, f"同提示词变体未检出: {variant_names}"
        vg = next(g for g in d["variants"] if any(f["name"] == os.path.basename(var_a) for f in g["files"]))
        assert vg.get("seed_count", 0) >= 2 and vg.get("kind") == "seed", f"变体 seed 统计异常: {vg}"
        print(f"[OK] 重复整理: exact={d['exact_count']}, near={d['near_count']}, variants={d['variant_count']}")

        # ---- 2.1 分组口径与证据字段：近似组内任意两张差异不超过阈值；卡片带距离/文件夹/精确标记 ----
        threshold = 8
        for g in d["near"]:
            assert g["max_distance"] <= threshold, f"近似组内差异超过阈值: {g['max_distance']}"
            assert all({"distance", "in_exact", "folder", "mtime"} <= set(f.keys()) for f in g["files"]), "缺少整理证据字段"
            ratios = [f["width"] / f["height"] for f in g["files"] if f.get("width") and f.get("height")]
            if len(ratios) >= 2:
                assert max(ratios) / min(ratios) <= 1.03, f"近似组内画幅不一致: {ratios}"
        assert all(f["in_exact"] for g in d["exact"] for f in g["files"]), "精确组未标记 in_exact"

        # ---- 2.2 忽略 / 取消忽略（只记组签名，不移动、不删除任何图片） ----
        target = next(g for g in d["near"] if any(f["name"] == os.path.basename(near_a) for f in g["files"]))
        ignore_paths = [f["fullpath"] for f in target["files"]]
        bad = req("/api/duplicates/ignore", "POST", {"paths": ignore_paths[:1], "kind": "near"}, expect_ok=False)
        assert bad[0] == 400, f"单张忽略应 400: {bad}"
        req("/api/duplicates/ignore", "POST", {"paths": ignore_paths, "kind": "near"})
        d2 = req("/api/duplicates", params={"threshold": threshold})[1]
        assert d2["ignored_count"] >= 1 and d2["near_count"] == d["near_count"] - 1, f"忽略后计数异常: {d2['ignored_count']} / {d2['near_count']}"
        assert any(g.get("ignored") and g.get("signature") == target["signature"] for g in d2["near"]), "忽略标记缺失"
        req("/api/duplicates/unignore", "POST", {"paths": ignore_paths})
        d3 = req("/api/duplicates", params={"threshold": threshold})[1]
        assert d3["ignored_count"] == 0 and d3["near_count"] == d["near_count"], f"取消忽略后未恢复: {d3['ignored_count']} / {d3['near_count']}"
        assert all(os.path.exists(p) for p in ignore_paths), "忽略操作不应移动或删除任何图片"
        print("[OK] 近似分组口径（组内两两 ≤ 阈值、画幅一致）、证据字段与忽略/取消忽略（不动原图）")

        # ---- 3. 细化预设 CRUD ----
        pname = f"UI预设_{tag}"
        res = req("/api/refine/presets/save", "POST", {"name": pname, "mode": "upscale", "params": {"scale": 2.5, "max_side": 2048, "upscale_method": "lanczos"}})[1]
        preset_id = res["id"]
        presets = req("/api/refine/presets")[1]["presets"]
        saved = next((p for p in presets if p["id"] == preset_id), None)
        assert saved and saved["name"] == pname and saved["mode"] == "upscale", "预设保存失败"
        assert json.loads(saved["params_json"])["scale"] == 2.5
        req("/api/refine/presets/save", "POST", {"id": preset_id, "name": pname + "_改", "mode": "upscale", "params": {"scale": 3}})
        presets = req("/api/refine/presets")[1]["presets"]
        saved = next(p for p in presets if p["id"] == preset_id)
        assert saved["name"] == pname + "_改" and json.loads(saved["params_json"])["scale"] == 3, "预设更新失败"
        bad = req("/api/refine/presets/save", "POST", {"name": "bad", "mode": "invalid", "params": {}}, expect_ok=False)
        assert bad[0] == 400, f"非法模式应 400: {bad}"
        req("/api/refine/presets/delete", "POST", {"id": preset_id})
        presets = req("/api/refine/presets")[1]["presets"]
        assert all(p["id"] != preset_id for p in presets), "预设删除失败"
        preset_id = 0
        print("[OK] 细化预设 新增/更新/删除/校验")

        # ---- 4. 智能相册 CRUD ----
        sname = f"智能相册_{tag}"
        query = {"query": {"keyword": "zzorg", "statuses": [3], "ratings": [4, 5], "min_pixels": 100000}, "groupBy": ""}
        sres = req("/api/smart_albums/save", "POST", {"name": sname, "query": query})[1]
        smart_id = sres["id"]
        albums = req("/api/smart_albums")[1]["albums"]
        sa = next((a for a in albums if a["id"] == smart_id), None)
        assert sa and sa["name"] == sname and "zzorg" in sa["query_json"], "智能相册保存失败"
        req("/api/smart_albums/save", "POST", {"id": smart_id, "name": sname + "_改", "query": query})
        albums = req("/api/smart_albums")[1]["albums"]
        assert any(a["id"] == smart_id and a["name"] == sname + "_改" for a in albums), "智能相册重命名失败"
        req("/api/smart_albums/delete", "POST", {"id": smart_id})
        albums = req("/api/smart_albums")[1]["albums"]
        assert all(a["id"] != smart_id for a in albums), "智能相册删除失败"
        smart_id = 0
        print("[OK] 智能相册 新增/重命名/删除")

        # ---- 5. 队列只读与模型健康检查（ComfyUI 未启动时也必须优雅返回） ----
        q = req("/api/refine/queue_detail")[1]
        assert isinstance(q.get("online"), bool) and isinstance(q.get("running"), list) and isinstance(q.get("pending"), list), q
        h = req("/api/health/models")[1]
        assert isinstance(h.get("online"), bool) and isinstance(h.get("models"), list) and isinstance(h.get("loras"), list), h
        if not h["online"]:
            assert h.get("error"), "离线时应给出错误提示"
        print(f"[OK] 队列只读 online={q['online']}，模型健康检查 online={h['online']}")

        # ---- 5.0 ComfyUI 本机服务控制台：只读状态、非法启动路径 400；测试绝不强制结束外部进程 ----
        svc = req("/api/comfy/service")[1]
        assert isinstance(svc.get("online"), bool), svc
        assert svc.get("service", {}).get("manageable") is True, svc
        bad_dir = os.path.join(tmp_dir, "__no_comfy_dir__")
        code, _ = req("/api/comfy/config", "POST", {"dir": bad_dir, "python": "python", "args": ""}, expect_ok=False)
        assert code == 400, "不存在的 ComfyUI 目录应返回 400"
        code, _ = req("/api/comfy/start", "POST", {"dir": bad_dir, "python": "python", "args": ""}, expect_ok=False)
        assert code == 400, "非法配置不应启动 ComfyUI"
        stop_res = req("/api/comfy/stop", "POST", {"force": False})[1]
        if stop_res.get("requires_confirm"):
            assert stop_res.get("pid") and stop_res.get("process_name"), stop_res
        else:
            assert stop_res.get("stopped") is True, stop_res
        print("[OK] ComfyUI 服务控制台状态、启动校验与外部进程二次确认协议")

        # ---- 5.0.1 一键导入探测：只读、候选数组结构合法、每个候选都指向含 main.py 的目录 ----
        det = req("/api/comfy/detect")[1]
        assert isinstance(det.get("candidates"), list), det
        assert isinstance(det.get("truncated"), bool), det
        assert det.get("origin"), det
        for c in det["candidates"]:
            assert c.get("dir") and os.path.isfile(os.path.join(c["dir"], "main.py")), c
            assert os.path.isfile(os.path.join(c["dir"], "nodes.py")), f"候选必须像 ComfyUI（含 nodes.py）: {c}"
            assert os.path.isdir(os.path.join(c["dir"], "comfy")) or os.path.isdir(os.path.join(c["dir"], "comfy_extras")), f"候选必须像 ComfyUI（含 comfy/ 或 comfy_extras/）: {c}"
            assert c.get("source") in {"running", "env", "sibling", "scan"}, c
            assert isinstance(c.get("valid"), bool), c
        svc_after = req("/api/comfy/service")[1]
        assert svc_after.get("service", {}).get("config", {}).get("dir") == svc.get("service", {}).get("config", {}).get("dir"), "探测不应写入配置"
        print(f"[OK] 一键导入探测：候选 {len(det['candidates'])} 个，扫描目录 {det.get('scanned_dirs')}，截断={det['truncated']}")

        # ---- 5.0.2 离线时界面只拿到结论与错误码，底层异常文本不直接进 error ----
        if not q["online"]:
            assert q.get("error_code") == "unreachable", q
            assert "积极拒绝" not in (q.get("error") or ""), q
        if not svc["online"]:
            assert svc.get("error_code") == "unreachable", svc
            assert "积极拒绝" not in (svc.get("error") or ""), svc
        print("[OK] 离线状态只回结论与错误码，不回底层异常原文")

        # ---- 5.1 使用统计：最近 14 个自然日补零；移入回收站的历史 meta 不计入状态分布 ----
        def pending_stat_count() -> int:
            data = req("/api/analytics")[1]
            daily = data.get("daily") or []
            assert len(daily) == 14, f"日期趋势应补齐 14 天: {daily}"
            dates = [x["date"] for x in daily]
            assert dates == sorted(dates), f"日期趋势应升序: {dates}"
            return next((int(x["count"]) for x in data.get("status_dist", []) if x.get("id") == 3), 0)

        probe_path = var_a
        base_pending = pending_stat_count()
        req("/api/asset_meta", "POST", {"paths": [probe_path], "status": 3})
        assert pending_stat_count() == base_pending + 1, "标记待精修后统计未增加"
        req("/move_files", "POST", {"file_paths": [probe_path], "dest": RECYCLE_DIR, "create_dest_folder": True, "continue_on_error": True})
        # 源文件移走后，通用清理只按仍存在的源路径推导回收站文件名；这里显式登记，避免遗留回收站数据影响后续 UI 用例。
        recycle_expected.append(os.path.join(RECYCLE_DIR, os.path.basename(probe_path)))
        deadline = time.time() + 5
        while time.time() < deadline and pending_stat_count() != base_pending:
            time.sleep(0.25)
        assert pending_stat_count() == base_pending, "移入回收站后遗留 asset_meta 仍被统计"
        print("[OK] 使用统计 14 天趋势与当前图库状态口径")

        # ---- 6. 批量细化护栏：空列表 / 超量 400，未上线时逐张失败但不崩 ----
        assert req("/api/refine/batch_queue", "POST", {"paths": [], "mode": "upscale"}, expect_ok=False)[0] == 400
        assert req("/api/refine/batch_queue", "POST", {"paths": [f"C:\\x{i}.png" for i in range(51)], "mode": "upscale"}, expect_ok=False)[0] == 400
        missing = os.path.join(tmp_dir, "zzorg_missing_never_exists.png")
        b = req("/api/refine/batch_queue", "POST", {"paths": [missing], "mode": "upscale", "params": {"scale": 2}})[1]
        assert b["total"] == 1 and b["queued"] == 0 and b["failed"] == 1 and b["items"][0]["ok"] is False and b["items"][0]["error"], b
        print("[OK] 批量细化护栏: 空/超量 400，缺失文件逐张记录失败")

        # ---- 7. 配方导出 DTO 字段（params_json/loras_json）导入兼容 ----
        rtitle = f"导入兼容_{tag}"
        req("/api/recipes/create", "POST", {"title": rtitle, "positive": "a {{主题}}, film", "negative": "blur", "params": {"steps": 12, "cfg": 5.5}, "loras": [{"name": "x.safetensors", "weight": 0.7}], "favorite": False, "note": ""})
        list_res = req("/api/recipes", params={"keyword": rtitle})[1]["recipes"]
        rid = list_res[0]["id"]
        dto = list_res[0]
        payload = json.dumps({"recipes": [dto]}, ensure_ascii=False)
        imp = req("/api/recipes/import", "POST", {"json_text": payload})[1]
        assert imp["imported"] == 1, f"导出格式回导失败（params_json/loras_json 兼容）: {imp}"
        dup_list = req("/api/recipes", params={"keyword": rtitle})[1]["recipes"]
        assert len(dup_list) >= 2, "回导后应有 2 条同名配方"
        imported = next(r for r in dup_list if r["id"] != rid)
        assert json.loads(imported["params_json"]).get("steps") == 12, f"回导参数丢失: {imported['params_json']}"
        assert json.loads(imported["loras_json"])[0].get("name") == "x.safetensors", f"回导 LoRA 丢失: {imported['loras_json']}"
        req("/api/recipes/delete", "POST", {"id": rid})
        req("/api/recipes/delete", "POST", {"id": imported["id"]})
        print("[OK] 配方导出 JSON 回导兼容（参数与 LoRA 不丢失）")
    finally:
        if preset_id:
            try: req("/api/refine/presets/delete", "POST", {"id": preset_id}, expect_ok=False)
            except Exception: pass
        if smart_id:
            try: req("/api/smart_albums/delete", "POST", {"id": smart_id}, expect_ok=False)
            except Exception: pass
        if created_files:
            for p in created_files:
                if os.path.isfile(p):
                    recycle_expected.append(os.path.join(RECYCLE_DIR, os.path.basename(p)))
            cleanup_paths(created_files, recycle_expected)
        try: req("/api/settings/bound_dirs", "POST", {"path": tmp_dir, "op": "remove"}, expect_ok=False)
        except Exception: pass
        time.sleep(0.6)
        shutil.rmtree(tmp_dir, ignore_errors=True)
        print("[cleanup] 临时目录与测试图片已清理")


if __name__ == "__main__":
    main()