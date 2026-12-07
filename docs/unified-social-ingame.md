# In-game account social: client design (stage 2, wowdecomp side)

Status: design from source reading, 2026-11-17. No client or server code written yet. Companion to
`unified-social-plan.md`. The wow_x64 MCP server was unreachable, so everything here comes from reading files.

## Revision (same day): built on the existing EsteriaChat addon, no C++ extension

While starting the build I found `addon/EsteriaChat` (Interface 30300) already talks to the server through the
`mod-esteria-chat` bridge: requests and replies travel as fragmented `EC1` addon whispers to self, and it already has
friends, DMs, groups, polling, and media. The shipped UI is WotLK-era, so the Battle.net friends frames do not exist
and `BN*` overrides would have nothing to drive. So the plan below (extension, new opcodes, `BN*` overrides) is
replaced by: extend the addon (Lua only) and add two small bridge changes. Implemented:
- `Account.lua`: `/aw`, `/ar` and `/w|/t Name#123456 text` account whispers in the BN whisper color (00FFF6) with
  clickable tags and reply; a 5-second `events` poll; friend-request, accepted and group-message toasts with sound;
  `/ectoasts`. Stale events are never toasted.
- `Chat.lua`: Add Friend dialog offers Account (tag) or Character (native `AddFriend`); friend rows show tag and
  character, level and zone.
- Server: `fromTag`/`toTag` on DMs, a `missed` rule of 30 seconds for polled events, and a worldserver `activity`
  report (level, class, race, zone) every 30 seconds in `ChatBridge.cpp`.
Not in this revision: native `CHAT_MSG_BN_WHISPER` category (whispers print through the chat frame instead),
`R` reply key, whisper autocomplete, game-only first login, push events (polling only).

## What the source shows (original analysis)

- `BattlenetAPI.cpp` is a thin layer: every call is `g_tumorManager->CallFunction("BattlenetAPI_*", ...)`. The real
  work, and the BSN-encoded objects it returns, live behind Tumor/Creep Tendril, the reconstructed Battle.net
  binary protocol. Faking that for Esteria means emulating presence IDs, toons and encoded FieldVals.
- `BattlenetUI_Scripts.cpp` registers the `BN*` Lua globals (`BNGetNumFriends`, `BNGetFriendInfo`, `BNSendWhisper`,
  `BNSendFriendInvite`, `BNConnected` and so on). Each one first checks `ClientServices::LoginConnection()` is a
  `BattlenetLogin` (`GetLoginServerType() == 1`). Esteria logs in through the legacy login, so they all bail out.
- `ChatFrame.cpp` already has `CHAT_MSG_BN_WHISPER`, `_INFORM` and `_CONVERSATION`, the 00FFF6 whisper color and the
  script events. FrameXML decides what to print by calling the `BN*` Lua functions.
- `Extensions/EsteriaPerks` is the working model for new server features: an extension registers world-protocol
  message handlers, Lua functions (`RegisterLuaFunction`) and FrameScript events (`GetFrameScriptEventIndex` +
  `FrameScript_SignalEvent`), and sends requests with `SendClientMessage`. Existing authentication, no HTTP, no launcher.

## Recommended approach: extension plus Lua provider, not a fake Battle.net login

1. **Transport:** custom world-protocol messages between the client and the worldserver module (the same way
   EsteriaPerks works). The worldserver already has the verified account ID and character, and talks to the social
   service through the existing authenticated bridge (`mod-esteria-chat`). This satisfies "launcher is not a relay"
   and "never hand a secret to Lua", and needs no new client-side login.
2. **Client extension `Extensions/EsteriaSocial/src/EsteriaSocial.cpp`:** keeps a snapshot (account friends, requests,
   self tag, presence, notification cursor), decodes messages, and fires events.
3. **Lua provider (addon):** after the stock `BN*` functions register, the addon replaces them with versions backed by
   the extension snapshot (`BNConnected` true when signed in, friends with a stable numeric presence ID per account,
   account name shown as the public tag). Existing FrameXML then draws the friends list, toasts, and
   `CHAT_MSG_BN_WHISPER` with the stock color, reply and autocomplete, without emulating Battle.net internals.
4. **Add Friend dialog:** in-game Add Friend gets an Account / Character choice. Account sends a tag to the social
   service. Character keeps the existing `SocialMgr` path untouched.

Rejected: a native `TumorManager` provider. It would need a BSN-compatible object for every `BattlenetAPI_*` return
and, per the plan, must not pretend a legacy login is a `BattlenetLogin`. That is days of protocol emulation for no
visible gain over the Lua provider.

## Messages (opcode block must be reserved after checking client and server registries; EsteriaPerks uses 0x52C-0x547)

| Direction | Message | Payload |
| --- | --- | --- |
| C to S | `SOCIAL_SNAPSHOT_REQUEST` | proto(u8), cursor(u64) |
| S to C | `SOCIAL_SNAPSHOT` | proto, self tag, friends[], incoming[], outgoing[], head cursor |
| C to S | `SOCIAL_COMMAND` | proto, requestId, op (add/accept/decline/remove/whisper/note/presence), tag, text |
| S to C | `SOCIAL_RESULT` | requestId, result code |
| S to C | `SOCIAL_EVENT` | seq, type, tag, text, missed(u8) |

Server side maps these 1:1 onto the existing bridge operations: `friend`, `accept`, `removeFriend`, `send`, `feed`,
`events` (poll), `presence`, plus the `activity` op that reports level, class, zone, area and guild. Event flags
follow the launcher rule: a fresh login shows no history, a reconnect marks events `missed` so they only badge.

## Work list

EsteriaWoW (`modules/mod-esteria-chat`):
1. Opcode handlers for the table above, using the existing world-thread handoff and WorldSession-derived identity.
2. Send `activity` on login, zone change and level change; poll `events` and push `SOCIAL_EVENT` to online sessions.
3. Character-friend path unchanged. Account-friend whisper targets resolve by tag on the server.

wowdecomp:
1. `EsteriaSocial` extension: handlers, snapshot, Lua API (`EsteriaSocial_Send`, `_Snapshot`), events.
2. Addon: `BN*` overrides, Add Friend Account/Character dialog, `/w Name#123456` routing, reply target.
3. Verify against the real FrameXML in this client: that `BN*` calls and `CHAT_MSG_BN_WHISPER` handlers exist as
   assumed (they exist in C++; the shipped FrameXML copy was not read), toast frames, sounds.

## Risks and open checks

- The shipped FrameXML may not include the BN friends UI; if not, the addon ships its own frames and only the
  whisper color and events are reused.
- Presence IDs must be stable per account across sessions and never encode private account IDs.
- Unbuilt: nothing here has been compiled. The wowdecomp tree has uncommitted changes from other work; build in a
  separate worktree.
