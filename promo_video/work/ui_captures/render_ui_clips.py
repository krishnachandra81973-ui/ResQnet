#!/usr/bin/env python3
"""
Render 5.0s 1920x1080 24fps yuv420p H.264 UI motion clips for M1 (F5 & F6):
  - 03_covert_lock_vosk.mp4
  - 04_direct_sim_sms_maps.mp4

Pipes RGB24 frames sequentially to ffmpeg (-threads 4) to keep RAM footprint tiny.
"""

from __future__ import annotations

import math
import subprocess
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

UI_DIR = Path("/home/keshavnarayan501/gardian /chaitanya/promo_video/work/ui_captures")
RAW_DIR = UI_DIR / "raw"

W, H = 1920, 1080
FPS = 24
DURATION_S = 5.0
N_FRAMES = int(round(FPS * DURATION_S))  # 120 frames

FONT_BOLD = "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf"
FONT_MONO = "/usr/share/fonts/truetype/noto/NotoSansMono-Bold.ttf"


def ease_in_out_cubic(t: float) -> float:
    t = max(0.0, min(1.0, t))
    if t < 0.5:
        return 4.0 * t * t * t
    return 1.0 - ((-2.0 * t + 2.0) ** 3) / 2.0


def ease_out_cubic(t: float) -> float:
    t = max(0.0, min(1.0, t))
    return 1.0 - (1.0 - t) ** 3


def subpixel_zoom(frame_rgb: np.ndarray, zoom: float, cx_norm: float, cy_norm: float) -> np.ndarray:
    """Smooth subpixel zoom centered at (cx_norm*W, cy_norm*H) without jitter."""
    if abs(zoom - 1.0) < 1e-5:
        return frame_rgb
    cx = cx_norm * W
    cy = cy_norm * H
    # Keep viewport inside [0, W] x [0, H]
    tx = (1.0 - zoom) * cx
    ty = (1.0 - zoom) * cy
    tx = min(0.0, max(W * (1.0 - zoom), tx))
    ty = min(0.0, max(H * (1.0 - zoom), ty))
    mat = np.array([[zoom, 0.0, tx], [0.0, zoom, ty]], dtype=np.float32)
    return cv2.warpAffine(
        frame_rgb,
        mat,
        (W, H),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_REPLICATE,
    )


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
        str(FPS),
        "-i",
        "-",
        "-c:v",
        "libx264",
        "-preset",
        "medium",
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


def draw_rounded_pill(
    overlay: Image.Image,
    xy: tuple[int, int, int, int],
    fill: tuple[int, int, int, int],
    outline: tuple[int, int, int, int],
    width: int = 2,
    radius: int = 22,
) -> None:
    draw = ImageDraw.Draw(overlay, "RGBA")
    draw.rounded_rectangle(xy, radius=radius, fill=fill, outline=outline, width=width)


