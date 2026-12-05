#!/usr/bin/env python3
"""M2 Local Pipeline: Hindi/Hinglish Piper VO, Beat-Synced Music/SFX, Master Mix & ASS/SRT Captions.

Generates:
  - work/audio/vo_hinglish.wav   (48 kHz stereo PCM-24/16, normalized <= -2.0 dBFS)
  - work/audio/music_sfx.wav     (48 kHz stereo, 60.0s exact, numpy+scipy synthesis)
  - work/audio/master_mix.wav    (48 kHz stereo, ducked & mastered to -14.5..-15.5 LUFS, <= -1.5 dBTP)
  - work/captions/subtitles.ass  (1920x1080 Noto Sans bottom-center, Light Pink highlights)
  - work/captions/subtitles.srt  (Matching SRT sidecar)
"""

from __future__ import annotations

import io
import json
import math
import os
import re
import subprocess
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Sequence

os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

import numpy as np
from scipy.signal import butter, lfilter, sosfilt, sosfiltfilt
from piper.voice import PiperVoice, SynthesisConfig

PROMO_DIR = Path(__file__).resolve().parents[2]
WORK_DIR = PROMO_DIR / "work"
MODELS_DIR = WORK_DIR / "models" / "piper"
AUDIO_DIR = WORK_DIR / "audio"
CAPTIONS_DIR = WORK_DIR / "captions"
STORYBOARD_PATH = WORK_DIR / "scripts" / "storyboard.json"

SR = 48000
DURATION_S = 60.0
TOTAL_SAMPLES = int(round(SR * DURATION_S))
RNG_SEED = 20261204


@dataclass(frozen=True)
class VOCueSpec:
    cue_id: str
    start_s: float
    max_end_s: float
    devanagari_text: str
    caption_segments: list[tuple[float, str]]  # (relative_weight, ASS-formatted text)


# Devanagari phonetic text tuned for hi_IN-priyamvada-medium.onnx pronunciation
VO_CUES: list[VOCueSpec] = [
    VOCueSpec(
        cue_id="vo_01",
        start_s=0.25,
        max_end_s=3.85,
        devanagari_text="हर ख़तरा शोर नहीं करता, कभी दुश्मन पास होता है।",
        caption_segments=[
            (0.52, "Har khatra shor nahi karta,"),
            (0.48, "kabhi dushman bilkul paas hota hai."),
        ],
    ),
    VOCueSpec(
        cue_id="vo_02",
        start_s=4.20,
        max_end_s=8.15,
        devanagari_text="जब फ़ोन अनलॉक करने या एस-ओ-एस का मौका न हो,",
        caption_segments=[
            (1.0, "Jab phone unlock karne\nya SOS dabane ka mauka na ho,"),
        ],
    ),
    VOCueSpec(
        cue_id="vo_03",
        start_s=8.45,
        max_end_s=13.00,
        devanagari_text="तब काम आता है चैतन्य — आपका कोवर्ट डिजिटल गार्जियन।",
        caption_segments=[
            (1.0, "tab kaam aata hai {\\b1\\c&H00B672F4&}Chaitanya{\\b0\\c&H00FFFFFF&} —\naapka covert digital guardian."),
        ],
    ),
    VOCueSpec(
        cue_id="vo_04",
        start_s=14.25,
        max_end_s=18.85,
        devanagari_text="लाइट पिंक थीम में, सिर्फ़ नेम और नंबर से अकाउंट बनाएं।",
        caption_segments=[
            (1.0, "{\\b1\\c&H00B672F4&}Light Pink Theme{\\b0\\c&H00FFFFFF&} mein,\nsirf {\\b1\\c&H00B672F4&}Name & Number{\\b0\\c&H00FFFFFF&} se account banayein."),
        ],
    ),
    VOCueSpec(
        cue_id="vo_05",
        start_s=19.15,
        max_end_s=23.40,
        devanagari_text="और कस्टम कोवर्ट वेक-फ्रेज़ सेट करें — चेक द ब्लू नोटबुक।",
        caption_segments=[
            (0.55, "Aur {\\b1\\c&H00B672F4&}Custom Covert Wake-Phrase{\\b0\\c&H00FFFFFF&} set karein —"),
            (0.45, "\"{\\b1\\c&H00B672F4&}Check the blue notebook{\\b0\\c&H00FFFFFF&}\""),
        ],
    ),
    VOCueSpec(
        cue_id="vo_06",
        start_s=23.55,
        max_end_s=26.85,
        devanagari_text="एक नॉर्मल बात, जो आपका गुप्त अलर्ट बने।",
        caption_segments=[
            (1.0, "Ek normal baat,\njo aapka secret SOS alert bane."),
        ],
    ),
    VOCueSpec(
        cue_id="vo_07",
        start_s=27.20,
        max_end_s=31.30,
        devanagari_text="फ़ोन लॉक हो या इंटरनेट न हो, बस अपना वेक-फ्रेज़ बोलें।",
        caption_segments=[
            (1.0, "Phone locked ho ya internet na ho,\nbas apna covert wake-phrase bolein."),
        ],
    ),
    VOCueSpec(
        cue_id="vo_08",
        start_s=31.55,
        max_end_s=38.80,
        devanagari_text="लॉक्ड-स्क्रीन ऑफ़लाइन वॉस्क, रैम में बिना स्क्रीन जलाए आवाज़ पहचानता है — ज़ीरो बाइट्स अपलोड।",
        caption_segments=[
            (0.78, "{\\b1\\c&H00B672F4&}Locked-Screen Offline Vosk{\\b0\\c&H00FFFFFF&} RAM mein\nbina screen jalaye aawaz pehchanta hai —"),
            (0.22, "0 Bytes Uploaded · Screen stays 100% black."),
        ],
    ),
    VOCueSpec(
        cue_id="vo_09",
        start_s=39.65,
        max_end_s=45.00,
        devanagari_text="तुरंत डायरेक्ट सिम ऑटो-एसएमएस जाता है — हेल्प मी नाउ — ज़ीरो ट्रेस के साथ।",
        caption_segments=[
            (0.52, "Turant {\\b1\\c&H00B672F4&}Direct SIM Auto-SMS{\\b0\\c&H00FFFFFF&} jaata hai —"),
            (0.48, "\"{\\b1\\c&H00B672F4&}help me now{\\b0\\c&H00FFFFFF&}\" — zero trace on phone."),
        ],
    ),
    VOCueSpec(
        cue_id="vo_10",
        start_s=45.20,
        max_end_s=49.85,
        devanagari_text="गूगल मैप्स लाइव लोकेशन सीधे आपके ट्रस्टेड सर्कल तक जाती है।",
        caption_segments=[
            (1.0, "{\\b1\\c&H00B672F4&}Google Maps Live Location{\\b0\\c&H00FFFFFF&} seedhe\naapke Circle 1 & 2 tak pahunchti hai."),
        ],
    ),
    VOCueSpec(
        cue_id="vo_11",
        start_s=52.35,
        max_end_s=58.50,
        devanagari_text="चैतन्य — आपकी आवाज़, आपकी सुरक्षा। हमेशा साइलेंट, हमेशा तैयार।",
        caption_segments=[
            (0.55, "{\\b1\\c&H00B672F4&}CHAITANYA{\\b0\\c&H00FFFFFF&} — Aapki aawaz, aapki suraksha."),
            (0.45, "Hamesha silent, hamesha ready."),
        ],
    ),
]


