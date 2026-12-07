# ResQnet — Locked-Screen Covert Guardian & Dead-Man Escalation Engine

**Problem Statement 02: Digital Guardian — The Threat Within**

ResQnet is a zero-trace, covert personal safety system built for threats where the attacker is physically next to the victim or has access to their phone. Unlike traditional SOS apps (obvious fake calculators, loud alarms, or SMS alerts that leave forensic traces in the Sent folder), ResQnet listens **100% in-RAM**, triggers **silently even when the screen is locked**, dispatches alerts **from the server** with zero device-side trace, and continues escalating even if the phone is smashed or switched off.

---

## Key Capabilities

1. **Covert Voice Wake-Phrase (100% On-Device RAM)**
   - Listens for a user-configured natural phrase (default: `"Check the blue notebook"`) strictly in volatile RAM — **0 bytes of audio saved or uploaded**.
   - **Locked-Screen Mode:** Screen remains completely black/unchanged (zero popups, zero vibration, zero toast) when triggered.
2. **Server-Side Ghost Dispatch (Zero Forensic Trace)**
   - Alerts to Circle 1, Circle 2, and Security Webhooks are dispatched by the backend server, leaving **zero SMS/WhatsApp/call logs** on the victim's phone.
3. **E2E Encrypted Location Stream & Disguised Check-In**
   - GPS coordinates are encrypted client-side with **WebCrypto AES-GCM** and streamed via Server-Sent Events (`GET /api/events/:token`) to the Guardian Live Map.
   - Guardians can send a **Disguised Check-In** (e.g., `"Calendar: Team sync moved to 5 PM"`) so they never blow the victim's cover.
4. **Dead-Man Heartbeat & Blind BLE Witness Relay**
   - Missing 2 consecutive heartbeats (e.g., phone smashed/powered off) auto-escalates from `TIER_1_SILENT_WATCH` to `TIER_2_ACTIVE_ESCALATION`.
   - Nearby ResQnet devices can relay an encrypted 24-byte **Blind BLE Witness** packet (`POST /api/ble-witness`) with witness GPS to trigger Tier 2 even when the victim's phone has no connectivity.
5. **Android Locked-Screen Background Service (`android-service/`)**
   - Production Kotlin `ForegroundService` (`ResQnetWakeService.kt`) using offline **Vosk** keyword spotting in RAM + `PARTIAL_WAKE_LOCK` + `FusedLocationProviderClient` + `BootReceiver.kt` for reboot persistence.

---

## Project Structure

```text
resqnet/
├── package.json
├── README.md
├── server/
│   ├── index.js               # Express + SSE server (port 3000)
│   ├── escalationEngine.js    # Tier 1 -> Tier 2 -> Tier 3 state machine & calm auto-downgrade
│   ├── ghostDispatch.js       # Server-side SMS/WhatsApp/Email/Webhook dispatcher
│   └── bleWitness.js          # Blind 24-byte BLE Witness relay handler
├── public/                    # Zero-build web app (Victim Mode, Guardian Dashboard, Split Demo)
├── tests/
│   └── api.test.js            # Node built-in test suite covering full lifecycle
└── android-service/           # Locked-screen Android ForegroundService module
    ├── ResQnetWakeService.kt
    ├── BootReceiver.kt
    ├── AndroidManifest.xml
    └── build.gradle.kts
```

---

## Setup & Run

**Prerequisites:** Node.js 18+ (for built-in `node:test`, `fetch`, and WebCrypto).

```bash
cd resqnet
npm install
npm start
```

- Server starts on **`http://localhost:3000`** (override with `PORT=8080 npm start`).
- Open:
  - **Victim Mode:** `http://localhost:3000/#victim`
  - **Guardian Live Dashboard:** `http://localhost:3000/#guardian`
  - **Split-Screen Hackathon Demo:** `http://localhost:3000/#demo`

---

## Run Tests

```bash
cd resqnet
npm test
```

(Runs `node --test tests/api.test.js` covering config, silent arm, AES-GCM stream, heartbeat loss escalation, blind BLE witness relay, Tier 2/3 escalation, disguised check-in, and safe disarm.)

---

## Android Locked-Screen Service (`android-service/`)

To integrate the native Android background listener into an Android Studio project:
1. Copy `android-service/ResQnetWakeService.kt` and `android-service/BootReceiver.kt` into `app/src/main/java/com/resqnet/guardian/`.
2. Merge permissions and `<service>` / `<receiver>` declarations from `android-service/AndroidManifest.xml` into your app manifest.
3. Add the Vosk, Play Services Location, and OkHttp dependencies from `android-service/build.gradle.kts`.
4. Place a Vosk offline model (e.g., `model-en-in`) in `app/src/main/assets/model-en-in`.
5. Configure `resqnet_prefs` (`wake_phrase`, `server_url`) and start `ResQnetWakeService` via `ContextCompat.startForegroundService(...)`.

---

## 90-Second Hackathon Stage Demo Script

Open **`http://localhost:3000/#demo`** (Split-Screen View: **Left = Victim's Locked Phone**, **Right = Guardian Live Dashboard**).

1. **0:00 – 0:15 | The Hook & Privacy Proof**
   - Point out the **100% On-Device RAM Privacy Badge** (`0 bytes uploaded`) on the Victim phone.
   - Click **"Lock Phone Screen"** — the phone dims to a realistic Android lock screen.
2. **0:15 – 0:40 | Locked-Screen Covert Wake-Phrase Trigger**
   - Speak the saved wake-phrase (`"Check the blue notebook"`) or click **"Simulate Voice Phrase"**.
   - **Highlight:** The Victim's locked screen shows **ZERO** popups, vibrations, or alerts. Meanwhile, the Guardian Dashboard immediately lights up at **`TIER_1_SILENT_WATCH`**, decrypts the AES-GCM GPS marker on the Leaflet map, and logs the **Server Ghost Dispatch** to Circle 1.
3. **0:40 – 1:05 | Phone Smash (Heartbeat Loss) & Blind BLE Witness Relay**
   - Click **"Simulate Phone Smash / Heartbeat Lost"** (or **"Trigger Blind BLE Witness Relay"**).
   - **Highlight:** Within seconds, the backend detects missed heartbeats / receives the 24-byte BLE witness packet and auto-escalates to **`TIER_2_ACTIVE_ESCALATION`**, alerting Circle 2 without needing the victim's phone alive.
4. **1:05 – 1:30 | Disguised Check-In & Tier 3 Critical Intervention**
   - On the Guardian Dashboard, click **"Disguised Check-In"** — show that the victim receives only a harmless `"Calendar: Team sync moved to 5 PM"` notification.
   - Click **"Escalate to Tier 3"** to dispatch the final encrypted breadcrumb trail to the **Campus Security / Emergency Webhook**, then conclude.

---

## Backend security work added

This source now includes a Supabase-backed phone/password registration and login flow, SMS phone verification, HttpOnly authentication cookies with refresh support, per-account emergency contacts, ownership checks for SOS session APIs, durable SOS session/event/notification audit tables, one-use short-lived tickets for EventSource, and Twilio SMS / WhatsApp provider dispatch hooks. Run `supabase/schema.sql` before configuring the server.

**This is an integration/staging build, not a production emergency-response service.** The existing escalation engine still relies on in-process memory, timers and SSE. Those mechanisms are not reliable inside Vercel serverless functions. Keep the static frontend on Vercel and host the Express API on a long-running Node service, or complete the database-backed state machine/queue refactor before relying on it. See `DEPLOYMENT.md` for exact setup and limitations.
