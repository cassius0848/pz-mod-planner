-- PZPlanner/SteamLive.lua
-- Zero-dictionary, 100% Real-Time Steam Workshop Engine:
-- 1. Live SteamUGC parent -> getChildren() dependency tree & subscription/download state query
-- 2. In-Game Steam Overlay real-time Workshop keyword search & 1-click item subscription opener

local Telemetry = require "PZPlanner/Telemetry"

PZPlannerSteamLive = PZPlannerSteamLive or {}
local L = PZPlannerSteamLive
L._ugcCache = L._ugcCache or {}

local STATE_LABELS = {
    Installed       = "\229\183\178\229\174\137\232\163\133",
    Subscribed      = "\229\183\178\232\174\162\233\152\133",
    Downloading     = "\228\184\139\232\189\189\228\184\173...",
    DownloadPending = "\230\142\146\233\152\159\228\184\139\232\189\189\228\184\173",
    NeedsUpdate     = "\229\190\133\230\155\180\230\150\176",
    NotSubscribed   = "\230\156\170\232\174\162\233\152\133",
    Error           = "\231\138\182\230\128\129\229\188\130\229\184\184"
}

function L.stateLabel(rawState)
    return STATE_LABELS[tostring(rawState or "")] or tostring(rawState or "\230\156\170\231\159\165")
end

-- Pure-Lua UTF-8 safe URL query encoder (compatible with Kahlua2 UTF-16 Java Strings)
function L.urlEncode(str)
    local s = tostring(str or "")
    local out = {}
    for i = 1, #s do
        local c = string.byte(s, i)
        if not c then
            -- skip
        elseif (c >= 48 and c <= 57) or (c >= 65 and c <= 90) or (c >= 97 and c <= 122)
            or c == 45 or c == 95 or c == 46 or c == 126 then
            table.insert(out, string.char(c))
        elseif c == 32 then
            table.insert(out, "+")
        elseif c < 128 then
            table.insert(out, string.format("%%%02X", c))
        elseif c < 2048 then
            local b1 = 192 + math.floor(c / 64)
            local b2 = 128 + (c % 64)
            table.insert(out, string.format("%%%02X%%%02X", b1, b2))
        else
            local b1 = 224 + math.floor(c / 4096)
            local b2 = 128 + (math.floor(c / 64) % 64)
            local b3 = 128 + (c % 64)
            table.insert(out, string.format("%%%02X%%%02X%%%02X", b1, b2, b3))
        end
    end
    return table.concat(out)
end

-- Open a specific Workshop item directly inside Steam In-Game Overlay (or system browser)
function L.openWorkshopItem(workshopId)
    local wid = string.gsub(tostring(workshopId or ""), "%s+", "")
    if wid == "" or wid == "0" then return false end
    local url = "https://steamcommunity.com/sharedfiles/filedetails/?id=" .. wid
    return Telemetry.span("http.steam_overlay", "open_workshop_item", wid, "\229\148\164\232\181\183 Steam \230\184\184\230\136\143\229\134\133\232\166\134\231\155\150\229\177\130\230\137\147\229\188\128\229\136\155\230\132\143\229\183\165\229\157\138\232\175\166\230\131\133\233\161\181", { workshop_id = wid }, function(sp)
        if isSteamOverlayEnabled and isSteamOverlayEnabled() then
            if activateSteamOverlayToWorkshopItem then
                activateSteamOverlayToWorkshopItem(wid)
                sp.attrs.via = "SteamOverlayWorkshopItem"
                return true
            elseif activateSteamOverlayToWebPage then
                activateSteamOverlayToWebPage(url)
                sp.attrs.via = "SteamOverlayWebPage"
                return true
            end
        end
        if openUrl then
            openUrl(url)
            sp.attrs.via = "SystemBrowserOpenUrl"
            return true
        end
        sp.status = "error"
        sp.errorMessage = "\232\175\183\229\133\136\229\156\168 Steam \232\174\190\231\189\174\228\184\173\229\188\128\229\144\175\230\184\184\230\136\143\229\134\133\232\166\134\231\155\150\231\149\140\233\157\162 (Shift+Tab)"
        return false
    end)
