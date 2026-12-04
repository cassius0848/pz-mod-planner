-- PZPlannerUI.lua
-- Single-Package All-in-One Mod Manager (B42 & B41 ISUI)
-- Combines DMM-style tactile UX (seamless ModSelector takeover across Main Menu / New Game / Load Save,
-- poster thumbnails, favorites, reusable Mod Groups, smooth mouse drag-and-drop load ordering,
-- and live 3-column bidirectional dependency inspector) with algorithmic DAG sorting,
-- Protected-Base 3-Bucket Bulk Triage, and Real-Time Steam UGC prerequisite lookup & live Workshop search.

require "ISUI/ISPanel"
require "ISUI/ISButton"
require "ISUI/ISComboBox"
require "ISUI/ISTextEntryBox"
require "ISUI/ISScrollingListBox"
require "ISUI/ISModalDialog"
require "OptionScreens/MainScreen"
require "OptionScreens/ModSelector/ModSelector"

local Telemetry  = require "PZPlanner/Telemetry"
local Categories = require "PZPlanner/Categories"
local Solver     = require "PZPlanner/Solver"
local SteamLive  = require "PZPlanner/SteamLive"

local CONFIG_FILE  = "pz-planner-presets.cfg"
local SNAPSHOT_KEY = "__last_rollback__"
local FAV_KEY      = "__favorites__"
local GROUP_PREFIX = "@group:"
local SELF_MOD_ID  = "PZPlannerMenu"

local function measureX(font, text)
    if getTextManager then
        return getTextManager():MeasureStringX(font, tostring(text or ""))
    end
    return #(tostring(text or "")) * 8
end

local function trimStr(s)
    return string.gsub(tostring(s or ""), "^%s*(.-)%s*$", "%1")
end

local function truncateText(font, text, maxPx)
    local s = tostring(text or "")
    if maxPx <= 16 then return "" end
    if measureX(font, s) <= maxPx then return s end
    local len = #s
    while len > 2 and measureX(font, string.sub(s, 1, len) .. "...") > maxPx do
        len = len - 1
    end
    return string.sub(s, 1, math.max(1, len)) .. "..."
end

