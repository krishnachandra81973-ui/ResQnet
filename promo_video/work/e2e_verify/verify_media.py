#!/usr/bin/env python3
"""Opaque-box container, stream, duration, aspect ratio, FPS, and decode verification."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import Any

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
    parse_fraction,
    require_binaries,
    run_cmd,
    safe_float,
)


def _extract_rotation_deg(stream: dict[str, Any]) -> float:
    """Return stream rotation in degrees from tags or display matrix side data."""
    tags = stream.get("tags") or {}
    if isinstance(tags, dict) and "rotate" in tags:
        rot = safe_float(tags.get("rotate"))
        if rot is not None:
            return rot
    for sd in stream.get("side_data_list") or []:
        if not isinstance(sd, dict):
            continue
        if "rotation" in sd:
            rot = safe_float(sd.get("rotation"))
            if rot is not None:
                return rot
    return 0.0


def _compute_effective_geometry(stream: dict[str, Any]) -> tuple[int, int, float | None, float]:
    """Return (eff_width, eff_height, eff_dar, rotation_deg) accounting for rotation."""
    coded_w = int(stream.get("width") or 0)
    coded_h = int(stream.get("height") or 0)
    rot_deg = _extract_rotation_deg(stream)
    is_quarter_turn = (round(abs(rot_deg)) % 180) == 90

    sar = parse_fraction(stream.get("sample_aspect_ratio"))
    if sar is None or sar <= 0.0:
        sar = 1.0

    dar = parse_fraction(stream.get("display_aspect_ratio"))
    if dar is None or dar <= 0.0:
        if coded_w > 0 and coded_h > 0:
            dar = (coded_w * sar) / float(coded_h)
        else:
            dar = None

    if is_quarter_turn:
        eff_w, eff_h = coded_h, coded_w
        eff_dar = (1.0 / dar) if (dar is not None and dar > 0.0) else None
    else:
        eff_w, eff_h = coded_w, coded_h
        eff_dar = dar

    return eff_w, eff_h, eff_dar, rot_deg


def _resolve_target_dar(expected_dar_str: str, ref_video: Path | None) -> tuple[float, str]:
    """Resolve target DAR either from --ref-video or --expected-dar."""
    if ref_video is not None:
        if not ref_video.is_file():
            raise InputOrEnvError(f"Reference video not found: {ref_video}")
        ok, data, err = ffprobe_json(ref_video)
        if not ok or data is None:
            raise InputOrEnvError(f"Unable to probe reference video {ref_video}: {err}")
        vstreams = [
            s
            for s in (data.get("streams") or [])
            if s.get("codec_type") == "video"
            and (s.get("disposition") or {}).get("attached_pic", 0) != 1
        ]
        if not vstreams:
            raise InputOrEnvError(f"No valid video stream in reference video: {ref_video}")
        _, _, ref_dar, _ = _compute_effective_geometry(vstreams[0])
        if ref_dar is None or ref_dar <= 0.0:
            raise InputOrEnvError(f"Could not determine DAR for reference video: {ref_video}")
        return ref_dar, f"ref-video ({ref_dar:.5f})"

    parsed = parse_fraction(expected_dar_str)
    if parsed is None or parsed <= 0.0:
        raise InputOrEnvError(f"Invalid --expected-dar value: {expected_dar_str}")
    return parsed, f"{expected_dar_str} ({parsed:.5f})"


def verify_media(
    video_path: Path,
    ref_video: Path | None = None,
    min_dur: float = 55.0,
    max_dur: float = 65.0,
    expected_dar: str = "16:9",
    dar_tol: float = 0.01,
    min_fps: float = 23.5,
    max_fps: float = 24.5,
) -> tuple[int, dict[str, Any]]:
    """Run all deterministic media container, stream, geometry, and decode checks."""
    checks: list[dict[str, Any]] = []
    warnings: list[str] = []
    metrics: dict[str, Any] = {}

    target_dar, target_dar_label = _resolve_target_dar(expected_dar, ref_video)

    size_bytes = video_path.stat().st_size
    metrics["size_bytes"] = size_bytes
    checks.append(
        make_check(
            "file_non_empty",
            size_bytes > 0,
            f"File size is {size_bytes} bytes",
            expected="> 0 bytes",
            actual=size_bytes,
        )
    )

    ok_probe, probe_data, probe_err = ffprobe_json(video_path)
    checks.append(
        make_check(
            "ffprobe_container",
            ok_probe and probe_data is not None,
            "ffprobe parsed container and streams cleanly"
            if ok_probe
            else f"ffprobe failed: {probe_err}",
        )
    )

    if not ok_probe or probe_data is None:
        # Still attempt ffmpeg decode check so failure cause is fully documented
        dec_proc = run_cmd(
            ["ffmpeg", "-v", "error", "-i", video_path, "-f", "null", "-"],
            timeout=180,
        )
        dec_err = dec_proc.stderr.strip()
        checks.append(
            make_check(
                "decode_integrity",
                dec_proc.returncode == 0 and dec_err == "",
                "Full decode returned 0 with empty stderr"
                if (dec_proc.returncode == 0 and dec_err == "")
                else f"ffmpeg decode failed (rc={dec_proc.returncode}): {dec_err[:300]}",
            )
        )
        report = {
            "tool": "verify_media",
            "video_path": str(video_path),
            "passed": False,
            "checks": checks,
            "warnings": warnings,
            "metrics": metrics,
        }
        return EXIT_FAIL, report

    fmt = probe_data.get("format") or {}
    streams = probe_data.get("streams") or []

    vstreams = [
        s
        for s in streams
        if s.get("codec_type") == "video"
        and (s.get("disposition") or {}).get("attached_pic", 0) != 1
    ]
    astreams = [s for s in streams if s.get("codec_type") == "audio"]

    # Duration checks (format + stream alignment)
    fmt_dur = safe_float(fmt.get("duration"))
    v_dur = safe_float(vstreams[0].get("duration")) if vstreams else None
    a_dur = safe_float(astreams[0].get("duration")) if astreams else None
    metrics["format_duration_sec"] = fmt_dur
    metrics["video_duration_sec"] = v_dur
    metrics["audio_duration_sec"] = a_dur

    dur_reasons: list[str] = []
    if fmt_dur is None:
        dur_reasons.append("format.duration missing")
    elif not (min_dur <= fmt_dur <= max_dur):
        dur_reasons.append(f"format.duration={fmt_dur:.3f}s outside [{min_dur}, {max_dur}]")

    if v_dur is not None and not (min_dur <= v_dur <= max_dur):
        dur_reasons.append(f"video.duration={v_dur:.3f}s outside [{min_dur}, {max_dur}]")
    if a_dur is not None and not (min_dur <= a_dur <= max_dur):
        dur_reasons.append(f"audio.duration={a_dur:.3f}s outside [{min_dur}, {max_dur}]")
    if v_dur is not None and a_dur is not None and abs(v_dur - a_dur) > 2.0:
        dur_reasons.append(f"|v_dur - a_dur|={abs(v_dur - a_dur):.3f}s > 2.0s")

    checks.append(
        make_check(
            "duration",
            len(dur_reasons) == 0,
            f"format={fmt_dur:.3f}s, video={v_dur}, audio={a_dur}"
            if fmt_dur is not None and not dur_reasons
            else "; ".join(dur_reasons),
            expected=f"[{min_dur}, {max_dur}]s",
            actual=fmt_dur,
        )
    )

    # Video stream checks
    has_video = len(vstreams) >= 1
    checks.append(
        make_check(
            "video_stream_present",
            has_video,
            f"Found {len(vstreams)} non-attached-pic video stream(s)",
            expected=">= 1",
            actual=len(vstreams),
        )
    )

    if has_video:
        vs = vstreams[0]
        codec_name = str(vs.get("codec_name") or "").lower()
        pix_fmt = str(vs.get("pix_fmt") or "")
        metrics["video_codec"] = codec_name
        metrics["pix_fmt"] = pix_fmt
        if pix_fmt and pix_fmt != "yuv420p":
            warnings.append(f"Video pixel format is '{pix_fmt}' (recommended 'yuv420p').")

        checks.append(
            make_check(
                "video_codec",
                codec_name in {"h264", "hevc"},
                f"codec={codec_name}, pix_fmt={pix_fmt}",
                expected=["h264", "hevc"],
                actual=codec_name,
            )
        )

        eff_w, eff_h, eff_dar, rot_deg = _compute_effective_geometry(vs)
        metrics["effective_width"] = eff_w
        metrics["effective_height"] = eff_h
        metrics["effective_dar"] = round(eff_dar, 5) if eff_dar is not None else None
        metrics["rotation_deg"] = rot_deg

        res_ok = eff_w > eff_h and eff_w >= 1280 and eff_h >= 720
        checks.append(
            make_check(
                "video_orientation_and_resolution",
                res_ok,
                f"{eff_w}x{eff_h} (rotation={rot_deg} deg)",
                expected="landscape width > height and >= 1280x720",
                actual=f"{eff_w}x{eff_h}",
            )
        )

        dar_diff_rel = (
            abs(eff_dar - target_dar) / target_dar
            if (eff_dar is not None and target_dar > 0.0)
            else None
        )
        dar_ok = dar_diff_rel is not None and dar_diff_rel <= dar_tol
        checks.append(
            make_check(
                "aspect_ratio",
                dar_ok,
                f"DAR={eff_dar:.5f} vs target {target_dar_label} (rel_err={dar_diff_rel:.4%})"
                if eff_dar is not None and dar_diff_rel is not None
                else "Unable to compute DAR",
                expected=f"{target_dar_label} +/- {dar_tol:.1%}",
                actual=round(eff_dar, 5) if eff_dar is not None else None,
            )
        )

        avg_fps = parse_fraction(vs.get("avg_frame_rate"))
        r_fps = parse_fraction(vs.get("r_frame_rate"))
        fps = avg_fps if (avg_fps is not None and avg_fps > 0.0) else r_fps
        metrics["avg_frame_rate"] = vs.get("avg_frame_rate")
        metrics["r_frame_rate"] = vs.get("r_frame_rate")
        metrics["fps"] = round(fps, 4) if fps is not None else None

        fps_ok = fps is not None and (min_fps <= fps <= max_fps)
        checks.append(
            make_check(
                "frame_rate",
                fps_ok,
                f"fps={fps:.3f} (avg_frame_rate={vs.get('avg_frame_rate')}, r_frame_rate={vs.get('r_frame_rate')})"
                if fps is not None
                else "Frame rate unavailable",
                expected=f"[{min_fps}, {max_fps}] fps",
                actual=round(fps, 4) if fps is not None else None,
            )
        )

    # Audio stream checks
    has_audio = len(astreams) >= 1
    if not has_audio:
        checks.append(
            make_check(
                "audio_stream",
                False,
                "No audio stream found",
                expected=">= 1 stereo audio stream (>= 44100 Hz)",
                actual=0,
            )
        )
    else:
        aus = astreams[0]
        channels = int(aus.get("channels") or 0)
        sample_rate = int(aus.get("sample_rate") or 0)
        a_codec = str(aus.get("codec_name") or "")
        metrics["audio_codec"] = a_codec
        metrics["audio_channels"] = channels
        metrics["audio_sample_rate"] = sample_rate
        audio_ok = channels >= 2 and sample_rate >= 44100
        checks.append(
            make_check(
                "audio_stream",
                audio_ok,
                f"codec={a_codec}, channels={channels}, sample_rate={sample_rate} Hz",
                expected="channels >= 2 and sample_rate >= 44100 Hz",
                actual={"channels": channels, "sample_rate": sample_rate},
            )
        )

    # Full-stream decode integrity check
    dec_proc = run_cmd(
        ["ffmpeg", "-v", "error", "-i", video_path, "-f", "null", "-"],
        timeout=300,
    )
    dec_err = dec_proc.stderr.strip()
    decode_ok = dec_proc.returncode == 0 and dec_err == ""
    checks.append(
        make_check(
            "decode_integrity",
            decode_ok,
            "Full decode returned 0 with zero errors"
            if decode_ok
            else f"Decode errors (rc={dec_proc.returncode}): {dec_err[:300]}",
        )
    )

    overall_passed = all(c["passed"] for c in checks)
    report = {
        "tool": "verify_media",
        "video_path": str(video_path),
        "passed": overall_passed,
        "checks": checks,
        "warnings": warnings,
        "metrics": metrics,
    }
    return (EXIT_PASS if overall_passed else EXIT_FAIL), report


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Verify container, duration, DAR, FPS, stereo audio, and full decode integrity."
    )
    parser.add_argument("--video", type=Path, default=None, help="Explicit MP4 path.")
    parser.add_argument(
        "--promo-dir",
        type=Path,
        default=DEFAULT_PROMO_DIR,
        help="Promo directory to scan top-level *.mp4 if --video is omitted.",
    )
    parser.add_argument(
        "--ref-video",
        type=Path,
        default=None,
        help="Optional reference video whose DAR overrides --expected-dar.",
    )
    parser.add_argument("--min-dur", type=float, default=55.0)
    parser.add_argument("--max-dur", type=float, default=65.0)
    parser.add_argument("--expected-dar", type=str, default="16:9")
    parser.add_argument("--dar-tol", type=float, default=0.01)
    parser.add_argument("--min-fps", type=float, default=23.5)
    parser.add_argument("--max-fps", type=float, default=24.5)
    parser.add_argument("--json-out", type=Path, default=None)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        require_binaries("ffmpeg", "ffprobe")
        video_path = discover_deliverable_mp4(args.promo_dir, args.video)
        code, report = verify_media(
            video_path=video_path,
            ref_video=args.ref_video,
            min_dur=args.min_dur,
            max_dur=args.max_dur,
            expected_dar=args.expected_dar,
            dar_tol=args.dar_tol,
            min_fps=args.min_fps,
            max_fps=args.max_fps,
        )
        emit_report(report, args.json_out)
        return code
    except InputOrEnvError as exc:
        print(f"ERROR [verify_media]: {exc}", file=sys.stderr)
        return EXIT_INPUT_OR_ENV


if __name__ == "__main__":
    sys.exit(main())