end

-- Open live real-time Steam Workshop search inside Steam In-Game Overlay
function L.liveSearchWorkshop(keyword)
    local kw = string.gsub(tostring(keyword or ""), "^%s*(.-)%s*$", "%1")
    -- If user pasted an exact numeric Workshop ID (7+ digits), jump straight to its page!
    if string.match(kw, "^%d%d%d%d%d%d%d+$") then
        return L.openWorkshopItem(kw)
    end
    local encoded = L.urlEncode(kw)
    local url = "https://steamcommunity.com/workshop/browse/?appid=108600&browsesort=textsearch&section=readytouseitems&searchtext=" .. encoded
    if kw == "" then
        url = "https://steamcommunity.com/app/108600/workshop/"
    end
    return Telemetry.span("http.steam_search", "live_workshop_search", kw ~= "" and kw or "home", "\229\148\164\232\181\183 Steam \229\136\155\230\132\143\229\183\165\229\157\138\229\174\158\230\151\182\230\144\156\231\180\162\233\161\181", { query = kw }, function(sp)
        if isSteamOverlayEnabled and isSteamOverlayEnabled() and activateSteamOverlayToWebPage then
            activateSteamOverlayToWebPage(url)
            sp.attrs.via = "SteamOverlayWebPage"
            return true
        elseif openUrl then
            openUrl(url)
            sp.attrs.via = "SystemBrowserOpenUrl"
            return true
        end
        sp.status = "error"
        sp.errorMessage = "\230\151\160\230\179\149\230\137\147\229\188\128 Steam \229\136\155\230\132\143\229\183\165\229\157\138\230\144\156\231\180\162\233\161\181"
        return false
    end)
end

local function childIdToString(rawLong)
    if not rawLong then return "" end
    if SteamUtils and SteamUtils.convertSteamIDToString then
        local ok, s = pcall(SteamUtils.convertSteamIDToString, rawLong)
        if ok and s and s ~= "" and s ~= "0" then return tostring(s) end
    end
    if type(rawLong) == "number" then
        local s = string.format("%.0f", rawLong)
        if s ~= "0" then return s end
    end
    local s = tostring(rawLong)
    if string.match(s, "^%d+$") and s ~= "0" then return s end
    return ""
end

local function parseUgcDetail(d)
    if not d or not d.getIDString then return nil end
    local wid = tostring(d:getIDString() or "")
    if wid == "" or wid == "0" then return nil end
    local children = {}
    local seen = {}
    if d.getNumChildren and d.getChildID then
        local okN, n = pcall(function() return d:getNumChildren() end)
        if okN and n and n > 0 then
            for i = 0, n - 1 do
                local okC, rawCid = pcall(function() return d:getChildID(i) end)
                if okC then
                    local cid = childIdToString(rawCid)
                    if cid ~= "" and not seen[cid] then
                        seen[cid] = true
                        table.insert(children, cid)
                    end
                end
            end
        end
    end
    local rawState = d.getState and tostring(d:getState() or "") or ""
    return {
        workshopId = wid,
        title = d.getTitle and tostring(d:getTitle() or "") or ("Workshop #" .. wid),
        state = rawState,
        stateText = L.stateLabel(rawState),
        fileSize = d.getFileSize and tonumber(d:getFileSize() or 0) or 0,
        children = children
    }
end

