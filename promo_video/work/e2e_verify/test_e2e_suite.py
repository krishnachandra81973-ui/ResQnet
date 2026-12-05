#!/usr/bin/env python3
"""Self-contained opaque-box E2E test suite generating synthetic fixtures in a temporary directory."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path

import numpy as np

E2E_DIR = Path(__file__).resolve().parent
if str(E2E_DIR) not in sys.path:
    sys.path.insert(0, str(E2E_DIR))

from common import DEFAULT_SUBJECT_PHOTO, EXIT_FAIL, EXIT_INPUT_OR_ENV, EXIT_PASS, run_cmd


def _write_stereo_wav(path: Path, samples_mono: np.ndarray, sr: int = 48000) -> None:
    clipped = np.clip(samples_mono, -0.98, 0.98)
    pcm = (clipped * 32767.0).astype(np.int16)
    stereo = np.column_stack((pcm, pcm)).ravel()
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(stereo.tobytes())


def _make_valid_audio_array(duration_sec: float, sr: int = 48000) -> np.ndarray:
    t = np.arange(int(round(duration_sec * sr)), dtype=np.float64) / float(sr)
    bgm = 0.08 * np.sin(2.0 * np.pi * 120.0 * t) + 0.05 * np.sin(2.0 * np.pi * 220.0 * t)
    syllable_env = 0.65 + 0.35 * np.sin(2.0 * np.pi * 3.2 * t)
    speech_band = syllable_env * (
        0.10 * np.sin(2.0 * np.pi * 520.0 * t)
        + 0.08 * np.sin(2.0 * np.pi * 1150.0 * t)
        + 0.05 * np.sin(2.0 * np.pi * 2100.0 * t)
    )
    return bgm + speech_band


def _make_subbass_audio_array(duration_sec: float, sr: int = 48000) -> np.ndarray:
    t = np.arange(int(round(duration_sec * sr)), dtype=np.float64) / float(sr)
    return 0.25 * np.sin(2.0 * np.pi * 100.0 * t)


def _mux_video_and_wav(video_only: Path, wav_path: Path, out_mp4: Path) -> None:
    proc = run_cmd(
        [
            "ffmpeg",
            "-v",
            "error",
            "-y",
            "-i",
            video_only,
            "-i",
            wav_path,
            "-c:v",
            "copy",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-ar",
            "48000",
            "-ac",
            "2",
            "-shortest",
            out_mp4,
        ],
        timeout=120,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Failed muxing {out_mp4}: {proc.stderr}")


def _build_color_cuts_video(
    out_mp4: Path,
    width: int,
    height: int,
    fps: int,
    duration_sec: float,
) -> None:
    """Create a fast synthetic H.264 video-only MP4 with >= 8 distinct color scene cuts."""
    colors = [
        "#d97706",  # warm amber
        "#0f172a",  # deep slate
        "#fde047",  # bright yellow
        "#1e3a8a",  # dark blue
        "#f97316",  # vivid orange
        "#022c22",  # dark teal
        "#ec4899",  # bright pink
        "#18181b",  # charcoal
        "#fef08a",  # golden light
        "#be123c",  # rose-crimson
    ]
    n_segs = len(colors)
    seg_dur = duration_sec / n_segs
    inputs: list[str] = []
    filter_parts: list[str] = []
    for idx, col in enumerate(colors):
        inputs.extend(["-f", "lavfi", "-i", f"color=c={col}:s={width}x{height}:r={fps}:d={seg_dur:.3f}"])
        filter_parts.append(f"[{idx}:v]")
    filter_complex = "".join(filter_parts) + f"concat=n={n_segs}:v=1:a=0[v]"

    proc = run_cmd(
        [
            "ffmpeg",
            "-v",
            "error",
            "-y",
            *inputs,
            "-filter_complex",
            filter_complex,
            "-map",
            "[v]",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-tune",
            "fastdecode",
            "-crf",
            "40",
            "-pix_fmt",
            "yuv420p",
            out_mp4,
        ],
        timeout=180,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Failed generating color-cut video {out_mp4}: {proc.stderr}")


def _run_cli(script_name: str, args: list[str]) -> subprocess.CompletedProcess[str]:
    return run_cmd([sys.executable, E2E_DIR / script_name, *args], timeout=180)


class TestChaitanyaE2ESuite(unittest.TestCase):
    tmp_root: Path
    base_video_60s: Path
    valid_60s: Path

    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp_root = Path(tempfile.mkdtemp(prefix="chaitanya_e2e_test_"))
        cls.base_video_60s = cls.tmp_root / "base_60s_video_only.mp4"
        cls.valid_60s = cls.tmp_root / "valid_60s.mp4"

        _build_color_cuts_video(cls.base_video_60s, 1920, 1080, 24, 60.0)
        valid_wav = cls.tmp_root / "valid_60s.wav"
        _write_stereo_wav(valid_wav, _make_valid_audio_array(60.0))
        _mux_video_and_wav(cls.base_video_60s, valid_wav, cls.valid_60s)

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp_root, ignore_errors=True)

    def test_01_positive_compliant_60s_showcase(self) -> None:
        pack_dir = self.tmp_root / "review_pack_pass"
        json_dir = self.tmp_root / "json_pass"
        proc = _run_cli(
            "run_e2e.py",
            [
                "--video",
                str(self.valid_60s),
                "--subject-photo",
                str(DEFAULT_SUBJECT_PHOTO),
                "--out-dir",
                str(pack_dir),
                "--json-dir",
                str(json_dir),
            ],
        )
        self.assertEqual(
            proc.returncode,
            EXIT_PASS,
            msg=f"Expected PASS (0), got {proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}",
        )

        media_json = json.loads((json_dir / "media_report.json").read_text(encoding="utf-8"))
        audio_json = json.loads((json_dir / "audio_report.json").read_text(encoding="utf-8"))
        summary_json = json.loads((json_dir / "e2e_summary.json").read_text(encoding="utf-8"))
        manifest = json.loads((pack_dir / "rubric_manifest.json").read_text(encoding="utf-8"))

        self.assertTrue(media_json["passed"])
        self.assertTrue(audio_json["passed"])
        self.assertTrue(summary_json["passed"])
        self.assertGreaterEqual(manifest["scene_pacing"]["cut_count"], 8)
        self.assertFalse(manifest["scene_pacing"]["low_pacing_warning"])
        self.assertGreaterEqual(len(manifest["keyframes"]), 28)

        for rel in (
            "subject_comparison_sheet.jpg",
            "keyframes_contact_sheet.jpg",
            "color_profile.png",
            "audio_timeline.png",
            "rubric_manifest.json",
            "REVIEW_PROMPT.md",
        ):
            fp = pack_dir / rel
            self.assertTrue(fp.is_file(), f"Missing review pack artifact: {fp}")
            self.assertGreater(fp.stat().st_size, 0, f"Empty artifact: {fp}")

        review_md = (pack_dir / "REVIEW_PROMPT.md").read_text(encoding="utf-8")
        for expected_kw in (
            "Light Pink",
            "Full Name",
            "Mobile Number",
            "Check the blue notebook",
            "Vosk",
            "help me now",
            "Google Maps",
            "QtYaN5FlaOI",
        ):
            self.assertIn(expected_kw, review_md)

        feature_ids = {f["id"] for f in manifest["rubric"]["chaitanya_features"]}
        self.assertEqual(
            feature_ids,
            {
                "F1_light_pink_theme",
                "F2_name_number_account",
                "F3_covert_wake_phrase",
                "F4_locked_screen_offline_vosk",
                "F5_direct_sim_auto_sms_maps",
            },
        )
        self.assertEqual(manifest["subject_comparison"]["sampled_count"], 12)
        for phase in ("0-15s", "15-39s", "39-52s", "52-60s"):
            self.assertIn(phase, manifest["color_profile"]["phases"])
            self.assertGreater(manifest["color_profile"]["phases"][phase]["frame_count"], 0)

    def test_02_negative_duration_too_short_and_too_long(self) -> None:
        short_v = self.tmp_root / "short_45s_v.mp4"
        short_wav = self.tmp_root / "short_45s.wav"
        short_mp4 = self.tmp_root / "short_45s.mp4"
        _build_color_cuts_video(short_v, 1920, 1080, 24, 45.0)
        _write_stereo_wav(short_wav, _make_valid_audio_array(45.0))
        _mux_video_and_wav(short_v, short_wav, short_mp4)

        j_short = self.tmp_root / "short_media.json"
        p_short = _run_cli("verify_media.py", ["--video", str(short_mp4), "--json-out", str(j_short)])
        self.assertEqual(p_short.returncode, EXIT_FAIL)
        rep_short = json.loads(j_short.read_text(encoding="utf-8"))
        dur_chk = next(c for c in rep_short["checks"] if c["name"] == "duration")
        self.assertFalse(dur_chk["passed"])

        long_v = self.tmp_root / "long_70s_v.mp4"
        long_wav = self.tmp_root / "long_70s.wav"
        long_mp4 = self.tmp_root / "long_70s.mp4"
        _build_color_cuts_video(long_v, 1920, 1080, 24, 70.0)
        _write_stereo_wav(long_wav, _make_valid_audio_array(70.0))
        _mux_video_and_wav(long_v, long_wav, long_mp4)

        j_long = self.tmp_root / "long_media.json"
        p_long = _run_cli("verify_media.py", ["--video", str(long_mp4), "--json-out", str(j_long)])
        self.assertEqual(p_long.returncode, EXIT_FAIL)
        rep_long = json.loads(j_long.read_text(encoding="utf-8"))
        dur_chk_l = next(c for c in rep_long["checks"] if c["name"] == "duration")
        self.assertFalse(dur_chk_l["passed"])

    def test_03_negative_wrong_aspect_ratio_rotation_and_fps(self) -> None:
        # 9:16 portrait (1080x1920)
        port_v = self.tmp_root / "portrait_v.mp4"
        port_mp4 = self.tmp_root / "portrait_9x16.mp4"
        _build_color_cuts_video(port_v, 1080, 1920, 24, 60.0)
        _mux_video_and_wav(port_v, self.tmp_root / "valid_60s.wav", port_mp4)

        j_port = self.tmp_root / "port_media.json"
        p_port = _run_cli("verify_media.py", ["--video", str(port_mp4), "--json-out", str(j_port)])
        self.assertEqual(p_port.returncode, EXIT_FAIL)
        rep_port = json.loads(j_port.read_text(encoding="utf-8"))
        self.assertFalse(next(c for c in rep_port["checks"] if c["name"] == "aspect_ratio")["passed"])
        self.assertFalse(
            next(c for c in rep_port["checks"] if c["name"] == "video_orientation_and_resolution")["passed"]
        )

        # Rotated 90deg metadata spoofing 1920x1080
        rot_mp4 = self.tmp_root / "rotated_90.mp4"
        rot_proc = run_cmd(
            [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-display_rotation:v:0",
                "90",
                "-i",
                self.valid_60s,
                "-c",
                "copy",
                rot_mp4,
            ]
        )
        self.assertEqual(rot_proc.returncode, 0, rot_proc.stderr)
        j_rot = self.tmp_root / "rot_media.json"
        p_rot = _run_cli("verify_media.py", ["--video", str(rot_mp4), "--json-out", str(j_rot)])
        self.assertEqual(p_rot.returncode, EXIT_FAIL)
        rep_rot = json.loads(j_rot.read_text(encoding="utf-8"))
        self.assertFalse(next(c for c in rep_rot["checks"] if c["name"] == "aspect_ratio")["passed"])
        self.assertFalse(
            next(c for c in rep_rot["checks"] if c["name"] == "video_orientation_and_resolution")["passed"]
        )

        # Wrong FPS (30 fps)
        fps30_v = self.tmp_root / "fps30_v.mp4"
        fps30_mp4 = self.tmp_root / "fps30.mp4"
        _build_color_cuts_video(fps30_v, 1920, 1080, 30, 60.0)
        _mux_video_and_wav(fps30_v, self.tmp_root / "valid_60s.wav", fps30_mp4)

        j_fps = self.tmp_root / "fps30_media.json"
        p_fps = _run_cli("verify_media.py", ["--video", str(fps30_mp4), "--json-out", str(j_fps)])
        self.assertEqual(p_fps.returncode, EXIT_FAIL)
        rep_fps = json.loads(j_fps.read_text(encoding="utf-8"))
        self.assertFalse(next(c for c in rep_fps["checks"] if c["name"] == "frame_rate")["passed"])

    def test_04_negative_missing_audio_and_corrupt_container(self) -> None:
        # Missing audio stream (-an)
        p_media_noaud = _run_cli("verify_media.py", ["--video", str(self.base_video_60s)])
        p_audio_noaud = _run_cli("verify_audio.py", ["--video", str(self.base_video_60s)])
        self.assertEqual(p_media_noaud.returncode, EXIT_FAIL)
        self.assertEqual(p_audio_noaud.returncode, EXIT_FAIL)

        # Corrupt/truncated MP4 container
        corrupt_mp4 = self.tmp_root / "corrupt.mp4"
        raw_bytes = self.valid_60s.read_bytes()
        corrupt_mp4.write_bytes(raw_bytes[:4096])

        j_corr = self.tmp_root / "corrupt_media.json"
        p_corr = _run_cli("verify_media.py", ["--video", str(corrupt_mp4), "--json-out", str(j_corr)])
        self.assertEqual(p_corr.returncode, EXIT_FAIL)
        rep_corr = json.loads(j_corr.read_text(encoding="utf-8"))
        self.assertFalse(rep_corr["passed"])

    def test_05_negative_middle_and_trailing_silence_gaps(self) -> None:
        sr = 48000
        # 3.0s silence in the middle (25.0s - 28.0s)
        arr_mid = _make_valid_audio_array(60.0, sr=sr)
        arr_mid[25 * sr : 28 * sr] = 0.0
        wav_mid = self.tmp_root / "silence_mid.wav"
        mp4_mid = self.tmp_root / "silence_mid.mp4"
        _write_stereo_wav(wav_mid, arr_mid, sr=sr)
        _mux_video_and_wav(self.base_video_60s, wav_mid, mp4_mid)

        j_mid = self.tmp_root / "silence_mid.json"
        p_mid = _run_cli("verify_audio.py", ["--video", str(mp4_mid), "--json-out", str(j_mid)])
        self.assertEqual(p_mid.returncode, EXIT_FAIL)
        rep_mid = json.loads(j_mid.read_text(encoding="utf-8"))
        self.assertFalse(next(c for c in rep_mid["checks"] if c["name"] == "silence_gaps")["passed"])

        # 3.0s trailing silence at EOF (57.0s - 60.0s)
        arr_tail = _make_valid_audio_array(60.0, sr=sr)
        arr_tail[57 * sr :] = 0.0
        wav_tail = self.tmp_root / "silence_tail.wav"
        mp4_tail = self.tmp_root / "silence_tail.mp4"
        _write_stereo_wav(wav_tail, arr_tail, sr=sr)
        _mux_video_and_wav(self.base_video_60s, wav_tail, mp4_tail)

        j_tail = self.tmp_root / "silence_tail.json"
        p_tail = _run_cli("verify_audio.py", ["--video", str(mp4_tail), "--json-out", str(j_tail)])
        self.assertEqual(p_tail.returncode, EXIT_FAIL)
        rep_tail = json.loads(j_tail.read_text(encoding="utf-8"))
        self.assertFalse(next(c for c in rep_tail["checks"] if c["name"] == "silence_gaps")["passed"])
        trailing_flagged = [
            iv
            for iv in rep_tail["metrics"]["silence_intervals"]
            if iv["end_sec"] >= 59.0 and iv["duration_sec"] >= 2.5
        ]
        self.assertTrue(len(trailing_flagged) >= 1, "Expected EOF trailing silence to be detected")

    def test_06_negative_too_quiet_lufs_and_missing_speech_band(self) -> None:
        # Quiet (~ -35 LUFS)
        arr_quiet = _make_valid_audio_array(60.0) * 0.1
        wav_quiet = self.tmp_root / "quiet.wav"
        mp4_quiet = self.tmp_root / "quiet.mp4"
        _write_stereo_wav(wav_quiet, arr_quiet)
        _mux_video_and_wav(self.base_video_60s, wav_quiet, mp4_quiet)

        j_quiet = self.tmp_root / "quiet.json"
        p_quiet = _run_cli("verify_audio.py", ["--video", str(mp4_quiet), "--json-out", str(j_quiet)])
        self.assertEqual(p_quiet.returncode, EXIT_FAIL)
        rep_quiet = json.loads(j_quiet.read_text(encoding="utf-8"))
        self.assertFalse(next(c for c in rep_quiet["checks"] if c["name"] == "loudness_lufs")["passed"])

        # 100 Hz sub-bass only at ~ -15 LUFS (missing 300-3400 Hz speech band)
        arr_sub = _make_subbass_audio_array(60.0)
        wav_sub = self.tmp_root / "subbass.wav"
        mp4_sub = self.tmp_root / "subbass.mp4"
        _write_stereo_wav(wav_sub, arr_sub)
        _mux_video_and_wav(self.base_video_60s, wav_sub, mp4_sub)

        j_sub = self.tmp_root / "subbass.json"
        p_sub = _run_cli("verify_audio.py", ["--video", str(mp4_sub), "--json-out", str(j_sub)])
        self.assertEqual(p_sub.returncode, EXIT_FAIL)
        rep_sub = json.loads(j_sub.read_text(encoding="utf-8"))
        self.assertFalse(
            next(c for c in rep_sub["checks"] if c["name"] == "speech_band_window_ratio")["passed"]
        )
        self.assertFalse(
            next(c for c in rep_sub["checks"] if c["name"] == "speech_band_overall")["passed"]
        )

    def test_07_discovery_ignores_work_subdir_and_handles_spaces(self) -> None:
        # Directory with literal trailing space!
        promo_space = self.tmp_root / "promo dir " / "promo_video"
        work_dir = promo_space / "work"
        work_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(self.valid_60s, work_dir / "draft.mp4")

        # Only work/draft.mp4 exists -> discovery must ignore work/ and exit 2
        p_work_only = _run_cli("verify_media.py", ["--promo-dir", str(promo_space)])
        self.assertEqual(p_work_only.returncode, EXIT_INPUT_OR_ENV)

        # Two ambiguous top-level MP4s without chaitanya_showcase.mp4 -> exit 2
        shutil.copy2(self.valid_60s, promo_space / "alt_a.mp4")
        shutil.copy2(self.valid_60s, promo_space / "alt_b.mp4")
        p_ambig = _run_cli("verify_media.py", ["--promo-dir", str(promo_space)])
        self.assertEqual(p_ambig.returncode, EXIT_INPUT_OR_ENV)

        # Adding chaitanya_showcase.mp4 resolves ambiguity -> exit 0
        shutil.copy2(self.valid_60s, promo_space / "chaitanya_showcase.mp4")
        p_pref = _run_cli("verify_media.py", ["--promo-dir", str(promo_space)])
        self.assertEqual(p_pref.returncode, EXIT_PASS, msg=p_pref.stdout + "\n" + p_pref.stderr)

    def test_08_ref_video_dar_and_speech_thirds_coverage(self) -> None:
        # Reference DAR matching: 16:9 passes against 16:9 ref, fails against 9:16 ref
        p_ref_ok = _run_cli(
            "verify_media.py",
            ["--video", str(self.valid_60s), "--ref-video", str(self.base_video_60s)],
        )
        self.assertEqual(p_ref_ok.returncode, EXIT_PASS, msg=p_ref_ok.stdout + "\n" + p_ref_ok.stderr)

        port_ref = self.tmp_root / "ref_portrait_9x16.mp4"
        _build_color_cuts_video(port_ref, 1080, 1920, 24, 5.0)
        j_ref_bad = self.tmp_root / "ref_bad_dar.json"
        p_ref_bad = _run_cli(
            "verify_media.py",
            [
                "--video",
                str(self.valid_60s),
                "--ref-video",
                str(port_ref),
                "--json-out",
                str(j_ref_bad),
            ],
        )
        self.assertEqual(p_ref_bad.returncode, EXIT_FAIL)
        rep_ref_bad = json.loads(j_ref_bad.read_text(encoding="utf-8"))
        self.assertFalse(next(c for c in rep_ref_bad["checks"] if c["name"] == "aspect_ratio")["passed"])

        # Speech active only in first 40s (T1+T2), sub-bass only in final 20s (T3) -> thirds check fails
        sr = 48000
        arr_partial = _make_valid_audio_array(60.0, sr=sr)
        sub_only = _make_subbass_audio_array(60.0, sr=sr)
        arr_partial[40 * sr :] = sub_only[40 * sr :]
        wav_t3 = self.tmp_root / "no_t3_speech.wav"
        mp4_t3 = self.tmp_root / "no_t3_speech.mp4"
        _write_stereo_wav(wav_t3, arr_partial, sr=sr)
        _mux_video_and_wav(self.base_video_60s, wav_t3, mp4_t3)

        j_t3 = self.tmp_root / "no_t3_speech.json"
        p_t3 = _run_cli("verify_audio.py", ["--video", str(mp4_t3), "--json-out", str(j_t3)])
        self.assertEqual(p_t3.returncode, EXIT_FAIL)
        rep_t3 = json.loads(j_t3.read_text(encoding="utf-8"))
        thirds_chk = next(c for c in rep_t3["checks"] if c["name"] == "speech_band_thirds_coverage")
        self.assertFalse(thirds_chk["passed"])
        self.assertEqual(thirds_chk["actual"], [True, True, False])

    def test_09_extract_review_pack_low_pacing_missing_photo_and_default_outdir(self) -> None:
        # Static single-color 60s video -> 0 cuts -> LOW_PACING_WARNING
        static_v = self.tmp_root / "static_60s_v.mp4"
        static_mp4 = self.tmp_root / "static_60s.mp4"
        proc_v = run_cmd(
            [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=#1e1020:s=1920x1080:r=24:d=60.0",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-crf",
                "40",
                "-pix_fmt",
                "yuv420p",
                static_v,
            ],
            timeout=120,
        )
        self.assertEqual(proc_v.returncode, 0, proc_v.stderr)
        _mux_video_and_wav(static_v, self.tmp_root / "valid_60s.wav", static_mp4)

        static_pack = self.tmp_root / "static_pack"
        p_static = _run_cli(
            "extract_review_pack.py",
            [
                "--video",
                str(static_mp4),
                "--subject-photo",
                str(DEFAULT_SUBJECT_PHOTO),
                "--out-dir",
                str(static_pack),
            ],
        )
        self.assertEqual(p_static.returncode, EXIT_PASS, msg=p_static.stdout + "\n" + p_static.stderr)
        static_manifest = json.loads((static_pack / "rubric_manifest.json").read_text(encoding="utf-8"))
        self.assertTrue(static_manifest["scene_pacing"]["low_pacing_warning"])
        self.assertLess(static_manifest["scene_pacing"]["cut_count"], 4)

        # Missing subject photo -> EXIT_INPUT_OR_ENV (2)
        p_missing_subj = _run_cli(
            "extract_review_pack.py",
            [
                "--video",
                str(self.valid_60s),
                "--subject-photo",
                str(self.tmp_root / "does_not_exist.jpg"),
                "--out-dir",
                str(self.tmp_root / "missing_subj_pack"),
            ],
        )
        self.assertEqual(p_missing_subj.returncode, EXIT_INPUT_OR_ENV)

        # Verify default --out-dir on run_e2e.py and extract_review_pack.py is NOT under /tmp
        import extract_review_pack
        import run_e2e

        for mod in (extract_review_pack, run_e2e):
            default_out = str(mod.build_parser().get_default("out_dir"))
            self.assertFalse(default_out.startswith("/tmp"), f"Default --out-dir must not target /tmp: {default_out}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
