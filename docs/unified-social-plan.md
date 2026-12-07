# Unified Esteria social system

Status: requirements and source-based implementation plan, 2026-11-17. No runtime changes or deployment.

## Required behavior

- Target modern Battle.net-style social functionality, including persistent groups/communities. Voice is
  out of scope (decision 2026-11-17).
- One Esteria game account is the social identity used by launcher and client.
- Every account, new and existing, gets a public tag `Name#123456`. The player chooses `Name` and may change
  it (display only); the number and the internal game account ID never change. The tag is the public handle
  used to find and display people. It never reveals login names or emails.
- Account friends see full detail: character, location, level and similar. Appear-offline hides all of it.
- Launcher Add Friend always requests an account friendship.
- In-game Add Friend offers Account or Character. Account requests require acceptance; character friends
  keep their existing character-based behavior and remain available in-game.
- Preserve all existing character friends, launcher friends, profiles, conversations and blocks.
  Do not turn a one-way character friendship into an accepted account friendship during migration.
- Account friendship follows the account across characters. Resolve targets on the server without exposing
  login names, emails or private alternate characters; display the public Esteria social identity.
- Account whispers use the native Battle.net-style message category, distinct color, reply behavior,
  clickable identity and conversation handling. Character whispers keep their native path.
- Include friend request, online/offline and message toasts, sounds, unread indicators and notification
  preferences. Reconnect must not replay historical events as new notifications.
- Share online/away/DND/appear-offline status, status text and permitted character activity across surfaces.
- Support persistent group conversations and communities with text channels, membership, roles,
  invitations, moderation, message history and notification controls. Admins tune caps (community size,
  channels, message retention and similar) without code changes.
- Recruit-a-Friend uses the stock WotLK values, kept configurable. Both interfaces show the same effective
  policy, relationship and progress.
- Social features continue when the launcher closes. The launcher must not be the game's mandatory relay.

## Verified foundations and gaps

### Launcher

- `server/src/social/game-account.ts` verifies game credentials through mod-launcher-api.
- `server/src/social/service.ts:signInGameProfile` preserves social IDs/history when moving a profile
  to game authentication, but currently stores the game username rather than an immutable game ID.
- `server/src/social/chat.ts` separately links numeric game IDs through a code and launcher confirmation.
  Consolidate these identity paths; do not retain a second linking requirement for the same account.
- `server/src/social/chat-routes.ts` already shares friend, chat, group, block, report and presence operations
  with the game bridge. Reuse its authorization and validation.
- `server/src/social/store.ts` persists SQLite snapshots. Current groups are flat conversations, not a
  community/channel/role model. FriendLink stores one note/favorite on a pair; personal notes/favorites
  must be stored per viewer for parity.
- `ui/app.js` refreshes the main social feed every 20 seconds. Add authenticated event delivery and recovery
  for responsive state changes; keep history retrieval separate from transient notification events.

### EsteriaWoW

- `modules/mod-launcher-api` supplies game authentication, account/character management and own-account
  presence. Add verified immutable identity to the service contract.
- `modules/mod-esteria-chat/src/ChatBridge.cpp` derives game account ID and character name from WorldSession,
  overwriting client identity fields. Keep that trust boundary and its asynchronous world-thread handoff.
- The existing bridge uses fragmented addon messages and authenticated HTTP. Reuse its operations first;
  use a native authenticated social connection where needed for responsive event delivery and glue screens.
- `SocialMgr` and `character_social` implement character friends/ignores. Preserve that data and protocol.
- `ReferAFriendHandler.cpp`, Player RAF checks and auth account.recruiter provide gameplay foundations.
  Existing rate, level, distance and level-difference settings are distributed in worldserver configuration.

### wowdecomp

- `BattlenetUI_Scripts.cpp`, `BattlenetAPI.cpp` and `BattlenetUI.cpp` implement BN Lua functions,
  account whispers, friend lifecycle events and inline toast events.
- Existing entry points gate on Blizzard Battle.net login/service state. BattlenetAPI delegates through
  TumorManager, whose default setup loads an external Battle.net module. An Esteria provider must remove
  that dependency for Esteria social without pretending a legacy Login object is a BattlenetLogin object.
- `ChatFrame.cpp` has BN_WHISPER/BN_WHISPER_INFORM and conversation event paths. Feed those paths with
  verified social events; verify the actual FrameXML colors, popup toasts, reply and autocomplete behavior.
- Extension NetScript, ClientScript and Lua integration are available for isolated integration.
- The old native client does not supply a modern persistent community UI; that portion needs new UI.

## Ownership and contracts

1. Game authentication owns credentials and immutable game account identity. Retain social IDs as internal
   keys and map them uniquely to the authenticated game account namespace and ID. Public handles remain separate.
