-- PZPlanner/Solver.lua
-- Self-contained Kahlua2 (Lua 5.1) catalog scanner (with poster/icon/bidirectional dependency graph),
-- DAG topological solver, implicit asymmetric relation inference, Bridge Patch auto-snapping,
-- and Bron-Kerbosch 3-Bucket Bulk Triage engine.

local Telemetry = require "PZPlanner/Telemetry"
local Categories = require "PZPlanner/Categories"

PZPlannerSolver = PZPlannerSolver or {}
local S = PZPlannerSolver

local DIRTY_PREFIXES = {
    "require=", "incompatible=", "incompatiblemods=",
    "loadmodafter=", "loadafter=", "loadmodbefore=", "loadbefore="
}

function S.cleanModToken(raw)
    if not raw then return "" end
    local s = tostring(raw)
    s = string.gsub(s, "^%s+", "")
    s = string.gsub(s, "%s+$", "")
    local low = string.lower(s)
    for i = 1, #DIRTY_PREFIXES do
        local p = DIRTY_PREFIXES[i]
        if string.sub(low, 1, #p) == p then
            s = string.sub(s, #p + 1)
            break
        end
    end
    s = string.gsub(s, "^[\"'\\%s]+", "")
    s = string.gsub(s, "[\"'%s]+$", "")
    return s
end

local function listFromJavaArray(jlist)
    local out = {}
    local seen = {}
    if not jlist then return out end
    local n = jlist:size()
    for i = 0, n - 1 do
        local raw = tostring(jlist:get(i) or "")
        for part in string.gmatch(raw, "[^,;]+") do
            local tok = S.cleanModToken(part)
            if tok ~= "" and not seen[tok] then
                seen[tok] = true
                table.insert(out, tok)
            end
        end
    end
    return out
end

local function hasWord(text, words)
    for i = 1, #words do
        if string.find(text, words[i], 1, true) then return true end
    end
    return false
end

local PATCH_WORDS = { "patch", "compat", "fix", "bridge", "translate", "localiz", "_cn", "_chs", "zh_cn", "\230\177\137\229\140\150", "\232\161\165\228\184\129", "\229\133\188\229\174\185", "\228\191\174\230\173\163", "\231\191\187\232\175\145" }
local ADDON_WORDS = { "addon", "hd", "extra", "retexture", "reshaped", "submod", "\230\137\169\229\177\149", "\233\171\152\230\184\133", "\233\153\132\229\177\158" }
local CORE_WORDS  = { "core", "lib", "api", "framework", "library", "modoptions", "tsarslib", "tcherno" }
local LITE_WORDS  = { "lite", "textures only", "texturesonly", "tiles only", "tilesonly", "nude", "doll", "removed", "backpacks+" }

function S.isPatchLike(r)
    local lbl = string.lower((r.id or "") .. " " .. (r.name or ""))
    return hasWord(lbl, PATCH_WORDS) or hasWord(lbl, ADDON_WORDS)
end

function S.isCoreLike(r, dependedCount)
    if (dependedCount or 0) >= 2 then return true end
    local lbl = string.lower((r.id or "") .. " " .. (r.name or ""))
    return hasWord(lbl, CORE_WORDS)
end

-- Scan all installed mods from PZ engine APIs, extracting posters, icons, descriptions & reverse deps
function S.scanCatalog(activeModsOrKey)
    local targetLabel = type(activeModsOrKey) == "string" and activeModsOrKey or "activeContext"
    return Telemetry.span("ui.scan", "scan_installed_mods", targetLabel, "\232\175\187\229\143\150\230\156\172\229\156\176\230\168\161\231\187\132\231\155\174\229\189\149\227\128\129\230\181\183\230\138\165\229\155\190\230\160\135\228\184\142\229\143\140\229\144\145\228\190\157\232\181\150\229\155\190", {}, function(sp)
        local rows = {}
        local byId = {}
        local installedWorkshopIds = {}
        local activeObj = nil
        if type(activeModsOrKey) == "string" or activeModsOrKey == nil then
            activeObj = ActiveMods and ActiveMods.getById(activeModsOrKey or "default") or nil
        else
            activeObj = activeModsOrKey
        end
        local dirs = getModDirectoryTable and getModDirectoryTable() or {}

        for _, dir in ipairs(dirs) do
            local info = getModInfo and getModInfo(dir) or nil
            if info then
                local id = S.cleanModToken(info:getId())
                if id ~= "" and not byId[id] then
                    local reqs = listFromJavaArray(info:getRequire())
                    local clashes = listFromJavaArray(info:getIncompatible())
                    local afterList = info.getLoadAfter and listFromJavaArray(info:getLoadAfter()) or {}
                    local beforeList = info.getLoadBefore and listFromJavaArray(info:getLoadBefore()) or {}
                    local availSelf = true
                    if info.isAvailableSelf then
                        availSelf = info:isAvailableSelf()
                    elseif info.isAvailable then
                        availSelf = info:isAvailable()
                    end

                    local posterPath = ""
                    if info.getPosterCount and info.getPoster then
                        local okP, pCnt = pcall(function() return info:getPosterCount() end)
                        if okP and pCnt and pCnt > 0 then
                            local okPath, p0 = pcall(function() return info:getPoster(0) end)
                            if okPath and p0 then posterPath = tostring(p0) end
                        end
                    end
                    local iconPath = ""
                    if info.getIcon then
                        local okI, ic = pcall(function() return info:getIcon() end)
                        if okI and ic then iconPath = tostring(ic) end
                    end
                    local descText = ""
                    if info.getDescription then
                        local okD, dc = pcall(function() return info:getDescription() end)
                        if okD and dc then descText = tostring(dc) end
                    end

                    local wid = tostring(info:getWorkshopID() or "")
                    if wid ~= "" and wid ~= "0" then
                        installedWorkshopIds[wid] = true
                    end

                    local row = {
                        id = id,
                        name = tostring(info:getName() or id),
                        workshopId = wid,
                        rawCategory = info.getCategory and tostring(info:getCategory() or "") or "",
                        modVersion = info.getModVersion and tostring(info:getModVersion() or "") or "",
                        dir = tostring(dir or ""),
                        poster = posterPath,
                        icon = iconPath,
                        description = descText,
                        available = availSelf,
                        problem = availSelf and "" or "\228\184\141\229\133\188\229\174\185\229\189\147\229\137\141\230\184\184\230\136\143\231\137\136\230\156\172",
                        on = activeObj and activeObj:isModActive(id) or false,
                        requires = reqs,
                        neededBy = {},
                        clashes = clashes,
                        after = afterList,
                        before = beforeList,
                        modInfo = info
                    }
                    byId[id] = row
                    table.insert(rows, row)
                end
            end
        end

        -- Build reverse dependency map (neededBy) and assign 9 functional categories
        local neededByMap = {}
        for i = 1, #rows do
            local r = rows[i]
            for j = 1, #r.requires do
                local dep = r.requires[j]
                neededByMap[dep] = neededByMap[dep] or {}
                table.insert(neededByMap[dep], r.id)
            end
        end
        for i = 1, #rows do
            local r = rows[i]
            r.neededBy = neededByMap[r.id] or {}
            r.dependedCount = #r.neededBy
            r.category = Categories.classify(r, r.dependedCount)
        end

        table.sort(rows, function(a, b)
            local ca = Categories.getMeta(a.category).order
            local cb = Categories.getMeta(b.category).order
            if ca ~= cb then return ca < cb end
            return string.lower(a.name) < string.lower(b.name)
        end)

        -- Capture current active order from ActiveMods
        local activeOrder = {}
        if activeObj then
            local list = activeObj:getMods()
            for i = 0, list:size() - 1 do
                local mid = S.cleanModToken(list:get(i))
                if mid ~= "" then table.insert(activeOrder, mid) end
            end
        end

        sp.attrs.mod_count = #rows
        sp.attrs.active_count = #activeOrder
        return rows, byId, activeOrder, installedWorkshopIds
    end)
end

-- Infer Bridge Patches ([A, B] -> Patch) and implicit asymmetric load-order hints
function S.inferRelations(rows, byId)
    local bridges = {}
    local softEdges = {}
    local inferredClashes = {}

    for i = 1, #rows do
        local r = rows[i]
        if r.available and r.problem == "" then
            local lbl = string.lower(r.id .. " " .. r.name)
            local isCompat = hasWord(lbl, { "compat", "patch", "bridge", "\229\133\188\229\174\185", "\232\161\165\228\184\129", "\232\129\148\229\138\168" })
            if isCompat and #r.requires >= 2 then
                local validParents = {}
                for j = 1, #r.requires do
                    local pid = r.requires[j]
                    if byId[pid] and byId[pid].available then
                        table.insert(validParents, pid)
                    end
                end
                if #validParents >= 2 then
                    table.insert(bridges, {
                        patchId = r.id,
                        name = r.name,
                        parents = validParents
                    })
                    for j = 1, #validParents do
                        table.insert(softEdges, { earlier = validParents[j], later = r.id, weight = 10 })
                    end
                end
            end

            if S.isPatchLike(r) then
                for k = 1, #rows do
                    local base = rows[k]
                    if base.id ~= r.id and base.available and not S.isPatchLike(base) and #base.id >= 4 then
                        if string.sub(string.lower(r.id), 1, #base.id) == string.lower(base.id) then
                            table.insert(softEdges, { earlier = base.id, later = r.id, weight = 6 })
                        end
                    end
                end
            end

            if r.workshopId ~= "" and r.workshopId ~= "0" and #r.requires == 0 then
                for k = i + 1, #rows do
                    local b = rows[k]
                    if b.available and b.workshopId == r.workshopId and #b.requires == 0 then
                        local lblB = string.lower(b.id .. " " .. b.name)
                        if (string.sub(b.id, 1, #r.id) == r.id or string.sub(r.id, 1, #b.id) == b.id)
                           and (hasWord(lbl, LITE_WORDS) or hasWord(lblB, LITE_WORDS)) then
                            table.insert(inferredClashes, { a = r.id, b = b.id, reason = "\229\144\140\228\184\128\229\183\165\229\157\138\229\140\133\231\154\132\229\174\140\230\149\180\231\137\136\228\184\142\231\178\190\231\174\128\229\136\134\230\148\175\228\186\146\230\150\165" })
                        end
                    end
                end
            end
        end
    end

    return {
        bridgePatches = bridges,
        softOrderEdges = softEdges,
        inferredClashes = inferredClashes
    }
end

local function canReach(startNode, targetNode, adj)
    if startNode == targetNode then return true end
    local visited = { [startNode] = true }
    local queue = { startNode }
    local head = 1
    while head <= #queue do
        local cur = queue[head]
        head = head + 1
        local nexts = adj[cur]
        if nexts then
            for i = 1, #nexts do
                local nb = nexts[i]
                if nb == targetNode then return true end
                if not visited[nb] then
                    visited[nb] = true
                    table.insert(queue, nb)
                end
            end
        end
    end
    return false
end

-- Check if a specific ordered list violates any hard prerequisite/loadAfter/loadBefore edges
function S.findOrderViolations(byId, orderList)
    local pos = {}
    for i = 1, #orderList do
        pos[orderList[i]] = i
    end
    local violations = {}
    for i = 1, #orderList do
        local id = orderList[i]
        local r = byId[id]
        if r then
            for _, req in ipairs(r.requires) do
                if pos[req] and pos[req] > i then
                    table.insert(violations, { earlier = req, later = id, kind = "require" })
                end
            end
            for _, aft in ipairs(r.after) do
                if pos[aft] and pos[aft] > i then
                    table.insert(violations, { earlier = aft, later = id, kind = "loadAfter" })
                end
            end
            for _, bef in ipairs(r.before) do
                if pos[bef] and pos[bef] < i then
                    table.insert(violations, { earlier = id, later = bef, kind = "loadBefore" })
                end
            end
        end
    end
    return violations
end

-- Deterministic DAG topological sort with smart tiering and cycle-free soft edge injection
function S.arrange(rows, selectedSet, softEdges)
    local pending = {}
    local pendingCount = {}
    local adj = {}
    local baseRank = {}
    local byId = {}
    local totalSelected = 0

    for i = 1, #rows do
        local r = rows[i]
        baseRank[r.id] = i
        byId[r.id] = r
        if selectedSet[r.id] then
            pending[r.id] = {}
            pendingCount[r.id] = 0
            adj[r.id] = {}
            totalSelected = totalSelected + 1
        end
    end

    local function addHardEdge(earlier, later)
        if earlier == later or not selectedSet[earlier] or not selectedSet[later] then return end
        if not pending[later][earlier] then
            pending[later][earlier] = true
            pendingCount[later] = pendingCount[later] + 1
            table.insert(adj[earlier], later)
        end
    end

    for i = 1, #rows do
        local r = rows[i]
        if selectedSet[r.id] then
            for j = 1, #r.requires do addHardEdge(r.requires[j], r.id) end
            for j = 1, #r.after do addHardEdge(r.after[j], r.id) end
            for j = 1, #r.before do addHardEdge(r.id, r.before[j]) end
        end
    end

    local appliedSoft = 0
    if softEdges and #softEdges > 0 then
        local chkCount = {}
        local chkQueue = {}
        for id, cnt in pairs(pendingCount) do
            chkCount[id] = cnt
            if cnt == 0 then table.insert(chkQueue, id) end
        end
        local visitedHard = 0
        local qHead = 1
        while qHead <= #chkQueue do
            local u = chkQueue[qHead]
            qHead = qHead + 1
            visitedHard = visitedHard + 1
            for _, v in ipairs(adj[u]) do
                chkCount[v] = chkCount[v] - 1
                if chkCount[v] == 0 then table.insert(chkQueue, v) end
            end
        end
        if visitedHard == totalSelected then
            for i = 1, #softEdges do
                local e = softEdges[i]
                if selectedSet[e.earlier] and selectedSet[e.later] and e.earlier ~= e.later then
                    if pending[e.later][e.earlier] then
                        appliedSoft = appliedSoft + 1
                    elseif not canReach(e.later, e.earlier, adj) then
                        addHardEdge(e.earlier, e.later)
                        appliedSoft = appliedSoft + 1
                    end
                end
            end
        end
    end

    local function tierOf(id)
        local r = byId[id]
        if not r then return 0 end
        if S.isCoreLike(r, #adj[id]) then return -20 end
        if S.isPatchLike(r) then return 20 end
        return 0
    end

    local ready = {}
    for i = 1, #rows do
        local id = rows[i].id
        if selectedSet[id] and pendingCount[id] == 0 then
            table.insert(ready, id)
        end
    end

    local order = {}
    while #ready > 0 do
        table.sort(ready, function(a, b)
            local ta, tb = tierOf(a), tierOf(b)
            if ta ~= tb then return ta > tb end
            return (baseRank[a] or 0) > (baseRank[b] or 0)
        end)
        local cur = table.remove(ready)
        table.insert(order, cur)
        for _, child in ipairs(adj[cur]) do
            if pending[child][cur] then
                pending[child][cur] = nil
                pendingCount[child] = pendingCount[child] - 1
                if pendingCount[child] == 0 then
                    table.insert(ready, child)
                end
            end
        end
    end

    if #order == totalSelected then
        return { order = order, appliedSoft = appliedSoft }
    end

    local cycStart = nil
    for id, cnt in pairs(pendingCount) do
        if cnt > 0 then cycStart = id; break end
    end
    local trail = {}
    local seenPos = {}
    local cur = cycStart
    while cur and not seenPos[cur] do
        seenPos[cur] = #trail + 1
        table.insert(trail, cur)
        local nxt = nil
        for dep, _ in pairs(pending[cur] or {}) do nxt = dep; break end
        cur = nxt
    end
    local cyc = {}
    local startIdx = (cur and seenPos[cur]) or 1
    for i = startIdx, #trail do table.insert(cyc, trail[i]) end
    return { cycle = cyc }
end

-- Protected-Base 3-Bucket Bulk Triage (Green / Yellow / Red)
function S.triageBulkImport(rows, byId, baseList, incomingList, hints)
    return Telemetry.span("solver.triage", "triage_bulk_import", tostring(#incomingList) .. " candidates", "\230\137\167\232\161\140\229\186\149\229\186\167\233\148\129\230\138\164\231\186\162\233\187\132\231\187\191\228\184\137\230\160\188\229\136\134\230\139\163\228\184\142\230\158\129\229\164\167\231\139\172\231\171\139\233\155\134\230\177\130\232\167\163", {}, function(sp)
        hints = hints or S.inferRelations(rows, byId)
        local clashPeers = {}
        local clashWhy = {}
        for i = 1, #rows do clashPeers[rows[i].id] = {} end

        local function addClash(a, b, why)
            if not byId[a] or not byId[b] or a == b then return end
            clashPeers[a][b] = true
            clashPeers[b][a] = true
            local k = a < b and (a .. "|" .. b) or (b .. "|" .. a)
            if not clashWhy[k] then clashWhy[k] = why end
        end

        for i = 1, #rows do
            local r = rows[i]
            for j = 1, #r.clashes do
                local c = r.clashes[j]
                if byId[c] then
                    addClash(r.id, c, "\227\128\140" .. r.name .. "\227\128\141\228\184\142\227\128\140" .. byId[c].name .. "\227\128\141\229\163\176\230\152\142\228\186\146\230\150\165")
                end
            end
        end
        for i = 1, #(hints.inferredClashes or {}) do
            local ic = hints.inferredClashes[i]
            addClash(ic.a, ic.b, ic.reason)
        end

        local closureCache = {}
        local function inspectClosure(rootId)
            if closureCache[rootId] then return closureCache[rootId] end
            local r = byId[rootId]
            if not r then
                closureCache[rootId] = { ok = false, kind = "missing_file", reason = "\230\156\172\229\156\176\230\156\170\229\174\137\232\163\133\230\173\164\230\168\161\231\187\132", missingDeps = { rootId } }
                return closureCache[rootId]
            end
            if not r.available or r.problem ~= "" then
                closureCache[rootId] = { ok = false, kind = "version_problem", reason = r.problem ~= "" and r.problem or "\231\137\136\230\156\172\228\184\141\229\133\188\229\174\185", missingDeps = {} }
                return closureCache[rootId]
            end
            local set = { [rootId] = true }
            local queue = {}
            for i = 1, #r.requires do table.insert(queue, r.requires[i]) end
            local missingDeps = {}
            local missingSeen = {}
            local brokenDep = nil
            local head = 1
            while head <= #queue do
                local dep = queue[head]
                head = head + 1
                if not set[dep] then
                    local tr = byId[dep]
                    if not tr then
                        if not missingSeen[dep] then
                            missingSeen[dep] = true
                            table.insert(missingDeps, dep)
                        end
                    elseif not tr.available or tr.problem ~= "" then
                        brokenDep = tr.name .. "\239\188\136\231\137\136\230\156\172\228\184\141\229\133\188\229\174\185\239\188\137"
                    else
                        set[dep] = true
                        for j = 1, #tr.requires do table.insert(queue, tr.requires[j]) end
                    end
                end
            end
            if #missingDeps > 0 then
                closureCache[rootId] = { ok = false, kind = "missing_prereq", reason = "\231\188\186\229\176\145\229\137\141\231\189\174\239\188\154" .. table.concat(missingDeps, "\227\128\129"), missingDeps = missingDeps }
                return closureCache[rootId]
            end
            if brokenDep then
                closureCache[rootId] = { ok = false, kind = "version_problem", reason = "\230\137\128\233\156\128\229\137\141\231\189\174\228\184\141\229\143\175\231\148\168\239\188\154" .. brokenDep, missingDeps = {} }
                return closureCache[rootId]
            end
            for u, _ in pairs(set) do
                for v, _ in pairs(clashPeers[u] or {}) do
                    if set[v] then
                        closureCache[rootId] = { ok = false, kind = "core_clash", reason = "\232\135\170\232\186\171\228\190\157\232\181\150\233\147\190\229\134\133\229\173\152\229\156\168\228\186\146\230\150\165", missingDeps = {} }
                        return closureCache[rootId]
                    end
                end
            end
            if S.arrange(rows, set).cycle then
                closureCache[rootId] = { ok = false, kind = "core_cycle", reason = "\232\135\170\232\186\171\228\190\157\232\181\150\233\147\190\230\136\144\231\142\175", missingDeps = {} }
                return closureCache[rootId]
            end
            closureCache[rootId] = { ok = true, set = set }
            return closureCache[rootId]
        end

        local baseSet = {}
        local baseArr = {}
        for i = 1, #(baseList or {}) do
            local bid = baseList[i]
            local c = inspectClosure(bid)
            if c.ok then
                for x, _ in pairs(c.set) do
                    if not baseSet[x] then
                        baseSet[x] = true
                        table.insert(baseArr, x)
                    end
                end
            end
        end

        local red = {}
        local healthyIncoming = {}
        local seenIn = {}
        for i = 1, #(incomingList or {}) do
            local id = incomingList[i]
            if id ~= "" and id ~= "PZPlannerMenu" and not baseSet[id] and not seenIn[id] then
                seenIn[id] = true
                local c = inspectClosure(id)
                if not c.ok then
                    local rObj = byId[id]
                    table.insert(red, {
                        id = id,
                        name = rObj and rObj.name or id,
                        workshopId = rObj and rObj.workshopId or "",
                        kind = c.kind,
                        reason = c.reason,
                        missingDeps = c.missingDeps
                    })
                else
                    table.insert(healthyIncoming, id)
                end
            end
        end

        local orderTouched = {}
        for i = 1, #rows do
            local r = rows[i]
            if #r.after > 0 or #r.before > 0 then
                orderTouched[r.id] = true
                for j = 1, #r.after do orderTouched[r.after[j]] = true end
                for j = 1, #r.before do orderTouched[r.before[j]] = true end
            end
        end
        local closureHasOrder = {}
        local function hasOrderInteraction(cid)
            if closureHasOrder[cid] ~= nil then return closureHasOrder[cid] end
            local c = inspectClosure(cid)
            local hit = false
            if c and c.ok then
                for m, _ in pairs(c.set) do
                    if orderTouched[m] then hit = true; break end
                end
            end
            closureHasOrder[cid] = hit
            return hit
        end
        local function closuresClash(u, v)
            local cu, cv = inspectClosure(u), inspectClosure(v)
            if not cu.ok or not cv.ok then return true end
            for x, _ in pairs(cu.set) do
                for y, _ in pairs(clashPeers[x] or {}) do
                    if cv.set[y] and not (baseSet[x] and baseSet[y]) then return true end
                end
            end
            return false
        end

        local function isSetFeasible(modSet)
            for u, _ in pairs(modSet) do
                for v, _ in pairs(clashPeers[u] or {}) do
                    if u < v and modSet[v] and not (baseSet[u] and baseSet[v]) then
                        return false
                    end
                end
            end
            return S.arrange(rows, modSet).cycle == nil
        end

        local function unionClosures(anchorSet, candList)
            local out = {}
            for k, _ in pairs(anchorSet) do out[k] = true end
            for i = 1, #candList do
                local c = inspectClosure(candList[i])
                if not c.ok then return nil end
                for x, _ in pairs(c.set) do out[x] = true end
            end
            return out
        end

        local function pairCompatible(anchorSet, u, v)
            if closuresClash(u, v) then return false end
            if not hasOrderInteraction(u) and not hasOrderInteraction(v) then
                return true
            end
            local m = unionClosures(anchorSet, { u, v })
            return m ~= nil and isSetFeasible(m)
        end

        local function baseDependents(hitSet)
            local out = {}
            for k, _ in pairs(hitSet) do out[k] = true end
            local changed = true
            while changed do
                changed = false
                for b, _ in pairs(baseSet) do
                    if not out[b] and byId[b] then
                        for _, req in ipairs(byId[b].requires) do
                            if out[req] then out[b] = true; changed = true; break end
                        end
                    end
                end
            end
            return out
        end

        local baseCompatible = {}
        local baseReplaceGroups = {}
        for i = 1, #healthyIncoming do
            local id = healthyIncoming[i]
            local reqSet = inspectClosure(id).set
            local hitBase = {}
            local hitCount = 0
            local why = nil
            for u, _ in pairs(reqSet) do
                for v, _ in pairs(clashPeers[u] or {}) do
                    if baseSet[v] and not hitBase[v] then
                        hitBase[v] = true
                        hitCount = hitCount + 1
                        local k = u < v and (u .. "|" .. v) or (v .. "|" .. u)
                        why = why or clashWhy[k]
                    end
                end
            end
            if hitCount == 0 then
                local merged = unionClosures(baseSet, { id })
                local cyc = S.arrange(rows, merged).cycle
                if not cyc then
                    table.insert(baseCompatible, id)
                else
                    for _, cx in ipairs(cyc) do
                        if baseSet[cx] and not hitBase[cx] then hitBase[cx] = true; hitCount = hitCount + 1 end
                    end
                    why = "\228\184\142\231\142\176\232\161\140\229\186\149\229\186\167\229\173\152\229\156\168\229\138\160\232\189\189\233\161\186\229\186\143\231\142\175\232\183\175"
                end
            end
            if hitCount > 0 then
                local evict = baseDependents(hitBase)
                local evictArr = {}
                for k, _ in pairs(evict) do table.insert(evictArr, k) end
                table.sort(evictArr)
                local reduced = {}
                for b, _ in pairs(baseSet) do if not evict[b] then reduced[b] = true end end
                local trial = unionClosures(reduced, { id })
                if #evictArr <= 3 and trial and isSetFeasible(trial) then
                    local key = table.concat(evictArr, "|")
                    if not baseReplaceGroups[key] then
                        baseReplaceGroups[key] = { evict = evictArr, reduced = reduced, items = {}, reason = why or "\228\184\142\231\142\176\232\161\140\230\168\161\231\187\132\228\186\146\230\150\165" }
                    end
                    table.insert(baseReplaceGroups[key].items, id)
                else
                    table.insert(red, { id = id, name = byId[id].name, workshopId = byId[id].workshopId, kind = "core_clash", reason = why or "\228\184\142\229\143\151\228\191\157\230\138\164\230\160\184\229\191\131\229\186\149\229\186\167\229\134\178\231\170\129", missingDeps = {} })
                end
            end
        end

        local function cleanBonus(id)
            local lbl = string.lower((byId[id].id or "") .. " " .. (byId[id].name or ""))
            return hasWord(lbl, LITE_WORDS) and 0 or 1
        end

        local function findSubsets(nodes, anchorSet)
            local n = #nodes
            local cAdj = {}
            for i = 1, n do cAdj[nodes[i]] = {} end
            for i = 1, n do
                for j = i + 1, n do
                    local u, v = nodes[i], nodes[j]
                    if not pairCompatible(anchorSet, u, v) then
                        cAdj[u][v] = true
                        cAdj[v][u] = true
                    end
                end
            end
            local rawSubs = {}
            if n <= 12 then
                local function bk(R, P, X)
                    if #rawSubs >= 20 then return end
                    if #P == 0 and #X == 0 then
                        if #R > 0 then
                            local cp = {}
                            for k = 1, #R do cp[k] = R[k] end
                            table.insert(rawSubs, cp)
                        end
                        return
                    end
                    local pivot = P[1] or X[1]
                    local pConf = cAdj[pivot] or {}
                    local cands = {}
                    for k = 1, #P do
                        local v = P[k]
                        if v == pivot or pConf[v] then table.insert(cands, v) end
                    end
                    local curP = {}
                    for k = 1, #P do curP[k] = P[k] end
                    local curX = {}
                    for k = 1, #X do curX[k] = X[k] end
                    for k = 1, #cands do
                        local v = cands[k]
                        local vc = cAdj[v] or {}
                        local nextR = {}
                        for m = 1, #R do nextR[m] = R[m] end
                        table.insert(nextR, v)
                        local nextP, nextX = {}, {}
                        for m = 1, #curP do
                            if curP[m] ~= v and not vc[curP[m]] then table.insert(nextP, curP[m]) end
                        end
                        for m = 1, #curX do
                            if not vc[curX[m]] then table.insert(nextX, curX[m]) end
                        end
                        bk(nextR, nextP, nextX)
                        local trimP = {}
                        for m = 1, #curP do if curP[m] ~= v then table.insert(trimP, curP[m]) end end
                        curP = trimP
                        table.insert(curX, v)
                    end
                end
                bk({}, nodes, {})
            else
                for s = 1, math.min(4, n) do
                    local picked = { nodes[s] }
                    for k = 1, n do
                        local cand = nodes[k]
                        if cand ~= nodes[s] then
                            local okPair = true
                            for p = 1, #picked do
                                if cAdj[picked[p]][cand] then okPair = false; break end
                            end
                            if okPair then
                                local nextPick = {}
                                for m = 1, #picked do nextPick[m] = picked[m] end
                                table.insert(nextPick, cand)
                                local trial = unionClosures(anchorSet, nextPick)
                                if trial and isSetFeasible(trial) then table.insert(picked, cand) end
                            end
                        end
                    end
                    table.insert(rawSubs, picked)
                end
            end

            local verified = {}
            local seenSig = {}
            for i = 1, #rawSubs do
                local sub = rawSubs[i]
                local m = unionClosures(anchorSet, sub)
                if m and isSetFeasible(m) then
                    table.sort(sub)
                    local sig = table.concat(sub, "|")
                    if not seenSig[sig] then
                        seenSig[sig] = true
                        table.insert(verified, sub)
                    end
                end
            end
            table.sort(verified, function(a, b)
                local sa, sb = 0, 0
                for i = 1, #a do sa = sa + 10 + cleanBonus(a[i]) end
                for i = 1, #b do sb = sb + 10 + cleanBonus(b[i]) end
                if sa ~= sb then return sa > sb end
                return #a > #b
            end)
            local capped = {}
            for i = 1, math.min(4, #verified) do capped[i] = verified[i] end
            return capped
        end

        local yellow = {}
        for _, grp in pairs(baseReplaceGroups) do
            local subs = findSubsets(grp.items, grp.reduced)
            if #subs > 0 then
                local bNames = {}
                for i = 1, #grp.evict do bNames[i] = byId[grp.evict[i]].name end
                local baseLabel = table.concat(bNames, "\227\128\129")
                local opts = {
                    { label = "\228\191\157\231\149\153\231\142\176\230\156\137\227\128\140" .. baseLabel .. "\227\128\141\239\188\136\233\187\152\232\174\164\239\188\137", enableIds = {}, replaceBaseIds = {} }
                }
                for i = 1, #subs do
                    local sNames = {}
                    for j = 1, #subs[i] do sNames[j] = byId[subs[i][j]].name end
                    table.insert(opts, {
                        label = "\230\141\162\231\148\168\230\150\176\230\168\161\231\187\132\227\128\140" .. table.concat(sNames, " + ") .. "\227\128\141",
                        enableIds = subs[i],
                        replaceBaseIds = grp.evict
                    })
                end
                table.insert(yellow, {
                    title = "\230\150\176\230\151\167\229\144\140\230\167\189\228\186\140\233\128\137\228\184\128\239\188\154" .. baseLabel,
                    reason = grp.reason,
                    selectedIdx = 1,
                    options = opts
                })
            end
        end

        local compAdj = {}
        for i = 1, #baseCompatible do compAdj[baseCompatible[i]] = {} end
        for i = 1, #baseCompatible do
            for j = i + 1, #baseCompatible do
                local u, v = baseCompatible[i], baseCompatible[j]
                if not pairCompatible(baseSet, u, v) then
                    compAdj[u][v] = true
                    compAdj[v][u] = true
                end
            end
        end

        local visited = {}
        local greenIds = {}
        for i = 1, #baseCompatible do
            local root = baseCompatible[i]
            if not visited[root] then
                local comp = {}
                local stack = { root }
                visited[root] = true
                while #stack > 0 do
                    local cur = table.remove(stack)
                    table.insert(comp, cur)
                    for nb, _ in pairs(compAdj[cur] or {}) do
                        if not visited[nb] then visited[nb] = true; table.insert(stack, nb) end
                    end
                end
                if #comp == 1 then
                    table.insert(greenIds, comp[1])
                else
                    local subs = findSubsets(comp, baseSet)
                    if #subs > 0 then
                        local opts = {}
                        for s = 1, #subs do
                            local sNames = {}
                            for j = 1, #subs[s] do sNames[j] = byId[subs[s][j]].name end
                            table.insert(opts, {
                                label = (s == 1 and "\230\142\168\232\141\144\239\188\154" or "\229\136\135\230\141\162\239\188\154") .. table.concat(sNames, " + "),
                                enableIds = subs[s],
                                replaceBaseIds = {}
                            })
                        end
                        table.insert(opts, { label = "\230\154\130\228\184\141\229\144\175\231\148\168\230\156\172\231\187\132", enableIds = {}, replaceBaseIds = {} })
                        table.insert(yellow, {
                            title = "\228\186\146\230\150\165\231\187\132\229\144\136\233\128\137\228\184\128\239\188\136\230\182\137\229\143\138 " .. tostring(#comp) .. " \233\161\185\239\188\137",
                            reason = "\229\183\178\232\135\170\229\138\168\233\162\132\233\128\137\230\156\128\229\164\167\229\133\188\229\174\185\231\187\132\229\144\136",
                            selectedIdx = 1,
                            options = opts
                        })
                    end
                end
            end
        end

        local function evaluate()
            local targetSet = {}
            for b, _ in pairs(baseSet) do targetSet[b] = true end
            local replacedCount = 0
            for i = 1, #yellow do
                local card = yellow[i]
                local opt = card.options[card.selectedIdx] or card.options[1]
                for _, rb in ipairs(opt.replaceBaseIds or {}) do
                    if targetSet[rb] then targetSet[rb] = nil; replacedCount = replacedCount + 1 end
                end
            end
            local function tryAdd(cid)
                local c = inspectClosure(cid)
                if not c.ok then return false end
                local nxt = {}
                for k, _ in pairs(targetSet) do nxt[k] = true end
                for k, _ in pairs(c.set) do nxt[k] = true end
                if isSetFeasible(nxt) then
                    targetSet = nxt
                    return true
                end
                return false
            end
            for i = 1, #greenIds do tryAdd(greenIds[i]) end
            for i = 1, #yellow do
                local card = yellow[i]
                local opt = card.options[card.selectedIdx] or card.options[1]
                for _, eid in ipairs(opt.enableIds or {}) do tryAdd(eid) end
            end
            local snappedBridges = {}
            for i = 1, #(hints.bridgePatches or {}) do
                local bp = hints.bridgePatches[i]
                local allPresent = true
                for j = 1, #bp.parents do
                    if not targetSet[bp.parents[j]] then allPresent = false; break end
                end
                if allPresent and (targetSet[bp.patchId] or tryAdd(bp.patchId)) then
                    table.insert(snappedBridges, bp.name)
                end
            end
            local arranged = S.arrange(rows, targetSet, hints.softOrderEdges)
            local ord = arranged.order or {}
            local added = 0
            for i = 1, #ord do
                if not baseSet[ord[i]] then added = added + 1 end
            end
            return {
                order = ord,
                addedCount = added,
                replacedBaseCount = replacedCount,
                snappedBridges = snappedBridges,
                autoOrderCount = arranged.appliedSoft or 0
            }
        end

        sp.attrs.base_count = #baseArr
        sp.attrs.green_count = #greenIds
        sp.attrs.yellow_count = #yellow
        sp.attrs.red_count = #red

        return {
            baseIds = baseArr,
            greenIds = greenIds,
            yellow = yellow,
            red = red,
            evaluate = evaluate
        }
    end)
end

return S
