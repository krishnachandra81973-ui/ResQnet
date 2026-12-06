<div align="center">
  <img src="public/icons/logo.png" alt="ResQnet Logo" width="110" />
  <h1>ResQnet</h1>
  <p><strong>Zero-Trace Covert Digital Guardian — PS 02: The Threat Within</strong></p>
  <p><strong>Live Website:</strong> <a href="https://resqnet-safety.vercel.app/">https://resqnet-safety.vercel.app/</a></p>
  <p>
    <img src="https://img.shields.io/badge/Node.js-22+-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js" />
    <img src="https://img.shields.io/badge/PWA-Installable-ec4899?style=flat-square" alt="PWA" />
    <img src="https://img.shields.io/badge/Android-Vosk%20%2B%20SmsManager-3DDC84?style=flat-square&logo=android&logoColor=white" alt="Android" />
    <img src="https://img.shields.io/badge/Encryption-AES--GCM--256-e11d48?style=flat-square" alt="AES-GCM-256" />
  </p>
</div>

---

## Overview

**ResQnet** is a discreet digital safety platform designed for threatening situations where unlocking a phone or pressing an obvious SOS button is unsafe. It combines a **Light Pink installable Web App (PWA)**, an **AES-GCM-256 encrypted backend**, and an **Android Background Voice Service** with **Direct SIM Auto-SMS**.

### Core Capabilities
| Feature | How It Works |
| :--- | :--- |
| **Covert Wake-Phrase** | Speak your saved normal phrase (default: `"Check the blue notebook"`) to silently trigger an alert with zero screen popups or alarms. |
| **Locked-Screen Covert Mode** | WebView/PWA displays a 100% black lock screen; Android service uses offline **Vosk** (`AudioRecord` in RAM, zero beep) and stops the mic immediately after triggering. |
| **Direct SIM Auto-SMS** | On Android, `SmsManager` sends `"help me now — Live Location: https://www.google.com/maps?q=..."` directly from the device SIM without external API keys. |
| **Zero-Trace Server Dispatch** | Backend supports **Official Meta WhatsApp Cloud API** & **Twilio** (configurable via environment variables) so no alert traces remain in the phone's Sent folder. |
| **E2EE Live Google Map** | GPS coordinates are encrypted in-browser using WebCrypto **AES-GCM-256** and plotted on the Guardian Live & Google Map dashboard. |

---

## Architecture

```mermaid
flowchart LR
    Web["Web / PWA (public/)"] -->|"POST /api/config & /api/arm"| Server["Express / Vercel Serverless (server/)"]
    Web -->|"AES-GCM-256 GPS (crypto.js)"| Stream["POST /api/stream"]
    Android["Android APK (android-service/)"] -->|"ChaitanyaBridge.saveConfig()"| Web
    Android -->|"SmsManager Direct SIM SMS"| Contacts["Saved Contacts (Circle 1 & 2)"]
    Android -->|"HTTPS POST /api/arm"| Server
    Server --> Dispatch["Ghost Dispatch (Meta / Twilio / Simulated)"]
    Server -->|"SSE + Polling"| Map["Guardian Live & Google Map"]
```

---

## Quick Start (Local)

```bash
npm install
npm test        # Runs automated backend lifecycle tests (5/5)
npm start       # Starts ResQnet on http://localhost:3000
```

## Android APK

- **GitHub Actions Auto-Build:** Every push to `main` builds `ResQnet.apk` via `.github/workflows/build-apk.yml` and publishes it to **Releases**.
- **Source Bundle:** Also downloadable from the web UI (`Install → Download Android Source Code (.zip)`).

---

## Environment Variables (Optional)

Set these in `.env` or Vercel Project Settings only if you want server-side WhatsApp/SMS dispatch:
- `WHATSAPP_CLOUD_TOKEN` & `WHATSAPP_PHONE_NUMBER_ID` *(Official Meta WhatsApp Cloud API)*
- `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_WHATSAPP_FROM` *(Twilio)*
