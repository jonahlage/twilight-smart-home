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
- Signing up or signing in uses the hosted API. A refresh keeps a signed-in session for that tab only. Closing the tab drops it.
- Govee and LIFX connect, sync, and control need a signed-in account and the API. In the demo those actions say so and do not call the network.
- If the API base is cleared, or the server cannot be reached, sign-in explains that and points to the demo instead of a generic network error.

## Features

- **Dashboard** — Favorite devices, rooms, scenes, and quick stats. After sign-in, favorites and rooms come from the account.
- **Rooms** — Devices grouped by room. A synced Govee or LIFX device with no room yet shows under Unassigned until you name one.
- **Devices** — The demo has 20 sample devices (light, fan, plug, speaker, thermostat, and lock). A signed-in home shows `GET /api/devices` and `GET /api/smart/devices` in the same cards. New accounts start empty and point to Settings to connect Govee or LIFX.
- **Scenes** — Sample routines such as Movie Night, Good Morning, Away Mode, and Bedtime. In the demo they change the sample devices. On a real account they do not change your devices.
- **Automations** — Sample rules such as sunset lights and a morning routine
- **Energy** — Sample usage charts. Signed-in homes keep the charts and label them **Coming soon: sample data**. The demo shows them as part of the sample home.
- **Settings** — Home details, Govee and LIFX for a real account, and account deletion
- **Admin** — Shown only when `GET /api/auth/me` returns `is_admin: true`. Create, copy, list, and revoke invites, and list or delete accounts. The people list does not show provider keys.

Sign-up asks for an invite code. Most people need one, and the API returns an error when a code is missing, invalid, expired, or already used. The bootstrap admin email can register once with the field left blank. A link such as `https://jonahlage.github.io/twilight-smart-home/?invite=CODE` opens sign-up with the code filled in. The UI has dark and light themes and works on desktop, tablet, and mobile.

## Connecting an API

This repository is the static frontend. `PRODUCTION_API_BASE` at the top of `app.js` is the production API root, with no trailing slash. It is set to `https://twilight-api-production-553ca0b4.up.railway.app/api`, which is what the live demo uses for sign-up and sign-in. Set it to an empty string to turn remote calls off.

- A page served from `localhost`, `127.0.0.1`, or `::1` always calls `http://localhost:5000/api`.
- Any other host uses `PRODUCTION_API_BASE`.
- An `http://` value is ignored on an HTTPS page, so GitHub Pages does not make mixed-content requests when no public API is set.

Auth routes are `POST /api/auth/register` (`invite_code` is sent when the field is filled in), `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, and `DELETE /api/auth/me` with `{password}`. The bearer token is stored in `sessionStorage` under `twilight.session` and cleared on sign-out. It is not written to `localStorage`, so closing the tab ends the session and a refresh in that tab does not.

After sign-in the dashboard loads `GET /api/devices` and `GET /api/smart/devices`. Local device controls use `PUT /api/devices/<id>`. Govee and LIFX controls use `POST /api/smart/control`. A synced device's room and favorite use `PATCH /api/smart/devices/<id>` with `{room, favorite}`. New accounts are not seeded with sample devices.

Admin routes, used only when `is_admin` is true, are `POST /api/admin/invites` with optional `{expires_in_days}` (response `{code, expires_at}`), `GET /api/admin/invites`, `DELETE /api/admin/invites/<code>`, `GET /api/admin/users`, and `DELETE /api/admin/users/<id>`. Invite links use the GitHub Pages URL plus `?invite=`. If one of these routes is not deployed yet, the screen says so instead of failing silently. A missing, invalid, expired, or already used invite code shows the API's error message.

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
