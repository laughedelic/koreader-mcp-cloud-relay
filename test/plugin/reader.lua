-- The reader's half of the plugin test (see run.sh): the plugin's own
-- modules (relay client, MCP protocol and tools, offline memory) run against
-- a local relay, with KOReader's modules replaced by the stubs in stubs/ and
-- a made-up open book. app.mjs plays the AI app; the two take turns through
-- flag files in the folder given as the first argument.
local DIR = arg[1]
local socket = require("socket")
local UIManager = require("ui/uimanager")
local NetworkMgr = require("ui/network/manager")

local function flag(name, content)
    local f = assert(io.open(DIR .. "/" .. name, "w")); f:write(content or "1"); f:close()
    print("reader: " .. name)
end
local function hasFlag(name) local f = io.open(DIR .. "/" .. name); if f then f:close(); return true end end
local function waitFor(what, done, timeout)
    if not UIManager:run(done, timeout or 40) then error("timed out waiting for " .. what) end
end

G_reader_settings = { data = {} }
function G_reader_settings:readSetting(k, d) local v = self.data[k]; if v == nil then return d end return v end
function G_reader_settings:saveSetting(k, v) self.data[k] = v end
function G_reader_settings:delSetting(k) self.data[k] = nil end
function G_reader_settings:has(k) return self.data[k] ~= nil end
function G_reader_settings:flush() end

-- A fake open book
local state = { page = 118, title = "The Test Book" }
local doc = { file = "/books/secret-file-name.epub" }
function doc:getProps() return { title = state.title, authors = "A. Writer", language = "en", description = "A test." } end
function doc:getPageCount() return 300 end
function doc:getToc() return {
    { title = "Chapter One", page = 1, depth = 1 }, { title = "Chapter Seven", page = 110, depth = 1 },
    { title = "Chapter Eight", page = 132, depth = 1 } } end
function doc:getPageText(p) return "Text of page " .. p .. ". The lighthouse was dark." end
local ui = { document = doc, annotation = { annotations = {
    { text = "a remarkable sentence", note = "Ask about this later", page = "/body/p[1]", pageno = 40,
      chapter = "Chapter Two", datetime = "2026-11-20 10:00:00", drawer = "lighten" },
    { text = "The lighthouse was dark", page = "/body/p[9]", pageno = 118, chapter = "Chapter Seven",
      datetime = "2026-11-27 21:00:00", drawer = "lighten" },
} } }
-- The current page comes from the reader UI: KOReader's PDF documents have
-- no getCurrentPage() of their own
function ui:getCurrentPage() return state.page end

local protocol = require("mcp_protocol"):new()
local resources = require("mcp_resources"):new()
local tools = require("mcp_tools"):new()
local prompts = require("mcp_prompts"):new()
protocol:setResources(resources); protocol:setTools(tools); protocol:setPrompts(prompts)
tools:setResources(resources); prompts:setResources(resources)
resources:setUI(ui); tools:setUI(ui); prompts:setUI(ui)

local relay = require("mcp_relay"):new()
local Memory = require("mcp_memory")
Memory.SETTLE_DELAY, Memory.PUSH_INTERVAL = 1, 16

relay:setRelayUrl(arg[2] or "http://127.0.0.1:8787")
relay:setDeviceName("Lua test reader")
relay.getManifest = function() return protocol:manifest() end
relay.onOfflineMemory = function(limits) Memory:onRegistered(limits) end
relay.onEvent = function(event) if event.event == "app_connected" then print("reader: app connected:", event.name); Memory:onAppConnected() end end
relay.onWarning = function(m) print("reader warning: " .. m) end
relay.onFatalError = function(m) error("fatal: " .. m) end
relay:setRequestHandler(function(request) return protocol:handleRequest(request) end)
Memory:setup { relay = relay, tools = tools, is_remote_mode = function() return true end }

