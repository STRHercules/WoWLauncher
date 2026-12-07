# One Launcher sign-in for Esteria and Battleforge

Status: local pilot built; no live authentication, schema, profile or account
changes. This workstream is separate from the Battleforge installer.

## Run the disposable pilot

The preview uses a small localhost Launcher lab and the real Battleforge
account/session authority in a debug-only worker. The worker is built from a
separate Battleforge pilot checkout; it is not shipped by this repository.
The lab does not launch the game window or connect to live services.

~~~powershell
# Run from this Launcher repository. Set this to the built worker's actual path.
$env:BF_SSO_PILOT_EXE = 'D:\Builds\Battleforge\debug\battleforge-sso-pilot.exe'
node .\tools\battleforge-sso-pilot.mjs
~~~

Open the localhost URL printed in the terminal. Try **New player → Sign in →
Play → Create a new profile**. Then sign out and try **Veteran → Sign in →
Play → Use the veteran fixture proof → Link an existing profile**. The latter
retains the original Battleforge ID, seeded win and reward. Close the lab to
discard the test profiles. Do not enter actual account information.

To rerun automated checks, run
`node --test tools/test-battleforge-sso-pilot.mjs` with the same environment
variable. Rebuild the worker from the isolated Battleforge checkout with
`cargo build -p battleforge-net --bin battleforge-sso-pilot --features launcher-sso-pilot --locked --offline`.
The pilot's issuer checks a disposable session and consumes a game-scoped
launch code once; the trusted parent passes the resulting identity over the
worker's private stdio pipe. Production exchange, persistent link records
and the normal game client handoff are not in this build.

## User flow

- Sign into the Launcher with the existing linked Esteria account. **Play
  Battleforge** starts Battleforge already signed in for online play.
- On first use, choose **Link my existing Battleforge profile** (verify its
  current account once) or **Create a Battleforge profile** (no new password).
  The Launcher never matches accounts by display name, username or email.
- A linked veteran keeps the exact Battleforge AccountId. Preserve that ID's
  entitlements, achievements, ratings, match history and guild membership.
  Don't merge unrelated profiles or copy local saves into online ownership.
- Keep offline Solo independent of account services. Retain the current
  standalone Battleforge sign-in during rollout and rollback. Neither game
  changes roles, privileges, local save layout or passwords in phase one.

## Existing source boundaries

- Launcher CDN `server/src/social/game-account.ts` verifies the Esteria game
  login and `service.ts::signInGameProfile` binds its immutable game account
  ID to a Launcher profile. The CDN already issues a Launcher session. Use
  the equivalent of issuer plus stable Launcher identity, with the verified
  realm and game-account ID bound to it. Never take these from client input.
- Battleforge `crates/battleforge-net/src/online.rs` is the authority that
  issues Battleforge sessions; trophies/ownership and competitive history
  key on the Battleforge `AccountId` from `battleforge-core/src/snapshot.rs`.
  Keep the normal downstream matchmaking/guild/progression session unchanged.
- Launcher CDN currently serves payloads on HTTP 7384. A pinned media digest
  authenticates the installer, not a user session. Before transmitting shared
  login/session material, use a verified HTTPS account endpoint. Fix the game
  account service expected on 8095 and confirm normal Esteria login first.

## Proposed handoff

1. A signed-in Launcher requests an opaque, cryptographically random,
   short-lived, single-use Battleforge launch code from its authenticated
   account endpoint. The code is for Battleforge only, not a reusable
   Launcher token. Keep it out of URLs, logs, command-line arguments and disk.
2. Pass the code to the new Battleforge child over an inherited pipe.
   Battleforge exchanges it over its existing authenticated TLS transport.
   The Battleforge hub redeems it server-to-server on a private authenticated
   channel. The Launcher account service validates audience, expiry,
   consumption and signed-in status; a client cannot pick an identity.
3. The hub looks up the unique association from verified Launcher identity
   to Battleforge AccountId and mints the normal Battleforge session. On an
   unlinked identity, prompt for the explicit create/link choice. Linking
   requires proof of ownership on both sides using current sessions; reject
   competing claims without changing either profile. Provision and link
   atomically/idempotently.
4. Define sign-out, expiry and disabled-account behavior before enabling the
   path. An expired code can be replaced with a fresh one; existing game
   session policy stays explicit. No raw Esteria password, legacy Launcher
   session or WoW game token is passed to Battleforge.

## Implementation gate and QA

With approval, implement behind flags in isolated Launcher and Battleforge
worktrees using disposable identities. First prove new-account and veteran
flows on non-production services with safe transport. Check that the
veteran's AccountId and unlocks/history/ratings/guild remain identical before
and after linking. Cover replay and expiry, the wrong game/issuer, a copied
username, conflicting/racing links, disabled and signed-out accounts,
account-service outage, current standalone sign-in and offline Solo.
Verify the full Launcher Play → Battleforge sign-in from Windows. Production
rollout and any retirement of the old sign-in require a separate decision.
