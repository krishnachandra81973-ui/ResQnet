#!/usr/bin/env python3
"""
M3: Local Subject-Consistent Cinematic Scenes Builder (Option b — 100% Offline)

Generates all 30 non-app_ui 1920x1080 24.0fps yuv420p bt709 H.264 scene clips
in work/scenes/ (S01..S12, S14, S16..S22, S24..S27, S29..S34), featuring the
exact subject from media_1796391320612_afdc96fe.jpg in QtYaN5FlaOI cinematic
2.5D multi-plane Indian realism style.

Memory & Performance Discipline:
- Runs rembg (u2netp) and MediaPipe (FaceLandmarker, PoseLandmarker) in isolated
  single-model subprocesses so peak RSS stays < 550 MB per step.
- Sets U2NET_HOME to work/models/u2net and LD_LIBRARY_PATH to work/models/mediapipe.
- Never writes to ~/.u2net or ~/.rembg.
- Pre-caches blurred depth masks, bokeh layers, recolored cutouts, and UI cards
  once at startup so 1182 frames encode fast via ffmpeg (-threads 4).
"""

from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
from pathlib import Path

import cairosvg
import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps

# ---------------------------------------------------------------------------
# Paths & Constants
# ---------------------------------------------------------------------------
BASE_DIR = Path("/home/keshavnarayan501/gardian /chaitanya/promo_video")
CHAITANYA_ROOT = Path("/home/keshavnarayan501/gardian /chaitanya")
WORK_DIR = BASE_DIR / "work"
SCENES_DIR = WORK_DIR / "scenes"
ASSETS_DIR = SCENES_DIR / "_assets"
UI_DIR = WORK_DIR / "ui_captures"
UI_RAW_DIR = UI_DIR / "raw"
MODELS_DIR = WORK_DIR / "models"
U2NET_DIR = MODELS_DIR / "u2net"
MP_DIR = MODELS_DIR / "mediapipe"
STORYBOARD_PATH = WORK_DIR / "scripts" / "storyboard.json"
SHIELD_SVG_PATH = CHAITANYA_ROOT / "public" / "icons" / "icon-192.svg"
SUBJECT_PHOTO = Path(
    "/home/keshavnarayan501/.gemini/antigravity/brain/"
    "cc74e6ad-ec68-41f0-9aa8-f25a66760d00/.user_uploaded/media_1796391320612_afdc96fe.jpg"
)
VENV_PYTHON = WORK_DIR / ".venv" / "bin" / "python"

W, H = 1920, 1080
FPS = 24.0

FONT_SERIF_BOLD = "/usr/share/fonts/truetype/noto/NotoSerifDisplay-Bold.ttf"
FONT_SANS_BOLD = "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf"
FONT_MONO_BOLD = "/usr/share/fonts/truetype/noto/NotoSansMono-Bold.ttf"


# ---------------------------------------------------------------------------
# Phase 1: Isolated Subprocess Extraction (u2netp + MediaPipe)
# ---------------------------------------------------------------------------
def _subprocess_env() -> dict[str, str]:
    env = os.environ.copy()
    env["OMP_NUM_THREADS"] = "1"
    env["OPENBLAS_NUM_THREADS"] = "1"
    env["NUMBA_NUM_THREADS"] = "1"
    env["U2NET_HOME"] = str(U2NET_DIR)
    old_ld = env.get("LD_LIBRARY_PATH", "")
    env["LD_LIBRARY_PATH"] = f"{MP_DIR}:{old_ld}" if old_ld else str(MP_DIR)
    return env


def run_isolated_u2netp(force: bool = False) -> None:
    """Extract clean LCC + edge-decontaminated cutouts in an isolated subprocess."""
    ASSETS_DIR.mkdir(parents=True, exist_ok=True)
    needed = [
        ASSETS_DIR / "subject_cutout.png",
        ASSETS_DIR / "doorway_fg.png",
        ASSETS_DIR / "outro_fg.png",
    ]
    if not force and all(p.exists() for p in needed):
        return

    code = r"""
import sys
from pathlib import Path
import cv2
import numpy as np
import rembg
from PIL import Image, ImageOps

assets = Path(sys.argv[1])
subject_path = Path(sys.argv[2])
scenes_dir = Path(sys.argv[3])

sess = rembg.new_session("u2netp")

def clean_cutout(pil_rgb: Image.Image, open_k: int = 15, dil_k: int = 11) -> np.ndarray:
    rgba = np.array(rembg.remove(pil_rgb, session=sess))
    alpha = rgba[:, :, 3].copy()
    core = (alpha > 155).astype(np.uint8)
    core_open = cv2.morphologyEx(
        core, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (open_k, open_k))
    )
    num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(core_open, connectivity=8)
    if num_labels > 1:
        best = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
        lcc = (labels == best).astype(np.uint8)
        lcc_reg = cv2.dilate(lcc, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (dil_k, dil_k)))
        alpha = np.where(lcc_reg > 0, alpha, 0).astype(np.uint8)

    rgb = rgba[:, :, :3].astype(np.float32)
    solid = (alpha > 220).astype(np.uint8)
    w_solid = cv2.GaussianBlur(solid.astype(np.float32), (11, 11), 3.0)
    rgb_bleed = cv2.GaussianBlur(rgb * solid[:, :, None], (11, 11), 3.0) / np.maximum(
        w_solid[:, :, None], 1e-4
    )
    edge = (alpha > 0) & (alpha <= 220) & (w_solid > 0.05)
    rgb_clean = rgb.copy()
    blend = np.clip(1.0 - (alpha.astype(np.float32) / 220.0), 0.0, 0.90)[:, :, None]
    rgb_clean[edge] = rgb[edge] * (1.0 - blend[edge]) + rgb_bleed[edge] * blend[edge]

    alpha_f = cv2.GaussianBlur(alpha.astype(np.float32), (5, 5), 0.9)
    alpha_u8 = np.where(
        alpha > 235, 255.0, np.clip((alpha_f - 10.0) * (255.0 / 245.0), 0, 255)
    ).astype(np.uint8)
    return np.dstack([np.clip(rgb_clean, 0, 255).astype(np.uint8), alpha_u8])

im_sub = ImageOps.exif_transpose(Image.open(subject_path)).convert("RGB")
Image.fromarray(clean_cutout(im_sub, open_k=15, dil_k=11), "RGBA").save(assets / "subject_cutout.png")

for name, cut_name in [
    ("scene_ochre_doorway.jpg", "doorway_fg.png"),
    ("scene_crimson_outro.jpg", "outro_fg.png"),
]:
    im = Image.open(scenes_dir / name).convert("RGB")
    Image.fromarray(clean_cutout(im, open_k=13, dil_k=15), "RGBA").save(assets / cut_name)

print("U2NETP_ASSETS_OK")
"""
    res = subprocess.run(
        [str(VENV_PYTHON), "-c", code, str(ASSETS_DIR), str(SUBJECT_PHOTO), str(SCENES_DIR)],
        env=_subprocess_env(),
        capture_output=True,
        text=True,
        check=True,
    )
    print(res.stdout.strip(), flush=True)


