import json
import os
import subprocess
import sys
from pathlib import Path

BASE = Path("/home/keshavnarayan501/gardian /chaitanya/promo_video")
WORK = BASE / "work"
SCENES_DIR = WORK / "scenes"
UI_DIR = WORK / "ui_captures"
STORYBOARD_PATH = WORK / "scripts" / "storyboard.json"
SUBTITLES_PATH = WORK / "captions" / "subtitles.ass"
MASTER_AUDIO = WORK / "audio" / "master_mix.wav"
TEMP_CLIPS = WORK / "temp_clips"
OUTPUT_MP4 = BASE / "Chaitanya_Promo_60s.mp4"

ORIG_PHOTO = "/home/keshavnarayan501/.gemini/antigravity/brain/cc74e6ad-ec68-41f0-9aa8-f25a66760d00/.user_uploaded/media_1796391320612_afdc96fe.jpg"


def pick_scene_asset(shot: dict) -> tuple[Path, bool]:
    """Return (asset_path, is_video) for a given storyboard shot."""
    hint = shot.get("asset_hint", "")
    grade = shot.get("grade", "ochre")
    source_type = shot.get("source_type", "ai_scene")

    if source_type == "ui_capture":
        if "01_" in hint:
            return UI_DIR / "01_welcome_account.png", False
        if "02_" in hint:
            return UI_DIR / "02_guardian_setup_wakephrase.png", False
        if "03_" in hint:
            mp4 = UI_DIR / "03_covert_lock_vosk.mp4"
            return (mp4, True) if mp4.exists() else (UI_DIR / "03_covert_lock_vosk.png", False)
        if "04_" in hint:
            mp4 = UI_DIR / "04_direct_sim_sms_maps.mp4"
            return (mp4, True) if mp4.exists() else (UI_DIR / "04_direct_sim_sms_maps.png", False)
        return UI_DIR / "02_guardian_setup_wakephrase.png", False

    whisper = SCENES_DIR / "scene_whisper_trigger.jpg"
    ochre = SCENES_DIR / "scene_ochre_doorway.jpg"
    slate = SCENES_DIR / "scene_slate_alley.jpg"
    crimson = SCENES_DIR / "scene_crimson_outro.jpg"

    if "whisper" in hint or "S21" in shot.get("shot_id", "") or "S22" in shot.get("shot_id", ""):
        if whisper.exists():
            return whisper, False
    if "alley" in hint or "chase" in hint or "shadow" in hint or "follow" in hint or grade == "slate":
        if "whisper" in hint and whisper.exists():
            return whisper, False
        if slate.exists():
            return slate, False
    if grade == "crimson" or "outro" in hint or "crimson" in hint or "relief" in hint:
        if crimson.exists():
            return crimson, False
    if "ecu" in hint or "portrait" in hint:
        if ochre.exists():
            return ochre, False
    if ochre.exists():
        return ochre, False
    return Path(ORIG_PHOTO), False


def grade_filter(grade: str) -> str:
    if grade == "slate":
        return "eq=contrast=1.12:brightness=-0.03:saturation=0.72,colorbalance=bs=0.06:gs=0.02:rs=-0.04"
    if grade == "crimson":
        return "eq=contrast=1.15:brightness=-0.02:saturation=1.08,colorbalance=rs=0.10:bs=0.03:gs=-0.04"
    if grade == "golden":
        return "eq=contrast=1.06:brightness=0.02:saturation=1.12,colorbalance=rs=0.06:gs=0.03:bs=-0.05"
    # default ochre
    return "eq=contrast=1.08:brightness=0.0:saturation=0.95,colorbalance=rs=0.05:gs=0.02:bs=-0.04"


def render_shot(idx: int, shot: dict) -> Path:
    TEMP_CLIPS.mkdir(parents=True, exist_ok=True)
    out_clip = TEMP_CLIPS / f"shot_{idx:02d}_{shot['shot_id']}.mp4"
    dur = float(shot["duration_s"])
    frames = max(12, int(round(dur * 24.0)))
    asset, is_vid = pick_scene_asset(shot)
    grade = shot.get("grade", "ochre")
    source_type = shot.get("source_type", "ai_scene")

    if is_vid:
        vf = (
            f"fps=24,scale=1920:1080:force_original_aspect_ratio=decrease,"
            f"pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=#100810,setsar=1"
        )
        cmd = [
            "ffmpeg", "-y", "-stream_loop", "-1", "-i", str(asset),
            "-t", f"{dur:.3f}", "-vf", vf,
            "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-an",
            str(out_clip),
        ]
    else:
        # Ken Burns smooth zoom/pan alternating direction by shot index
        zoom_dir = "min(zoom+0.0012,1.14)" if idx % 2 == 0 else "if(eq(on,1),1.12,max(1.0,zoom-0.0011))"
        x_expr = "iw/2-(iw/zoom/2)+sin(on/24)*18" if source_type == "ai_scene" else "iw/2-(iw/zoom/2)"
        y_expr = "ih/2-(ih/zoom/2)"
        gf = grade_filter(grade) if source_type == "ai_scene" else "eq=contrast=1.02:saturation=1.03"
        vf = (
            f"scale=2560:1440:force_original_aspect_ratio=increase,crop=2560:1440,"
            f"zoompan=z='{zoom_dir}':x='{x_expr}':y='{y_expr}':d={frames}:s=1920x1080:fps=24,"
            f"{gf},vignette=PI/5,setsar=1"
        )
        cmd = [
            "ffmpeg", "-y", "-loop", "1", "-i", str(asset),
            "-t", f"{dur:.3f}", "-vf", vf,
            "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-an",
            str(out_clip),
        ]

    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return out_clip


def main():
    with open(STORYBOARD_PATH, "r", encoding="utf-8") as f:
        sb = json.load(f)

    shots = sb["shots"]
    print(f"Rendering {len(shots)} shots from storyboard.json...")
    clip_paths = []
    for i, shot in enumerate(shots):
        clip = render_shot(i, shot)
        clip_paths.append(clip)
        if (i + 1) % 5 == 0 or i + 1 == len(shots):
            print(f"  Rendered {i + 1}/{len(shots)} clips")

    concat_list = TEMP_CLIPS / "concat.txt"
    with open(concat_list, "w", encoding="utf-8") as f:
        for p in clip_paths:
            f.write(f"file '{p.as_posix()}'\n")

    concat_raw = TEMP_CLIPS / "concat_raw.mp4"
    subprocess.run(
        [
            "ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(concat_list),
            "-c", "copy", str(concat_raw),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    # Burn subtitles.ass + mux master_mix.wav into final 60s MP4
    ass_escaped = str(SUBTITLES_PATH).replace("'", r"\'").replace(":", r"\:")
    subprocess.run(
        [
            "ffmpeg", "-y",
            "-i", str(concat_raw),
            "-i", str(MASTER_AUDIO),
            "-vf", f"ass='{ass_escaped}'",
            "-c:v", "libx264", "-preset", "medium", "-crf", "19", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
            "-t", "60.0", "-movflags", "+faststart",
            str(OUTPUT_MP4),
        ],
        check=True,
    )
    print(f"Final video written to: {OUTPUT_MP4}")


if __name__ == "__main__":
    main()
