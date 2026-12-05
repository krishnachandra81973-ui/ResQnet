#!/usr/bin/env python3
"""Extract visual keyframes, scene cuts, color/audio profiles, contact sheets, and rubric pack."""

from __future__ import annotations

import argparse
import math
import re
import shutil
import statistics
import sys
import tempfile
import wave
from pathlib import Path
from typing import Any

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps
from scipy.signal import butter, sosfilt

from common import (
    DEFAULT_PROMO_DIR,
    DEFAULT_REVIEW_OUT_DIR,
    DEFAULT_SUBJECT_PHOTO,
    EXIT_FAIL,
    EXIT_INPUT_OR_ENV,
    EXIT_PASS,
    InputOrEnvError,
    discover_deliverable_mp4,
    ffprobe_json,
    require_binaries,
    run_cmd,
    safe_float,
)

SAMPLE_RATE = 48000
RE_SHOWINFO = re.compile(r"n:\s*(\d+)\s+pts:\s*-?\d+\s+pts_time:\s*([0-9]+(?:\.[0-9]+)?)")
FONT_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]

CHAITANYA_FEATURES_GROUND_TRUTH: list[dict[str, Any]] = [
    {
        "id": "F1_light_pink_theme",
        "name": "Light Pink Theme & Brand Shield",
        "ground_truth": (
            "Light Pink calming UI gradient (#fff5f8 -> #fce7f3 -> #fdf2f8), "
            "dark plum text (#1e1020 / #5c3556), glassmorphic pink-bordered cards, "
            "and rose-pink shield icon (#E11D48 -> #EC4899 in public/icons/icon-192.svg)."
        ),
        "must_verify": [
            "App visuals clearly display Chaitanya's Light Pink theme rather than a dark/generic UI.",
            "Narration and/or captions accurately reference the Light Pink calming interface.",
        ],
    },
    {
        "id": "F2_name_number_account",
        "name": "Name / Number Quick Account",
        "ground_truth": (
            "#account-form ('Create Your Chaitanya Account') with Full Name (#account-name) "
            "and Mobile Number (#account-phone) fields, 'Create Account & Continue' button, "
            "and personalized header pill 'Hi, <FirstName>'."
        ),
        "must_verify": [
            "Visuals and narration/captions show quick signup using only Full Name and Mobile Number.",
        ],
    },
    {
        "id": "F3_covert_wake_phrase",
        "name": "Custom Covert Wake-Phrase",
        "ground_truth": (
            "#input-wake-phrase ('Custom Covert Wake-Phrase') in Step 2 Guardian Setup, "
            "default natural phrase 'Check the blue notebook', saved with Circle 1 & Circle 2 contacts."
        ),
        "must_verify": [
            "Video demonstrates setting/speaking a natural custom covert wake-phrase (e.g., 'Check the blue notebook').",
        ],
    },
    {
        "id": "F4_locked_screen_offline_vosk",
        "name": "Locked-Screen Offline Vosk Voice Detection",
        "ground_truth": (
            "#covert-lock-overlay stays 100% pitch black/unchanged (zero popups, zero vibration, zero alerts). "
            "Android ChaitanyaWakeService runs offline Vosk (model-en-us) 100% in volatile RAM "
            "with PARTIAL_WAKE_LOCK, disguised foreground notification 'Device Health Monitor', "
            "and 0 bytes of audio uploaded."
        ),
        "must_verify": [
            "Video clearly shows phone remains locked/dark with zero visible popup or alarm on trigger.",
            "Narration/captions explain offline Vosk voice detection running in RAM with zero screen wake or cloud upload.",
        ],
    },
    {
        "id": "F5_direct_sim_auto_sms_maps",
        "name": "Direct SIM Auto-SMS ('help me now') + Google Maps Live Location",
        "ground_truth": (
            "Dispatches Direct SIM Auto-SMS containing 'help me now — Live Location: "
            "https://www.google.com/maps?q=...' to Circle 1 & Circle 2, plus Guardian Live Map "
            "(#view-live Google Maps embed + 'Open in Google Maps' + Server Ghost Dispatch Feed)."
        ),
        "must_verify": [
            "Exact phrase 'help me now' and Google Maps Live Location link/pin are visible and explained.",
        ],
    },
]