def run_isolated_mediapipe(force: bool = False) -> dict:
    """Run FaceLandmarker and PoseLandmarker in separate single-model subprocesses."""
    lm_path = ASSETS_DIR / "landmarks.json"
    if not force and lm_path.exists():
        return json.loads(lm_path.read_text(encoding="utf-8"))

    face_code = r"""
import json, sys
from pathlib import Path
import mediapipe as mp
import numpy as np
from mediapipe.tasks import python as mp_python
from mediapipe.tasks.python import vision
from PIL import Image, ImageOps

mp_dir = Path(sys.argv[1])
img_path = Path(sys.argv[2])
im = ImageOps.exif_transpose(Image.open(img_path)).convert("RGB")
w, h = im.size
mp_img = mp.Image(image_format=mp.ImageFormat.SRGB, data=np.array(im))
opts = vision.FaceLandmarkerOptions(
    base_options=mp_python.BaseOptions(model_asset_path=str(mp_dir / "face_landmarker.task")),
    num_faces=1,
)
with vision.FaceLandmarker.create_from_options(opts) as fl:
    res = fl.detect(mp_img)
lms = res.face_landmarks[0]
def pt(idx):
    return [round(float(lms[idx].x * w), 2), round(float(lms[idx].y * h), 2)]
xs = [p.x * w for p in lms]
ys = [p.y * h for p in lms]
out = {
    "image_size": [w, h],
    "face_bbox": [round(min(xs), 2), round(min(ys), 2), round(max(xs), 2), round(max(ys), 2)],
    "left_eye_outer": pt(33),
    "left_eye_inner": pt(133),
    "right_eye_inner": pt(362),
    "right_eye_outer": pt(263),
    "nose_tip": pt(1),
    "mouth_left": pt(61),
    "mouth_right": pt(291),
    "lip_top": pt(0),
    "lip_bottom": pt(17),
}
print(json.dumps(out))
"""
    pose_code = r"""
import json, sys
from pathlib import Path
import mediapipe as mp
import numpy as np
from mediapipe.tasks import python as mp_python
from mediapipe.tasks.python import vision
from PIL import Image, ImageOps

mp_dir = Path(sys.argv[1])
img_path = Path(sys.argv[2])
im = ImageOps.exif_transpose(Image.open(img_path)).convert("RGB")
w, h = im.size
mp_img = mp.Image(image_format=mp.ImageFormat.SRGB, data=np.array(im))
opts = vision.PoseLandmarkerOptions(
    base_options=mp_python.BaseOptions(model_asset_path=str(mp_dir / "pose_landmarker_lite.task")),
    num_poses=1,
)
with vision.PoseLandmarker.create_from_options(opts) as pl:
    res = pl.detect(mp_img)
lms = res.pose_landmarks[0]
def pt(idx):
    return [round(float(lms[idx].x * w), 2), round(float(lms[idx].y * h), 2)]
out = {
    "nose": pt(0),
    "left_shoulder": pt(11),
    "right_shoulder": pt(12),
    "left_elbow": pt(13),
    "right_elbow": pt(14),
    "left_wrist": pt(15),
    "right_wrist": pt(16),
}
print(json.dumps(out))
"""
    r_face = subprocess.run(
        [str(VENV_PYTHON), "-c", face_code, str(MP_DIR), str(SUBJECT_PHOTO)],
        env=_subprocess_env(),
        capture_output=True,
        text=True,
        check=True,
    )
    r_pose = subprocess.run(
        [str(VENV_PYTHON), "-c", pose_code, str(MP_DIR), str(SUBJECT_PHOTO)],
        env=_subprocess_env(),
        capture_output=True,
        text=True,
        check=True,
    )
    data = {
        "face": json.loads(r_face.stdout.strip().splitlines()[-1]),
        "pose": json.loads(r_pose.stdout.strip().splitlines()[-1]),
    }
    lm_path.write_text(json.dumps(data, indent=2), encoding="utf-8")
    print("MEDIAPIPE_LANDMARKS_OK", flush=True)
    return data


# ---------------------------------------------------------------------------
# Fast Vectorized Image Primitives & 2.5D Layer Utilities
# ---------------------------------------------------------------------------
def ease_in_out(t: float) -> float:
    t = max(0.0, min(1.0, t))
    return t * t * (3.0 - 2.0 * t)


def ease_out(t: float) -> float:
    t = max(0.0, min(1.0, t))
    return 1.0 - (1.0 - t) ** 3


def crop_16_9_aspect_locked(
    img: np.ndarray, cx: float, cy: float, crop_w: float
) -> np.ndarray:
    """Extract an exact 16:9 crop preserving 1:1 pixel aspect ratio (zero warp)."""
    ih, iw = img.shape[:2]
    cw = min(float(iw), max(64.0, float(crop_w)))
    ch = cw * (9.0 / 16.0)
    if ch > ih:
        ch = float(ih)
        cw = ch * (16.0 / 9.0)
    x1 = max(0.0, min(iw - cw, cx - cw * 0.5))
    y1 = max(0.0, min(ih - ch, cy - ch * 0.5))
    mat = np.array(
        [[W / cw, 0.0, -x1 * (W / cw)], [0.0, H / ch, -y1 * (H / ch)]],
        dtype=np.float32,
    )
    return cv2.warpAffine(
        img, mat, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT_101
    )


def scale_overlay_uniform(rgba: np.ndarray, target_h: int) -> np.ndarray:
    """Resize RGBA preserving 1:1 aspect ratio."""
    h0, w0 = rgba.shape[:2]
    scale = target_h / float(h0)
    tw = max(1, int(round(w0 * scale)))
    interp = cv2.INTER_AREA if scale < 1.0 else cv2.INTER_LINEAR
    return cv2.resize(rgba, (tw, target_h), interpolation=interp)


def alpha_blend(
    dst_rgb: np.ndarray,
    src_rgba: np.ndarray,
    x: int,
    y: int,
    opacity: float = 1.0,
) -> np.ndarray:
    """Alpha composite RGBA onto RGB canvas at (x, y) safely clipped."""
    sh, sw = src_rgba.shape[:2]
    dh, dw = dst_rgb.shape[:2]
    x1, y1 = max(0, x), max(0, y)
    x2, y2 = min(dw, x + sw), min(dh, y + sh)
    if x2 <= x1 or y2 <= y1:
        return dst_rgb
    sx1, sy1 = x1 - x, y1 - y
    sx2, sy2 = sx1 + (x2 - x1), sy1 + (y2 - y1)
    patch = src_rgba[sy1:sy2, sx1:sx2]
    a = (patch[:, :, 3:4].astype(np.float32) * (opacity / 255.0))
    roi = dst_rgb[y1:y2, x1:x2].astype(np.float32)
    out = roi * (1.0 - a) + patch[:, :, :3].astype(np.float32) * a
    dst_rgb[y1:y2, x1:x2] = out.astype(np.uint8)
    return dst_rgb


def pan_zoom_1080(
    src: np.ndarray, zoom: float, dx: float = 0.0, dy: float = 0.0
) -> np.ndarray:
    sh, sw = src.shape[:2]
    sx = (W / float(sw)) * zoom
    tx = (W - sw * sx) * 0.5 + dx
    ty = (H - sh * sx) * 0.5 + dy
    mat = np.array([[sx, 0.0, tx], [0.0, sx, ty]], dtype=np.float32)
    return cv2.warpAffine(
        src, mat, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT_101
    )


def apply_grade(rgb: np.ndarray, grade: str) -> np.ndarray:
    """QtYaN5FlaOI-matched filmic LUTs: ochre, slate, golden, rose_crimson."""
    f = rgb.astype(np.float32) * (1.0 / 255.0)
    luma = (0.2126 * f[:, :, 0] + 0.7152 * f[:, :, 1] + 0.0722 * f[:, :, 2])[:, :, None]

    if grade == "ochre":
        f = luma + 0.84 * (f - luma)
        f[:, :, 0] = f[:, :, 0] * 1.05 + 0.015
        f[:, :, 1] = f[:, :, 1] * 0.99 + 0.005
        f[:, :, 2] = f[:, :, 2] * 0.87 - 0.012
        f = (f - 0.5) * 1.08 + 0.49
    elif grade == "slate":
        f = luma + 0.62 * (f - luma)
        f[:, :, 0] = f[:, :, 0] * 0.84 - 0.018
        f[:, :, 1] = f[:, :, 1] * 0.92 - 0.008
        f[:, :, 2] = f[:, :, 2] * 1.07 + 0.025
        f = (f - 0.5) * 1.14 + 0.45
    elif grade == "golden":
        f = luma + 1.04 * (f - luma)
        f[:, :, 0] = f[:, :, 0] * 1.09 + 0.024
        f[:, :, 1] = f[:, :, 1] * 1.03 + 0.014
        f[:, :, 2] = f[:, :, 2] * 0.85 - 0.010
        f = (f - 0.5) * 1.07 + 0.51
    elif grade == "rose_crimson":
        y = np.clip(luma[:, :, 0] ** 1.08, 0.0, 1.0)
        r = np.where(y < 0.5, 0.08 + y * 1.36, 0.76 + (y - 0.5) * 0.46)
        g = np.where(y < 0.5, 0.01 + y * 0.16, 0.09 + (y - 0.5) * 0.90)
        b = np.where(y < 0.5, 0.04 + y * 0.44, 0.26 + (y - 0.5) * 0.84)
        f = np.stack([r, g, b], axis=-1) * 0.82

    return np.clip(f * 255.0, 0, 255).astype(np.uint8)


def _make_vig_lut(vig_strength: float) -> np.ndarray:
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    nx = (xx - W * 0.5) / (W * 0.5)
    ny = (yy - H * 0.5) / (H * 0.5)
    r2 = np.clip((nx * nx + ny * ny) * 0.65, 0.0, 1.4)
    return np.clip(1.0 - vig_strength * (r2 ** 1.35), 0.25, 1.0)[:, :, None]


_VIG_CACHE: dict[float, np.ndarray] = {}


