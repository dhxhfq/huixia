"""LoRA 本地管理接口回归：目录白名单、扩展名护栏、删除前确认与系统回收站删除。

测试文件位于独立临时目录；删除成功后会尝试按唯一文件名清理系统回收站中的测试项，
不触碰用户真实 LoRA 模型。
"""
from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import uuid

from PIL import Image, PngImagePlugin

from test_common import DB_PATH

BASE = None


def req(path: str, method: str = "GET", body: dict | None = None, params: dict | None = None, expect_ok: bool = True):
    url = BASE + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=60) as resp:
            raw = resp.read()
            ct = resp.headers.get("Content-Type", "")
            return resp.status, (json.loads(raw.decode("utf-8")) if "application/json" in ct else raw.decode("utf-8"))
    except urllib.error.HTTPError as e:
        text = e.read().decode("utf-8", "replace")
        if expect_ok:
            raise AssertionError(f"{method} {path} -> HTTP {e.code}: {text[:300]}")
        return e.code, text


def find_base() -> str:
    log_path = os.path.join(os.path.dirname(DB_PATH), "app.log")
    with open(log_path, encoding="utf-8", errors="replace") as f:
        log = f.read()
    for port in reversed(re.findall(r"listening on (\d+)", log)):
        base = f"http://127.0.0.1:{port}/infinite_image_browsing"
        try:
            with urllib.request.urlopen(base + "/api/version", timeout=2):
                return base
        except OSError:
            pass
    raise RuntimeError("未找到运行中的原生服务")


def set_lora_dir(lora_dir: str):
    conn = sqlite3.connect(DB_PATH)
    try:
        old = conn.execute("SELECT value FROM meta WHERE key='lora_dirs'").fetchone()
        old_value = old[0] if old else None
        conn.execute(
            "INSERT INTO meta(key, value) VALUES('lora_dirs', ?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (json.dumps([lora_dir]),),
        )
        conn.commit()
        return old_value
    finally:
        conn.close()


def restore_lora_dir(old_value: str | None):
    conn = sqlite3.connect(DB_PATH)
    try:
        if old_value is None:
            conn.execute("DELETE FROM meta WHERE key='lora_dirs'")
        else:
            conn.execute(
                "INSERT INTO meta(key, value) VALUES('lora_dirs', ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (old_value,),
            )
        conn.commit()
    finally:
        conn.close()


def db_snapshot():
    conn = sqlite3.connect(DB_PATH)
    try:
        images = conn.execute("SELECT COUNT(*) FROM images").fetchone()[0]
        tags = conn.execute("SELECT COUNT(*) FROM tags").fetchone()[0]
        image_tags = conn.execute("SELECT COUNT(*) FROM image_tags").fetchone()[0]
        lora_meta = conn.execute("SELECT COUNT(*) FROM lora_meta").fetchone()[0]
        sample_image = conn.execute("SELECT path FROM images ORDER BY path LIMIT 1").fetchone()
        return {
            "images": images,
            "tags": tags,
            "image_tags": image_tags,
            "lora_meta": lora_meta,
            "sample_image": sample_image[0] if sample_image else "",
        }
    finally:
        conn.close()


def cleanup_lora_meta(key: str):
    conn = sqlite3.connect(DB_PATH)
    try:
        conn.execute("DELETE FROM lora_meta WHERE key = ?", (key,))
        conn.commit()
    finally:
        conn.close()


def purge_test_recycle_item(file_name: str):
    """尽力从系统回收站删除本次测试文件；只按唯一文件名匹配，失败不影响接口结论。"""
    if os.name != "nt":
        return
    ps_script = f"""
$ErrorActionPreference = 'SilentlyContinue'
$shell = New-Object -ComObject Shell.Application
$bin = $shell.Namespace(10)
foreach ($item in @($bin.Items())) {{
  if ($item.Name -eq '{file_name}') {{
    Remove-Item -LiteralPath $item.Path -Force -Recurse
  }}
}}
"""
    try:
        subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_script],
            capture_output=True,
            timeout=30,
            check=False,
        )
    except Exception:
        pass


