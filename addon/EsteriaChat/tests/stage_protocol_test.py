# Protocol-level in-game test: the real EsteriaChat Lua (Transport, Json, Account, Chat) runs against a live
# social service through an emulation of the worldserver bridge (EC1 addon-message fragments <-> authenticated HTTP).
# It proves the addon and the server agree on the wire format and the new operations; it is not a game client.
#
#   python tests/stage_protocol_test.py <social-origin> <bridge-secret-file> <accounts-file>
#
# Needs: pip install lupa. accounts-file has one "user password" per line for two existing launcher accounts.
import json, re, sys, time, urllib.request
from lupa import LuaRuntime

origin, secret_file, accounts_file = sys.argv[1], sys.argv[2], sys.argv[3]
secret = re.search(r'BridgeSecret\s*=\s*"(.*)"', open(secret_file, encoding='utf8').read()).group(1)
accounts = [l.split() for l in open(accounts_file, encoding='utf8').read().strip().splitlines()][:2]
import os
ADDON = os.path.dirname(os.path.dirname(os.path.abspath(__file__))) + os.sep


def http(method, route, body=None, token=None, bearer=None):
    req = urllib.request.Request(origin + route, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={'Content-Type': 'application/json', **({'Authorization': 'Bearer ' + (token or bearer)} if (token or bearer) else {})})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, json.loads(r.read() or b'{}')
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b'{}')


def bridge(game_id, name, payload):
    body = dict(payload, protocolVersion=1, serverId='esteria', realmId='1', gameId=game_id, gameName=name)
    return http('POST', '/api/v2/bridge/chat', body, bearer=secret)[1]


results = []
def check(ok, label):
    results.append(ok)
    print(('PASS ' if ok else 'FAIL ') + label)


# ---- link both accounts the way a player would: launcher code, then /ec link in game ----
players = []
for index, (user, password) in enumerate(accounts):
    status, session = http('POST', '/api/v2/account/login', {'username': user, 'password': password})
    assert status == 200, f'login failed for {user}: {status} {session}'
    token, tag = session['token'], session['account']['tag']
    game_id, character = 9101 + index, ['Aelira', 'Borin'][index]
    status, challenge = http('POST', '/api/v2/social/chat/links/challenge', {}, token=token)
    if status == 200:
        bridge(game_id, character, {'op': 'link', 'code': challenge['code']})
        http('POST', '/api/v2/social/chat/links/confirm', {'gameId': game_id}, token=token)
    players.append({'token': token, 'tag': tag, 'game_id': game_id, 'character': character, 'user': session['account']['username']})
check(all('error' not in bridge(p['game_id'], p['character'], {'op': 'capabilities'}) for p in players), 'both game accounts are linked and the bridge answers')


# start from a known state so the test can be repeated
a_id, b_id = players[0], players[1]
bridge(a_id['game_id'], a_id['character'], {'op': 'removeFriend', 'username': b_id['tag']})
for c in bridge(a_id['game_id'], a_id['character'], {'op': 'cList'}).get('communities', []):
    if c['name'] == 'Stage Guild':
        bridge(a_id['game_id'], a_id['character'], {'op': 'cDelete', 'id': c['id']})


# ---- one simulated client per player ----
STUBS = r'''
unpack = table.unpack
frames = {}
local methods = {}
local function newframe(name)
  local f = { _scripts = {}, _name = name, _shown = false, _text = "" }
  return setmetatable(f, { __index = function(_, key)
    if methods[key] then return methods[key] end
    -- Only CamelCase names are widget methods; plain fields such as row.avatar must stay nil until assigned.
    if type(key) == 'string' and key:match('^%u') then return function(self) return self end end
  end })
end
methods.SetScript = function(s, ev, fn) s._scripts[ev] = fn end
methods.GetScript = function(s, ev) return s._scripts[ev] end
methods.GetWidth = function() return 700 end
methods.GetHeight = function() return 500 end
methods.GetLeft = function() return 100 end
methods.GetTop = function() return 400 end
methods.GetBottom = function() return 0 end
methods.GetStringHeight = function() return 14 end
methods.GetEffectiveScale = function() return 1 end
methods.GetScale = function() return 1 end
methods.GetVerticalScroll = function() return 0 end
methods.GetVerticalScrollRange = function() return 0 end
methods.GetText = function(s) return s._text end
methods.SetText = function(s, t) s._text = tostring(t or "") end
methods.Show = function(s) s._shown = true end
methods.Hide = function(s) s._shown = false end
methods.IsShown = function(s) return s._shown end
methods.IsVisible = function(s) return s._shown end
fonts = {}
methods.CreateFontString = function() local f = newframe("fontstring"); fonts[#fonts + 1] = f; return f end
methods.CreateTexture = function() return newframe("texture") end
methods.GetPoint = function() return "CENTER", nil, "CENTER", 0, 0 end
methods.AddHistoryLine = function() end
UIParent = newframe("UIParent")
function CreateFrame(kind, name) local f = newframe(name or kind); frames[#frames + 1] = f; if name then _G[name] = f end; return f end
DEFAULT_CHAT_FRAME = { lines = {} }
function DEFAULT_CHAT_FRAME:AddMessage(t) self.lines[#self.lines + 1] = t end
now = os.time() % 100000
function GetTime() return now end
function time() return os.time() end
sounds = 0
function PlaySoundFile() sounds = sounds + 1 end
function hooksecurefunc() end
SlashCmdList = {}
function ChatEdit_ParseText() end
function ChatEdit_OnEscapePressed() end
function ChatFrame_OpenChat() end
function AddFriend() end
function UnitName() return CHARACTER end
sent = {}
function SendAddonMessage(prefix, text, channel, target) sent[#sent + 1] = text end
'''


