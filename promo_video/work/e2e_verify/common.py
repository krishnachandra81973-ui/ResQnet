"""Shared utilities for the Chaitanya E2E opaque-box verification suite."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path
from typing import Any, Sequence

DEFAULT_PROMO_DIR = Path(__file__).resolve().parents[2]
DEFAULT_REVIEW_OUT_DIR = DEFAULT_PROMO_DIR / "work" / "e2e_review_pack"
DEFAULT_SUBJECT_PHOTO = Path(
    "/home/keshavnarayan501/.gemini/antigravity/brain/"
    "cc74e6ad-ec68-41f0-9aa8-f25a66760d00/.user_uploaded/"
    "media_1796391320612_afdc96fe.jpg"
)
PREFERRED_DELIVERABLE_NAME = "chaitanya_showcase.mp4"

EXIT_PASS = 0
EXIT_FAIL = 1
EXIT_INPUT_OR_ENV = 2


class InputOrEnvError(Exception):
    """Raised on missing/ambiguous input files or missing required system binaries."""


def require_binaries(*names: str) -> dict[str, str]:
    """Verify that required CLI binaries exist on PATH; raise InputOrEnvError if missing."""
    resolved: dict[str, str] = {}
    missing: list[str] = []
    for name in names:
        found = shutil.which(name)
        if found is None:
            missing.append(name)
        else:
            resolved[name] = found
    if missing:
        raise InputOrEnvError(
            f"Missing required system binary/binaries: {', '.join(missing)}"
        )
    return resolved


def discover_deliverable_mp4(
    promo_dir: Path | str,
    explicit_video: Path | str | None = None,
) -> Path:
    """Discover the final MP4 deliverable cleanly without shell expansion.

    - If explicit_video is provided, verifies it exists as a regular file.
    - Otherwise scans ONLY top-level ``promo_dir.glob('*.mp4')``, explicitly
      ignoring ``work/`` and all subdirectories.
    - Prefers ``chaitanya_showcase.mp4`` if present among top-level MP4s.
    - Raises InputOrEnvError (exit code 2) if 0 found or >1 ambiguous MP4s
      exist without ``chaitanya_showcase.mp4``.
    """
    if explicit_video is not None:
        vp = Path(explicit_video)
        if not vp.is_file():
            raise InputOrEnvError(f"Video file does not exist: {vp}")
        return vp.resolve()

    pdir = Path(promo_dir)
    if not pdir.is_dir():
        raise InputOrEnvError(f"Promo directory does not exist: {pdir}")

    candidates = sorted(
        p
        for p in pdir.glob("*.mp4")
        if p.is_file() and not p.name.startswith(".")
    )

    if not candidates:
        raise InputOrEnvError(
            f"No top-level .mp4 deliverable found in {pdir} "
            "(subdirectories including work/ are excluded)."
        )

    for cand in candidates:
        if cand.name == PREFERRED_DELIVERABLE_NAME:
            return cand.resolve()

    if len(candidates) == 1:
        return candidates[0].resolve()

    names = ", ".join(c.name for c in candidates)
    raise InputOrEnvError(
        f"Ambiguous top-level .mp4 files in {pdir} without "
        f"{PREFERRED_DELIVERABLE_NAME}: {names}"
    )


def run_cmd(
    args: Sequence[str | Path],
    timeout: int = 180,
) -> subprocess.CompletedProcess[str]:
    """Run a command safely with shell=False and UTF-8 output capture."""
    cmd = [str(a) for a in args]
    return subprocess.run(
        cmd,
        shell=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
        timeout=timeout,
    )


def ffprobe_json(
    video_path: Path,
    timeout: int = 60,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Run ffprobe JSON inspection on a media file."""
    proc = run_cmd(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_format",
            "-show_streams",
            "-of",
            "json",
            video_path,
        ],
        timeout=timeout,
    )
    if proc.returncode != 0:
        err = proc.stderr.strip() or f"ffprobe exited with code {proc.returncode}"
        return False, None, err
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        return False, None, f"Invalid ffprobe JSON output: {exc}"
    if not isinstance(data, dict):
        return False, None, "Unexpected ffprobe JSON root type"
    return True, data, ""


def parse_fraction(value: str | int | float | None) -> float | None:
    """Parse ratio strings like '24000/1001', '16:9', or numeric strings."""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip()
    if not text or text.upper() in {"N/A", "NAN", "NONE", "UND"}:
        return None
    for sep in ("/", ":"):
        if sep in text:
            parts = text.split(sep)
            if len(parts) != 2:
                return None
            try:
                num = float(parts[0])
                den = float(parts[1])
            except ValueError:
                return None
            if den == 0.0:
                return None
            return num / den
    try:
        return float(text)
    except ValueError:
        return None


def safe_float(value: Any) -> float | None:
    """Safely convert a value to finite float, returning None if N/A or invalid."""
    if value is None:
        return None
    text = str(value).strip()
    if not text or text.upper() in {"N/A", "NAN", "NONE"}:
        return None
    try:
        fval = float(text)
    except ValueError:
        return None
    if fval != fval:  # NaN
        return None
    return fval


def make_check(
    name: str,
    passed: bool,
    detail: str,
    expected: Any = None,
    actual: Any = None,
    severity: str = "error",
) -> dict[str, Any]:
    """Build a standardized check entry."""
    entry: dict[str, Any] = {
        "name": name,
        "status": "PASS" if passed else ("WARN" if severity == "warning" else "FAIL"),
        "passed": bool(passed),
        "severity": severity,
        "detail": detail,
    }
    if expected is not None:
        entry["expected"] = expected
    if actual is not None:
        entry["actual"] = actual
    return entry


def emit_report(
    report: dict[str, Any],
    json_out: Path | str | None = None,
) -> None:
    """Print human-readable report to stdout and optionally write JSON output."""
    tool = report.get("tool", "e2e_verify")
    overall = "PASS" if report.get("passed") else "FAIL"
    video = report.get("video_path", "<unknown>")
    print(f"=== {tool} :: {overall} ===")
    print(f"Video: {video}")
    for chk in report.get("checks", []):
        status = chk.get("status", "PASS" if chk.get("passed") else "FAIL")
        name = chk.get("name", "unnamed")
        detail = chk.get("detail", "")
        print(f"  [{status}] {name}: {detail}")
    warnings = report.get("warnings", [])
    for w in warnings:
        print(f"  [WARN] {w}")

    if json_out is not None:
        out_path = Path(json_out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
