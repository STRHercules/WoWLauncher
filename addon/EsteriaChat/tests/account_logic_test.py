# Run from addon/EsteriaChat: python tests/account_logic_test.py (needs: pip install lupa). Mocks the WoW API.
import sys
from lupa import LuaRuntime
lua = LuaRuntime(unpack_returned_tuples=True)
lua.execute(r'''
unpack = table.unpack
frames = {}
local function stub(name)
  local t = {_name=name, _scripts={}}
  return setmetatable(t, {__index=function(self, k)
    if k=="SetScript" then return function(s, ev, fn) s._scripts[ev]=fn end end
    return function() return stub(k) end end})
end
UIParent = stub("UIParent")
function CreateFrame() local f = stub("frame"); frames[#frames+1] = f; return f end
DEFAULT_CHAT_FRAME = {lines={}}
function DEFAULT_CHAT_FRAME:AddMessage(t) table.insert(self.lines, t) end
function GetTime() return 1000 end
function time() return 1700000000 end
sounds = 0
function PlaySoundFile() sounds = sounds + 1 end
function hooksecurefunc() end
SlashCmdList = {}
originalCalls = 0
function ChatEdit_ParseText(box, send) originalCalls = originalCalls + 1 end
function ChatEdit_OnEscapePressed() end
function ChatFrame_OpenChat() end
requests = {}
EsteriaChat = { config = {panel={0,0,0,1}, accent={0,0,0,1}, text={1,1,1,1}, font="f", incomingSound="in"} }
EsteriaChat.request = function(payload, cb) requests[#requests+1] = {p=payload, cb=cb} end
EsteriaChatDB = {sounds=true}
function box(text) return {GetText=function() return text end, AddHistoryLine=function() end} end
function pollNow() frames[2]._scripts.OnUpdate(frames[2], 5.1) end
function answer(i, result) local r = requests[i]; r.cb(result) end
function lastRequest() return requests[#requests] end
''')
lua.execute(open('Account.lua', encoding='utf8').read())
G = lua.globals()
ok = True
LINES = lambda: list(G.DEFAULT_CHAT_FRAME.lines.values())
def check(c, msg):
    global ok
    print(('PASS ' if c else 'FAIL ') + msg); ok = ok and bool(c)

G.pollNow()
check(G.requests[1].p['op'] == 'events' and G.requests[1].p['since'] == 0, 'first poll asks events since 0')
G.answer(1, lua.table_from({'head': 100, 'events': lua.table_from({})}))
check(len(LINES()) == 0 and G.sounds == 0, 'fresh session shows no history')

G.pollNow()
check(G.lastRequest().p['since'] == 100, 'next poll uses the head cursor')
ev = lua.table_from({'seq': 101, 'type': 'friend_request', 'missed': False, 'data': lua.table_from({'from': 'Kalibros#573731'})})
G.answer(2, lua.table_from({'head': 101, 'events': lua.table_from([ev])}))
check(G.sounds == 1 and any('friend request' in l for l in LINES()), 'fresh friend request toasts with sound and chat line')

G.pollNow()
stale = lua.table_from({'seq': 102, 'type': 'friend_request', 'missed': True, 'data': lua.table_from({'from': 'Old#111111'})})
n = len(LINES())
G.answer(3, lua.table_from({'head': 102, 'events': lua.table_from([stale])}))
check(G.sounds == 1 and len(LINES()) == n, 'missed events never toast again')

G.pollNow()
msg = lua.table_from({'seq': 103, 'type': 'message', 'missed': False, 'data': lua.table_from({'from': 'Kalibros#573731', 'id': 7})})
G.answer(4, lua.table_from({'head': 103, 'events': lua.table_from([msg])}))
h = G.lastRequest().p
check(h['op'] == 'history' and h['conversation'] == 'dm:Kalibros#573731' and h['since'] == 6, 'message event fetches only that message')
G.answer(len(G.requests), lua.table_from({'messages': lua.table_from([lua.table_from({'id': 7, 'fromTag': 'Kalibros#573731', 'body': 'hi |cffff0000red|r'})])}))
line = LINES()[-1]
check(line.startswith('|cff00fff6') and 'whispers:' in line and '||cffff0000' in line, 'incoming whisper uses BN color and escapes color codes')
check(G.lastRequest().p['op'] == 'read' and G.lastRequest().p['cursor'] == 7, 'whisper marked read')

G.ChatEdit_ParseText(G.box('/w Kalibros#573731 hello there'), 1)
s = G.lastRequest().p
check(s['op'] == 'send' and s['conversation'] == 'dm:Kalibros#573731' and s['body'] == 'hello there' and 'requestId' in s, '/w with a tag becomes an account whisper')
check(G.originalCalls == 0, 'character whisper path untouched for tags')
G.ChatEdit_ParseText(G.box('/w Thrall hello'), 1)
check(G.originalCalls == 1, '/w with a character name keeps the native path')
check(__import__('re').match(r'^[A-Za-z0-9_-]{8,80}$', s['requestId']) is not None, 'request id matches the server pattern')
idx=[i for i in range(1,len(G.requests)+1) if G.requests[i].p['op']=='send'][-1]
G.answer(idx, lua.table_from({'message': lua.table_from({'id': 8})}))
check(any(l.startswith('|cff00fff6To ') for l in LINES()), 'outgoing whisper echoes in the BN color')

# Communities: events refresh the list, toast once, and invitations explain how to answer
G.refreshes = 0
lua.execute("EsteriaChat.refreshCommunities = function() refreshes = refreshes + 1 end")
before = G.sounds
G.pollNow()
cm = lua.table_from({'seq': 200, 'type': 'community_message', 'missed': False, 'data': lua.table_from({'from': 'Dave#123456', 'community': 'Raid Team', 'channel': 'general', 'communityId': 5, 'channelId': 1, 'id': 9})})
G.answer(len(G.requests), lua.table_from({'head': 200, 'events': lua.table_from([cm])}))
check(G.refreshes == 1 and G.sounds == before + 1, 'community message refreshes the list and plays one sound')
G.pollNow()
old = lua.table_from({'seq': 201, 'type': 'community_message', 'missed': True, 'data': lua.table_from({'from': 'Dave#123456', 'community': 'Raid Team', 'channel': 'general'})})
G.answer(len(G.requests), lua.table_from({'head': 201, 'events': lua.table_from([old])}))
check(G.refreshes == 2 and G.sounds == before + 1, 'stale community events refresh but never toast')
G.pollNow()
inv = lua.table_from({'seq': 202, 'type': 'community_invite', 'missed': False, 'data': lua.table_from({'from': 'Dave#123456', 'name': 'Raid Team', 'communityId': 5})})
G.answer(len(G.requests), lua.table_from({'head': 202, 'events': lua.table_from([inv])}))
check(any('/ec caccept 5' in l for l in LINES()), 'an invitation tells the player how to accept')
sys.exit(0 if ok else 1)