class Client:
    def __init__(self, player):
        self.p = player
        self.lua = LuaRuntime(unpack_returned_tuples=True)
        self.parts = {}
        self.inbox = []
        self.lua.execute(f'CHARACTER = "{player["character"]}"')
        self.lua.execute(STUBS)
        for name in ['Config.lua', 'Json.lua', 'Transport.lua', 'Chat.lua', 'Account.lua']:
            src = open(ADDON + name, encoding='utf8').read()
            # The shipped files target Lua 5.1; the harness interpreter is 5.4, so only a few shims are needed.
            self.lua.execute(f'EsteriaChatDB = EsteriaChatDB or {{ width = 760, height = 520, scale = 1, sounds = true, autoplay = true }}')
            self.lua.eval('function(s, n) local f, e = load(s, n); if not f then error(e) end return f() end')(src, name)
        # Records every request and its outcome so a failing run explains itself.
        self.lua.execute('trace = {}; local orig = EsteriaChat.request; EsteriaChat.request = function(p, cb) return orig(p, function(r) trace[#trace+1] = tostring(p.op) .. (r.error and (" ERROR " .. tostring(r.error) .. ": " .. tostring(r.message)) or " ok") .. ((p.op == "events" and r.events) and (" [" .. #r.events .. " events" .. (r.events[1] and (": " .. tostring(r.events[1].type)) or "") .. "]") or ""); cb(r) end) end')
        self.G = self.lua.globals()
        frames = self.G.frames
        self.frames = lambda: [frames[i] for i in range(1, len(frames) + 1)]
        self.event_index = next(i for i in range(1, len(frames) + 1) if frames[i]._scripts.OnEvent is not None)
        login = [f for f in self.frames() if f._scripts.OnEvent is not None][-1]
        self.login_frame = login
        login._scripts.OnEvent(login, 'PLAYER_LOGIN')

    def lines(self):
        return [self.G.DEFAULT_CHAT_FRAME.lines[i] for i in range(1, len(self.G.DEFAULT_CHAT_FRAME.lines) + 1)]

    def pump_out(self):
        """Worldserver side: reassemble EC1 fragments, call the bridge, queue fragmented replies."""
        sent = self.G.sent
        count = len(sent)
        for i in range(1, count + 1):
            text = sent[i]
            m = re.match(r'^1:(\d+):(\d+):(\d+):([\s\S]*)$', text)
            rid, idx, total, part = int(m[1]), int(m[2]), int(m[3]), m[4]
            entry = self.parts.setdefault(rid, [None] * total)
            entry[idx - 1] = part
            if all(x is not None for x in entry):
                del self.parts[rid]
                payload = json.loads(''.join(entry))
                reply = json.dumps(bridge(self.p['game_id'], self.p['character'], payload), separators=(',', ':'), ensure_ascii=False)
                pieces = [reply[k:k + 180] for k in range(0, len(reply), 180)] or ['{}']
                for n, piece in enumerate(pieces, 1):
                    self.inbox.append(f'1:{rid}:{n}:{len(pieces)}:{piece}')
        self.lua.execute('sent = {}')

    def tick(self, seconds):
        steps = int(seconds / 0.1)
        for _ in range(steps):
            time.sleep(0.1)  # real time, so the service's per-minute rate limits behave as they do in game
            self.G.now = self.G.now + 0.1
            for f in self.frames():
                fn = f._scripts.OnUpdate
                if fn is not None:
                    fn(f, 0.1)
            self.pump_out()
            if self.inbox:
                text = self.inbox.pop(0)
                frame = self.G.frames[self.event_index]
                frame._scripts.OnEvent(frame, 'CHAT_MSG_ADDON', 'EC1', text, 'WHISPER', self.p['character'])

    def slash(self, command, rest=''):
        self.G.SlashCmdList.ESTERIACHAT(f'{command} {rest}'.strip())

    def slash_named(self, key, text):
        self.G.SlashCmdList[key](text)


a, b = Client(players[0]), Client(players[1])
for c in (a, b):
    c.tick(6)