2. The shared social service owns account relationships, requests, personal metadata, blocks, conversations,
   communities and their event history. Character friends stay owned by the game server.
3. The worldserver owns character identity/activity and all gameplay authorization: party invitations,
   recruitment bonuses, summon/level-grant eligibility and reward delivery.
4. Both UIs consume the same versioned contracts. Use scoped expiring credentials, revocation, sequence/cursor
   recovery and idempotent commands. Never pass a bridge secret or reusable game password to Lua.
5. Account blocks apply across account messages and community interactions under a documented policy;
   character ignores retain legacy meaning. Membership alone must not bypass a block or leak hidden activity.
6. Presence aggregates live sessions. Closing one surface cannot mark another live surface offline. Explicit
   appear-offline hides social activity; it cannot hide a character physically visible in the game world.
7. Account friendship is account-wide across characters; realm/faction restrictions on gameplay actions remain
   enforced by worldserver policy. Do not infer permission to party or summon from friendship alone.

## Implementation sequence and release gates

### 1. Identity and preservation

Return immutable game identity from the authenticated account API; bind existing social profiles, replace
manual chat links for unified identities and reject conflicting mappings. Preserve historical IDs and content.
Generate a tag (`Name#123456`) for every account, existing and new: unique number, player-chosen display name
that can change without touching the internal ID. Bind profiles to game accounts automatically only when the
mapping is one-to-one. Profiles with no game account keep their history and bind at first game login. If two
profiles claim one account, change nothing and list them in a report for manual resolution.
Handle first login from game without requiring launcher startup. Define token bootstrap for character select
and world sessions, plus password-change/ban/revocation behavior.

Gate: legacy migration, collision/reassignment rejection, game-only login and account switching, with backups
and restart-safe recovery. Verify existing friends/history survive.

### 2. Friends, presence, whispers and notifications

Add Account/Character selection in-game; keep launcher account-only. Implement the Esteria native provider,
event synchronization and personal friend metadata. Route account whispers through BN message/events and
character whispers through the worldserver. Integrate native toasts, sounds, autocomplete and reply targets.

Gate: two accounts using launcher-to-launcher, launcher-to-game and game-to-game messaging; add/accept/remove
from either UI; retain old character friends. Check duplicate delivery/toasts, blocks, privacy, AFK/DND,
appear-offline, launcher closed, relog, character switch, UI reload, service restart and disconnect recovery.

### 3. Persistent groups and communities

Extend existing groups with persistent communities, channels, roles and explicit permissions. Migrate current
group conversations intact. Implement matching launcher/client navigation, invitations, history, unread state,
moderation and notifications. Route party/game invitations through worldserver authorization where applicable.

Gate: permission checks for every read/write/invite/moderation operation; removal immediately revokes access;
history pagination/recovery and migration preserve messages. Verify behavior on both interfaces.

### 4. Tunable recruitment

Add invitation codes, verified enrollment, eligibility, relationship status and milestone progress. Keep
authoritative effective policy and reward validation on the server. Reuse existing rate/RAF settings where
possible; specify how base rates, RAF multipliers, caps and other bonuses compose before changing formulas.
Add durable idempotent reward claims/audit and publish effective policy to both interfaces. Define policy
version behavior for existing recruits and refresh session-cached recruiter state safely.

Gate: invalid/self/repeated enrollment, expired invitations, ineligible accounts, bonus calculation under
configured rates, level/range/group restrictions, concurrent/retried claims and restart-safe reward delivery.

### 5. Parity and rollout

Track every promised feature against launcher and client behavior; a completed stage is not full parity.
Add targeted automated contract/security/migration checks as each feature lands, plus live acceptance above.
Verify native colors/toasts, UI scaling, accessibility, sounds, device state, clean exit and old-client behavior.
Coordinate protocol versions, client assets, service configuration and rollback with preserved data.
Do not call this release-ready until communities pass real end-to-end acceptance.

Release in two steps: stages 1-2 (identity, friends, whispers, notifications) first as a self-contained
release, then stages 3-4 (communities, recruitment).

## Decisions made and remaining

- Decided: no voice; tags `Name#123456` for all accounts; full friend visibility; stock WotLK RAF values;
  admin-tunable community caps; manual resolution of duplicate profile claims; character friends stay as is.
- Still open: default values for the admin caps (community size, channels, retention) and moderation defaults.
  Ship sensible defaults, all editable by an admin. Avoid inventing paid
  subscriptions, real-name sharing or mandatory email discovery as part of Battle.net-style parity.
- Exact modern reference behaviors should be captured as a feature checklist during UI work; the legacy BN
  API is a reusable surface, not evidence that every current Battle.net feature already exists in this client.

No builds/tests/deployment were performed for this plan. Existing chat operations documentation describes
staged source and outstanding live gates; deployed state has not been independently checked here.
