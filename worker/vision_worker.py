#!/usr/bin/env python3
"""
Pocket Cloud Android On-Device AI Vision & Photo Gen Worker
Runs on port 3710 under Termux runit with thermal + RAM guardrails and idle unload.
"""

import base64
import hashlib
import http.server
import io
import json
import os
import resource
import shutil
import socketserver
import subprocess
import tempfile
import threading
import time
import urllib.request

import numpy as np
from PIL import Image, ImageDraw, ImageFont

PORT = int(os.environ.get("PORT", "3710"))
NODE_ID = os.environ.get("NODE_ID") or os.uname().nodename
MODELS_DIR = os.path.expanduser(os.environ.get("MODELS_DIR", "~/models/vision"))
SD_CPP_DIR = os.path.expanduser(os.environ.get("SD_CPP_DIR", "~/apps/stable-diffusion.cpp"))
BRIDGE_URL = os.environ.get("CLUSTER_BRIDGE_URL", "http://127.0.0.1:8765").rstrip("/")
CLUSTER_TOKEN = os.environ.get("CLUSTER_TOKEN", "").strip()

CONSERVATIVE_MEM = os.environ.get("VISION_CONSERVATIVE_MEM", "0") == "1"
MAX_TEMP_C = float(os.environ.get("MAX_TEMP_C", "44.0"))
MIN_LIGHT_MEM_MB = int(os.environ.get("MIN_LIGHT_MEM_MB", "550" if CONSERVATIVE_MEM else "320"))
MIN_HEAVY_MEM_MB = int(os.environ.get("MIN_HEAVY_MEM_MB", "1100" if CONSERVATIVE_MEM else "650"))
MIN_SD_MEM_MB = int(os.environ.get("MIN_SD_MEM_MB", "1900" if CONSERVATIVE_MEM else "1500"))
IDLE_UNLOAD_SEC = int(os.environ.get("IDLE_UNLOAD_SEC", "300"))

COCO_CLASSES = [
    "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat",
    "traffic light", "fire hydrant", "stop sign", "parking meter", "bench", "bird", "cat", "dog",
    "horse", "sheep", "cow", "elephant", "bear", "zebra", "giraffe", "backpack", "umbrella",
    "handbag", "tie", "suitcase", "frisbee", "skis", "snowboard", "sports ball", "kite",
    "baseball bat", "baseball glove", "skateboard", "surfboard", "tennis racket", "bottle",
    "wine glass", "cup", "fork", "knife", "spoon", "bowl", "banana", "apple", "sandwich",
    "orange", "broccoli", "carrot", "hot dog", "pizza", "donut", "cake", "chair", "couch",
    "potted plant", "bed", "dining table", "toilet", "tv", "laptop", "mouse", "remote",
    "keyboard", "cell phone", "microwave", "oven", "toaster", "sink", "refrigerator", "book",
    "clock", "vase", "scissors", "teddy bear", "hair drier", "toothbrush",
]

PALETTE = [
    (34, 211, 238), (16, 185, 129), (245, 158, 11), (244, 63, 94),
    (168, 85, 247), (59, 130, 246), (234, 179, 8), (236, 72, 153),
]

# Compact 8-stop Inferno colormap interpolated to 256 RGB entries
_INFERNO_ANCHORS = np.array([
    [0, 0, 4],
    [40, 11, 84],
    [101, 21, 110],
    [159, 42, 99],
    [212, 72, 66],
    [245, 125, 21],
    [250, 193, 39],
    [252, 255, 164],
], dtype=np.float32)
_INFERNO_LUT = np.stack([
    np.interp(np.linspace(0, 7, 256), np.arange(8), _INFERNO_ANCHORS[:, c])
    for c in range(3)
], axis=1).astype(np.uint8)


