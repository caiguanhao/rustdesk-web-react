# Demo

From the repository root, `npm run dev` starts this Vite app and (via `predev`)
copies the VP9 assets to `demo/public/rustdesk-assets/`. Open the printed URL,
fill the form and press Connect. The page embeds `<RustDeskViewer autoConnect />`;
the viewer owns the canvas, overlays, toolbar and input wiring. The demo opts in to
the screenshot/recording subpath modules with `controls: true`, so the toolbar also
shows Screenshot/Record (both are absent unless a host imports/passes the modules).
The
viewer/protocol/renderer code is lazy-loaded after Connect, so the form itself
stays light. A generated `<RustDeskViewer />` snippet at the bottom follows the
selected credential mode.

```bash
npm run dev
# LAN/mobile (the page is then reachable at http://<your-ip>:5173):
npm run dev -- --host 0.0.0.0
```

Do not point this at the RustDesk client configuration on your own machine as
part of development. Use a test hbbs/hbbr and a controlled peer, or the
isolated environment in [docs/DEVELOPMENT.md](../docs/DEVELOPMENT.md)
(`npm run dev:server` / `npm run dev:peer`).

## Static demo / GitHub Pages

The public demo at <https://caiguanhao.github.io/rustdesk-web-react/> is built
with `VITE_RD_STATIC_DEMO=1`:

- password mode only; the hash / `serverKeyVerifier` UI and the
  `/api/rustdesk/credential` fetch are not available;
- no backend and no analytics; by default the demo writes nothing to
  localStorage/sessionStorage, so every field resets on reload. You can opt in
  to “Remember non-password fields” in the form; only non-secret values are
  stored, and switching back to “Nothing is saved” removes them;
- the password is used only in the page to derive the login response for the
  server entered; it is not stored, logged, or sent to us or any third party;
- served over HTTPS, so only `wss://` RustDesk endpoints work. Use a TLS-enabled
  hbbs/hbbr (or a reverse proxy) for the public demo; `ws://` LAN servers need a
  local demo run;
- the Relay Server / Relay URL radio stays available, so you can force
  `wss://<domain>/ws/relay` even when hbbs advertises an IP-based
  `RelayResponse.relay_server`.

Build and preview the static artifact:

```bash
VITE_RD_STATIC_DEMO=1 VITE_RD_BASE=/rustdesk-web-react/ npm run build:demo
VITE_RD_STATIC_DEMO=1 VITE_RD_BASE=/rustdesk-web-react/ \
  npx vite preview --config demo/vite.config.ts
# http://localhost:4173/rustdesk-web-react/
```

The Pages workflow uploads `demo/dist` and copies `LICENSE`, `NOTICE` and
`THIRD_PARTY_NOTICES.md` into `demo/dist/notices/`. Static mode rejects a
build-time `VITE_RD_PASSWORD`.

## Form and environment

Fields: Credential mode, Server, Server Key, Password, Relay override
(Relay Server or Relay URL), Device ID, Asset Base URL, plus hash-mode fields.
The static Pages build hides Credential mode, the hash fields and Asset Base
URL:

- **Relay override**: choose **Relay Server** (fallback; only used when hbbs
  does not advertise `RelayResponse.relay_server`) or **Relay URL** (explicit
  `ws(s)://...` endpoint that always wins). Use Relay URL to force the public
  Pages demo through a TLS relay such as `wss://rd.example.com/ws/relay`.
- **Plaintext password**: password is passed to the viewer directly.
- **passwordHash + serverKeyVerifier**: enter Password + Password Salt and
  click **Get passwordHash + serverKeyVerifier**. The Vite dev/preview
  middleware (`/api/rustdesk/credential`) computes
  `base64(SHA256(UTF8(password) || UTF8(salt)))` and signs
  `"1000::<serverKey>"` with a fresh Ed25519 keypair. The response fills the
  read-only Password Hash / Verifier Public Key / Verifier fields, and Connect
  uses those fetched values.

  The Salt is the controlled device's `Hash.salt`. Copy `salt = "..."` from
  its `RustDesk.toml`:

  | Platform | Path |
  | --- | --- |
  | macOS | `~/Library/Preferences/com.carriez.RustDesk/RustDesk.toml` |
  | Linux | `~/.config/rustdesk/RustDesk.toml` |
  | Linux Flatpak | `~/.var/app/com.rustdesk.RustDesk/config/rustdesk/RustDesk.toml` |
  | Windows | `%APPDATA%\RustDesk\config\RustDesk.toml` |

`VITE_RD_*` values are first-run defaults:

