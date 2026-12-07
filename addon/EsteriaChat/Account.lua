-- Account whispers, friend toasts and event polling on top of the existing EsteriaChat transport.
-- Account whispers use the Battle.net whisper color and are addressed by public tag (Name#123456).
local chat = EsteriaChat
local cfg = chat.config
local WHISPER, INFORM = "|cff00fff6", "|cff00fff6" -- same value as the client's BN_WHISPER color
local cursor, busy, elapsed = nil, false, 0
local lastTag, serial = nil, 0
local seen = {} -- last printed message id per tag
local TAG = "[%a][%w]+#%d%d%d%d%d%d"

local function link(tag) return "|HEsteriaAcct:" .. tag .. "|h[" .. tag .. "]|h" end
local function say(text) DEFAULT_CHAT_FRAME:AddMessage(text) end
local function toastsOn() return not EsteriaChatDB or EsteriaChatDB.toasts ~= false end
local function quiet() return EsteriaChatDB and EsteriaChatDB.sounds == false end

-- Toast: one frame, fades after a few seconds.
local toast = CreateFrame("Frame", nil, UIParent)
toast:SetSize(320, 44); toast:SetPoint("TOP", UIParent, "TOP", 0, -120); toast:SetFrameStrata("FULLSCREEN_DIALOG")
toast:SetBackdrop({ bgFile = "Interface\\AddOns\\EsteriaChat\\Assets\\panel.tga", edgeFile = "Interface\\AddOns\\EsteriaChat\\Assets\\bubble.tga", edgeSize = 8 })
toast:SetBackdropColor(unpack(cfg.panel)); toast:SetBackdropBorderColor(unpack(cfg.accent)); toast:Hide()
local toastText = toast:CreateFontString(nil, "OVERLAY")
toastText:SetFont(cfg.font, 12); toastText:SetTextColor(unpack(cfg.text)); toastText:SetPoint("CENTER"); toastText:SetWidth(300)
local toastLeft = 0
toast:SetScript("OnUpdate", function(self, delta)
  toastLeft = toastLeft - delta
  if toastLeft <= 0 then self:Hide() elseif toastLeft < 1 then self:SetAlpha(toastLeft) end
end)
local function showToast(text)
  if not toastsOn() then return end
  toastText:SetText((text or ""):gsub("|", "||")); toast:SetAlpha(1); toastLeft = 5; toast:Show()
  if not quiet() then PlaySoundFile(cfg.incomingSound) end
end

local function plain(text) return (text or ""):gsub("|", "||") end -- friends cannot inject color codes or links
local function printIncoming(tag, body) lastTag = tag; say(WHISPER .. link(tag) .. " whispers: " .. plain(body) .. "|r") end
local function printOutgoing(tag, body) lastTag = tag; say(INFORM .. "To " .. link(tag) .. ": " .. plain(body) .. "|r") end

local function nextRequestId()
  serial = serial + 1
  return "aw_" .. time() .. "_" .. math.floor(GetTime() * 1000) .. "_" .. serial
end

function chat.sendAccountWhisper(tag, body)
  chat.request({ op = "send", conversation = "dm:" .. tag, body = body, requestId = nextRequestId() }, function(result)
    if result.error then say("|cffff5555Account whisper failed: " .. (result.message or "unavailable") .. "|r"); return end
    seen[tag] = math.max(seen[tag] or 0, result.message and result.message.id or 0)
    printOutgoing(tag, body)
  end)
end

-- Print messages we have not shown yet from one account friend.
local function fetchWhispers(tag, upTo)
  chat.request({ op = "history", conversation = "dm:" .. tag, since = seen[tag] or math.max(0, (upTo or 1) - 1) }, function(result)
    if result.error then return end
    local last
    for _, m in ipairs(result.messages or {}) do
      if m.fromTag == tag and m.id > (seen[tag] or 0) then printIncoming(tag, m.body or "") end
      last = m.id; seen[tag] = math.max(seen[tag] or 0, m.id)
    end
    if last then chat.request({ op = "read", conversation = "dm:" .. tag, cursor = last }, function() end) end
  end)
end

-- Other addons (the retail Social window) follow the same events: chat.listen(function(event) ... end).
chat.listeners = chat.listeners or {}
function chat.listen(fn) table.insert(chat.listeners, fn) end

local function handle(event)
  for _, fn in ipairs(chat.listeners) do
    local ok, err = pcall(fn, event)
    if not ok then geterrorhandler()(err) end
  end
  local from = event.data and event.data.from or "Someone"
  local data = event.data or {}
  if event.type == "community_message" then
    if chat.refreshCommunities then chat.refreshCommunities() end
    if not event.missed and not data.own then showToast((data.community or "Community") .. " #" .. (data.channel or "") .. ": new message from " .. from) end
    return
  elseif event.type == "community_invite" then
    if chat.refreshCommunities then chat.refreshCommunities() end
    if not event.missed then
      showToast(from .. " invited you to " .. (data.name or "a community"))
      say(WHISPER .. from .. " invited you to " .. plain(data.name) .. ". Type /ec caccept " .. tostring(data.communityId) .. " to join or /ec cdecline " .. tostring(data.communityId) .. "|r")
    end
    return
  elseif event.type == "community_removed" then
    if chat.refreshCommunities then chat.refreshCommunities() end
    if not event.missed then showToast("You are no longer in " .. (data.name or "that community")) end
    return
  end
  if event.type == "message" then
    if event.data and event.data.from then fetchWhispers(from, event.data.id) end
  elseif event.missed then return -- stale: leave it as an unread badge, never toast history again
  elseif event.type == "friend_request" then
    showToast(from .. " sent you a friend request."); say(WHISPER .. link(from) .. " sent you a friend request. Type /ec accept " .. from .. "|r")
  elseif event.type == "friend_accepted" then showToast(from .. " accepted your friend request.")
  elseif event.type == "group_message" then showToast("New group message from " .. from)
  elseif event.type == "presence" then
    if event.data and event.data.presence == "online" and event.data.was == "offline" and not (EsteriaChatDB and EsteriaChatDB.onlineToasts == false) then showToast(from .. " has come online.") end
  end
end

local function poll()
  if busy then return end
  busy = true
  chat.request({ op = "events", since = cursor or 0 }, function(result)
    busy = false
    if result.error then return end
    -- A fresh session or a reset (server restart) returns only the head: adopt it, show no history.
    if not cursor or result.reset then cursor = result.head; return end
    for _, event in ipairs(result.events or {}) do
      handle(event); cursor = math.max(cursor, event.seq)
    end
  end)
end

local frame = CreateFrame("Frame")
frame:SetScript("OnUpdate", function(_, delta)
  elapsed = elapsed + delta
  if elapsed >= 5 then elapsed = 0; poll() end
end)

-- /w Name#123456 text (also /whisper /tell /t /aw) goes to the account instead of a character.
local original = ChatEdit_ParseText
function ChatEdit_ParseText(editBox, send)
  local text = editBox:GetText() or ""
  local command, tag, body = text:match("^/(%a+)%s+(" .. TAG .. ")%s*(.*)$")
  command = command and command:lower()
  if send == 1 and (command == "w" or command == "whisper" or command == "t" or command == "tell" or command == "aw") and body ~= "" then
    editBox:AddHistoryLine(text)
    chat.sendAccountWhisper(tag, body)
    ChatEdit_OnEscapePressed(editBox)
    return
  end
  return original(editBox, send)
end

SLASH_ESTERIAACCOUNTWHISPER1 = "/aw"
SlashCmdList.ESTERIAACCOUNTWHISPER = function(text)
  local tag, body = (text or ""):match("^(" .. TAG .. ")%s+(.+)$")
  if not tag then say("Usage: /aw Name#123456 message"); return end
  chat.sendAccountWhisper(tag, body)
end
SLASH_ESTERIAACCOUNTREPLY1 = "/ar"
SlashCmdList.ESTERIAACCOUNTREPLY = function(text)
  if not lastTag then say("No account whisper to reply to."); return end
  if (text or "") == "" then ChatFrame_OpenChat("/aw " .. lastTag .. " "); return end
  chat.sendAccountWhisper(lastTag, text)
end
SLASH_ESTERIATOASTS1 = "/ectoasts"
SlashCmdList.ESTERIATOASTS = function()
  EsteriaChatDB = EsteriaChatDB or {}
  EsteriaChatDB.toasts = EsteriaChatDB.toasts == false
  say("Esteria friend toasts " .. (EsteriaChatDB.toasts and "on" or "off"))
end

-- Clicking a tag link starts a reply.
hooksecurefunc("SetItemRef", function(linkData)
  local tag = linkData and linkData:match("^EsteriaAcct:(" .. TAG .. ")$")
  if tag then ChatFrame_OpenChat("/aw " .. tag .. " ") end
end)