def _load_cluster_token():
    if CLUSTER_TOKEN:
        return CLUSTER_TOKEN
    for candidate in ("~/.cluster/node.env", "~/.cluster/agent.env"):
        env_file = os.path.expanduser(candidate)
        try:
            with open(env_file, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line.startswith("export "):
                        line = line[7:].strip()
                    if line.startswith("CLUSTER_TOKEN="):
                        return line.split("=", 1)[1].strip().strip('"').strip("'")
        except OSError:
            pass
    return ""


TOKEN = _load_cluster_token()


def get_meminfo():
    total_kb, avail_kb = 0, 0
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("MemTotal:"):
                    total_kb = int(line.split()[1])
                elif line.startswith("MemAvailable:"):
                    avail_kb = int(line.split()[1])
    except OSError:
        pass
    return total_kb // 1024, avail_kb // 1024


def get_soc():
    for prop in ("ro.soc.model", "ro.board.platform", "ro.hardware.chipname"):
        try:
            r = subprocess.run(["getprop", prop], capture_output=True, text=True, timeout=1.5)
            val = r.stdout.strip()
            if val:
                return val
        except Exception:
            pass
    return os.uname().machine


def get_bridge_telemetry():
    try:
        req = urllib.request.Request(f"{BRIDGE_URL}/info")
        if TOKEN:
            req.add_header("X-Cluster-Token", TOKEN)
        with urllib.request.urlopen(req, timeout=1.5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            batt = data.get("battery") or {}
            return {
                "tempC": batt.get("temperatureC"),
                "batteryLevel": batt.get("level"),
                "plugged": batt.get("plugged"),
                "thermalStatus": data.get("thermalStatus"),
            }
    except Exception:
        return {}


def find_bin(candidates):
    for p in candidates:
        full = os.path.expanduser(p)
        if os.path.isfile(full) and os.access(full, os.X_OK):
            return full
        w = shutil.which(p)
        if w:
            return w
    return None


LLAMA_CLI_BIN = find_bin(["llama-cli", "/data/data/com.termux/files/usr/bin/llama-cli"])
LLAMA_MTMD_BIN = find_bin(["llama-mtmd-cli", "/data/data/com.termux/files/usr/bin/llama-mtmd-cli"])
SD_BIN = find_bin([
    os.path.join(SD_CPP_DIR, "build", "bin", "sd-cli"),
    os.path.join(SD_CPP_DIR, "build", "bin", "sd"),
    "sd-cli",
    "sd",
])


def detect_vulkan():
    if LLAMA_MTMD_BIN:
        try:
            r = subprocess.run([LLAMA_MTMD_BIN, "--list-devices"], capture_output=True, text=True, timeout=5)
            out = (r.stdout or "") + "\n" + (r.stderr or "")
            for line in out.splitlines():
                if "Vulkan" in line:
                    return True, line.strip()
        except Exception:
            pass
    if shutil.which("vulkaninfo"):
        try:
            r = subprocess.run(["vulkaninfo", "--summary"], capture_output=True, text=True, timeout=5)
            if r.returncode == 0 and "GPU0" in r.stdout:
                return True, "Vulkan GPU0"
        except Exception:
            pass
    return False, None


VULKAN_AVAILABLE, VULKAN_DEVICE = detect_vulkan()
SOC_NAME = get_soc()
CPU_CORES = os.cpu_count() or 8


class ModelManager:
    def __init__(self):
        self.lock = threading.Lock()
        self.sessions = {}
        self.last_used = {}
        self.sam_cache = None  # (sha256, w, h, scale, emb)
        self.ort_providers = None
        self.stats = {
            "detect": 0, "segment": 0, "depth": 0, "vlm": 0, "generate": 0, "benchmark": 0,
        }
        self._busy_task = None
        threading.Thread(target=self._idle_reaper, daemon=True).start()

    def _idle_reaper(self):
        while True:
            time.sleep(30)
            now = time.time()
            with self.lock:
                stale = [k for k, ts in self.last_used.items() if now - ts > IDLE_UNLOAD_SEC]
                for k in stale:
                    self.sessions.pop(k, None)
                    self.last_used.pop(k, None)
                    if k == "sam_enc":
                        self.sam_cache = None

    def model_paths(self):
        return {
            "yolo": os.path.join(MODELS_DIR, "yolo11n.onnx"),
            "sam_enc": os.path.join(MODELS_DIR, "mobile_sam_image_encoder.onnx"),
            "sam_dec": os.path.join(MODELS_DIR, "sam_mask_decoder_single.onnx"),
            "depth": os.path.join(MODELS_DIR, "depth_anything_v2_small.onnx"),
            "vlm_model": os.path.join(MODELS_DIR, "SmolVLM-500M-Instruct-Q8_0.gguf"),
            "vlm_mmproj": os.path.join(MODELS_DIR, "mmproj-SmolVLM-500M-Instruct-Q8_0.gguf"),
            "sd_model": os.path.join(MODELS_DIR, "sd_turbo_q4_0.gguf"),
        }

    def available_models(self):
        p = self.model_paths()
        def ok(path):
            return os.path.isfile(path) and os.path.getsize(path) > 1024
        return {
            "yolo": ok(p["yolo"]),
            "sam": ok(p["sam_enc"]) and ok(p["sam_dec"]),
            "depth": ok(p["depth"]),
            "vlm": bool(LLAMA_CLI_BIN or LLAMA_MTMD_BIN) and ok(p["vlm_model"]) and ok(p["vlm_mmproj"]),
            "sd": bool(SD_BIN) and ok(p["sd_model"]),
        }

    def get_ort_session(self, key, path, try_nnapi=False):
        if key in self.sessions:
            self.last_used[key] = time.time()
            return self.sessions[key]
        import onnxruntime as ort
        if self.ort_providers is None:
            self.ort_providers = ort.get_available_providers()
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = min(4, CPU_CORES)
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        providers = []
        if try_nnapi and "NnapiExecutionProvider" in self.ort_providers:
            providers.append("NnapiExecutionProvider")
        if "XnnpackExecutionProvider" in self.ort_providers:
            providers.append("XnnpackExecutionProvider")
        providers.append("CPUExecutionProvider")
        try:
            sess = ort.InferenceSession(path, sess_options=opts, providers=providers)
        except Exception:
            sess = ort.InferenceSession(path, sess_options=opts, providers=["CPUExecutionProvider"])
        self.sessions[key] = sess
        self.last_used[key] = time.time()
        return sess

    def check_guardrails(self, tier="light"):
        _, avail_mb = get_meminfo()
        bridge = get_bridge_telemetry()
        temp_c = bridge.get("tempC")
        if isinstance(temp_c, (int, float)) and temp_c >= MAX_TEMP_C and tier in ("heavy", "sd"):
            return f"Thermal guardrail triggered: battery temperature {temp_c}C >= {MAX_TEMP_C}C"
        req_mb = MIN_SD_MEM_MB if tier == "sd" else MIN_HEAVY_MEM_MB if tier == "heavy" else MIN_LIGHT_MEM_MB
        if avail_mb and avail_mb < req_mb:
            return f"Memory guardrail triggered: {avail_mb}MB free < {req_mb}MB required ({tier})"
        return None


MGR = ModelManager()


def decode_image_b64(b64_str):
    if "," in b64_str and b64_str.lstrip().startswith("data:"):
        b64_str = b64_str.split(",", 1)[1]
    raw = base64.b64decode(b64_str)
    img = Image.open(io.BytesIO(raw)).convert("RGB")
    return img, raw


def encode_png_b64(img):
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def nms_boxes(boxes, scores, iou_thresh):
    if len(boxes) == 0:
        return []
    x1, y1, x2, y2 = boxes[:, 0], boxes[:, 1], boxes[:, 2], boxes[:, 3]
    areas = np.maximum(0.0, x2 - x1) * np.maximum(0.0, y2 - y1)
    order = scores.argsort()[::-1]
    keep = []
    while order.size > 0:
        i = int(order[0])
        keep.append(i)
        if order.size == 1:
            break
        xx1 = np.maximum(x1[i], x1[order[1:]])
        yy1 = np.maximum(y1[i], y1[order[1:]])
        xx2 = np.minimum(x2[i], x2[order[1:]])
        yy2 = np.minimum(y2[i], y2[order[1:]])
        inter = np.maximum(0.0, xx2 - xx1) * np.maximum(0.0, yy2 - yy1)
        union = areas[i] + areas[order[1:]] - inter
        iou = np.where(union > 0, inter / union, 0.0)
        order = order[1:][iou <= iou_thresh]
    return keep


def run_yolo(img, conf_thresh=0.35, iou_thresh=0.45, draw_overlay=True):
    paths = MGR.model_paths()
    if not MGR.available_models()["yolo"]:
        raise RuntimeError("YOLO11n model is not installed on this node")
    t0 = time.perf_counter()
    orig_w, orig_h = img.size
    size = 640
    scale = min(size / orig_w, size / orig_h)
    nw, nh = max(1, int(round(orig_w * scale))), max(1, int(round(orig_h * scale)))
    resized = img.resize((nw, nh), Image.BILINEAR)
    canvas = Image.new("RGB", (size, size), (114, 114, 114))
    pad_x = (size - nw) // 2
    pad_y = (size - nh) // 2
    canvas.paste(resized, (pad_x, pad_y))

    arr = np.asarray(canvas, dtype=np.float32) / 255.0
    inp = np.transpose(arr, (2, 0, 1))[None, ...]

    sess = MGR.get_ort_session("yolo", paths["yolo"], try_nnapi=False)
    input_name = sess.get_inputs()[0].name
    out = sess.run(None, {input_name: inp})[0]
    preds = out[0].T  # (8400, 84)
    class_scores = preds[:, 4:]
    cls_ids = np.argmax(class_scores, axis=1)
    confs = class_scores[np.arange(preds.shape[0]), cls_ids]
    mask = confs >= conf_thresh

    detections = []
    if np.any(mask):
        f_preds = preds[mask]
        f_cls = cls_ids[mask]
        f_confs = confs[mask]
        cx, cy, w, h = f_preds[:, 0], f_preds[:, 1], f_preds[:, 2], f_preds[:, 3]
        x1 = (cx - w / 2.0 - pad_x) / scale
        y1 = (cy - h / 2.0 - pad_y) / scale
        x2 = (cx + w / 2.0 - pad_x) / scale
        y2 = (cy + h / 2.0 - pad_y) / scale
        boxes = np.stack([
            np.clip(x1, 0, orig_w),
            np.clip(y1, 0, orig_h),
            np.clip(x2, 0, orig_w),
            np.clip(y2, 0, orig_h),
        ], axis=1)
        for cid in np.unique(f_cls):
            c_idx = np.where(f_cls == cid)[0]
            kept = nms_boxes(boxes[c_idx], f_confs[c_idx], iou_thresh)
            for k in kept:
                idx = c_idx[k]
                label = COCO_CLASSES[int(cid)] if int(cid) < len(COCO_CLASSES) else f"class_{int(cid)}"
                detections.append({
                    "classId": int(cid),
                    "label": label,
                    "score": round(float(f_confs[idx]), 4),
                    "box": [round(float(v), 1) for v in boxes[idx].tolist()],
                })
    detections.sort(key=lambda d: d["score"], reverse=True)
    latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)

    overlay_b64 = None
    if draw_overlay:
        vis = img.copy()
        draw = ImageDraw.Draw(vis)
        font = ImageFont.load_default()
        for det in detections:
            bx1, by1, bx2, by2 = det["box"]
            color = PALETTE[det["classId"] % len(PALETTE)]
            draw.rectangle([bx1, by1, bx2, by2], outline=color, width=3)
            tag = f"{det['label']} {int(det['score'] * 100)}%"
            tw = len(tag) * 6 + 10
            ty1 = max(0, by1 - 18)
            draw.rectangle([bx1, ty1, bx1 + tw, ty1 + 18], fill=color)
            draw.text((bx1 + 4, ty1 + 3), tag, fill=(10, 15, 24), font=font)
        overlay_b64 = encode_png_b64(vis)

    return {
        "ok": True,
        "nodeId": NODE_ID,
        "model": "yolo11n.onnx",
        "backend": sess.get_providers()[0],
        "latencyMs": latency_ms,
        "width": orig_w,
        "height": orig_h,
        "detections": detections,
        "overlayBase64": overlay_b64,
    }


def run_segment(img, raw_bytes, points=None, box=None, auto_center=False):
    paths = MGR.model_paths()
    if not MGR.available_models()["sam"]:
        raise RuntimeError("MobileSAM is not installed on this node")
    orig_w, orig_h = img.size
    img_hash = hashlib.sha256(raw_bytes).hexdigest()

    t_enc_start = time.perf_counter()
    encode_cached = False
    if MGR.sam_cache and MGR.sam_cache[0] == img_hash:
        _, _, _, sam_scale, embeddings = MGR.sam_cache
        encode_cached = True
        encode_ms = 0.0
    else:
        sam_scale = 1024.0 / max(orig_w, orig_h)
        rw = max(1, int(round(orig_w * sam_scale)))
        rh = max(1, int(round(orig_h * sam_scale)))
        resized = img.resize((rw, rh), Image.BILINEAR)
        arr = np.asarray(resized, dtype=np.float32)
        enc_sess = MGR.get_ort_session("sam_enc", paths["sam_enc"], try_nnapi=False)
        enc_in = enc_sess.get_inputs()[0].name
        embeddings = enc_sess.run(None, {enc_in: arr})[0]
        MGR.sam_cache = (img_hash, orig_w, orig_h, sam_scale, embeddings)
        encode_ms = round((time.perf_counter() - t_enc_start) * 1000.0, 1)

    pts_list = []
    lbl_list = []
    if box and len(box) == 4:
        pts_list.append([float(box[0]) * sam_scale, float(box[1]) * sam_scale])
        lbl_list.append(2.0)
        pts_list.append([float(box[2]) * sam_scale, float(box[3]) * sam_scale])
        lbl_list.append(3.0)
    if points:
        for pt in points:
            if len(pt) >= 2:
                pts_list.append([float(pt[0]) * sam_scale, float(pt[1]) * sam_scale])
                lbl_list.append(float(pt[2]) if len(pt) >= 3 else 1.0)
    if not pts_list or auto_center:
        if not pts_list:
            pts_list.append([orig_w * 0.5 * sam_scale, orig_h * 0.5 * sam_scale])
            lbl_list.append(1.0)

    t_dec_start = time.perf_counter()
    dec_sess = MGR.get_ort_session("sam_dec", paths["sam_dec"], try_nnapi=False)
    masks, iou_preds, _ = dec_sess.run(
        None,
        {
            "image_embeddings": embeddings,
            "point_coords": np.array([pts_list], dtype=np.float32),
            "point_labels": np.array([lbl_list], dtype=np.float32),
            "mask_input": np.zeros((1, 1, 256, 256), dtype=np.float32),
            "has_mask_input": np.array([0.0], dtype=np.float32),
            "orig_im_size": np.array([float(orig_h), float(orig_w)], dtype=np.float32),
        },
    )
    decode_ms = round((time.perf_counter() - t_dec_start) * 1000.0, 1)

    mask_bool = masks[0, 0] > 0.0
    iou_val = round(float(iou_preds[0, 0]), 4)
    area_pct = round(float(mask_bool.mean() * 100.0), 2)

    orig_rgb = np.asarray(img, dtype=np.uint8)
    # Build translucent cyan overlay + edge outline
    overlay_arr = orig_rgb.copy()
    tint = np.array([34, 211, 238], dtype=np.float32)
    overlay_arr[mask_bool] = np.clip(
        orig_rgb[mask_bool].astype(np.float32) * 0.48 + tint * 0.52, 0, 255
    ).astype(np.uint8)
    edges = (
        mask_bool
        & (
            ~np.roll(mask_bool, 1, axis=0)
            | ~np.roll(mask_bool, -1, axis=0)
            | ~np.roll(mask_bool, 1, axis=1)
            | ~np.roll(mask_bool, -1, axis=1)
        )
    )
    overlay_arr[edges] = np.array([103, 232, 249], dtype=np.uint8)
    overlay_img = Image.fromarray(overlay_arr, mode="RGB")
    draw = ImageDraw.Draw(overlay_img)
    if points:
        for pt in points:
            if len(pt) >= 2:
                px, py = float(pt[0]), float(pt[1])
                pos = (len(pt) < 3 or int(pt[2]) == 1)
                c = (16, 185, 129) if pos else (244, 63, 94)
                draw.ellipse([px - 6, py - 6, px + 6, py + 6], fill=c, outline=(255, 255, 255), width=2)

    alpha = np.where(mask_bool, 255, 0).astype(np.uint8)
    cutout_rgba = np.dstack([orig_rgb, alpha])
    cutout_img = Image.fromarray(cutout_rgba, mode="RGBA")

    return {
        "ok": True,
        "nodeId": NODE_ID,
        "model": "MobileSAM",
        "backend": dec_sess.get_providers()[0],
        "encodeCached": encode_cached,
        "encodeMs": encode_ms,
        "decodeMs": decode_ms,
        "latencyMs": round(encode_ms + decode_ms, 1),
        "iou": iou_val,
        "maskAreaPct": area_pct,
        "width": orig_w,
        "height": orig_h,
        "overlayBase64": encode_png_b64(overlay_img),
        "cutoutBase64": encode_png_b64(cutout_img),
    }


def run_depth(img, max_size=518):
    paths = MGR.model_paths()
    if not MGR.available_models()["depth"]:
        raise RuntimeError("Depth Anything V2 is not installed on this node")
    t0 = time.perf_counter()
    orig_w, orig_h = img.size
    max_size = max(140, min(int(max_size), 518))
    scale = min(max_size / orig_w, max_size / orig_h)
    tw = max(14, int(round(orig_w * scale / 14.0)) * 14)
    th = max(14, int(round(orig_h * scale / 14.0)) * 14)

    resized = img.resize((tw, th), Image.BICUBIC)
    arr = np.asarray(resized, dtype=np.float32) / 255.0
    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
    arr = (arr - mean) / std
    inp = np.transpose(arr, (2, 0, 1))[None, ...]

    sess = MGR.get_ort_session("depth", paths["depth"], try_nnapi=False)
    in_name = sess.get_inputs()[0].name
    depth = sess.run(None, {in_name: inp})[0][0]  # (H, W)
    d_min, d_max = float(depth.min()), float(depth.max())
    norm = (depth - d_min) / max(1e-6, d_max - d_min)
    idx = np.clip((norm * 255.0).astype(np.uint8), 0, 255)
    rgb = _INFERNO_LUT[idx]
    depth_img = Image.fromarray(rgb, mode="RGB").resize((orig_w, orig_h), Image.BILINEAR)
    latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)

    return {
        "ok": True,
        "nodeId": NODE_ID,
        "model": "Depth-Anything-V2-Small",
        "backend": sess.get_providers()[0],
        "latencyMs": latency_ms,
        "inputSize": [tw, th],
        "minDepth": round(d_min, 3),
        "maxDepth": round(d_max, 3),
        "width": orig_w,
        "height": orig_h,
        "depthPngBase64": encode_png_b64(depth_img),
    }


