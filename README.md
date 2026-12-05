# TwiLight Smart Home

A smart home dashboard that runs in the browser.

[Promo video](https://jonahlage.github.io/twilight-smart-home/twilight-promo.mp4) (about 16 MB).

## Links

- **Live app:** [jonahlage.github.io/twilight-smart-home](https://jonahlage.github.io/twilight-smart-home/) — sign up and sign in against the hosted API. **Try the demo** is on that screen.
- **Guest demo:** [jonahlage.github.io/twilight-smart-home/?demo=1](https://jonahlage.github.io/twilight-smart-home/?demo=1) — opens the sample home immediately and does not call the API. **Sign in** on that screen returns to the live app.

The hosted API is `https://twilight-api-production-553ca0b4.up.railway.app/api`.

## Try the demo

- **Try the demo**, or the `?demo=1` link above, opens the full dashboard: devices, rooms, scenes, automations, and energy charts. It does not call the API.
- Sample data stays in that browser tab. **Sign in** in the banner (or the sidebar) returns to the real sign-in screen and does not send a logout request.
- Signing up or signing in uses the hosted API. The page also checks for an existing session when it loads.
- Govee and LIFX connect, sync, and control need a signed-in account and the API. In the demo those actions say so and do not call the network.
- If the API base is cleared, or the server cannot be reached, sign-in explains that and points to the demo instead of a generic network error.

## Features

Seven views:

- **Dashboard** — Favorite devices, rooms, scenes, and quick stats
- **Rooms** — Devices grouped by room
- **Devices** — 20 sample devices across six types: light, fan, plug, speaker, thermostat, and lock. Toggle, dim, and adjust them on the page.
- **Scenes** — Routines such as Movie Night, Good Morning, Away Mode, and Bedtime
- **Automations** — Sample rules such as sunset lights and a morning routine
- **Energy** — Usage charts and a cost breakdown
- **Settings** — Home details, plus Govee and LIFX when a real account is signed in

Sign-in and sign-up work when an API is available. The UI has dark and light themes and works on desktop, tablet, and mobile.

## Connecting an API

This repository is the static frontend. `PRODUCTION_API_BASE` at the top of `app.js` is the production API root, with no trailing slash. It is set to `https://twilight-api-production-553ca0b4.up.railway.app/api`, which is what the live demo uses for sign-up and sign-in. Set it to an empty string to turn remote calls off.

- A page served from `localhost`, `127.0.0.1`, or `::1` always calls `http://localhost:5000/api`.
- Any other host uses `PRODUCTION_API_BASE`.
- An `http://` value is ignored on an HTTPS page, so GitHub Pages does not make mixed-content requests when no public API is set.

Auth routes are `/api/auth/register`, `/api/auth/login`, `/api/auth/logout`, and `/api/auth/me`. A signed-in token stays in memory for the tab and is not written to `localStorage`.

The backend is private and is not part of this repo. It hashes new passwords with bcrypt (older PBKDF2-HMAC-SHA256 hashes still verify), stores Govee and LIFX provider keys as Fernet tokens, rate-limits login and registration by IP, and uses a CORS allowlist. A series of bad passwords limits that IP for that email. It does not lock the account for every client. The allowlist covers the GitHub Pages origin, local development hosts, and any extra origins configured on the server.

## Project files

- `index.html` — Auth screen, sidebar, and the seven views
- `app.js` — Auth, demo mode, devices, and smart-device controls
- `style.css` — Twilight tokens and the dark/light theme
- `auth.css` — Sign-in layout
- `base.css` — Reset and focus styles
- `favicon.svg`, `favicon.ico`, `apple-touch-icon.png`

## Smart device providers

| Provider | What it covers |
|----------|----------------|
| Govee | LED lights, strips, and other home devices (free tier) |
| LIFX | Wi-Fi bulbs and strips (free tier) |
