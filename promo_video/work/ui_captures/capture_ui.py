#!/usr/bin/env python3
"""
Chaitanya UI Capture & 16:9 Light Pink Presentation Composite Generator (M1: F2-F6).

Captures authentic Chaitanya web app views from an isolated temporary Express server
using Playwright + system Chromium, then composites crisp 1920x1080 16:9 Light Pink
presentation frames embedding the real captures and verified Android ChaitanyaWakeService
telemetry/SMS/Maps details.
"""

import base64
import html
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

CHAITANYA_ROOT = Path("/home/keshavnarayan501/gardian /chaitanya")
UI_CAPTURES_DIR = CHAITANYA_ROOT / "promo_video" / "work" / "ui_captures"
RAW_DIR = UI_CAPTURES_DIR / "raw"
ICON_SVG_PATH = CHAITANYA_ROOT / "public" / "icons" / "icon-192.svg"
SCRATCH_TMP_PARENT = Path(os.environ.get("TEAMWORK_TMP") or tempfile.gettempdir())
CHROMIUM_PATH = "/usr/bin/chromium"
CHROMIUM_ARGS = [
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--proxy-bypass-list=127.0.0.1,localhost,<-loopback>",
]

ACCOUNT_NAME = "Ananya Sharma"
ACCOUNT_PHONE = "+91 98XXXXXX10"
WAKE_PHRASE = "Check the blue notebook"
CIRCLE1_PHONE = "+919811223344"
CIRCLE2_PHONE = "+919820177889"
LATITUDE = 28.6139
LONGITUDE = 77.2090
ACCURACY = 12


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def wait_for_health(base_url: str, server_proc: subprocess.Popen, timeout_s: float = 15.0) -> None:
    deadline = time.monotonic() + timeout_s
    health_url = f"{base_url}/api/health"
    direct_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    while time.monotonic() < deadline:
        if server_proc.poll() is not None:
            out, err = server_proc.communicate()
            raise RuntimeError(
                f"Chaitanya server exited early (code={server_proc.returncode}): stdout={out!r} stderr={err!r}"
            )
        try:
            with direct_opener.open(health_url, timeout=1.5) as resp:
                if resp.status == 200:
                    payload = json.loads(resp.read().decode("utf-8"))
                    if payload.get("ok") is True:
                        return
        except (urllib.error.URLError, ConnectionError, TimeoutError, ValueError):
            pass
        time.sleep(0.15)
    raise RuntimeError(f"Chaitanya server did not become healthy at {health_url} within {timeout_s}s")


def wait_for_page_ready(page, check_tailwind: bool = False) -> None:
    page.wait_for_load_state("networkidle")
    page.evaluate("() => document.fonts ? document.fonts.ready : Promise.resolve()")
    if check_tailwind:
        page.wait_for_function(
            """() => {
                const svg = document.querySelector('header svg');
                return svg && svg.getBoundingClientRect().width <= 36;
            }""",
            timeout=15000,
        )
    page.wait_for_timeout(450)


def img_to_data_uri(path: Path) -> str:
    raw = path.read_bytes()
    b64 = base64.b64encode(raw).decode("ascii")
    mime = "image/svg+xml" if path.suffix.lower() == ".svg" else "image/png"
    return f"data:{mime};base64,{b64}"