def write_wav_stereo_16bit(path: Path, stereo: np.ndarray, sr: int = SR) -> None:
    """Write float32/float64 stereo (N, 2) in [-1, 1] to 16-bit stereo WAV."""
    path.parent.mkdir(parents=True, exist_ok=True)
    clipped = np.clip(stereo, -0.9999, 0.9999)
    pcm = np.round(clipped * 32767.0).astype(np.int16)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())


def read_wav_stereo(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as wf:
        ch = wf.getnchannels()
        sr = wf.getframerate()
        sw = wf.getsampwidth()
        raw = wf.readframes(wf.getnframes())
    if sr != SR or sw != 2:
        raise RuntimeError(f"Unexpected WAV format in {path}: sr={sr}, sw={sw}")
    arr = np.frombuffer(raw, dtype=np.int16).astype(np.float64) / 32768.0
    if ch == 1:
        return np.column_stack([arr, arr])
    return arr.reshape(-1, ch)[:, :2]


def resample_via_scipy(mono: np.ndarray, src_sr: int, dst_sr: int) -> np.ndarray:
    """High-quality bandlimited polyphase resampling from src_sr (22050) to dst_sr (48000)."""
    from scipy.signal import resample_poly
    g = math.gcd(src_sr, dst_sr)
    up = dst_sr // g
    down = src_sr // g
    return resample_poly(mono.astype(np.float64), up, down)


def peaking_eq(sig: np.ndarray, sr: int, freq_hz: float, q: float, gain_db: float) -> np.ndarray:
    """RBJ peaking EQ biquad filter (works on 1D or (N, 2))."""
    a = 10.0 ** (gain_db / 40.0)
    w0 = 2.0 * math.pi * freq_hz / sr
    alpha = math.sin(w0) / (2.0 * q)
    cosw = math.cos(w0)

    b0 = 1.0 + alpha * a
    b1 = -2.0 * cosw
    b2 = 1.0 - alpha * a
    a0 = 1.0 + alpha / a
    a1 = -2.0 * cosw
    a2 = 1.0 - alpha / a

    b = np.array([b0 / a0, b1 / a0, b2 / a0], dtype=np.float64)
    a_coef = np.array([1.0, a1 / a0, a2 / a0], dtype=np.float64)
    return lfilter(b, a_coef, sig, axis=0)


def soft_compress(mono: np.ndarray, threshold_db: float = -18.0, ratio: float = 3.0) -> np.ndarray:
    """Smooth RMS-envelope dynamic leveling for voice clarity."""
    sr = SR
    atk = math.exp(-1.0 / (0.008 * sr))
    rel = math.exp(-1.0 / (0.090 * sr))
    env = np.zeros_like(mono)
    cur = 0.0
    sq = mono * mono
    for i in range(len(mono)):
        x = sq[i]
        c = atk if x > cur else rel
        cur = c * cur + (1.0 - c) * x
        env[i] = math.sqrt(cur + 1e-12)
    env_db = 20.0 * np.log10(np.maximum(env, 1e-7))
    over = np.maximum(0.0, env_db - threshold_db)
    gain_db = -over * (1.0 - 1.0 / ratio)
    gain = 10.0 ** (gain_db / 20.0)
    return mono * gain


def detect_internal_pauses(
    mono: np.ndarray,
    sr: int = SR,
    rms_thresh_db: float = -40.0,
    min_dur_s: float = 0.045,
    win_s: float = 0.020,
    hop_s: float = 0.005,
    edge_margin_s: float = 0.12,
) -> list[tuple[float, float, float, float]]:
    """Detect internal low-energy pauses (< -40 dBFS) inside a synthesized cue WAV.

    Returns list of (p_start_s, p_end_s, p_dur_s, best_split_s) relative to cue start.
    """
    dur_s = len(mono) / sr
    win = max(1, int(round(win_s * sr)))
    hop = max(1, int(round(hop_s * sr)))
    if len(mono) <= win + int(2 * edge_margin_s * sr):
        return []

    raw_pauses: list[tuple[float, float]] = []
    in_pause = False
    p_start = 0.0
    for k in range(0, len(mono) - win + 1, hop):
        t_left = k / sr
        t_mid = (k + 0.5 * win) / sr
        if t_mid < edge_margin_s or t_mid > (dur_s - edge_margin_s):
            if in_pause:
                in_pause = False
                raw_pauses.append((p_start, t_mid))
            continue
        rms_db = 20.0 * math.log10(float(np.sqrt(np.mean(mono[k : k + win] ** 2) + 1e-12)))
        if rms_db < rms_thresh_db:
            if not in_pause:
                in_pause = True
                p_start = t_left
        else:
            if in_pause:
                in_pause = False
                raw_pauses.append((p_start, t_mid))
    if in_pause:
        raw_pauses.append((p_start, dur_s - edge_margin_s))

    results: list[tuple[float, float, float, float]] = []
    sub_win = max(1, int(round(0.030 * sr)))
    sub_hop = max(1, int(round(0.002 * sr)))
    for ps, pe in raw_pauses:
        pd = pe - ps
        if pd < min_dur_s:
            continue
        best_t = 0.5 * (ps + pe)
        if pd >= 0.060:
            i0 = max(0, int(round((ps + 0.15 * pd) * sr)))
            i1 = min(len(mono), int(round((pe - 0.15 * pd) * sr)))
            if i1 - i0 > sub_win:
                min_rms = float("inf")
                for idx in range(i0, i1 - sub_win + 1, sub_hop):
                    val = float(np.mean(mono[idx : idx + sub_win] ** 2))
                    if val < min_rms:
                        min_rms = val
                        best_t = (idx + 0.5 * sub_win) / sr
        results.append((ps, pe, pd, best_t))
    return results


def snap_caption_segments(
    mono: np.ndarray,
    cue_start_s: float,
    cue_end_s: float,
    caption_segments: list[tuple[float, str]],
    sr: int = SR,
) -> list[tuple[float, float, str]]:
    """Snap multi-segment caption split timestamps to real internal pauses (< -40 dBFS)."""
    if len(caption_segments) <= 1:
        return [(round(cue_start_s, 3), round(cue_end_s, 3), caption_segments[0][1])]

    dur_s = cue_end_s - cue_start_s
    pauses = detect_internal_pauses(mono, sr=sr)
    weight_sum = sum(w for w, _ in caption_segments)

    cum_w = 0.0
    split_rels: list[float] = []
    prev_rel = 0.0
    n_segs = len(caption_segments)
    for idx in range(n_segs - 1):
        cum_w += caption_segments[idx][0]
        target_rel = dur_s * (cum_w / weight_sum)
        min_rel = prev_rel + 0.25
        max_rel = dur_s - 0.25 * (n_segs - 1 - idx)

        valid = [p for p in pauses if min_rel < p[3] < max_rel]
        nearby = [p for p in valid if abs(p[3] - target_rel) <= 0.70]
        pool = nearby if nearby else valid
        if pool:
            chosen = min(
                pool,
                key=lambda p: abs(p[3] - target_rel) - 0.35 * min(p[2], 0.25) + (0.25 if p[2] < 0.060 else 0.0),
            )
            snapped_rel = chosen[3]
        else:
            snapped_rel = max(min_rel, min(max_rel, target_rel))
        split_rels.append(snapped_rel)
        prev_rel = snapped_rel

    bounds = [0.0] + split_rels + [dur_s]
    out: list[tuple[float, float, str]] = []
    for i, (_, txt) in enumerate(caption_segments):
        s0 = cue_start_s + bounds[i]
        s1 = cue_end_s if i == n_segs - 1 else cue_start_s + bounds[i + 1]
        out.append((round(s0, 3), round(s1, 3), txt))
    return out


def build_vo_track() -> tuple[np.ndarray, list[dict]]:
    """Synthesize all 11 Hinglish VO cues via Piper, process, align, and return (stereo_60s, cue_timings)."""
    model_path = MODELS_DIR / "hi_IN-priyamvada-medium.onnx"
    if not model_path.exists():
        raise FileNotFoundError(f"Piper model missing: {model_path}")

    voice = PiperVoice.load(str(model_path))
    syn_cfg = SynthesisConfig(length_scale=0.82, noise_scale=0.55, noise_w_scale=0.75)

    sos_hp = butter(4, 80.0, btype="highpass", fs=SR, output="sos")
    sos_lp = butter(2, 11500.0, btype="lowpass", fs=SR, output="sos")

    vo_mono = np.zeros(TOTAL_SAMPLES, dtype=np.float64)
    cue_timings: list[dict] = []

    for cue in VO_CUES:
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            voice.synthesize_wav(cue.devanagari_text, wf, syn_config=syn_cfg)
        buf.seek(0)
        with wave.open(buf, "rb") as wf:
            src_sr = wf.getframerate()
            raw = np.frombuffer(wf.readframes(wf.getnframes()), dtype=np.int16).astype(np.float64) / 32768.0

        # Trim silence padding at head/tail
        nz = np.where(np.abs(raw) > 0.008)[0]
        if len(nz) > 0:
            s0 = max(0, int(nz[0]) - int(0.025 * src_sr))
            s1 = min(len(raw), int(nz[-1]) + int(0.045 * src_sr))
            raw = raw[s0:s1]

        # Resample 22050 -> 48000 Hz
        seg = resample_via_scipy(raw, src_sr, SR)

        # If a cue slightly exceeds max_end_s - start_s, gently time-compress <= 6% via linear interp
        budget_s = cue.max_end_s - cue.start_s
        dur_s = len(seg) / SR
        if dur_s > budget_s:
            scale = budget_s / dur_s
            if scale < 0.85:
                raise RuntimeError(f"{cue.cue_id} too long ({dur_s:.2f}s > {budget_s:.2f}s)")
            new_len = int(round(budget_s * SR))
            seg = np.interp(
                np.linspace(0, len(seg) - 1, new_len),
                np.arange(len(seg)),
                seg,
            )
            dur_s = len(seg) / SR

        # Clean voice processing: 80 Hz HPF, gentle 3 kHz presence clarity (+2.8 dB), 11.5 kHz air rolloff
        seg = sosfiltfilt(sos_hp, seg)
        seg = sosfilt(sos_lp, seg)
        seg = peaking_eq(seg, SR, freq_hz=3000.0, q=1.1, gain_db=2.8)
        seg = peaking_eq(seg, SR, freq_hz=260.0, q=1.0, gain_db=-1.5)
        seg = soft_compress(seg, threshold_db=-20.0, ratio=2.8)

        # Normalize per cue to consistent RMS (~ -15.5 dBFS active speech)
        rms = float(np.sqrt(np.mean(seg * seg) + 1e-12))
        target_rms = 10.0 ** (-15.5 / 20.0)
        seg = seg * (target_rms / rms)

        # Fade edges (12 ms) to avoid clicks
        fade_n = min(int(0.012 * SR), len(seg) // 4)
        if fade_n > 1:
            seg[:fade_n] *= np.linspace(0.0, 1.0, fade_n)
            seg[-fade_n:] *= np.linspace(1.0, 0.0, fade_n)

        idx0 = int(round(cue.start_s * SR))
        idx1 = min(TOTAL_SAMPLES, idx0 + len(seg))
        placed_seg = seg[: idx1 - idx0]
        vo_mono[idx0:idx1] += placed_seg

        cue_s0 = idx0 / SR
        actual_end_s = idx1 / SR
        resolved_segs = snap_caption_segments(placed_seg, cue_s0, actual_end_s, cue.caption_segments, sr=SR)
        cue_timings.append(
            {
                "cue_id": cue.cue_id,
                "start_s": round(cue_s0, 3),
                "end_s": round(actual_end_s, 3),
                "duration_s": round((idx1 - idx0) / SR, 3),
                "devanagari_text": cue.devanagari_text,
                "caption_segments": cue.caption_segments,
                "resolved_segments": resolved_segs,
            }
        )

    # Peak ceiling <= -2.0 dBFS (~0.794)
    peak = float(np.max(np.abs(vo_mono)))
    ceiling = 10.0 ** (-2.2 / 20.0)
    if peak > ceiling:
        vo_mono *= ceiling / peak
    elif peak > 0:
        # Ensure strong clean peak near -2.5 dBFS
        target_peak = 10.0 ** (-2.5 / 20.0)
        if peak < target_peak * 0.7:
            vo_mono *= target_peak / peak

    # Convert to centered stereo with tiny subtle room width (1.5 ms very soft early reflection)
    vo_L = vo_mono.copy()
    vo_R = vo_mono.copy()
    refl_delay = int(0.009 * SR)
    vo_L[refl_delay:] += 0.04 * vo_mono[:-refl_delay]
    vo_R[refl_delay + 71:] += -0.04 * vo_mono[:-(refl_delay + 71)]
    vo_stereo = np.column_stack([vo_L, vo_R])

    # Final safety peak check <= -2.0 dBFS
    pk2 = float(np.max(np.abs(vo_stereo)))
    if pk2 > ceiling:
        vo_stereo *= ceiling / pk2

    return vo_stereo, cue_timings


# ---------------------------------------------------------------------------
# Beat-Synced Music & Diegetic Foley Synthesis (120 BPM, D minor / F major)
# ---------------------------------------------------------------------------

def midi_to_hz(midi: float) -> float:
    return 440.0 * (2.0 ** ((midi - 69.0) / 12.0))


def schroeder_reverb(stereo: np.ndarray, wet: float = 0.25, decay: float = 0.72) -> np.ndarray:
    """Fast vectorized feedback comb + allpass stereo reverb."""
    n = stereo.shape[0]
    out_l = np.zeros(n, dtype=np.float64)
    out_r = np.zeros(n, dtype=np.float64)
    # Prime delay lengths in samples (~29..43 ms)
    delays_l = [1427, 1601, 1847, 2089]
    delays_r = [1483, 1657, 1901, 2143]

    # Simple multi-tap IIR comb approximation using scipy lfilter
    for d, g in zip(delays_l, [decay, decay * 0.96, decay * 0.92, decay * 0.88]):
        b = np.zeros(d + 1)
        b[d] = 1.0
        a = np.zeros(d + 1)
        a[0] = 1.0
        a[d] = -g
        out_l += 0.25 * lfilter(b, a, stereo[:, 0])

    for d, g in zip(delays_r, [decay, decay * 0.96, decay * 0.92, decay * 0.88]):
        b = np.zeros(d + 1)
        b[d] = 1.0
        a = np.zeros(d + 1)
        a[0] = 1.0
        a[d] = -g
        out_r += 0.25 * lfilter(b, a, stereo[:, 1])

    # Smooth high-frequency damping on wet tail
    sos_damp = butter(2, 4200.0, btype="lowpass", fs=SR, output="sos")
    wet_sig = sosfilt(sos_damp, np.column_stack([out_l, out_r]))
    return (1.0 - wet) * stereo + wet * wet_sig


def synth_warm_pad_chord(
    freqs: Sequence[float],
    dur_s: float,
    cutoff_start: float = 650.0,
    cutoff_end: float = 1600.0,
    attack_s: float = 0.35,
    release_s: float = 0.45,
) -> np.ndarray:
    """Warm detuned string/pad chord with stereo spread and smooth lowpass contour."""
    n = int(round(dur_s * SR))
    t = np.arange(n, dtype=np.float64) / SR
    left = np.zeros(n, dtype=np.float64)
    right = np.zeros(n, dtype=np.float64)
    detunes = [-0.008, -0.003, 0.0, 0.0035, 0.0085]
    pans = [0.25, 0.40, 0.50, 0.60, 0.75]

    for f in freqs:
        for dt, pan in zip(detunes, pans):
            ph = 2.0 * math.pi * f * (1.0 + dt) * t
            # Rich mellow saw+tri blend (harmonics 1..6 rolled off gently)
            osc = (
                0.55 * np.sin(ph)
                + 0.24 * np.sin(2.0 * ph)
                + 0.12 * np.sin(3.0 * ph)
                + 0.06 * np.sin(4.0 * ph)
                + 0.03 * np.sin(5.0 * ph)
            )
            left += osc * (1.0 - pan)
            right += osc * pan

    sig = np.column_stack([left, right]) / max(1.0, len(freqs) * 2.5)
    # Two-stage lowpass blend for filter sweep
    sos_lo = butter(2, cutoff_start, btype="lowpass", fs=SR, output="sos")
    sos_hi = butter(2, cutoff_end, btype="lowpass", fs=SR, output="sos")
    blend = np.linspace(0.0, 1.0, n)[:, None]
    sig = (1.0 - blend) * sosfilt(sos_lo, sig, axis=0) + blend * sosfilt(sos_hi, sig, axis=0)

    # ADSR envelope
    env = np.ones(n, dtype=np.float64)
    na = min(int(attack_s * SR), n // 2)
    nr = min(int(release_s * SR), n // 2)
    if na > 0:
        env[:na] = np.sin(np.linspace(0, math.pi / 2, na)) ** 2
    if nr > 0:
        env[-nr:] = np.cos(np.linspace(0, math.pi / 2, nr)) ** 2
    return sig * env[:, None]


def synth_flute_note(freq: float, dur_s: float, rng: np.random.Generator, amp: float = 0.25) -> np.ndarray:
    """Breathy bansuri-style flute note with delayed vibrato and breath chiff."""
    n = int(round(dur_s * SR))
    t = np.arange(n, dtype=np.float64) / SR
    vib_depth = np.clip((t - 0.12) / 0.25, 0.0, 1.0) * 0.0085
    inst_freq = freq * (1.0 + vib_depth * np.sin(2.0 * math.pi * 5.3 * t))
    phase = 2.0 * math.pi * np.cumsum(inst_freq) / SR
    tone = 0.82 * np.sin(phase) + 0.14 * np.sin(2.0 * phase) + 0.04 * np.sin(3.0 * phase)

    # Breath noise chiff at attack + continuous subtle air
    noise = rng.standard_normal(n)
    sos_air = butter(2, [max(200.0, freq * 0.7), min(6000.0, freq * 3.5)], btype="bandpass", fs=SR, output="sos")
    air = sosfilt(sos_air, noise) * (0.28 * np.exp(-t / 0.07) + 0.05)

    env = np.ones(n, dtype=np.float64)
    na = min(int(0.08 * SR), n // 3)
    nr = min(int(0.16 * SR), n // 2)
    if na > 0:
        env[:na] = np.linspace(0.0, 1.0, na) ** 1.4
    if nr > 0:
        env[-nr:] = np.cos(np.linspace(0, math.pi / 2, nr)) ** 2

    mono = (tone + air) * env * amp
    return np.column_stack([mono * 0.92, mono * 1.0])


def synth_808_kick(root_hz: float = 36.71, dur_s: float = 0.42, amp: float = 0.78) -> np.ndarray:
    """Punchy trap 808 kick with pitch sweep + warm saturation."""
    n = int(round(dur_s * SR))
    t = np.arange(n, dtype=np.float64) / SR
    freq = root_hz + (155.0 - root_hz) * np.exp(-t / 0.022)
    phase = 2.0 * math.pi * np.cumsum(freq) / SR
    sub = np.sin(phase)
    click = np.sin(2.0 * math.pi * 1100.0 * t) * np.exp(-t / 0.004) * 0.25
    env = np.exp(-t / 0.19) * np.minimum(1.0, t / 0.002)
    # Soft fade end
    nr = int(0.025 * SR)
    if nr < n:
        env[-nr:] *= np.linspace(1.0, 0.0, nr)
    body = np.tanh((sub * 1.45 + click) * env) * amp
    return np.column_stack([body, body])


def synth_trap_snare(rng: np.random.Generator, amp: float = 0.48) -> np.ndarray:
    """Crisp layered trap snare + clap."""
    dur_s = 0.22
    n = int(round(dur_s * SR))
    t = np.arange(n, dtype=np.float64) / SR
    f_body = 175.0 + 130.0 * np.exp(-t / 0.015)
    body = np.sin(2.0 * math.pi * np.cumsum(f_body) / SR) * np.exp(-t / 0.045) * 0.55

    # 3 micro-bursts for clap transient + snare tail
    noise = rng.standard_normal(n)
    sos_sn = butter(2, [950.0, 7500.0], btype="bandpass", fs=SR, output="sos")
    filt_n = sosfilt(sos_sn, noise)
    clap_env = (
        np.exp(-t / 0.012)
        + 0.7 * np.exp(-np.maximum(0.0, t - 0.011) / 0.012) * (t >= 0.011)
        + 0.9 * np.exp(-np.maximum(0.0, t - 0.022) / 0.065) * (t >= 0.022)
    )
    snare = (body + filt_n * clap_env * 0.65) * amp
    # Slight stereo width on noise
    n_r = sosfilt(sos_sn, rng.standard_normal(n)) * clap_env * 0.65 * amp
    return np.column_stack([snare, body * amp + n_r])


def synth_hihat(rng: np.random.Generator, open_hat: bool = False, amp: float = 0.16) -> np.ndarray:
    dur_s = 0.18 if open_hat else 0.055
    n = int(round(dur_s * SR))
    t = np.arange(n, dtype=np.float64) / SR
    noise = rng.standard_normal(n)
    # Metallic square cluster + highpassed noise
    metal = sum(np.sign(np.sin(2.0 * math.pi * f * t)) for f in [3170.0, 4410.0, 6190.0, 8110.0]) * 0.12
    sos_hh = butter(3, 6800.0, btype="highpass", fs=SR, output="sos")
    sig = sosfilt(sos_hh, noise * 0.8 + metal)
    tau = 0.065 if open_hat else 0.014
    env = np.exp(-t / tau) * np.minimum(1.0, t / 0.001)
    mono = sig * env * amp
    return np.column_stack([mono * 0.88, mono * 1.04])


def synth_pluck(freq: float, dur_s: float = 0.38, amp: float = 0.22) -> np.ndarray:
    """Dark cinematic plucked bell/arp voice."""
    n = int(round(dur_s * SR))
    t = np.arange(n, dtype=np.float64) / SR
    sig = (
        0.65 * np.sin(2.0 * math.pi * freq * t)
        + 0.25 * np.sin(2.0 * math.pi * (2.0 * freq) * t) * np.exp(-t / 0.09)
        + 0.10 * np.sin(2.0 * math.pi * (3.0 * freq) * t) * np.exp(-t / 0.05)
    )
    env = np.exp(-t / 0.14) * np.minimum(1.0, t / 0.003)
    mono = sig * env * amp
    return np.column_stack([mono, mono])


def synth_heartbeat(amp: float = 0.65) -> np.ndarray:
    """Double-pulse realistic lub-dub heartbeat (55 Hz -> 38 Hz)."""
    dur_s = 0.48
    n = int(round(dur_s * SR))
    t = np.arange(n, dtype=np.float64) / SR
    # Lub at 0.00s
    f1 = 38.0 + 34.0 * np.exp(-t / 0.025)
    lub = np.sin(2.0 * math.pi * np.cumsum(f1) / SR) * np.exp(-t / 0.060) * np.minimum(1.0, t / 0.006)
    # Dub at 0.19s
    t2 = np.maximum(0.0, t - 0.19)
    f2 = 34.0 + 28.0 * np.exp(-t2 / 0.020)
    dub = (t >= 0.19) * np.sin(2.0 * math.pi * np.cumsum(f2) / SR) * np.exp(-t2 / 0.050) * np.minimum(1.0, t2 / 0.006)
    mono = np.tanh((lub * 1.0 + dub * 0.72) * amp)
    return np.column_stack([mono, mono])


def add_at(dst: np.ndarray, src: np.ndarray, time_s: float) -> None:
    idx = int(round(time_s * SR))
    if idx >= dst.shape[0] or idx + src.shape[0] <= 0:
        return
    src_start = max(0, -idx)
    dst_start = max(0, idx)
    length = min(dst.shape[0] - dst_start, src.shape[0] - src_start)
    if length > 0:
        dst[dst_start : dst_start + length] += src[src_start : src_start + length]


def build_music_and_sfx() -> np.ndarray:
    """Synthesize full 60.0s beat-synced cinematic music & diegetic Foley SFX stem."""
    rng = np.random.default_rng(RNG_SEED)
    dry_music = np.zeros((TOTAL_SAMPLES, 2), dtype=np.float64)
    drums_bus = np.zeros((TOTAL_SAMPLES, 2), dtype=np.float64)
    sfx_bus = np.zeros((TOTAL_SAMPLES, 2), dtype=np.float64)

    # Chord voicings in D minor / F major
    Dm = [midi_to_hz(m) for m in (50, 57, 62, 65, 69)]     # D3 A3 D4 F4 A4
    Bb = [midi_to_hz(m) for m in (46, 53, 58, 62, 65)]     # Bb2 F3 Bb3 D4 F4
    Gm = [midi_to_hz(m) for m in (43, 50, 55, 58, 62)]     # G2 D3 G3 Bb3 D4
    A7 = [midi_to_hz(m) for m in (45, 52, 57, 61, 67)]     # A2 E3 A3 C#4 G4
    Fmaj = [midi_to_hz(m) for m in (41, 48, 53, 57, 60)]   # F2 C3 F3 A3 C4
    Cmaj = [midi_to_hz(m) for m in (48, 55, 60, 64, 67)]   # C3 G3 C4 E4 G4

    # 1. 0:00 - 0:14 Intro Drone, Warm Pad & Expressive Indian Flute (Bansuri)
    # Tanpura-like warm D2+A2 harmonic drone 0.0 -> 13.7s
    t_intro = np.arange(int(13.8 * SR), dtype=np.float64) / SR
    drone = (
        0.10 * np.sin(2.0 * math.pi * midi_to_hz(38) * t_intro)
        + 0.08 * np.sin(2.0 * math.pi * midi_to_hz(45) * t_intro)
        + 0.05 * np.sin(2.0 * math.pi * midi_to_hz(50) * t_intro)
        + 0.025 * np.sin(2.0 * math.pi * midi_to_hz(57) * t_intro)
    )
    drone_env = np.minimum(1.0, t_intro / 0.4) * np.clip((13.8 - t_intro) / 0.35, 0.0, 1.0)
    dry_music[: len(t_intro), 0] += drone * drone_env * 0.95
    dry_music[: len(t_intro), 1] += drone * drone_env * 1.05

    add_at(dry_music, synth_warm_pad_chord(Dm, 4.2, 500, 900, 0.4, 0.5) * 0.42, 0.0)
    add_at(dry_music, synth_warm_pad_chord(Bb, 4.2, 550, 1050, 0.4, 0.5) * 0.40, 4.0)
    add_at(dry_music, synth_warm_pad_chord(Gm, 3.2, 600, 1200, 0.3, 0.4) * 0.42, 8.0)
    add_at(dry_music, synth_warm_pad_chord(A7, 2.7, 700, 1450, 0.25, 0.3) * 0.42, 11.0)

    # Bansuri flute phrases
    flute_notes = [
        (0.4, 62, 1.35, 0.16), (1.8, 65, 0.95, 0.17), (2.8, 64, 1.05, 0.15),
        (4.5, 69, 1.25, 0.16), (5.8, 70, 0.90, 0.17), (6.75, 69, 1.10, 0.15),
        (8.6, 67, 1.15, 0.16), (9.85, 65, 1.10, 0.16), (11.1, 64, 1.50, 0.15),
    ]
    for ts, midi, d, amp in flute_notes:
        add_at(dry_music, synth_flute_note(midi_to_hz(midi), d, rng, amp=amp), ts)

    # 2. 4.0 - 13.6s Tension Heartbeat + Ticks + Riser -> 13.6-14.0s Breath Dip
    for bt in np.arange(4.0, 13.5, 1.0):
        add_at(drums_bus, synth_heartbeat(amp=0.52), float(bt))
        # Subtle crisp tick on off-beat
        add_at(drums_bus, synth_hihat(rng, open_hat=False, amp=0.07), float(bt + 0.5))

    # Tension riser 10.0 -> 13.6s
    n_rise = int(3.6 * SR)
    tr = np.arange(n_rise, dtype=np.float64) / SR
    riser_noise = rng.standard_normal(n_rise)
    f_sweep = np.linspace(350.0, 2800.0, n_rise)
    riser_tone = np.sin(2.0 * math.pi * np.cumsum(np.linspace(110.0, 440.0, n_rise)) / SR)
    sos_r = butter(2, [400.0, 3200.0], btype="bandpass", fs=SR, output="sos")
    riser = (sosfilt(sos_r, riser_noise) * 0.25 + riser_tone * 0.18) * ((tr / 3.6) ** 2.2)
    riser[-int(0.08 * SR):] *= np.linspace(1.0, 0.0, int(0.08 * SR))
    add_at(sfx_bus, np.column_stack([riser, riser]) * 0.65, 10.0)

    # 3. 14.0 - 39.0s: 0:14 808 TRAP BEAT DROP (120 BPM, 2.0s bars)
    # Chord progression every 2s: Dm, Bb, Gm, A7
    trap_chords = [
        (14.0, Dm, 38), (16.0, Bb, 34), (18.0, Gm, 31), (20.0, A7, 33),
        (22.0, Dm, 38), (24.0, Bb, 34), (26.0, Gm, 31), (28.0, A7, 33),
        (30.0, Dm, 38), (32.0, Bb, 34), (34.0, Gm, 31), (36.0, A7, 33),
        (38.0, Dm, 38),
    ]
    for bar_t, chord, bass_midi in trap_chords:
        bar_dur = 2.0 if bar_t < 38.0 else 1.5
        cut_hi = 1850.0 if bar_t < 27.0 else 1350.0  # darker stormy filter after 27s
        add_at(dry_music, synth_warm_pad_chord(chord, bar_dur + 0.15, 700, cut_hi, 0.08, 0.25) * 0.45, bar_t)

        # Plucked synth arp (8th notes, panned slightly)
        arp_notes = chord[1:5]
        for step in range(int(bar_dur / 0.25)):
            t_note = bar_t + step * 0.25
            if t_note >= 39.2:
                break
            freq = arp_notes[step % len(arp_notes)]
            pan = 0.35 if step % 2 == 0 else 0.65
            pl = synth_pluck(freq, 0.30, amp=0.16)
            pl[:, 0] *= 1.0 - 0.35 * pan
            pl[:, 1] *= 0.65 + 0.35 * pan
            add_at(dry_music, pl, t_note)

        # 808 Kicks: Beat 1 (0.0), Beat 2-and (0.75), Beat 3-and (1.25 or 1.5)
        root_hz = midi_to_hz(bass_midi)
        add_at(drums_bus, synth_808_kick(root_hz, 0.48, amp=0.80), bar_t + 0.0)
        if bar_t + 0.75 < 39.0:
            add_at(drums_bus, synth_808_kick(root_hz, 0.34, amp=0.68), bar_t + 0.75)
        if bar_t + 1.375 < 39.0:
            add_at(drums_bus, synth_808_kick(root_hz, 0.30, amp=0.60), bar_t + 1.375)

        # Trap Snare/Clap on beats 2 & 4 (+0.5s, +1.5s)
        if bar_t + 0.5 < 39.0:
            add_at(drums_bus, synth_trap_snare(rng, amp=0.45), bar_t + 0.5)
        if bar_t + 1.5 < 39.0:
            add_at(drums_bus, synth_trap_snare(rng, amp=0.47), bar_t + 1.5)

        # 16th Hi-hats (+ trap rolls at bar ends)
        for h_i in range(int(bar_dur / 0.125)):
            ht = bar_t + h_i * 0.125
            if ht >= 39.0:
                break
            accent = 0.15 if (h_i % 2 == 0) else 0.09
            add_at(drums_bus, synth_hihat(rng, open_hat=(h_i == 14), amp=accent), ht)
            if h_i in (11, 15) and int(bar_t) in (16, 24, 32, 36):
                add_at(drums_bus, synth_hihat(rng, open_hat=False, amp=0.10), ht + 0.0625)

    # 3B. Stormy Rain / Ambience Texture (27.0 - 39.5s)
    n_storm = int(12.5 * SR)
    storm_noise = rng.standard_normal(n_storm)
    sos_storm = butter(2, [450.0, 2600.0], btype="bandpass", fs=SR, output="sos")
    storm = sosfilt(sos_storm, storm_noise) * 0.055
    ts_env = np.minimum(1.0, np.arange(n_storm) / (0.8 * SR)) * np.minimum(1.0, (n_storm - np.arange(n_storm)) / (0.8 * SR))
    add_at(sfx_bus, np.column_stack([storm, storm * 0.9]) * ts_env[:, None], 27.0)

    # 4. 39.0 - 50.0s: HEARTBEAT BREAK (40.0s) -> GOLDEN RELIEF SWELL (44.0-50.0s)
    # Emotional strings through break
    add_at(dry_music, synth_warm_pad_chord(Dm, 4.3, 550, 1050, 0.25, 0.5) * 0.52, 39.8)
    for bt in [40.0, 41.0, 42.0, 43.0]:
        add_at(drums_bus, synth_heartbeat(amp=0.58), bt)

    # Soaring heroic chord swell 44.0 - 50.0s: Bb -> C -> Fmaj (~+4.8 dB boost so 44-50s builds clearly above 40-44s break)
    add_at(dry_music, synth_warm_pad_chord(Bb, 2.2, 900, 2600, 0.22, 0.4) * 1.05, 44.0)
    add_at(dry_music, synth_warm_pad_chord(Cmaj, 2.2, 1000, 2900, 0.18, 0.4) * 1.15, 46.0)
    add_at(dry_music, synth_warm_pad_chord(Fmaj, 2.5, 1050, 3050, 0.18, 0.55) * 1.24, 48.0)

    # Expressive resolution flute melody 44.5 - 49.5s (+4.5 dB boost)
    for ts, midi, d, amp in [(44.5, 69, 1.3, 0.26), (45.9, 72, 1.4, 0.28), (47.5, 74, 1.8, 0.27)]:
        add_at(dry_music, synth_flute_note(midi_to_hz(midi), d, rng, amp=amp), ts)

    # 5. 50.0 - 52.0s: Black Reset Sub-Bass Boom + Sustained Warm Tail (NO silence > 1.5s!)
    add_at(drums_bus, synth_808_kick(34.65, dur_s=1.85, amp=0.72), 50.0)
    add_at(dry_music, synth_warm_pad_chord(Dm, 2.3, 350, 580, 0.15, 0.4) * 0.36, 49.9)

    # 6. 52.0 - 60.0s: ROSE-CRIMSON OUTRO CHORUS SWELL
    outro_chords = [(52.0, Bb, 34), (54.0, Cmaj, 36), (56.0, Dm, 38), (58.0, Fmaj, 41)]
    for bar_t, chord, bass_midi in outro_chords:
        bar_dur = 2.0 if bar_t < 58.0 else 1.88
        add_at(dry_music, synth_warm_pad_chord(chord, bar_dur, 1000, 2900, 0.12, 0.35) * 0.68, bar_t)
        root_hz = midi_to_hz(bass_midi)
        if bar_t < 58.0:
            add_at(drums_bus, synth_808_kick(root_hz, 0.48, amp=0.76), bar_t)
            add_at(drums_bus, synth_808_kick(root_hz, 0.36, amp=0.64), bar_t + 0.75)
            add_at(drums_bus, synth_trap_snare(rng, amp=0.42), bar_t + 0.5)
            add_at(drums_bus, synth_trap_snare(rng, amp=0.44), bar_t + 1.5)
            for h_i in range(16):
                add_at(drums_bus, synth_hihat(rng, open_hat=(h_i == 14), amp=0.13 if h_i % 2 == 0 else 0.08), bar_t + h_i * 0.125)
        else:
            # Final bar sustains lush chorus tail cleanly to 59.85s (no >1.5s EOF silence)
            add_at(drums_bus, synth_808_kick(root_hz, 0.90, amp=0.74), 58.0)

    # Outro counter-melody flute/bell
    for ts, midi, d, amp in [(52.2, 74, 1.4, 0.15), (53.8, 72, 1.3, 0.15), (55.3, 69, 1.4, 0.15), (57.0, 72, 2.0, 0.14)]:
        add_at(dry_music, synth_flute_note(midi_to_hz(midi), d, rng, amp=amp), ts)

    # 7. Diegetic Foley SFX
    # 14.0s Beat drop impact whoosh
    n_imp = int(0.6 * SR)
    ti = np.arange(n_imp, dtype=np.float64) / SR
    whoosh = sosfilt(butter(2, [180, 1800], btype="bandpass", fs=SR, output="sos"), rng.standard_normal(n_imp))
    whoosh *= np.exp(-ti / 0.14) * 0.35
    add_at(sfx_bus, np.column_stack([whoosh, whoosh]), 14.0)

    # UI tap clicks at 15.5s, 19.5s, 21.6s
    for tap_t in [15.5, 19.5, 21.6]:
        n_tap = int(0.03 * SR)
        tt = np.arange(n_tap, dtype=np.float64) / SR
        tap = np.sin(2.0 * math.pi * 1650.0 * tt) * np.exp(-tt / 0.004) * 0.22
        add_at(sfx_bus, np.column_stack([tap, tap]), tap_t)

    # Phone power-lock click at 25.8s & 28.6s
    for lk_t in [25.8, 28.6]:
        n_lk = int(0.045 * SR)
        tl = np.arange(n_lk, dtype=np.float64) / SR
        lk = (
            np.sin(2.0 * math.pi * 2200.0 * tl) * np.exp(-tl / 0.003) * 0.25
            + np.sin(2.0 * math.pi * 240.0 * tl) * np.exp(-tl / 0.012) * 0.22
        )
        add_at(sfx_bus, np.column_stack([lk, lk]), lk_t)

    # Subtle low-frequency Vosk RAM sonar pulse at 31.4s, 33.2s, 35.4s (covert, not alarm)
    for son_t in [31.4, 33.2, 35.4]:
        n_son = int(0.32 * SR)
        tsn = np.arange(n_son, dtype=np.float64) / SR
        f_son = np.linspace(320.0, 480.0, n_son)
        son = np.sin(2.0 * math.pi * np.cumsum(f_son) / SR) * np.exp(-tsn / 0.11) * np.minimum(1.0, tsn / 0.015) * 0.15
        add_at(sfx_bus, np.column_stack([son, son]), son_t)

    # Direct SIM SMS sent chime + soft air whoosh at 40.35s & 44.05s
    for sms_t in [40.35, 44.05]:
        n_ch = int(0.55 * SR)
        tc = np.arange(n_ch, dtype=np.float64) / SR
        c1 = np.sin(2.0 * math.pi * midi_to_hz(84) * tc) * np.exp(-tc / 0.14) * np.minimum(1.0, tc / 0.004)
        tc2 = np.maximum(0.0, tc - 0.11)
        c2 = (tc >= 0.11) * np.sin(2.0 * math.pi * midi_to_hz(91) * tc2) * np.exp(-tc2 / 0.18) * np.minimum(1.0, tc2 / 0.004)
        chime = (c1 + c2) * 0.16
        add_at(sfx_bus, np.column_stack([chime * 0.9, chime * 1.1]), sms_t)

    # Apply lush stereo reverb to melodic/pad & SFX buses (keep 808 drums dry & punchy!)
    wet_music = schroeder_reverb(dry_music, wet=0.34, decay=0.74)
    wet_sfx = schroeder_reverb(sfx_bus, wet=0.28, decay=0.65)

    # Combine stems and highpass sub-24 Hz rumble
    music_mix = wet_music + drums_bus + wet_sfx
    sos_sub_hp = butter(2, 26.0, btype="highpass", fs=SR, output="sos")
    music_mix = sosfilt(sos_sub_hp, music_mix, axis=0)

    # Smooth tail in last 180 ms (keep energy above -42 dBFS until ~59.82s so EOF silence < 0.25s!)
    fade_end = int(0.14 * SR)
    music_mix[-fade_end:] *= np.linspace(1.0, 0.0, fade_end)[:, None]
    fade_in = int(0.03 * SR)
    music_mix[:fade_in] *= np.linspace(0.0, 1.0, fade_in)[:, None]

    # Soft peak limit music_sfx cleanly around -2.0 dBFS
    pk = float(np.max(np.abs(music_mix)))
    if pk > 0:
        music_mix = np.tanh(music_mix * (0.85 / max(pk, 0.85))) * (10.0 ** (-2.0 / 20.0))
    return music_mix


# ---------------------------------------------------------------------------
# Envelope Ducking & EBU R128 Mastering
# ---------------------------------------------------------------------------

def compute_ducking_gain(vo_stereo: np.ndarray, duck_db: float = -10.5) -> np.ndarray:
    """Compute smooth per-sample ducking gain from VO RMS activity."""
    mono_vo = np.mean(np.abs(vo_stereo), axis=1)
    atk = math.exp(-1.0 / (0.025 * SR))
    rel = math.exp(-1.0 / (0.260 * SR))
    env = np.zeros(len(mono_vo), dtype=np.float64)
    cur = 0.0
    for i in range(len(mono_vo)):
        x = mono_vo[i]
        c = atk if x > cur else rel
        cur = c * cur + (1.0 - c) * x
        env[i] = cur

    # Normalize speech activity smoothly between -38 dBFS (idle) and -24 dBFS (active)
    env_db = 20.0 * np.log10(np.maximum(env, 1e-7))
    activity = np.clip((env_db - (-38.0)) / 12.0, 0.0, 1.0)
    # Box-smooth activity over 60 ms to avoid pumping
    win = int(0.06 * SR)
    kernel = np.ones(win) / win
    activity = np.convolve(activity, kernel, mode="same")
    duck_lin = 10.0 ** ((duck_db * activity) / 20.0)
    return duck_lin[:, None]


def measure_ebur128(wav_path: Path) -> tuple[float, float]:
    """Run ffmpeg ebur128=peak=true and return (integrated_lufs, true_peak_dbtp)."""
    proc = subprocess.run(
        [
            "ffmpeg", "-hide_banner", "-nostats", "-threads", "4",
            "-i", str(wav_path), "-af", "ebur128=peak=true", "-f", "null", "-",
        ],
        capture_output=True, text=True, check=True,
    )
    summary = proc.stderr.split("Summary:")[-1]
    m_i = re.search(r"I:\s*(-?\d+(?:\.\d+)?)\s*LUFS", summary)
    m_p = re.search(r"Peak:\s*(-?\d+(?:\.\d+)?)\s*dB", summary)
    if not m_i or not m_p:
        raise RuntimeError(f"Could not parse ebur128 output:\n{proc.stderr}")
    return float(m_i.group(1)), float(m_p.group(1))


def master_mix(vo_stereo: np.ndarray, music_sfx: np.ndarray, out_path: Path) -> tuple[float, float]:
    """Duck music under VO, apply gentle mid-scoop during VO, master to -15.0 LUFS / <= -1.5 dBTP."""
    duck_gain = compute_ducking_gain(vo_stereo, duck_db=-10.5)
    # Activity mask in [0, 1]
    activity = np.clip((1.0 - duck_gain[:, 0]) / (1.0 - 10.0 ** (-10.5 / 20.0)), 0.0, 1.0)

    # Gentle 1.8 kHz clarity dip on music during active VO
    music_scooped = peaking_eq(music_sfx, SR, freq_hz=1850.0, q=0.9, gain_db=-3.0)
    music_blended = (1.0 - activity[:, None]) * music_sfx + activity[:, None] * music_scooped
    music_ducked = music_blended * duck_gain

    # Initial balance: VO strong & forward, ducked music supportive; full music in breaks
    mix = 1.05 * vo_stereo + 0.62 * music_ducked

    # Iterative exact EBU R128 trim (target -15.0 LUFS, true peak <= -1.5 dBTP)
    target_lufs = -15.0
    ceiling_lin = 10.0 ** (-1.6 / 20.0)

    for _ in range(3):
        # Soft-knee limiter at -1.6 dBFS
        pk = float(np.max(np.abs(mix)))
        if pk > ceiling_lin:
            mix = np.tanh(mix / ceiling_lin) * ceiling_lin
        write_wav_stereo_16bit(out_path, mix, SR)
        lufs, tp = measure_ebur128(out_path)
        if -15.4 <= lufs <= -14.6 and tp <= -1.5:
            return lufs, tp
        delta_db = target_lufs - lufs
        mix = mix * (10.0 ** (delta_db / 20.0))

    pk = float(np.max(np.abs(mix)))
    if pk > ceiling_lin:
        mix = np.tanh(mix / ceiling_lin) * ceiling_lin
    write_wav_stereo_16bit(out_path, mix, SR)
    return measure_ebur128(out_path)


# ---------------------------------------------------------------------------
# Synchronized ASS & SRT Captions
# ---------------------------------------------------------------------------

def fmt_ass_time(sec: float) -> str:
    sec = max(0.0, sec)
    h = int(sec // 3600)
    m = int((sec % 3600) // 60)
    s = int(sec % 60)
    cs = int(round((sec - math.floor(sec)) * 100.0))
    if cs >= 100:
        cs = 99
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


def fmt_srt_time(sec: float) -> str:
    sec = max(0.0, sec)
    h = int(sec // 3600)
    m = int((sec % 3600) // 60)
    s = int(sec % 60)
    ms = int(round((sec - math.floor(sec)) * 1000.0))
    if ms >= 1000:
        ms = 999
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def strip_ass_tags(text: str) -> str:
    return re.sub(r"\{[^}]*\}", "", text)


def _rounded_rect_ass_path(x0: int, y0: int, x1: int, y1: int, r: int = 18) -> str:
    """Return an ASS \\p1 vector drawing string for a rounded rectangle in 1920x1080 space."""
    r = min(r, (x1 - x0) // 2, (y1 - y0) // 2)
    c = int(round(r * 0.55228))
    return (
        f"m {x0 + r} {y0} "
        f"l {x1 - r} {y0} "
        f"b {x1 - r + c} {y0} {x1} {y0 + r - c} {x1} {y0 + r} "
        f"l {x1} {y1 - r} "
        f"b {x1} {y1 - r + c} {x1 - r + c} {y1} {x1 - r} {y1} "
        f"l {x0 + r} {y1} "
        f"b {x0 + r - c} {y1} {x0} {y1 - r + c} {x0} {y1 - r} "
        f"l {x0} {y0 + r} "
        f"b {x0} {y0 + r - c} {x0 + r - c} {y0} {x0 + r} {y0}"
    )


def write_captions(cue_timings: list[dict], ass_path: Path, srt_path: Path) -> list[dict]:
    """Emit synchronized 1920x1080 ASS and SRT caption files locked to measured VO timings."""
    from PIL import ImageFont

    ass_path.parent.mkdir(parents=True, exist_ok=True)
    font_path = "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf"
    pil_font = ImageFont.truetype(font_path, 44) if Path(font_path).exists() else None

    # Two-layer ASS:
    #   Layer 0 (PillBox): Seamless dark translucent rounded pill (#100810 @ ~78% opacity) with soft rose border
    #   Layer 1 (Default): Crisp BorderStyle=1 white text + #F472B6 (&H00B672F4&) bold keyword highlights
    ass_header = """[Script Info]
Title: Chaitanya — Digital Guardian (The Threat Within)
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: PillBox,Noto Sans,44,&H38100810,&H00000000,&H99B672F4,&H00000000,0,0,0,0,100,100,0,0,1,1.5,0,7,0,0,0,1
Style: Default,Noto Sans,44,&H00FFFFFF,&H00B672F4,&H30080408,&H90080408,0,0,0,0,100,100,0.3,0,1,2.4,1.0,2,120,120,68,1
Style: TitleOverlay,Noto Sans,52,&H00FFFFFF,&H00B672F4,&H88100810,&H00000000,1,0,0,0,100,100,0.8,0,1,3,1,7,96,96,64,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""

    events: list[dict] = []
    for ct in cue_timings:
        resolved = ct.get("resolved_segments")
        if resolved:
            seg_iter = resolved
        else:
            t_start = ct["start_s"]
            t_end = ct["end_s"]
            total_d = max(0.2, t_end - t_start)
            segs = ct["caption_segments"]
            weight_sum = sum(w for w, _ in segs)
            cur_t = t_start
            seg_iter = []
            for idx, (w, txt) in enumerate(segs):
                seg_d = total_d * (w / weight_sum)
                seg_end = t_end if idx == len(segs) - 1 else cur_t + seg_d
                seg_iter.append((round(cur_t, 3), round(seg_end, 3), txt))
                cur_t = seg_end

        for seg_start, seg_end, txt in seg_iter:
            plain = strip_ass_tags(txt)
            lines = plain.split("\n")
            if pil_font is not None:
                max_w = max(int(pil_font.getlength(ln)) for ln in lines)
            else:
                max_w = max(len(ln) for ln in lines) * 24
            events.append(
                {
                    "cue_id": ct["cue_id"],
                    "start_s": round(seg_start, 3),
                    "end_s": round(seg_end, 3),
                    "ass_text": txt.replace("\n", "\\N"),
                    "srt_text": plain,
                    "n_lines": len(lines),
                    "max_w": max_w,
                }
            )

    ass_lines = [ass_header.rstrip()]
    srt_lines = []
    for i, ev in enumerate(events, start=1):
        t0_ass = fmt_ass_time(ev["start_s"])
        t1_ass = fmt_ass_time(ev["end_s"])
        half_w = (ev["max_w"] // 2) + 38
        x0 = max(60, 960 - half_w)
        x1 = min(1860, 960 + half_w)
        y1 = 1024
        y0 = y1 - (ev["n_lines"] * 52 + 24)
        pill_draw = _rounded_rect_ass_path(x0, y0, x1, y1, r=18)
        ass_lines.append(
            f"Dialogue: 0,{t0_ass},{t1_ass},PillBox,,0,0,0,,{{\\an7\\pos(0,0)\\p1}}{pill_draw}{{\\p0}}"
        )
        ass_lines.append(
            f"Dialogue: 1,{t0_ass},{t1_ass},Default,,0,0,0,,{ev['ass_text']}"
        )
        srt_lines.append(f"{i}\n{fmt_srt_time(ev['start_s'])} --> {fmt_srt_time(ev['end_s'])}\n{ev['srt_text']}\n")

    ass_path.write_text("\n".join(ass_lines) + "\n", encoding="utf-8")
    srt_path.write_text("\n".join(srt_lines), encoding="utf-8")
    return events


def main() -> None:
    AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    CAPTIONS_DIR.mkdir(parents=True, exist_ok=True)

    print("[1/4] Synthesizing Hindi/Hinglish VO via Piper...")
    vo_stereo, cue_timings = build_vo_track()
    vo_path = AUDIO_DIR / "vo_hinglish.wav"
    write_wav_stereo_16bit(vo_path, vo_stereo, SR)
    for ct in cue_timings:
        print(f"  {ct['cue_id']}: {ct['start_s']:5.2f}s -> {ct['end_s']:5.2f}s ({ct['duration_s']:.2f}s)")

    print("[2/4] Synthesizing beat-synced cinematic music & Foley SFX...")
    music_sfx = build_music_and_sfx()
    music_path = AUDIO_DIR / "music_sfx.wav"
    write_wav_stereo_16bit(music_path, music_sfx, SR)

    print("[3/4] Mastering ducked mix (target -14.5 to -15.5 LUFS, <= -1.5 dBTP)...")
    master_path = AUDIO_DIR / "master_mix.wav"
    lufs, tp = master_mix(vo_stereo, music_sfx, master_path)
    print(f"  master_mix.wav: Integrated={lufs:.2f} LUFS, True Peak={tp:.2f} dBTP")

    print("[4/4] Generating synchronized ASS & SRT captions...")
    ass_path = CAPTIONS_DIR / "subtitles.ass"
    srt_path = CAPTIONS_DIR / "subtitles.srt"
    events = write_captions(cue_timings, ass_path, srt_path)
    print(f"  Wrote {len(events)} synchronized subtitle events to {ass_path.name} and {srt_path.name}")

    # Sync storyboard.json caption_text/timing metadata summary if desired without overwriting shot structure
    if STORYBOARD_PATH.exists():
        sb = json.loads(STORYBOARD_PATH.read_text(encoding="utf-8"))
        sb["measured_vo_cues"] = [
            {k: v for k, v in ct.items() if k not in ("caption_segments", "resolved_segments")}
            for ct in cue_timings
        ]
        STORYBOARD_PATH.write_text(json.dumps(sb, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"  Updated measured_vo_cues in {STORYBOARD_PATH.name}")


if __name__ == "__main__":
    main()
