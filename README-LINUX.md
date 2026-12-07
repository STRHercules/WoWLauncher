# Linux setup: launcher and CDN

Draft for Esteria Launcher **0.8.6** and its all-in-one delivery, prepared November 14, 2026.

The CDN is a Node.js service and has a direct Linux deployment path. The launcher is a Tauri desktop app with several Windows-specific runtime assumptions. The instructions below describe how to attempt a native Linux development build; they do **not** establish complete Linux launcher support or working game launch through Wine.

These commands target **Ubuntu 24.04 LTS, x86-64**, using Bash. Adapt package names for other distributions. They were checked against the delivered source and CLI options but have not been executed on Linux.

## 1. Extract and identify the components

Extract the AIO ZIP and open a terminal in its top-level folder:

```text
Esteria-AIO-0.8.6-<timestamp>/
  Launcher/
    src/                   Rust/Tauri app, UI, build tools and game-server module
    installer/             Windows installer and updater signature
  CDN/
    package/               Deployment skeleton, including server source
    src/                   Separate copy of CDN source, tests and examples
```

`Launcher/installer/*.exe` is a **Windows** installer. It is not a native Linux installer. Use `Launcher/src` to build a Linux binary. The `.cmd` files in the CDN package are Windows launchers; use the Linux commands below instead.

The CDN package intentionally contains no game client, add-on packages, account data or secrets. Empty client channels are expected until content is supplied separately. No Rust compiler or desktop environment is needed on a machine hosting only the CDN.

## 2. Install common prerequisites

```bash
sudo apt update
sudo apt install -y ca-certificates curl git build-essential pkg-config python3 unzip
```

Install **Node.js 24 LTS or newer**, including npm, using your preferred Node installation method. The CDN declares `node >=24`; an older distribution-provided Node package may not qualify.

```bash
node --version   # v24.x or newer
npm --version
```

Install dependencies on the Linux host with `npm ci`; do not copy Windows `node_modules`. The CDN's `sharp` dependency includes platform-specific native code.

## 3. Prepare the CDN skeleton

From the extracted AIO root, copy the skeleton to a **new** location owned by your current user:

```bash
export CDN_ROOT="$HOME/esteria-cdn"
test ! -e "$CDN_ROOT" || { echo 'Choose a new CDN_ROOT; destination already exists.'; exit 1; }
mkdir -p "$CDN_ROOT"
cp -a CDN/package/. "$CDN_ROOT/"
mkdir -p "$CDN_ROOT"/{client/live,client/ptr,addons,launcher-updates,social,backups}
cd "$CDN_ROOT/server"
npm ci --no-audit --no-fund
```

Keep development dependencies installed: the current start command uses `tsx`, which is a dev dependency. There is no CDN `npm run build` script or required TypeScript compilation step. `npm run dev` executes the TypeScript service directly; it is not a file-watching server.

If starting from `CDN/src` instead of `CDN/package`, copy its `server` directory into a new CDN root and create the content folders above. Supply your own `news.json`, `patchnotes.md`, empty add-on catalog and launcher release files as needed; the package skeleton already provides these.

Linux filenames are case-sensitive. A staged client must contain exactly `Wow.exe` at the channel root; `wow.exe` does not satisfy the CDN's current availability check. Preserve the case of all client paths.

## 4. Run the CDN in the foreground

In the same shell, set absolute paths explicitly:

```bash
export ESTERIA_CDN_ROOT="$CDN_ROOT"
export CLIENT_ROOT_DIR="$CDN_ROOT/client"
export CLIENT_CHANNEL=live
export CLIENT_CHANNELS=live
export LAUNCHER_UPDATES_DIR="$CDN_ROOT/launcher-updates"
export ADDONS_DIR="$CDN_ROOT/addons"
export SOCIAL_DATA_DIR="$CDN_ROOT/social"
export NEWS_FILE="$CDN_ROOT/news.json"
export PATCHNOTES_FILE="$CDN_ROOT/patchnotes.md"
export STATUS_FILE="$CDN_ROOT/status.json"
export SOCIAL_FILE="$CDN_ROOT/social.json"
export ARMORY_FILE="$CDN_ROOT/armory.json"
export DATABASE_FILE="$CDN_ROOT/database-index.json"
export PORT=7384
export REALM_HOST=127.0.0.1
export REALM_PORT=3724
export GAME_API_URL=http://127.0.0.1:8095

cd "$CDN_ROOT/server"
npm run dev
```