def capture_live_app(base_url: str) -> dict:
    """Launch Chromium one context at a time to preserve RAM and capture raw mobile/desktop views."""
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    metadata = {"iframe_loaded": False, "live_token": "", "sent_message": ""}

    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=CHROMIUM_PATH,
            headless=True,
            args=CHROMIUM_ARGS,
        )
        try:
            # --- 1. Mobile captures (390x844 @ 3x = 1170x2532) ---
            mobile_ctx = browser.new_context(
                viewport={"width": 390, "height": 844},
                device_scale_factor=3,
                ignore_https_errors=True,
                permissions=["geolocation", "microphone"],
                geolocation={"latitude": LATITUDE, "longitude": LONGITUDE, "accuracy": ACCURACY},
            )
            page = mobile_ctx.new_page()
            page.goto(base_url, wait_until="domcontentloaded")
            wait_for_page_ready(page, check_tailwind=True)

            # F2 + F3: Welcome + Create Account
            page.fill("#account-name", ACCOUNT_NAME)
            page.fill("#account-phone", ACCOUNT_PHONE)
            # Ensure #account-form and header are both visible in mobile 390x844 viewport
            page.evaluate(
                """() => {
                    const form = document.getElementById('account-form');
                    if (form) {
                        const rect = form.getBoundingClientRect();
                        if (rect.bottom > window.innerHeight - 12) {
                            window.scrollBy(0, Math.min(rect.bottom - window.innerHeight + 20, 220));
                        }
                    }
                }"""
            )
            page.wait_for_timeout(200)
            page.screenshot(path=str(RAW_DIR / "mobile_welcome_account.png"), full_page=False)

            # Submit account -> Guardian Setup
            page.click("#btn-create-account")
            page.wait_for_selector("#view-setup:not(.hidden)")
            page.wait_for_timeout(250)

            # Grant Mic + Location permissions
            page.click("#btn-perm-mic")
            page.wait_for_function(
                "() => (document.getElementById('perm-mic-status')?.textContent || '').includes('Saved')",
                timeout=6000,
            )
            page.click("#btn-perm-loc")
            page.wait_for_function(
                "() => (document.getElementById('perm-loc-status')?.textContent || '').includes('Saved') && "
                "(document.getElementById('setup-gps-readout')?.textContent || '').includes('28.6139')",
                timeout=6000,
            )
            metadata["perm_mic"] = page.locator("#perm-mic-status").inner_text()
            metadata["perm_loc"] = page.locator("#perm-loc-status").inner_text()

            # F4: Custom Covert Wake-Phrase + Circle 1 & Circle 2
            page.fill("#input-wake-phrase", WAKE_PHRASE)
            page.fill("#input-circle1", CIRCLE1_PHONE)
            page.fill("#input-circle2", CIRCLE2_PHONE)
            page.click('#config-form button[type="submit"]')
            page.wait_for_selector("#config-save-status:not(.hidden)", timeout=4000)

            # Scroll so Step 2 (Guardian Setup + Saved badge) sits cleanly right below the sticky header
            page.evaluate(
                """() => {
                    const header = document.querySelector('header');
                    const headerH = header ? header.getBoundingClientRect().height : 130;
                    const form = document.getElementById('config-form');
                    if (form) {
                        const card = form.closest('.glass-card');
                        if (card) {
                            const targetY = window.scrollY + card.getBoundingClientRect().top - headerH - 12;
                            window.scrollTo(0, Math.max(0, targetY));
                        }
                    }
                }"""
            )
            page.wait_for_timeout(120)
            # Capture immediately before 2000ms auto-hide of #config-save-status
            page.screenshot(path=str(RAW_DIR / "mobile_guardian_setup.png"), full_page=False)

            # F5: Covert Lock Overlay
            page.evaluate("window.scrollTo(0, 0)")
            page.click("#btn-activate-lock")
            page.wait_for_selector("#covert-lock-overlay:not(.hidden)", timeout=4000)
            page.wait_for_timeout(350)
            page.screenshot(path=str(RAW_DIR / "mobile_covert_lock.png"), full_page=False)

            # Trigger hidden covert phrase while locked, then unlock and inspect Live Alert & Google Map
            page.click("#btn-demo-trigger-hidden", force=True)
            page.wait_for_timeout(900)
            page.click("#btn-unlock-screen")
            page.wait_for_selector("#covert-lock-overlay", state="hidden", timeout=4000)

            page.click('[data-tab="live"]')
            page.wait_for_selector("#view-live:not(.hidden)", timeout=4000)
            page.wait_for_function(
                "() => (document.getElementById('guardian-tier-badge')?.textContent || '').includes('TIER_1') && "
                "(document.getElementById('sent-emergency-message')?.textContent || '').includes('help me now')",
                timeout=6000,
            )
            page.wait_for_timeout(1800)

            metadata["live_token"] = page.input_value("#guardian-token-input")
            metadata["sent_message"] = page.locator("#sent-emergency-message").inner_text()

            # Check whether Google Maps iframe actually loaded inside headless Chromium
            iframe_info = page.evaluate(
                """() => {
                    const el = document.getElementById('google-map-iframe');
                    if (!el) return { ok: false };
                    const rect = el.getBoundingClientRect();
                    return { ok: rect.width > 100 && rect.height > 100, src: el.src };
                }"""
            )
            metadata["iframe_loaded"] = bool(iframe_info.get("ok"))

            # Scroll to top of #view-live so TIER_1_SILENT_WATCH, #sent-emergency-message, and Live GPS header all fit cleanly
            page.evaluate("window.scrollTo(0, 0)")
            page.wait_for_timeout(300)
            page.screenshot(path=str(RAW_DIR / "mobile_live_alert_maps.png"), full_page=False)

            page.close()
            mobile_ctx.close()

            # --- 2. Desktop captures (1440x900 @ 2x) ---
            desktop_ctx = browser.new_context(
                viewport={"width": 1440, "height": 900},
                device_scale_factor=2,
                ignore_https_errors=True,
                permissions=["geolocation", "microphone"],
                geolocation={"latitude": LATITUDE, "longitude": LONGITUDE, "accuracy": ACCURACY},
            )
            dpage = desktop_ctx.new_page()
            dpage.goto(base_url, wait_until="domcontentloaded")
            wait_for_page_ready(dpage, check_tailwind=True)

            dpage.fill("#account-name", ACCOUNT_NAME)
            dpage.fill("#account-phone", ACCOUNT_PHONE)
            dpage.evaluate(
                "() => document.querySelectorAll('.scroll-3d-card').forEach(el => el.classList.add('in-view'))"
            )
            dpage.wait_for_timeout(350)
            dpage.screenshot(path=str(RAW_DIR / "desktop_welcome.png"), full_page=False)

            dpage.click("#btn-create-account")
            dpage.wait_for_selector("#view-setup:not(.hidden)")
            dpage.click("#btn-perm-mic")
            dpage.click("#btn-perm-loc")
            dpage.wait_for_function(
                "() => (document.getElementById('setup-gps-readout')?.textContent || '').includes('28.6139')",
                timeout=5000,
            )
            dpage.fill("#input-wake-phrase", WAKE_PHRASE)
            dpage.fill("#input-circle1", CIRCLE1_PHONE)
            dpage.fill("#input-circle2", CIRCLE2_PHONE)
            dpage.click('#config-form button[type="submit"]')
            dpage.wait_for_timeout(300)
            dpage.click("#btn-test-voice")
            dpage.wait_for_timeout(900)
            dpage.click('[data-tab="live"]')
            dpage.wait_for_selector("#view-live:not(.hidden)")
            dpage.wait_for_function(
                "() => (document.getElementById('guardian-tier-badge')?.textContent || '').includes('TIER_1') && "
                "(document.getElementById('guardian-dispatch-feed')?.textContent || '').includes('help me now')",
                timeout=6000,
            )
            dpage.wait_for_timeout(2000)
            dpage.screenshot(path=str(RAW_DIR / "desktop_live.png"), full_page=False)

            dpage.close()
            desktop_ctx.close()
        finally:
            browser.close()

    return metadata


BASE_SLIDE_CSS = """
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1920px;
    height: 1080px;
    overflow: hidden;
    font-family: 'Plus Jakarta Sans', 'Inter', system-ui, sans-serif;
    color: #1e1020;
    -webkit-font-smoothing: antialiased;
  }
  .mono { font-family: 'JetBrains Mono', monospace; }
  .bg-light-pink {
    background:
      radial-gradient(circle at 12% 14%, rgba(244, 114, 182, 0.28), transparent 40%),
      radial-gradient(circle at 88% 18%, rgba(225, 29, 72, 0.18), transparent 42%),
      radial-gradient(circle at 52% 94%, rgba(236, 72, 153, 0.20), transparent 46%),
      linear-gradient(155deg, #fff5f8 0%, #fce7f3 50%, #fdf2f8 100%);
  }
  .bg-dark-rose {
    background:
      radial-gradient(circle at 16% 22%, rgba(225, 29, 72, 0.30), transparent 44%),
      radial-gradient(circle at 84% 78%, rgba(236, 72, 153, 0.22), transparent 46%),
      linear-gradient(150deg, #12060e 0%, #1f0a17 52%, #140711 100%);
    color: #fff5f8;
  }
  .glass-card {
    background: rgba(255, 255, 255, 0.88);
    border: 1.5px solid rgba(251, 207, 232, 0.95);
    box-shadow: 0 24px 60px -16px rgba(225, 29, 72, 0.16), 0 6px 18px rgba(244, 114, 182, 0.10);
    border-radius: 30px;
  }
  .glass-sub {
    background: rgba(253, 242, 248, 0.94);
    border: 1.5px solid rgba(249, 168, 212, 0.65);
    border-radius: 22px;
  }
  .dark-glass {
    background: rgba(34, 12, 26, 0.86);
    border: 1.5px solid rgba(244, 114, 182, 0.30);
    box-shadow: 0 24px 60px -16px rgba(0, 0, 0, 0.55);
    border-radius: 28px;
  }
  .phone-frame {
    background: linear-gradient(150deg, #2d1426 0%, #0d030a 52%, #2d1426 100%);
    border-radius: 52px;
    padding: 13px;
    box-shadow:
      0 36px 80px -18px rgba(131, 24, 67, 0.38),
      0 0 0 1.5px rgba(244, 114, 182, 0.45),
      inset 0 0 2px rgba(255, 255, 255, 0.25);
  }
  .phone-screen {
    border-radius: 40px;
    overflow: hidden;
    background: #fff5f8;
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: top center;
  }
  .gradient-text {
    background: linear-gradient(95deg, #ec4899 0%, #e11d48 100%);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 9px 20px;
    border-radius: 999px;
    font-size: 15px;
    font-weight: 700;
    letter-spacing: 0.02em;
  }
"""