def verify_dotted_lora_tag_parsing(tag: str):
    """带版本点的 LoRA 名不能被当成扩展名截断，也不能生成幻影标签。"""
    settings = req("/global_setting")[1]
    target_dir = settings["extra_paths"][-1]["path"]
    probe = os.path.join(target_dir, f"huixia_dotted_lora_{tag}.png")
    lora_name = f"huixia_dotted_{tag}-v1.1_rank16.safetensors"
    expected = f"huixia dotted {tag} v1.1 rank16"
    truncated = f"huixia dotted {tag} v1"
    prompt = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "fixture_base.safetensors"}},
        "2": {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["1", 0], "lora_name": lora_name, "strength_model": 1.0}},
        "3": {"class_type": "CLIPTextEncode", "inputs": {"text": "huixia dotted lora probe", "clip": ["1", 0]}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {"text": "low quality", "clip": ["1", 0]}},
        "5": {"class_type": "EmptyLatentImage", "inputs": {"width": 64, "height": 64, "batch_size": 1}},
        "6": {"class_type": "KSampler", "inputs": {
            "seed": 1, "steps": 4, "cfg": 1.0, "sampler_name": "euler", "scheduler": "normal", "denoise": 1.0,
            "model": ["2", 0], "positive": ["3", 0], "negative": ["4", 0], "latent_image": ["5", 0],
        }},
    }
    meta = PngImagePlugin.PngInfo()
    meta.add_text("prompt", json.dumps(prompt, ensure_ascii=False))
    try:
        Image.new("RGB", (64, 64), (40, 80, 120)).save(probe, pnginfo=meta)
        req("/db/update_image_data", "POST", {})
        keys = {x.get("key") for x in req("/api/loras")[1].get("loras", [])}
        assert expected not in keys, "图片提到了本地不存在的权重，不应在 LoRA 库凭空生成卡片"
        conn = sqlite3.connect(DB_PATH)
        try:
            names = {
                row[0]
                for row in conn.execute(
                    "SELECT t.name FROM tags t JOIN image_tags it ON it.tag_id=t.id JOIN images i ON i.path=it.image_path "
                    "WHERE i.path=? AND t.type='lora'",
                    (probe,),
                )
            }
        finally:
            conn.close()
        assert expected in names, f"带点 LoRA 名被截断，图片缺少标签 {expected!r}: {names}"
        assert truncated not in names, f"出现截断幻影 LoRA 标签 {truncated!r}: {names}"
        print("[OK] LoRA 标签解析：带版本点名称保持完整、不产生幻影标签，也不会把图片引用当成 LoRA 卡片")
    finally:
        try:
            if os.path.exists(probe):
                os.remove(probe)
            req("/db/update_image_data", "POST", {})
        except Exception:
            pass


def verify_stacked_loras_do_not_create_extra_card(tag: str, lora_dir: str):
    """同一张图片叠加使用两个本地 LoRA：标签分别归属两个 LoRA，不额外生成组合卡片。"""
    settings = req("/global_setting")[1]
    target_dir = settings["extra_paths"][-1]["path"]
    probe = os.path.join(target_dir, f"huixia_stacked_loras_{tag}.png")
    a_file = os.path.join(lora_dir, f"huixia_stack_{tag}_a.safetensors")
    b_file = os.path.join(lora_dir, f"huixia_stack_{tag}_b.safetensors")
    with open(a_file, "wb") as f:
        f.write(b"HUIXIA_STACK_A")
    with open(b_file, "wb") as f:
        f.write(b"HUIXIA_STACK_B")
    prompt = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "fixture_base.safetensors"}},
        "2": {"class_type": "LoraLoader", "inputs": {"model": ["1", 0], "lora_name": os.path.basename(a_file), "strength_model": 0.6}},
        "3": {"class_type": "LoraLoader", "inputs": {"model": ["2", 0], "lora_name": os.path.basename(b_file), "strength_model": 0.8}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {"text": "stacked lora probe", "clip": ["1", 0]}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"text": "low quality", "clip": ["1", 0]}},
        "6": {"class_type": "EmptyLatentImage", "inputs": {"width": 64, "height": 64, "batch_size": 1}},
        "7": {"class_type": "KSampler", "inputs": {
            "seed": 1, "steps": 4, "cfg": 1.0, "sampler_name": "euler", "scheduler": "normal", "denoise": 1.0,
            "model": ["3", 0], "positive": ["4", 0], "negative": ["5", 0], "latent_image": ["6", 0],
        }},
    }
    meta = PngImagePlugin.PngInfo()
    meta.add_text("prompt", json.dumps(prompt, ensure_ascii=False))
    try:
        Image.new("RGB", (64, 64), (120, 80, 40)).save(probe, pnginfo=meta)
        req("/db/update_image_data", "POST", {})
        loras = req("/api/loras")[1].get("loras", [])
        keys = {x.get("key") for x in loras}
        a_key = f"huixia stack {tag} a"
        b_key = f"huixia stack {tag} b"
        assert a_key in keys and b_key in keys, f"本地叠加 LoRA 卡片缺失: {keys}"
        assert len(loras) == 3 and keys == {f"huixia lora {tag}", a_key, b_key}, f"LoRA 库应只按本地权重数量生成卡片，实际: {keys}"
        conn = sqlite3.connect(DB_PATH)
        try:
            names = {
                row[0]
                for row in conn.execute(
                    "SELECT t.name FROM tags t JOIN image_tags it ON it.tag_id=t.id JOIN images i ON i.path=it.image_path "
                    "WHERE i.path=? AND t.type='lora'",
                    (probe,),
                )
            }
        finally:
            conn.close()
        assert {a_key, b_key} <= names and not any(" + " in n or f"{a_key} {b_key}" in n for n in names), f"叠加关系未按单 LoRA 记录: {names}"
        print("[OK] 叠加使用两个 LoRA：图片分别记录两个 LoRA，不生成组合/额外卡片")
    finally:
        try:
            if os.path.exists(probe):
                os.remove(probe)
            req("/db/update_image_data", "POST", {})
        except Exception:
            pass