Stop with Ctrl+C. `CDN_ROOT` is a shell convenience variable; the service uses the other exported variables. No `.env` file is loaded automatically. Optional status/social/armory/database snapshot files can be absent; those endpoints have fallback behavior.

Set `GAME_API_URL` to the reachable game-server API origin, without `/launcher/v1`. It is a server-to-server address. `127.0.0.1` works only when the CDN and game API share the same network namespace. Set `REALM_HOST` to the reachable authentication server host for realm status checks.

The service calls `app.listen(PORT)` without restricting a bind address, so expect port 7384 to listen beyond loopback. Restrict access with your firewall and place public traffic behind an HTTPS reverse proxy. Set `SOCIAL_PUBLIC_BASE_URL=https://your-cdn.example` when publishing absolute media URLs. Set `CDN_TRUSTED_PROXIES` only to the exact proxy addresses you operate.

Keep `social` outside every static client/add-on/updater root. It holds private accounts, sessions and chat data. Back it up and run only one service against a given store. This skeleton must not replace an existing live social store.

### Check the service

From another terminal:

```bash
curl --fail http://127.0.0.1:7384/health
curl --fail http://127.0.0.1:7384/api/v2/news.json
curl --fail http://127.0.0.1:7384/api/v2/addons/catalog.json
curl --fail http://127.0.0.1:7384/api/v2/patchnotes.md
curl --fail http://127.0.0.1:7384/launcher-updates/latest.json
```

Health should report `ok: true`; the supplied news and add-on catalog are empty. Client manifest requests can return unavailable/404 while `client/live` has no `Wow.exe`. Do not create a dummy executable to bypass this check. The bundled updater metadata currently advertises the Windows installer at the existing Esteria public host.

### Run the isolated CDN tests

```bash
cd "$CDN_ROOT/server"
node --import tsx/esm --test test/cache.test.ts test/client-exclusions.test.ts test/v2-manifest.test.ts
npm run selftest:account
npm run selftest:social
npm run selftest:chat
```

These tests use isolated stores and fixtures. They do not verify your live realm, public proxy or real account sign-in.

## 5. Connect the game-server module

The CDN alone cannot provide game account registration/login, character services or live armory data. Install `Launcher/src/server-modules/mod-launcher-api` in your AzerothCore module directory, rerun CMake and rebuild the worldserver using your existing server build procedure.

Copy `conf/mod_launcher_api.conf.dist` to `mod_launcher_api.conf` beside `worldserver.conf`, enable the module and configure its listener (default port 8095). Set `LauncherApi.TrustedProxy` to the CDN's exact transport IP, then restart worldserver. Follow the module README for TLS, proxy headers and permissions. This is a separate server build; `npm ci` does not install it.

```bash
curl --fail http://127.0.0.1:8095/launcher/v1/info
```

Use the real module address if it runs elsewhere. A public reverse proxy connecting from the trusted IP must strip or overwrite `X-Launcher-Client-IP`; it must not pass arbitrary player-supplied values through.

Optional in-game chat additionally needs a separately provisioned shared `CHAT_BRIDGE_SECRET` and game-module setup. Bash/Node startup does not read `chat-secret.txt` by itself. Follow `Launcher/src/docs/in-game-chat-operations.md`; the AIO includes no live bridge secret.

## 6. Keep the CDN running with systemd (optional)

After the foreground checks pass, deploy to a fixed path such as `/srv/esteria-cdn`, install its dependencies there and assign ownership to a dedicated service account such as `esteria-cdn`. Create that account first. Stop any foreground instance before enabling the service.

Create `/etc/esteria-cdn.env` with the variables from section 4, replacing **every** `$CDN_ROOT` with the literal `/srv/esteria-cdn`. Omit `export` and use one `NAME=value` per line. systemd environment files do not expand shell variables. Protect it with `sudo chmod 600 /etc/esteria-cdn.env`.