def _clean_vlm_output(raw_text, prompt):
    text = raw_text or ""
    marker = f"> {prompt}"
    if marker in text:
        text = text.split(marker, 1)[1]
    elif "Loaded media from" in text:
        text = text.split("Loaded media from", 1)[1]
        lines = text.splitlines()[1:]
        text = "\n".join(lines)
    for stop_tok in ("\n[ Prompt:", "\nExiting..."):
        if stop_tok in text:
            text = text.split(stop_tok, 1)[0]
    cleaned_lines = [ln for ln in text.splitlines() if not ln.strip().startswith("[ Prompt:")]
    return "\n".join(cleaned_lines).strip()


def run_vlm(img, prompt="Describe this image concisely and note any people or objects.", max_tokens=160):
    paths = MGR.model_paths()
    if not MGR.available_models()["vlm"]:
        raise RuntimeError("SmolVLM / llama-cli is not installed on this node")
    max_tokens = max(16, min(int(max_tokens), 512))
    # Resize to <=512px longest side so vision encoder runs in ~5-8s cleanly
    w, h = img.size
    if max(w, h) > 512:
        sc = 512.0 / max(w, h)
        img = img.resize((max(1, int(round(w * sc))), max(1, int(round(h * sc)))), Image.BILINEAR)

    tmp = tempfile.NamedTemporaryFile(suffix=".jpg", delete=False)
    try:
        img.save(tmp.name, format="JPEG", quality=90)
        tmp.close()
        t0 = time.perf_counter()
        vlm_bin = LLAMA_CLI_BIN or LLAMA_MTMD_BIN
        threads = str(min(4, CPU_CORES))
        if LLAMA_CLI_BIN:
            cmd = [
                vlm_bin,
                "-m", paths["vlm_model"],
                "--mmproj", paths["vlm_mmproj"],
                "--image", tmp.name,
                "-p", prompt,
                "-n", str(max_tokens),
                "-c", "1536",
                "--image-max-tokens", "121",
                "-dev", "none",
                "--no-mmproj-offload",
                "--no-warmup",
                "-st",
                "-t", threads,
                "--temp", "0.2",
            ]
        else:
            cmd = [
                vlm_bin,
                "-m", paths["vlm_model"],
                "--mmproj", paths["vlm_mmproj"],
                "--image", tmp.name,
                "-p", prompt,
                "-n", str(max_tokens),
                "-c", "1536",
                "--image-max-tokens", "121",
                "-ngl", "0",
                "-t", threads,
                "--temp", "0.2",
                "--no-warmup",
            ]
        r = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=90)
        if r.returncode != 0:
            raise RuntimeError((r.stderr or r.stdout or "llama-cli failed").strip()[-600:])
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        answer = _clean_vlm_output(r.stdout, prompt)
        return {
            "ok": True,
            "nodeId": NODE_ID,
            "model": "SmolVLM-500M-Instruct-Q8_0",
            "backend": f"llama-cli ARM64 NEON ({threads}T)",
            "latencyMs": latency_ms,
            "prompt": prompt,
            "answer": answer or (r.stdout or "").strip()[-400:],
        }
    finally:
        try:
            os.unlink(tmp.name)
        except OSError:
            pass