def build_slide_01_html(icon_uri: str, mobile_welcome_uri: str) -> str:
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@500;600;700&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap" rel="stylesheet">
<style>{BASE_SLIDE_CSS}</style></head>
<body class="bg-light-pink" style="padding: 54px 72px; display: flex; flex-direction: column; justify-content: space-between;">
  <!-- Top Brand Header -->
  <div style="display: flex; align-items: center; justify-content: space-between;">
    <div style="display: flex; align-items: center; gap: 18px;">
      <img src="{icon_uri}" alt="Chaitanya Shield" style="width: 64px; height: 64px; border-radius: 18px; box-shadow: 0 12px 26px rgba(225,29,72,0.22);" />
      <div>
        <div style="display: flex; align-items: center; gap: 12px;">
          <span style="font-size: 30px; font-weight: 800; letter-spacing: -0.02em; color: #1e1020;">Chaitanya</span>
          <span class="mono" style="padding: 4px 12px; border-radius: 999px; font-size: 13px; font-weight: 700; background: #fce7f3; color: #be123c; border: 1px solid #fbcfe8;">E2EE</span>
        </div>
        <div style="font-size: 15px; color: #5c3556; font-weight: 600; margin-top: 2px;">Zero-Trace Digital Guardian · Light Pink UI</div>
      </div>
    </div>

    <div style="display: flex; align-items: center; gap: 14px;">
      <div class="pill" style="background: #fce7f3; color: #9f1239; border: 1.5px solid #fbcfe8;">
        <span style="width: 10px; height: 10px; border-radius: 999px; background: #e11d48;"></span>
        Hi, Ananya
      </div>
      <div class="mono" style="padding: 9px 18px; border-radius: 999px; font-size: 14px; font-weight: 700; background: #ecfdf5; color: #047857; border: 1.5px solid #a7f3d0;">
        0 Bytes Uploaded
      </div>
    </div>
  </div>

  <!-- Main 2-Column Content -->
  <div style="display: grid; grid-template-columns: 1.12fr 0.88fr; gap: 56px; align-items: center; flex: 1; padding: 14px 0;">
    <!-- Left Column -->
    <div style="display: flex; flex-direction: column; gap: 24px;">
      <div class="pill" style="align-self: flex-start; background: rgba(252,231,243,0.95); color: #be123c; border: 1.5px solid #f9a8d4;">
        <span style="width: 10px; height: 10px; border-radius: 999px; background: #f43f5e;"></span>
        Silent Voice-Activated Safety Shield
      </div>

      <h1 style="font-size: 58px; font-weight: 800; line-height: 1.08; letter-spacing: -0.03em; color: #1e1020;">
        Speak Your Secret Phrase.<br/>
        <span class="gradient-text">Zero Screen Trace.</span>
      </h1>

      <p style="font-size: 20px; line-height: 1.52; color: #5c3556; max-width: 780px;">
        Designed in a calming, everyday <strong style="color: #1e1020;">Light Pink glassmorphic UI</strong> (<span class="mono" style="font-size: 17px; color: #be123c;">#fff5f8 → #fce7f3</span>) so Chaitanya blends naturally on your phone—until you need instant silent protection.
      </p>

      <!-- Account Onboarding Summary Card -->
      <div class="glass-card" style="padding: 28px 32px; display: flex; flex-direction: column; gap: 18px;">
        <div style="display: flex; align-items: center; justify-content: space-between;">
          <div>
            <div style="font-size: 20px; font-weight: 800; color: #1e1020;">Instant Name &amp; Mobile Onboarding</div>
            <div style="font-size: 14px; color: #5c3556; margin-top: 3px;">Personalized profile stored locally in <span class="mono">chaitanya_account</span></div>
          </div>
          <span class="mono" style="padding: 6px 14px; border-radius: 999px; font-size: 13px; font-weight: 700; background: linear-gradient(95deg,#ec4899,#e11d48); color: #fff;">STEP 0 · ACCOUNT</span>
        </div>

        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 16px;">
          <div class="glass-sub" style="padding: 16px 20px;">
            <div style="font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: #be123c;">Full Name</div>
            <div style="font-size: 22px; font-weight: 800; color: #1e1020; margin-top: 4px;">Ananya Sharma</div>
          </div>
          <div class="glass-sub" style="padding: 16px 20px;">
            <div style="font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: #be123c;">Mobile Number</div>
            <div class="mono" style="font-size: 21px; font-weight: 700; color: #1e1020; margin-top: 5px;">+91 98XXXXXX10</div>
          </div>
        </div>

        <!-- Theme Swatches -->
        <div style="display: flex; align-items: center; justify-content: space-between; padding-top: 4px;">
          <div style="display: flex; align-items: center; gap: 10px;">
            <span style="font-size: 13px; font-weight: 700; color: #5c3556;">Light Pink Palette:</span>
            <span class="mono" style="display: inline-flex; align-items: center; gap: 6px; font-size: 12px; padding: 4px 10px; border-radius: 999px; background: #fff5f8; border: 1px solid #fbcfe8;"><span style="width:12px;height:12px;border-radius:999px;background:#fff5f8;border:1px solid #f472b6;"></span>#fff5f8</span>
            <span class="mono" style="display: inline-flex; align-items: center; gap: 6px; font-size: 12px; padding: 4px 10px; border-radius: 999px; background: #fce7f3; border: 1px solid #f9a8d4;"><span style="width:12px;height:12px;border-radius:999px;background:#fce7f3;border:1px solid #ec4899;"></span>#fce7f3</span>
            <span class="mono" style="display: inline-flex; align-items: center; gap: 6px; font-size: 12px; padding: 4px 10px; border-radius: 999px; background: #fdf2f8; border: 1px solid #f9a8d4;"><span style="width:12px;height:12px;border-radius:999px;background:#ec4899;"></span>#EC4899</span>
            <span class="mono" style="display: inline-flex; align-items: center; gap: 6px; font-size: 12px; padding: 4px 10px; border-radius: 999px; background: #fff1f2; border: 1px solid #fda4af;"><span style="width:12px;height:12px;border-radius:999px;background:#e11d48;"></span>#E11D48</span>
          </div>
          <span style="font-size: 13px; font-weight: 700; color: #047857;">✓ Create Account &amp; Continue</span>
        </div>
      </div>
    </div>

    <!-- Right Column: Real Mobile App Capture -->
    <div style="display: flex; align-items: center; justify-content: center; position: relative;">
      <div class="phone-frame" style="width: 416px; height: 874px; position: relative;">
        <img src="{mobile_welcome_uri}" alt="Chaitanya Mobile Welcome UI" class="phone-screen" />
      </div>
      <!-- Non-overlapping Callout Badge positioned beside phone bezel -->
      <div class="glass-card" style="position: absolute; bottom: 38px; left: -62px; padding: 13px 18px; border-radius: 20px; display: flex; align-items: center; gap: 12px;">
        <div style="width: 36px; height: 36px; border-radius: 11px; background: linear-gradient(135deg,#ec4899,#e11d48); color: #fff; display: flex; align-items: center; justify-content: center; font-weight: 800; font-size: 16px;">✓</div>
        <div>
          <div style="font-size: 14px; font-weight: 800; color: #1e1020;">Real Chaitanya Mobile UI</div>
          <div class="mono" style="font-size: 12px; color: #5c3556;">#view-welcome · 390×844 @3x</div>
        </div>
      </div>
    </div>
  </div>

  <!-- Footer -->
  <div style="display: flex; align-items: center; justify-content: space-between; font-size: 13px; color: #5c3556; font-weight: 600;">
    <span>PS 02: Digital Guardian — The Threat Within</span>
    <span class="mono">F2 Light Pink Theme · F3 Name &amp; Number Account</span>
  </div>
</body></html>"""


def build_slide_02_html(icon_uri: str, mobile_setup_uri: str) -> str:
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@500;600;700&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap" rel="stylesheet">
<style>{BASE_SLIDE_CSS}</style></head>
<body class="bg-light-pink" style="padding: 54px 72px; display: flex; flex-direction: column; justify-content: space-between;">
  <!-- Top Bar -->
  <div style="display: flex; align-items: center; justify-content: space-between;">
    <div style="display: flex; align-items: center; gap: 16px;">
      <img src="{icon_uri}" alt="Chaitanya Shield" style="width: 56px; height: 56px; border-radius: 16px;" />
      <div>
        <div style="display: flex; align-items: center; gap: 12px;">
          <span style="font-size: 28px; font-weight: 800; color: #1e1020;">1. Guardian Setup</span>
          <span class="mono" style="padding: 4px 12px; border-radius: 999px; font-size: 13px; font-weight: 700; background: #fce7f3; color: #be123c; border: 1px solid #fbcfe8;">Hi, Ananya</span>
        </div>
        <div style="font-size: 14px; color: #5c3556; font-weight: 600;">Custom Covert Wake-Phrase &amp; Trusted Circle Configuration</div>
      </div>
    </div>

    <div style="display: flex; align-items: center; gap: 12px;">
      <span class="mono" style="padding: 8px 16px; border-radius: 999px; font-size: 13px; font-weight: 700; background: #ecfdf5; color: #047857; border: 1.5px solid #a7f3d0;">✓ Permissions Granted (Saved)</span>
      <span class="mono" style="padding: 8px 16px; border-radius: 999px; font-size: 13px; font-weight: 700; background: #ecfdf5; color: #047857; border: 1.5px solid #a7f3d0;">0 bytes uploaded</span>
    </div>
  </div>

  <!-- Main 2-Column Content -->
  <div style="display: grid; grid-template-columns: 0.85fr 1.15fr; gap: 56px; align-items: center; flex: 1; padding: 12px 0;">
    <!-- Left: Real Guardian Setup Phone -->
    <div style="display: flex; align-items: center; justify-content: center; position: relative;">
      <div class="phone-frame" style="width: 416px; height: 874px;">
        <img src="{mobile_setup_uri}" alt="Chaitanya Guardian Setup Mobile UI" class="phone-screen" />
      </div>
    </div>

    <!-- Right: Structured Feature Callouts -->
    <div style="display: flex; flex-direction: column; gap: 22px;">
      <div class="pill" style="align-self: flex-start; background: #fce7f3; color: #be123c; border: 1.5px solid #f9a8d4;">
        STEP 1 &amp; STEP 2 · ZERO-TRACE CONFIGURATION
      </div>

      <h1 style="font-size: 50px; font-weight: 800; line-height: 1.1; letter-spacing: -0.025em; color: #1e1020;">
        Any Normal Sentence.<br/>
        <span class="gradient-text">Your Secret SOS Trigger.</span>
      </h1>

      <!-- Wake-Phrase Highlight Card -->
      <div class="glass-card" style="padding: 26px 30px; border: 2px solid #f472b6;">
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px;">
          <span style="font-size: 13px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em; color: #be123c;">Custom Covert Wake-Phrase (#input-wake-phrase)</span>
          <span class="mono" style="padding: 4px 12px; border-radius: 999px; font-size: 12px; font-weight: 700; background: #dcfce7; color: #166534; border: 1px solid #86efac;">Saved</span>
        </div>
        <div style="padding: 18px 22px; border-radius: 18px; background: linear-gradient(135deg, #ec4899 0%, #e11d48 100%); color: #ffffff; font-size: 30px; font-weight: 800; letter-spacing: -0.01em; box-shadow: 0 14px 32px rgba(225,29,72,0.24);">
          “Check the blue notebook”
        </div>
        <div style="font-size: 14px; color: #5c3556; margin-top: 12px; font-weight: 500;">
          Synced across Web <span class="mono">localStorage</span> + Android <span class="mono">ChaitanyaBridge.saveConfig()</span> (<span class="mono">chaitanya_prefs</span>)
        </div>
      </div>

      <!-- Trusted Circle Contacts + Permissions -->
      <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 18px;">
        <div class="glass-card" style="padding: 22px 24px;">
          <div style="font-size: 12px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em; color: #be123c;">Circle 1 (Primary Contact)</div>
          <div class="mono" style="font-size: 22px; font-weight: 700; color: #1e1020; margin-top: 6px;">+91 98112 23344</div>
          <div style="font-size: 13px; color: #5c3556; margin-top: 4px;">Direct SIM Auto-SMS + Live Map</div>
        </div>
        <div class="glass-card" style="padding: 22px 24px;">
          <div style="font-size: 12px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em; color: #be123c;">Circle 2 (Secondary Contact)</div>
          <div class="mono" style="font-size: 22px; font-weight: 700; color: #1e1020; margin-top: 6px;">+91 98201 77889</div>
          <div style="font-size: 13px; color: #5c3556; margin-top: 4px;">Parallel Multi-Recipient Alert</div>
        </div>
      </div>

      <!-- Permissions & GPS Pill Row -->
      <div class="glass-sub" style="padding: 18px 24px; display: flex; align-items: center; justify-content: space-between;">
        <div style="display: flex; align-items: center; gap: 14px;">
          <span style="display: inline-flex; align-items: center; gap: 7px; padding: 7px 14px; border-radius: 12px; background: #fff; border: 1px solid #fbcfe8; font-size: 13px; font-weight: 700; color: #1e1020;">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#e11d48" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v4M8 23h8"/></svg>
            Mic: <span style="color: #047857;">Granted (Saved)</span>
          </span>
          <span style="display: inline-flex; align-items: center; gap: 7px; padding: 7px 14px; border-radius: 12px; background: #fff; border: 1px solid #fbcfe8; font-size: 13px; font-weight: 700; color: #1e1020;">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#e11d48" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
            Location: <span style="color: #047857;">Granted (Saved)</span>
          </span>
        </div>
        <span class="mono" style="font-size: 13px; font-weight: 700; color: #5c3556;">GPS: 28.6139, 77.2090 (±12m)</span>
      </div>
    </div>
  </div>

  <!-- Footer -->
  <div style="display: flex; align-items: center; justify-content: space-between; font-size: 13px; color: #5c3556; font-weight: 600;">
    <span>Chaitanya · Guardian Setup (#view-setup)</span>
    <span class="mono">F4 Custom Covert Wake-Phrase · Circle 1 &amp; 2</span>
  </div>
</body></html>"""


def build_slide_03_html(icon_uri: str, mobile_lock_uri: str) -> str:
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@500;600;700&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap" rel="stylesheet">
<style>{BASE_SLIDE_CSS}</style></head>
<body class="bg-dark-rose" style="padding: 54px 72px; display: flex; flex-direction: column; justify-content: space-between;">
  <!-- Top Bar -->
  <div style="display: flex; align-items: center; justify-content: space-between;">
    <div style="display: flex; align-items: center; gap: 16px;">
      <img src="{icon_uri}" alt="Chaitanya Shield" style="width: 56px; height: 56px; border-radius: 16px; border: 1.5px solid rgba(244,114,182,0.45);" />
      <div>
        <div style="display: flex; align-items: center; gap: 12px;">
          <span style="font-size: 28px; font-weight: 800; color: #fff5f8;">Locked-Screen Offline Voice Detection</span>
          <span class="mono" style="padding: 4px 12px; border-radius: 999px; font-size: 12px; font-weight: 700; background: rgba(225,29,72,0.22); color: #fda4af; border: 1px solid rgba(244,114,182,0.45);">ChaitanyaWakeService.kt</span>
        </div>
        <div style="font-size: 14px; color: #f9a8d4; font-weight: 600;">Zero Screen Wake · Zero Audio Upload · In-RAM Vosk Speech Engine</div>
      </div>
    </div>

    <div style="display: flex; align-items: center; gap: 12px;">
      <span class="mono" style="padding: 8px 16px; border-radius: 999px; font-size: 13px; font-weight: 700; background: rgba(16,185,129,0.16); color: #6ee7b7; border: 1px solid rgba(52,211,153,0.4);">0 bytes uploaded</span>
      <span class="mono" style="padding: 8px 16px; border-radius: 999px; font-size: 13px; font-weight: 700; background: rgba(244,63,94,0.18); color: #fda4af; border: 1px solid rgba(251,113,133,0.4);">0 ms Screen Popups</span>
    </div>
  </div>

  <!-- Main 2-Column Content -->
  <div style="display: grid; grid-template-columns: 0.84fr 1.16fr; gap: 56px; align-items: center; flex: 1; padding: 12px 0;">
    <!-- Left: Real Locked Black Screen Capture (single bezel, no double frame) -->
    <div style="display: flex; align-items: center; justify-content: center; position: relative;">
      <div style="width: 416px; height: 874px; border-radius: 44px; overflow: hidden; border: 1.5px solid rgba(244,114,182,0.32); box-shadow: 0 30px 70px rgba(0,0,0,0.65); background: #000;">
        <img src="{mobile_lock_uri}" alt="Chaitanya Covert Lock Screen" style="width: 100%; height: 100%; object-fit: cover; object-position: center; transform: scale(1.13); display: block;" />
      </div>
      <!-- Subtle Acoustic RAM Listening Pill -->
      <div class="dark-glass" style="position: absolute; bottom: 38px; right: 0px; padding: 14px 20px; border-radius: 20px; display: flex; align-items: center; gap: 12px;">
        <div style="display: flex; align-items: flex-end; gap: 4px; height: 24px;">
          <span style="width: 4px; height: 10px; background: #ec4899; border-radius: 4px;"></span>
          <span style="width: 4px; height: 22px; background: #f43f5e; border-radius: 4px;"></span>
          <span style="width: 4px; height: 15px; background: #fb7185; border-radius: 4px;"></span>
          <span style="width: 4px; height: 24px; background: #ec4899; border-radius: 4px;"></span>
          <span style="width: 4px; height: 12px; background: #f43f5e; border-radius: 4px;"></span>
        </div>
        <div>
          <div style="font-size: 13px; font-weight: 800; color: #fff5f8;">16 kHz AudioRecord in RAM</div>
          <div class="mono" style="font-size: 11px; color: #f9a8d4;">Screen remains 100% locked</div>
        </div>
      </div>
    </div>

    <!-- Right: Android Background Service Architecture Cards -->
    <div style="display: flex; flex-direction: column; gap: 20px;">
      <h1 style="font-size: 46px; font-weight: 800; line-height: 1.12; letter-spacing: -0.025em; color: #fff5f8;">
        Phone Locked in Your Pocket.<br/>
        <span style="color: #fb7185;">Offline Vosk Still Listens.</span>
      </h1>

      <!-- Card 1: Offline Vosk Model in RAM -->
      <div class="dark-glass" style="padding: 22px 26px; display: flex; flex-direction: column; gap: 10px;">
        <div style="display: flex; align-items: center; justify-content: space-between;">
          <span style="font-size: 18px; font-weight: 800; color: #fff5f8;">1. Offline Vosk Engine in Volatile RAM</span>
          <span class="mono" style="font-size: 12px; padding: 4px 12px; border-radius: 999px; background: rgba(236,72,153,0.2); color: #f9a8d4; border: 1px solid rgba(244,114,182,0.35);">vosk-android:0.3.47</span>
        </div>
        <div style="font-size: 15px; color: #fce7f3; line-height: 1.5;">
          Bundled <span class="mono" style="color: #fda4af;">model-en-us</span> runs 100% offline via <span class="mono" style="color: #fda4af;">SpeechService(Recognizer(model, 16000.0f))</span>. Zero cloud audio upload, zero disk recordings, zero start/stop mic beeps.
        </div>
      </div>

      <!-- Card 2: PARTIAL_WAKE_LOCK & Survival -->
      <div class="dark-glass" style="padding: 22px 26px; display: flex; flex-direction: column; gap: 10px;">
        <div style="display: flex; align-items: center; justify-content: space-between;">
          <span style="font-size: 18px; font-weight: 800; color: #fff5f8;">2. Locked-Screen CPU Wake Lock &amp; Self-Heal</span>
          <span class="mono" style="font-size: 12px; padding: 4px 12px; border-radius: 999px; background: rgba(225,29,72,0.22); color: #fda4af; border: 1px solid rgba(251,113,133,0.35);">PARTIAL_WAKE_LOCK</span>
        </div>
        <div style="font-size: 15px; color: #fce7f3; line-height: 1.5;">
          Holds <span class="mono" style="color: #fda4af;">Chaitanya::LockedScreenAudioLock</span> so CPU keeps listening while screen is black, backed by <span class="mono" style="color: #fda4af;">AlarmManager</span> 800 ms restart &amp; <span class="mono" style="color: #fda4af;">LOCKED_BOOT_COMPLETED</span>.
        </div>
      </div>

      <!-- Card 3: Disguised Notification Replica -->
      <div class="dark-glass" style="padding: 22px 26px; display: flex; flex-direction: column; gap: 12px;">
        <div style="display: flex; align-items: center; justify-content: space-between;">
          <span style="font-size: 15px; font-weight: 700; color: #f9a8d4; text-transform: uppercase; letter-spacing: 0.06em;">3. Disguised Foreground Notification (IMPORTANCE_MIN)</span>
          <span class="mono" style="font-size: 12px; color: #6ee7b7;">Silent · No Badge · No Sound</span>
        </div>
        <!-- Authentic Android Notification Mock -->
        <div style="background: #1c1b1f; border: 1px solid #3f3b47; border-radius: 18px; padding: 16px 20px; display: flex; align-items: center; justify-content: space-between;">
          <div style="display: flex; align-items: center; gap: 16px;">
            <div style="width: 42px; height: 42px; border-radius: 999px; background: #313036; display: flex; align-items: center; justify-content: center;">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#a7f3d0" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
            </div>
            <div>
              <div style="font-size: 17px; font-weight: 700; color: #f4eff4;">Device Health Monitor</div>
              <div style="font-size: 14px; color: #cac4d0; margin-top: 2px;">Battery optimization active</div>
            </div>
          </div>
          <span class="mono" style="font-size: 12px; color: #938f99;">ID: 1042 · chaitanya_system_health</span>
        </div>
      </div>

      <!-- Bottom Metrics Strip -->
      <div style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px;">
        <div class="dark-glass" style="padding: 16px 18px; text-align: center;">
          <div class="mono" style="font-size: 22px; font-weight: 800; color: #6ee7b7;">0 Bytes</div>
          <div style="font-size: 12px; color: #f9a8d4; margin-top: 2px;">Audio Uploaded</div>
        </div>
        <div class="dark-glass" style="padding: 16px 18px; text-align: center;">
          <div class="mono" style="font-size: 22px; font-weight: 800; color: #fda4af;">0 ms</div>
          <div style="font-size: 12px; color: #f9a8d4; margin-top: 2px;">Screen Wake / Popups</div>
        </div>
        <div class="dark-glass" style="padding: 16px 18px; text-align: center;">
          <div class="mono" style="font-size: 22px; font-weight: 800; color: #fbcfe8;">15s</div>
          <div style="font-size: 12px; color: #f9a8d4; margin-top: 2px;">ARM_COOLDOWN_MS</div>
        </div>
      </div>
    </div>
  </div>

  <!-- Footer -->
  <div style="display: flex; align-items: center; justify-content: space-between; font-size: 13px; color: #f9a8d4; font-weight: 600;">
    <span>Chaitanya · #covert-lock-overlay + Android Foreground Service</span>
    <span class="mono">F5 Locked-Screen Offline Vosk Voice Detection</span>
  </div>
</body></html>"""


def build_slide_04_html(icon_uri: str, mobile_live_uri: str, sent_msg: str) -> str:
    safe_sent_msg = html.escape(
        sent_msg.strip()
        if sent_msg.strip()
        else "help me now — Live Location: https://www.google.com/maps?q=28.6139,77.209"
    )
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@500;600;700&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap" rel="stylesheet">
<style>{BASE_SLIDE_CSS}</style></head>
<body class="bg-light-pink" style="padding: 48px 68px; display: flex; flex-direction: column; justify-content: space-between;">
  <!-- Top Bar -->
  <div style="display: flex; align-items: center; justify-content: space-between;">
    <div style="display: flex; align-items: center; gap: 16px;">
      <img src="{icon_uri}" alt="Chaitanya Shield" style="width: 56px; height: 56px; border-radius: 16px;" />
      <div>
        <div style="display: flex; align-items: center; gap: 12px;">
          <span style="font-size: 28px; font-weight: 800; color: #1e1020;">Direct SIM Auto-SMS &amp; Live Google Map</span>
          <span class="mono" style="padding: 4px 12px; border-radius: 999px; font-size: 12px; font-weight: 700; background: #fce7f3; color: #be123c; border: 1px solid #fbcfe8;">TIER_1_SILENT_WATCH</span>
        </div>
        <div style="font-size: 14px; color: #5c3556; font-weight: 600;">Instant Carrier SMS via Android <span class="mono">SmsManager</span> + Real-Time AES-GCM Encrypted GPS</div>
      </div>
    </div>

    <div style="display: flex; align-items: center; gap: 12px;">
      <span class="mono" style="padding: 8px 16px; border-radius: 999px; font-size: 13px; font-weight: 700; background: #fce7f3; color: #9f1239; border: 1.5px solid #fbcfe8;">AES-GCM E2EE Verified</span>
      <span class="mono" style="padding: 8px 16px; border-radius: 999px; font-size: 13px; font-weight: 700; background: #ecfdf5; color: #047857; border: 1.5px solid #a7f3d0;">0 trace on victim phone</span>
    </div>
  </div>

  <!-- Main Content Grid -->
  <div style="display: grid; grid-template-columns: 0.82fr 1.18fr; gap: 48px; align-items: center; flex: 1; padding: 10px 0;">
    <!-- Left: Real #view-live Mobile Capture -->
    <div style="display: flex; align-items: center; justify-content: center;">
      <div class="phone-frame" style="width: 410px; height: 862px;">
        <img src="{mobile_live_uri}" alt="Chaitanya Live Alert Mobile UI" class="phone-screen" />
      </div>
    </div>

    <!-- Right: Direct SIM Auto-SMS Card + Live Google Maps Pin Panel -->
    <div style="display: flex; flex-direction: column; gap: 20px;">
      <!-- Android Direct SIM SmsManager Card -->
      <div class="glass-card" style="padding: 24px 28px; border: 2px solid #fb7185;">
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px;">
          <div style="display: flex; align-items: center; gap: 10px;">
            <span style="width: 34px; height: 34px; border-radius: 10px; background: linear-gradient(135deg,#ec4899,#e11d48); color: #fff; display: flex; align-items: center; justify-content: center;">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
            </span>
            <div>
              <div style="font-size: 16px; font-weight: 800; color: #1e1020;">Direct SIM Auto-SMS (<span class="mono" style="font-size: 14px; color: #be123c;">SmsManager</span>)</div>
              <div style="font-size: 12px; color: #5c3556; font-weight: 600;">Dispatched silently without mobile data · Circle 1 &amp; Circle 2</div>
            </div>
          </div>
          <span class="mono" style="padding: 5px 12px; border-radius: 999px; font-size: 12px; font-weight: 700; background: #ecfdf5; color: #047857; border: 1px solid #a7f3d0;">SENT VIA SIM</span>
        </div>

        <!-- SMS Bubble -->
        <div style="background: linear-gradient(135deg, #fff1f2 0%, #fce7f3 100%); border: 1.5px solid #f472b6; border-radius: 18px; padding: 16px 20px;">
          <div class="mono" style="font-size: 18px; font-weight: 700; color: #1e1020; line-height: 1.45; word-break: break-all;">
            help me now — Live Location: <span style="color: #be123c; text-decoration: underline;">https://www.google.com/maps?q=28.6139,77.2090</span>
          </div>
        </div>

        <div style="display: flex; align-items: center; justify-content: space-between; margin-top: 12px; gap: 10px;">
          <div style="display: flex; align-items: center; gap: 10px;">
            <span class="mono" style="font-size: 12px; padding: 5px 12px; border-radius: 999px; background: #fff; border: 1px solid #fbcfe8; color: #1e1020; font-weight: 700;">Circle 1: +919811223344</span>
            <span class="mono" style="font-size: 12px; padding: 5px 12px; border-radius: 999px; background: #fff; border: 1px solid #fbcfe8; color: #1e1020; font-weight: 700;">Circle 2: +919820177889</span>
          </div>
          <span class="mono" style="font-size: 11px; color: #5c3556;">SmsManager.sendTextMessage()</span>
        </div>
      </div>

      <!-- Live Google Maps Pin Panel -->
      <div class="glass-card" style="padding: 22px 26px; display: flex; flex-direction: column; gap: 14px;">
        <div style="display: flex; align-items: center; justify-content: space-between;">
          <div>
            <div style="font-size: 18px; font-weight: 800; color: #1e1020;">Live Google Map Pin — Central Secretariat, New Delhi</div>
            <div class="mono" style="font-size: 13px; color: #5c3556; margin-top: 2px;">Live GPS: 28.61390° N, 77.20900° E (±12m) · FusedLocationProviderClient HIGH_ACCURACY</div>
          </div>
          <span style="padding: 7px 14px; border-radius: 12px; background: #fce7f3; border: 1px solid #f9a8d4; color: #9f1239; font-size: 12px; font-weight: 700;">Open in Google Maps ↗</span>
        </div>

        <!-- Crisp Vector Google Maps-styled Pin Viewport -->
        <div style="position: relative; width: 100%; height: 390px; border-radius: 22px; overflow: hidden; border: 1.5px solid #fbcfe8; background: #efe9e1;">
          <svg viewBox="0 0 960 400" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg" style="display:block;">
            <!-- Map Base & Parks -->
            <rect width="960" height="400" fill="#f2efe9"/>
            <path d="M40 30 L240 20 L270 155 L70 175 Z" fill="#d8ead3"/>
            <path d="M680 245 L915 220 L930 370 L700 385 Z" fill="#d8ead3"/>
            <circle cx="480" cy="200" r="96" fill="#d8ead3" stroke="#ffffff" stroke-width="10"/>
            <!-- Secondary Streets -->
            <g stroke="#ffffff" stroke-width="6" fill="none">
              <path d="M0 95 L960 65"/>
              <path d="M0 315 L960 280"/>
              <path d="M165 0 L205 400"/>
              <path d="M760 0 L725 400"/>
              <path d="M260 0 L480 200 L710 400"/>
              <path d="M720 0 L480 200 L245 400"/>
            </g>
            <!-- Connaught Circus Concentric Roads & Arterial Avenues -->
            <g stroke="#fde293" stroke-width="12" fill="none">
              <circle cx="480" cy="200" r="142"/>
              <path d="M480 0 L480 400"/>
              <path d="M0 200 L960 200"/>
            </g>
            <g stroke="#f6c344" stroke-width="2" fill="none" opacity="0.65">
              <circle cx="480" cy="200" r="142"/>
            </g>
            <!-- Street Labels -->
            <text x="505" y="42" font-family="Inter, sans-serif" font-size="13" font-weight="700" fill="#5f6368">Sansad Marg</text>
            <text x="645" y="186" font-family="Inter, sans-serif" font-size="13" font-weight="700" fill="#5f6368">Barakhamba Rd</text>
            <text x="498" y="372" font-family="Inter, sans-serif" font-size="13" font-weight="700" fill="#5f6368">Janpath Rd</text>
            <text x="278" y="202" font-family="Inter, sans-serif" font-size="13" font-weight="700" fill="#5f6368">Connaught Circus</text>
            <!-- Accuracy Halo & Rose-Crimson Pin -->
            <circle cx="480" cy="200" r="52" fill="rgba(225,29,72,0.14)" stroke="rgba(225,29,72,0.38)" stroke-width="2"/>
            <circle cx="480" cy="200" r="24" fill="rgba(236,72,153,0.22)"/>
            <path d="M480 132 C457 132 440 149 440 172 C440 201 480 236 480 236 C480 236 520 201 520 172 C520 149 503 132 480 132 Z" fill="#e11d48" stroke="#ffffff" stroke-width="4"/>
            <circle cx="480" cy="171" r="13" fill="#ffffff"/>
            <circle cx="480" cy="171" r="6" fill="#ec4899"/>
          </svg>

          <!-- Floating Map Info Pill -->
          <div style="position: absolute; top: 16px; left: 16px; background: rgba(255,255,255,0.95); border: 1.5px solid #fbcfe8; border-radius: 14px; padding: 10px 16px; box-shadow: 0 8px 24px rgba(0,0,0,0.12);">
            <div style="display: flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 800; color: #1e1020;">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="#e11d48"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5z"/></svg>
              Ananya Sharma — Live Pin
            </div>
            <div class="mono" style="font-size: 12px; color: #be123c; font-weight: 700; margin-top: 2px;">28.6139, 77.2090 · Google Maps Link</div>
          </div>

          <div style="position: absolute; bottom: 14px; right: 16px; background: rgba(255,255,255,0.94); border: 1px solid #e5e7eb; border-radius: 10px; padding: 5px 12px; font-size: 12px; font-weight: 700; color: #374151;">
            maps.google.com/?q=28.6139,77.2090
          </div>
        </div>
      </div>
    </div>
  </div>

  <!-- Footer -->
  <div style="display: flex; align-items: center; justify-content: space-between; font-size: 13px; color: #5c3556; font-weight: 600;">
    <span>Chaitanya · #view-live + Android SmsManager Direct SIM Dispatch</span>
    <span class="mono">F6 Direct SIM Auto-SMS ("help me now") + Google Maps Live Location</span>
  </div>
</body></html>"""


def render_composites(metadata: dict) -> None:
    icon_uri = img_to_data_uri(ICON_SVG_PATH)
    mobile_welcome_uri = img_to_data_uri(RAW_DIR / "mobile_welcome_account.png")
    mobile_setup_uri = img_to_data_uri(RAW_DIR / "mobile_guardian_setup.png")
    mobile_lock_uri = img_to_data_uri(RAW_DIR / "mobile_covert_lock.png")
    mobile_live_uri = img_to_data_uri(RAW_DIR / "mobile_live_alert_maps.png")

    slides = [
        ("01_welcome_account.png", build_slide_01_html(icon_uri, mobile_welcome_uri)),
        ("02_guardian_setup_wakephrase.png", build_slide_02_html(icon_uri, mobile_setup_uri)),
        ("03_covert_lock_vosk.png", build_slide_03_html(icon_uri, mobile_lock_uri)),
        (
            "04_direct_sim_sms_maps.png",
            build_slide_04_html(icon_uri, mobile_live_uri, metadata.get("sent_message", "")),
        ),
    ]

    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=CHROMIUM_PATH,
            headless=True,
            args=CHROMIUM_ARGS,
        )
        try:
            ctx = browser.new_context(
                viewport={"width": 1920, "height": 1080},
                device_scale_factor=1,
                ignore_https_errors=True,
            )
            page = ctx.new_page()
            for filename, html_doc in slides:
                page.set_content(html_doc, wait_until="load")
                page.evaluate("() => document.fonts ? document.fonts.ready : Promise.resolve()")
                page.wait_for_timeout(350)
                out_path = UI_CAPTURES_DIR / filename
                page.screenshot(path=str(out_path), full_page=False)
            page.close()
            ctx.close()
        finally:
            browser.close()