Create `/etc/systemd/system/esteria-cdn.service`:

```ini
[Unit]
Description=Esteria CDN and account service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=esteria-cdn
Group=esteria-cdn
WorkingDirectory=/srv/esteria-cdn/server
EnvironmentFile=/etc/esteria-cdn.env
ExecStart=/usr/bin/node --import tsx/esm src/index.ts
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

Use the absolute Node 24+ executable reported by `command -v node` if it differs from `/usr/bin/node`. A Node installation inside your personal home directory may be inaccessible to the service account. Ensure that account can read the service files and write the social directory and client manifest/cache files.

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now esteria-cdn
sudo systemctl status esteria-cdn
sudo journalctl -u esteria-cdn -f
```

Changing environment settings requires a service restart. Content changes such as news, patch notes, the add-on catalog and updater metadata are read without a service restart.

## 7. Install Linux desktop build prerequisites

On the **desktop/build machine**, install the Tauri 2 prerequisites for Ubuntu 24.04:

```bash
sudo apt install -y libwebkit2gtk-4.1-dev libgtk-3-dev libssl-dev \
  libayatana-appindicator3-dev librsvg2-dev patchelf libxdo-dev
```

Install stable Rust with rustup if not already installed. Download the official installer, inspect it, then run it:

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs -o /tmp/esteria-rustup.sh
less /tmp/esteria-rustup.sh
sh /tmp/esteria-rustup.sh -y --profile minimal --default-toolchain stable
. "$HOME/.cargo/env"
rustc --version
cargo --version
```

Build inside a normal Linux filesystem, preferably under your home directory. Run the GUI in a graphical desktop session with a working display/session bus. SSH without graphical forwarding and a headless CDN server are insufficient for normal UI testing. Tray support also depends on the desktop environment.

## 8. Attempt a native launcher development build

Change to the extracted **`Launcher/src`** directory. For a repository checkout, use the repository root instead.

```bash
cd /path/to/extracted-AIO/Launcher/src
npm ci

# Temporary compatibility workaround for the current Windows settings path.
export APPDATA="${XDG_CONFIG_HOME:-$HOME/.config}"
mkdir -p "$APPDATA/EsteriaLauncher"

# Use an existing PNG icon and disable updater artifact generation for this local build.
export LINUX_CONFIG='{"bundle":{"active":false,"createUpdaterArtifacts":false,"icon":["icons/icon.png"]}}'

