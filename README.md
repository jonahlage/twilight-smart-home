# TwiLight Smart Home

A smart home dashboard that runs in the browser.

[Promo video](https://twilighthome.app/twilight-promo.mp4) (about 16 MB).

## Links

- **Live app:** [twilighthome.app](https://twilighthome.app/) — sign up and sign in against the hosted API. **Try the demo** is on that screen.
- **Guest demo:** [twilighthome.app/?demo=1](https://twilighthome.app/?demo=1) — opens the sample home immediately and does not call the API. **Sign in** on that screen returns to the live app.

The hosted API is `https://api.twilighthome.app/api`.

The previous GitHub Pages address, `https://jonahlage.github.io/twilight-smart-home/`, redirects to `https://twilighthome.app/`.

## Try the demo

- **Try the demo**, or the `?demo=1` link above, opens the full dashboard: devices, rooms, scenes, automations, and energy charts. It does not call the API.
- Sample data stays in that browser tab. **Sign in** in the banner (or the sidebar) returns to the real sign-in screen and does not send a logout request.
- Signing up or signing in uses the hosted API. A refresh keeps a signed-in session for that tab only. Closing the tab drops it.
- Govee, LIFX, and Home Assistant connect, sync, and control need a signed-in account and the API. In the demo those actions say so and do not call the network.
- If the API base is cleared, or the server cannot be reached, sign-in explains that and points to the demo instead of a generic network error.

## Features

- **Dashboard** — Favorite devices, rooms, scenes, and quick stats. After sign-in, favorites and rooms come from the account.
- **Rooms** — Devices grouped by room. A synced Govee or LIFX device with no room yet shows under Unassigned until you name one.
- **Devices** — The demo has 24 sample devices (light, fan, plug, speaker, thermostat, lock, and sensor), including a Govee-style RGB lamp with scenes and a segmented light bar. A signed-in home shows `GET /api/devices` and `GET /api/smart/devices` in the same cards. Each card follows that device's capabilities: sensors show temperature in °F (the unit Govee returns) and humidity, with no power switch, and a brightness slider appears only when the device has a brightness range. Click a card for color, color temperature, scenes, segments, refresh, and rename. New accounts start empty and point to Settings to connect Govee, LIFX, or Home Assistant. Home Assistant lights, switches, fans, climate, locks, covers, and media players use controls that match that device.
- **Scenes** — A signed-in home lists, creates, edits, deletes, and activates multi-device scenes from `GET/POST /api/scenes`, `PUT/DELETE /api/scenes/<id>`, and `POST /api/scenes/<id>/activate`. Activation reports ok, partial, or error. The demo keeps the sample scenes (Movie Night, Good Morning, Away Mode, Bedtime) in the tab and can edit them in memory.
- **Automations** — A signed-in home uses the server: clock times or sunrise/sunset, with weekday and offset, actions on local or smart devices (including Home Assistant), enable, delete, run now, and run history. Sensors are not action targets. Brightness stays inside that device's range. The demo shows sample sunset and morning rules in the tab only and does not call the API.
- **Energy** — Sample usage charts. Signed-in homes keep the charts and label them **Sample data**. The demo shows them as part of the sample home.
- **Settings** — Home name, latitude, longitude, and IANA time zone (with **Use my location**), Govee, LIFX, and Home Assistant for a real account, and account deletion
- **Admin** — Shown only when `GET /api/auth/me` returns `is_admin: true`. Create, copy, list, and revoke invites, and list or delete accounts. Each person has **Send reset email**. The people list does not show provider keys.

**Forgot password?** on sign-in emails a reset link (`POST /api/auth/forgot`). The screen always shows the same success sentence. A link such as `?reset=<token>` opens a new-password form (`POST /api/auth/reset`). After it succeeds, the token is removed from the address bar and the user signs in. `?invite=` and `?demo=1` still work. The demo never calls the API.

Sign-up asks for an invite code. Most people need one, and the API returns an error when a code is missing, invalid, expired, or already used. The bootstrap admin email can register once with the field left blank. A link such as `https://twilighthome.app/?invite=CODE` opens sign-up with the code filled in. The UI has dark and light themes and works on desktop, tablet, and mobile.

## Connecting an API

This repository is the static frontend. `PRODUCTION_API_BASE` at the top of `app.js` is the production API root, with no trailing slash. It is set to `https://api.twilighthome.app/api`, which is what the live site uses for sign-up and sign-in. Set it to an empty string to turn remote calls off.

- A page served from `localhost`, `127.0.0.1`, or `::1` always calls `http://localhost:5000/api`.
- Any other host uses `PRODUCTION_API_BASE`.
- An `http://` value is ignored on an HTTPS page, so GitHub Pages does not make mixed-content requests when no public API is set.

Auth routes are `POST /api/auth/register` (`invite_code` is sent when the field is filled in), `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, `DELETE /api/auth/me` with `{password}`, `POST /api/auth/forgot` with `{email}`, and `POST /api/auth/reset` with `{token, password}`. The bearer token is stored in `sessionStorage` under `twilight.session` and cleared on sign-out. It is not written to `localStorage`, so closing the tab ends the session and a refresh in that tab does not.

After sign-in the dashboard loads `GET /api/devices` and `GET /api/smart/devices`. Local device controls use `PUT /api/devices/<id>`. Govee and LIFX controls use `POST /api/smart/control` with `{device_id, action, value}`. Brightness is an integer inside `capabilities.brightness` (1–100 on these Govee lights, never 0). Color, color temperature, scenes, DIY scenes, and segments use the actions from that same route. A synced device's room, favorite, and display name use `PATCH /api/smart/devices/<id>`. `{name: ""}` clears a custom name so the label is `vendor_name` again. Govee state refresh is `POST /api/smart/devices/<id>/refresh`. Scene lists load from `GET /api/smart/devices/<id>/scenes` and `GET /api/smart/devices/<id>/diy-scenes` when the detail panel opens. New accounts are not seeded with sample devices.

Admin routes, used only when `is_admin` is true, are `POST /api/admin/invites` with optional `{expires_in_days}` (response `{code, expires_at}`), `GET /api/admin/invites`, `DELETE /api/admin/invites/<code>`, `GET /api/admin/users`, `DELETE /api/admin/users/<id>`, and `POST /api/admin/users/<id>/reset`. A 503 on that reset route is shown as "Email isn't set up yet". Invite links use `https://twilighthome.app/` plus `?invite=`. If one of these routes is not deployed yet, the screen says so instead of failing silently. A missing, invalid, expired, or already used invite code shows the API's error message.

Home location is `GET` and `PUT /api/me/location` with `{latitude, longitude, timezone}`. Automations are `GET` and `POST /api/automations`, `PUT` and `DELETE /api/automations/<id>`, `GET /api/automations/<id>/runs`, and `POST /api/automations/<id>/run`. Scenes are `GET` and `POST /api/scenes`, `PUT` and `DELETE /api/scenes/<id>`, and `POST /api/scenes/<id>/activate`. Home Assistant uses the same smart-device routes as Govee and LIFX, with `POST /api/smart/connect` body `{provider: "homeassistant", base_url, api_key}`.

The backend is private and is not part of this repo. It hashes new passwords with bcrypt (older PBKDF2-HMAC-SHA256 hashes still verify), stores Govee and LIFX provider keys as Fernet tokens, rate-limits login and registration by IP, and uses a CORS allowlist. A series of bad passwords limits that IP for that email. It does not lock the account for every client. The allowlist needs the public site origin `https://twilighthome.app`, plus local development hosts and any extra origins configured on the server.

## Project files

- `index.html` — Auth screen, sidebar, and the seven views
- `app.js` — Auth, demo mode, devices, and smart-device controls
- `style.css` — Twilight tokens and the dark/light theme
- `auth.css` — Sign-in layout
- `base.css` — Reset and focus styles
- `favicon.svg`, `favicon.ico`, `apple-touch-icon.png`
- `CNAME` — GitHub Pages custom domain (`twilighthome.app`). The site is served at `/` on that host.

## Smart device providers

| Provider | What it covers |
|----------|----------------|
| Govee | LED lights, strips, and other home devices (free tier) |
| LIFX | Wi-Fi bulbs and strips (free tier) |
| Home Assistant | Lights, switches, fans, climate, locks, covers, and media players on a public HTTPS instance |