def verify_dimensions() -> None:
    expected_mobile = (1170, 2532)
    expected_desktop = (2880, 1800)
    expected_slide = (1920, 1080)

    mobile_files = [
        "mobile_welcome_account.png",
        "mobile_guardian_setup.png",
        "mobile_covert_lock.png",
        "mobile_live_alert_maps.png",
    ]
    for name in mobile_files:
        size = Image.open(RAW_DIR / name).size
        assert size == expected_mobile, f"{name} size {size} != {expected_mobile}"

    for name in ["desktop_welcome.png", "desktop_live.png"]:
        size = Image.open(RAW_DIR / name).size
        assert size == expected_desktop, f"{name} size {size} != {expected_desktop}"

    slide_files = [
        "01_welcome_account.png",
        "02_guardian_setup_wakephrase.png",
        "03_covert_lock_vosk.png",
        "04_direct_sim_sms_maps.png",
    ]
    for name in slide_files:
        size = Image.open(UI_CAPTURES_DIR / name).size
        assert size == expected_slide, f"{name} size {size} != {expected_slide}"


def main() -> int:
    os.environ.setdefault("NO_PROXY", "127.0.0.1,localhost")
    os.environ.setdefault("no_proxy", "127.0.0.1,localhost")
    if "--render-only" in sys.argv[1:]:
        render_composites({})
        verify_dimensions()
        print(json.dumps({"ok": True, "mode": "render-only"}, indent=2))
        return 0

    SCRATCH_TMP_PARENT.mkdir(parents=True, exist_ok=True)
    port = find_free_port()
    base_url = f"http://localhost:{port}"

    with tempfile.TemporaryDirectory(prefix="chaitanya_store_", dir=str(SCRATCH_TMP_PARENT)) as tmpdir:
        store_path = os.path.join(tmpdir, "chaitanya_capture_store.json")
        env = os.environ.copy()
        env["PORT"] = str(port)
        env["CHAITANYA_STORE_PATH"] = store_path

        server_proc = subprocess.Popen(
            ["node", "server/index.js"],
            cwd=str(CHAITANYA_ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            wait_for_health(base_url, server_proc, timeout_s=15.0)
            metadata = capture_live_app(base_url)
        finally:
            server_proc.terminate()
            try:
                server_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server_proc.kill()
                server_proc.wait(timeout=5)

    render_composites(metadata)
    verify_dimensions()

    print(json.dumps({"ok": True, "port": port, "metadata": metadata}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