def main():
    global BASE
    BASE = find_base()
    tag = uuid.uuid4().hex[:10]
    verify_dotted_lora_tag_parsing(tag)
    tmp_dir = tempfile.mkdtemp(prefix="huixia_lora_api_")
    lora_dir = os.path.join(tmp_dir, "models", "loras")
    os.makedirs(lora_dir, exist_ok=True)
    old_lora_dirs = set_lora_dir(lora_dir)

    victim_name = f"huixia_lora_{tag}.safetensors"
    victim = os.path.join(lora_dir, victim_name)
    outside = os.path.join(tmp_dir, f"huixia_outside_{tag}.safetensors")
    bad_ext = os.path.join(lora_dir, f"huixia_note_{tag}.txt")
    missing = os.path.join(lora_dir, f"huixia_missing_{tag}.safetensors")
    fake_dir = os.path.join(lora_dir, f"huixia_fake_dir_{tag}.safetensors")
    for path in (victim, outside, bad_ext):
        with open(path, "wb") as f:
            f.write(b"HUIXIA_TEST_LORA")
    os.makedirs(fake_dir, exist_ok=True)

    lora_key = ""
    try:
        listing = req("/api/loras")[1]
        listed = next((x for x in listing.get("loras", []) if x.get("file_path") == victim), None)
        assert listed is not None, "LoRA 列表未识别测试权重"
        assert victim in (listed.get("file_paths") or []), "LoRA DTO 未返回完整文件路径列表"
        assert float(listed.get("total_size_mb") or 0) >= 0, "LoRA DTO 未返回总大小"
        lora_key = listed["key"]
        usage_before = listed.get("usage_count", 0)
        verify_stacked_loras_do_not_create_extra_card(tag, lora_dir)
        # 叠加测试图清理后，卡片仍只对应本地权重。
        listed = next((x for x in req("/api/loras")[1].get("loras", []) if x.get("file_path") == victim), None)
        assert listed is not None, "叠加测试清理后原测试权重卡片应仍存在"

        # 写入卡片备注/触发词，验证删除权重后历史卡片数据仍然存在（只删权重，不删历史记录）。
        req("/api/loras/save", "POST", {
            "key": lora_key, "alias": "测试别名保留", "trigger_words": "trigger_keep",
            "notes": "删除权重后应保留的备注", "favorite": True, "cover_path": "", "tags_text": "",
        })
        before = db_snapshot()
        assert before["images"] > 0 and before["sample_image"] and os.path.isfile(before["sample_image"]), before

        preview = req("/api/loras/delete", "POST", {"paths": [victim], "confirmed": False})[1]
        assert preview.get("requires_confirm") is True and preview.get("count") == 1, preview
        assert preview.get("scope") == "lora_weights_only" and preview.get("deletes_images") is False, preview
        assert preview["files"][0]["name"] == victim_name and preview["files"][0]["size"] == os.path.getsize(victim), preview
        assert os.path.isfile(victim), "未确认时不应删除文件"

        outside_status, outside_text = req(
            "/api/loras/delete", "POST", {"paths": [outside], "confirmed": True}, expect_ok=False
        )
        assert outside_status == 403 and "LoRA 目录" in outside_text, (outside_status, outside_text)
        assert os.path.isfile(outside), "越界文件不应被删除"

        traversal = os.path.join(lora_dir, "..", os.path.basename(outside))
        traversal_status, _ = req(
            "/api/loras/delete", "POST", {"paths": [traversal], "confirmed": True}, expect_ok=False
        )
        assert traversal_status == 403, f"目录穿越路径应被拒绝: {traversal_status}"

        ext_status, ext_text = req(
            "/api/loras/delete", "POST", {"paths": [bad_ext], "confirmed": True}, expect_ok=False
        )
        assert ext_status == 400 and ".safetensors" in ext_text, (ext_status, ext_text)
        assert os.path.isfile(bad_ext), "非权重文件不应被删除"

        dir_status, dir_text = req(
            "/api/loras/delete", "POST", {"paths": [fake_dir], "confirmed": True}, expect_ok=False
        )
        assert dir_status == 400 and "目录" in dir_text, (dir_status, dir_text)
        assert os.path.isdir(fake_dir), "目录不应被删除"

        missing_status, _ = req(
            "/api/loras/delete", "POST", {"paths": [missing], "confirmed": True}, expect_ok=False
        )
        assert missing_status == 404, f"不存在文件应返回 404: {missing_status}"

        deleted = req("/api/loras/delete", "POST", {"paths": [victim], "confirmed": True})[1]
        assert deleted.get("deleted_count") == 1 and not deleted.get("errors"), deleted
        assert deleted.get("scope") == "lora_weights_only", deleted
        assert deleted.get("images_deleted") == 0 and deleted.get("history_preserved") is True, deleted
        assert not os.path.exists(victim), "确认后权重应从原位置移走"

        # 只删权重的红线：图片文件、图片索引、标签、lora_meta 均不得变化。
        after = db_snapshot()
        for field in ("images", "tags", "image_tags", "lora_meta"):
            assert after[field] == before[field], f"删除 LoRA 权重不应改变 {field}: {before[field]} -> {after[field]}"
        assert after["sample_image"] == before["sample_image"] and os.path.isfile(after["sample_image"]), "已生成图片不应被删除"

        after_list = req("/api/loras")[1].get("loras", [])
        assert all(x.get("key") != lora_key for x in after_list), "删除权重后该 LoRA 卡片应从 LoRA 库移除"
        conn = sqlite3.connect(DB_PATH)
        try:
            kept_meta = conn.execute("SELECT alias, notes FROM lora_meta WHERE key=?", (lora_key,)).fetchone()
        finally:
            conn.close()
        assert kept_meta == ("测试别名保留", "删除权重后应保留的备注"), f"删除权重不应删除卡片备注元数据: {kept_meta}"

        # 重新放回同名权重：卡片应自动恢复，备注与用图数保留。
        with open(victim, "wb") as f:
            f.write(b"HUIXIA_TEST_LORA_RESTORED")
        restored_list = req("/api/loras")[1].get("loras", [])
        restored = next((x for x in restored_list if x.get("key") == lora_key), None)
        assert restored is not None and restored.get("local_exists") is True, "补回同名权重后卡片应恢复"
        assert restored.get("alias") == "测试别名保留" and restored.get("notes") == "删除权重后应保留的备注", restored
        assert restored.get("usage_count") == usage_before, restored

        print("[OK] LoRA 删除：列表识别、二次确认协议、目录/扩展名/缺失/目录拦截、仅删权重（系统回收站）、图片与历史记录保留、卡片按本地权重增删")
    finally:
        purge_test_recycle_item(victim_name)
        if lora_key:
            cleanup_lora_meta(lora_key)
        restore_lora_dir(old_lora_dirs)
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