npm run dev -- --config "$LINUX_CONFIG"
```

The configuration is an in-memory Tauri override; no tracked configuration file needs changing. `APPDATA` must remain set whenever you run this build because the current source looks only for `APPDATA`/`LOCALAPPDATA`. It will store settings under `$APPDATA/EsteriaLauncher`.

For an unbundled release binary:

```bash
npm run build -- --no-bundle --config "$LINUX_CONFIG"
./src-tauri/target/release/esteria-launcher
```

If you set `CARGO_TARGET_DIR`, find the binary under that directory instead. This bypasses the repository's default Windows `msi`/`nsis` targets and does not require the private updater signing key. The resulting binary still needs its Linux shared-library dependencies; it is not a standalone portable installer. For Rust checks on Linux, use `cargo check --locked --manifest-path src-tauri/Cargo.toml` and `cargo test --locked --manifest-path src-tauri/Cargo.toml` after installing the system dependencies.

### Point the launcher at your CDN

Use launcher settings for runtime-editable URLs. To change the compiled defaults for a fresh settings profile, set these **before** the development/release build:

```bash
export CDN_ORIGIN=http://127.0.0.1:7384
export GAME_ORIGIN=http://127.0.0.1:8095
export ESTERIA_DEFAULT_MANIFEST="$CDN_ORIGIN/api/v2/client/live/manifest.json"
export ESTERIA_DEFAULT_ADDON_CATALOG="$CDN_ORIGIN/api/v2/addons/catalog.json"
export ESTERIA_DEFAULT_PATCH_NOTES="$CDN_ORIGIN/api/v2/patchnotes.md"
export ESTERIA_DEFAULT_NEWS="$CDN_ORIGIN/api/v2/news.json"
export ESTERIA_DEFAULT_STATUS="$CDN_ORIGIN/api/v2/status"
export ESTERIA_DEFAULT_SOCIAL="$CDN_ORIGIN/api/v2/social.json"
export ESTERIA_DEFAULT_ACCOUNT_API="$CDN_ORIGIN"
export ESTERIA_DEFAULT_GAME_API="$GAME_ORIGIN"
export ESTERIA_DEFAULT_ARMORY="$GAME_ORIGIN/launcher/v1/armory"
export ESTERIA_DEFAULT_DATABASE="$GAME_ORIGIN/launcher/v1/database"
```

Loopback addresses above work only when the corresponding service runs on the same machine as the launcher. Use reachable HTTPS origins for remote services. Existing saved settings can override compiled defaults; update those settings explicitly. Configure the realm host separately in settings.

These variables do not change `plugins.updater.endpoints` in `src-tauri/tauri.conf.json`. The packaged `latest.json` has only a `windows-x86_64` entry. Disabling updater **artifacts** for a build does not disable runtime update checks; a Linux platform update is not supplied by this package.

## 9. Current Linux launcher limitations

| Area | Current source behavior | Consequence on Linux |
| --- | --- | --- |
| Settings | Reads Windows `APPDATA`/`LOCALAPPDATA` | Set `APPDATA` as above for development; native XDG support still needs implementation. |
| Play | Spawns `Wow.exe` directly | No built-in Wine/Proton invocation or prefix selection. A normal Linux setup cannot use Play to launch the Windows game executable. |
| Running-game detection | Returns false on non-Windows | Duplicate-game prevention and related presence behavior are incomplete. |
| Open folders/links | Invokes `explorer` and `rundll32` | These actions fail without a Linux-specific implementation. |
| Some client paths | Uses Windows-style paths such as `Interface\\AddOns` | Backslashes are not Linux separators; those features need a portability review. |
| Installer/updater | Windows bundles and Windows-only updater metadata | No native Linux installer or supported signed Linux update feed is delivered. |
| In-game native chat | Includes Windows extension/helper components | Not established as working with Linux/Wine; separate validation is required. |

Installing Wine alone does not fix these launcher assumptions. You can test the game separately through your chosen Wine/Proton setup, but that does not make the launcher's Play action or process tracking Linux-compatible. Running the Windows launcher under Wine is also unverified, including its WebView2 dependency.

Do not advertise a production Linux launcher until native builds, settings persistence, file paths, external links, game launch/process tracking, downloads/repair, tray behavior and the intended update mechanism pass acceptance testing on Linux.

## 10. Troubleshooting

| Symptom | Check |
| --- | --- |
| `tsx: not found` | Run `npm ci` in `server` without `--omit=dev`; check `NODE_ENV`/npm settings are not omitting dev dependencies. |
| Native `sharp` module cannot load | Use Node 24+ and install dependencies on the Linux host; do not reuse Windows `node_modules`. |
| CDN health works but login fails | Check `GAME_API_URL`, module enablement, trusted CDN IP, worldserver restart and port 8095 reachability. |
| Client channel is unavailable | Expected for this skeleton; a real correctly cased `client/live/Wow.exe` and complete client are required. |
| Missing `webkit2gtk-4.1`, GTK or OpenSSL at build time | Install the development packages from section 7; check `pkg-config --modversion webkit2gtk-4.1`. |
| Tauri attempts MSI/NSIS packaging | Use `--no-bundle` and the Linux configuration override from section 8. |
| Settings do not persist | Set `APPDATA` for both dev and release launches and ensure the directory is writable. |
| GUI cannot open a display | Run in a local graphical session; inspect `DISPLAY`/`WAYLAND_DISPLAY` and session bus availability. |
| Play reports an executable error | The current Play action does not invoke Wine/Proton; this is a source limitation, not a CDN failure. |

## Verification status

The AIO's Windows installer build/signatures and isolated CDN tests were verified during packaging. This Linux guide is based on source inspection and the installed Tauri CLI's supported configuration flags. **No Linux compilation, desktop run, systemd deployment or Wine/Proton acceptance test has been performed.**
