-- PZWorkshopIndex/Lookup.lua
-- On-demand 64-shard offline ModID -> WorkshopID dictionary (75,400+ Mod IDs, 0ms boot overhead)
-- plus Steam Overlay / browser opener and live UGC detail query telemetry.

local okTel, Telemetry = pcall(require, "PZPlannerCore/Telemetry")
if not okTel or not Telemetry then
    Telemetry = {
        span = function(_, _, _, _, _, fn) return fn({ attrs = {} }) end,
        recordAsyncEvent = function() end
    }
end

PZWorkshopIndex = PZWorkshopIndex or {}
local W = PZWorkshopIndex
W._loadedShards = W._loadedShards or {}
W._topList = nil

local UPPER_TO_LOWER = {
    A="a", B="b", C="c", D="d", E="e", F="f", G="g", H="h", I="i", J="j", K="k", L="l", M="m",
    N="n", O="o", P="p", Q="q", R="r", S="s", T="t", U="u", V="v", W="w", X="x", Y="y", Z="z"
}

local function normKey(s)
    local out = string.gsub(tostring(s or ""), "[A-Z]", UPPER_TO_LOWER)
    return out
end
W.normKey = normKey

-- Encoding- & Locale-invariant 64-way hash (identical across UTF-8 Lua, UTF-16 Kahlua2 JVM & Python)
function W.shardIndex(rawId)
    local sum = 0
    local pos = 0
    for i = 1, #rawId do
        local b = string.byte(rawId, i)
        if b and b < 128 then
            if b >= 65 and b <= 90 then b = b + 32 end
            pos = pos + 1
            sum = (sum + b * pos) % 64
        end
    end
    return sum
end

local function loadShard(idx)
    if W._loadedShards[idx] ~= nil then
        return W._loadedShards[idx] or nil
    end
    local modName = string.format("PZWorkshopIndex/shards/shard_%02d", idx)
    return Telemetry.span("index.shard_load", modName, tostring(idx), "\230\140\137\233\156\128\230\135\146\229\138\160\232\189\189\231\166\187\231\186\191\229\183\165\229\157\138\231\180\162\229\188\149\229\136\134\231\137\135", { shard = idx }, function(sp)
        local ok, data = pcall(require, modName)
        if ok and type(data) == "table" then
            W._loadedShards[idx] = data
            sp.attrs.loaded = true
            return data
        end
        W._loadedShards[idx] = false
        sp.attrs.loaded = false
        return nil
    end)
end

local function parsePacked(packed, fallbackModId)
    if not packed then return nil end
    local sep = string.find(packed, "|", 1, true)
    if not sep then
        return { workshopId = packed, subscriptions = 0, modId = fallbackModId or "" }
    end
    local wid = string.sub(packed, 1, sep - 1)
    local subs = tonumber(string.sub(packed, sep + 1)) or 0
    return { workshopId = wid, subscriptions = subs, modId = fallbackModId or "" }
end

function W.resolveModId(rawModId)
    if not rawModId or rawModId == "" then return nil end
    local clean = string.gsub(tostring(rawModId), "^[%s\\\"']+", "")
    clean = string.gsub(clean, "[%s\"']+$", "")
    local low = normKey(clean)
    if low == "" then return nil end

    return Telemetry.span("index.lookup", "resolve_mod_id", clean, "\230\163\128\231\180\162\231\188\186\229\164\177\229\137\141\231\189\174\229\175\185\229\186\148\231\154\132\229\136\155\230\132\143\229\183\165\229\157\138\230\149\176\229\173\151 ID", { query = clean }, function(sp)
        local idx = W.shardIndex(low)
        local shard = loadShard(idx)
        local hit = shard and (shard[low] or shard[string.lower(clean)]) or nil
        if hit then
            local parsed = parsePacked(hit, clean)
            sp.attrs.hit = true
            sp.attrs.workshop_id = parsed.workshopId
            return parsed
        end
        sp.attrs.hit = false
        return nil
    end)
end

function W.search(query, maxResults)
    maxResults = maxResults or 15
    local q = normKey(string.gsub(tostring(query or ""), "^%s*(.-)%s*$", "%1"))
    if q == "" then return {} end

    return Telemetry.span("index.query", "search_offline_index", q, "\230\184\184\230\136\143\229\134\133\231\166\187\231\186\191\230\163\128\231\180\162\229\136\155\230\132\143\229\183\165\229\157\138\231\131\173\233\151\168\231\180\162\229\188\149", { query = q }, function(sp)
        local out = {}
        local seenWid = {}

        -- 1. Direct numeric Workshop ID
        if string.match(q, "^%d%d%d%d%d%d+$") then
            table.insert(out, { workshopId = q, subscriptions = 0, modIds = q })
            seenWid[q] = true
        end

        -- 2. Exact Mod ID lookup in its hash shard
        local exact = W.resolveModId(q)
        if exact and not seenWid[exact.workshopId] then
            seenWid[exact.workshopId] = true
            table.insert(out, {
                workshopId = exact.workshopId,
                subscriptions = exact.subscriptions,
                modIds = q
            })
        end

        -- 3. Substring scan over TopPopular list
        if W._topList == nil then
            local ok, list = pcall(require, "PZWorkshopIndex/TopPopular")
            W._topList = (ok and type(list) == "table") and list or false
        end
        if W._topList then
            for i = 1, #W._topList do
                if #out >= maxResults then break end
                local line = W._topList[i]
                if string.find(normKey(line), q, 1, true) then
                    local p1 = string.find(line, "|", 1, true)
                    local p2 = p1 and string.find(line, "|", p1 + 1, true) or nil
                    if p1 and p2 then
                        local wid = string.sub(line, 1, p1 - 1)
                        if not seenWid[wid] then
                            seenWid[wid] = true
                            local subs = tonumber(string.sub(line, p1 + 1, p2 - 1)) or 0
                            local mids = string.sub(line, p2 + 1)
                            table.insert(out, { workshopId = wid, subscriptions = subs, modIds = mids })
                        end
                    end
                end
            end
        end

        sp.attrs.result_count = #out
        return out
    end)