def render_clip_03() -> Path:
    """
    03_covert_lock_vosk.mp4 (5.0s, 1920x1080, 24fps):
    Dark locked-screen showcase with:
      - Animated 16 kHz RAM audio waveform pulse (both in the RAM pill & subtle dark-screen trace)
      - Subtle concentric acoustic listening pulse around the lock icon (screen stays black)
      - Gentle slow zoom
      - "0 Bytes Audio Uploaded · Screen Stays Black" emphasis badge & metric card pulse
    """
    base_img = Image.open(UI_DIR / "03_covert_lock_vosk.png").convert("RGB")
    base_arr = np.array(base_img)

    font_title = ImageFont.truetype(FONT_BOLD, 17)
    font_mono = ImageFont.truetype(FONT_MONO, 15)

    # Exact coordinates verified from 03_covert_lock_vosk.png:
    # - Lock icon center: (432.5, 793.5)
    # - Pill EQ bars box: x=552..591, y=914..942 (pill background RGB ~(29, 10, 22))
    # - Clean headline eyebrow band: x=850..1460, y=154..202
    # - Phone dark interior: x=246..619, y=510..740 (pure black above lock icon)
    lock_cx, lock_cy = 432, 793
    pill_bg = (29, 10, 22)
    bar_colors = [
        (236, 72, 153),
        (244, 63, 94),
        (251, 113, 133),
        (236, 72, 153),
        (244, 63, 94),
    ]
    bar_xs = [554, 562, 570, 578, 586]
    bar_w = 4

    out_path = UI_DIR / "03_covert_lock_vosk.mp4"
    proc = open_ffmpeg_writer(out_path)
    assert proc.stdin is not None

    try:
        for i in range(N_FRAMES):
            t = i / FPS  # 0.0 .. 4.958s
            p = i / (N_FRAMES - 1)

            # Copy base frame
            frame = base_arr.copy()

            # 1) Clear static EQ bars inside the "16 kHz AudioRecord in RAM" pill & animate live bars
            frame[914:942, 552:592] = pill_bg
            pil_frame = Image.fromarray(frame).convert("RGBA")
            overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            draw = ImageDraw.Draw(overlay, "RGBA")

            for b_idx, bx in enumerate(bar_xs):
                # Multi-frequency speech-like 16 kHz RAM listening pulse
                wave_val = (
                    0.50
                    + 0.28 * math.sin(2.0 * math.pi * (1.8 * t + b_idx * 0.23))
                    + 0.22 * math.sin(2.0 * math.pi * (3.3 * t + b_idx * 0.41))
                )
                bar_h = int(7 + max(0.0, min(1.0, wave_val)) * 18)
                y_bot = 940
                y_top = y_bot - bar_h
                r, g, b = bar_colors[b_idx]
                draw.rounded_rectangle(
                    (bx, y_top, bx + bar_w, y_bot),
                    radius=2,
                    fill=(r, g, b, 255),
                )

            # 2) Subtle dark-screen 16 kHz acoustic waveform trace (y ~ 635, x ~ 282..582)
            # Stays ultra-subtle so locked screen clearly remains black & covert
            trace_pts = []
            env = 0.45 + 0.55 * (0.5 + 0.5 * math.sin(2.0 * math.pi * 0.85 * t))
            for sx in range(286, 580, 3):
                nx = (sx - 286) / (580 - 286)
                window = math.sin(math.pi * nx) ** 1.6
                amp = (
                    math.sin(2.0 * math.pi * (5.0 * nx - 2.6 * t)) * 0.6
                    + math.sin(2.0 * math.pi * (11.0 * nx + 4.1 * t)) * 0.4
                )
                dy = amp * window * (4.0 + 11.0 * env)
                trace_pts.append((sx, 636.0 + dy))
            draw.line(trace_pts, fill=(236, 72, 153, 82), width=2)
            draw.line(
                [(x, 636.0 - (y - 636.0) * 0.45) for x, y in trace_pts],
                fill=(251, 113, 133, 45),
                width=1,
            )

            # 3) Subtle concentric listening pulse around the lock icon (432, 793)
            for ring_k in range(2):
                phase = (t * 0.65 + ring_k * 0.5) % 1.0
                radius = 28 + phase * 62
                alpha = int(max(0, (1.0 - phase) ** 1.5 * 115))
                draw.ellipse(
                    (
                        lock_cx - radius,
                        lock_cy - radius,
                        lock_cx + radius,
                        lock_cy + radius,
                    ),
                    outline=(244, 114, 182, alpha),
                    width=2,
                )

            # 4) "0 Bytes Audio Uploaded · Screen Stays Black" emphasis eyebrow badge (x=850..1460, y=156..202)
            badge_alpha = int(255 * ease_out_cubic(min(1.0, t / 0.55)))
            pulse = 0.5 + 0.5 * math.sin(2.0 * math.pi * 1.1 * t)
            border_a = int((145 + 95 * pulse) * (badge_alpha / 255.0))
            draw_rounded_pill(
                overlay,
                (850, 156, 1435, 202),
                fill=(22, 10, 20, int(225 * badge_alpha / 255.0)),
                outline=(110, 231, 183, border_a),
                width=2,
                radius=23,
            )
            # Pulsing emerald dot inside badge
            dot_r = 5.5 + 1.5 * pulse
            draw.ellipse(
                (872 - dot_r, 179 - dot_r, 872 + dot_r, 179 + dot_r),
                fill=(110, 231, 183, badge_alpha),
            )
            draw.text(
                (890, 168),
                "0 Bytes Audio Uploaded  ·  Screen Stays Black",
                font=font_title,
                fill=(236, 253, 245, badge_alpha),
            )

            # 5) Subtle highlight glow around the "0 Bytes" & "0 ms" bottom metric cards
            card_glow_a = int(50 + 75 * pulse)
            draw.rounded_rectangle(
                (852, 816, 1172, 895),
                radius=28,
                outline=(110, 231, 183, card_glow_a),
                width=2,
            )
            draw.rounded_rectangle(
                (1190, 816, 1510, 895),
                radius=28,
                outline=(253, 164, 175, card_glow_a),
                width=2,
            )

            composited = Image.alpha_composite(pil_frame, overlay).convert("RGB")
            comp_arr = np.array(composited)

            # 6) Gentle slow zoom (1.000 -> 1.045)
            zoom = 1.0 + 0.045 * ease_in_out_cubic(p)
            zoomed = subpixel_zoom(comp_arr, zoom, cx_norm=0.45, cy_norm=0.52)

            proc.stdin.write(zoomed.tobytes())
    finally:
        proc.stdin.close()
        ret = proc.wait()
        if ret != 0:
            raise RuntimeError(f"ffmpeg failed for {out_path} with code {ret}")

    return out_path