local function wrapLines(font, text, maxPx, maxLines)
    local clean = string.gsub(tostring(text or ""), "\r\n", "\n")
    clean = string.gsub(clean, "<[^>]+>", " ")
    local lines = {}
    for para in string.gmatch(clean .. "\n", "(.-)\n") do
        local p = trimStr(para)
        if p ~= "" then
            local cur = ""
            for i = 1, #p do
                local ch = string.sub(p, i, i)
                if measureX(font, cur .. ch) > maxPx and cur ~= "" then
                    table.insert(lines, cur)
                    if #lines >= maxLines then
                        lines[#lines] = truncateText(font, lines[#lines] .. "...", maxPx)
                        return lines
                    end
                    cur = ch
                else
                    cur = cur .. ch
                end
            end
            if cur ~= "" then
                table.insert(lines, cur)
                if #lines >= maxLines then return lines end
            end
        end
    end
    return lines
end

local function isExternalBridgeAlive()
    if not getFileReader or not getTimestamp then return false end
    local ok, reader = pcall(getFileReader, "pz-planner-ready.txt", false)
    if not ok or not reader then return false end
    local line = reader:readLine()
    reader:close()
    local ping = tonumber(line)
    return ping ~= nil and math.abs(getTimestamp() - ping) < 15
end

local function openExternalBridge()
    return Telemetry.span("ipc.bridge", "open_external_isolation_app", "pz-planner-open.txt", "唤醒桌面只读隔离舱", {}, function(sp)
        if not getFileWriter then sp.status = "error"; return false end
        local writer = getFileWriter("pz-planner-open.txt", true, false)
        if writer then writer:write("open"); writer:close(); return true end
        sp.status = "error"
        return false
    end)
end

-- Persist Presets (full loadouts), Reusable Mod Groups (@group:Name), Favorites & Rollback Snapshot
local function loadSavedStore()
    return Telemetry.span("db.preset_read", "read_planner_store", CONFIG_FILE, "读取流派预设、模组分组包、收藏夹与回退快照", {}, function(sp)
        local store = {
            presets = {},
            presetOrder = {},
            groups = {},
            groupOrder = {},
            favs = {},
            rollback = nil
        }
        if not getFileReader then return store end
        local ok, reader = pcall(getFileReader, CONFIG_FILE, true)
        if not ok or not reader then return store end
        local line = reader:readLine()
        while line ~= nil do
            local sep = string.find(line, ":", 1, true)
            if sep and sep > 1 then
                local rawKey = trimStr(string.sub(line, 1, sep - 1))
                local body = string.sub(line, sep + 1)
                local ids = {}
                for tok in string.gmatch(body, "[^;]+") do
                    local cid = trimStr(tok)
                    if cid ~= "" then table.insert(ids, cid) end
                end
                if rawKey == SNAPSHOT_KEY then
                    store.rollback = ids
                elseif rawKey == FAV_KEY then
                    for i = 1, #ids do store.favs[ids[i]] = true end
                elseif string.sub(rawKey, 1, #GROUP_PREFIX) == GROUP_PREFIX then
                    local gName = trimStr(string.sub(rawKey, #GROUP_PREFIX + 1))
                    if gName ~= "" then
                        store.groups[gName] = ids
                        table.insert(store.groupOrder, gName)
                    end
                elseif rawKey ~= "" then
                    store.presets[rawKey] = ids
                    table.insert(store.presetOrder, rawKey)
                end
            end
            line = reader:readLine()
        end
        reader:close()
        sp.attrs.presets = #store.presetOrder
        sp.attrs.groups = #store.groupOrder
        return store
    end)
end

local function saveSavedStore(store)
    return Telemetry.span("db.preset_write", "write_planner_store", CONFIG_FILE, "保存流派预设、模组分组包、收藏夹与回退快照", {}, function(sp)
        if not getFileWriter then sp.status = "error"; return false end
        local ok, writer = pcall(getFileWriter, CONFIG_FILE, true, false)
        if not ok or not writer then sp.status = "error"; return false end
        local linesWritten = 0
        if store.rollback and #store.rollback > 0 then
            writer:write(SNAPSHOT_KEY .. ":" .. table.concat(store.rollback, ";") .. "\n")
            linesWritten = linesWritten + 1
        end
        local favArr = {}
        for mid, v in pairs(store.favs or {}) do
            if v then table.insert(favArr, mid) end
        end
        table.sort(favArr)
        if #favArr > 0 then
            writer:write(FAV_KEY .. ":" .. table.concat(favArr, ";") .. "\n")
            linesWritten = linesWritten + 1
        end
        for i = 1, #(store.groupOrder or {}) do
            local gName = store.groupOrder[i]
            local gIds = store.groups[gName]
            if gName and gIds then
                writer:write(GROUP_PREFIX .. gName .. ":" .. table.concat(gIds, ";") .. "\n")
                linesWritten = linesWritten + 1
            end
        end
        for i = 1, #(store.presetOrder or {}) do
            local pName = store.presetOrder[i]
            local pIds = store.presets[pName]
            if pName and pIds then
                writer:write(pName .. ":" .. table.concat(pIds, ";") .. "\n")
                linesWritten = linesWritten + 1
            end
        end
        writer:close()
        sp.attrs.lines = linesWritten
        return true
    end)
end

-- ============================================================================
-- Reusable Name Input Modal (Save Preset OR Save Reusable Mod Group)
-- ============================================================================
local NameInputModal = ISPanel:derive("PZPlannerNameModal")

function NameInputModal:new(titleText, hintText, defaultVal, onConfirmFn)
    local w, h = 430, 168
    local sw, sh = getCore():getScreenWidth(), getCore():getScreenHeight()
    local o = ISPanel:new((sw - w) / 2, (sh - h) / 2, w, h)
    setmetatable(o, self)
    self.__index = self
    o.titleText = titleText
    o.hintText = hintText
    o.defaultVal = defaultVal or ""
    o.onConfirmFn = onConfirmFn
    o.backgroundColor = { r = 0.08, g = 0.10, b = 0.14, a = 0.98 }
    o.borderColor = { r = 0.30, g = 0.52, b = 0.86, a = 0.92 }
    o.moveWithMouse = true
    return o
end

function NameInputModal:createChildren()
    ISPanel.createChildren(self)
    self.entry = ISTextEntryBox:new(self.defaultVal, 20, 68, self.width - 40, 28)
    self.entry:initialise()
    self.entry:instantiate()
    self.entry.onCommandEntered = function() self:onConfirm() end
    self:addChild(self.entry)

    local btnOk = ISButton:new(self.width - 196, self.height - 44, 86, 28, "确认保存", self, NameInputModal.onConfirm)
    btnOk:initialise()
    btnOk.backgroundColor = { r = 0.14, g = 0.48, b = 0.30, a = 0.96 }
    btnOk.borderColor = { r = 0.28, g = 0.80, b = 0.52, a = 0.96 }
    self:addChild(btnOk)

    local btnCancel = ISButton:new(self.width - 100, self.height - 44, 80, 28, "取消", self, NameInputModal.onCancel)
    btnCancel:initialise()
    self:addChild(btnCancel)
end

function NameInputModal:prerender()
    ISPanel.prerender(self)
    self:drawText(self.titleText, 20, 16, 0.95, 0.97, 1.0, 1.0, UIFont.Medium)
    self:drawText(truncateText(UIFont.Small, self.hintText, self.width - 40), 20, 44, 0.62, 0.72, 0.84, 1.0, UIFont.Small)
end

function NameInputModal:onConfirm()
    local clean = string.gsub(trimStr(self.entry:getText()), "[:;\r\n@]", "_")
    if clean ~= "" and clean ~= SNAPSHOT_KEY and clean ~= FAV_KEY and self.onConfirmFn then
        self.onConfirmFn(clean)
    end
    self:removeFromUIManager()
end

function NameInputModal:onCancel()
    self:removeFromUIManager()
end

-- ============================================================================
-- Two-Choice Conflict Swap Modal
-- ============================================================================
local SwapConfirmModal = ISPanel:derive("PZPlannerSwapConfirm")

function SwapConfirmModal:new(parentUI, addIds, removeIds, titleText, detailText)
    local w, h = 480, 176
    local sw, sh = getCore():getScreenWidth(), getCore():getScreenHeight()
    local o = ISPanel:new((sw - w) / 2, (sh - h) / 2, w, h)
    setmetatable(o, self)
    self.__index = self
    o.parentUI = parentUI
    o.addIds = addIds
    o.removeIds = removeIds
    o.titleText = titleText
    o.detailText = detailText
    o.backgroundColor = { r = 0.10, g = 0.11, b = 0.15, a = 0.98 }
    o.borderColor = { r = 0.88, g = 0.60, b = 0.18, a = 0.94 }
    o.moveWithMouse = true
    return o
end

function SwapConfirmModal:createChildren()
    ISPanel.createChildren(self)
    local btnSwap = ISButton:new(self.width - 252, self.height - 46, 144, 30, "停用冲突项并启用", self, SwapConfirmModal.onSwap)
    btnSwap:initialise()
    btnSwap.backgroundColor = { r = 0.56, g = 0.38, b = 0.10, a = 0.95 }
    btnSwap.borderColor = { r = 0.90, g = 0.65, b = 0.22, a = 0.95 }
    self:addChild(btnSwap)

    local btnKeep = ISButton:new(self.width - 98, self.height - 46, 78, 30, "保留现状", self, SwapConfirmModal.onCancel)
    btnKeep:initialise()
    self:addChild(btnKeep)
end

function SwapConfirmModal:prerender()
    ISPanel.prerender(self)
    self:drawText(truncateText(UIFont.Medium, self.titleText, self.width - 36), 18, 18, 0.98, 0.82, 0.36, 1.0, UIFont.Medium)
    self:drawText(truncateText(UIFont.Small, self.detailText, self.width - 36), 18, 56, 0.88, 0.90, 0.94, 1.0, UIFont.Small)
    self:drawText("点击「停用冲突项并启用」将自动替换并重排加载顺序。", 18, 84, 0.64, 0.70, 0.78, 1.0, UIFont.Small)
end

function SwapConfirmModal:onSwap()
    self.parentUI:executeSwap(self.addIds, self.removeIds)
    self:removeFromUIManager()
end

function SwapConfirmModal:onCancel()
    self:removeFromUIManager()
end

-- ============================================================================
-- Main DMM-Style 3-Column Mod Manager Workbench
-- ============================================================================
PZPlannerPanel = ISPanel:derive("PZPlannerPanel")
PZPlannerPanel.instance = nil
PZPlannerPanel.bypassHookOnce = false

function PZPlannerPanel:new(contextSpec)
    local sw, sh = getCore():getScreenWidth(), getCore():getScreenHeight()
    local padX = math.max(16, math.floor(sw * 0.02))
    local padY = math.max(14, math.floor(sh * 0.025))
    local w = math.min(1680, sw - padX * 2)
    local h = math.min(980, sh - padY * 2)
    local o = ISPanel:new(math.floor((sw - w) / 2), math.floor((sh - h) / 2), w, h)
    setmetatable(o, self)
    self.__index = self
    o.contextSpec = contextSpec or { mode = "default" }
    o.backgroundColor = { r = 0.06, g = 0.08, b = 0.11, a = 0.97 }
    o.borderColor = { r = 0.22, g = 0.30, b = 0.44, a = 0.94 }
    o.rows = {}
    o.byId = {}
    o.installedWorkshopIds = {}
    o.selectedSet = {}
    o.activeQueue = {}
    o.orderViolations = {}
    o.cycleTrail = nil
    o.hints = { bridgePatches = {}, softOrderEdges = {}, inferredClashes = {} }
    o.missingMap = {}
    o.activeMissingParents = {}
    o.store = { presets = {}, presetOrder = {}, groups = {}, groupOrder = {}, favs = {}, rollback = nil }
    o.texCache = {}
    o.inspectedModId = nil
    o.inspectedLiveChildren = {}
    o.inspectedLiveLoading = false
    o.dragState = nil -- { modId, fromIdx, currentIdx, startY }
    o.viewMode = "main" -- "main" | "triage" | "missing" | "diag"
    o.triageState = nil
    o.triageEval = nil
    o.liveMissingItems = {}
    o.liveMissingQuerying = false
    o.statusToast = ""
    o.statusToastColor = { r = 0.42, g = 0.90, b = 0.60 }
    return o
end

function PZPlannerPanel:getCachedTexture(path)
    if not path or path == "" then return nil end
    local cached = self.texCache[path]
    if cached ~= nil then return cached or nil end
    local ok, tex = pcall(getTexture, path)
    if ok and tex then
        self.texCache[path] = tex
        return tex
    end
    self.texCache[path] = false
    return nil
end

function PZPlannerPanel:setToast(msg, isWarn)
    self.statusToast = tostring(msg or "")
    if isWarn then
        self.statusToastColor = { r = 0.98, g = 0.72, b = 0.26 }
    else
        self.statusToastColor = { r = 0.44, g = 0.92, b = 0.62 }
    end
end

function PZPlannerPanel:resolveActiveModsTarget()
    local ctx = self.contextSpec or {}
    if ctx.mode == "serversettings" then
        return ActiveMods.getById("serversettings"), "服务器配置"
    elseif ctx.mode == "savefile" and ctx.saveFolder then
        return ActiveMods.getById("currentGame"), "存档: " .. tostring(ctx.saveFolder)
    elseif ctx.mode == "newgame" then
        return ActiveMods.getById("currentGame"), "新建游戏"
    end
    return ActiveMods.getById("default"), "全局默认"
end

function PZPlannerPanel:createChildren()
    ISPanel.createChildren(self)

    local topY = 11
    local btnH = 28
    local rightX = self.width - 12

    -- [返回]
    rightX = rightX - 64
    self.btnClose = ISButton:new(rightX, topY, 64, btnH, "返回", self, PZPlannerPanel.onCancelClose)
    self.btnClose:initialise()
    self:addChild(self.btnClose)

    -- [✓ 应用生效]
    rightX = rightX - 6 - 110
    self.btnApply = ISButton:new(rightX, topY, 110, btnH, "✓ 应用生效", self, PZPlannerPanel.onApplyChanges)
    self.btnApply:initialise()
    self.btnApply.backgroundColor = { r = 0.12, g = 0.50, b = 0.30, a = 0.96 }
    self.btnApply.borderColor = { r = 0.28, g = 0.84, b = 0.54, a = 0.98 }
    self:addChild(self.btnApply)

    -- [原版界面] (allows jumping to vanilla ModSelector / MapOrderUI anytime)
    rightX = rightX - 6 - 76
    self.btnVanilla = ISButton:new(rightX, topY, 76, btnH, "原版界面", self, PZPlannerPanel.onSwitchToVanilla)
    self.btnVanilla:initialise()
    self:addChild(self.btnVanilla)

    -- [诊断]
    rightX = rightX - 6 - 58
    self.btnDiag = ISButton:new(rightX, topY, 58, btnH, "诊断", self, PZPlannerPanel.onToggleDiag)
    self.btnDiag:initialise()
    self:addChild(self.btnDiag)

    -- [查缺前置] (Real-Time Steam UGC Prerequisite Resolver)
    rightX = rightX - 6 - 94
    self.btnMissing = ISButton:new(rightX, topY, 94, btnH, "查缺前置", self, PZPlannerPanel.onOpenLiveMissingView)
    self.btnMissing:initialise()
    self:addChild(self.btnMissing)

    -- [批量试拼] (Protected-Base 3-Bucket Bulk Triage)
    rightX = rightX - 6 - 88
    self.btnTriage = ISButton:new(rightX, topY, 88, btnH, "批量试拼", self, PZPlannerPanel.onRunBulkTriage)
    self.btnTriage:initialise()
    self.btnTriage.backgroundColor = { r = 0.14, g = 0.28, b = 0.48, a = 0.95 }
    self.btnTriage.borderColor = { r = 0.32, g = 0.56, b = 0.90, a = 0.95 }
    self:addChild(self.btnTriage)

    -- Real-Time Steam Workshop Live Search Bar in Top Bar!
    rightX = rightX - 8 - 68
    self.btnWsSearch = ISButton:new(rightX, topY, 68, btnH, "搜工坊", self, PZPlannerPanel.onLiveWorkshopSearch)
    self.btnWsSearch:initialise()
    self.btnWsSearch.backgroundColor = { r = 0.12, g = 0.34, b = 0.52, a = 0.95 }
    self.btnWsSearch.borderColor = { r = 0.28, g = 0.66, b = 0.96, a = 0.95 }
    self:addChild(self.btnWsSearch)

    local wsEntryW = math.min(200, math.max(120, rightX - 580))
    rightX = rightX - 4 - wsEntryW
    self.wsSearchEntry = ISTextEntryBox:new("", rightX, topY, wsEntryW, btnH)
    self.wsSearchEntry:initialise()
    self.wsSearchEntry:instantiate()
    if self.wsSearchEntry.javaObject and self.wsSearchEntry.javaObject.setPlaceholderText then
        self.wsSearchEntry.javaObject:setPlaceholderText("实时搜创意工坊新Mod...")
    end
    self.wsSearchEntry.target = self
    self.wsSearchEntry.onCommandEntered = function(box) box.target:onLiveWorkshopSearch() end
    self:addChild(self.wsSearchEntry)

    -- Left-Center Preset & Mod Group Switcher
    local px = 196
    self.presetCombo = ISComboBox:new(px, topY, 168, btnH, self, PZPlannerPanel.onPresetOrGroupSelected)
    self.presetCombo:initialise()
    self:addChild(self.presetCombo)

    self.btnSavePreset = ISButton:new(px + 172, topY, 66, btnH, "存流派", self, PZPlannerPanel.onPromptSavePreset)
    self.btnSavePreset:initialise()
    self:addChild(self.btnSavePreset)

    self.btnSaveGroup = ISButton:new(px + 242, topY, 76, btnH, "存分组包", self, PZPlannerPanel.onPromptSaveGroup)
    self.btnSaveGroup:initialise()
    self:addChild(self.btnSaveGroup)

    self.btnRollback = ISButton:new(px + 322, topY, 58, btnH, "回退", self, PZPlannerPanel.onRollbackSnapshot)
    self.btnRollback:initialise()
    self:addChild(self.btnRollback)

    -- ========================================================================
    -- 3-Column DMM Layout Geometry
    -- Col 1: Visual Catalog (39%) | Col 2: Drag-and-Drop Queue (30%) | Col 3: Inspector (31%)
    -- ========================================================================
    local bodyTop = 52
    local bodyH = self.height - bodyTop - 32
    local innerW = self.width - 24
    local gap = 8

    local col1W = math.floor((innerW - gap * 2) * 0.39)
    local col2W = math.floor((innerW - gap * 2) * 0.30)
    local col3W = innerW - gap * 2 - col1W - col2W

    self.col1X, self.col1W = 12, col1W
    self.col2X, self.col2W = 12 + col1W + gap, col2W
    self.col3X, self.col3W = self.col2X + col2W + gap, col3W
    self.bodyTop, self.bodyH = bodyTop, bodyH

    local filterY = bodyTop + 6
    local listY = filterY + 32
    local listH = bodyH - 38

    -- Column 1 Controls: Local Search + Category/Group Filter + State Filter
    local catW = 132
    local stW = 104
    local sW = math.max(90, col1W - catW - stW - 12)

    self.searchEntry = ISTextEntryBox:new("", self.col1X, filterY, sW, 26)
    self.searchEntry:initialise()
    self.searchEntry:instantiate()
    if self.searchEntry.setClearButton then self.searchEntry:setClearButton(true) end
    if self.searchEntry.javaObject and self.searchEntry.javaObject.setPlaceholderText then
        self.searchEntry.javaObject:setPlaceholderText("筛选本地名称 / ID...")
    end
    self.searchEntry.target = self
    self.searchEntry.onTextChangeFunction = PZPlannerPanel.onFilterChanged
    self:addChild(self.searchEntry)

    self.catCombo = ISComboBox:new(self.col1X + sW + 6, filterY, catW, 26, self, PZPlannerPanel.onFilterChanged)
    self.catCombo:initialise()
    self:addChild(self.catCombo)

    self.stateCombo = ISComboBox:new(self.col1X + sW + 6 + catW + 6, filterY, stW, 26, self, PZPlannerPanel.onFilterChanged)
    self.stateCombo:initialise()
    self.stateCombo:addOptionWithData("全部模组", "all")
    self.stateCombo:addOptionWithData("✓ 已启用", "on")
    self.stateCombo:addOptionWithData("○ 未启用", "off")
    self.stateCombo:addOptionWithData("★ 收藏夹", "fav")
    self.stateCombo:addOptionWithData("! 缺前置", "warn")
    self:addChild(self.stateCombo)

    self.catalogList = ISScrollingListBox:new(self.col1X, listY, col1W, listH)
    self.catalogList:initialise()
    self.catalogList:instantiate()
    self.catalogList.itemheight = 48
    self.catalogList.font = UIFont.Small
    self.catalogList.backgroundColor = { r = 0.08, g = 0.10, b = 0.14, a = 0.94 }
    self.catalogList.borderColor = { r = 0.18, g = 0.25, b = 0.36, a = 0.92 }
    self.catalogList.doDrawItem = PZPlannerPanel.drawCatalogItem
    self.catalogList.onMouseDown = PZPlannerPanel.onCatalogMouseDown
    self.catalogList.onMouseDoubleClick = PZPlannerPanel.onCatalogDoubleClick
    self.catalogList.parentUI = self
    self:addChild(self.catalogList)

    -- Column 2 Controls: Drag-and-Drop Load Order Queue
    self.btnAutoSort = ISButton:new(self.col2X + col2W - 142, filterY, 74, 26, "智能排好", self, PZPlannerPanel.onAutoSortOrder)
    self.btnAutoSort:initialise()
    self.btnAutoSort.backgroundColor = { r = 0.12, g = 0.32, b = 0.24, a = 0.94 }
    self.btnAutoSort.borderColor = { r = 0.26, g = 0.72, b = 0.50, a = 0.92 }
    self:addChild(self.btnAutoSort)

    self.btnClearMods = ISButton:new(self.col2X + col2W - 62, filterY, 62, 26, "全清空", self, PZPlannerPanel.onKeepSuiteOnly)
    self.btnClearMods:initialise()
    self:addChild(self.btnClearMods)

    self.orderList = ISScrollingListBox:new(self.col2X, listY, col2W, listH)
    self.orderList:initialise()
    self.orderList:instantiate()
    self.orderList.itemheight = 38
    self.orderList.font = UIFont.Small
    self.orderList.backgroundColor = { r = 0.08, g = 0.10, b = 0.14, a = 0.94 }
    self.orderList.borderColor = { r = 0.18, g = 0.25, b = 0.36, a = 0.92 }
    self.orderList.doDrawItem = PZPlannerPanel.drawOrderItem
    self.orderList.onMouseDown = PZPlannerPanel.onOrderMouseDown
    self.orderList.onMouseMove = PZPlannerPanel.onOrderMouseMove
    self.orderList.onMouseUp = PZPlannerPanel.onOrderMouseUp
    self.orderList.onMouseUpOutside = PZPlannerPanel.onOrderMouseUp
    self.orderList.parentUI = self
    self:addChild(self.orderList)

    -- Column 3 Controls: DMM Inspector Card + Interactive Dependency & Live Steam List
    self.btnInspToggle = ISButton:new(self.col3X + col3W - 166, filterY, 82, 26, "启用/停用", self, PZPlannerPanel.onInspectorToggleMod)
    self.btnInspToggle:initialise()
    self:addChild(self.btnInspToggle)

    self.btnInspWorkshop = ISButton:new(self.col3X + col3W - 78, filterY, 78, 26, "打开工坊", self, PZPlannerPanel.onInspectorOpenWorkshop)
    self.btnInspWorkshop:initialise()
    self:addChild(self.btnInspWorkshop)

    local inspCardH = 192
    self.inspCardY = listY
    self.inspCardH = inspCardH

    self.inspectorList = ISScrollingListBox:new(self.col3X, listY + inspCardH + 6, col3W, listH - inspCardH - 6)
    self.inspectorList:initialise()
    self.inspectorList:instantiate()
    self.inspectorList.itemheight = 34
    self.inspectorList.font = UIFont.Small
    self.inspectorList.backgroundColor = { r = 0.08, g = 0.10, b = 0.14, a = 0.94 }
    self.inspectorList.borderColor = { r = 0.18, g = 0.25, b = 0.36, a = 0.92 }
    self.inspectorList.doDrawItem = PZPlannerPanel.drawInspectorRelItem
    self.inspectorList.onMouseDown = PZPlannerPanel.onInspectorRelClick
    self.inspectorList.parentUI = self
    self:addChild(self.inspectorList)

    -- Full-Width Overlay Sub-View (for Bulk Triage / Live Missing Deps / Diagnostics)
    self.subActionPrimary = ISButton:new(self.width - 246, filterY, 146, 26, "✓ 一键并入选中方案", self, PZPlannerPanel.onSubPrimaryAction)
    self.subActionPrimary:initialise()
    self.subActionPrimary.backgroundColor = { r = 0.12, g = 0.48, b = 0.30, a = 0.96 }
    self.subActionPrimary.borderColor = { r = 0.26, g = 0.82, b = 0.52, a = 0.98 }
    self.subActionPrimary:setVisible(false)
    self:addChild(self.subActionPrimary)

    self.subActionBack = ISButton:new(self.width - 92, filterY, 80, 26, "返回三栏", self, PZPlannerPanel.onBackToMain)
    self.subActionBack:initialise()
    self.subActionBack:setVisible(false)
    self:addChild(self.subActionBack)

    self.subList = ISScrollingListBox:new(12, listY, self.width - 24, listH)
    self.subList:initialise()
    self.subList:instantiate()
    self.subList.itemheight = 46
    self.subList.font = UIFont.Small
    self.subList.backgroundColor = { r = 0.07, g = 0.09, b = 0.13, a = 0.97 }
    self.subList.borderColor = { r = 0.22, g = 0.30, b = 0.44, a = 0.94 }
    self.subList.doDrawItem = PZPlannerPanel.drawSubItem
    self.subList.onMouseDown = PZPlannerPanel.onSubMouseDown
    self.subList.parentUI = self
    self.subList:setVisible(false)
    self:addChild(self.subList)

    self:reloadWorkspace(false)
end

function PZPlannerPanel:setViewMode(mode)
    self.viewMode = mode
    local isMain = (mode == "main")
    self.searchEntry:setVisible(isMain)
    self.catCombo:setVisible(isMain)
    self.stateCombo:setVisible(isMain)
    self.catalogList:setVisible(isMain)
    self.btnAutoSort:setVisible(isMain)
    self.btnClearMods:setVisible(isMain)
    self.orderList:setVisible(isMain)
    self.btnInspToggle:setVisible(isMain)
    self.btnInspWorkshop:setVisible(isMain)
    self.inspectorList:setVisible(isMain)

    self.subList:setVisible(not isMain)
    self.subActionBack:setVisible(not isMain)
    if mode == "triage" then
        self.subActionPrimary:setTitle("✓ 一键并入选中方案")
        self.subActionPrimary:setVisible(true)
    elseif mode == "missing" then
        self.subActionPrimary:setTitle("重新实时查询 Steam")
        self.subActionPrimary:setVisible(true)
    elseif mode == "diag" then
        self.subActionPrimary:setTitle("导出诊断 JSON")
        self.subActionPrimary:setVisible(true)
    else
        self.subActionPrimary:setVisible(false)
    end
end

function PZPlannerPanel:reloadWorkspace(preserveSelection)
    Telemetry.span("ui.open", "reload_dmm_workspace", self.contextSpec.mode or "default", "扫描本地模组目录、海报与预设分组", {}, function()
        local activeObj, _ = self:resolveActiveModsTarget()
        local prevSet = self.selectedSet
        local prevQueue = self.activeQueue

        self.rows, self.byId, self.activeQueue, self.installedWorkshopIds = Solver.scanCatalog(activeObj)
        self.hints = Solver.inferRelations(self.rows, self.byId)

        if preserveSelection then
            self.selectedSet = {}
            local keptQueue = {}
            for i = 1, #prevQueue do
                local mid = prevQueue[i]
                if prevSet[mid] and self.byId[mid] and self.byId[mid].available then
                    self.selectedSet[mid] = true
                    table.insert(keptQueue, mid)
                end
            end
            self.activeQueue = keptQueue
        else
            self.selectedSet = {}
            local cleanQueue = {}
            for i = 1, #self.activeQueue do
                local mid = self.activeQueue[i]
                if self.byId[mid] and self.byId[mid].available and not self.selectedSet[mid] then
                    self.selectedSet[mid] = true
                    table.insert(cleanQueue, mid)
                end
            end
            if self.byId[SELF_MOD_ID] and self.byId[SELF_MOD_ID].available and not self.selectedSet[SELF_MOD_ID] then
                self.selectedSet[SELF_MOD_ID] = true
                table.insert(cleanQueue, SELF_MOD_ID)
            end
            self.activeQueue = cleanQueue
        end

        self.store = loadSavedStore()
        self:refreshTopCombos()
        self:recomputeDiagnosticsAndOrder(false)
        if not self.inspectedModId or not self.byId[self.inspectedModId] then
            self.inspectedModId = self.activeQueue[1] or (self.rows[1] and self.rows[1].id) or nil
        end
        self:refreshAllMainLists()
        self:inspectMod(self.inspectedModId)
    end)
end

function PZPlannerPanel:refreshTopCombos()
    -- 1. Preset & Mod Group Switcher
    self.presetCombo:clear()
    self.presetCombo.selected = 0
    self.presetCombo:addOptionWithData("流派预设 / 模组包...", "")
    for i = 1, #self.store.presetOrder do
        local pName = self.store.presetOrder[i]
        local cnt = self.store.presets[pName] and #self.store.presets[pName] or 0
        self.presetCombo:addOptionWithData("[流派] " .. pName .. " (" .. tostring(cnt) .. ")", "preset:" .. pName)
    end
    for i = 1, #self.store.groupOrder do
        local gName = self.store.groupOrder[i]
        local cnt = self.store.groups[gName] and #self.store.groups[gName] or 0
        local allOn = self:isGroupAllEnabled(gName)
        local mark = allOn and "✓ " or "+ "
        self.presetCombo:addOptionWithData("[分组包] " .. mark .. gName .. " (" .. tostring(cnt) .. ")", "group:" .. gName)
    end
    self.btnRollback:setEnable(self.store.rollback ~= nil and #self.store.rollback > 0)

    -- 2. Category + Group Filter Combo
    local prevCat = self.catCombo:getOptionData(self.catCombo.selected) or ""
    self.catCombo:clear()
    self.catCombo.selected = 0
    self.catCombo:addOptionWithData("全部分类 (9)", "")
    for i = 1, #Categories.LIST do
        local c = Categories.LIST[i]
        self.catCombo:addOptionWithData("[" .. c.short .. "] " .. c.label, c.id)
    end
    for i = 1, #self.store.groupOrder do
        local gName = self.store.groupOrder[i]
        self.catCombo:addOptionWithData("[分组] " .. gName, "grp:" .. gName)
    end
    self.catCombo:setSelectedData(prevCat)
    if self.catCombo.selected < 1 then self.catCombo.selected = 1 end
end

function PZPlannerPanel:isGroupAllEnabled(gName)
    local ids = self.store.groups[gName]
    if not ids or #ids == 0 then return false end
    local valid = 0
    for i = 1, #ids do
        local mid = ids[i]
        if self.byId[mid] and self.byId[mid].available then
            valid = valid + 1
            if not self.selectedSet[mid] then return false end
        end
    end
    return valid > 0
end

function PZPlannerPanel:recomputeDiagnosticsAndOrder(autoSolveOrder)
    -- 1. Missing prerequisites map
    self.missingMap = {}
    self.activeMissingParents = {}
    local seenMissing = {}
    local activeMissCount = 0

    for i = 1, #self.rows do
        local r = self.rows[i]
        local miss = {}
        for j = 1, #r.requires do
            local req = r.requires[j]
            if not self.byId[req] or not self.byId[req].available then
                table.insert(miss, req)
                if self.selectedSet[r.id] and not seenMissing[req] then
                    seenMissing[req] = true
                    activeMissCount = activeMissCount + 1
                end
            end
        end
        if #miss > 0 then
            self.missingMap[r.id] = miss
            if self.selectedSet[r.id] then
                table.insert(self.activeMissingParents, r)
            end
        end
    end

    -- 2. Sync activeQueue with selectedSet
    if autoSolveOrder then
        local rank = {}
        for i = 1, #self.activeQueue do rank[self.activeQueue[i]] = i end
        local rankedRows = {}
        for i = 1, #self.rows do rankedRows[i] = self.rows[i] end
        table.sort(rankedRows, function(a, b)
            local ra, rb = rank[a.id], rank[b.id]
            if ra and rb then return ra < rb end
            if ra then return true end
            if rb then return false end
            local ca = Categories.getMeta(a.category).order
            local cb = Categories.getMeta(b.category).order
            if ca ~= cb then return ca < cb end
            return string.lower(a.name) < string.lower(b.name)
        end)
        local solved = Solver.arrange(rankedRows, self.selectedSet, self.hints.softOrderEdges)
        if solved.order then
            self.activeQueue = solved.order
            self.cycleTrail = nil
        else
            self.cycleTrail = solved.cycle
        end
    else
        -- Keep exact user/drag order, appending any newly enabled mods & removing disabled ones
        local inQ = {}
        local nextQ = {}
        for i = 1, #self.activeQueue do
            local mid = self.activeQueue[i]
            if self.selectedSet[mid] and self.byId[mid] and not inQ[mid] then
                inQ[mid] = true
                table.insert(nextQ, mid)
            end
        end
        for i = 1, #self.rows do
            local mid = self.rows[i].id
            if self.selectedSet[mid] and not inQ[mid] then
                inQ[mid] = true
                table.insert(nextQ, mid)
            end
        end
        self.activeQueue = nextQ
        local chk = Solver.arrange(self.rows, self.selectedSet, nil)
        self.cycleTrail = chk.cycle
    end

    self.orderViolations = Solver.findOrderViolations(self.byId, self.activeQueue)
    self.violatingSet = {}
    for i = 1, #self.orderViolations do
        local v = self.orderViolations[i]
        self.violatingSet[v.earlier] = true
        self.violatingSet[v.later] = true
    end

    if activeMissCount > 0 then
        self.btnMissing:setTitle("缺前置 (" .. tostring(activeMissCount) .. ")")
        self.btnMissing.borderColor = { r = 0.96, g = 0.64, b = 0.18, a = 0.98 }
    else
        self.btnMissing:setTitle("查缺前置")
        self.btnMissing.borderColor = { r = 0.40, g = 0.46, b = 0.56, a = 0.75 }
    end
end

function PZPlannerPanel:refreshAllMainLists()
    -- 1. Left Visual Catalog
    local q = string.lower(trimStr(self.searchEntry:getText()))
    local catFilter = self.catCombo:getOptionData(self.catCombo.selected) or ""
    local stFilter = self.stateCombo:getOptionData(self.stateCombo.selected) or "all"

    local groupMemberSet = nil
    if string.sub(catFilter, 1, 4) == "grp:" then
        local gName = string.sub(catFilter, 5)
        groupMemberSet = {}
        for _, mid in ipairs(self.store.groups[gName] or {}) do
            groupMemberSet[mid] = true
        end
    end

    local prevCatScroll = self.catalogList:getYScroll()
    self.catalogList:clear()
    for i = 1, #self.rows do
        local r = self.rows[i]
        local isOn = self.selectedSet[r.id] == true
        local isFav = self.store.favs[r.id] == true
        local hasWarn = (not r.available) or (self.missingMap[r.id] ~= nil)
        local show = true

        if groupMemberSet then
            if not groupMemberSet[r.id] then show = false end
        elseif catFilter ~= "" and r.category ~= catFilter then
            show = false
        end

        if stFilter == "on" and not isOn then show = false end
        if stFilter == "off" and isOn then show = false end
        if stFilter == "fav" and not isFav then show = false end
        if stFilter == "warn" and not hasWarn then show = false end

        if show and q ~= "" then
            local hay = string.lower(r.name .. " " .. r.id .. " " .. r.workshopId)
            if not string.find(hay, q, 1, true) then show = false end
        end

        if show then
            self.catalogList:addItem(r.name, r)
        end
    end
    self.catalogList:setYScroll(prevCatScroll)

    -- 2. Middle Drag-and-Drop Queue
    local prevOrdScroll = self.orderList:getYScroll()
    self.orderList:clear()
    for idx = 1, #self.activeQueue do
        local mid = self.activeQueue[idx]
        local r = self.byId[mid]
        if r then
            self.orderList:addItem(r.name, { rank = idx, row = r })
        end
    end
    self.orderList:setYScroll(prevOrdScroll)
end

-- ============================================================================
-- Column 1: Visual Catalog with Poster Thumbnails, Favorites & Action Pill
-- ============================================================================
function PZPlannerPanel.drawCatalogItem(list, y, item, alt)
    local h = item.height or list.itemheight
    if (y + list:getYScroll() + h < 0) or (y + list:getYScroll() >= list.height) then
        return y + h
    end
    local ui = list.parentUI
    local r = item.item
    local w = list:getWidth() - (list:isVScrollBarVisible() and 13 or 0)
    local isOn = ui.selectedSet[r.id] == true
    local isFav = ui.store.favs[r.id] == true
    local isInspected = (ui.inspectedModId == r.id)
    local miss = ui.missingMap[r.id]

    if isInspected then
        list:drawRect(0, y, w, h - 1, 0.38, 0.16, 0.30, 0.52)
    elseif isOn then
        list:drawRect(0, y, w, h - 1, 0.20, 0.10, 0.34, 0.22)
    elseif list.mouseoverselected == item.index and list:isMouseOver() and not list:isMouseOverScrollBar() then
        list:drawRect(0, y, w, h - 1, 0.26, 0.16, 0.22, 0.32)
    elseif alt then
        list:drawRect(0, y, w, h - 1, 0.14, 0.10, 0.12, 0.17)
    end
    list:drawRectBorder(0, y, w, h, isInspected and 0.85 or 0.32, isInspected and 0.36 or 0.20, isInspected and 0.62 or 0.26, isInspected and 0.95 or 0.36)

    -- 1. Favorite Star [★ / ☆]
    if isFav then
        list:drawText("★", 8, y + 14, 1.0, 0.82, 0.24, 1.0, UIFont.Medium)
    else
        list:drawText("☆", 8, y + 14, 0.42, 0.48, 0.58, 0.85, UIFont.Medium)
    end

    -- 2. Poster / Icon Thumbnail (34x34) with Category Color Fallback
    local cat = Categories.getMeta(r.category)
    local thumbX, thumbY, thumbSz = 28, y + 7, 34
    list:drawRect(thumbX, thumbY, thumbSz, thumbSz, 0.32, cat.r, cat.g, cat.b)
    local tex = ui:getCachedTexture(r.icon ~= "" and r.icon or r.poster)
    if tex then
        list:drawTextureScaledAspect(tex, thumbX + 1, thumbY + 1, thumbSz - 2, thumbSz - 2, 1.0, 1.0, 1.0, 1.0)
    else
        list:drawText(cat.short, thumbX + 5, thumbY + 9, math.min(1, cat.r + 0.25), math.min(1, cat.g + 0.25), math.min(1, cat.b + 0.25), 1.0, UIFont.Small)
    end
    list:drawRectBorder(thumbX, thumbY, thumbSz, thumbSz, 0.80, cat.r, cat.g, cat.b)

    -- 3. Title & Dependency Status Subtitle
    local pillW = 84
    local textX = 70
    local textMaxW = w - textX - pillW - 16
    list:drawText(truncateText(UIFont.Small, r.name, textMaxW), textX, y + 6, 0.96, 0.98, 1.0, 1.0, UIFont.Small)

    local sub = "[" .. cat.short .. "] " .. r.id
    local sr, sg, sb = 0.56, 0.64, 0.74
    if not r.available then
        sub = "版本不符当前游戏"
        sr, sg, sb = 0.94, 0.40, 0.40
    elseif miss and #miss > 0 then
        sub = "缺前置: " .. table.concat(miss, ", ")
        sr, sg, sb = 0.98, 0.70, 0.24
    elseif #r.neededBy > 0 then
        sub = sub .. "  · 被 " .. tostring(#r.neededBy) .. " 项依赖"
    end
    list:drawText(truncateText(UIFont.Small, sub, textMaxW), textX, y + 25, sr, sg, sb, 1.0, UIFont.Small)

    -- 4. Right Action Pill
    local pillX = w - pillW - 8
    local pillY = y + 11
    local pillH = 26
    if not r.available then
        list:drawRect(pillX, pillY, pillW, pillH, 0.25, 0.55, 0.18, 0.18)
        list:drawRectBorder(pillX, pillY, pillW, pillH, 0.65, 0.80, 0.28, 0.28)
        list:drawText("不可用", pillX + 21, pillY + 5, 0.92, 0.48, 0.48, 1.0, UIFont.Small)
    elseif miss and #miss > 0 then
        list:drawRect(pillX, pillY, pillW, pillH, 0.36, 0.70, 0.44, 0.10)
        list:drawRectBorder(pillX, pillY, pillW, pillH, 0.92, 0.96, 0.68, 0.22)
        list:drawText("找前置", pillX + 21, pillY + 5, 1.0, 0.86, 0.38, 1.0, UIFont.Small)
    elseif isOn then
        list:drawRect(pillX, pillY, pillW, pillH, 0.42, 0.12, 0.52, 0.32)
        list:drawRectBorder(pillX, pillY, pillW, pillH, 0.92, 0.26, 0.84, 0.54)
        list:drawText("✓ 已开", pillX + 20, pillY + 5, 0.72, 1.0, 0.82, 1.0, UIFont.Small)
    else
        list:drawRect(pillX, pillY, pillW, pillH, 0.32, 0.16, 0.24, 0.38)
        list:drawRectBorder(pillX, pillY, pillW, pillH, 0.80, 0.36, 0.52, 0.76)
        list:drawText("+ 启用", pillX + 21, pillY + 5, 0.86, 0.92, 1.0, 1.0, UIFont.Small)
    end

    return y + h
end

function PZPlannerPanel.onCatalogMouseDown(list, x, y)
    if #list.items == 0 then return end
    local rowIdx = list:rowAt(x, y)
    if rowIdx < 1 or rowIdx > #list.items then return end
    list.selected = rowIdx
    local r = list.items[rowIdx].item
    local ui = list.parentUI
    local w = list:getWidth() - (list:isVScrollBarVisible() and 13 or 0)

    ui:inspectMod(r.id)

    if x < 26 then
        -- Toggle ★ Favorite
        ui.store.favs[r.id] = not ui.store.favs[r.id] or nil
        saveSavedStore(ui.store)
        ui:refreshAllMainLists()
    elseif x >= w - 96 then
        -- Click Right Action Pill
        ui:toggleCatalogMod(r)
    end
end

function PZPlannerPanel.onCatalogDoubleClick(list, x, y)
    if #list.items == 0 then return end
    local rowIdx = list:rowAt(x, y)
    if rowIdx < 1 or rowIdx > #list.items then return end
    local r = list.items[rowIdx].item
    list.parentUI:toggleCatalogMod(r)
end

-- ============================================================================
-- Column 2: Smooth Mouse Drag-and-Drop Load Order Queue
-- ============================================================================
function PZPlannerPanel.drawOrderItem(list, y, item, alt)
    local h = item.height or list.itemheight
    if (y + list:getYScroll() + h < 0) or (y + list:getYScroll() >= list.height) then
        return y + h
    end
    local ui = list.parentUI
    local payload = item.item
    local r = payload.row
    local rank = payload.rank
    local w = list:getWidth() - (list:isVScrollBarVisible() and 13 or 0)
    local isDragged = ui.dragState and (ui.dragState.modId == r.id)
    local hasOrderWarn = ui.violatingSet and ui.violatingSet[r.id]

    if isDragged then
        list:drawRect(0, y, w, h - 1, 0.45, 0.20, 0.38, 0.68)
    elseif ui.inspectedModId == r.id then
        list:drawRect(0, y, w, h - 1, 0.30, 0.16, 0.28, 0.46)
    elseif list.mouseoverselected == item.index and list:isMouseOver() and not list:isMouseOverScrollBar() then
        list:drawRect(0, y, w, h - 1, 0.24, 0.16, 0.22, 0.32)
    elseif alt then
        list:drawRect(0, y, w, h - 1, 0.14, 0.10, 0.12, 0.17)
    end
    list:drawRectBorder(0, y, w, h, hasOrderWarn and 0.90 or 0.30, hasOrderWarn and 0.92 or 0.18, hasOrderWarn and 0.56 or 0.24, hasOrderWarn and 0.20 or 0.34)

    -- Drag Grip Handle "::" + Rank
    list:drawText("::", 7, y + 10, 0.52, 0.62, 0.76, 0.90, UIFont.Small)
    list:drawText("#" .. tostring(rank), 22, y + 10, 0.58, 0.68, 0.82, 1.0, UIFont.Small)

    local cat = Categories.getMeta(r.category)
    list:drawRect(58, y + 8, 36, 22, 0.24, cat.r, cat.g, cat.b)
    list:drawText(cat.short, 63, y + 10, math.min(1, cat.r + 0.22), math.min(1, cat.g + 0.22), math.min(1, cat.b + 0.22), 1.0, UIFont.Small)

    local nameMaxW = w - 102 - 36
    list:drawText(truncateText(UIFont.Small, r.name, nameMaxW), 100, y + 10, hasOrderWarn and 1.0 or 0.95, hasOrderWarn and 0.80 or 0.97, hasOrderWarn and 0.40 or 1.0, 1.0, UIFont.Small)

    -- Quick Remove [×] button on far right
    local rx = w - 30
    list:drawRect(rx, y + 7, 24, 24, 0.28, 0.48, 0.16, 0.18)
    list:drawRectBorder(rx, y + 7, 24, 24, 0.72, 0.82, 0.30, 0.32)
    list:drawText("×", rx + 8, y + 9, 1.0, 0.68, 0.68, 1.0, UIFont.Small)

    -- Draw glowing insertion indicator line while dragging!
    if ui.dragState and ui.dragState.targetIdx == item.index then
        local lineY = (ui.dragState.targetIdx <= ui.dragState.fromIdx) and y or (y + h - 2)
        list:drawRect(0, lineY, w, 3, 0.98, 0.32, 0.86, 0.98)
    end

    return y + h
end

function PZPlannerPanel.onOrderMouseDown(list, x, y)
    if #list.items == 0 then return end
    local rowIdx = list:rowAt(x, y)
    if rowIdx < 1 or rowIdx > #list.items then return end
    list.selected = rowIdx
    local payload = list.items[rowIdx].item
    local ui = list.parentUI
    local w = list:getWidth() - (list:isVScrollBarVisible() and 13 or 0)

    ui:inspectMod(payload.row.id)

    -- Click [×] on right edge removes mod
    if x >= w - 32 then
        ui:disableModWithDependents(payload.row.id)
        return
    end

    -- Start tactile drag-and-drop!
    ui.dragState = {
        modId = payload.row.id,
        name = payload.row.name,
        fromIdx = rowIdx,
        targetIdx = rowIdx
    }
end

function PZPlannerPanel.onOrderMouseMove(list, dx, dy)
    ISScrollingListBox.onMouseMove(list, dx, dy)
    local ui = list.parentUI
    if not ui.dragState or #list.items == 0 then return end
    local my = list:getMouseY()
    local hoverIdx = list:rowAt(list:getMouseX(), my)
    if hoverIdx < 1 then
        if my < 0 then
            hoverIdx = 1
            list:setYScroll(math.min(0, list:getYScroll() + 18))
        else
            hoverIdx = #list.items
            list:setYScroll(list:getYScroll() - 18)
        end
    end
    ui.dragState.targetIdx = math.max(1, math.min(#list.items, hoverIdx))
end

function PZPlannerPanel.onOrderMouseUp(list, x, y)
    if list.vscroll then list.vscroll.scrolling = false end
    local ui = list.parentUI
    local ds = ui.dragState
    if not ds then return end
    ui.dragState = nil

    if ds.fromIdx ~= ds.targetIdx and ds.targetIdx >= 1 and ds.targetIdx <= #ui.activeQueue then
        local moved = table.remove(ui.activeQueue, ds.fromIdx)
        table.insert(ui.activeQueue, ds.targetIdx, moved)
        ui:recomputeDiagnosticsAndOrder(false)
        ui:refreshAllMainLists()
        if #ui.orderViolations > 0 then
            local v = ui.orderViolations[1]
            local eName = ui.byId[v.earlier] and ui.byId[v.earlier].name or v.earlier
            local lName = ui.byId[v.later] and ui.byId[v.later].name or v.later
            ui:setToast("顺序提醒：前置「" .. eName .. "」需排在「" .. lName .. "」之前（点 [智能排好] 一键修正）", true)
        else
            ui:setToast("已拖拽移动「" .. ds.name .. "」至 #" .. tostring(ds.targetIdx), false)
        end
    end
end

-- ============================================================================
-- Column 3: Mod Detail Card + Interactive Dependency & Live Steam Inspector
-- ============================================================================
function PZPlannerPanel:inspectMod(modId)
    if not modId or not self.byId[modId] then
        self.inspectedModId = nil
        self.inspectorList:clear()
        return
    end
    local changed = (self.inspectedModId ~= modId)
    self.inspectedModId = modId
    local r = self.byId[modId]

    local isOn = self.selectedSet[r.id] == true
    self.btnInspToggle:setTitle(isOn and "停用此项" or "+ 启用此项")
    self.btnInspWorkshop:setEnable(r.workshopId ~= "" and r.workshopId ~= "0")

    if changed then
        self.inspectedLiveChildren = {}
        self.inspectedLiveLoading = false
        -- Real-time Steam UGC query for this mod's Required Items on Steam!
        if r.workshopId ~= "" and r.workshopId ~= "0" then
            self.inspectedLiveLoading = true
            local targetId = r.id
            SteamLive.resolveLiveRequiredItems({ r.workshopId }, function(_, childList, _)
                if self.inspectedModId == targetId then
                    self.inspectedLiveLoading = false
                    self.inspectedLiveChildren = childList or {}
                    self:populateInspectorRelations()
                end
            end)
        end
    end
    self:populateInspectorRelations()
end

function PZPlannerPanel:populateInspectorRelations()
    self.inspectorList:clear()
    local r = self.inspectedModId and self.byId[self.inspectedModId] or nil
    if not r then return end

    -- 1. Declared mod.info Requires
    for i = 1, #r.requires do
        local reqId = r.requires[i]
        local depRow = self.byId[reqId]
        self.inspectorList:addItem(reqId, {
            kind = "req",
            modId = reqId,
            installed = (depRow ~= nil and depRow.available),
            active = (self.selectedSet[reqId] == true),
            name = depRow and depRow.name or reqId
        })
    end

    -- 2. Live Steam UGC Required Items (from Steam servers in real time!)
    if self.inspectedLiveLoading then
        self.inspectorList:addItem("正在向 Steam 实时查询该模组的工坊前置...", { kind = "note", text = "正在向 Steam 实时查询工坊绑定前置..." })
    else
        for i = 1, #self.inspectedLiveChildren do
            local c = self.inspectedLiveChildren[i]
            local localOk = self.installedWorkshopIds[c.workshopId] == true
            self.inspectorList:addItem(c.title, {
                kind = "steam_child",
                child = c,
                localInstalled = localOk
            })
        end
    end

    -- 3. Required By (Reverse dependencies)
    for i = 1, #r.neededBy do
        local childId = r.neededBy[i]
        local cRow = self.byId[childId]
        self.inspectorList:addItem(childId, {
            kind = "needed_by",
            modId = childId,
            active = (self.selectedSet[childId] == true),
            name = cRow and cRow.name or childId
        })
    end

    -- 4. Declared Clashes
    for i = 1, #r.clashes do
        local cid = r.clashes[i]
        local cRow = self.byId[cid]
        self.inspectorList:addItem(cid, {
            kind = "clash",
            modId = cid,
            active = (self.selectedSet[cid] == true),
            name = cRow and cRow.name or cid
        })
    end

    if #self.inspectorList.items == 0 then
        self.inspectorList:addItem("无额外前置或冲突声明（独立模组，可自由开关）", {
            kind = "note",
            text = "独立模组：无前置依赖，无互斥冲突声明"
        })
    end
end

function PZPlannerPanel.drawInspectorRelItem(list, y, item, alt)
    local h = item.height or list.itemheight
    if (y + list:getYScroll() + h < 0) or (y + list:getYScroll() >= list.height) then
        return y + h
    end
    local p = item.item
    local w = list:getWidth() - (list:isVScrollBarVisible() and 13 or 0)

    if list.mouseoverselected == item.index and list:isMouseOver() and not list:isMouseOverScrollBar() then
        list:drawRect(0, y, w, h - 1, 0.26, 0.18, 0.24, 0.36)
    elseif alt then
        list:drawRect(0, y, w, h - 1, 0.14, 0.10, 0.12, 0.17)
    end
    list:drawRectBorder(0, y, w, h, 0.28, 0.18, 0.24, 0.34)

    if p.kind == "req" then
        if p.active then
            list:drawText("[前置 ✓已开]", 8, y + 8, 0.46, 0.94, 0.64, 1.0, UIFont.Small)
            list:drawText(truncateText(UIFont.Small, p.name, w - 104), 98, y + 8, 0.90, 0.96, 1.0, 1.0, UIFont.Small)
        elseif p.installed then
            list:drawText("[前置 ○点开]", 8, y + 8, 0.46, 0.78, 1.0, 1.0, UIFont.Small)
            list:drawText(truncateText(UIFont.Small, p.name .. " (点击启用)", w - 104), 98, y + 8, 0.84, 0.92, 1.0, 1.0, UIFont.Small)
        else
            list:drawText("[缺失 搜工坊]", 8, y + 8, 1.0, 0.74, 0.24, 1.0, UIFont.Small)
            list:drawText(truncateText(UIFont.Small, p.modId .. " (点击在工坊实时搜索)", w - 110), 104, y + 8, 1.0, 0.84, 0.44, 1.0, UIFont.Small)
        end
    elseif p.kind == "steam_child" then
        local c = p.child
        if p.localInstalled then
            list:drawText("[工坊 ✓已装]", 8, y + 8, 0.42, 0.88, 0.66, 1.0, UIFont.Small)
            list:drawText(truncateText(UIFont.Small, c.title, w - 104), 98, y + 8, 0.84, 0.92, 0.96, 1.0, UIFont.Small)
        else
            list:drawText("[点此直订!]", 8, y + 8, 1.0, 0.78, 0.22, 1.0, UIFont.Small)
            local lbl = c.title .. " [" .. c.stateText .. "]"
            list:drawText(truncateText(UIFont.Small, lbl, w - 104), 98, y + 8, 1.0, 0.88, 0.48, 1.0, UIFont.Small)
        end
    elseif p.kind == "needed_by" then
        local tag = p.active and "[被依赖 ✓]" or "[被依赖]"
        list:drawText(tag, 8, y + 8, 0.66, 0.76, 0.94, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, p.name, w - 98), 92, y + 8, 0.86, 0.90, 0.96, 1.0, UIFont.Small)
    elseif p.kind == "clash" then
        list:drawText("[互斥冲突]", 8, y + 8, 0.96, 0.46, 0.46, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, p.name, w - 98), 92, y + 8, 0.96, 0.72, 0.72, 1.0, UIFont.Small)
    else
        list:drawText(truncateText(UIFont.Small, p.text or "", w - 20), 10, y + 8, 0.60, 0.70, 0.82, 1.0, UIFont.Small)
    end
    return y + h
end

function PZPlannerPanel.onInspectorRelClick(list, x, y)
    if #list.items == 0 then return end
    local rowIdx = list:rowAt(x, y)
    if rowIdx < 1 or rowIdx > #list.items then return end
    local p = list.items[rowIdx].item
    local ui = list.parentUI

    if p.kind == "req" then
        if p.installed and ui.byId[p.modId] then
            if not p.active then
                ui:toggleCatalogMod(ui.byId[p.modId])
            end
            ui:inspectMod(p.modId)
        else
            -- Check if live Steam children already resolved an unsubscribed Workshop item; if so open it, else live search!
            for i = 1, #ui.inspectedLiveChildren do
                local c = ui.inspectedLiveChildren[i]
                if not ui.installedWorkshopIds[c.workshopId] then
                    SteamLive.openWorkshopItem(c.workshopId)
                    ui:setToast("已打开 Steam 实时匹配的前置工坊页：" .. c.title, false)
                    return
                end
            end
            SteamLive.liveSearchWorkshop(p.modId)
            ui:setToast("已在 Steam 覆盖层实时搜索前置：" .. p.modId, false)
        end
    elseif p.kind == "steam_child" then
        SteamLive.openWorkshopItem(p.child.workshopId)
        ui:setToast("已打开工坊前置页面：" .. p.child.title, false)
    elseif (p.kind == "needed_by" or p.kind == "clash") and ui.byId[p.modId] then
        ui:inspectMod(p.modId)
    end
end

function PZPlannerPanel:onInspectorToggleMod()
    if self.inspectedModId and self.byId[self.inspectedModId] then
        self:toggleCatalogMod(self.byId[self.inspectedModId])
        self:inspectMod(self.inspectedModId)
    end
end

function PZPlannerPanel:onInspectorOpenWorkshop()
    local r = self.inspectedModId and self.byId[self.inspectedModId] or nil
    if not r then return end
    if r.workshopId ~= "" and r.workshopId ~= "0" then
        SteamLive.openWorkshopItem(r.workshopId)
    else
        SteamLive.liveSearchWorkshop(r.name)
    end
end

-- ============================================================================
-- Mod Toggling, Live Prereq Resolution, Reusable Mod Groups & Presets
-- ============================================================================
function PZPlannerPanel:handleMissingPrereqForMod(r, missingModId)
    -- If parent mod has a Workshop ID, query Steam's live Required Items immediately!
    if r and r.workshopId ~= "" and r.workshopId ~= "0" then
        self:setToast("正在向 Steam 实时反查「" .. r.name .. "」的前置工坊页...", false)
        SteamLive.resolveLiveRequiredItems({ r.workshopId }, function(_, childList, ok)
            if ok and childList and #childList > 0 then
                for i = 1, #childList do
                    local c = childList[i]
                    if not self.installedWorkshopIds[c.workshopId] then
                        SteamLive.openWorkshopItem(c.workshopId)
                        self:setToast("已定位并打开前置「" .. c.title .. "」，点订阅下载后自动刷新！", false)
                        return
                    end
                end
                -- All linked Workshop items are installed, fallback to live keyword search for exact ModID
                SteamLive.liveSearchWorkshop(missingModId)
            else
                SteamLive.liveSearchWorkshop(missingModId)
                self:setToast("已打开 Steam 工坊实时搜索缺失前置：" .. tostring(missingModId), false)
            end
        end)
    else
        SteamLive.liveSearchWorkshop(missingModId)
        self:setToast("已打开 Steam 工坊实时搜索缺失前置：" .. tostring(missingModId), false)
    end
end

function PZPlannerPanel:toggleCatalogMod(r)
    if not r or not r.available then return end
    local miss = self.missingMap[r.id]
    if miss and #miss > 0 then
        self:handleMissingPrereqForMod(r, miss[1])
        return
    end

    if self.selectedSet[r.id] then
        self:disableModWithDependents(r.id)
        return
    end

    -- Collect transitive prerequisite closure
    local toAdd = { [r.id] = true }
    local queue = { r.id }
    local head = 1
    while head <= #queue do
        local cur = queue[head]
        head = head + 1
        local cr = self.byId[cur]
        if cr then
            for i = 1, #cr.requires do
                local dep = cr.requires[i]
                if not self.byId[dep] or not self.byId[dep].available then
                    self:handleMissingPrereqForMod(cr, dep)
                    return
                end
                if not toAdd[dep] then
                    toAdd[dep] = true
                    table.insert(queue, dep)
                end
            end
        end
    end

    -- Check clashes against currently enabled mods
    local clashActive = {}
    for addId, _ in pairs(toAdd) do
        local ar = self.byId[addId]
        if ar then
            for i = 1, #ar.clashes do
                local cid = ar.clashes[i]
                if self.selectedSet[cid] and not toAdd[cid] then clashActive[cid] = true end
            end
        end
    end
    for actId, _ in pairs(self.selectedSet) do
        if not toAdd[actId] and self.byId[actId] then
            local ar = self.byId[actId]
            for i = 1, #ar.clashes do
                if toAdd[ar.clashes[i]] then clashActive[actId] = true end
            end
        end
    end
    for i = 1, #(self.hints.inferredClashes or {}) do
        local ic = self.hints.inferredClashes[i]
        if toAdd[ic.a] and self.selectedSet[ic.b] and not toAdd[ic.b] then clashActive[ic.b] = true end
        if toAdd[ic.b] and self.selectedSet[ic.a] and not toAdd[ic.a] then clashActive[ic.a] = true end
    end

    local removeList, removeNames = {}, {}
    for cid, _ in pairs(clashActive) do
        table.insert(removeList, cid)
        table.insert(removeNames, self.byId[cid] and self.byId[cid].name or cid)
    end

    if #removeList > 0 then
        local addArr = {}
        for k, _ in pairs(toAdd) do table.insert(addArr, k) end
        local modal = SwapConfirmModal:new(
            self,
            addArr,
            removeList,
            "发现互斥冲突：是否切换为「" .. r.name .. "」？",
            "与当前已启用的「" .. table.concat(removeNames, "、") .. "」互斥"
        )
        modal:initialise()
        modal:addToUIManager()
        modal:bringToTop()
        return
    end

    local autoDeps = 0
    for k, _ in pairs(toAdd) do
        if not self.selectedSet[k] then
            self.selectedSet[k] = true
            if k ~= r.id then autoDeps = autoDeps + 1 end
        end
    end

    local snapped = 0
    for i = 1, #(self.hints.bridgePatches or {}) do
        local bp = self.hints.bridgePatches[i]
        if not self.selectedSet[bp.patchId] then
            local allOn = true
            for j = 1, #bp.parents do
                if not self.selectedSet[bp.parents[j]] then allOn = false; break end
            end
            if allOn and not self.missingMap[bp.patchId] then
                self.selectedSet[bp.patchId] = true
                snapped = snapped + 1
            end
        end
    end

    self:recomputeDiagnosticsAndOrder(true)
    self:refreshTopCombos()
    self:refreshAllMainLists()
    self:inspectMod(r.id)
    local msg = "已启用「" .. r.name .. "」"
    if autoDeps > 0 then msg = msg .. "（自动开启 " .. tostring(autoDeps) .. " 项前置）" end
    if snapped > 0 then msg = msg .. "（自动吸上 " .. tostring(snapped) .. " 项兼容补丁）" end
    self:setToast(msg, false)
end

function PZPlannerPanel:executeSwap(addIds, removeIds)
    for i = 1, #removeIds do self:collectAndRemoveDependents(removeIds[i]) end
    for i = 1, #addIds do self.selectedSet[addIds[i]] = true end
    self:recomputeDiagnosticsAndOrder(true)
    self:refreshTopCombos()
    self:refreshAllMainLists()
    self:populateInspectorRelations()
    self:setToast("已完成互斥替换并自动排好顺序", false)
end

function PZPlannerPanel:collectAndRemoveDependents(rootId)
    local dropped = { [rootId] = true }
    local changed = true
    while changed do
        changed = false
        for mid, _ in pairs(self.selectedSet) do
            if not dropped[mid] and self.byId[mid] then
                for _, req in ipairs(self.byId[mid].requires) do
                    if dropped[req] then dropped[mid] = true; changed = true; break end
                end
            end
        end
    end
    local count = 0
    for mid, _ in pairs(dropped) do
        if self.selectedSet[mid] then self.selectedSet[mid] = nil; count = count + 1 end
    end
    return count
end

function PZPlannerPanel:disableModWithDependents(modId)
    local removed = self:collectAndRemoveDependents(modId)
    self:recomputeDiagnosticsAndOrder(false)
    self:refreshTopCombos()
    self:refreshAllMainLists()
    self:inspectMod(self.inspectedModId)
    local name = self.byId[modId] and self.byId[modId].name or modId
    if removed > 1 then
        self:setToast("已停用「" .. name .. "」及依赖它的 " .. tostring(removed - 1) .. " 项模组", false)
    else
        self:setToast("已停用「" .. name .. "」", false)
    end
end

function PZPlannerPanel:onLiveWorkshopSearch()
    local q = trimStr(self.wsSearchEntry:getText())
    SteamLive.liveSearchWorkshop(q)
    if q ~= "" then
        self:setToast("已在 Steam 覆盖层实时搜索：" .. q .. "（订阅下载完将自动刷新列表）", false)
    else
        self:setToast("已打开僵尸毁灭工程创意工坊首页", false)
    end
end

function PZPlannerPanel:onFilterChanged()
    self:refreshAllMainLists()
end

function PZPlannerPanel:onAutoSortOrder()
    self:recomputeDiagnosticsAndOrder(true)
    self:refreshAllMainLists()
    self:setToast("已按前置在先、汉化补丁置后完成智能防冲突重排", false)
end

function PZPlannerPanel:onKeepSuiteOnly()
    self.selectedSet = {}
    self.activeQueue = {}
    if self.byId[SELF_MOD_ID] and self.byId[SELF_MOD_ID].available then
        self.selectedSet[SELF_MOD_ID] = true
        table.insert(self.activeQueue, SELF_MOD_ID)
    end
    self:recomputeDiagnosticsAndOrder(false)
    self:refreshTopCombos()
    self:refreshAllMainLists()
    self:populateInspectorRelations()
    self:setToast("已清空其它模组（仅保留管理器自身）", false)
end

-- ============================================================================
-- Presets & DMM-Style Reusable Mod Groups (Toggleable Add-on Packs!)
-- ============================================================================
function PZPlannerPanel:onPresetOrGroupSelected()
    local token = self.presetCombo:getOptionData(self.presetCombo.selected) or ""
    if token == "" then return end

    if string.sub(token, 1, 7) == "preset:" then
        local pName = string.sub(token, 8)
        local ids = self.store.presets[pName]
        if ids then
            self:applyIdListAsPreset(ids, "已切换至完整流派「" .. pName .. "」")
        end
    elseif string.sub(token, 1, 6) == "group:" then
        local gName = string.sub(token, 7)
        local ids = self.store.groups[gName]
        if ids then
            local allOn = self:isGroupAllEnabled(gName)
            if allOn then
                -- Toggle entire Mod Group OFF!
                for i = 1, #ids do
                    if ids[i] ~= SELF_MOD_ID then
                        self:collectAndRemoveDependents(ids[i])
                    end
                end
                self:recomputeDiagnosticsAndOrder(false)
                self:refreshTopCombos()
                self:refreshAllMainLists()
                self:populateInspectorRelations()
                self:setToast("已整组关闭模组包「" .. gName .. "」", false)
            else
                -- Toggle entire Mod Group ON (including prerequisites)!
                local added = 0
                for i = 1, #ids do
                    local mid = ids[i]
                    if self.byId[mid] and self.byId[mid].available and not self.missingMap[mid] then
                        if not self.selectedSet[mid] then
                            self.selectedSet[mid] = true
                            added = added + 1
                        end
                        for _, req in ipairs(self.byId[mid].requires) do
                            if self.byId[req] and self.byId[req].available then
                                self.selectedSet[req] = true
                            end
                        end
                    end
                end
                self:recomputeDiagnosticsAndOrder(true)
                self:refreshTopCombos()
                self:refreshAllMainLists()
                self:populateInspectorRelations()
                self:setToast("已整组叠加开启模组包「" .. gName .. "」(+" .. tostring(added) .. " 项)", false)
            end
        end
    end
    self.presetCombo.selected = 1
end

function PZPlannerPanel:onPromptSavePreset()
    local modal = NameInputModal:new(
        "保存为完整流派预设",
        "切换流派时会整体替换当前全套已启用模组（共 " .. tostring(#self.activeQueue) .. " 项）",
        "生存流派_" .. tostring(#self.store.presetOrder + 1),
        function(name)
            local cp = {}
            for i = 1, #self.activeQueue do cp[i] = self.activeQueue[i] end
            if not self.store.presets[name] then table.insert(self.store.presetOrder, name) end
            self.store.presets[name] = cp
            saveSavedStore(self.store)
            self:refreshTopCombos()
            self:setToast("已保存完整流派「" .. name .. "」", false)
        end
    )
    modal:initialise()
    modal:addToUIManager()
    modal:bringToTop()
end

function PZPlannerPanel:onPromptSaveGroup()
    local modal = NameInputModal:new(
        "保存为可复用「模组分组包」",
        "分组包可随时在任意存档上一键「整组叠加开启 / 整组关闭」（如枪械包、载具包）",
        "模组包_" .. tostring(#self.store.groupOrder + 1),
        function(name)
            local cp = {}
            for i = 1, #self.activeQueue do
                if self.activeQueue[i] ~= SELF_MOD_ID then
                    table.insert(cp, self.activeQueue[i])
                end
            end
            if not self.store.groups[name] then table.insert(self.store.groupOrder, name) end
            self.store.groups[name] = cp
            saveSavedStore(self.store)
            self:refreshTopCombos()
            self:setToast("已保存模组分组包「" .. name .. "」（共 " .. tostring(#cp) .. " 项）", false)
        end
    )
    modal:initialise()
    modal:addToUIManager()
    modal:bringToTop()
end

function PZPlannerPanel:onRollbackSnapshot()
    if not self.store.rollback or #self.store.rollback == 0 then
        self:setToast("暂无可回退的历史快照", true)
        return
    end
    self:applyIdListAsPreset(self.store.rollback, "已回退至上次应用前的稳定快照")
end

function PZPlannerPanel:applyIdListAsPreset(idList, toastMsg)
    self.selectedSet = {}
    self.activeQueue = {}
    for i = 1, #idList do
        local mid = idList[i]
        if self.byId[mid] and self.byId[mid].available and not self.selectedSet[mid] then
            self.selectedSet[mid] = true
            table.insert(self.activeQueue, mid)
        end
    end
    if self.byId[SELF_MOD_ID] and self.byId[SELF_MOD_ID].available and not self.selectedSet[SELF_MOD_ID] then
        self.selectedSet[SELF_MOD_ID] = true
        table.insert(self.activeQueue, SELF_MOD_ID)
    end
    self:recomputeDiagnosticsAndOrder(false)
    self:refreshTopCombos()
    self:setViewMode("main")
    self:refreshAllMainLists()
    self:populateInspectorRelations()
    self:setToast(toastMsg, false)
end

-- ============================================================================
-- Overlay Sub-Views: 3-Bucket Bulk Triage | Live Steam Missing | Diagnostics
-- ============================================================================
function PZPlannerPanel:onRunBulkTriage()
    local baseList, incoming = {}, {}
    for i = 1, #self.rows do
        local r = self.rows[i]
        if self.selectedSet[r.id] then
            table.insert(baseList, r.id)
        else
            table.insert(incoming, r.id)
        end
    end
    if #incoming == 0 then
        self:setToast("当前所有可用模组均已启用，无需批量试拼", false)
        return
    end
    self.triageState = Solver.triageBulkImport(self.rows, self.byId, baseList, incoming, self.hints)
    self.triageEval = self.triageState.evaluate()
    self:setViewMode("triage")
    self:populateTriageSubList()
end

function PZPlannerPanel:populateTriageSubList()
    self.subList:clear()
    local st = self.triageState
    if not st then return end

    for i = 1, #st.yellow do
        local yCard = st.yellow[i]
        local opt = yCard.options[yCard.selectedIdx] or yCard.options[1]
        self.subList:addItem(yCard.title, {
            kind = "yellow",
            card = yCard,
            choiceText = opt.label .. "   [点击本行切换方案 " .. tostring(yCard.selectedIdx) .. "/" .. tostring(#yCard.options) .. "]"
        })
    end
    for i = 1, #st.greenIds do
        local gid = st.greenIds[i]
        local r = self.byId[gid]
        self.subList:addItem(r and r.name or gid, {
            kind = "green",
            id = gid,
            name = r and r.name or gid,
            sub = "零冲突直装 · 点击右上角一键并入后自动按正确顺序排好"
        })
    end
    for i = 1, #st.red do
        self.subList:addItem(st.red[i].name, { kind = "red", item = st.red[i] })
    end
end

function PZPlannerPanel:onOpenLiveMissingView()
    self:setViewMode("missing")
    self.subList:clear()

    -- Collect all installed mods that declare missing prerequisites
    local parentWids = {}
    local missingByModId = {}
    for i = 1, #self.rows do
        local r = self.rows[i]
        local miss = self.missingMap[r.id]
        if miss and #miss > 0 then
            if r.workshopId ~= "" and r.workshopId ~= "0" then
                table.insert(parentWids, r.workshopId)
            end
            for _, dep in ipairs(miss) do
                if not missingByModId[dep] then
                    missingByModId[dep] = { modId = dep, parents = { r.name }, active = (self.selectedSet[r.id] == true) }
                else
                    if self.selectedSet[r.id] then missingByModId[dep].active = true end
                    if #missingByModId[dep].parents < 3 then table.insert(missingByModId[dep].parents, r.name) end
                end
            end
        end
    end

    local rawEntries = {}
    for _, v in pairs(missingByModId) do table.insert(rawEntries, v) end
    table.sort(rawEntries, function(a, b)
        if a.active ~= b.active then return a.active end
        return a.modId < b.modId
    end)

    if #rawEntries == 0 then
        self.subList:addItem("太棒了！当前本地所有模组的前置依赖均已齐全。", {
            kind = "info",
            text = "本地所有模组均不缺前置！若想逛新模组，可在顶部搜索框直接实时搜创意工坊。"
        })
        return
    end

    self.subList:addItem("正在实时向 Steam 服务器反查工坊绑定前置...", {
        kind = "info",
        text = "正在向 Steam 服务器实时拉取必需前置物品列表与订阅状态..."
    })

    SteamLive.resolveLiveRequiredItems(parentWids, function(_, childList, _)
        if self.viewMode ~= "missing" then return end
        self.subList:clear()

        -- 1. Show unsubscribed / downloading Steam Required Items resolved live from Steam!
        local shownSteam = 0
        for i = 1, #(childList or {}) do
            local c = childList[i]
            if not self.installedWorkshopIds[c.workshopId] then
                shownSteam = shownSteam + 1
                self.subList:addItem(c.title, {
                    kind = "live_steam_missing",
                    child = c
                })
            end
        end

        -- 2. Also list raw ModIDs with 1-click Live Steam Workshop Search fallback
        for i = 1, #rawEntries do
            self.subList:addItem(rawEntries[i].modId, {
                kind = "raw_modid_missing",
                entry = rawEntries[i]
            })
        end

        if shownSteam > 0 then
            self:setToast("Steam 实时反查成功：找到 " .. tostring(shownSteam) .. " 个未安装的创意工坊前置！", false)
        else
            self:setToast("可点击任意缺失项直接在 Steam 覆盖层实时搜索并订阅", false)
        end
    end)
end

function PZPlannerPanel:onToggleDiag()
    if self.viewMode == "diag" then
        self:setViewMode("main")
        return
    end
    self:setViewMode("diag")
    self:populateDiagSubList()
end

function PZPlannerPanel:populateDiagSubList()
    self.subList:clear()
    local summary = Telemetry.getSummary()
    for i = 1, #summary do
        self.subList:addItem(summary[i].category, { kind = "diag_summary", stat = summary[i] })
    end
    for i = #Telemetry.traces, 1, -1 do
        local tr = Telemetry.traces[i]
        for j = 1, #(tr.spans or {}) do
            self.subList:addItem(tr.spans[j].name, { kind = "diag_span", span = tr.spans[j] })
        end
    end
end

function PZPlannerPanel.drawSubItem(list, y, item, alt)
    local h = item.height or list.itemheight
    if (y + list:getYScroll() + h < 0) or (y + list:getYScroll() >= list.height) then
        return y + h
    end
    local p = item.item
    local w = list:getWidth() - (list:isVScrollBarVisible() and 13 or 0)

    if list.mouseoverselected == item.index and list:isMouseOver() and not list:isMouseOverScrollBar() then
        list:drawRect(0, y, w, h - 1, 0.28, 0.18, 0.24, 0.36)
    elseif alt then
        list:drawRect(0, y, w, h - 1, 0.14, 0.10, 0.12, 0.17)
    end
    list:drawRectBorder(0, y, w, h, 0.34, 0.20, 0.26, 0.36)

    if p.kind == "yellow" then
        list:drawRect(8, y + 10, 76, 26, 0.32, 0.86, 0.62, 0.12)
        list:drawRectBorder(8, y + 10, 76, 26, 0.90, 0.95, 0.72, 0.24)
        list:drawText("▲ 二选一", 15, y + 15, 1.0, 0.86, 0.36, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, p.card.title .. "  (" .. p.card.reason .. ")", w - 108), 96, y + 6, 0.98, 0.92, 0.76, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, p.choiceText, w - 108), 96, y + 25, 0.56, 0.92, 0.68, 1.0, UIFont.Small)
    elseif p.kind == "green" then
        list:drawRect(8, y + 10, 76, 26, 0.30, 0.14, 0.62, 0.36)
        list:drawRectBorder(8, y + 10, 76, 26, 0.85, 0.26, 0.86, 0.54)
        list:drawText("● 可直装", 15, y + 15, 0.68, 1.0, 0.80, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, p.name .. "  [" .. p.id .. "]", w - 108), 96, y + 6, 0.94, 0.97, 1.0, 1.0, UIFont.Small)
        list:drawText(p.sub, 96, y + 25, 0.58, 0.68, 0.78, 1.0, UIFont.Small)
    elseif p.kind == "red" then
        local ri = p.item
        list:drawRect(8, y + 10, 76, 26, 0.30, 0.68, 0.20, 0.22)
        list:drawRectBorder(8, y + 10, 76, 26, 0.85, 0.92, 0.36, 0.38)
        list:drawText("■ 已隔离", 15, y + 15, 1.0, 0.64, 0.64, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, ri.name .. "  [" .. ri.id .. "]", w - 230), 96, y + 6, 0.94, 0.88, 0.88, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, ri.reason, w - 230), 96, y + 25, 0.92, 0.56, 0.56, 1.0, UIFont.Small)
        if ri.missingDeps and #ri.missingDeps > 0 then
            local px = w - 122
            list:drawRect(px, y + 10, 110, 26, 0.36, 0.70, 0.44, 0.10)
            list:drawRectBorder(px, y + 10, 110, 26, 0.90, 0.96, 0.68, 0.22)
            list:drawText("实时找前置", px + 18, y + 15, 1.0, 0.86, 0.38, 1.0, UIFont.Small)
        end
    elseif p.kind == "live_steam_missing" then
        local c = p.child
        list:drawRect(8, y + 10, 86, 26, 0.36, 0.14, 0.54, 0.36)
        list:drawRectBorder(8, y + 10, 86, 26, 0.92, 0.28, 0.88, 0.58)
        list:drawText("Steam直达", 16, y + 15, 0.72, 1.0, 0.84, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, c.title .. "   (工坊ID: " .. c.workshopId .. " · " .. c.stateText .. ")", w - 240), 104, y + 6, 0.96, 0.98, 1.0, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, "需求方: " .. table.concat(c.requiredByTitles or {}, "、"), w - 240), 104, y + 25, 0.62, 0.74, 0.86, 1.0, UIFont.Small)
        local px = w - 124
        list:drawRect(px, y + 10, 112, 26, 0.40, 0.14, 0.48, 0.78)
        list:drawRectBorder(px, y + 10, 112, 26, 0.92, 0.34, 0.74, 1.0)
        list:drawText("打开工坊订阅", px + 14, y + 15, 0.90, 0.98, 1.0, 1.0, UIFont.Small)
    elseif p.kind == "raw_modid_missing" then
        local e = p.entry
        list:drawRect(8, y + 10, 86, 26, 0.32, e.active and 0.84 or 0.36, e.active and 0.54 or 0.46, 0.16)
        list:drawRectBorder(8, y + 10, 86, 26, 0.86, e.active and 0.95 or 0.52, e.active and 0.68 or 0.64, 0.28)
        list:drawText(e.active and "当前缺代号" or "备用缺代号", 14, y + 15, 1.0, 0.90, 0.68, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, "缺失前置代号: " .. e.modId, w - 240), 104, y + 6, 0.95, 0.97, 1.0, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, "需求此代号的本地模组: " .. table.concat(e.parents, "、"), w - 240), 104, y + 25, 0.60, 0.70, 0.82, 1.0, UIFont.Small)
        local px = w - 124
        list:drawRect(px, y + 10, 112, 26, 0.32, 0.18, 0.34, 0.54)
        list:drawRectBorder(px, y + 10, 112, 26, 0.85, 0.36, 0.62, 0.92)
        list:drawText("实时搜索工坊", px + 14, y + 15, 0.88, 0.95, 1.0, 1.0, UIFont.Small)
    elseif p.kind == "diag_summary" then
        local s = p.stat
        list:drawText(string.format("[%s] 调用 %d 次 | 累计 %d ms | 平均 %.1f ms | 峰值 %d ms | 错误 %d",
            s.category, s.count, s.totalMs, s.avgMs, s.maxMs, s.errors), 16, y + 14, 0.88, 0.95, 1.0, 1.0, UIFont.Small)
    elseif p.kind == "diag_span" then
        local sp = p.span
        local isErr = (sp.status == "error")
        list:drawText(string.format("%d ms  [%s] %s  (%s)", sp.durationMs or 0, sp.category, sp.name, sp.reason),
            16, y + 14, isErr and 0.98 or 0.76, isErr and 0.54 or 0.88, isErr and 0.54 or 0.96, 1.0, UIFont.Small)
    else
        list:drawText(tostring(p.text or item.text or ""), 18, y + 14, 0.84, 0.92, 0.98, 1.0, UIFont.Small)
    end
    return y + h
end

function PZPlannerPanel.onSubMouseDown(list, x, y)
    if #list.items == 0 then return end
    local rowIdx = list:rowAt(x, y)
    if rowIdx < 1 or rowIdx > #list.items then return end
    local p = list.items[rowIdx].item
    local ui = list.parentUI

    if p.kind == "yellow" then
        p.card.selectedIdx = (p.card.selectedIdx % #p.card.options) + 1
        ui.triageEval = ui.triageState.evaluate()
        ui:populateTriageSubList()
    elseif p.kind == "red" and p.item.missingDeps and #p.item.missingDeps > 0 then
        local r = ui.byId[p.item.id]
        ui:handleMissingPrereqForMod(r, p.item.missingDeps[1])
    elseif p.kind == "live_steam_missing" then
        SteamLive.openWorkshopItem(p.child.workshopId)
        ui:setToast("已打开工坊前置「" .. p.child.title .. "」，点订阅下载完将自动刷新！", false)
    elseif p.kind == "raw_modid_missing" then
        SteamLive.liveSearchWorkshop(p.entry.modId)
        ui:setToast("已在 Steam 覆盖层实时搜索前置：" .. p.entry.modId, false)
    end
end

function PZPlannerPanel:onSubPrimaryAction()
    if self.viewMode == "triage" and self.triageState then
        local ev = self.triageState.evaluate()
        self:applyIdListAsPreset(ev.order, "已一键并入 " .. tostring(ev.addedCount) .. " 项兼容模组并排好顺序")
    elseif self.viewMode == "missing" then
        self:onOpenLiveMissingView()
    elseif self.viewMode == "diag" then
        local ok, savedPath = Telemetry.exportReport()
        self:populateDiagSubList()
        self:setToast(ok and ("已导出全链路诊断报告至 " .. savedPath) or "导出失败", not ok)
    end
end

function PZPlannerPanel:onBackToMain()
    self:setViewMode("main")
    self:refreshAllMainLists()
end

-- ============================================================================
-- Context-Aware Apply (Main Menu / New Game / Existing Savefile / Server)
-- ============================================================================
function PZPlannerPanel:onApplyChanges()
    if self.cycleTrail and #self.cycleTrail > 0 then
        self:setToast("存在循环依赖环路，请先移除冲突模组再应用", true)
        return
    end

    Telemetry.span("ui.apply", "apply_context_loadout", self.contextSpec.mode or "default", "保存回退快照并按当前入口场景写入生效模组队列", { count = #self.activeQueue }, function(sp)
        local activeObj, _ = self:resolveActiveModsTarget()

        -- 1. Save rollback snapshot
        local prevIds = {}
        local rawMods = activeObj:getMods()
        for i = 0, rawMods:size() - 1 do
            local pid = Solver.cleanModToken(rawMods:get(i))
            if pid ~= "" then table.insert(prevIds, pid) end
        end
        self.store.rollback = prevIds
        saveSavedStore(self.store)

        -- 2. Write exact activeQueue into target ActiveMods
        rawMods:clear()
        for i = 1, #self.activeQueue do
            rawMods:add(self.activeQueue[i])
        end

        -- 3. Sync MapGroups map priority order
        Telemetry.span("solver.maps", "sync_map_groups", self.contextSpec.mode or "default", "同步地图模组区块优先级", {}, function()
            if MapGroups and MapGroups.new then
                pcall(function()
                    local mg = MapGroups.new()
                    mg:createGroups(activeObj, false)
                    mg:checkMapConflicts()
                    local allMaps = mg:getAllMapsInOrder()
                    local mapOrder = activeObj:getMapOrder()
                    mapOrder:clear()
                    if allMaps then
                        for i = 0, allMaps:size() - 1 do
                            mapOrder:add(allMaps:get(i))
                        end
                    end
                end)
            end
            if activeObj.checkMissingMods then activeObj:checkMissingMods() end
            if activeObj.checkMissingMaps then activeObj:checkMissingMaps() end
        end)

        local ctx = self.contextSpec or {}
        local ms = ModSelector.instance

        -- Case A: Editing an Existing Savefile (LoadGameScreen)
        if ctx.mode == "savefile" and ctx.saveFolder then
            local saveFolder = ctx.saveFolder
            if ms and ms.model then ms.model.loadGameFolder = nil end
            Telemetry.span("db.save_mods_file", "WriteModsDotTxt", tostring(saveFolder), "单独更新指定旧存档的 mods.txt", {}, function()
                if manipulateSavefile then
                    manipulateSavefile(saveFolder, "WriteModsDotTxt")
                end
                local defMods = ActiveMods.getById("default")
                local curMods = ActiveMods.getById("currentGame")
                if defMods and curMods and curMods.copyFrom then
                    curMods:copyFrom(defMods)
                end
            end)
            self:closePanelOnly()
            if LoadGameScreen and LoadGameScreen.instance then
                if LoadGameScreen.instance.onSavefileModsChanged then
                    LoadGameScreen.instance:onSavefileModsChanged(saveFolder)
                end
                LoadGameScreen.instance:setVisible(true, ctx.joyfocus)
            end
            return
        end

        -- Case B: Editing Server Settings
        if ctx.mode == "serversettings" and ctx.finishFunc then
            local result = {}
            for i = 1, #self.activeQueue do
                local mid = self.activeQueue[i]
                if self.byId[mid] then
                    table.insert(result, { modID = mid, modInfo = self.byId[mid].modInfo })
                end
            end
            if ms and ms.model then ms.model.isServerSettingsMods = false end
            self:closePanelOnly()
            ctx.finishFunc(result)
            return
        end

        -- Case C: Editing New Game Mods
        if ctx.mode == "newgame" then
            if ms and ms.model then ms.model.isNewGame = false end
            local needsReset = ActiveMods.requiresResetLua and ActiveMods.requiresResetLua(activeObj) or false
            sp.attrs.reset_lua = needsReset
            self:closePanelOnly()
            if NewGameScreen and NewGameScreen.instance then
                NewGameScreen.instance:setVisible(true, ctx.joyfocus)
            end
            if needsReset then
                getCore():ResetLua("currentGame", "NewGameMods")
            end
            return
        end

        -- Case D: Main Menu Global Default Mods
        Telemetry.span("db.save_mods_file", "saveModsFile", "Zomboid/mods/default.txt", "写入全局默认模组配置 default.txt", {}, function()
            saveModsFile()
            local curMods = ActiveMods.getById("currentGame")
            if curMods and curMods.copyFrom then
                curMods:copyFrom(activeObj)
            end
        end)

        local needsReset = ActiveMods.requiresResetLua and ActiveMods.requiresResetLua(activeObj) or false
        sp.attrs.reset_lua = needsReset
        self:closePanelOnly()
        if needsReset then
            if MainScreen.instance and MainScreen.instance.bottomPanel then
                MainScreen.instance.bottomPanel:setVisible(false)
            end
            getCore():ResetLua("default", "modsChanged")
        elseif MainScreen.instance and MainScreen.instance.bottomPanel then
            MainScreen.instance.bottomPanel:setVisible(true)
        end
    end)
end

function PZPlannerPanel:closePanelOnly()
    self.dragState = nil
    self:setVisible(false)
    self:removeFromUIManager()
end

function PZPlannerPanel:onCancelClose()
    local ctx = self.contextSpec or {}
    if ModSelector.instance and ModSelector.instance.model then
        ModSelector.instance.model.loadGameFolder = nil
        ModSelector.instance.model.isServerSettingsMods = false
        ModSelector.instance.model.isNewGame = false
    end
    self:closePanelOnly()
    if ctx.returnToUI and ctx.returnToUI.setVisible then
        ctx.returnToUI:setVisible(true, ctx.joyfocus)
        if ctx.returnToUI == MainScreen.instance and MainScreen.instance.bottomPanel then
            MainScreen.instance.bottomPanel:setVisible(true)
        end
    elseif MainScreen.instance and MainScreen.instance.bottomPanel then
        MainScreen.instance.bottomPanel:setVisible(true)
    end
end

function PZPlannerPanel:onSwitchToVanilla()
    self:closePanelOnly()
    if ModSelector.instance then
        PZPlannerPanel.bypassHookOnce = true
        ModSelector.instance:setVisible(true, self.contextSpec and self.contextSpec.joyfocus or nil)
        ModSelector.instance:reloadMods()
    end
end

-- ============================================================================
-- Header, 3-Column Section Titles, Inspector Poster Card & Drag Ghost Render
-- ============================================================================
function PZPlannerPanel:prerender()
    ISPanel.prerender(self)

    -- Top Header Bar
    self:drawRect(0, 0, self.width, 48, 0.94, 0.08, 0.11, 0.16)
    self:drawRectBorder(0, 0, self.width, 48, 0.85, 0.22, 0.32, 0.46)
    local _, ctxLabel = self:resolveActiveModsTarget()
    self:drawText("◆ 大强模组管理", 14, 10, 0.96, 0.98, 1.0, 1.0, UIFont.Medium)
    self:drawText("[" .. truncateText(UIFont.Small, ctxLabel, 175) .. "]", 16, 30, 0.46, 0.86, 0.64, 1.0, UIFont.Small)

    if self.viewMode == "main" then
        -- Column 2 Header
        local qTitle = string.format("生效加载队列 (%d 项 · 按住拖拽调序)", #self.activeQueue)
        local qr, qg, qb = 0.68, 0.92, 0.78
        if self.cycleTrail then
            qTitle = "存在循环依赖环路！"
            qr, qg, qb = 0.98, 0.44, 0.44
        elseif #self.orderViolations > 0 then
            qTitle = string.format("顺序待修正 (%d 处) ->", #self.orderViolations)
            qr, qg, qb = 0.98, 0.78, 0.30
        end
        self:drawText(truncateText(UIFont.Small, qTitle, self.col2W - 148), self.col2X, self.bodyTop + 10, qr, qg, qb, 1.0, UIFont.Small)

        -- Column 3 Header & Poster Detail Card
        self:drawText("模组详情与双向依赖", self.col3X, self.bodyTop + 10, 0.78, 0.88, 1.0, 1.0, UIFont.Small)
        self:drawInspectorCard()
    elseif self.viewMode == "triage" and self.triageState and self.triageEval then
        local st, ev = self.triageState, self.triageEval
        local banner = string.format(
            "底座锁护 %d 项  |  ● 可直装 %d  |  ▲ 冲突二选一 %d 组  |  ■ 已隔离 %d  ->  预计安全并入 +%d 项",
            #st.baseIds, #st.greenIds, #st.yellow, #st.red, ev.addedCount
        )
        self:drawText(banner, 14, self.bodyTop + 10, 0.88, 0.95, 1.0, 1.0, UIFont.Small)
    elseif self.viewMode == "missing" then
        self:drawText("Steam 实时前置反查（自动读取工坊绑定必需物品 + 实时工坊搜索，订阅下载完自动刷新）", 14, self.bodyTop + 10, 0.98, 0.86, 0.46, 1.0, UIFont.Small)
    elseif self.viewMode == "diag" then
        self:drawText("全链路耗时瀑布流（目录扫描 / 拓扑求解 / Steam UGC 实时请求 / 预设读写）", 14, self.bodyTop + 10, 0.76, 0.90, 1.0, 1.0, UIFont.Small)
    end

    -- Bottom Status Bar
    local footY = self.height - 26
    self:drawRect(0, footY - 4, self.width, 30, 0.94, 0.07, 0.09, 0.13)
    local leftSummary = string.format("共 %d 个模组  |  已启用 %d 个  |  流派 %d  |  分组包 %d",
        #self.rows, #self.activeQueue, #self.store.presetOrder, #self.store.groupOrder)
    self:drawText(leftSummary, 14, footY + 2, 0.60, 0.70, 0.82, 1.0, UIFont.Small)

    if self.statusToast ~= "" then
        local tw = measureX(UIFont.Small, self.statusToast)
        local c = self.statusToastColor
        self:drawText(self.statusToast, self.width - tw - 16, footY + 2, c.r, c.g, c.b, 1.0, UIFont.Small)
    end
end

function PZPlannerPanel:drawInspectorCard()
    local x, y, w, h = self.col3X, self.inspCardY, self.col3W, self.inspCardH
    self:drawRect(x, y, w, h, 0.92, 0.08, 0.10, 0.15)
    self:drawRectBorder(x, y, w, h, 0.85, 0.20, 0.28, 0.40)

    local r = self.inspectedModId and self.byId[self.inspectedModId] or nil
    if not r then
        self:drawText("在左侧或中栏点击任意模组查看海报与依赖关系", x + 16, y + 84, 0.56, 0.64, 0.76, 1.0, UIFont.Small)
        return
    end

    local cat = Categories.getMeta(r.category)
    local imgSz = 96
    local imgX, imgY = x + 10, y + 10
    self:drawRect(imgX, imgY, imgSz, imgSz, 0.28, cat.r, cat.g, cat.b)
    local tex = self:getCachedTexture(r.poster ~= "" and r.poster or r.icon)
    if tex then
        self:drawTextureScaledAspect(tex, imgX + 2, imgY + 2, imgSz - 4, imgSz - 4, 1.0, 1.0, 1.0, 1.0)
    else
        self:drawText("[" .. cat.short .. "]", imgX + 26, imgY + 38, math.min(1, cat.r + 0.25), math.min(1, cat.g + 0.25), math.min(1, cat.b + 0.25), 1.0, UIFont.Medium)
    end
    self:drawRectBorder(imgX, imgY, imgSz, imgSz, 0.85, cat.r, cat.g, cat.b)

    local metaX = imgX + imgSz + 12
    local metaMaxW = w - (imgSz + 32)
    self:drawText(truncateText(UIFont.Medium, r.name, metaMaxW), metaX, y + 10, 0.96, 0.98, 1.0, 1.0, UIFont.Medium)
    self:drawText(truncateText(UIFont.Small, "分类: " .. cat.label, metaMaxW), metaX, y + 36, math.min(1, cat.r + 0.25), math.min(1, cat.g + 0.25), math.min(1, cat.b + 0.25), 1.0, UIFont.Small)
    self:drawText(truncateText(UIFont.Small, "ModID: " .. r.id, metaMaxW), metaX, y + 56, 0.70, 0.78, 0.88, 1.0, UIFont.Small)

    local wsLine = (r.workshopId ~= "" and r.workshopId ~= "0") and ("工坊ID: " .. r.workshopId) or "来源: 本地 mods 目录"
    if r.modVersion ~= "" then wsLine = wsLine .. "  · v" .. r.modVersion end
    self:drawText(truncateText(UIFont.Small, wsLine, metaMaxW), metaX, y + 76, 0.58, 0.68, 0.80, 1.0, UIFont.Small)

    -- Description lines below poster
    local desc = r.description ~= "" and r.description or "作者未填写模组文字简介。"
    local dLines = wrapLines(UIFont.Small, desc, w - 24, 3)
    for i = 1, #dLines do
        self:drawText(dLines[i], x + 12, y + 114 + (i - 1) * 19, 0.76, 0.82, 0.90, 1.0, UIFont.Small)
    end
end

function PZPlannerPanel:render()
    ISPanel.render(self)
    -- Render floating badge next to cursor during mouse drag-and-drop!
    if self.dragState and self.viewMode == "main" then
        local mx = self:getMouseX() + 14
        local my = self:getMouseY() - 12
        local txt = ":: 移动「" .. truncateText(UIFont.Small, self.dragState.name, 220) .. "」-> #" .. tostring(self.dragState.targetIdx)
        local bw = measureX(UIFont.Small, txt) + 20
        self:drawRect(mx, my, bw, 26, 0.94, 0.12, 0.28, 0.52)
        self:drawRectBorder(mx, my, bw, 26, 0.98, 0.36, 0.78, 1.0)
        self:drawText(txt, mx + 10, my + 5, 0.96, 0.99, 1.0, 1.0, UIFont.Small)
    end
end

-- ============================================================================
-- Seamless ModSelector Takeover + Main Menu Button + Real-Time Download Refresh
-- ============================================================================
function PZPlannerPanel.openWithContext(contextSpec)
    if PZPlannerPanel.instance and PZPlannerPanel.instance:getIsVisible() then
        PZPlannerPanel.instance:closePanelOnly()
    end
    local panel = PZPlannerPanel:new(contextSpec)
    panel:initialise()
    panel:addToUIManager()
    panel:bringToTop()
    PZPlannerPanel.instance = panel
end

local function installModSelectorHooks()
    if not ModSelector or ModSelector._pzPlannerHooked then return end
    ModSelector._pzPlannerHooked = true

    local origSetVisible = ModSelector.setVisible
    local origShowNag = ModSelector.showNagPanel

    function ModSelector.showNagPanel(...)
        if not PZPlannerPanel.bypassHookOnce then
            if getCore and getCore().setModsPopupDone then
                getCore():setModsPopupDone(true)
            end
            return
        end
        if origShowNag then return origShowNag(...) end
    end

    function ModSelector:setVisible(visible, joypadData)
        if not visible then
            return origSetVisible(self, false, joypadData)
        end
        if PZPlannerPanel.bypassHookOnce then
            PZPlannerPanel.bypassHookOnce = false
            return origSetVisible(self, true, joypadData)
        end

        -- Keep vanilla ModSelector hidden and open PZPlannerPanel in the exact game context!
        origSetVisible(self, false, joypadData)

        -- Defer 1 tick or read model state right after caller sets returnToUI / setNewGame / setExistingSavefile
        local ms = self
        local m = ms.model
        local mode = "default"
        local saveFolder = nil
        local finishFunc = nil
        local returnUI = ms.returnToUI or MainScreen.instance

        if m then
            if m.isServerSettingsMods then
                mode = "serversettings"
                finishFunc = m.serverSettingsFinishFunc
                returnUI = ServerSettingsScreen and ServerSettingsScreen.instance or returnUI
            elseif m.loadGameFolder then
                mode = "savefile"
                saveFolder = m.loadGameFolder
                returnUI = LoadGameScreen and LoadGameScreen.instance or returnUI
            elseif m.isNewGame then
                mode = "newgame"
                returnUI = NewGameScreen and NewGameScreen.instance or returnUI
            end
        end

        if returnUI == MainScreen.instance and MainScreen.instance and MainScreen.instance.bottomPanel then
            MainScreen.instance.bottomPanel:setVisible(false)
        end

        PZPlannerPanel.openWithContext({
            mode = mode,
            saveFolder = saveFolder,
            finishFunc = finishFunc,
            returnToUI = returnUI,
            joyfocus = joypadData
        })
    end
end

local function mountMainMenuQuickButton()
    installModSelectorHooks()
    local screen = MainScreen.instance
    if not screen or screen.inGame or screen.pzPlannerBtn then return end

    local title = "◆ 大强模组管理"
    local width = math.max(136, measureX(UIFont.Small, title) + 28)
    local x, y, h = screen:getWidth() - width - 24, screen:getHeight() - 48, 28
    if screen.reportBug then
        local anchor = screen.reportBug
        h = math.max(26, anchor:getHeight())
        x = anchor:getX() - width - 10
        y = anchor:getY()
    end

    local btn = ISButton:new(x, y, width, h, title, nil, function()
        if isExternalBridgeAlive() and Keyboard and Keyboard.isKeyDown and Keyboard.isKeyDown(Keyboard.KEY_LSHIFT) then
            openExternalBridge()
            return
        end
        if MainScreen.instance and MainScreen.instance.bottomPanel then
            MainScreen.instance.bottomPanel:setVisible(false)
        end
        PZPlannerPanel.openWithContext({
            mode = "default",
            returnToUI = MainScreen.instance
        })
    end)
    btn:initialise()
    btn:setAnchorLeft(false)
    btn:setAnchorRight(true)
    btn:setAnchorTop(false)
    btn:setAnchorBottom(true)
    btn.backgroundColor = { r = 0.10, g = 0.36, b = 0.24, a = 0.92 }
    btn.backgroundColorMouseOver = { r = 0.16, g = 0.50, b = 0.36, a = 0.98 }
    btn.borderColor = { r = 0.28, g = 0.82, b = 0.54, a = 0.95 }
    screen:addChild(btn)
    screen.pzPlannerBtn = btn
    screen.plannerButton = btn
end

-- Auto-refresh open Mod Manager when Steam finishes downloading a newly subscribed Workshop mod!
local function onLiveModsModified()
    if PZPlannerPanel.instance and PZPlannerPanel.instance:getIsVisible() then
        PZPlannerPanel.instance:reloadWorkspace(true)
        PZPlannerPanel.instance:setToast("检测到创意工坊新模组已安装完成，列表已自动刷新！", false)
    end
end

installModSelectorHooks()
if Events then
    if Events.OnMainMenuEnter then Events.OnMainMenuEnter.Add(mountMainMenuQuickButton) end
    if Events.OnModsModified then Events.OnModsModified.Add(onLiveModsModified) end
end
