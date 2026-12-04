-- PZPlannerCore/Telemetry.lua
-- Millisecond-precision end-to-end trace & span logger for in-game Lua operations,
-- Steam UGC queries, dictionary shard loads, and config/preset file reads & writes.

PZPlannerTelemetry = PZPlannerTelemetry or {}
local T = PZPlannerTelemetry

T.traces = T.traces or {}
T.maxTraces = 160
T._activeTrace = nil
T._activeSpan = nil
T._seq = 0
T.LOG_FILE = "pz-planner-ingame-telemetry.jsonl"
T.EXPORT_FILE = "pz-planner-diagnostics-export.json"

local function nowMs()
    if getTimestampMs then
        return getTimestampMs()
    elseif getTimeInMillis then
        return getTimeInMillis()
    elseif os and os.clock then
        return math.floor(os.clock() * 1000)
    end
    return 0
end

local function newId(prefix)
    T._seq = T._seq + 1
    return string.format("%s-%x-%d", prefix, nowMs(), T._seq)
end

local function jsonEscape(s)
    s = tostring(s or "")
    s = string.gsub(s, "\\", "\\\\")
    s = string.gsub(s, "\"", "\\\"")
    s = string.gsub(s, "\r", "\\r")
    s = string.gsub(s, "\n", "\\n")
    s = string.gsub(s, "\t", "\\t")
    return s
end

local function encodeJson(val, depth)
    depth = depth or 0
    if depth > 6 then return "\"...\"" end
    local t = type(val)
    if val == nil then
        return "null"
    elseif t == "boolean" then
        return val and "true" or "false"
    elseif t == "number" then
        if val ~= val or val == math.huge or val == -math.huge then return "0" end
        return tostring(val)
    elseif t == "string" then
        return "\"" .. jsonEscape(val) .. "\""
    elseif t == "table" then
        local isArr = true
        local count = 0
        for k, _ in pairs(val) do
            count = count + 1
            if type(k) ~= "number" then
                isArr = false
                break
            end
        end
        if isArr and count == #val then
            local parts = {}
            for i = 1, #val do
                parts[i] = encodeJson(val[i], depth + 1)
            end
            return "[" .. table.concat(parts, ",") .. "]"
        else
            local parts = {}
            for k, v in pairs(val) do
                table.insert(parts, "\"" .. jsonEscape(k) .. "\":" .. encodeJson(v, depth + 1))
            end
            return "{" .. table.concat(parts, ",") .. "}"
        end
    end
    return "\"" .. jsonEscape(tostring(val)) .. "\""
end

T.encodeJson = encodeJson

local function appendJsonLine(obj)
    if not getFileWriter then return end
    local ok, writer = pcall(getFileWriter, T.LOG_FILE, true, true)
    if ok and writer then
        pcall(function()
            writer:write(encodeJson(obj) .. "\n")
            writer:close()
        end)
    end
end

function T.span(category, name, target, reason, attrs, fn)
    local isRoot = (T._activeTrace == nil)
    local tr = T._activeTrace
    local prevSpan = T._activeSpan

    if isRoot then
        tr = {
            traceId = newId("tr"),
            rootName = name,
            category = category,
            startedMs = nowMs(),
            status = "ok",
            errorMessage = "",
            spans = {},
            spanSeq = 0
        }
        T._activeTrace = tr
    end

    tr.spanSeq = tr.spanSeq + 1
    local sp = {
        spanId = newId("sp"),
        parentSpanId = prevSpan and prevSpan.spanId or "",
        seq = tr.spanSeq,
        category = category or "op",
        name = name or "step",
        target = tostring(target or ""),
        reason = tostring(reason or ""),
        startedMs = nowMs(),
        durationMs = 0,
        status = "ok",
        errorMessage = "",
        attrs = attrs or {}
    }
    T._activeSpan = sp

    local results = { pcall(fn, sp) }
    local ok = results[1]
    sp.durationMs = math.max(0, nowMs() - sp.startedMs)

    if not ok then
        local errStr = tostring(results[2] or "unknown error")
        sp.status = "error"
        sp.errorMessage = errStr
        tr.status = "error"
        tr.errorMessage = errStr
    elseif sp.status == "error" and tr.status == "ok" then
        tr.status = "warn"
        tr.errorMessage = sp.errorMessage
    end

    table.insert(tr.spans, sp)
    T._activeSpan = prevSpan

    if isRoot then
        T._activeTrace = nil
        tr.durationMs = math.max(0, nowMs() - tr.startedMs)
        tr.spanCount = #tr.spans
        local slowest = tr.spans[1]
        for i = 2, #tr.spans do
            if tr.spans[i].durationMs > slowest.durationMs then
                slowest = tr.spans[i]
            end
        end
        tr.slowestSpan = slowest and (slowest.category .. ":" .. slowest.name) or ""
        tr.slowestMs = slowest and slowest.durationMs or 0

        table.insert(T.traces, tr)
        while #T.traces > T.maxTraces do
            table.remove(T.traces, 1)
        end
        appendJsonLine(tr)
    end

    if not ok then
        error(results[2])
    end
    return results[2], results[3], results[4]