def run_generate(prompt, negative_prompt="", width=512, height=512, steps=4, cfg_scale=1.0, seed=-1):
    paths = MGR.model_paths()
    if not MGR.available_models()["sd"]:
        raise RuntimeError("stable-diffusion.cpp / SD-Turbo is not installed on this node")
    w = max(256, min(int(width), 512))
    h = max(256, min(int(height), 512))
    w = (w // 64) * 64
    h = (h // 64) * 64
    steps = max(1, min(int(steps), 8))
    cfg = max(1.0, min(float(cfg_scale), 7.5))
    seed = int(seed)

    out_file = tempfile.NamedTemporaryFile(suffix=".png", delete=False)
    out_file.close()
    try:
        t0 = time.perf_counter()
        cmd = [
            SD_BIN,
            "-m", paths["sd_model"],
            "-p", str(prompt),
            "-W", str(w),
            "-H", str(h),
            "--steps", str(steps),
            "--cfg-scale", str(cfg),
            "-s", str(seed),
            "-t", str(min(6, CPU_CORES)),
            "--flash-attn", "off,diffusion=on",
            "--offload-to-cpu",
            "-o", out_file.name,
        ]
        if negative_prompt:
            cmd.extend(["-n", str(negative_prompt)])
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
        if r.returncode != 0 or not os.path.isfile(out_file.name) or os.path.getsize(out_file.name) < 100:
            raise RuntimeError((r.stderr or r.stdout or "sd-cli failed").strip()[-800:])
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        with open(out_file.name, "rb") as f:
            b64 = base64.b64encode(f.read()).decode("ascii")
        logs = (r.stdout or "") + "\n" + (r.stderr or "")
        backend = "Vulkan GPU" if "vulkan" in logs.lower() else ("OpenBLAS" if "openblas" in logs.lower() else "CPU")
        return {
            "ok": True,
            "nodeId": NODE_ID,
            "model": "sd_turbo_q4_0.gguf",
            "backend": backend,
            "latencyMs": latency_ms,
            "width": w,
            "height": h,
            "steps": steps,
            "seed": seed,
            "imageBase64": b64,
        }
    finally:
        try:
            os.unlink(out_file.name)
        except OSError:
            pass


def run_benchmark(include_heavy=False):
    avail = MGR.available_models()
    im = Image.new("RGB", (640, 480), (45, 65, 85))
    draw = ImageDraw.Draw(im)
    draw.rectangle([160, 120, 480, 400], fill=(200, 90, 60), outline=(255, 255, 255), width=4)
    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=90)
    raw = buf.getvalue()

    results = {}
    before_bridge = get_bridge_telemetry()
    t_all = time.perf_counter()

    if avail["yolo"]:
        # Warmup + 3 timed runs
        run_yolo(im, conf_thresh=0.35, draw_overlay=False)
        lats = [run_yolo(im, conf_thresh=0.35, draw_overlay=False)["latencyMs"] for _ in range(3)]
        avg_ms = round(sum(lats) / len(lats), 1)
        results["yolo"] = {"avgMs": avg_ms, "fps": round(1000.0 / max(1.0, avg_ms), 2), "runs": lats}

    if avail["sam"]:
        MGR.sam_cache = None
        s_res = run_segment(im, raw, points=[[320, 260, 1]])
        s_dec = run_segment(im, raw, points=[[320, 260, 1]])
        results["sam"] = {
            "encodeMs": s_res["encodeMs"],
            "cachedDecodeMs": s_dec["decodeMs"],
            "totalMs": s_res["latencyMs"],
        }

    if avail["depth"]:
        d_res = run_depth(im, max_size=518)
        results["depth"] = {"latencyMs": d_res["latencyMs"], "inputSize": d_res["inputSize"]}

    if include_heavy and avail["vlm"]:
        v_res = run_vlm(im, prompt="In 5 words, what shape and color is centered?", max_tokens=24)
        results["vlm"] = {"latencyMs": v_res["latencyMs"], "backend": v_res["backend"], "sample": v_res["answer"][:120]}

    if include_heavy and avail["sd"]:
        g_res = run_generate("red apple on wooden table", width=384, height=384, steps=2, seed=42)
        results["sd"] = {"latencyMs": g_res["latencyMs"], "backend": g_res["backend"], "size": "384x384", "steps": 2}

    after_bridge = get_bridge_telemetry()
    mem_total, mem_avail = get_meminfo()
    peak_rss_mb = round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0, 1)

    return {
        "ok": True,
        "nodeId": NODE_ID,
        "soc": SOC_NAME,
        "cores": CPU_CORES,
        "vulkanAvailable": VULKAN_AVAILABLE,
        "vulkanDevice": VULKAN_DEVICE,
        "totalMs": round((time.perf_counter() - t_all) * 1000.0, 1),
        "memTotalMB": mem_total,
        "memAvailMB": mem_avail,
        "peakRssMB": peak_rss_mb,
        "tempBeforeC": before_bridge.get("tempC"),
        "tempAfterC": after_bridge.get("tempC"),
        "benchmarks": results,
    }


class VisionHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        # Quiet normal health polls
        pass

    def _send_json(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self, max_bytes=25 * 1024 * 1024):
        cl = int(self.headers.get("Content-Length") or "0")
        if cl > max_bytes:
            raise ValueError("Payload too large")
        raw = self.rfile.read(cl) if cl > 0 else b"{}"
        return json.loads(raw.decode("utf-8") or "{}")

    def do_GET(self):
        if self.path.split("?", 1)[0] == "/health":
            mem_total, mem_avail = get_meminfo()
            bridge = get_bridge_telemetry()
            peak_rss_mb = round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0, 1)
            self._send_json(200, {
                "ok": True,
                "nodeId": NODE_ID,
                "port": PORT,
                "soc": SOC_NAME,
                "cpuCores": CPU_CORES,
                "memTotalMB": mem_total,
                "memAvailMB": mem_avail,
                "peakRssMB": peak_rss_mb,
                "tempC": bridge.get("tempC"),
                "thermalStatus": bridge.get("thermalStatus"),
                "vulkanAvailable": VULKAN_AVAILABLE,
                "vulkanDevice": VULKAN_DEVICE,
                "llamaMtmdBin": LLAMA_MTMD_BIN,
                "sdBin": SD_BIN,
                "ortProviders": MGR.ort_providers,
                "models": MGR.available_models(),
                "busy": MGR._busy_task,
                "stats": dict(MGR.stats),
            })
            return
        self._send_json(404, {"ok": False, "error": f"Not found: {self.path}"})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        try:
            body = self._read_json()
        except Exception as exc:
            self._send_json(400, {"ok": False, "error": f"Bad request: {exc}"})
            return

        tier = "sd" if path == "/generate" else ("heavy" if path in ("/vlm", "/benchmark") and body.get("includeHeavy") else "light")
        guard = MGR.check_guardrails(tier)
        if guard:
            self._send_json(503, {"ok": False, "error": guard, "nodeId": NODE_ID})
            return

        if not MGR.lock.acquire(timeout=30):
            self._send_json(503, {"ok": False, "error": f"Worker busy ({MGR._busy_task})", "nodeId": NODE_ID})
            return

        try:
            MGR._busy_task = path.lstrip("/")
            if path == "/detect":
                img, _ = decode_image_b64(body["imageBase64"])
                res = run_yolo(
                    img,
                    conf_thresh=float(body.get("confThreshold", 0.35)),
                    iou_thresh=float(body.get("iouThreshold", 0.45)),
                    draw_overlay=bool(body.get("drawOverlay", True)),
                )
                MGR.stats["detect"] += 1
                self._send_json(200, res)
            elif path == "/segment":
                img, raw = decode_image_b64(body["imageBase64"])
                res = run_segment(
                    img,
                    raw,
                    points=body.get("points"),
                    box=body.get("box"),
                    auto_center=bool(body.get("autoCenter", False)),
                )
                MGR.stats["segment"] += 1
                self._send_json(200, res)
            elif path == "/depth":
                img, _ = decode_image_b64(body["imageBase64"])
                res = run_depth(img, max_size=int(body.get("maxSize", 518)))
                MGR.stats["depth"] += 1
                self._send_json(200, res)
            elif path == "/vlm":
                img, _ = decode_image_b64(body["imageBase64"])
                res = run_vlm(
                    img,
                    prompt=str(body.get("prompt") or "Describe this image concisely and note any people or objects."),
                    max_tokens=int(body.get("maxTokens", 160)),
                )
                MGR.stats["vlm"] += 1
                self._send_json(200, res)
            elif path == "/generate":
                prompt = str(body.get("prompt") or "").strip()
                if not prompt:
                    self._send_json(400, {"ok": False, "error": "Missing prompt"})
                    return
                res = run_generate(
                    prompt=prompt,
                    negative_prompt=str(body.get("negativePrompt") or ""),
                    width=int(body.get("width", 512)),
                    height=int(body.get("height", 512)),
                    steps=int(body.get("steps", 4)),
                    cfg_scale=float(body.get("cfgScale", 1.0)),
                    seed=int(body.get("seed", -1)),
                )
                MGR.stats["generate"] += 1
                self._send_json(200, res)
            elif path == "/benchmark":
                res = run_benchmark(include_heavy=bool(body.get("includeHeavy", False)))
                MGR.stats["benchmark"] += 1
                self._send_json(200, res)
            else:
                self._send_json(404, {"ok": False, "error": f"Unknown endpoint {path}"})
        except Exception as exc:
            self._send_json(500, {"ok": False, "nodeId": NODE_ID, "error": str(exc)})
        finally:
            MGR._busy_task = None
            MGR.lock.release()


class ThreadedServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


if __name__ == "__main__":
    print(f"[vision-worker] node={NODE_ID} soc={SOC_NAME} vulkan={VULKAN_AVAILABLE} port={PORT} models={MGR.available_models()}")
    srv = ThreadedServer(("0.0.0.0", PORT), VisionHandler)
    srv.serve_forever()
