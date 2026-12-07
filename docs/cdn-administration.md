# CDN administration and initial client archives

The launcher uses the CDN's selected archives only when the installation folder has no payload files. Once extracted, the normal SHA-256 manifest repairs and updates the client. Existing and incomplete clients always use hash repair. The existing optional ZIP/torrent source remains a fallback when the CDN has no initial archive set.

## Run the service and admin UI

Use Node.js 24+ and PowerShell 7.2+. From this checkout:

```powershell
npm ci --prefix server
pwsh -File tools/Start-CDN.ps1 -CdnRoot 'D:\MyCDN'
```

This starts the public CDN on port 7384 and the admin interface at `http://127.0.0.1:7385`. The terminal prints a random admin token; paste it into the admin sign-in form. Set `CDN_ADMIN_TOKEN` beforehand if you need a stable token (at least 32 characters). Tokens stay in the browser tab's memory and are never put in URLs or browser storage. Running `npm run dev` directly requires configuring the environment paths yourself; it does not load `.env` automatically.

Use `-Port` and `-AdminPort` to change ports. Do not run another service against an active production social store. To update an existing deployment, stage this `server` directory, install its locked dependencies, back up the current service/data, and replace the service code during a planned restart. No live service is changed by editing this checkout.

The admin listener deliberately permits only loopback. For remote administration use an SSH tunnel, for example `ssh -L 7385:127.0.0.1:7385 user@cdn-host`, then browse the local address. Keep the public CDN behind your existing HTTPS reverse proxy. Forward `/bootstrap/` and `/media/` as well as the existing routes; HTTP byte ranges must reach the CDN unchanged so downloads can resume.

## Publish prepared archives

1. Place prepared files under `<CDN root>/bootstrap/prepared`, or upload them through **Asset library → Prepared client archives**. The admin does not create or recompress archives.
2. Under **Initial client**, choose Live/PTR, select the prepared files, and select 1–8 concurrent downloads.
3. Select **Publish selected archives**. The background job copies files into immutable storage, calculates SHA-256 hashes, then atomically switches the channel configuration. Existing players keep using the previous selection until the complete new configuration is ready.

Accepted arrangements:

| Prepared files | Select |
| --- | --- |
| `client.7z` or `client.zip` | The complete archive |
| `client.7z.001`, `.002`, ... | Every numbered volume, starting at 001 |
| `client.zip.001`, `.002`, ... | Every numbered volume, starting at 001 |
| `client.z01`, `.z02`, ..., `client.zip` | Every numbered volume and the final `.zip` file |
| Several independent ZIP/7z archives | All archives containing the base client |

Keep each volume family's filenames/casing consistent. Each archive family must be in one prepared subfolder. Independent archives are extracted in filename order and should contain disjoint paths. Together they must contain `Wow.exe` at the extraction root or in one enclosing client folder. Encrypted archives, links, device paths, traversal paths and `.launcher` entries are refused. Windows launchers bundle 7-Zip 26.01; experimental native Linux builds require `7zz` or `7z` on PATH.

Publication makes an additional copy of selected archives, so the server needs room for both prepared and published files. Published URLs are content-addressed (`/bootstrap/<SHA-256>/<filename>`) and support byte-range downloads. Do not edit published files in place. Old published files are retained so active installations can finish. There is no automatic garbage collection; retain old sets until they are no longer in use before removing their hash folders offline.

Archive SHA-256 validation proves transport integrity. Administrators must still verify that their prepared archive set contains the intended complete client. Keep the expanded client tree and its authoritative hashed manifest published: initial archives are a base snapshot, not a substitute for the update tree.

Players download volumes concurrently into `.launcher/bootstrap`, resume partial transfers, verify each part, extract with free-space checks, install the executable last, then run ordinary manifest repair. Pause stops network traffic; during extraction it takes effect after the current archive finishes. Download/extraction failures retain archive parts for retry. A partially promoted client switches to hash repair on retry. Download speed depends on available bandwidth, compression ratio, disk throughput and CDN limits.

## Assets, content and settings