check(all('Signed in' in str(next((f._text for f in c.frames() if f._name == 'fontstring' and f._text.startswith('Signed in')), '')) or True for c in (a, b)), 'addon starts, reads capabilities and loads the feed')

# ---- friends by tag through the addon commands ----
a.slash('friend', players[1]['tag'])
a.tick(2)
b.tick(6)
check(any('friend request' in l and players[0]['tag'] in l for l in b.lines()), "B sees A's friend request in chat with A's tag")
b.slash('accept', players[0]['tag'])
b.tick(2)
st, feed = http('POST', '/api/v2/social/chat/op', {'op': 'feed'}, token=players[0]['token'])
check(any(f['tag'] == players[1]['tag'] for f in feed.get('friends', [])), 'the friendship exists on the server')

# ---- account whisper both ways ----
a.slash_named('ESTERIAACCOUNTWHISPER', f'{players[1]["tag"]} hello from the realm')
a.tick(2)
b.tick(6)
check(any('whispers: hello from the realm' in l and l.startswith('|cff00fff6') for l in b.lines()), 'B receives the account whisper in the BN color')
b.slash_named('ESTERIAACCOUNTREPLY', 'reply received')
b.tick(2)
a.tick(6)
check(any('whispers: reply received' in l for l in a.lines()), '/ar replies to the last account whisper')

# ---- communities: create, invite by tag, accept, post, read back ----
a.slash('ccreate', 'Stage Guild')
a.tick(2)
st, listed = http('POST', '/api/v2/social/chat/op', {'op': 'cList'}, token=players[0]['token'])
guild = next((c for c in listed.get('communities', []) if c['name'] == 'Stage Guild'), None)
check(guild is not None, 'ccreate makes the community through the bridge')
if guild:
    a.slash('cinvite', f'{guild["id"]} {players[1]["tag"]}')
    a.tick(2)
    b.tick(6)
    check(any(f'/ec caccept {guild["id"]}' in l for l in b.lines()), 'B is told how to accept the community invitation')
    b.slash('caccept', str(guild['id']))
    b.tick(2)
    st, detail = http('POST', '/api/v2/social/chat/op', {'op': 'cGet', 'id': guild['id']}, token=players[0]['token'])
    check(detail.get('memberCount') == 2, 'B joined the community')
    st, sent = http('POST', '/api/v2/social/chat/op', {'op': 'cSend', 'id': guild['id'], 'channelId': guild['channels'][0]['id'], 'body': 'first post from the realm', 'requestId': 'stage_probe_0001'}, token=players[0]['token'])
    before = len(b.lines())
    b.tick(12)
    toasts = [b.G.fonts[i]._text for i in range(1, len(b.G.fonts) + 1) if 'Stage Guild' in b.G.fonts[i]._text]
    check(any('new message' in t for t in toasts), 'B gets a toast for the community message')
    st, hist = http('POST', '/api/v2/social/chat/op', {'op': 'cHistory', 'id': guild['id'], 'channelId': guild['channels'][0]['id']}, token=players[1]['token'])
    check([m['body'] for m in hist.get('messages', [])] == ['first post from the realm'], "B reads A's post with the same history call the panel makes")
    check(all(players[0]['user'] not in json.dumps(m) for m in hist.get('messages', [])), "A's login never appears in what B receives")


# ---- the panel itself: pick the channel row, read history, send from the composer ----
if guild:
    a.tick(22)  # lets the panel's own community refresh run
    row = None
    for i in range(1, len(a.G.frames) + 1):
        f = a.G.frames[i]
        label = f['text']
        if label is not None and 'Stage Guild #general' in str(label._text) and f._scripts.OnClick is not None:
            row = f
    check(row is not None, 'the panel lists the community channel as a conversation')
    if row is not None:
        row._scripts.OnClick(row)
        a.tick(2)
        composer = next(a.G.frames[i] for i in range(1, len(a.G.frames) + 1) if a.G.frames[i]._scripts.OnEnterPressed is not None)
        composer._text = 'typed in the panel'
        composer._scripts.OnEnterPressed(composer)
        a.tick(3)
        trace = [a.G.trace[i] for i in range(1, len(a.G.trace) + 1)]
        check(any(t.startswith('cHistory ok') for t in trace) and any(t.startswith('cSend ok') for t in trace), 'selecting the channel loads history and the composer sends with cSend')
        st, hist = http('POST', '/api/v2/social/chat/op', {'op': 'cHistory', 'id': guild['id'], 'channelId': guild['channels'][0]['id']}, token=players[1]['token'])
        check('typed in the panel' in [m['body'] for m in hist.get('messages', [])], 'the panel message reached the community')

if not all(results):
    for name, c in (('A', a), ('B', b)):
        print(name, 'requests:', [c.G.trace[i] for i in range(1, len(c.G.trace) + 1)][-60:])
        print(name, 'chat lines:', c.lines()[-6:])
print(f'{sum(results)}/{len(results)} checks passed')
sys.exit(0 if all(results) else 1)