def render_clip_04() -> Path:
    """
    04_direct_sim_sms_maps.mp4 (5.0s, 1920x1080, 24fps):
    Direct SIM Auto-SMS + Google Maps Live Location showcase:
      - Combines 04_direct_sim_sms_maps.png with real live Google Maps tiles from raw/desktop_live.png
      - Smooth animated zoom-in + pulsing rose-crimson GPS pin on the real live map
      - "help me now" SMS dispatched badge & card pulse
    """
    base_img = Image.open(UI_DIR / "04_direct_sim_sms_maps.png").convert("RGB")
    base_arr = np.array(base_img)

    # Real Google Maps iframe crop from raw/desktop_live.png (2880x1800)
    # Verified bounds of #google-map-iframe tiles: x=382..1555, y=1075..1795
    dlive = np.array(Image.open(RAW_DIR / "desktop_live.png").convert("RGB"))
    map_src = dlive[1078:1794, 384:1554]  # shape (716, 1170, 3)

    # Target map viewport in 04_direct_sim_sms_maps.png: x=856..1824 (w=968), y=504..892 (h=388), radius=22
    mx1, my1, mx2, my2 = 856, 504, 1824, 892
    mw, mh = mx2 - mx1, my2 - my1  # 968 x 388

    # Build supersampled rounded-rectangle alpha mask for the map viewport
    ss = 2
    mask_ss = Image.new("L", (mw * ss, mh * ss), 0)
    ImageDraw.Draw(mask_ss).rounded_rectangle(
        (0, 0, mw * ss - 1, mh * ss - 1), radius=22 * ss, fill=255
    )
    vp_mask = mask_ss.resize((mw, mh), Image.Resampling.LANCZOS)

    font_bold_16 = ImageFont.truetype(FONT_BOLD, 16)
    font_bold_13 = ImageFont.truetype(FONT_BOLD, 13)
    font_mono_13 = ImageFont.truetype(FONT_MONO, 13)
    font_mono_12 = ImageFont.truetype(FONT_MONO, 12)

    # Center of map_src corresponds to 28.6139, 77.2090 (Central Secretariat / Janpath area)
    src_h, src_w = map_src.shape[:2]
    src_cx = src_w * 0.50
    src_cy = src_h * 0.48

    out_path = UI_DIR / "04_direct_sim_sms_maps.mp4"
    proc = open_ffmpeg_writer(out_path)
    assert proc.stdin is not None

    try:
        for i in range(N_FRAMES):
            t = i / FPS
            p = i / (N_FRAMES - 1)

            pil_base = Image.fromarray(base_arr.copy()).convert("RGBA")

            # 1) Animate zoom into real live Google Map crop (map_zoom 1.00 -> 1.42)
            map_zoom = 1.00 + 0.42 * ease_in_out_cubic(p)
            # Crop aspect mw/mh = 968/388 = 2.495 from map_src
            crop_w = (src_w * 0.94) / map_zoom
            crop_h = crop_w * (mh / mw)
            x0 = max(0.0, min(src_w - crop_w, src_cx - crop_w / 2.0))
            y0 = max(0.0, min(src_h - crop_h, src_cy - crop_h / 2.0))
            M = np.array(
                [
                    [mw / crop_w, 0.0, -x0 * (mw / crop_w)],
                    [0.0, mh / crop_h, -y0 * (mh / crop_h)],
                ],
                dtype=np.float32,
            )
            map_view = cv2.warpAffine(
                map_src,
                M,
                (mw, mh),
                flags=cv2.INTER_CUBIC,
                borderMode=cv2.BORDER_REPLICATE,
            )

            # Render map viewport overlays (pulsing GPS rings, crimson pin, clean floating info pills)
            vp_img = Image.fromarray(map_view).convert("RGBA")
            vp_ov = Image.new("RGBA", (mw, mh), (0, 0, 0, 0))
            vp_draw = ImageDraw.Draw(vp_ov, "RGBA")

            pin_cx, pin_cy = mw // 2, mh // 2 + 6  # (484, 200) inside viewport

            # Pulsing GPS accuracy halo & radar rings
            for rk in range(2):
                rp = (t * 0.8 + rk * 0.5) % 1.0
                rr = 16 + rp * 54
                ra = int(max(0, (1.0 - rp) ** 1.4 * 175))
                vp_draw.ellipse(
                    (pin_cx - rr, pin_cy - rr, pin_cx + rr, pin_cy + rr),
                    fill=(225, 29, 72, int(ra * 0.18)),
                    outline=(225, 29, 72, ra),
                    width=3,
                )

            # Static subtle accuracy circle + crisp rose-crimson teardrop pin
            vp_draw.ellipse(
                (pin_cx - 26, pin_cy - 26, pin_cx + 26, pin_cy + 26),
                fill=(236, 72, 153, 55),
                outline=(225, 29, 72, 130),
                width=2,
            )
            # Teardrop pin polygon + top circle
            vp_draw.polygon(
                [
                    (pin_cx, pin_cy + 4),
                    (pin_cx - 21, pin_cy - 27),
                    (pin_cx + 21, pin_cy - 27),
                ],
                fill=(225, 29, 72, 255),
            )
            vp_draw.ellipse(
                (pin_cx - 22, pin_cy - 54, pin_cx + 22, pin_cy - 10),
                fill=(225, 29, 72, 255),
                outline=(255, 255, 255, 255),
                width=3,
            )
            vp_draw.ellipse(
                (pin_cx - 9, pin_cy - 41, pin_cx + 9, pin_cy - 23),
                fill=(255, 255, 255, 255),
            )
            vp_draw.ellipse(
                (pin_cx - 4, pin_cy - 36, pin_cx + 4, pin_cy - 28),
                fill=(236, 72, 153, 255),
            )

            # Floating top-left Live Pin pill
            vp_draw.rounded_rectangle(
                (16, 16, 336, 72),
                radius=14,
                fill=(255, 255, 255, 242),
                outline=(251, 207, 232, 255),
                width=2,
            )
            vp_draw.ellipse((28, 27, 40, 39), fill=(225, 29, 72, 255))
            vp_draw.text(
                (47, 24),
                "Ananya Sharma — Live Pin",
                font=font_bold_13,
                fill=(30, 16, 32, 255),
            )
            vp_draw.text(
                (29, 46),
                "28.6139, 77.2090 · Google Maps Live",
                font=font_mono_12,
                fill=(190, 18, 60, 255),
            )

            # Floating bottom-right Google Maps link pill
            vp_draw.rounded_rectangle(
                (672, mh - 46, mw - 16, mh - 14),
                radius=10,
                fill=(255, 255, 255, 240),
                outline=(229, 231, 235, 255),
                width=1,
            )
            vp_draw.text(
                (686, mh - 38),
                "maps.google.com/?q=28.6139,77.2090",
                font=font_mono_12,
                fill=(55, 65, 81, 255),
            )

            vp_comp = Image.alpha_composite(vp_img, vp_ov)
            pil_base.paste(vp_comp, (mx1, my1), vp_mask)

            # 2) "help me now" SMS Dispatched badge in clean open band above SMS card (x=828..1460, y=132..176)
            ov_full = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            dfull = ImageDraw.Draw(ov_full, "RGBA")

            badge_in = ease_out_cubic(min(1.0, t / 0.5))
            ba = int(255 * badge_in)
            pulse = 0.5 + 0.5 * math.sin(2.0 * math.pi * 1.25 * t)

            # Animated rose-crimson border glow around the SMS card (x=828..1851, y=203..403)
            dfull.rounded_rectangle(
                (828, 203, 1851, 403),
                radius=30,
                outline=(225, 29, 72, int(70 + 110 * pulse)),
                width=3,
            )

            # Floating SMS badge (tightly fitted to text width)
            bx_shift = int((1.0 - badge_in) * 24)
            msg1 = 'AUTO-SMS SENT: "help me now"'
            msg2 = "·  Circle 1 & 2 + Live Map"
            bb1 = dfull.textbbox((0, 0), msg1, font=font_bold_16)
            bb2 = dfull.textbbox((0, 0), msg2, font=font_mono_13)
            w1 = bb1[2] - bb1[0]
            w2 = bb2[2] - bb2[0]
            x_msg1 = 868 + bx_shift
            x_msg2 = x_msg1 + w1 + 14
            pill_right = x_msg2 + w2 + 22
            draw_rounded_pill(
                ov_full,
                (828 + bx_shift, 132, pill_right, 178),
                fill=(255, 241, 242, int(245 * badge_in)),
                outline=(225, 29, 72, int(190 * badge_in)),
                width=2,
                radius=23,
            )
            dot_r = 5.5 + 1.4 * pulse
            dfull.ellipse(
                (850 + bx_shift - dot_r, 155 - dot_r, 850 + bx_shift + dot_r, 155 + dot_r),
                fill=(225, 29, 72, ba),
            )
            dfull.text(
                (x_msg1, 145),
                msg1,
                font=font_bold_16,
                fill=(159, 18, 57, ba),
            )
            dfull.text(
                (x_msg2, 147),
                msg2,
                font=font_mono_13,
                fill=(4, 120, 87, ba),
            )

            composited = Image.alpha_composite(pil_base, ov_full).convert("RGB")
            comp_arr = np.array(composited)

            # 3) Gentle slow cinematic zoom (1.000 -> 1.038)
            zoom = 1.0 + 0.038 * ease_in_out_cubic(p)
            zoomed = subpixel_zoom(comp_arr, zoom, cx_norm=0.58, cy_norm=0.52)

            proc.stdin.write(zoomed.tobytes())
    finally:
        proc.stdin.close()
        ret = proc.wait()
        if ret != 0:
            raise RuntimeError(f"ffmpeg failed for {out_path} with code {ret}")

    return out_path


def main() -> int:
    p3 = render_clip_03()
    print(f"Rendered {p3}")
    p4 = render_clip_04()
    print(f"Rendered {p4}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