def add_vignette_and_grain(
    rgb: np.ndarray, frame_idx: int, vig_strength: float = 0.38, grain_sigma: float = 2.1
) -> np.ndarray:
    key = round(vig_strength, 2)
    if key not in _VIG_CACHE:
        _VIG_CACHE[key] = _make_vig_lut(key)
    vig = _VIG_CACHE[key]
    rng = np.random.default_rng(10007 + frame_idx)
    noise = rng.normal(0.0, grain_sigma, (H // 4, W // 4, 1)).astype(np.float32)
    noise_full = cv2.resize(noise, (W, H), interpolation=cv2.INTER_NEAREST)[:, :, None]
    out = rgb.astype(np.float32) * vig + noise_full
    return np.clip(out, 0, 255).astype(np.uint8)


def add_rain_streaks(
    rgb: np.ndarray, frame_idx: int, intensity: float = 0.32, count: int = 200
) -> np.ndarray:
    rain = np.zeros((H // 2, W // 2), dtype=np.float32)
    rng = np.random.default_rng(5051 + frame_idx * 17)
    xs = rng.integers(0, W // 2, size=count)
    ys = rng.integers(0, H // 2, size=count)
    lens = rng.integers(14, 38, size=count)
    for x, y, ln in zip(xs, ys, lens):
        cv2.line(
            rain,
            (int(x), int(y)),
            (int(x - ln * 0.22), int(y + ln)),
            float(rng.uniform(0.45, 1.0)),
            1,
            cv2.LINE_AA,
        )
    rain_full = cv2.resize(rain, (W, H), interpolation=cv2.INTER_LINEAR)
    tint = np.stack([rain_full * 170.0, rain_full * 195.0, rain_full * 230.0], axis=-1) * intensity
    return np.clip(rgb.astype(np.float32) + tint, 0, 255).astype(np.uint8)


def add_dust_motes(
    rgb: np.ndarray, frame_idx: int, slow_mo: bool = False, color=(255, 225, 175)
) -> np.ndarray:
    speed = 0.45 if slow_mo else 1.0
    motes = np.zeros((H // 2, W // 2, 3), dtype=np.float32)
    rng = np.random.default_rng(7711)
    for i in range(36):
        bx = rng.uniform(0, W // 2)
        by = rng.uniform(0, H // 2)
        vx = rng.uniform(-0.4, 0.45) * speed
        vy = rng.uniform(-0.55, -0.1) * speed
        px = int((bx + frame_idx * vx + 3.0 * math.sin(frame_idx * 0.08 + i)) % (W // 2))
        py = int((by + frame_idx * vy) % (H // 2))
        cv2.circle(motes, (px, py), int(rng.choice([1, 2])), color, -1, cv2.LINE_AA)
    motes = cv2.GaussianBlur(motes, (5, 5), 1.2)
    motes_full = cv2.resize(motes, (W, H), interpolation=cv2.INTER_LINEAR)
    return np.clip(rgb.astype(np.float32) + motes_full * 0.30, 0, 255).astype(np.uint8)


def recolor_cutout_to_ambient(
    rgba: np.ndarray, mul_rgb: tuple[float, float, float], rim_color: tuple[int, int, int] | None = None
) -> np.ndarray:
    out = rgba.copy().astype(np.float32)
    out[:, :, 0] *= mul_rgb[0]
    out[:, :, 1] *= mul_rgb[1]
    out[:, :, 2] *= mul_rgb[2]
    if rim_color is not None:
        a = out[:, :, 3] * (1.0 / 255.0)
        edge = np.clip(cv2.Laplacian(a, cv2.CV_32F, ksize=3), 0.0, 1.0)
        edge = cv2.GaussianBlur(edge, (9, 9), 2.5)
        for c in range(3):
            out[:, :, c] += edge * rim_color[c] * 0.55
    return np.clip(out, 0, 255).astype(np.uint8)


def make_pink_glow_layer(gx: int, gy: int, rad: int = 240) -> np.ndarray:
    glow = np.zeros((H // 2, W // 2, 3), dtype=np.float32)
    cv2.circle(glow, (gx // 2, gy // 2), rad // 2, (244.0, 114.0, 182.0), -1, cv2.LINE_AA)
    glow = cv2.GaussianBlur(glow, (61, 61), 26.0)
    return cv2.resize(glow, (W, H), interpolation=cv2.INTER_LINEAR)


def make_bokeh_layer(count: int, color: tuple[int, int, int], seed: int) -> np.ndarray:
    rng = np.random.default_rng(seed)
    ov = np.zeros((H // 4, W // 4, 3), dtype=np.float32)
    for _ in range(count):
        bx = int(rng.uniform(0.05, 0.95) * (W // 4))
        by = int(rng.uniform(0.08, 0.68) * (H // 4))
        rad = int(rng.uniform(4, 14))
        inten = rng.uniform(0.35, 1.0)
        col = tuple(c * inten for c in color)
        cv2.circle(ov, (bx, by), rad, col, -1, cv2.LINE_AA)
    ov = cv2.GaussianBlur(ov, (15, 15), 5.0)
    return cv2.resize(ov, (W, H), interpolation=cv2.INTER_LINEAR)


def make_fg_mask(kind: str) -> np.ndarray:
    """Pre-render blurred shallow-DOF foreground occlusion mask ONCE."""
    fg = np.zeros((H // 2, W // 2, 4), dtype=np.float32)
    if kind == "doorway_pillar":
        cv2.rectangle(fg, (0, 0), (88, H // 2), (24, 28, 34, 225), -1)
        cv2.rectangle(fg, (W // 2 - 88, 0), (W // 2, H // 2), (22, 32, 42, 225), -1)
    elif kind == "grill_bars":
        for bx in [80, 220, 740, 880]:
            cv2.rectangle(fg, (bx, 0), (bx + 14, H // 2), (14, 14, 18, 220), -1)
        cv2.rectangle(fg, (0, 44), (W // 2, 56), (14, 14, 18, 195), -1)
    elif kind == "foliage":
        for cx, cy, rx, ry, ang in [
            (48, 70, 70, 24, 28),
            (90, 140, 80, 27, -18),
            (905, 95, 82, 26, -26),
            (875, 180, 65, 22, 16),
        ]:
            cv2.ellipse(fg, (cx, cy), (rx, ry), ang, 0, 360, (14, 22, 16, 200), -1)
    elif kind == "ots_shoulder":
        cv2.ellipse(fg, (890, 490), (155, 230), -12, 0, 360, (12, 10, 14, 235), -1)
    elif kind == "ots_left":
        cv2.ellipse(fg, (75, 495), (145, 235), 12, 0, 360, (14, 12, 16, 235), -1)
    fg = cv2.GaussianBlur(fg, (25, 25), 9.0)
    fg_full = cv2.resize(fg, (W, H), interpolation=cv2.INTER_LINEAR)
    return np.clip(fg_full, 0, 255).astype(np.uint8)


def apply_fg_mask(rgb: np.ndarray, mask_rgba: np.ndarray, shift_x: float) -> np.ndarray:
    sx = int(round(shift_x))
    if sx != 0:
        m = np.roll(mask_rgba, sx, axis=1)
        if sx > 0:
            m[:, :sx, 3] = 0
        else:
            m[:, sx:, 3] = 0
    else:
        m = mask_rgba
    a = m[:, :, 3:4].astype(np.float32) * (1.0 / 255.0)
    out = rgb.astype(np.float32) * (1.0 - a) + m[:, :, :3].astype(np.float32) * a
    return out.astype(np.uint8)


def draw_threat_silhouette(
    rgb: np.ndarray,
    cx: float,
    cy: float,
    scale: float,
    alpha: float = 0.88,
) -> np.ndarray:
    layer = np.zeros((H // 2, W // 2, 4), dtype=np.float32)
    hx, hy = int(cx * 0.5), int((cy - 185 * scale) * 0.5)
    head_r = max(4, int(17 * scale))
    cv2.circle(layer, (hx, hy), head_r, (12, 13, 18, 255), -1, cv2.LINE_AA)
    pts = np.array(
        [
            [hx - int(9 * scale), hy + int(12 * scale)],
            [hx + int(9 * scale), hy + int(12 * scale)],
            [hx + int(48 * scale), hy + int(34 * scale)],
            [hx + int(54 * scale), hy + int(115 * scale)],
            [hx + int(38 * scale), hy + int(215 * scale)],
            [hx - int(38 * scale), hy + int(215 * scale)],
            [hx - int(54 * scale), hy + int(115 * scale)],
            [hx - int(48 * scale), hy + int(34 * scale)],
        ],
        dtype=np.int32,
    )
    cv2.fillPoly(layer, [pts], (10, 11, 16, 255), cv2.LINE_AA)
    layer = cv2.GaussianBlur(layer, (7, 7), 2.0)
    layer_full = cv2.resize(layer, (W, H), interpolation=cv2.INTER_LINEAR)
    a = (layer_full[:, :, 3:4] / 255.0) * alpha
    out = rgb.astype(np.float32) * (1.0 - a) + layer_full[:, :, :3] * a
    return out.astype(np.uint8)


def paste_phone_frame_rgba(
    ov: Image.Image,
    screen_img: Image.Image,
    x: int,
    y: int,
    phone_w: int,
    border_col: tuple[int, int, int, int] = (244, 114, 182, 230),
) -> None:
    sw, sh = screen_img.size
    phone_h = int(round(phone_w * (sh / float(sw))))
    pad = 12
    outer_w, outer_h = phone_w + pad * 2, phone_h + pad * 2
    d = ImageDraw.Draw(ov, "RGBA")
    d.rounded_rectangle(
        (x - 6, y + 10, x + outer_w + 10, y + outer_h + 18),
        radius=38,
        fill=(10, 4, 12, 145),
    )
    d.rounded_rectangle(
        (x, y, x + outer_w, y + outer_h),
        radius=34,
        fill=(22, 10, 20, 255),
        outline=border_col,
        width=3,
    )
    scr_resized = screen_img.resize((phone_w, phone_h), Image.Resampling.LANCZOS).convert("RGBA")
    mask = Image.new("L", (phone_w, phone_h), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, phone_w, phone_h), radius=24, fill=255)
    ov.paste(scr_resized, (x + pad, y + pad), mask)


def build_clean_street_plate(door_plate: np.ndarray, outro_plate: np.ndarray) -> np.ndarray:
    """Create a smudge-free 1920x1080 Indian evening street bokeh backdrop from real wings."""
    # Left wing of door_plate (alley + scooter, x=260..640) + wings of outro_plate (x=0..440 & x=920..1376)
    h0, w0 = outro_plate.shape[:2]
    left_wing = outro_plate[:, :450]
    mid_wing = door_plate[:, 255:645]
    right_wing = outro_plate[:, 910:]
    stitched = np.hstack([left_wing, mid_wing, right_wing])
    plate = cv2.resize(stitched, (W, H), interpolation=cv2.INTER_LANCZOS4)
    return cv2.GaussianBlur(plate, (21, 21), 6.5)


def build_clean_corridor_plate(door_plate: np.ndarray) -> np.ndarray:
    """Smudge-free corridor/street view from left street wing of door_plate."""
    wing = door_plate[:, 255:575]
    wing_flip = np.fliplr(wing)
    stitched = np.hstack([wing, wing_flip, wing])
    plate = cv2.resize(stitched, (W, H), interpolation=cv2.INTER_LANCZOS4)
    return cv2.GaussianBlur(plate, (15, 15), 4.5)


def open_ffmpeg_writer(out_path: Path) -> subprocess.Popen:
    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        f"{W}x{H}",
        "-r",
        "24",
        "-i",
        "-",
        "-c:v",
        "libx264",
        "-preset",
        "faster",
        "-crf",
        "18",
        "-profile:v",
        "high",
        "-level:v",
        "4.1",
        "-pix_fmt",
        "yuv420p",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-color_range",
        "tv",
        "-threads",
        "4",
        "-movflags",
        "+faststart",
        str(out_path),
    ]
    return subprocess.Popen(cmd, stdin=subprocess.PIPE)


# ---------------------------------------------------------------------------
# Pre-Cached AssetBank
# ---------------------------------------------------------------------------
class AssetBank:
    def __init__(self, landmarks: dict) -> None:
        self.lm = landmarks
        self.subject_orig = np.array(
            ImageOps.exif_transpose(Image.open(SUBJECT_PHOTO)).convert("RGB")
        )
        self.subject_cut = np.array(Image.open(ASSETS_DIR / "subject_cutout.png").convert("RGBA"))
        door_plate = np.array(Image.open(SCENES_DIR / "scene_ochre_doorway.jpg").convert("RGB"))
        alley_plate = np.array(Image.open(SCENES_DIR / "scene_slate_alley.jpg").convert("RGB"))
        outro_plate = np.array(Image.open(SCENES_DIR / "scene_crimson_outro.jpg").convert("RGB"))
        self.door_fg = np.array(Image.open(ASSETS_DIR / "doorway_fg.png").convert("RGBA"))
        self.outro_fg = np.array(Image.open(ASSETS_DIR / "outro_fg.png").convert("RGBA"))

        self.ui_mob_welcome = Image.open(UI_RAW_DIR / "mobile_welcome_account.png").convert("RGBA")
        self.ui_mob_lock = Image.open(UI_RAW_DIR / "mobile_covert_lock.png").convert("RGBA")
        self.ui_mob_live = Image.open(UI_RAW_DIR / "mobile_live_alert_maps.png").convert("RGBA")
        self.ui_desk_live = Image.open(UI_RAW_DIR / "desktop_live.png").convert("RGB")

        shield_png_path = ASSETS_DIR / "shield_icon.png"
        cairosvg.svg2png(
            url=str(SHIELD_SVG_PATH),
            write_to=str(shield_png_path),
            output_width=180,
            output_height=180,
        )
        self.shield_icon = Image.open(shield_png_path).convert("RGBA")

        self.f_title_big = ImageFont.truetype(FONT_SERIF_BOLD, 88)
        self.f_title_sub = ImageFont.truetype(FONT_SANS_BOLD, 28)
        self.f_outro_big = ImageFont.truetype(FONT_SERIF_BOLD, 108)
        self.f_outro_sub = ImageFont.truetype(FONT_SANS_BOLD, 31)
        self.f_badge = ImageFont.truetype(FONT_SANS_BOLD, 24)
        self.f_hud_lg = ImageFont.truetype(FONT_SANS_BOLD, 30)
        self.f_hud_sm = ImageFont.truetype(FONT_SANS_BOLD, 21)
        self.f_mono = ImageFont.truetype(FONT_MONO_BOLD, 20)

        # Clean smudge-free 1080p background plates
        self.door_full_1080 = cv2.resize(door_plate, (W, H), interpolation=cv2.INTER_LANCZOS4)
        self.door_blur_1080 = cv2.GaussianBlur(self.door_full_1080, (17, 17), 5.0)
        self.alley_1080 = cv2.resize(alley_plate, (W, H), interpolation=cv2.INTER_LANCZOS4)
        self.outro_full_1080 = cv2.resize(outro_plate, (W, H), interpolation=cv2.INTER_LANCZOS4)
        self.street_bokeh_1080 = build_clean_street_plate(door_plate, outro_plate)
        self.corridor_clean_1080 = build_clean_corridor_plate(door_plate)

        # Pre-cached fg occlusion masks
        self.fg_masks = {
            k: make_fg_mask(k)
            for k in ["doorway_pillar", "grill_bars", "foliage", "ots_shoulder", "ots_left"]
        }

        # Pre-cached bokeh layers
        self.bokeh_warm = make_bokeh_layer(18, (255, 195, 110), 42)
        self.bokeh_cool = make_bokeh_layer(14, (150, 185, 235), 77)
        self.bokeh_gold = make_bokeh_layer(20, (255, 220, 130), 99)
        self.bokeh_rose = make_bokeh_layer(20, (255, 130, 175), 123)

        # Pre-cached pink glow layers
        self.glow_mid = make_pink_glow_layer(W // 2, int(H * 0.85), 260)
        self.glow_left = make_pink_glow_layer(540, 740, 260)
        self.glow_center = make_pink_glow_layer(W // 2, H // 2, 420)

        # Pre-cached recolored cutouts
        self.door_fg_warm = recolor_cutout_to_ambient(self.door_fg, (1.0, 1.0, 1.0), (255, 200, 120))
        self.sub_warm = recolor_cutout_to_ambient(self.subject_cut, (1.02, 0.98, 0.92), (255, 200, 120))
        self.sub_pink = recolor_cutout_to_ambient(self.subject_cut, (1.02, 0.98, 0.95), (244, 114, 182))
        self.sub_gold = recolor_cutout_to_ambient(self.subject_cut, (1.06, 1.02, 0.92), (255, 220, 140))
        self.outro_fg_gold = recolor_cutout_to_ambient(self.outro_fg, (1.05, 1.01, 0.93), (255, 220, 150))

        # MediaPipe exact anchor coordinates
        f = self.lm["face"]
        p = self.lm["pose"]
        self.eyes_cx = 0.5 * (f["left_eye_outer"][0] + f["right_eye_outer"][0])
        self.eyes_cy = 0.5 * (f["left_eye_outer"][1] + f["right_eye_outer"][1])
        self.face_cx = 0.5 * (f["face_bbox"][0] + f["face_bbox"][2])
        self.face_cy = 0.5 * (f["face_bbox"][1] + f["face_bbox"][3])
        self.hands_cx = 0.5 * (p["left_wrist"][0] + p["right_wrist"][0]) + 18.0
        self.hands_cy = 0.5 * (p["left_wrist"][1] + p["right_wrist"][1]) + 15.0

        # Pre-render static UI overlays (as RGBA numpy arrays)
        self.ov_s12 = self._make_s12_overlay()
        self.ov_s14 = self._make_s14_overlay()
        self.ov_s17 = self._make_s17_overlay()
        self.ov_s21 = self._make_s21_overlay()
        self.ov_s22 = self._make_s22_overlay()
        self.ov_s29 = self._make_s29_overlay()
        self.ov_s34 = self._make_s34_overlay()

    def _make_s12_overlay(self) -> np.ndarray:
        ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        paste_phone_frame_rgba(ov, self.ui_mob_welcome, 1340, 62, 340, (244, 114, 182, 245))
        d = ImageDraw.Draw(ov, "RGBA")
        d.rounded_rectangle((875, 150, 1290, 395), radius=24, fill=(255, 245, 248, 236), outline=(236, 72, 153, 240), width=3)
        d.text((905, 182), "LIGHT PINK THEME", font=self.f_hud_sm, fill=(225, 29, 72, 255))
        d.text((905, 224), "Name & Mobile Account", font=self.f_hud_lg, fill=(30, 16, 32, 255))
        for idx_s, (hx_col, hex_txt) in enumerate([
            ((255, 245, 248, 255), "#fff5f8"),
            ((252, 231, 243, 255), "#fce7f3"),
            ((236, 72, 153, 255), "#EC4899"),
        ]):
            bx = 905 + idx_s * 120
            d.rounded_rectangle((bx, 290, bx + 105, 348), radius=14, fill=hx_col, outline=(225, 29, 72, 180), width=2)
            tcol = (255, 255, 255, 255) if idx_s == 2 else (30, 16, 32, 255)
            d.text((bx + 10, 308), hex_txt, font=self.f_mono, fill=tcol)
        return np.array(ov)

    def _make_s14_overlay(self) -> np.ndarray:
        ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(ov, "RGBA")
        d.rounded_rectangle((1120, 210, 1780, 385), radius=24, fill=(255, 245, 248, 232), outline=(236, 72, 153, 240), width=3)
        d.rounded_rectangle((1154, 242, 1368, 294), radius=24, fill=(252, 231, 243, 255), outline=(244, 114, 182, 255), width=2)
        d.ellipse((1174, 260, 1188, 274), fill=(225, 29, 72, 255))
        d.text((1200, 254), "Hi, Ananya", font=self.f_hud_sm, fill=(157, 23, 77, 255))
        d.text((1154, 316), "Instant Name & Number Profile Armed", font=self.f_hud_sm, fill=(30, 16, 32, 255))
        return np.array(ov)

    def _make_s17_overlay(self) -> np.ndarray:
        ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(ov, "RGBA")
        d.rounded_rectangle((1120, 96, 1840, 412), radius=26, fill=(255, 245, 248, 236), outline=(225, 29, 72, 240), width=3)
        sh72 = self.shield_icon.resize((72, 72), Image.Resampling.LANCZOS)
        ov.paste(sh72, (1152, 126), sh72)
        d.text((1242, 134), "COVERT WAKE-PHRASE ARMED", font=self.f_hud_sm, fill=(225, 29, 72, 255))
        d.text((1242, 168), "Circle 1 & Circle 2 Ready", font=self.f_hud_sm, fill=(92, 53, 86, 255))
        d.rounded_rectangle((1152, 232, 1806, 314), radius=18, fill=(225, 29, 72, 255))
        d.text((1182, 254), '"Check the blue notebook"', font=self.f_hud_lg, fill=(255, 255, 255, 255))
        d.text((1154, 340), "Normal speech in danger -> Silent SOS trigger", font=self.f_hud_sm, fill=(30, 16, 32, 255))
        return np.array(ov)

    def _make_s21_overlay(self) -> np.ndarray:
        ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(ov, "RGBA")
        d.rounded_rectangle((1180, 110, 1830, 185), radius=18, fill=(12, 14, 22, 215), outline=(244, 114, 182, 220), width=2)
        d.text((1214, 134), "SCREEN: 100% BLACK · ZERO POPUPS", font=self.f_mono, fill=(248, 250, 252, 245))
        return np.array(ov)

    def _make_s22_overlay(self) -> np.ndarray:
        ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(ov, "RGBA")
        d.rounded_rectangle((1150, 96, 1840, 224), radius=22, fill=(16, 18, 28, 215), outline=(244, 114, 182, 225), width=2)
        d.text((1182, 118), "CALM COVERT TRIGGER", font=self.f_mono, fill=(244, 114, 182, 255))
        d.text((1182, 152), '"Check the blue notebook"', font=self.f_hud_lg, fill=(255, 255, 255, 255))
        return np.array(ov)

    def _make_s29_overlay(self) -> np.ndarray:
        ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        paste_phone_frame_rgba(ov, self.ui_mob_live, 190, 68, 330, (251, 191, 36, 230))
        d = ImageDraw.Draw(ov, "RGBA")
        d.rounded_rectangle((630, 175, 1810, 550), radius=28, fill=(255, 250, 252, 242), outline=(225, 29, 72, 240), width=3)
        d.rounded_rectangle((670, 210, 995, 258), radius=20, fill=(225, 29, 72, 255))
        d.text((692, 222), "INCOMING DIRECT SIM SMS", font=self.f_mono, fill=(255, 255, 255, 255))
        d.text((670, 286), '"help me now"', font=self.f_title_sub, fill=(190, 18, 60, 255))
        d.text((670, 342), "Live Location: https://www.google.com/maps?q=28.6139,77.2090", font=self.f_hud_sm, fill=(30, 16, 32, 255))
        d.text((670, 405), "Delivered to Circle 1 & Circle 2  ·  0 Trace on Victim Phone", font=self.f_hud_sm, fill=(92, 53, 86, 255))
        return np.array(ov)

    def _make_s34_overlay(self) -> np.ndarray:
        ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(ov, "RGBA")
        sh = self.shield_icon.resize((128, 128), Image.Resampling.LANCZOS)
        ov.paste(sh, ((W - 128) // 2, 118), sh)

        title = "CHAITANYA"
        tb = d.textbbox((0, 0), title, font=self.f_outro_big)
        tx = (W - (tb[2] - tb[0])) // 2
        d.text((tx + 3, 272), title, font=self.f_outro_big, fill=(20, 0, 10, 195))
        d.text((tx, 268), title, font=self.f_outro_big, fill=(255, 255, 255, 255))

        sub_t = "PS 02: Digital Guardian — The Threat Within"
        sb_t = d.textbbox((0, 0), sub_t, font=self.f_outro_sub)
        d.text(((W - (sb_t[2] - sb_t[0])) // 2, 404), sub_t, font=self.f_outro_sub, fill=(253, 164, 175, 250))

        row1 = ["Light Pink Theme", "Name & Number", "Covert Wake-Phrase"]
        row2 = ["Offline Vosk", 'Direct SIM SMS "help me now" + Live Maps']

        def draw_row(items: list[str], y_pos: int) -> None:
            gap = 24
            widths = [(d.textbbox((0, 0), lbl, font=self.f_badge)[2] - d.textbbox((0, 0), lbl, font=self.f_badge)[0]) + 54 for lbl in items]
            cur_x = (W - (sum(widths) + gap * (len(items) - 1))) // 2
            for lbl, bw in zip(items, widths):
                d.rounded_rectangle(
                    (cur_x, y_pos, cur_x + bw, y_pos + 56),
                    radius=28,
                    fill=(136, 19, 55, 210),
                    outline=(251, 113, 133, 238),
                    width=2,
                )
                d.text((cur_x + 27, y_pos + 13), lbl, font=self.f_badge, fill=(255, 245, 248, 255))
                cur_x += bw + gap

        draw_row(row1, 488)
        draw_row(row2, 566)
        return np.array(ov)


# ---------------------------------------------------------------------------
# Per-Shot Rendering
# ---------------------------------------------------------------------------
def handheld_offset(fi: int, amp: float = 2.0) -> tuple[float, float]:
    return (
        amp * math.sin(fi * 0.21) + amp * 0.45 * math.cos(fi * 0.47),
        amp * 0.75 * math.cos(fi * 0.17),
    )


def render_shot_frame(bank: AssetBank, shot: dict, fi: int, n_frames: int) -> np.ndarray:
    sid = shot["shot_id"]
    grade = shot["grade"]
    slow_mo = bool(shot.get("slow_mo", False))
    p = fi / float(max(1, n_frames - 1))
    pe = ease_in_out(p)
    hx, hy = handheld_offset(fi, amp=1.2 if slow_mo else 2.2)

    if sid == "S32" or shot["source_type"] == "black":
        return np.zeros((H, W, 3), dtype=np.uint8)

    # S01: MCU doorway frame + upper-left stacked title
    if sid == "S01":
        bg = pan_zoom_1080(bank.door_blur_1080, 1.04 + 0.04 * p, dx=-10 * p + hx * 0.4, dy=hy * 0.4)
        fg_cut = scale_overlay_uniform(bank.door_fg_warm, int(round(H * (1.04 + 0.04 * p))))
        frame = alpha_blend(bg, fg_cut, int((W - fg_cut.shape[1]) * 0.5 + 10 * p + hx), int((H - fg_cut.shape[0]) * 0.5 + hy))
        frame = add_dust_motes(frame, fi, slow_mo=False)
        frame = apply_fg_mask(frame, bank.fg_masks["doorway_pillar"], -26 * p + hx * 1.5)
        frame = apply_grade(frame, "ochre")
        frame = add_vignette_and_grain(frame, fi, 0.34, 2.0)

        fade_in = min(1.0, fi / 10.0)
        pil = Image.fromarray(frame, "RGB").convert("RGBA")
        ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(ov, "RGBA")
        a_txt = int(255 * fade_in)
        d.text((78, 60), "CHAITANYA", font=bank.f_title_big, fill=(10, 4, 8, int(190 * fade_in)))
        d.text((74, 56), "CHAITANYA", font=bank.f_title_big, fill=(244, 114, 182, a_txt))
        d.text((78, 162), "Digital Guardian — The Threat Within", font=bank.f_title_sub, fill=(10, 4, 8, int(200 * fade_in)))
        d.text((76, 160), "Digital Guardian — The Threat Within", font=bank.f_title_sub, fill=(255, 245, 248, a_txt))
        return np.array(Image.alpha_composite(pil, ov).convert("RGB"))

    # S02, S10, S24, S27: ECU watchful eyes behind pale-pink cat-eye glasses
    if sid in ("S02", "S10", "S24", "S27"):
        if sid == "S02":
            cw, cx_off = 345.0 - 28.0 * pe, bank.eyes_cx - 6.0 * pe
        elif sid == "S10":
            cw, cx_off = 315.0 - 20.0 * pe, bank.eyes_cx + 3.0 * pe
        elif sid == "S24":
            cw, cx_off = 305.0 - 18.0 * pe, bank.eyes_cx
        else:
            cw, cx_off = 365.0 - 24.0 * pe, bank.eyes_cx
        frame = crop_16_9_aspect_locked(bank.subject_orig, cx_off + hx * 0.25, bank.eyes_cy + 4.0 + hy * 0.25, cw)
        if sid in ("S24", "S27"):
            frame = add_rain_streaks(frame, fi, intensity=0.14, count=85)
        frame = apply_grade(frame, grade)
        if sid in ("S10", "S24"):
            frame = np.clip(frame.astype(np.float32) + bank.glow_mid * 0.16, 0, 255).astype(np.uint8)
        if sid == "S24":
            ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            d = ImageDraw.Draw(ov, "RGBA")
            d.rounded_rectangle((1430, 56, 1860, 120), radius=18, fill=(14, 18, 28, 195), outline=(244, 114, 182, 210), width=2)
            pulse = int(6 + 4 * math.sin(fi * 0.6))
            d.ellipse((1454 - pulse, 88 - pulse, 1454 + pulse, 88 + pulse), fill=(52, 211, 153, 210))
            d.text((1478, 74), "VOSK RAM MATCH · 0B UPLOADED", font=bank.f_mono, fill=(248, 250, 252, 240))
            frame = alpha_blend(frame, np.array(ov), 0, 0)
        if sid == "S27" and fi >= 16:
            frame = np.clip(frame.astype(np.float32) + bank.glow_center * (0.14 * (fi - 16) / 8.0), 0, 255).astype(np.uint8)
        return add_vignette_and_grain(frame, fi, 0.45, 2.1)

    # S03, S09, S18, S26: Approaching threat silhouette in alley / grill
    if sid in ("S03", "S09", "S18", "S26"):
        if sid == "S03":
            frame = pan_zoom_1080(bank.alley_1080, 1.04 + 0.08 * p, dx=14 * p + hx * 0.5, dy=hy * 0.5)
            frame = np.clip(frame.astype(np.float32) + bank.bokeh_warm * 0.20, 0, 255).astype(np.uint8)
            frame = apply_fg_mask(frame, bank.fg_masks["ots_shoulder"], -34 * p + hx * 1.6)
        elif sid == "S09":
            frame = crop_16_9_aspect_locked(bank.alley_1080, 740 - 18 * p + hx * 0.4, 540 + hy * 0.4, 1180 - 110 * p)
            frame = np.clip(frame.astype(np.float32) + bank.bokeh_warm * 0.20, 0, 255).astype(np.uint8)
            frame = apply_fg_mask(frame, bank.fg_masks["grill_bars"], 38 * p + hx * 1.4)
        elif sid == "S18":
            frame = crop_16_9_aspect_locked(bank.alley_1080, 720 + 16 * pe + hx * 0.3, 550 + hy * 0.3, 1240 - 130 * pe)
            frame = add_dust_motes(frame, fi, slow_mo=True)
            frame = apply_fg_mask(frame, bank.fg_masks["ots_left"], -22 * pe + hx * 1.3)
        else:  # S26
            frame = pan_zoom_1080(bank.alley_1080, 1.12 + 0.08 * pe, dx=-18 * pe + hx * 0.5, dy=hy * 0.5)
            frame = add_rain_streaks(frame, fi, intensity=0.34, count=220)
            frame = apply_fg_mask(frame, bank.fg_masks["ots_shoulder"], -30 * pe + hx * 1.5)
        frame = apply_grade(frame, grade)
        return add_vignette_and_grain(frame, fi, 0.44, 2.2)

    # S04, S08, S11, S16, S19, S21: ECU Hands & Smartphone
    if sid in ("S04", "S08", "S11", "S16", "S19", "S21"):
        bg_src = bank.alley_1080 if grade == "slate" else bank.street_bokeh_1080
        bg = pan_zoom_1080(bg_src, 1.15 + 0.05 * p, dx=-20 * p, dy=0)
        bok = bank.bokeh_cool if grade == "slate" else bank.bokeh_warm
        bg = np.clip(bg.astype(np.float32) + bok * 0.22, 0, 255).astype(np.uint8)

        cw = 420.0 - 24.0 * pe
        hand_rgba = crop_16_9_aspect_locked(bank.subject_cut, bank.hands_cx + hx * 0.3, bank.hands_cy - 20 + hy * 0.3, cw)
        if sid == "S11":
            shift_y = int(260 * ease_in_out(p))
            hand_rgba = cv2.warpAffine(hand_rgba, np.float32([[1, 0, 0], [0, 1, shift_y]]), (W, H), borderValue=(0, 0, 0, 0))
            bg[int(H * 0.52) :, :] = (bg[int(H * 0.52) :, :].astype(np.float32) * 0.45).astype(np.uint8)

        frame = alpha_blend(bg, hand_rgba, 0, 0)

        if sid == "S08":
            rad = int(12 + 48 * ease_out(p))
            ov = frame.copy()
            cv2.circle(ov, (1090, 560), rad, (244, 114, 182), 3, cv2.LINE_AA)
            frame = cv2.addWeighted(frame, 0.65, ov, 0.35 * (1.0 - p * 0.5), 0)
            frame = np.clip(frame.astype(np.float32) + bank.glow_mid * (0.20 * (1.0 - p)), 0, 255).astype(np.uint8)
        elif sid == "S16":
            frame = apply_grade(frame, "ochre")
            ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            d = ImageDraw.Draw(ov, "RGBA")
            d.rounded_rectangle((1080, 140, 1820, 490), radius=26, fill=(255, 245, 248, 236), outline=(236, 72, 153, 245), width=3)
            d.text((1124, 176), "CUSTOM COVERT WAKE-PHRASE", font=bank.f_hud_sm, fill=(190, 24, 93, 255))
            d.rounded_rectangle((1124, 224, 1776, 308), radius=18, fill=(252, 231, 243, 255), outline=(244, 114, 182, 255), width=2)
            d.text((1154, 247), '"Check the blue notebook"', font=bank.f_hud_lg, fill=(30, 16, 32, 255))
            btn_col = (225, 29, 72, 255) if fi >= 8 else (236, 72, 153, 255)
            d.rounded_rectangle((1124, 342, 1560, 418), radius=18, fill=btn_col)
            d.text((1156, 366), "Save Wake-Phrase & Circle Config", font=bank.f_hud_sm, fill=(255, 255, 255, 255))
            if 6 <= fi <= 16:
                rp = (fi - 6) / 10.0
                r_tap = int(12 + 38 * rp)
                d.ellipse((1340 - r_tap, 380 - r_tap, 1340 + r_tap, 380 + r_tap), outline=(255, 255, 255, int(230 * (1 - rp))), width=4)
            return add_vignette_and_grain(alpha_blend(frame, np.array(ov), 0, 0), fi, 0.38, 2.0)
        elif sid == "S19":
            frame = add_rain_streaks(frame, fi, intensity=0.16 * p, count=120)
            frame = apply_grade(frame, "slate")
            ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            scr = bank.ui_mob_lock if fi < 10 else Image.new("RGBA", bank.ui_mob_lock.size, (4, 4, 6, 255))
            paste_phone_frame_rgba(ov, scr, 1290, 140, 270, (148, 163, 184, 190))
            return add_vignette_and_grain(alpha_blend(frame, np.array(ov), 0, 0), fi, 0.42, 2.1)
        elif sid == "S21":
            frame = add_rain_streaks(frame, fi, intensity=0.26, count=150)
            frame = apply_grade(frame, "slate")
            return add_vignette_and_grain(alpha_blend(frame, bank.ov_s21, 0, 0), fi, 0.42, 2.1)

        frame = apply_grade(frame, grade)
        return add_vignette_and_grain(frame, fi, 0.40, 2.1)

    # S06: ECU approaching shadow/footsteps crossing threshold
    if sid == "S06":
        base = pan_zoom_1080(bank.corridor_clean_1080, 1.25 + 0.08 * p, dx=-35 * p, dy=-120)
        frame = (base.astype(np.float32) * 0.62).astype(np.uint8)
        sx = int(120 + 720 * ease_out(p))
        sh = np.zeros((H // 2, W // 2, 4), dtype=np.float32)
        pts = np.array([[0, 260], [sx // 2, 235], [sx // 2 + 120, H // 2], [0, H // 2]], dtype=np.int32)
        cv2.fillPoly(sh, [pts], (6, 5, 8, 225), cv2.LINE_AA)
        sh = cv2.GaussianBlur(sh, (31, 31), 11.0)
        sh_full = cv2.resize(sh, (W, H), interpolation=cv2.INTER_LINEAR)
        a = sh_full[:, :, 3:4] / 255.0
        frame = np.clip(frame.astype(np.float32) * (1.0 - a) + sh_full[:, :, :3] * a, 0, 255).astype(np.uint8)
        frame = add_dust_motes(frame, fi, slow_mo=False)
        frame = apply_grade(frame, "ochre")
        return add_vignette_and_grain(frame, fi, 0.48, 2.3)

    # S05, S07, S14, S20, S22, S31, S33: Character MCU / Tracking / Slow-Mo
    if sid in ("S05", "S07", "S14", "S20", "S22", "S31", "S33"):
        if sid == "S05":
            bg = pan_zoom_1080(bank.street_bokeh_1080, 1.12, dx=-110 * p + hx * 0.6, dy=hy * 0.6)
            bg = np.clip(bg.astype(np.float32) + bank.bokeh_warm * 0.28, 0, 255).astype(np.uint8)
            sub_mcu = crop_16_9_aspect_locked(bank.sub_warm, bank.face_cx + 15, bank.face_cy + 145, 740)
            frame = alpha_blend(bg, sub_mcu, int(hx), int(5 * math.sin(fi * 0.55) + hy))
            frame = apply_fg_mask(frame, bank.fg_masks["foliage"], -170 * p + hx * 1.8)
        elif sid == "S07":
            bg = pan_zoom_1080(bank.door_blur_1080, 1.06 + 0.05 * pe, dx=16 * pe + hx * 0.3, dy=-14 * pe)
            fg_cut = scale_overlay_uniform(bank.door_fg_warm, int(round(H * (1.08 + 0.06 * pe))))
            frame = alpha_blend(bg, fg_cut, int((W - fg_cut.shape[1]) * 0.5 - 20 * pe + hx), int((H - fg_cut.shape[0]) * 0.5 + 10 * (1 - pe) + hy))
            frame = add_dust_motes(frame, fi, slow_mo=True)
            frame = apply_fg_mask(frame, bank.fg_masks["doorway_pillar"], 24 * pe)
        elif sid == "S14":
            bg = pan_zoom_1080(bank.street_bokeh_1080, 1.08 + 0.04 * pe, dx=14 * pe, dy=0)
            bg = np.clip(bg.astype(np.float32) + bank.bokeh_warm * 0.24, 0, 255).astype(np.uint8)
            sub = scale_overlay_uniform(bank.sub_pink, int(round(H * 1.18)))
            frame = alpha_blend(bg, sub, int(360 + hx), int(-20 + hy))
            frame = np.clip(frame.astype(np.float32) + bank.glow_mid * 0.22, 0, 255).astype(np.uint8)
            frame = apply_grade(frame, "ochre")
            return add_vignette_and_grain(alpha_blend(frame, bank.ov_s14, 0, 0), fi, 0.36, 2.0)
        elif sid == "S20":
            frame = pan_zoom_1080(bank.alley_1080, 1.05 + 0.08 * pe, dx=-12 * pe + hx * 0.5, dy=hy * 0.5)
            frame = add_rain_streaks(frame, fi, intensity=0.34, count=220)
            frame = apply_fg_mask(frame, bank.fg_masks["foliage"], -24 * pe + hx * 1.3)
        elif sid == "S22":
            cw = 470.0 - 22.0 * pe
            frame = crop_16_9_aspect_locked(bank.subject_orig, bank.face_cx + hx * 0.25, bank.face_cy + 15 + hy * 0.25, cw)
            frame = add_rain_streaks(frame, fi, intensity=0.20, count=120)
            frame = apply_grade(frame, "slate")
            frame = np.clip(frame.astype(np.float32) + bank.glow_mid * 0.14, 0, 255).astype(np.uint8)
            return add_vignette_and_grain(alpha_blend(frame, bank.ov_s22, 0, 0), fi, 0.42, 2.1)
        elif sid == "S31":
            bg = pan_zoom_1080(bank.street_bokeh_1080, 1.04 + 0.04 * pe, dx=16 * pe + hx * 0.3, dy=hy * 0.3)
            sub = scale_overlay_uniform(bank.sub_gold, int(round(H * (1.10 + 0.05 * pe))))
            frame = alpha_blend(bg, sub, int(480 + 48 * pe + hx), int(-10 + hy))
            frame = np.clip(frame.astype(np.float32) + bank.bokeh_gold * 0.30, 0, 255).astype(np.uint8)
            frame = add_dust_motes(frame, fi, slow_mo=True)
            frame = apply_fg_mask(frame, bank.fg_masks["doorway_pillar"], -20 * pe)
        else:  # S33
            bg = pan_zoom_1080(bank.street_bokeh_1080, 1.06 + 0.04 * pe, dx=-10 * pe + hx * 0.3, dy=hy * 0.3)
            fg_cut = scale_overlay_uniform(bank.outro_fg_gold, int(round(H * (1.04 + 0.04 * pe))))
            frame = alpha_blend(bg, fg_cut, int((W - fg_cut.shape[1]) * 0.5 + hx), int((H - fg_cut.shape[0]) * 0.5 + hy))
            frame = np.clip(frame.astype(np.float32) + bank.bokeh_gold * 0.28, 0, 255).astype(np.uint8)
            frame = add_dust_motes(frame, fi, slow_mo=True)

        frame = apply_grade(frame, grade)
        return add_vignette_and_grain(frame, fi, 0.38, 2.0)

    # S29: ECU Guardian's phone lighting up with SMS + Live Location
    if sid == "S29":
        bg = pan_zoom_1080(bank.street_bokeh_1080, 1.15 + 0.05 * pe, dx=20 * pe, dy=0)
        bg = np.clip(bg.astype(np.float32) + bank.bokeh_gold * 0.30, 0, 255).astype(np.uint8)
        frame = apply_grade(bg, "golden")
        frame = alpha_blend(frame, bank.ov_s29, 0, 0)
        return add_vignette_and_grain(frame, fi, 0.34, 1.9)

    # S12: BEAT DROP composite
    if sid == "S12":
        bounce = 1.07 - 0.07 * min(1.0, fi / 4.0)
        bg = pan_zoom_1080(bank.street_bokeh_1080, 1.08 * bounce, dx=-18 * pe, dy=0)
        bg = np.clip(bg.astype(np.float32) + bank.bokeh_warm * 0.28, 0, 255).astype(np.uint8)
        sub = scale_overlay_uniform(bank.sub_pink, int(round(H * 1.14 * bounce)))
        frame = alpha_blend(bg, sub, int(130 + hx), int(-10 + hy))
        frame = np.clip(frame.astype(np.float32) + bank.glow_left * 0.24, 0, 255).astype(np.uint8)
        frame = apply_grade(frame, "ochre")
        frame = alpha_blend(frame, bank.ov_s12, 0, 0)
        return add_vignette_and_grain(frame, fi, 0.34, 1.9)

    # S17: Threat + Wake-Phrase Armed composite
    if sid == "S17":
        frame = pan_zoom_1080(bank.alley_1080, 1.04 + 0.06 * pe, dx=-14 * pe + hx * 0.4, dy=hy * 0.4)
        frame = apply_fg_mask(frame, bank.fg_masks["foliage"], -22 * pe)
        frame = apply_grade(frame, "ochre")
        frame = alpha_blend(frame, bank.ov_s17, 0, 0)
        return add_vignette_and_grain(frame, fi, 0.38, 2.0)

    # S25: 0.5x slow-mo stormy + 16 kHz RAM waveform & Device Health Monitor
    if sid == "S25":
        bg = pan_zoom_1080(bank.alley_1080, 1.06 + 0.05 * pe, dx=12 * pe + hx * 0.3, dy=hy * 0.3)
        frame = add_rain_streaks(bg, fi, intensity=0.35, count=210)
        frame = apply_grade(frame, "slate")

        ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(ov, "RGBA")
        d.rounded_rectangle((1080, 96, 1840, 495), radius=26, fill=(14, 16, 28, 224), outline=(244, 114, 182, 220), width=3)
        d.text((1118, 126), "OFFLINE VOSK ENGINE (RAM)", font=bank.f_hud_sm, fill=(244, 114, 182, 255))
        d.text((1118, 164), "model-en-us · 16 kHz AudioRecord", font=bank.f_hud_lg, fill=(255, 255, 255, 255))
        for bi in range(28):
            bx = 1122 + bi * 24
            bh = int(18 + 38 * abs(math.sin(fi * 0.25 + bi * 0.55)))
            d.rounded_rectangle((bx, 268 - bh, bx + 14, 268 + bh), radius=6, fill=(236, 72, 153, 240))
        d.rounded_rectangle((1118, 344, 1802, 428), radius=18, fill=(28, 32, 46, 240), outline=(52, 211, 153, 200), width=2)
        d.text((1144, 358), "Device Health Monitor (IMPORTANCE_MIN)", font=bank.f_mono, fill=(52, 211, 153, 255))
        d.text((1144, 390), "Battery optimization active · 0 Bytes Uploaded", font=bank.f_hud_sm, fill=(226, 232, 240, 245))
        d.text((1118, 446), "Screen 100% Black · Zero Popups", font=bank.f_mono, fill=(253, 164, 175, 255))
        frame = alpha_blend(frame, np.array(ov), 0, 0)
        return add_vignette_and_grain(frame, fi, 0.40, 2.0)

    # S30: Golden relief swell + live Google Maps pin overlay
    if sid == "S30":
        bg = pan_zoom_1080(bank.corridor_clean_1080, 1.06 + 0.05 * pe, dx=-18 * pe + hx * 0.3, dy=hy * 0.3)
        bg = np.clip(bg.astype(np.float32) + bank.bokeh_gold * 0.38, 0, 255).astype(np.uint8)
        frame = apply_grade(bg, "golden")

        map_crop = bank.ui_desk_live.crop((384, 1078, 1554, 1794))
        mw, mh = 760, 440
        zoom_m = 1.0 + 0.25 * pe
        cw_m, ch_m = int(map_crop.width / zoom_m), int(map_crop.height / zoom_m)
        mx0, my0 = (map_crop.width - cw_m) // 2, (map_crop.height - ch_m) // 2
        map_zoomed = map_crop.crop((mx0, my0, mx0 + cw_m, my0 + ch_m)).resize((mw, mh), Image.Resampling.LANCZOS).convert("RGBA")

        ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(ov, "RGBA")
        d.rounded_rectangle((1040, 96, 1844, 670), radius=28, fill=(255, 245, 248, 242), outline=(225, 29, 72, 245), width=3)
        mask = Image.new("L", (mw, mh), 0)
        ImageDraw.Draw(mask).rounded_rectangle((0, 0, mw, mh), radius=20, fill=255)
        ov.paste(map_zoomed, (1062, 186), mask)
        d.text((1068, 122), "Live Google Map — Central Secretariat, New Delhi", font=bank.f_hud_sm, fill=(190, 18, 60, 255))
        cx_p, cy_p = 1062 + mw // 2, 186 + mh // 2
        pr = int(20 + 26 * ((fi % 20) / 20.0))
        d.ellipse((cx_p - pr, cy_p - pr, cx_p + pr, cy_p + pr), outline=(225, 29, 72, 210), width=4)
        d.ellipse((cx_p - 12, cy_p - 12, cx_p + 12, cy_p + 12), fill=(225, 29, 72, 255), outline=(255, 255, 255, 255), width=3)
        d.text((1068, 634), "Circle 1 & 2 Notified · GPS 28.6139, 77.2090", font=bank.f_mono, fill=(30, 16, 32, 255))
        frame = alpha_blend(frame, np.array(ov), 0, 0)
        return add_vignette_and_grain(frame, fi, 0.34, 1.9)

    # S34: Stylized Rose-Crimson Duotone Outro Card (52.0 - 60.0s, 192 frames)
    if sid == "S34" or shot["source_type"] == "outro":
        bg = pan_zoom_1080(bank.street_bokeh_1080, 1.05 + 0.08 * pe, dx=-22 * pe + hx * 0.3, dy=hy * 0.3)
        sub = scale_overlay_uniform(bank.outro_fg, int(round(H * (1.03 + 0.07 * pe))))
        frame = alpha_blend(
            bg,
            sub,
            int((W - sub.shape[1]) * 0.5 + 16 * pe + hx * 0.5),
            int((H - sub.shape[0]) * 0.5 + hy * 0.5),
            opacity=0.88,
        )
        frame = np.clip(frame.astype(np.float32) + bank.bokeh_rose * 0.25, 0, 255).astype(np.uint8)
        frame = apply_grade(frame, "rose_crimson")
        frame = (frame.astype(np.float32) * 0.78).astype(np.uint8)
        frame = add_vignette_and_grain(frame, fi, 0.52, 2.0)

        fade_in = min(1.0, fi / 12.0)
        fade_out = 1.0 if fi < n_frames - 10 else max(0.25, (n_frames - fi) / 10.0)
        frame = alpha_blend(frame, bank.ov_s34, 0, 0, opacity=fade_in * fade_out)
        return frame

    raise ValueError(f"Unhandled shot_id: {sid}")


# ---------------------------------------------------------------------------
# Main Render Pipeline
# ---------------------------------------------------------------------------
def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--force-assets", action="store_true", help="Re-run u2netp & MediaPipe extraction")
    parser.add_argument("--only", nargs="*", help="Render only specific shot_ids (e.g., S01 S34)")
    args = parser.parse_args()

    SCENES_DIR.mkdir(parents=True, exist_ok=True)
    run_isolated_u2netp(force=args.force_assets)
    landmarks = run_isolated_mediapipe(force=args.force_assets)

    sb = json.loads(STORYBOARD_PATH.read_text(encoding="utf-8"))
    bank = AssetBank(landmarks)

    manifest = {"fps": FPS, "width": W, "height": H, "shots": {}}
    target_shots = [
        s for s in sb["shots"] if s["source_type"] in ("ai_scene", "composite", "black", "outro")
    ]
    if args.only:
        only_set = set(args.only)
        target_shots = [s for s in target_shots if s["shot_id"] in only_set]

    for shot in target_shots:
        sid = shot["shot_id"]
        if sid == "S27":
            n_frames = 24
        else:
            n_frames = int(round(float(shot["duration_s"]) * FPS))

        out_mp4 = SCENES_DIR / f"{sid}.mp4"
        proc = open_ffmpeg_writer(out_mp4)
        assert proc.stdin is not None
        for fi in range(n_frames):
            frame_rgb = render_shot_frame(bank, shot, fi, n_frames)
            proc.stdin.write(frame_rgb.tobytes())
        proc.stdin.close()
        ret = proc.wait()
        if ret != 0:
            raise RuntimeError(f"ffmpeg failed for {sid} with code {ret}")
        manifest["shots"][sid] = {
            "file": out_mp4.name,
            "source_type": shot["source_type"],
            "grade": shot["grade"],
            "duration_s": round(n_frames / FPS, 3),
            "nb_frames": n_frames,
        }
        print(f"RENDERED {sid}.mp4 ({n_frames} frames, {n_frames / FPS:.3f}s, grade={shot['grade']})", flush=True)

    if not args.only:
        (SCENES_DIR / "scenes_manifest.json").write_text(
            json.dumps(manifest, indent=2), encoding="utf-8"
        )
    print(f"M3_COMPLETE: rendered {len(target_shots)} clips", flush=True)


if __name__ == "__main__":
    main()
