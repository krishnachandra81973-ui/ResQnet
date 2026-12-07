# ResQnet backend setup (staging, not emergency-service certified)

## 1. Supabase

1. Create a Supabase project and keep the project URL, anon key, and service-role key.
2. In **SQL Editor**, run all of `supabase/schema.sql`.
3. In **Authentication → Providers → Phone**, enable phone sign-up and configure an SMS provider. Turn on phone confirmation.
4. Set a strong password policy. Consider enabling MFA. Supabase phone auth is subject to phone-number recycling/SIM-swap risk; do not treat a verified phone number as proof of a person's permanent identity.
5. Keep `SUPABASE_SERVICE_ROLE_KEY` exclusively in server environment variables. It bypasses Row Level Security.

## 2. Twilio notifications

1. Configure a Twilio SMS-capable sender and set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_FROM_NUMBER`.
2. For WhatsApp, configure an approved WhatsApp sender and set `TWILIO_WHATSAPP_FROM`, or configure Meta Cloud API variables.
3. For production WhatsApp alerts, use an approved template where the provider requires one. Free-form messages may be rejected outside the customer-service window.
4. In India, register the required SMS sender/template/content with the applicable TRAI DLT operator before production SMS. Provider credentials alone do not make messages compliant or deliverable.
5. Test only with consenting contacts and provider test/sandbox numbers first. The app logs provider acceptance; that is not proof that a recipient received or read an alert.

## 3. Environment variables

Copy `.env.example` into your hosting provider's environment settings and fill in real values. Never commit `.env` or credentials. Use the service-role key only on the server. Set `ALLOWED_ORIGINS` to the exact deployed frontend origin(s). If the API runs on a separate host, set `window.RESQNET_API_BASE` in `public/index.html` to that API's HTTPS origin. Cross-origin auth uses Secure, HttpOnly, SameSite=None cookies and credentialed CORS; never use plain HTTP in production.

## 4. Important hosting limitation

The existing `server/escalationEngine.js` uses in-process Maps, timers, and Server-Sent Events. Vercel Functions are serverless and may be cold-started, frozen, or run in separate instances. Therefore the current heartbeat monitor, in-memory session engine, and SSE dashboard are **not reliable on Vercel**, even though SOS rows are also written to Supabase. Do not use this build as a real emergency service on Vercel as-is.

For a staging deployment, keep the static frontend on Vercel and run the Express API on a long-lived Node host (Render, Railway, or Fly.io), with Supabase as the database. A production Vercel-only design needs a further refactor: make every state transition database-backed, use Supabase Realtime (or another durable event channel) instead of in-process SSE, and use a durable scheduled worker/queue for heartbeat deadlines and retries. That refactor is not completed in this package.

## 5. Emergency and device limitations

- No police dispatch integration is included. Nearby police stations can be displayed as information, but this backend does not contact police control rooms. In India, the user should retain the direct **112** emergency option.
- Browser microphone listening cannot be guaranteed while Android is locked or the browser is suspended. Use the native Android foreground service and test on the exact Android/OEM versions; do not rely on a PWA alone.
- The current guardian session token is not a substitute for guardian account authorization in a production dashboard. Guardian invitations, roles, consent, revocation, and audited access still need implementation.
- Do not use fake/test contact numbers or a dummy webhook. Do not claim messages or location reached anyone until verified end-to-end on real devices and provider accounts.

## 6. Local checks

```bash
npm ci
npm test
npm start
```

The automated API tests run in an explicit test-only unauthenticated mode. That mode is enabled only by the test file and must never be enabled in production.