-- Look at what is sent, and make deletions fail on demand: `true` for all,
-- or a device ID for that device's only
local bodies = {}
local failing_deletes = false
local original = relay.detachedDeviceRequest
function relay:detachedDeviceRequest(method, path, body, callback, options)
    table.insert(bodies, { method = method, path = path, body = body, options = options })
    print(string.format("reader: -> %s %s (%d bytes)%s%s", method, path, body and #body or 0,
        options and options.blocking and " blocking" or "", options and options.headers and " leaving" or ""))
    local device = options and options.credentials and options.credentials.device_id or self.device_id
    if method == "DELETE" and (failing_deletes == true or failing_deletes == device) then
        print("reader:    (made to fail)")
        return callback(false, "made to fail by the test", 500)
    end
    return original(self, method, path, body, callback, options)
end
local function status() return Memory:getStatus() or {} end

-- 1. Connect
relay:start()
waitFor("registration", function() return relay.connected end)
assert(Memory:getLimits(), "the relay reports offline memory limits")
print("reader: registered as " .. relay.device_id .. ", limits " .. Memory:getLimits().maxBytes)
assert(not Memory:isOn(), "offline memory is off by default")
state.page = 119; Memory:markChanged()
UIManager:run(nil, 3)
assert(#bodies == 0, "nothing is sent while offline memory is off")
state.page = 118

-- 2. Turn it on: nobody is paired, so nothing is kept
Memory:setScope("pages")
waitFor("first save", function() return status().result == "no_apps" end)
assert(not bodies[1].body:find("secret%-file%-name"), "the file name is never sent")
assert(bodies[1].body:find('"number":128', 1, true) and bodies[1].body:find('"number":116', 1, true)
    and not bodies[1].body:find('"number":129', 1, true) and not bodies[1].body:find('"number":115', 1, true),
    "pages 116 to 128 are sent")
assert(bodies[1].body:find('"page":40', 1, true), "annotation pages are numbers")

-- 3. Pair an app; the copy is saved for it
local code
relay:requestPairingCode(function(ok, data) assert(ok, tostring(data)); code = data.code end)
waitFor("pairing code", function() return code end)
flag("code", relay.device_id .. " " .. code)
waitFor("saved copy", function() return status().result == "stored" end, 60)
assert(status().page == 118)
flag("stored")

-- 4. The app talks to the live reader, then the user reads on
waitFor("online check", function() return hasFlag("online_ok") end, 60)
state.page = 121; Memory:markChanged()
waitFor("save after page turn", function() return status().page == 121 end)
assert(#bodies[#bodies].body < 20000)

-- 5. The server stops (sleep) right after a save, a new highlight and one
-- more page turn: the last save waits for the relay, says the reader is
-- leaving, and is let through although the previous one was seconds ago.
-- It has no time to read pages, and still carries the ones around the
-- place: after the book was laid out again they were read a moment later,
-- ahead of the save, and a new highlight doesn't make them stale (it is
-- marked in the text when the snapshot is built).
Memory:layoutChanged()
assert(not Memory.page_cache, "a new layout means the page text is read again")
local sent_before = #bodies
UIManager:run(nil, 4)
assert(#bodies == sent_before, "no save in between")
table.insert(ui.annotation.annotations, { text = "Text of page 121", note = "100% new", page = 121, pageno = 121,
    chapter = "Chapter Seven", datetime = "2026-11-29 21:59:28", drawer = "lighten" })
Memory:annotationsChanged()
state.page = 122; Memory:markChanged()
local before = socket.gettime()
Memory:leave(true)
relay:stop()
print(string.format("reader: leave took %.2fs", socket.gettime() - before))
assert(status().page == 122, "the last page was saved before sleep")
assert(bodies[#bodies].options.headers["X-Reader-Leaving"] == "1")
for number = 120, 132 do
    assert(bodies[#bodies].body:find('"number":' .. number, 1, true), "page " .. number .. " is in the last save")
end
assert(bodies[#bodies].body:find("**Text of page 121** (Note: 100% new)", 1, true), "the new highlight is marked in the page text")
flag("left")

-- 6. Server off, WiFi on: reading on still updates the copy
waitFor("offline check", function() return hasFlag("offline_ok") end, 60)
UIManager:run(nil, 16)
state.page = 125; Memory:markChanged()
waitFor("background save", function() return status().page == 125 end)
flag("background")

-- 7. WiFi off: nothing is sent; when it is back, the change is saved
waitFor("background check", function() return hasFlag("background_ok") end, 60)
UIManager:run(nil, 16) -- past the gap between saves, so the next change is tried right away
NetworkMgr.up = false
local sent = #bodies
state.page = 130; Memory:markChanged()
UIManager:run(nil, 4)
assert(#bodies == sent and status().page == 125 and Memory.waiting_for_network)
state.page = 131; Memory:markChanged()
assert(#UIManager.tasks == 0, "no timers while waiting for the network")
NetworkMgr.up = true
Memory:onNetworkAvailable()
waitFor("save after WiFi came back", function() return status().page == 131 end)

-- What the relay holds, as the reader's GET /snapshot tells it
local function onRelay()
    local info
    relay:detachedDeviceRequest("GET", "/snapshot", nil, function(ok, data) assert(ok, tostring(data)); info = data end)
    waitFor("the relay's answer", function() return info end)
    return info
end
local function puts()
    local n = 0
    for _, sent_body in ipairs(bodies) do if sent_body.method == "PUT" then n = n + 1 end end
    return n
end
local function deletionDone() return Memory:getStatus() == nil and not G_reader_settings:has("mcp_memory_pending_delete") end

-- 7a. The book is closed seconds after a save: where the user stopped is
-- kept and sent once the relay takes another save
state.page = 133; Memory:markChanged()
Memory:onBookClosing()
tools.ui = nil
assert(Memory.held and status().page == 131, "the closing snapshot waits for its turn")
waitFor("save after the book was closed", function() return status().page == 133 end)
assert(not Memory.held)

-- 7b. Another book is opened: it is saved as soon as the relay takes a save
-- again, without waiting for the reading pace
Memory.PUSH_INTERVAL = 300
state.title, state.page = "Another Book", 5
tools.ui = ui; Memory:onBookOpened()
assert(Memory.push_task and Memory.push_due - os.time() <= Memory.QUICK_INTERVAL, "the opened book is saved soon")
waitFor("save of the opened book", function() return status().page == 5 end, 20)
assert(bodies[#bodies].body:find("Another Book", 1, true))

-- 7c. Books are switched and WiFi is turned off seconds later: the closing
-- save has just gone out, and the one for the new book is still let through
-- because the reader says it is leaving
UIManager:run(nil, 16)
state.page = 6; Memory:markChanged()
Memory:onBookClosing()
assert(not Memory.held and bodies[#bodies].body:find('"page":6', 1, true), "the closing save goes out at once")
state.title, state.page = "The Test Book", 133
Memory:onBookOpened()
Memory:leave(false) -- what the plugin does on KOReader's NetworkDisconnecting
assert(status().page == 133 and status().result == "stored", "the book that was just opened is saved before WiFi goes off")
assert(bodies[#bodies].body:find("The Test Book", 1, true) and bodies[#bodies].options.headers["X-Reader-Leaving"] == "1")
flag("switched")
waitFor("switch check", function() return hasFlag("switched_ok") end, 60)
Memory.PUSH_INTERVAL = 16

-- 7d. An AI app connects while a save is on its way: one more save follows
-- (the app can't read the first), and soon, not at the next slow retry
UIManager:run(nil, 17)
state.page = 134; Memory:markChanged()
Memory:cancelScheduled()
assert(Memory:push() and Memory.in_flight, "a save starts")
Memory:schedule(300, 300) -- as after a failed save
local before_puts = puts()
Memory:onAppConnected()
waitFor("the save after the app connected", function() return puts() > before_puts and not Memory.in_flight end, 30)
waitFor("that save to be answered", function() return not Memory.dirty end)

-- 8. Off while a save is on its way: the deletion goes out after it, and
-- the relay is left with nothing
UIManager:run(nil, 17)
state.page = 136; Memory:markChanged()
Memory:cancelScheduled()
assert(Memory:push() and Memory.in_flight, "a save starts")
Memory:setScope(nil)
assert(bodies[#bodies].method == "PUT", "the deletion waits for the save that is on its way")
waitFor("deletion", deletionDone)
assert(bodies[#bodies].method == "DELETE")
assert(onRelay().stored == false, "nothing is left on the relay")
flag("forgotten")

-- 9. From "pages" down to "place and notes" with no book open: the copy
-- with page text is deleted all the same, and the next save has none
Memory:setScope("pages")
waitFor("save with pages", function() return status().result == "stored" and status().scope == "pages" end)
assert(bodies[#bodies].body:find('"number"', 1, true))
tools.ui = nil
Memory:setScope("position")
waitFor("deletion of the copy with page text", deletionDone)
assert(onRelay().stored == false, "the copy with page text is gone")
tools.ui = ui; Memory:onBookOpened()
waitFor("save without page text", function() return status().result == "stored" and status().scope == "position" end)
assert(not bodies[#bodies].body:find('"number"', 1, true), "no page text with scope position")

-- 10. Off while offline: deletion waits for the network, and turning it
-- back on meanwhile doesn't call it off
NetworkMgr.up = false
Memory:setScope(nil)
UIManager:run(nil, 1)
assert(status().result == "delete_pending" and G_reader_settings:has("mcp_memory_pending_delete"))
Memory:setScope("position")
assert(G_reader_settings:has("mcp_memory_pending_delete"), "the deletion is still owed")
Memory:setScope(nil)
NetworkMgr.up = true
Memory:onNetworkAvailable()
waitFor("deferred deletion", deletionDone)
assert(onRelay().stored == false)

local function deletes()
    local n = 0
    for _, sent_body in ipairs(bodies) do if sent_body.method == "DELETE" then n = n + 1 end end
    return n
end
local function owed()
    local pending = G_reader_settings:readSetting("mcp_memory_pending_delete") or {}
    local keys = {}
    for key in pairs(pending) do table.insert(keys, key) end
    return keys
end

-- 11. A deletion that fails is tried again by itself, a few times and
-- further apart. After the last try it stays owed, and the next network
-- event starts over.
Memory.DELETE_RETRIES = { 2, 3 }
Memory:setScope("position")
waitFor("a save to delete", function() return status().result == "stored" end)
failing_deletes = true
local first_try = deletes() + 1
Memory:setScope(nil)
assert(deletes() == first_try and status().result == "delete_pending")
waitFor("the first retry", function() return deletes() == first_try + 1 end, 4)
waitFor("the second retry", function() return deletes() == first_try + 2 end, 5)
UIManager:run(nil, 5)
assert(deletes() == first_try + 2, "no further tries by itself")
assert(#owed() == 1 and status().result == "delete_pending", "the deletion is still owed")
failing_deletes = false
assert(onRelay().stored == true, "the copy is still on the relay")
Memory:onNetworkAvailable()
waitFor("the deletion after the network event", deletionDone, 15)
assert(onRelay().stored == false)

-- 12. Two deletions are owed, for two registrations (as after a device ID
-- reset while the first deletion was still waiting): each goes out with its
-- own credentials, and an answer settles only its own
Memory:setScope("position")
waitFor("a save to delete", function() return status().result == "stored" end)
NetworkMgr.up = false
Memory:setScope(nil)
local mine = Memory:credentials()
local other = { relay_url = mine.relay_url, device_id = "testreader-gone" .. os.time(), device_secret = "not-a-secret" }
Memory:queueDelete(other)
assert(#owed() == 2, "both deletions are owed")
failing_deletes = mine.device_id
NetworkMgr.up = true
Memory:onNetworkAvailable()
waitFor("the other registration's deletion", function() return #owed() == 1 end, 15)
assert(owed()[1]:find(mine.device_id, 1, true), "the answer for the other device left this one's deletion owed")
assert(status().result == "delete_pending")
local sent_for = {}
for _, sent_body in ipairs(bodies) do
    if sent_body.method == "DELETE" and sent_body.options and sent_body.options.credentials then
        sent_for[sent_body.options.credentials.device_id] = true
    end
end
assert(sent_for[other.device_id] and sent_for[mine.device_id], "each deletion went out with its own credentials")
failing_deletes = false
assert(onRelay().stored == true, "this device's copy is still on the relay")
waitFor("this device's deletion", deletionDone, 15)
assert(onRelay().stored == false)
flag("done")
print("reader: all reader-side checks passed")
