# Battle.net-style parity: status

Updated 2026-11-17. "Server" is the social service plus worldserver bridge; "Launcher" is the Tauri app; "In game" is
the EsteriaChat addon on the 3.3.5a client. Verified means automated tests passed or it ran against the stage realm.

| Feature | Server | Launcher | In game | Notes |
| --- | --- | --- | --- | --- |
| Account tags `Name#123456`, changeable name | Verified | Built (0.8.7+) | Built | Number and internal ID never change |
| Logins never shown, searched or accepted as handles | Verified | Works through tags | Works through tags | Self still sees own login; migration renamed login-derived names once |
| Friend requests by tag, accept, remove | Verified | Built | Built | Character friends untouched |
| Per-viewer notes and favorites | Verified | Existing UI | n/a | |
| Presence (online, away, DND, appear offline) with events | Verified | Built | Built | Heartbeat timeouts are caught within 15 s |
| Friend online toast | Verified | Built | Built | Launcher respects desktop notifications setting |
| Account whispers (`/aw`, `/w Name#123456`, reply) | Verified | Chat window | Verified at protocol level (15 checks, real addon code against the stage service); not run in the game client | Prints in the chat frame in the BN color, not the native BN category |
| Message, request and group toasts, no replay after reconnect | Verified | Built | Built | |
| Character, level, zone for friends | Verified | Built | Built | Worldserver report compiled but not in the running realm |
| Persistent communities: channels, roles, invites, bans, mute, history, unread, notifications | Verified (7 tests) | Built (0.8.9), browser-tested against a real service | Built and protocol-tested (create, invite, accept, post, toast, panel send); not run in the game client | In game, members, roles and settings are managed in the launcher |
| Admin-tunable caps and retention | Verified | n/a | n/a | Community size, channels, owned and joined, retention days |
| Voice | Out of scope | | | Dropped by decision |
| Recruit-a-Friend: codes, progress, rewards | Not built | Not built | Not built | Stock WotLK values, configurable |
| Native `CHAT_MSG_BN_WHISPER` category and BN friends frames | n/a | n/a | Not possible without BN FrameXML | Client UI is Interface 30300 |
| Game-only first login (no launcher profile) | Not built | n/a | Not built | Needs the account name from the game API |
| Immutable game account binding | Built | n/a | n/a | Needs the LauncherApi change built into the realm |

## Next, in order

1. Recruit-a-Friend: server tables, enrollment and claims, then both interfaces.
2. Game-only first login.
3. Rebuild the realm image with the LauncherApi and activity-report changes, then stage and test in game.