| Variable | Meaning |
| --- | --- |
| `VITE_RD_CREDENTIAL_MODE` | `password` (default) or `hash` |
| `VITE_RD_SERVER` | hbbs host or `host:port` |
| `VITE_RD_KEY` | hbbs Ed25519 public key (base64), self-hosted |
| `VITE_RD_SALT` | peer `Hash.salt`; copy `salt = "..."` from `RustDesk.toml` (paths above) |
| `VITE_RD_RELAY` | optional relay server fallback |
| `VITE_RD_RELAY_URL` | explicit relay URL; overrides `RelayResponse` and `VITE_RD_RELAY`; selects Relay URL mode |
| `VITE_RD_ID` | remote device ID |
| `VITE_RD_PASSWORD` | optional local password prefill; ignored and rejected in static builds |
| `VITE_RD_ASSET_BASE` | decoder asset base URL; empty uses the viewer's default `/rustdesk-assets/`; ignored in static builds (derived from `VITE_RD_BASE`) |
| `VITE_RD_STATIC_DEMO` | `1` builds the password-only static demo; disables storage and hash UI |
| `VITE_RD_BASE` | build base path; `/rustdesk-web-react/` for the Pages project site |

Copy `demo/.env.example` to `demo/.env.local` and edit it locally. The whole
`demo/.env*` family is gitignored (`demo/.env.example` is the only committed
one) because it may contain a remote-device password. Never commit a real
password or server key.

## Persistence and credential handling

- **Browser storage** defaults to “Nothing is saved in this browser; fields
  reset on reload.” Selecting “Remember non-password fields in localStorage”
  persists all form fields **except Password** under
  `localStorage['rustdesk-web-react.demo.form.v1']` and the capture module
  choices under `rustdesk-web-react.demo.capture.v1`; on the next page load they
  override the `VITE_RD_*` defaults. This includes Server Key and the capture
  settings. Switching back to the default removes those keys. The save/load
  field list is one constant; the password and the fetched hash/verifier are
  outside it and are never stored. The static Pages demo uses the same opt-in
  choice (default off).
- The viewer chunk (and its protocol/renderer dependencies) loads on Connect,
  not with the initial form.
- Password and the fetched hash/verifier are React state only. They are never
  written to localStorage, the URL or the console, and the demo does not log
  connection configs. After submit the password is cleared from the form; the
  viewer keeps the submitted credential in its session config. "Change
  settings" unmounts the viewer, disposes the session and clears the fetched
  credential (unless `VITE_RD_PASSWORD` prefills the password on the next load).
- Leave Password empty in plaintext mode to let the viewer's built-in prompt
  (or a host's `onPasswordRequired`) ask for it. Wrong-password retries stay on
  the same connection/Hash. Hash mode requires a password, Salt, and a fetched
  credential before Connect.
- Hash mode calls the local Vite dev/preview API
  `/api/rustdesk/credential`. It is a demo stand-in for a real backend: the API
  receives the plaintext password over localhost, computes the h1 from the
  supplied Salt, and returns `{ passwordHash, serverKeyVerifier }`. It is not
  part of the static build and must not be used in production. The verifier is
  a signed encoding, not encryption: its payload is plaintext and can be
  decoded by the browser.
- The generated snippet at the bottom of the page shows the selected mode with
  server/id/verifier values. In plaintext mode the password stays a
  placeholder; in hash mode, after **Get passwordHash + serverKeyVerifier**,
  the snippet contains the fetched h1 and verifier. Treat that snippet as a
  credential.

## Network, assets and troubleshooting

The demo only passes the form values to the viewer. For the host-integration
rules — HTTP vs HTTPS/WSS, `host:port` +2/+3 port shifts, reverse-proxy paths,
LAN reachability, mixed content, secure-context clipboard, CSP and
`assetBaseUrl` — use the canonical [deployment guide](../docs/DEPLOYMENT.md).
Error codes and proxy/asset diagnostics are in
[TROUBLESHOOTING.md](../docs/TROUBLESHOOTING.md).

Demo-specific notes:

- The Vite page is plain HTTP, so the demo uses `ws://`; for a LAN demo allow
  the hbbs/hbbr WebSocket ports (or put them behind the same TLS proxy).
- HTTP is not a secure context, so `navigator.clipboard` is unavailable. The
  viewer falls back to `document.execCommand('copy')` for manual copies and
  shows a paste field (long-press → Paste → Send) for local→remote text.
- Leave `Asset Base URL` empty to use the viewer's default `/rustdesk-assets/`;
  `predev` copies the assets into `demo/public/rustdesk-assets/`.

## Diagnostics

- Append `?simd=0` or `?simd=1` to force the non-SIMD/SIMD VP9 decoder. Used
  by the P5-1/P5-2 checklist to cover the iOS 15/16.3 path on newer phones.
- `/ime-events.html` logs `keydown`/`beforeinput`/`input`/composition events
  from a library-shaped hidden textarea. Use it to capture third-party IME
  behavior (e.g. Android SwiftKey) when input mapping misbehaves.