end

-- Record async callbacks (such as Steam UGC querySteamWorkshopItemDetails)
function T.recordAsyncEvent(category, name, target, durationMs, status, reason, attrs, errMsg)
    local tr = {
        traceId = newId("tr-async"),
        rootName = name,
        category = category,
        startedMs = math.max(0, nowMs() - (durationMs or 0)),
        durationMs = durationMs or 0,
        status = status or "ok",
        errorMessage = errMsg or "",
        spanCount = 1,
        slowestSpan = category .. ":" .. name,
        slowestMs = durationMs or 0,
        spans = {
            {
                spanId = newId("sp"),
                parentSpanId = "",
                seq = 1,
                category = category,
                name = name,
                target = tostring(target or ""),
                reason = tostring(reason or ""),
                durationMs = durationMs or 0,
                status = status or "ok",
                errorMessage = errMsg or "",
                attrs = attrs or {}
            }
        }
    }
    table.insert(T.traces, tr)
    while #T.traces > T.maxTraces do
        table.remove(T.traces, 1)
    end
    appendJsonLine(tr)
    return tr
end

function T.getSummary()
    local byCat = {}
    local order = {}
    for _, tr in ipairs(T.traces) do
        for _, sp in ipairs(tr.spans or {}) do
            local c = sp.category
            if not byCat[c] then
                byCat[c] = { category = c, count = 0, errors = 0, totalMs = 0, maxMs = 0 }
                table.insert(order, byCat[c])
            end
            local b = byCat[c]
            b.count = b.count + 1
            if sp.status == "error" then b.errors = b.errors + 1 end
            b.totalMs = b.totalMs + (sp.durationMs or 0)
            if (sp.durationMs or 0) > b.maxMs then b.maxMs = sp.durationMs or 0 end
        end
    end
    for _, b in ipairs(order) do
        b.avgMs = b.count > 0 and math.floor((b.totalMs / b.count) * 10 + 0.5) / 10 or 0
    end
    table.sort(order, function(a, b) return a.totalMs > b.totalMs end)
    return order
end

function T.exportReport()
    local ver = getCore and getCore():getVersion() or "unknown"
    local bundle = {
        format = "pz-ingame-diagnostics-1",
        exportedMs = nowMs(),
        gameVersion = tostring(ver),
        steamOverlay = isSteamOverlayEnabled and isSteamOverlayEnabled() or false,
        categorySummary = T.getSummary(),
        recentTraces = T.traces
    }
    if not getFileWriter then return false, "" end
    local t0 = nowMs()
    local ok, writer = pcall(getFileWriter, T.EXPORT_FILE, true, false)
    if ok and writer then
        local raw = encodeJson(bundle)
        writer:write(raw)
        writer:close()
        T.recordAsyncEvent("db.export", "export_diagnostics_json", T.EXPORT_FILE, nowMs() - t0, "ok", "\229\175\188\229\135\186\229\133\168\233\147\190\232\183\175\232\175\138\230\150\173\230\138\165\229\145\138\232\135\179 Zomboid/Lua", { bytes = #raw }, "")
        return true, "Zomboid/Lua/" .. T.EXPORT_FILE
    end
    return false, ""
end

return T
