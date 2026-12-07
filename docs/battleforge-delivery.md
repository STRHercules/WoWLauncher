# Battleforge delivery on Windows

In a configured Launcher, **All Games → Install** downloads and verifies the
complete offline Setup (EXE plus all BINs) and runs the existing installer
with progress visible. After Setup succeeds and both bundled packs are found,
the button becomes **Play**. A registered, complete standalone release also
gets **Play** without downloading again. The Esteria sign-in screen also has
**Open Battleforge** when the game is installed or available to download.
Battleforge handles its own accounts; this does not bypass Esteria sign-in.
No changes are made to Esteria Live
or PTR, or to Battleforge accounts or the Classic/Esteria switcher.

Setup runs per-user, without forced restarts or closing other applications.
A new install goes under the Launcher's local app data directory, not in
Esteria's install folder. An incomplete separate standalone install is not
overwritten; repair that with its original Setup. Updating pre-existing
installations and automatic cache cleanup are not part of this integration.

## Publish the media to the CDN

First confirm the game data may be distributed to the audience that can reach
the CDN's public `/media` route. From the Launcher worktree, with Python 3.11+
and the installer builder's original `SHA256SUMS.txt` and the generated
`battleforge-launcher.json` beside the existing Setup:

~~~powershell
$media = 'E:\ReleaseMedia\Battleforge-0.1.22-Offline-Installer'
$pin = (Get-FileHash -LiteralPath (Join-Path $media 'battleforge-launcher.json')).Hash.ToLowerInvariant()
python -B .\tools\Publish-BattleforgeMedia.py $media 'G:\CDN' 0.1.22 $pin --check-only
# Only on the approved distribution host, after the check succeeds:
python -B .\tools\Publish-BattleforgeMedia.py $media 'G:\CDN' 0.1.22 $pin --publish-approved
~~~

The script stages outside the publicly served directory, verifies every copied
file, then renames the finished folder into
`G:\CDN\media\battleforge\0.1.22`. It refuses to replace an existing release.
It does not start/restart the CDN or use Esteria's Initial Client / Live / PTR.
Use direct URLs with no redirects. Confirm `GET` on the manifest and a
`Range: bytes=0-0` request returning `206` for a BIN through the same hostname
players use. The current 0.1.22 player feature uses
`http://planetkai.hopto.org:7384/media/battleforge/0.1.22/battleforge-launcher.json`.
Port 7384 is the existing CDN. HTTPS (normally port 443) is preferred once
available. The only plaintext exception is this exact feed and the reviewed
manifest SHA-256 pinned in the build. No credentials are sent on that route.
The CDN cannot substitute media without failing the hash checks; HTTP does not
protect availability or privacy of download traffic.

## Test before shipping a new Launcher

In a Debug worktree, set these variables in the shell that starts the Launcher.
The manifest can be an absolute local file path instead of HTTPS for offline
testing. The checksum always comes from the trusted build copy.

~~~powershell
$env:ESTERIA_BATTLEFORGE_MANIFEST = 'https://YOUR-CDN/media/battleforge/0.1.22/battleforge-launcher.json'
$env:ESTERIA_BATTLEFORGE_MANIFEST_SHA256 = $pin
cargo run --manifest-path .\src-tauri\Cargo.toml --locked --offline
~~~

On a clean Windows account or VM, click Install, verify download and Setup
progress, then click Play. Change asset modes in-game and restart; verify each
launches without external WoW data. Interrupt a large download and retry;
verify that the BINs resume and that a corrupt one is never run. Also test with
an existing standalone copy, where the flow should offer Play without Setup.
Keep space for both the download and installed game.

Build the player-enabled candidate with:
~~~powershell
cargo build --manifest-path .\src-tauri\Cargo.toml --locked --offline --features battleforge-player
~~~

The `battleforge-player` feature bakes in the confirmed PlanetKai 0.1.22 URL
and pin; users don't need to set environment variables. Enable the feature in
the normal signed Launcher packaging flow when approved to ship. To switch to
HTTPS or a newer release, set `BATTLEFORGE_RELEASE_MANIFEST_URL` and
`BATTLEFORGE_RELEASE_MANIFEST_SHA256` at compile time, after verifying the
versioned media. Release builds ignore the debug environment overrides.
Without a feed there is no Install offer; an existing bundled game can still
be detected. No CDN change alone updates an already deployed Launcher.

## Checks

- `cargo test --manifest-path src-tauri/Cargo.toml --locked --offline`
- `node --test tools/test-battleforge-ui.cjs`
- On the development PC with Inno Setup and CDN access: `cargo test --manifest-path src-tauri/Cargo.toml --locked --offline --features battleforge-player battleforge::tests:: -- --ignored --test-threads=1`. This uses a synthetic Setup in a disposable folder, validates the real public feed and resumes only the Setup EXE, and probes the registered 0.1.22 install. It does not replace the actual installed game.
