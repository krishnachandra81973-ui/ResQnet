#!/usr/bin/env python3
"""Unified E2E verification runner executing media, audio, and review-pack extraction."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from common import (
    DEFAULT_PROMO_DIR,
    DEFAULT_REVIEW_OUT_DIR,
    DEFAULT_SUBJECT_PHOTO,
    EXIT_FAIL,
    EXIT_INPUT_OR_ENV,
    EXIT_PASS,
    InputOrEnvError,
    discover_deliverable_mp4,
    emit_report,
    require_binaries,
)
from extract_review_pack import extract_review_pack
from verify_audio import verify_audio
from verify_media import verify_media


def run_all(
    video_path: Path,
    subject_photo: Path,
    out_dir: Path,
    json_dir: Path | None = None,
    ref_video: Path | None = None,
    interval_sec: float = 2.0,
    scene_threshold: float = 0.28,
) -> tuple[int, dict[str, Any]]:
    """Execute verify_media, verify_audio, and extract_review_pack and aggregate results."""
    report_dir = json_dir if json_dir is not None else out_dir
    report_dir.mkdir(parents=True, exist_ok=True)

    media_code, media_report = verify_media(video_path=video_path, ref_video=ref_video)
    emit_report(media_report, report_dir / "media_report.json")

    audio_code, audio_report = verify_audio(video_path=video_path)
    emit_report(audio_report, report_dir / "audio_report.json")

    extract_code, extract_manifest = extract_review_pack(
        video_path=video_path,
        subject_photo=subject_photo,
        out_dir=out_dir,
        interval_sec=interval_sec,
        scene_threshold=scene_threshold,
    )

    all_passed = (media_code == 0) and (audio_code == 0) and (extract_code == 0)
    if EXIT_INPUT_OR_ENV in (media_code, audio_code, extract_code):
        final_code = EXIT_INPUT_OR_ENV
    elif all_passed:
        final_code = EXIT_PASS
    else:
        final_code = EXIT_FAIL

    summary: dict[str, Any] = {
        "tool": "run_e2e",
        "video_path": str(video_path),
        "subject_photo": str(subject_photo),
        "out_dir": str(out_dir),
        "json_dir": str(report_dir),
        "passed": all_passed,
        "exit_code": final_code,
        "stages": {
            "verify_media": {"exit_code": media_code, "passed": media_code == 0},
            "verify_audio": {"exit_code": audio_code, "passed": audio_code == 0},
            "extract_review_pack": {"exit_code": extract_code, "passed": extract_code == 0},
        },
        "review_prompt": extract_manifest.get("artifacts", {}).get("review_prompt"),
    }
    (report_dir / "e2e_summary.json").write_text(
        json.dumps(summary, indent=2) + "\n", encoding="utf-8"
    )

    print("=== run_e2e :: SUMMARY ===")
    print(f"  verify_media:        {'PASS' if media_code == 0 else 'FAIL'} (rc={media_code})")
    print(f"  verify_audio:        {'PASS' if audio_code == 0 else 'FAIL'} (rc={audio_code})")
    print(f"  extract_review_pack: {'PASS' if extract_code == 0 else 'FAIL'} (rc={extract_code})")
    print(f"  OVERALL:             {'PASS' if all_passed else 'FAIL'} (rc={final_code})")
    return final_code, summary


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Unified E2E verification runner (media + audio + review pack)."
    )
    parser.add_argument("--video", type=Path, default=None)
    parser.add_argument("--promo-dir", type=Path, default=DEFAULT_PROMO_DIR)
    parser.add_argument("--ref-video", type=Path, default=None)
    parser.add_argument("--subject-photo", type=Path, default=DEFAULT_SUBJECT_PHOTO)
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_REVIEW_OUT_DIR)
    parser.add_argument("--json-dir", type=Path, default=None)
    parser.add_argument("--interval-sec", type=float, default=2.0)
    parser.add_argument("--scene-threshold", type=float, default=0.28)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        require_binaries("ffmpeg", "ffprobe")
        video_path = discover_deliverable_mp4(args.promo_dir, args.video)
        code, _ = run_all(
            video_path=video_path,
            subject_photo=args.subject_photo,
            out_dir=args.out_dir,
            json_dir=args.json_dir,
            ref_video=args.ref_video,
            interval_sec=args.interval_sec,
            scene_threshold=args.scene_threshold,
        )
        return code
    except InputOrEnvError as exc:
        print(f"ERROR [run_e2e]: {exc}", file=sys.stderr)
        return EXIT_INPUT_OR_ENV


if __name__ == "__main__":
    sys.exit(main())