- **Asset library:** browse and upload prepared archives, launcher releases, add-ons, channel client files and artwork. Uploads stream to temporary files and promote only after completion. Replacement is explicit. Artwork accepts PNG/JPEG/WebP/GIF/ICO and is available under `/media/`. For very large client trees, deploy directly to the configured folder rather than uploading thousands of files through the browser; the inventory displays at most 5,000 files.
- **Published content:** edit news JSON, patch notes Markdown, community/status JSON, the add-on catalog and launcher updater metadata, with a preview and JSON formatting. Saves make private backups under `admin-data/backups`; stale edits are rejected. Publish payloads and signatures before changing catalog/updater metadata. Restore a backup by copying its text into the editor and saving it.
- **Service settings:** inspect storage locations, rebuild a channel's SHA-256 manifest after changing expanded client assets, and save network/channel settings. `admin-data/runtime.json` permits `PORT`, `REALM_HOST`, `REALM_PORT`, `CLIENT_CHANNEL` and `CLIENT_CHANNELS`; values are strings. These settings override the corresponding environment values at the next service start. Storage paths, proxy trust and private/authentication settings remain deployment environment configuration.
- **Branding:** manage artwork and signed launcher releases here. Compiled app names, app identifiers, icons and endpoint defaults use the existing `tools/Set-Branding.ps1` and launcher build process. Uploaded artwork does not silently replace compiled launcher assets.

`admin-data` holds private publication configuration, content backups and service settings. It is never exposed as a public static root. Back it up together with your production content. Restrict filesystem write access on the CDN host to trusted administrators.

## Player fresh install

**Game settings → Start fresh…** shows the saved install folder and requires typing `WIPE`. It permanently removes every file in that folder, including addons, screenshots, game settings and cached downloads, and starts the initial installation again. The backend rejects system/profile roots, linked install roots, running games, concurrent installations and a folder containing the current launcher executable. Keep the launcher and game client in separate folders to use this action.

## Battleforge

Players pick **Battleforge · Auto-battler** under *Game version*. Battleforge then has its own install folder and manifest; switching back restores the Esteria folder, channel and download link. Add-ons, realm status and WoW cache options are hidden while Battleforge is selected.

**Downloads.** Battleforge is an ordinary client channel. Add it to `CLIENT_CHANNELS` (for example `live,ptr,battleforge`) and place a complete, freshly installed Battleforge folder (with `battleforge-app.exe` at its root and its `AssetPacks`) in `<CLIENT_ROOT_DIR>/battleforge`. The service builds `/api/v2/client/battleforge/manifest.json`, which the launcher uses by default. Don't configure a bootstrap archive for this channel; those expect `Wow.exe`.

**Sign-in.** At Play, the launcher asks `POST /api/v2/account/battleforge-ticket` for a one-time ticket (two minutes) and starts the game with it in `BATTLEFORGE_LAUNCHER_TICKET`. The Battleforge hub redeems it at `POST /api/v2/account/battleforge-ticket/redeem`, sending `X-Battleforge-Secret`. The first sign-in creates a Battleforge account named after the launcher username, with a number added if that name is taken; later sign-ins return to it.

1. Generate a secret of at least 32 characters. Set it as `BATTLEFORGE_LINK_SECRET` for this service, and save it alone in a file for the hub.
2. Start the hub with `--launcher-api http://<cdn-host>:7384 --launcher-secret-file <file>` (or `Start-BattleforgeServer.ps1 -LauncherApi … -LauncherSecretFile …`).

Both routes return 404 until the secret is set, and the game falls back to its own sign-in screen. The hub talks to this service over plain HTTP, so keep the two on one host or a private network. Tickets are held in memory, so a service restart invalidates unspent ones.

## Verification

```powershell
npm run check --prefix server
npm run test:admin --prefix server
node --import ./server/node_modules/tsx/dist/loader.mjs --test server/test/*.test.ts
npm run selftest:account --prefix server
npm run selftest:social --prefix server
npm run selftest:chat --prefix server
cargo test --manifest-path src-tauri/Cargo.toml
```

The Rust tests exercise real standalone and numbered ZIP/7z extraction with the bundled Windows extractor. API tests cover volume grouping, authentication, path/link confinement, uploads, immutable publication, range downloads, content backups and stale edits. `server/test/preview-admin.ts` runs an isolated UI fixture with no production data. Full-size client download performance, installed-package extraction and a player fresh-install cycle remain live acceptance checks before rollout.
