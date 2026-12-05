#!/usr/bin/env python3
"""Opaque-box audio continuity, loudness, silence, and speech-band verification."""

from __future__ import annotations

import argparse
import math
import re
import sys
import tempfile
import wave
from pathlib import Path
from typing import Any

import numpy as np
from scipy.signal import butter, sosfilt

from common import (
    DEFAULT_PROMO_DIR,
    EXIT_FAIL,
    EXIT_INPUT_OR_ENV,
    EXIT_PASS,
    InputOrEnvError,
    discover_deliverable_mp4,
    emit_report,
    ffprobe_json,
    make_check,
    require_binaries,
    run_cmd,
    safe_float,
)

SAMPLE_RATE = 48000
RE_MEAN_VOL = re.compile(r"mean_volume:\s*(-?\d+(?:\.\d+)?|-inf)\s*dB", re.IGNORECASE)
RE_MAX_VOL = re.compile(r"max_volume:\s*(-?\d+(?:\.\d+)?|-inf)\s*dB", re.IGNORECASE)
RE_EBUR_I = re.compile(r"I:\s*(-?\d+(?:\.\d+)?|-inf)\s*LUFS", re.IGNORECASE)
RE_EBUR_LRA = re.compile(r"LRA:\s*(-?\d+(?:\.\d+)?)\s*LU", re.IGNORECASE)
RE_EBUR_PEAK = re.compile(r"Peak:\s*(-?\d+(?:\.\d+)?|-inf)\s*dB(?:FS|TP)?", re.IGNORECASE)
RE_SILENCE_START = re.compile(r"silence_start:\s*([0-9]+(?:\.[0-9]+)?)")
RE_SILENCE_END = re.compile(
    r"silence_end:\s*([0-9]+(?:\.[0-9]+)?)\s*\|\s*silence_duration:\s*([0-9]+(?:\.[0-9]+)?)"
)


def _parse_db(token: str) -> float:
    return float("-inf") if token.lower() == "-inf" else float(token)


def _json_safe_db(val: float | None) -> float | str | None:
    if val is None:
        return None
    if math.isinf(val):
        return "-inf" if val < 0 else "inf"
    if math.isnan(val):
        return None
    return round(val, 3)


def _rms_db(samples: np.ndarray) -> float:
    if samples.size == 0:
        return float("-inf")
    rms = float(np.sqrt(np.mean(np.square(samples, dtype=np.float64))))
    if rms <= 1e-12:
        return -240.0
    return 20.0 * math.log10(rms)


def _decode_mono_wav(video_path: Path, wav_path: Path) -> np.ndarray:
    """Decode audio stream to normalized float64 mono 48kHz PCM."""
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
        raise RuntimeError(f"Failed to decode WAV: {proc.stderr.strip()}")
    with wave.open(str(wav_path), "rb") as wf:
        sampwidth = wf.getsampwidth()
        nframes = wf.getnframes()
        raw = wf.readframes(nframes)
    if sampwidth == 2:
        arr = np.frombuffer(raw, dtype=np.int16).astype(np.float64) / 32768.0
    elif sampwidth == 4:
        arr = np.frombuffer(raw, dtype=np.int32).astype(np.float64) / 2147483648.0
    elif sampwidth == 1:
        arr = (np.frombuffer(raw, dtype=np.uint8).astype(np.float64) - 128.0) / 128.0
    else:
        raise RuntimeError(f"Unsupported WAV sample width: {sampwidth}")
    return arr


def _build_windows(total_samples: int, sr: int, window_sec: float) -> list[tuple[int, int]]:
    """Build 5s window sample slices covering 100% of timeline, avoiding tiny <1s tails."""
    if total_samples <= 0:
        return []
    win_samples = max(1, int(round(window_sec * sr)))
    if total_samples <= win_samples:
        return [(0, total_samples)]

    windows: list[tuple[int, int]] = []
    start = 0
    while start + win_samples <= total_samples:
        windows.append((start, start + win_samples))
        start += win_samples

    rem = total_samples - start
    if rem > 0:
        if rem >= sr:  # >= 1.0s tail -> standalone final window
            windows.append((start, total_samples))
        else:  # < 1.0s tail -> evaluate [dur - window_sec, dur]
            windows.append((max(0, total_samples - win_samples), total_samples))
    return windows