end

-- Open Steam Workshop item directly inside Steam In-Game Overlay (or system browser fallback)
function W.openWorkshopItem(workshopId)
    local wid = tostring(workshopId or "")
    if wid == "" then return false end
    local url = "https://steamcommunity.com/sharedfiles/filedetails/?id=" .. wid
    return Telemetry.span("http.steam_overlay", "open_workshop_page", wid, "\229\148\164\232\181\183\230\184\184\230\136\143\229\134\133 Steam \229\136\155\230\132\143\229\183\165\229\157\138\233\161\181\233\157\162\228\190\155\228\184\128\233\148\174\232\174\162\233\152\133", { workshop_id = wid }, function(sp)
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
        sp.errorMessage = "Steam \232\166\134\231\155\150\229\177\130\228\184\142\231\179\187\231\187\159\230\181\143\232\167\136\229\153\168\230\142\165\229\143\163\229\157\135\228\184\141\229\143\175\231\148\168"
        return false
    end)
end

function W.openWorkshopSearch(keyword)
    local kw = tostring(keyword or "")
    local url = "https://steamcommunity.com/workshop/browse/?appid=108600&browsesort=textsearch&searchtext=" .. kw
    if isSteamOverlayEnabled and isSteamOverlayEnabled() and activateSteamOverlayToWebPage then
        activateSteamOverlayToWebPage(url)
        return true
    elseif openUrl then
        openUrl(url)
        return true
    end
    return false
end

-- Live Steam UGC metadata query with end-to-end callback latency & error recording
function W.queryLiveDetails(workshopIdList, onResult)
    if not querySteamWorkshopItemDetails or not ArrayList or not workshopIdList or #workshopIdList == 0 then
        if onResult then onResult({}) end
        return
    end
    local jList = ArrayList.new()
    for i = 1, #workshopIdList do
        local wid = tostring(workshopIdList[i] or "")
        if string.match(wid, "^%d+$") then
            jList:add(wid)
        end
    end
    if jList:size() == 0 then
        if onResult then onResult({}) end
        return
    end
    local t0 = getTimestampMs and getTimestampMs() or 0
    local targetStr = table.concat(workshopIdList, ",")
    local ok, err = pcall(function()
        querySteamWorkshopItemDetails(jList, function(_, statusStr, infoList)
            local dt = (getTimestampMs and getTimestampMs() or t0) - t0
            if statusStr == "Completed" and infoList then
                local map = {}
                for i = 0, infoList:size() - 1 do
                    local d = infoList:get(i)
                    if d and d.getIDString then
                        local idStr = tostring(d:getIDString())
                        map[idStr] = {
                            title = d.getTitle and tostring(d:getTitle() or "") or "",
                            subscriptions = d.getSubscriptions and tonumber(d:getSubscriptions() or 0) or 0
                        }
                    end
                end
                Telemetry.recordAsyncEvent("http.steam_ugc", "SteamUGC.QueryDetails", targetStr, dt, "ok", "Steam \229\174\162\230\136\183\231\171\175 UGC \230\142\165\229\143\163\232\191\148\229\155\158\229\183\165\229\157\138\232\175\166\230\131\133", { count = infoList:size() }, "")
                if onResult then onResult(map) end
            else
                Telemetry.recordAsyncEvent("http.steam_ugc", "SteamUGC.QueryDetails", targetStr, dt, "error", "Steam UGC \230\159\165\232\175\162\230\156\170\229\174\140\230\136\144", { status = tostring(statusStr) }, tostring(statusStr or "Failed"))
                if onResult then onResult({}) end
            end
        end, nil)
    end)
    if not ok then
        local dt = (getTimestampMs and getTimestampMs() or t0) - t0
        Telemetry.recordAsyncEvent("http.steam_ugc", "SteamUGC.QueryDetails", targetStr, dt, "error", "\232\176\131\231\148\168 Steam UGC \230\142\165\229\143\163\229\188\130\229\184\184", {}, tostring(err))
        if onResult then onResult({}) end
    end
end

return W