REFERENCE_STYLE_SPEC = {
    "reference_url": "https://youtu.be/QtYaN5FlaOI",
    "title": "Desi Batman Part 8",
    "technical_target": {
        "aspect_ratio": "16:9 (1920x1080)",
        "fps": 24.0,
        "target_cuts_in_60s": "approx 20-36 cuts (mean ~1.7s/shot, median ~1.3s/shot; <4 cuts triggers LOW_PACING_WARNING)",
    },
    "narrative_and_color_arc": [
        {"phase": "0-15s", "name": "Hook & Threat Tension", "expected_tone": "Warm earthy ochre / atmospheric buildup -> 0:14 beat drop"},
        {"phase": "15-39s", "name": "Kinetic Showcase & Locked-Screen Crisis", "expected_tone": "Cool slate-blue tension & fast rhythmic cuts"},
        {"phase": "39-52s", "name": "Heartbeat Break, Direct SIM Rescue & Black Reset", "expected_tone": "Golden relief + ~1s black breath reset"},
        {"phase": "52-60s", "name": "Stylized Rose-Crimson Outro Card", "expected_tone": "Rose-crimson duotone wash + clean white CHAITANYA title"},
    ],
}

SUBJECT_CONSISTENCY_CUES = {
    "reference_photo": str(DEFAULT_SUBJECT_PHOTO),
    "visual_traits": [
        "Pale-pink cat-eye glasses",
        "Single black braid over left shoulder",
        "Warm medium-tan complexion, natural Indian facial features",
        "Grounded modern Indian realism (not cartoonish or mismatched identity)",
    ],
}


def _load_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for candidate in FONT_CANDIDATES:
        if Path(candidate).is_file():
            try:
                return ImageFont.truetype(candidate, size=size)
            except OSError:
                continue
    return ImageFont.load_default()