-- Low-level batched SteamUGC query with millisecond callback tracing
function L.queryDetailsBatch(workshopIdList, onDone)
    if not querySteamWorkshopItemDetails or not ArrayList or not workshopIdList or #workshopIdList == 0 then
        if onDone then onDone({}, false) end
        return
    end
    local jList = ArrayList.new()
    local cleanIds = {}
    local seen = {}
    for i = 1, #workshopIdList do
        local wid = string.gsub(tostring(workshopIdList[i] or ""), "%s+", "")
        if string.match(wid, "^%d+$") and wid ~= "0" and not seen[wid] then
            seen[wid] = true
            jList:add(wid)
            table.insert(cleanIds, wid)
        end
    end
    if jList:size() == 0 then
        if onDone then onDone({}, false) end
        return
    end

    local t0 = getTimestampMs and getTimestampMs() or 0
    local targetLabel = (#cleanIds <= 4) and table.concat(cleanIds, ",") or (cleanIds[1] .. " + " .. tostring(#cleanIds - 1) .. " items")

    local okCall, errCall = pcall(function()
        querySteamWorkshopItemDetails(jList, function(_, statusStr, infoList)
            local dt = math.max(0, (getTimestampMs and getTimestampMs() or t0) - t0)
            if statusStr == "Completed" and infoList then
                local resultMap = {}
                for i = 0, infoList:size() - 1 do
                    local parsed = parseUgcDetail(infoList:get(i))
                    if parsed then
                        L._ugcCache[parsed.workshopId] = parsed
                        resultMap[parsed.workshopId] = parsed
                    end
                end
                Telemetry.recordAsyncEvent("http.steam_ugc", "SteamUGC.QueryDetails", targetLabel, dt, "ok", "\229\174\158\230\151\182\229\144\145 Steam \230\156\141\229\138\161\229\153\168\230\159\165\232\175\162\229\183\165\229\157\138\232\175\166\230\131\133\228\184\142\229\137\141\231\189\174\228\190\157\232\181\150\230\160\145", { queried = #cleanIds, returned = infoList:size() }, "")
                if onDone then onDone(resultMap, true) end
            else
                Telemetry.recordAsyncEvent("http.steam_ugc", "SteamUGC.QueryDetails", targetLabel, dt, "error", "Steam UGC \229\174\158\230\151\182\230\159\165\232\175\162\230\156\170\229\174\140\230\136\144\239\188\136\229\143\175\232\131\189\229\164\132\228\186\142\231\166\187\231\186\191\230\168\161\229\188\143\239\188\137", { status = tostring(statusStr) }, tostring(statusStr or "Failed"))
                if onDone then onDone({}, false) end
            end
        end, nil)
    end)

    if not okCall then
        local dt = math.max(0, (getTimestampMs and getTimestampMs() or t0) - t0)
        Telemetry.recordAsyncEvent("http.steam_ugc", "SteamUGC.QueryDetails", targetLabel, dt, "error", "\232\176\131\231\148\168 Steam UGC \230\142\165\229\143\163\229\188\130\229\184\184", {}, tostring(errCall))
        if onDone then onDone({}, false) end
    end
end

-- Real-time 2-hop resolution: given parent Workshop IDs (of mods missing prerequisites),
-- fetch their Steam Required Items (getChildren) AND fetch each child's live Title & Subscribe State!
function L.resolveLiveRequiredItems(parentWorkshopIds, onResolved)
    L.queryDetailsBatch(parentWorkshopIds, function(parentMap, ok1)
        if not ok1 then
            if onResolved then onResolved({}, {}, false) end
            return
        end
        local allChildIds = {}
        local childSeen = {}
        local childParents = {}
        for pWid, pMeta in pairs(parentMap) do
            for _, cWid in ipairs(pMeta.children or {}) do
                if not childSeen[cWid] then
                    childSeen[cWid] = true
                    table.insert(allChildIds, cWid)
                end
                childParents[cWid] = childParents[cWid] or {}
                table.insert(childParents[cWid], pMeta.title ~= "" and pMeta.title or pWid)
            end
        end
        if #allChildIds == 0 then
            if onResolved then onResolved(parentMap, {}, true) end
            return
        end
        L.queryDetailsBatch(allChildIds, function(childMap, _)
            local childList = {}
            for i = 1, #allChildIds do
                local cWid = allChildIds[i]
                local cMeta = childMap[cWid] or L._ugcCache[cWid] or {
                    workshopId = cWid,
                    title = "\229\136\155\230\132\143\229\183\165\229\157\138\229\137\141\231\189\174 #" .. cWid,
                    state = "Unknown",
                    stateText = "\231\130\185\229\135\187\230\159\165\231\156\139",
                    fileSize = 0,
                    children = {}
                }
                cMeta.requiredByTitles = childParents[cWid] or {}
                table.insert(childList, cMeta)
            end
            if onResolved then onResolved(parentMap, childList, true) end
        end)
    end)
end

return L