def verify_audio(
    video_path: Path,
    min_lufs: float = -22.0,
    max_lufs: float = -10.0,
    max_true_peak: float = 0.0,
    min_mean_db: float = -40.0,
    silence_noise_db: float = -45.0,
    max_silence_sec: float = 1.5,
    window_sec: float = 5.0,
    min_window_rms_db: float = -50.0,
    min_speech_window_db: float = -42.0,
    min_speech_window_ratio: float = 0.70,
    min_overall_speech_db: float = -35.0,
) -> tuple[int, dict[str, Any]]:
    """Run FFmpeg loudness/silence filters and scipy speech/BGM band window checks."""
    checks: list[dict[str, Any]] = []
    warnings: list[str] = []
    metrics: dict[str, Any] = {}

    ok_probe, probe_data, probe_err = ffprobe_json(video_path)
    if not ok_probe or probe_data is None:
        checks.append(
            make_check("audio_stream_present", False, f"ffprobe failed: {probe_err}")
        )
        return EXIT_FAIL, {
            "tool": "verify_audio",
            "video_path": str(video_path),
            "passed": False,
            "checks": checks,
            "warnings": warnings,
            "metrics": metrics,
        }

    fmt = probe_data.get("format") or {}
    streams = probe_data.get("streams") or []
    vstreams = [
        s
        for s in streams
        if s.get("codec_type") == "video"
        and (s.get("disposition") or {}).get("attached_pic", 0) != 1
    ]
    astreams = [s for s in streams if s.get("codec_type") == "audio"]

    if not astreams:
        checks.append(make_check("audio_stream_present", False, "No audio stream found"))
        return EXIT_FAIL, {
            "tool": "verify_audio",
            "video_path": str(video_path),
            "passed": False,
            "checks": checks,
            "warnings": warnings,
            "metrics": metrics,
        }

    fmt_dur = safe_float(fmt.get("duration"))
    v_dur = safe_float(vstreams[0].get("duration")) if vstreams else None
    a_dur = safe_float(astreams[0].get("duration")) if astreams else None
    total_duration = a_dur if a_dur is not None else (fmt_dur or 0.0)
    metrics["audio_duration_sec"] = total_duration

    align_ok = total_duration > 0.0
    align_detail = f"audio_duration={total_duration:.3f}s"
    if v_dur is not None and a_dur is not None and abs(v_dur - a_dur) > 2.0:
        align_ok = False
        align_detail += f", |v_dur - a_dur|={abs(v_dur - a_dur):.3f}s > 2.0s"
    checks.append(
        make_check(
            "audio_stream_and_alignment",
            align_ok,
            align_detail,
            expected="audio duration > 0 and |v_dur - a_dur| <= 2.0s",
            actual=total_duration,
        )
    )

    # 1. volumedetect
    vol_proc = run_cmd(
        [
            "ffmpeg",
            "-hide_banner",
            "-nostats",
            "-i",
            video_path,
            "-vn",
            "-af",
            "volumedetect",
            "-f",
            "null",
            "-",
        ],
        timeout=180,
    )
    m_mean = RE_MEAN_VOL.search(vol_proc.stderr)
    m_max = RE_MAX_VOL.search(vol_proc.stderr)
    mean_vol = _parse_db(m_mean.group(1)) if m_mean else None
    max_vol = _parse_db(m_max.group(1)) if m_max else None
    metrics["volumedetect_mean_db"] = _json_safe_db(mean_vol)
    metrics["volumedetect_max_db"] = _json_safe_db(max_vol)

    vol_ok = (
        vol_proc.returncode == 0
        and mean_vol is not None
        and not math.isinf(mean_vol)
        and mean_vol > min_mean_db
        and max_vol is not None
        and not math.isinf(max_vol)
        and max_vol <= max_true_peak
    )
    checks.append(
        make_check(
            "volumedetect",
            vol_ok,
            f"mean_volume={_json_safe_db(mean_vol)} dB, max_volume={_json_safe_db(max_vol)} dB",
            expected=f"mean > {min_mean_db} dB and max <= {max_true_peak} dB",
            actual={"mean_db": _json_safe_db(mean_vol), "max_db": _json_safe_db(max_vol)},
        )
    )

    # 2. ebur128
    ebur_proc = run_cmd(
        [
            "ffmpeg",
            "-hide_banner",
            "-nostats",
            "-i",
            video_path,
            "-vn",
            "-af",
            "ebur128=peak=true",
            "-f",
            "null",
            "-",
        ],
        timeout=180,
    )
    summary_text = (
        ebur_proc.stderr.split("Summary:")[-1]
        if "Summary:" in ebur_proc.stderr
        else ""
    )
    m_i = RE_EBUR_I.search(summary_text)
    m_lra = RE_EBUR_LRA.search(summary_text)
    m_pk = RE_EBUR_PEAK.search(summary_text)

    lufs = _parse_db(m_i.group(1)) if m_i else None
    lra = float(m_lra.group(1)) if m_lra else None
    true_peak = _parse_db(m_pk.group(1)) if m_pk else None
    metrics["ebur128_lufs"] = _json_safe_db(lufs)
    metrics["ebur128_lra_lu"] = lra
    metrics["ebur128_true_peak_db"] = _json_safe_db(true_peak)

    lufs_ok = (
        ebur_proc.returncode == 0
        and lufs is not None
        and not math.isinf(lufs)
        and (min_lufs <= lufs <= max_lufs)
    )
    checks.append(
        make_check(
            "loudness_lufs",
            lufs_ok,
            f"Integrated loudness I={_json_safe_db(lufs)} LUFS (LRA={lra} LU)",
            expected=f"[{min_lufs}, {max_lufs}] LUFS",
            actual=_json_safe_db(lufs),
        )
    )

    peak_ok = (
        ebur_proc.returncode == 0
        and true_peak is not None
        and not math.isinf(true_peak)
        and true_peak <= max_true_peak
    )
    checks.append(
        make_check(
            "true_peak",
            peak_ok,
            f"True peak={_json_safe_db(true_peak)} dBFS",
            expected=f"<= {max_true_peak} dBFS",
            actual=_json_safe_db(true_peak),
        )
    )

    # 3. silencedetect (including trailing silence at EOF)
    sil_proc = run_cmd(
        [
            "ffmpeg",
            "-hide_banner",
            "-nostats",
            "-i",
            video_path,
            "-vn",
            "-af",
            f"silencedetect=noise={silence_noise_db}dB:d={max_silence_sec}",
            "-f",
            "null",
            "-",
        ],
        timeout=180,
    )
    starts = [float(m.group(1)) for m in RE_SILENCE_START.finditer(sil_proc.stderr)]
    ends = [
        (float(m.group(1)), float(m.group(2)))
        for m in RE_SILENCE_END.finditer(sil_proc.stderr)
    ]

    silence_intervals: list[dict[str, float]] = []
    for idx, (end_t, dur_t) in enumerate(ends):
        start_t = starts[idx] if idx < len(starts) else max(0.0, end_t - dur_t)
        silence_intervals.append(
            {
                "start_sec": round(start_t, 3),
                "end_sec": round(end_t, 3),
                "duration_sec": round(dur_t, 3),
                "trailing_eof": False,
            }
        )
    if len(starts) > len(ends):
        tail_start = starts[-1]
        tail_dur = max(0.0, total_duration - tail_start)
        silence_intervals.append(
            {
                "start_sec": round(tail_start, 3),
                "end_sec": round(total_duration, 3),
                "duration_sec": round(tail_dur, 3),
                "trailing_eof": True,
            }
        )

    bad_silences = [iv for iv in silence_intervals if iv["duration_sec"] > max_silence_sec]
    metrics["silence_intervals"] = silence_intervals
    checks.append(
        make_check(
            "silence_gaps",
            sil_proc.returncode == 0 and len(bad_silences) == 0,
            f"Found {len(bad_silences)} silence interval(s) > {max_silence_sec}s"
            + (f": {bad_silences}" if bad_silences else " (0 dead-air gaps)"),
            expected=f"0 intervals > {max_silence_sec}s below {silence_noise_db} dB",
            actual=len(bad_silences),
        )
    )

    # 4. Decoded PCM 5s windowed full-band, speech-band (300-3400Hz), and BGM-band (20-280Hz)
    with tempfile.TemporaryDirectory(prefix="chaitanya_audio_wav_") as tmpdir:
        wav_path = Path(tmpdir) / "mono48k.wav"
        samples = _decode_mono_wav(video_path, wav_path)

    wav_dur = samples.size / float(SAMPLE_RATE)
    metrics["decoded_wav_duration_sec"] = round(wav_dur, 3)

    sos_speech = butter(4, [300.0, 3400.0], btype="bandpass", fs=SAMPLE_RATE, output="sos")
    sos_bgm = butter(4, [20.0, 280.0], btype="bandpass", fs=SAMPLE_RATE, output="sos")
    speech_sig = sosfilt(sos_speech, samples)
    bgm_sig = sosfilt(sos_bgm, samples)

    overall_full_db = _rms_db(samples)
    overall_speech_db = _rms_db(speech_sig)
    overall_bgm_db = _rms_db(bgm_sig)
    metrics["overall_full_rms_db"] = _json_safe_db(overall_full_db)
    metrics["overall_speech_band_rms_db"] = _json_safe_db(overall_speech_db)
    metrics["overall_bgm_low_band_rms_db"] = _json_safe_db(overall_bgm_db)

    win_slices = _build_windows(samples.size, SAMPLE_RATE, window_sec)
    window_stats: list[dict[str, Any]] = []
    for idx, (s0, s1) in enumerate(win_slices):
        t0 = s0 / float(SAMPLE_RATE)
        t1 = s1 / float(SAMPLE_RATE)
        full_db = _rms_db(samples[s0:s1])
        sp_db = _rms_db(speech_sig[s0:s1])
        bg_db = _rms_db(bgm_sig[s0:s1])
        window_stats.append(
            {
                "window_index": idx,
                "start_sec": round(t0, 3),
                "end_sec": round(t1, 3),
                "full_rms_db": _json_safe_db(full_db),
                "speech_band_rms_db": _json_safe_db(sp_db),
                "bgm_low_band_rms_db": _json_safe_db(bg_db),
                "full_ok": full_db >= min_window_rms_db,
                "speech_active": sp_db >= min_speech_window_db,
            }
        )
    metrics["windows"] = window_stats

    n_win = len(window_stats)
    full_pass_count = sum(1 for w in window_stats if w["full_ok"])
    speech_pass_count = sum(1 for w in window_stats if w["speech_active"])
    speech_ratio = (speech_pass_count / n_win) if n_win > 0 else 0.0
    metrics["window_count"] = n_win
    metrics["speech_active_window_ratio"] = round(speech_ratio, 4)

    cont_ok = n_win > 0 and full_pass_count == n_win
    checks.append(
        make_check(
            "window_continuity",
            cont_ok,
            f"{full_pass_count}/{n_win} windows >= {min_window_rms_db} dBFS full-band RMS",
            expected=f"100% of {window_sec}s windows >= {min_window_rms_db} dBFS",
            actual=f"{full_pass_count}/{n_win}",
        )
    )

    sp_ratio_ok = n_win > 0 and speech_ratio >= min_speech_window_ratio
    checks.append(
        make_check(
            "speech_band_window_ratio",
            sp_ratio_ok,
            f"{speech_pass_count}/{n_win} ({speech_ratio:.1%}) windows have 300-3400 Hz RMS >= {min_speech_window_db} dBFS",
            expected=f">= {min_speech_window_ratio:.0%}",
            actual=round(speech_ratio, 4),
        )
    )

    # Check >= 1 active speech window overlapping each third of timeline
    thirds_active = [False, False, False]
    if wav_dur > 0.0:
        t_third = wav_dur / 3.0
        for w in window_stats:
            if not w["speech_active"]:
                continue
            ws, we = w["start_sec"], w["end_sec"]
            for ti in range(3):
                ts = ti * t_third
                te = (ti + 1) * t_third
                if we > ts and ws < te:
                    thirds_active[ti] = True
    metrics["speech_active_thirds"] = thirds_active
    thirds_ok = all(thirds_active)
    checks.append(
        make_check(
            "speech_band_thirds_coverage",
            thirds_ok,
            f"Active speech-band coverage across thirds [T1, T2, T3]: {thirds_active}",
            expected=[True, True, True],
            actual=thirds_active,
        )
    )

    overall_sp_ok = overall_speech_db >= min_overall_speech_db
    checks.append(
        make_check(
            "speech_band_overall",
            overall_sp_ok,
            f"Overall 300-3400 Hz speech-band RMS={_json_safe_db(overall_speech_db)} dBFS",
            expected=f">= {min_overall_speech_db} dBFS",
            actual=_json_safe_db(overall_speech_db),
        )
    )

    overall_passed = all(c["passed"] for c in checks)
    report = {
        "tool": "verify_audio",
        "video_path": str(video_path),
        "passed": overall_passed,
        "checks": checks,
        "warnings": warnings,
        "metrics": metrics,
    }
    return (EXIT_PASS if overall_passed else EXIT_FAIL), report


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Verify loudness, peak, dead-air silence, and windowed BGM/speech-band energy."
    )
    parser.add_argument("--video", type=Path, default=None)
    parser.add_argument("--promo-dir", type=Path, default=DEFAULT_PROMO_DIR)
    parser.add_argument("--min-lufs", type=float, default=-22.0)
    parser.add_argument("--max-lufs", type=float, default=-10.0)
    parser.add_argument("--max-true-peak", type=float, default=0.0)
    parser.add_argument("--min-mean-db", type=float, default=-40.0)
    parser.add_argument("--silence-noise-db", type=float, default=-45.0)
    parser.add_argument("--max-silence-sec", type=float, default=1.5)
    parser.add_argument("--window-sec", type=float, default=5.0)
    parser.add_argument("--min-window-rms-db", type=float, default=-50.0)
    parser.add_argument("--min-speech-window-db", type=float, default=-42.0)
    parser.add_argument("--min-speech-window-ratio", type=float, default=0.70)
    parser.add_argument("--min-overall-speech-db", type=float, default=-35.0)
    parser.add_argument("--json-out", type=Path, default=None)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        require_binaries("ffmpeg", "ffprobe")
        video_path = discover_deliverable_mp4(args.promo_dir, args.video)
        code, report = verify_audio(
            video_path=video_path,
            min_lufs=args.min_lufs,
            max_lufs=args.max_lufs,
            max_true_peak=args.max_true_peak,
            min_mean_db=args.min_mean_db,
            silence_noise_db=args.silence_noise_db,
            max_silence_sec=args.max_silence_sec,
            window_sec=args.window_sec,
            min_window_rms_db=args.min_window_rms_db,
            min_speech_window_db=args.min_speech_window_db,
            min_speech_window_ratio=args.min_speech_window_ratio,
            min_overall_speech_db=args.min_overall_speech_db,
        )
        emit_report(report, args.json_out)
        return code
    except InputOrEnvError as exc:
        print(f"ERROR [verify_audio]: {exc}", file=sys.stderr)
        return EXIT_INPUT_OR_ENV


if __name__ == "__main__":
    sys.exit(main())