def _format_ts(seconds: float) -> str:
    mins = int(seconds // 60)
    rem = seconds - mins * 60
    return f"{mins:02d}:{rem:04.1f}"


def _reset_dir(path: Path) -> None:
    if path.exists():
        shutil.rmtree(path)
    path.mkdir(parents=True, exist_ok=True)


def _compute_frame_metrics(img_path: Path) -> dict[str, float]:
    with Image.open(img_path) as im:
        rgb = im.convert("RGB")
        arr = np.asarray(rgb, dtype=np.float32) / 255.0
        hsv = np.asarray(rgb.convert("HSV"), dtype=np.float32) / 255.0

    mean_r = float(np.mean(arr[:, :, 0]))
    mean_g = float(np.mean(arr[:, :, 1]))
    mean_b = float(np.mean(arr[:, :, 2]))
    luma = 0.2126 * mean_r + 0.7152 * mean_g + 0.0722 * mean_b
    sat = float(np.mean(hsv[:, :, 1]))
    return {
        "mean_r": round(mean_r, 4),
        "mean_g": round(mean_g, 4),
        "mean_b": round(mean_b, 4),
        "luma": round(luma, 4),
        "sat": round(sat, 4),
    }


def _make_subject_comparison_sheet(
    subject_photo: Path,
    keyframe_records: list[dict[str, Any]],
    out_path: Path,
) -> dict[str, Any]:
    """Render left pinned portrait subject photo vs 12 sampled 16:9 keyframes."""
    non_black = [kf for kf in keyframe_records if kf["luma"] >= 0.05]
    pool = non_black if len(non_black) >= 12 else keyframe_records

    if len(pool) <= 12:
        sampled = list(pool)
    else:
        indices = np.linspace(0, len(pool) - 1, 12, dtype=int)
        sampled = [pool[int(i)] for i in indices]

    cell_w, cell_h = 384, 216
    cols, rows = 4, 3
    pad = 16
    header_h = 54
    left_w = 440

    grid_w = cols * cell_w + (cols + 1) * pad
    grid_h = rows * cell_h + (rows + 1) * pad
    canvas_w = left_w + pad + grid_w
    canvas_h = max(720, header_h + grid_h + pad)

    canvas = Image.new("RGB", (canvas_w, canvas_h), (18, 16, 22))
    draw = ImageDraw.Draw(canvas)
    font_title = _load_font(22)
    font_sub = _load_font(15)
    font_badge = _load_font(14)

    draw.text((20, 14), "SUBJECT CONSISTENCY COMPARISON", fill=(249, 168, 212), font=font_title)
    draw.text(
        (left_w + pad, 18),
        f"Left: Reference Subject | Right: {len(sampled)} Sampled Non-Black Frames (16:9)",
        fill=(226, 232, 240),
        font=font_sub,
    )

    # Left panel: EXIF-transposed subject photo preserving portrait aspect ratio
    with Image.open(subject_photo) as raw_subj:
        subj = ImageOps.exif_transpose(raw_subj).convert("RGB")
    panel_box = (left_w - 32, canvas_h - header_h - 80)
    subj_resized = ImageOps.contain(subj, panel_box, method=Image.Resampling.LANCZOS)
    sx = 16 + (panel_box[0] - subj_resized.width) // 2
    sy = header_h + 44 + (panel_box[1] - subj_resized.height) // 2
    draw.rectangle(
        [16, header_h + 10, left_w - 16, header_h + 40],
        fill=(225, 29, 72),
    )
    draw.text((28, header_h + 16), "REFERENCE SUBJECT", fill=(255, 255, 255), font=font_sub)
    canvas.paste(subj_resized, (sx, sy))

    # Right 4x3 grid of sampled frames
    for idx, kf in enumerate(sampled):
        r = idx // cols
        c = idx % cols
        x0 = left_w + pad + c * (cell_w + pad)
        y0 = header_h + pad + r * (cell_h + pad)
        draw.rectangle([x0 - 1, y0 - 1, x0 + cell_w, y0 + cell_h], outline=(71, 85, 105), width=1)
        with Image.open(kf["path"]) as raw_kf:
            kf_rgb = raw_kf.convert("RGB")
        thumb = ImageOps.contain(kf_rgb, (cell_w, cell_h), method=Image.Resampling.LANCZOS)
        tx = x0 + (cell_w - thumb.width) // 2
        ty = y0 + (cell_h - thumb.height) // 2
        canvas.paste(thumb, (tx, ty))

        badge = f"{_format_ts(kf['timestamp_sec'])} | Y={kf['luma']:.2f}"
        draw.rectangle([x0 + 6, y0 + 6, x0 + 168, y0 + 28], fill=(15, 23, 42))
        draw.text((x0 + 11, y0 + 9), badge, fill=(248, 250, 252), font=font_badge)

    canvas.save(out_path, format="JPEG", quality=92)
    return {
        "path": str(out_path),
        "sampled_count": len(sampled),
        "used_non_black_pool": len(non_black) >= 12,
        "sampled_timestamps_sec": [kf["timestamp_sec"] for kf in sampled],
    }


def _make_keyframes_contact_sheet(
    keyframe_records: list[dict[str, Any]],
    out_path: Path,
) -> None:
    """Render full 5-column contact sheet of all extracted keyframes."""
    cols = 5
    rows = max(1, math.ceil(len(keyframe_records) / cols))
    cell_w, cell_h = 320, 180
    pad = 12
    header_h = 46

    canvas_w = cols * cell_w + (cols + 1) * pad
    canvas_h = header_h + rows * cell_h + (rows + 1) * pad
    canvas = Image.new("RGB", (canvas_w, canvas_h), (18, 16, 22))
    draw = ImageDraw.Draw(canvas)
    font_title = _load_font(20)
    font_badge = _load_font(13)

    draw.text(
        (pad, 12),
        f"ALL EXTRACTED KEYFRAMES ({len(keyframe_records)} frames)",
        fill=(249, 168, 212),
        font=font_title,
    )

    for idx, kf in enumerate(keyframe_records):
        r = idx // cols
        c = idx % cols
        x0 = pad + c * (cell_w + pad)
        y0 = header_h + pad + r * (cell_h + pad)
        with Image.open(kf["path"]) as raw_kf:
            kf_rgb = raw_kf.convert("RGB")
        thumb = ImageOps.contain(kf_rgb, (cell_w, cell_h), method=Image.Resampling.LANCZOS)
        tx = x0 + (cell_w - thumb.width) // 2
        ty = y0 + (cell_h - thumb.height) // 2
        canvas.paste(thumb, (tx, ty))

        badge = f"#{idx + 1:02d} {_format_ts(kf['timestamp_sec'])} | Y={kf['luma']:.2f}"
        draw.rectangle([x0 + 5, y0 + 5, x0 + 185, y0 + 26], fill=(15, 23, 42))
        draw.text((x0 + 9, y0 + 8), badge, fill=(248, 250, 252), font=font_badge)

    canvas.save(out_path, format="JPEG", quality=90)


def _plot_color_profile(
    keyframe_records: list[dict[str, Any]],
    duration_sec: float,
    out_path: Path,
) -> None:
    times = [k["timestamp_sec"] for k in keyframe_records]
    lumas = [k["luma"] for k in keyframe_records]
    rs = [k["mean_r"] for k in keyframe_records]
    gs = [k["mean_g"] for k in keyframe_records]
    bs = [k["mean_b"] for k in keyframe_records]
    sats = [k["sat"] for k in keyframe_records]

    fig, ax = plt.subplots(figsize=(12, 4.5), dpi=130)
    ax.axvspan(0, min(15.0, duration_sec), color="#fef3c7", alpha=0.45, label="Phase 1 (0-15s Warm/Hook)")
    if duration_sec > 15.0:
        ax.axvspan(15.0, min(39.0, duration_sec), color="#dbeafe", alpha=0.45, label="Phase 2 (15-39s Slate/Crisis)")
    if duration_sec > 39.0:
        ax.axvspan(39.0, min(52.0, duration_sec), color="#fde68a", alpha=0.35, label="Phase 3 (39-52s Relief/Reset)")
    if duration_sec > 52.0:
        ax.axvspan(52.0, duration_sec, color="#fecdd3", alpha=0.50, label="Phase 4 (52-60s Rose-Crimson)")

    ax.plot(times, lumas, color="#111827", linewidth=2.2, label="BT.709 Luma")
    ax.plot(times, rs, color="#ef4444", linewidth=1.2, alpha=0.85, label="Mean R")
    ax.plot(times, gs, color="#10b981", linewidth=1.2, alpha=0.85, label="Mean G")
    ax.plot(times, bs, color="#3b82f6", linewidth=1.2, alpha=0.85, label="Mean B")
    ax.plot(times, sats, color="#ec4899", linewidth=1.5, linestyle="--", label="HSV Saturation")
    ax.axhline(0.08, color="#6b7280", linestyle=":", linewidth=1.0, label="Dark threshold (0.08)")

    ax.set_xlim(0, max(1.0, duration_sec))
    ax.set_ylim(0.0, 1.02)
    ax.set_xlabel("Time (seconds)")
    ax.set_ylabel("Normalized Intensity [0..1]")
    ax.set_title("Visual Luminance & Color Trajectory Across Narrative Phases")
    ax.grid(True, alpha=0.25)
    ax.legend(loc="upper right", fontsize=8, ncol=2)
    fig.tight_layout()
    fig.savefig(out_path)
    plt.close(fig)


def _plot_audio_timeline(
    video_path: Path,
    has_audio: bool,
    duration_sec: float,
    cut_times: list[float],
    out_path: Path,
) -> dict[str, Any]:
    if not has_audio:
        fig, ax = plt.subplots(figsize=(12, 4.0), dpi=130)
        ax.text(
            0.5,
            0.5,
            "NO AUDIO STREAM DETECTED",
            ha="center",
            va="center",
            fontsize=16,
            color="#dc2626",
            fontweight="bold",
        )
        ax.set_xlim(0, 1)
        ax.set_ylim(0, 1)
        fig.tight_layout()
        fig.savefig(out_path)
        plt.close(fig)
        return {"has_audio": False, "seconds_plotted": 0}

    with tempfile.TemporaryDirectory(prefix="chaitanya_pack_wav_") as tmpdir:
        wav_path = Path(tmpdir) / "mono48k.wav"
        proc = run_cmd(
            [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-i",
                video_path,
                "-vn",
                "-ac",
                "1",
                "-ar",
                str(SAMPLE_RATE),
                "-f",
                "wav",
                wav_path,
            ],
            timeout=180,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"Audio decode failed for timeline plot: {proc.stderr.strip()}")
        with wave.open(str(wav_path), "rb") as wf:
            raw = wf.readframes(wf.getnframes())
            samples = np.frombuffer(raw, dtype=np.int16).astype(np.float64) / 32768.0

    sos_sp = butter(4, [300.0, 3400.0], btype="bandpass", fs=SAMPLE_RATE, output="sos")
    speech_sig = sosfilt(sos_sp, samples)

    n_sec = max(1, math.ceil(samples.size / float(SAMPLE_RATE)))
    t_axis: list[float] = []
    full_dbs: list[float] = []
    speech_dbs: list[float] = []
    for sec in range(n_sec):
        s0 = sec * SAMPLE_RATE
        s1 = min(samples.size, (sec + 1) * SAMPLE_RATE)
        if s1 <= s0:
            break
        t_axis.append(sec + 0.5)
        f_rms = float(np.sqrt(np.mean(np.square(samples[s0:s1]))))
        sp_rms = float(np.sqrt(np.mean(np.square(speech_sig[s0:s1]))))
        full_dbs.append(20.0 * math.log10(max(f_rms, 1e-6)))
        speech_dbs.append(20.0 * math.log10(max(sp_rms, 1e-6)))

    fig, ax = plt.subplots(figsize=(12, 4.2), dpi=130)
    ax.plot(t_axis, full_dbs, color="#1d4ed8", linewidth=2.0, label="Full-Band RMS (dBFS)")
    ax.plot(t_axis, speech_dbs, color="#ec4899", linewidth=1.8, label="Speech-Band 300-3400 Hz RMS (dBFS)")
    ax.axhline(-45.0, color="#dc2626", linestyle=":", linewidth=1.1, label="Silence threshold (-45 dBFS)")
    ax.axhline(-42.0, color="#f59e0b", linestyle="--", linewidth=1.0, label="Speech active threshold (-42 dBFS)")

    for i, ct in enumerate(cut_times):
        ax.axvline(
            ct,
            color="#64748b",
            linestyle="--",
            alpha=0.45,
            linewidth=0.9,
            label="Scene Cuts" if i == 0 else None,
        )

    ax.set_xlim(0, max(1.0, duration_sec))
    ax.set_ylim(-85, 2)
    ax.set_xlabel("Time (seconds)")
    ax.set_ylabel("RMS Level (dBFS)")
    ax.set_title("1s-Windowed Audio Energy vs. Speech-Band & Scene Cuts")
    ax.grid(True, alpha=0.25)
    ax.legend(loc="lower right", fontsize=8, ncol=2)
    fig.tight_layout()
    fig.savefig(out_path)
    plt.close(fig)

    return {
        "has_audio": True,
        "seconds_plotted": len(t_axis),
        "min_full_1s_db": round(min(full_dbs), 2) if full_dbs else None,
        "mean_speech_1s_db": round(statistics.mean(speech_dbs), 2) if speech_dbs else None,
    }


def _extract_subtitles(video_path: Path, streams: list[dict[str, Any]], out_dir: Path) -> list[dict[str, Any]]:
    sub_streams = [s for s in streams if s.get("codec_type") == "subtitle"]
    if not sub_streams:
        return []

    sub_dir = out_dir / "subtitles"
    _reset_dir(sub_dir)
    extracted: list[dict[str, Any]] = []
    ext_map = {
        "ass": ".ass",
        "ssa": ".ass",
        "webvtt": ".vtt",
        "subrip": ".srt",
        "srt": ".srt",
        "mov_text": ".srt",
    }
    for sub_idx, s in enumerate(sub_streams):
        codec = str(s.get("codec_name") or "").lower()
        ext = ext_map.get(codec, ".srt")
        out_sub = sub_dir / f"sub_{sub_idx:02d}{ext}"
        proc = run_cmd(
            [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-i",
                video_path,
                "-map",
                f"0:s:{sub_idx}",
                out_sub,
            ],
            timeout=60,
        )
        if proc.returncode == 0 and out_sub.is_file():
            text = out_sub.read_text(encoding="utf-8", errors="replace")
            extracted.append(
                {
                    "stream_index": s.get("index"),
                    "codec": codec,
                    "path": str(out_sub),
                    "line_count": len(text.splitlines()),
                    "preview": "\n".join(text.splitlines()[:15]),
                }
            )
    return extracted


def _write_review_prompt(manifest: dict[str, Any], out_path: Path) -> None:
    artifacts = manifest["artifacts"]
    pacing = manifest["scene_pacing"]
    lines = [
        "# Chaitanya Showcase Video — Independent Agent-as-Judge Review Prompt",
        "",
        f"**Deliverable Inspected:** `{manifest['video_path']}`",
        f"**Subject Reference Photo:** `{manifest['subject_photo']}`",
        f"**Reference Style Video:** `{REFERENCE_STYLE_SPEC['reference_url']}` (*{REFERENCE_STYLE_SPEC['title']}*)",
        "",
        "## 1. Visual & Audio Artifacts to Inspect",
        f"1. **Subject Comparison Sheet:** `{artifacts['subject_comparison_sheet']}` (left reference photo vs 12 non-black 16:9 frames)",
        f"2. **Full Keyframe Contact Sheet:** `{artifacts['keyframes_contact_sheet']}` ({len(manifest['keyframes'])} evenly spaced frames)",
        f"3. **Scene Cut Frames Directory:** `{artifacts['cuts_dir']}` ({pacing['cut_count']} cuts; mean shot {pacing['mean_shot_sec']}s, median {pacing['median_shot_sec']}s)",
        f"4. **Color & Luminance Trajectory:** `{artifacts['color_profile_plot']}`",
        f"5. **Audio & Speech-Band Timeline:** `{artifacts['audio_timeline_plot']}`",
        f"6. **Machine-Readable Manifest:** `{artifacts['rubric_manifest']}`",
        "",
        "## 2. Independent Review Rubric (Score PASS / FAIL with Evidence)",
        "",
        "### Criterion A — Subject Consistency",
        f"- Inspect `{artifacts['subject_comparison_sheet']}` directly via `read_file`.",
        "- Verify the main character clearly resembles the girl in the reference photo:",
        "  - Pale-pink cat-eye glasses",
        "  - Single black braid over left shoulder",
        "  - Warm medium-tan complexion & grounded Indian realism across scenes",
        "",
        "### Criterion B — Reference Style Alignment (`https://youtu.be/QtYaN5FlaOI`)",
        f"- Pacing stats observed: `{pacing['cut_count']}` cuts (`LOW_PACING_WARNING={pacing['low_pacing_warning']}`), mean `{pacing['mean_shot_sec']}s`, median `{pacing['median_shot_sec']}s`.",
        "- Verify 16:9 widescreen framing, crisp hard/match cuts, dynamic energy at ~14s beat drop, ~1s black breath pause before outro, and color trajectory:",
        "  - `0-15s`: Warm earthy ochre hook/tension",
        "  - `15-39s`: Cool slate-blue crisis & locked-screen scenes",
        "  - `39-52s`: Golden relief + black reset",
        "  - `52-60s`: Stylized Rose-Crimson duotone outro card",
        "",
        "### Criterion C — Hindi/Hinglish Voiceover, Captions & Real-Life Usefulness",
        "- Listen/inspect audio or transcript/captions across `keyframes_contact_sheet.jpg` and `audio_timeline.png`.",
        "- Confirm audible Hindi/Hinglish narration + legible synchronized on-screen captions without unintended dead air.",
        "",
        "### Criterion D — All 5 Chaitanya Ground-Truth Features",
    ]
    for feat in CHAITANYA_FEATURES_GROUND_TRUTH:
        lines.append(f"- **{feat['name']}**: {feat['ground_truth']}")

    lines.extend(
        [
            "",
            "## 3. Verdict Template",
            "Provide a structured verdict (`PASS` or `FAIL`) for Criteria A, B, C, and each of the 5 features in D, citing exact keyframe numbers / timestamps observed.",
            "",
        ]
    )
    out_path.write_text("\n".join(lines), encoding="utf-8")


def extract_review_pack(
    video_path: Path,
    subject_photo: Path,
    out_dir: Path,
    interval_sec: float = 2.0,
    scene_threshold: float = 0.28,
) -> tuple[int, dict[str, Any]]:
    """Generate the full visual/audio review pack and rubric manifest."""
    if not subject_photo.is_file():
        raise InputOrEnvError(f"Subject photo not found: {subject_photo}")

    ok_probe, probe_data, probe_err = ffprobe_json(video_path)
    if not ok_probe or probe_data is None:
        print(f"FAIL [extract_review_pack]: ffprobe failed: {probe_err}", file=sys.stderr)
        return EXIT_FAIL, {"passed": False, "error": probe_err}

    fmt = probe_data.get("format") or {}
    streams = probe_data.get("streams") or []
    duration_sec = safe_float(fmt.get("duration")) or 0.0
    if duration_sec <= 0.0:
        for s in streams:
            d = safe_float(s.get("duration"))
            if d and d > 0.0:
                duration_sec = d
                break

    has_audio = any(s.get("codec_type") == "audio" for s in streams)

    out_dir.mkdir(parents=True, exist_ok=True)
    kf_dir = out_dir / "keyframes"
    cuts_dir = out_dir / "cuts"
    _reset_dir(kf_dir)
    _reset_dir(cuts_dir)

    # 1. Extract evenly spaced keyframes
    kf_proc = run_cmd(
        [
            "ffmpeg",
            "-hide_banner",
            "-y",
            "-i",
            video_path,
            "-vf",
            f"fps=1/{interval_sec},showinfo",
            "-q:v",
            "2",
            kf_dir / "kf_%03d.jpg",
        ],
        timeout=300,
    )
    if kf_proc.returncode != 0:
        print(
            f"FAIL [extract_review_pack]: keyframe extraction failed: {kf_proc.stderr.strip()}",
            file=sys.stderr,
        )
        return EXIT_FAIL, {"passed": False, "error": kf_proc.stderr.strip()}

    kf_files = sorted(kf_dir.glob("kf_*.jpg"))
    if not kf_files:
        print("FAIL [extract_review_pack]: zero keyframes extracted.", file=sys.stderr)
        return EXIT_FAIL, {"passed": False, "error": "Zero keyframes extracted"}

    kf_times = [float(m.group(2)) for m in RE_SHOWINFO.finditer(kf_proc.stderr)]
    keyframe_records: list[dict[str, Any]] = []
    for idx, kpath in enumerate(kf_files):
        ts = kf_times[idx] if idx < len(kf_times) else (idx * interval_sec)
        metrics = _compute_frame_metrics(kpath)
        keyframe_records.append(
            {
                "index": idx + 1,
                "filename": kpath.name,
                "path": str(kpath),
                "timestamp_sec": round(ts, 3),
                **metrics,
            }
        )

    # 2. Detect scene cuts first via null muxer (avoids mjpeg encoder failure on 0-cut videos)
    cuts_probe = run_cmd(
        [
            "ffmpeg",
            "-hide_banner",
            "-y",
            "-i",
            video_path,
            "-vf",
            f"select='gt(scene,{scene_threshold})',showinfo",
            "-f",
            "null",
            "-",
        ],
        timeout=300,
    )
    if cuts_probe.returncode != 0:
        print(
            f"FAIL [extract_review_pack]: scene cut detection failed: {cuts_probe.stderr.strip()}",
            file=sys.stderr,
        )
        return EXIT_FAIL, {"passed": False, "error": cuts_probe.stderr.strip()}

    cut_times = [float(m.group(2)) for m in RE_SHOWINFO.finditer(cuts_probe.stderr)]
    cut_files: list[Path] = []
    if cut_times:
        cuts_proc = run_cmd(
            [
                "ffmpeg",
                "-hide_banner",
                "-y",
                "-i",
                video_path,
                "-vf",
                f"select='gt(scene,{scene_threshold})'",
                "-fps_mode",
                "vfr",
                "-strict",
                "unofficial",
                "-q:v",
                "2",
                cuts_dir / "cut_%03d.jpg",
            ],
            timeout=300,
        )
        if cuts_proc.returncode != 0:
            print(
                f"FAIL [extract_review_pack]: scene cut extraction failed: {cuts_proc.stderr.strip()}",
                file=sys.stderr,
            )
            return EXIT_FAIL, {"passed": False, "error": cuts_proc.stderr.strip()}
        cut_files = sorted(cuts_dir.glob("cut_*.jpg"))
    # Deduplicate/monotonic guard
    boundaries = [0.0] + [t for t in cut_times if 0.0 < t < duration_sec] + [max(duration_sec, 0.001)]
    shot_durations = [round(boundaries[i + 1] - boundaries[i], 3) for i in range(len(boundaries) - 1)]

    cut_records: list[dict[str, Any]] = []
    for idx, cpath in enumerate(cut_files):
        ts = cut_times[idx] if idx < len(cut_times) else None
        cut_records.append(
            {
                "index": idx + 1,
                "filename": cpath.name,
                "path": str(cpath),
                "timestamp_sec": round(ts, 3) if ts is not None else None,
            }
        )

    cut_count = len(cut_times)
    low_pacing_warning = cut_count < 4
    pacing_stats = {
        "scene_threshold": scene_threshold,
        "cut_count": cut_count,
        "shot_count": len(shot_durations),
        "cut_timestamps_sec": [round(t, 3) for t in cut_times],
        "shot_durations_sec": shot_durations,
        "mean_shot_sec": round(statistics.mean(shot_durations), 3) if shot_durations else None,
        "median_shot_sec": round(statistics.median(shot_durations), 3) if shot_durations else None,
        "min_shot_sec": round(min(shot_durations), 3) if shot_durations else None,
        "max_shot_sec": round(max(shot_durations), 3) if shot_durations else None,
        "low_pacing_warning": low_pacing_warning,
        "warning_message": (
            f"LOW_PACING_WARNING: Only {cut_count} scene cut(s) detected (< 4)."
            if low_pacing_warning
            else None
        ),
    }

    # 3. Color & Luminance profile by phase
    phase_defs = [
        ("0-15s", 0.0, 15.0),
        ("15-39s", 15.0, 39.0),
        ("39-52s", 39.0, 52.0),
        ("52-60s", 52.0, max(60.0, duration_sec + 0.01)),
    ]
    phase_summary: dict[str, Any] = {}
    for pname, p0, p1 in phase_defs:
        subset = [
            kf
            for kf in keyframe_records
            if p0 <= kf["timestamp_sec"] < p1
        ]
        if subset:
            phase_summary[pname] = {
                "frame_count": len(subset),
                "mean_r": round(statistics.mean(k["mean_r"] for k in subset), 4),
                "mean_g": round(statistics.mean(k["mean_g"] for k in subset), 4),
                "mean_b": round(statistics.mean(k["mean_b"] for k in subset), 4),
                "mean_luma": round(statistics.mean(k["luma"] for k in subset), 4),
                "mean_sat": round(statistics.mean(k["sat"] for k in subset), 4),
            }
        else:
            phase_summary[pname] = {"frame_count": 0}

    dark_frames = [
        {"filename": k["filename"], "timestamp_sec": k["timestamp_sec"], "luma": k["luma"]}
        for k in keyframe_records
        if k["luma"] < 0.08
    ]

    color_plot_path = out_dir / "color_profile.png"
    _plot_color_profile(keyframe_records, duration_sec, color_plot_path)

    # 4. Subject comparison sheet & full keyframe contact sheet
    subj_sheet_path = out_dir / "subject_comparison_sheet.jpg"
    subj_meta = _make_subject_comparison_sheet(subject_photo, keyframe_records, subj_sheet_path)

    kf_sheet_path = out_dir / "keyframes_contact_sheet.jpg"
    _make_keyframes_contact_sheet(keyframe_records, kf_sheet_path)

    # 5. Audio timeline plot
    audio_plot_path = out_dir / "audio_timeline.png"
    audio_plot_meta = _plot_audio_timeline(
        video_path, has_audio, duration_sec, cut_times, audio_plot_path
    )

    # 6. Soft-subtitle extraction
    subtitles = _extract_subtitles(video_path, streams, out_dir)

    # 7. Rubric manifest + prompt
    manifest_path = out_dir / "rubric_manifest.json"
    prompt_path = out_dir / "REVIEW_PROMPT.md"

    manifest: dict[str, Any] = {
        "tool": "extract_review_pack",
        "passed": True,
        "video_path": str(video_path),
        "subject_photo": str(subject_photo),
        "duration_sec": round(duration_sec, 3),
        "interval_sec": interval_sec,
        "artifacts": {
            "out_dir": str(out_dir),
            "keyframes_dir": str(kf_dir),
            "cuts_dir": str(cuts_dir),
            "subject_comparison_sheet": str(subj_sheet_path),
            "keyframes_contact_sheet": str(kf_sheet_path),
            "color_profile_plot": str(color_plot_path),
            "audio_timeline_plot": str(audio_plot_path),
            "rubric_manifest": str(manifest_path),
            "review_prompt": str(prompt_path),
        },
        "keyframes": keyframe_records,
        "cuts": cut_records,
        "scene_pacing": pacing_stats,
        "color_profile": {
            "phases": phase_summary,
            "dark_frames": dark_frames,
        },
        "subject_comparison": subj_meta,
        "audio_timeline": audio_plot_meta,
        "soft_subtitles": subtitles,
        "rubric": {
            "subject_consistency": SUBJECT_CONSISTENCY_CUES,
            "reference_style_alignment": REFERENCE_STYLE_SPEC,
            "chaitanya_features": CHAITANYA_FEATURES_GROUND_TRUTH,
        },
    }

    manifest_path.write_text(json_dumps(manifest), encoding="utf-8")
    _write_review_prompt(manifest, prompt_path)

    print(f"=== extract_review_pack :: PASS ===")
    print(f"Video: {video_path}")
    print(f"Out dir: {out_dir}")
    print(f"  Keyframes: {len(keyframe_records)} -> {kf_sheet_path}")
    print(
        f"  Scene cuts: {cut_count} (mean={pacing_stats['mean_shot_sec']}s, "
        f"median={pacing_stats['median_shot_sec']}s)"
    )
    if low_pacing_warning:
        print(f"  [WARN] {pacing_stats['warning_message']}")
    print(f"  Subject comparison sheet: {subj_sheet_path}")
    print(f"  Color profile plot: {color_plot_path}")
    print(f"  Audio timeline plot: {audio_plot_path}")
    print(f"  Review prompt: {prompt_path}")

    return EXIT_PASS, manifest


def json_dumps(obj: Any) -> str:
    import json

    return json.dumps(obj, indent=2) + "\n"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Extract keyframes, scene cuts, color/audio profiles, subject sheet, and Agent-as-Judge rubric pack."
    )
    parser.add_argument("--video", type=Path, default=None)
    parser.add_argument("--promo-dir", type=Path, default=DEFAULT_PROMO_DIR)
    parser.add_argument("--subject-photo", type=Path, default=DEFAULT_SUBJECT_PHOTO)
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_REVIEW_OUT_DIR)
    parser.add_argument("--interval-sec", type=float, default=2.0)
    parser.add_argument("--scene-threshold", type=float, default=0.28)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        require_binaries("ffmpeg", "ffprobe")
        video_path = discover_deliverable_mp4(args.promo_dir, args.video)
        code, _ = extract_review_pack(
            video_path=video_path,
            subject_photo=args.subject_photo,
            out_dir=args.out_dir,
            interval_sec=args.interval_sec,
            scene_threshold=args.scene_threshold,
        )
        return code
    except InputOrEnvError as exc:
        print(f"ERROR [extract_review_pack]: {exc}", file=sys.stderr)
        return EXIT_INPUT_OR_ENV


if __name__ == "__main__":
    sys.exit(main())
