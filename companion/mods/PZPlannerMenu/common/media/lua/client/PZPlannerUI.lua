-- PZPlannerUI.lua
-- In-Game Main Menu Minimalist Mod Package Manager & Diagnostics Suite (B42 & B41 ISUI)
-- Integrates PZPlannerCore (9 Categories, DAG Solver, 3-Bucket Bulk Triage, Millisecond Telemetry)
-- and PZWorkshopIndex (64-shard 75,400+ ModID -> WorkshopID Offline Dictionary + Steam Overlay).

require "ISUI/ISPanel"
require "ISUI/ISButton"
require "ISUI/ISComboBox"
require "ISUI/ISTextEntryBox"
require "ISUI/ISScrollingListBox"
require "ISUI/ISModalDialog"
require "OptionScreens/MainScreen"

local okTel, Telemetry = pcall(require, "PZPlannerCore/Telemetry")
local okCat, Categories = pcall(require, "PZPlannerCore/Categories")
local okSol, Solver = pcall(require, "PZPlannerCore/Solver")
local okIdx, WorkshopIndex = pcall(require, "PZWorkshopIndex/Lookup")

if not okTel or not Telemetry then
    Telemetry = {
        traces = {},
        span = function(_, _, _, _, _, fn) return fn({ attrs = {} }) end,
        recordAsyncEvent = function() end,
        getSummary = function() return {} end,
        exportReport = function() return false, "" end
    }
end

local PRESET_FILE = "pz-planner-presets.cfg"
local SNAPSHOT_KEY = "__last_rollback__"
local SUITE_MOD_IDS = {
    PZPlannerCore = true,
    PZWorkshopIndex = true,
    PZPlannerMenu = true
}

local function measureX(font, text)
    if getTextManager then
        return getTextManager():MeasureStringX(font, tostring(text or ""))
    end
    return #(tostring(text or "")) * 8
end

local function fontHgt(font)
    if getTextManager then
        return getTextManager():getFontHeight(font)
    end
    return 18
end

local function trimStr(s)
    return string.gsub(tostring(s or ""), "^%s*(.-)%s*$", "%1")
end

local function truncateText(font, text, maxPx)
    local s = tostring(text or "")
    if measureX(font, s) <= maxPx then return s end
    local len = #s
    while len > 2 and measureX(font, string.sub(s, 1, len) .. "...") > maxPx do
        len = len - 1
    end
    return string.sub(s, 1, math.max(1, len)) .. "..."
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
    return Telemetry.span("ipc.bridge", "open_external_isolation_app", "pz-planner-open.txt", "\229\144\145\230\161\140\233\157\162\229\143\170\232\175\187\233\154\148\231\166\187\232\136\177\229\143\145\233\128\129\229\148\164\233\134\146\228\191\161\229\143\183", {}, function(sp)
        if not getFileWriter then
            sp.status = "error"
            sp.errorMessage = "getFileWriter \228\184\141\229\143\175\231\148\168"
            return false
        end
        local writer = getFileWriter("pz-planner-open.txt", true, false)
        if writer then
            writer:write("open")
            writer:close()
            return true
        end
        sp.status = "error"
        sp.errorMessage = "\230\151\160\230\179\149\229\134\153\229\133\165\229\148\164\233\134\146\230\150\135\228\187\182"
        return false
    end)
end

local function loadPresetsFromDisk()
    return Telemetry.span("db.preset_read", "read_presets_cfg", PRESET_FILE, "\232\175\187\229\143\150\230\156\172\229\156\176\228\191\157\229\173\152\231\154\132\230\181\129\230\180\190\233\162\132\232\174\190\228\184\142\229\155\158\233\128\128\229\191\171\231\133\167", {}, function(sp)
        local presets = {}
        local order = {}
        if not getFileReader then return presets, order end
        local ok, reader = pcall(getFileReader, PRESET_FILE, true)
        if not ok or not reader then return presets, order end
        local line = reader:readLine()
        while line ~= nil do
            local sep = string.find(line, ":", 1, true)
            if sep and sep > 1 then
                local name = trimStr(string.sub(line, 1, sep - 1))
                local body = string.sub(line, sep + 1)
                if name ~= "" then
                    local ids = {}
                    for tok in string.gmatch(body, "[^;]+") do
                        local cid = trimStr(tok)
                        if cid ~= "" then table.insert(ids, cid) end
                    end
                    presets[name] = ids
                    if name ~= SNAPSHOT_KEY then
                        table.insert(order, name)
                    end
                end
            end
            line = reader:readLine()
        end
        reader:close()
        sp.attrs.preset_count = #order
        sp.attrs.has_rollback = presets[SNAPSHOT_KEY] ~= nil
        return presets, order
    end)
end

local function savePresetsToDisk(presets, order)
    return Telemetry.span("db.preset_write", "write_presets_cfg", PRESET_FILE, "\230\140\129\228\185\133\229\140\150\228\191\157\229\173\152\230\168\161\231\187\132\230\181\129\230\180\190\233\162\132\232\174\190\228\184\142\229\155\158\233\128\128\229\191\171\231\133\167", {}, function(sp)
        if not getFileWriter then
            sp.status = "error"
            sp.errorMessage = "getFileWriter \228\184\141\229\143\175\231\148\168"
            return false
        end
        local ok, writer = pcall(getFileWriter, PRESET_FILE, true, false)
        if not ok or not writer then
            sp.status = "error"
            sp.errorMessage = "\230\151\160\230\179\149\230\137\147\229\188\128\233\162\132\232\174\190\230\150\135\228\187\182\229\134\153\229\133\165"
            return false
        end
        local written = 0
        if presets[SNAPSHOT_KEY] then
            writer:write(SNAPSHOT_KEY .. ":" .. table.concat(presets[SNAPSHOT_KEY], ";") .. "\n")
            written = written + 1
        end
        local seen = { [SNAPSHOT_KEY] = true }
        for i = 1, #order do
            local name = order[i]
            if name and presets[name] and not seen[name] then
                seen[name] = true
                writer:write(name .. ":" .. table.concat(presets[name], ";") .. "\n")
                written = written + 1
            end
        end
        for name, ids in pairs(presets) do
            if not seen[name] and type(ids) == "table" then
                writer:write(name .. ":" .. table.concat(ids, ";") .. "\n")
                written = written + 1
            end
        end
        writer:close()
        sp.attrs.lines_written = written
        return true
    end)
end

-- ============================================================================
-- Custom Minimalist Save-Preset Prompt Modal
-- ============================================================================
local PresetPromptModal = ISPanel:derive("PZPlannerPresetPrompt")

function PresetPromptModal:new(parentUI, defaultName)
    local w, h = 400, 156
    local sw = getCore():getScreenWidth()
    local sh = getCore():getScreenHeight()
    local o = ISPanel:new((sw - w) / 2, (sh - h) / 2, w, h)
    setmetatable(o, self)
    self.__index = self
    o.parentUI = parentUI
    o.defaultName = defaultName or "\230\136\145\231\154\132\231\148\159\229\173\152\230\181\129\230\180\190"
    o.backgroundColor = { r = 0.08, g = 0.10, b = 0.14, a = 0.98 }
    o.borderColor = { r = 0.30, g = 0.48, b = 0.78, a = 0.90 }
    o.moveWithMouse = true
    return o
end

function PresetPromptModal:createChildren()
    ISPanel.createChildren(self)
    self.entry = ISTextEntryBox:new(self.defaultName, 20, 54, self.width - 40, 28)
    self.entry:initialise()
    self.entry:instantiate()
    self:addChild(self.entry)

    local btnSave = ISButton:new(self.width - 196, self.height - 44, 84, 28, "\228\191\157\229\173\152", self, PresetPromptModal.onConfirm)
    btnSave:initialise()
    btnSave.backgroundColor = { r = 0.14, g = 0.46, b = 0.30, a = 0.95 }
    btnSave.borderColor = { r = 0.24, g = 0.72, b = 0.48, a = 0.95 }
    self:addChild(btnSave)

    local btnCancel = ISButton:new(self.width - 102, self.height - 44, 82, 28, "\229\143\150\230\182\136", self, PresetPromptModal.onCancel)
    btnCancel:initialise()
    self:addChild(btnCancel)
end

function PresetPromptModal:prerender()
    ISPanel.prerender(self)
    self:drawText("\228\191\157\229\173\152\229\189\147\229\137\141\230\168\161\231\187\132\231\187\132\229\144\136\228\184\186\230\181\129\230\180\190\233\162\132\232\174\190", 20, 18, 0.94, 0.96, 1.0, 1.0, UIFont.Medium)
end

function PresetPromptModal:onConfirm()
    local raw = trimStr(self.entry:getText())
    raw = string.gsub(raw, "[:;\r\n]", "_")
    if raw ~= "" and raw ~= SNAPSHOT_KEY then
        self.parentUI:saveNamedPreset(raw)
    end
    self:removeFromUIManager()
end

function PresetPromptModal:onCancel()
    self:removeFromUIManager()
end

-- ============================================================================
-- Custom Two-Choice Conflict Swap Modal
-- ============================================================================
local SwapConfirmModal = ISPanel:derive("PZPlannerSwapConfirm")

function SwapConfirmModal:new(parentUI, addIds, removeIds, titleText, detailText)
    local w, h = 480, 178
    local sw = getCore():getScreenWidth()
    local sh = getCore():getScreenHeight()
    local o = ISPanel:new((sw - w) / 2, (sh - h) / 2, w, h)
    setmetatable(o, self)
    self.__index = self
    o.parentUI = parentUI
    o.addIds = addIds
    o.removeIds = removeIds
    o.titleText = titleText
    o.detailText = detailText
    o.backgroundColor = { r = 0.10, g = 0.11, b = 0.15, a = 0.98 }
    o.borderColor = { r = 0.86, g = 0.60, b = 0.18, a = 0.92 }
    o.moveWithMouse = true
    return o
end

function SwapConfirmModal:createChildren()
    ISPanel.createChildren(self)
    local btnSwap = ISButton:new(self.width - 252, self.height - 46, 144, 30, "\229\129\156\231\148\168\229\134\178\231\170\129\233\161\185\229\185\182\229\144\175\231\148\168", self, SwapConfirmModal.onSwap)
    btnSwap:initialise()
    btnSwap.backgroundColor = { r = 0.56, g = 0.38, b = 0.10, a = 0.95 }
    btnSwap.borderColor = { r = 0.90, g = 0.65, b = 0.22, a = 0.95 }
    self:addChild(btnSwap)

    local btnKeep = ISButton:new(self.width - 98, self.height - 46, 78, 30, "\228\191\157\231\149\153\231\142\176\231\138\182", self, SwapConfirmModal.onCancel)
    btnKeep:initialise()
    self:addChild(btnKeep)
end

function SwapConfirmModal:prerender()
    ISPanel.prerender(self)
    self:drawText(truncateText(UIFont.Medium, self.titleText, self.width - 36), 18, 18, 0.98, 0.82, 0.36, 1.0, UIFont.Medium)
    self:drawText(truncateText(UIFont.Small, self.detailText, self.width - 36), 18, 56, 0.86, 0.88, 0.92, 1.0, UIFont.Small)
    self:drawText("\231\130\185\229\135\187\227\128\140\229\129\156\231\148\168\229\134\178\231\170\129\233\161\185\229\185\182\229\144\175\231\148\168\227\128\141\229\176\134\232\135\170\229\138\168\229\174\140\230\136\144\230\155\191\230\141\162\228\184\142\230\139\147\230\137\145\233\135\141\230\142\146\227\128\130", 18, 84, 0.64, 0.70, 0.78, 1.0, UIFont.Small)
end

function SwapConfirmModal:onSwap()
    self.parentUI:executeSwap(self.addIds, self.removeIds)
    self:removeFromUIManager()
end

function SwapConfirmModal:onCancel()
    self:removeFromUIManager()
end

-- ============================================================================
-- Main Full-Screen Mod Manager Panel
-- ============================================================================
PZPlannerPanel = ISPanel:derive("PZPlannerPanel")
PZPlannerPanel.instance = nil

function PZPlannerPanel:new()
    local sw = getCore():getScreenWidth()
    local sh = getCore():getScreenHeight()
    local padX = math.max(24, math.floor(sw * 0.04))
    local padY = math.max(20, math.floor(sh * 0.04))
    local w = math.min(1480, sw - padX * 2)
    local h = math.min(920, sh - padY * 2)
    local o = ISPanel:new(math.floor((sw - w) / 2), math.floor((sh - h) / 2), w, h)
    setmetatable(o, self)
    self.__index = self
    o.backgroundColor = { r = 0.06, g = 0.08, b = 0.11, a = 0.96 }
    o.borderColor = { r = 0.22, g = 0.30, b = 0.42, a = 0.92 }
    o.rows = {}
    o.byId = {}
    o.selectedSet = {}
    o.manualOrder = {}
    o.solvedOrder = {}
    o.cycleTrail = nil
    o.hints = { bridgePatches = {}, softOrderEdges = {}, inferredClashes = {} }
    o.missingMap = {}
    o.liveTitles = {}
    o.presets = {}
    o.presetOrder = {}
    o.viewMode = "main" -- "main" | "triage" | "missing" | "diag"
    o.triageState = nil
    o.triageEval = nil
    o.statusToast = ""
    o.statusToastColor = { r = 0.45, g = 0.88, b = 0.62 }
    return o
end

function PZPlannerPanel:setToast(msg, isWarn)
    self.statusToast = tostring(msg or "")
    if isWarn then
        self.statusToastColor = { r = 0.96, g = 0.72, b = 0.28 }
    else
        self.statusToastColor = { r = 0.42, g = 0.90, b = 0.60 }
    end
end

function PZPlannerPanel:createChildren()
    ISPanel.createChildren(self)

    local topY = 12
    local btnH = 28
    local rightX = self.width - 14

    -- Close Button
    rightX = rightX - 68
    self.btnClose = ISButton:new(rightX, topY, 68, btnH, "\229\133\179\233\151\173", self, PZPlannerPanel.onClose)
    self.btnClose:initialise()
    self:addChild(self.btnClose)

    -- Primary Apply & Reload Button
    rightX = rightX - 8 - 126
    self.btnApply = ISButton:new(rightX, topY, 126, btnH, "\226\156\147 \229\186\148\231\148\168\229\185\182\233\135\141\232\189\189", self, PZPlannerPanel.onApplyChanges)
    self.btnApply:initialise()
    self.btnApply.backgroundColor = { r = 0.12, g = 0.48, b = 0.30, a = 0.96 }
    self.btnApply.borderColor = { r = 0.26, g = 0.82, b = 0.52, a = 0.98 }
    self:addChild(self.btnApply)

    -- Diagnostics Waterfall Button
    rightX = rightX - 8 - 88
    self.btnDiag = ISButton:new(rightX, topY, 88, btnH, "\233\147\190\232\183\175\232\175\138\230\150\173", self, PZPlannerPanel.onToggleDiag)
    self.btnDiag:initialise()
    self:addChild(self.btnDiag)

    -- Missing Dependencies Resolver Button
    rightX = rightX - 8 - 108
    self.btnMissing = ISButton:new(rightX, topY, 108, btnH, "\232\161\165\233\189\144\231\188\186\229\164\177\229\137\141\231\189\174", self, PZPlannerPanel.onOpenMissingView)
    self.btnMissing:initialise()
    self:addChild(self.btnMissing)

    -- 3-Bucket Bulk Triage Button
    rightX = rightX - 8 - 118
    self.btnTriage = ISButton:new(rightX, topY, 118, btnH, "\230\137\185\233\135\143\232\175\149\230\139\188\230\156\170\229\144\175\231\148\168", self, PZPlannerPanel.onRunBulkTriage)
    self.btnTriage:initialise()
    self.btnTriage.backgroundColor = { r = 0.14, g = 0.26, b = 0.46, a = 0.95 }
    self.btnTriage.borderColor = { r = 0.30, g = 0.54, b = 0.88, a = 0.95 }
    self:addChild(self.btnTriage)

    -- Optional External Isolation Bridge Button (shown when Python bridge is running)
    if isExternalBridgeAlive() then
        rightX = rightX - 8 - 98
        self.btnBridge = ISButton:new(rightX, topY, 98, btnH, "\229\164\150\233\131\168\233\154\148\231\166\187\232\136\177", self, PZPlannerPanel.onOpenExternal)
        self.btnBridge:initialise()
        self:addChild(self.btnBridge)
    end

    -- Preset Controls (Left-Center of Top Bar)
    local presetX = 168
    self.presetCombo = ISComboBox:new(presetX, topY, 168, btnH, self, PZPlannerPanel.onPresetSelected)
    self.presetCombo:initialise()
    self:addChild(self.presetCombo)

    self.btnSavePreset = ISButton:new(presetX + 174, topY, 74, btnH, "\229\173\152\228\184\186\230\181\129\230\180\190", self, PZPlannerPanel.onPromptSavePreset)
    self.btnSavePreset:initialise()
    self:addChild(self.btnSavePreset)

    self.btnRollback = ISButton:new(presetX + 254, topY, 78, btnH, "\229\155\158\233\128\128\228\184\138\230\172\161", self, PZPlannerPanel.onRollbackSnapshot)
    self.btnRollback:initialise()
    self:addChild(self.btnRollback)

    -- Main Split Panes Geometry
    local bodyTop = 54
    local bodyH = self.height - bodyTop - 36
    local leftW = math.floor((self.width - 36) * 0.58)
    local rightPaneX = 14 + leftW + 8
    local rightW = self.width - rightPaneX - 14

    self.leftX = 14
    self.leftW = leftW
    self.rightX = rightPaneX
    self.rightW = rightW
    self.bodyTop = bodyTop
    self.bodyH = bodyH

    -- Filter Row on Left Pane
    local filterY = bodyTop + 6
    local catW = 146
    local statW = 122
    local searchW = math.max(120, leftW - catW - statW - 16)

    self.searchEntry = ISTextEntryBox:new("", self.leftX, filterY, searchW, 26)
    self.searchEntry:initialise()
    self.searchEntry:instantiate()
    if self.searchEntry.setClearButton then self.searchEntry:setClearButton(true) end
    if self.searchEntry.javaObject and self.searchEntry.javaObject.setPlaceholderText then
        self.searchEntry.javaObject:setPlaceholderText("\230\144\156\231\180\162\230\168\161\231\187\132\229\144\141\231\167\176 / ModID / \229\183\165\229\157\138ID...")
    end
    self.searchEntry.target = self
    self.searchEntry.onTextChangeFunction = PZPlannerPanel.onFilterChanged
    self:addChild(self.searchEntry)

    self.catCombo = ISComboBox:new(self.leftX + searchW + 8, filterY, catW, 26, self, PZPlannerPanel.onFilterChanged)
    self.catCombo:initialise()
    self.catCombo:addOptionWithData("\229\133\168\233\131\168\229\136\134\231\177\187 (9)", "")
    for i = 1, #Categories.LIST do
        local c = Categories.LIST[i]
        self.catCombo:addOptionWithData("[" .. c.short .. "] " .. c.label, c.id)
    end
    self:addChild(self.catCombo)

    self.stateCombo = ISComboBox:new(self.leftX + searchW + 8 + catW + 8, filterY, statW, 26, self, PZPlannerPanel.onFilterChanged)
    self.stateCombo:initialise()
    self.stateCombo:addOptionWithData("\229\133\168\233\131\168\231\138\182\230\128\129", "all")
    self.stateCombo:addOptionWithData("\228\187\133\229\183\178\229\144\175\231\148\168", "on")
    self.stateCombo:addOptionWithData("\228\187\133\230\156\170\229\144\175\231\148\168", "off")
    self.stateCombo:addOptionWithData("\231\188\186\229\137\141\231\189\174/\229\188\130\229\184\184", "warn")
    self:addChild(self.stateCombo)

    -- Catalog ListBox (Left)
    local listY = filterY + 34
    local listH = bodyH - 40
    self.catalogList = ISScrollingListBox:new(self.leftX, listY, leftW, listH)
    self.catalogList:initialise()
    self.catalogList:instantiate()
    self.catalogList.itemheight = 44
    self.catalogList.font = UIFont.Small
    self.catalogList.backgroundColor = { r = 0.08, g = 0.10, b = 0.14, a = 0.92 }
    self.catalogList.borderColor = { r = 0.18, g = 0.24, b = 0.34, a = 0.90 }
    self.catalogList.doDrawItem = PZPlannerPanel.drawCatalogItem
    self.catalogList.onMouseDown = PZPlannerPanel.onCatalogMouseDown
    self.catalogList.parentUI = self
    self:addChild(self.catalogList)

    -- Right Pane Header Controls (Order List)
    self.btnAutoSort = ISButton:new(self.rightX + rightW - 166, filterY, 80, 26, "\230\153\186\232\131\189\233\135\141\230\142\146", self, PZPlannerPanel.onAutoSortOrder)
    self.btnAutoSort:initialise()
    self:addChild(self.btnAutoSort)

    self.btnResetMinimal = ISButton:new(self.rightX + rightW - 80, filterY, 80, 26, "\228\187\133\231\149\153\231\174\161\231\144\134\229\153\168", self, PZPlannerPanel.onKeepSuiteOnly)
    self.btnResetMinimal:initialise()
    self:addChild(self.btnResetMinimal)

    self.orderList = ISScrollingListBox:new(self.rightX, listY, rightW, listH)
    self.orderList:initialise()
    self.orderList:instantiate()
    self.orderList.itemheight = 36
    self.orderList.font = UIFont.Small
    self.orderList.backgroundColor = { r = 0.08, g = 0.10, b = 0.14, a = 0.92 }
    self.orderList.borderColor = { r = 0.18, g = 0.24, b = 0.34, a = 0.90 }
    self.orderList.doDrawItem = PZPlannerPanel.drawOrderItem
    self.orderList.onMouseDown = PZPlannerPanel.onOrderMouseDown
    self.orderList.parentUI = self
    self:addChild(self.orderList)

    -- Secondary Full-Width Overlay Sub-View (for Bulk Triage / Missing Deps / Diagnostics Waterfall)
    self.subActionPrimary = ISButton:new(self.width - 246, filterY, 146, 26, "\226\156\147 \228\184\128\233\148\174\229\185\182\229\133\165\233\128\137\228\184\173\230\150\185\230\161\136", self, PZPlannerPanel.onSubPrimaryAction)
    self.subActionPrimary:initialise()
    self.subActionPrimary.backgroundColor = { r = 0.12, g = 0.48, b = 0.30, a = 0.96 }
    self.subActionPrimary.borderColor = { r = 0.26, g = 0.82, b = 0.52, a = 0.98 }
    self.subActionPrimary:setVisible(false)
    self:addChild(self.subActionPrimary)

    self.subActionBack = ISButton:new(self.width - 92, filterY, 78, 26, "\232\191\148\229\155\158\229\136\151\232\161\168", self, PZPlannerPanel.onBackToMain)
    self.subActionBack:initialise()
    self.subActionBack:setVisible(false)
    self:addChild(self.subActionBack)

    self.subList = ISScrollingListBox:new(14, listY, self.width - 28, listH)
    self.subList:initialise()
    self.subList:instantiate()
    self.subList.itemheight = 44
    self.subList.font = UIFont.Small
    self.subList.backgroundColor = { r = 0.07, g = 0.09, b = 0.13, a = 0.96 }
    self.subList.borderColor = { r = 0.22, g = 0.30, b = 0.44, a = 0.92 }
    self.subList.doDrawItem = PZPlannerPanel.drawSubItem
    self.subList.onMouseDown = PZPlannerPanel.onSubMouseDown
    self.subList.parentUI = self
    self.subList:setVisible(false)
    self:addChild(self.subList)

    self:reloadAll()
end

function PZPlannerPanel:setViewMode(mode)
    self.viewMode = mode
    local isMain = (mode == "main")
    self.searchEntry:setVisible(isMain)
    self.catCombo:setVisible(isMain)
    self.stateCombo:setVisible(isMain)
    self.catalogList:setVisible(isMain)
    self.btnAutoSort:setVisible(isMain)
    self.btnResetMinimal:setVisible(isMain)
    self.orderList:setVisible(isMain)

    self.subList:setVisible(not isMain)
    self.subActionBack:setVisible(not isMain)
    if mode == "triage" then
        self.subActionPrimary:setTitle("\226\156\147 \228\184\128\233\148\174\229\185\182\229\133\165\233\128\137\228\184\173\230\150\185\230\161\136")
        self.subActionPrimary:setVisible(true)
    elseif mode == "diag" then
        self.subActionPrimary:setTitle("\229\175\188\229\135\186\232\175\138\230\150\173 JSON")
        self.subActionPrimary:setVisible(true)
    else
        self.subActionPrimary:setVisible(false)
    end
end

function PZPlannerPanel:reloadAll()
    Telemetry.span("ui.open", "reload_planner_workspace", "default", "\229\136\157\229\167\139\229\140\150\230\168\161\231\187\132\231\155\174\229\189\149\227\128\129\228\190\157\232\181\150\230\142\168\230\150\173\228\184\142\233\162\132\232\174\190\229\136\151\232\161\168", {}, function()
        self.rows, self.byId, self.manualOrder = Solver.scanCatalog("default")
        self.hints = Solver.inferRelations(self.rows, self.byId)
        self.selectedSet = {}
        for i = 1, #self.manualOrder do
            local mid = self.manualOrder[i]
            if self.byId[mid] and self.byId[mid].available then
                self.selectedSet[mid] = true
            end
        end
        -- Keep installed manager suite enabled by default so ResetLua preserves the in-game button
        for suiteId, _ in pairs(SUITE_MOD_IDS) do
            if self.byId[suiteId] and self.byId[suiteId].available then
                self.selectedSet[suiteId] = true
            end
        end
        self.presets, self.presetOrder = loadPresetsFromDisk()
        self:refreshPresetCombo()
        self:recomputePlan()
        self:refreshLists()
    end)
end

function PZPlannerPanel:refreshPresetCombo()
    self.presetCombo:clear()
    self.presetCombo.selected = 0
    self.presetCombo:addOptionWithData("\229\136\135\230\141\162\230\181\129\230\180\190\233\162\132\232\174\190...", "")
    for i = 1, #self.presetOrder do
        local name = self.presetOrder[i]
        local count = self.presets[name] and #self.presets[name] or 0
        self.presetCombo:addOptionWithData(name .. " (" .. tostring(count) .. ")", name)
    end
    self.btnRollback:setEnable(self.presets[SNAPSHOT_KEY] ~= nil)
end

function PZPlannerPanel:orderedRowsForPlan()
    -- Respect manualOrder priority when unconstrained, falling back to category order
    local rank = {}
    for i = 1, #self.manualOrder do
        rank[self.manualOrder[i]] = i
    end
    local copy = {}
    for i = 1, #self.rows do copy[i] = self.rows[i] end
    table.sort(copy, function(a, b)
        local ra, rb = rank[a.id], rank[b.id]
        if ra and rb then return ra < rb end
        if ra then return true end
        if rb then return false end
        local ca = Categories.getMeta(a.category).order
        local cb = Categories.getMeta(b.category).order
        if ca ~= cb then return ca < cb end
        return string.lower(a.name) < string.lower(b.name)
    end)
    return copy
end

function PZPlannerPanel:recomputePlan()
    -- Compute missing prerequisites across all mods & active mods
    self.missingMap = {}
    self.activeMissingList = {}
    local activeMissingSeen = {}
    for i = 1, #self.rows do
        local r = self.rows[i]
        local miss = {}
        for j = 1, #r.requires do
            local req = r.requires[j]
            if not self.byId[req] or not self.byId[req].available then
                table.insert(miss, req)
                if self.selectedSet[r.id] and not activeMissingSeen[req] then
                    activeMissingSeen[req] = true
                    table.insert(self.activeMissingList, { modId = req, parentName = r.name })
                end
            end
        end
        if #miss > 0 then
            self.missingMap[r.id] = miss
        end
    end

    local rankedRows = self:orderedRowsForPlan()
    local res = Solver.arrange(rankedRows, self.selectedSet, self.hints.softOrderEdges)
    if res.order then
        self.solvedOrder = res.order
        self.cycleTrail = nil
        self.manualOrder = res.order
    else
        self.cycleTrail = res.cycle
        local fallback = {}
        for i = 1, #rankedRows do
            if self.selectedSet[rankedRows[i].id] then
                table.insert(fallback, rankedRows[i].id)
            end
        end
        self.solvedOrder = fallback
    end

    if #self.activeMissingList > 0 then
        self.btnMissing:setTitle("\231\188\186\229\137\141\231\189\174 (" .. tostring(#self.activeMissingList) .. ")")
        self.btnMissing.borderColor = { r = 0.92, g = 0.62, b = 0.18, a = 0.95 }
    else
        self.btnMissing:setTitle("\232\161\165\233\189\144\231\188\186\229\164\177\229\137\141\231\189\174")
        self.btnMissing.borderColor = { r = 0.40, g = 0.45, b = 0.55, a = 0.70 }
    end
end

function PZPlannerPanel:refreshLists()
    -- 1. Left Catalog List
    local q = string.lower(trimStr(self.searchEntry:getText()))
    local catFilter = self.catCombo:getOptionData(self.catCombo.selected) or ""
    local stFilter = self.stateCombo:getOptionData(self.stateCombo.selected) or "all"

    local prevCatScroll = self.catalogList:getYScroll()
    self.catalogList:clear()
    for i = 1, #self.rows do
        local r = self.rows[i]
        local isOn = self.selectedSet[r.id] == true
        local hasWarn = (not r.available) or (self.missingMap[r.id] ~= nil)
        local match = true
        if catFilter ~= "" and r.category ~= catFilter then match = false end
        if stFilter == "on" and not isOn then match = false end
        if stFilter == "off" and isOn then match = false end
        if stFilter == "warn" and not hasWarn then match = false end
        if match and q ~= "" then
            local hay = string.lower(r.name .. " " .. r.id .. " " .. r.workshopId)
            if not string.find(hay, q, 1, true) then match = false end
        end
        if match then
            self.catalogList:addItem(r.name, r)
        end
    end
    self.catalogList:setYScroll(prevCatScroll)

    -- 2. Right Solved Order List
    local prevOrdScroll = self.orderList:getYScroll()
    self.orderList:clear()
    for idx = 1, #self.solvedOrder do
        local mid = self.solvedOrder[idx]
        local r = self.byId[mid]
        if r then
            self.orderList:addItem(r.name, { rank = idx, row = r })
        end
    end
    self.orderList:setYScroll(prevOrdScroll)
end

-- ============================================================================
-- Custom Row Drawing & Click Hit-Zones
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
    local miss = ui.missingMap[r.id]

    if isOn then
        list:drawRect(0, y, w, h - 1, 0.22, 0.10, 0.34, 0.22)
    elseif list.mouseoverselected == item.index and list:isMouseOver() and not list:isMouseOverScrollBar() then
        list:drawRect(0, y, w, h - 1, 0.28, 0.18, 0.24, 0.34)
    elseif alt then
        list:drawRect(0, y, w, h - 1, 0.18, 0.10, 0.13, 0.18)
    end
    list:drawRectBorder(0, y, w, h, 0.35, 0.20, 0.26, 0.36)

    -- Colored Category Badge
    local cat = Categories.getMeta(r.category)
    list:drawRect(8, y + 10, 44, 24, 0.25, cat.r, cat.g, cat.b)
    list:drawRectBorder(8, y + 10, 44, 24, 0.85, cat.r, cat.g, cat.b)
    list:drawText(cat.short, 16, y + 14, math.min(1, cat.r + 0.22), math.min(1, cat.g + 0.22), math.min(1, cat.b + 0.22), 1.0, UIFont.Small)

    -- Mod Name & Subtitle
    local textMaxW = w - 60 - 118
    list:drawText(truncateText(UIFont.Small, r.name, textMaxW), 60, y + 5, 0.95, 0.97, 1.0, 1.0, UIFont.Small)

    local sub = "ID: " .. r.id
    local sr, sg, sb = 0.56, 0.62, 0.72
    if not r.available then
        sub = "\231\137\136\230\156\172\228\184\141\229\133\188\229\174\185\229\189\147\229\137\141\230\184\184\230\136\143"
        sr, sg, sb = 0.92, 0.38, 0.38
    elseif miss and #miss > 0 then
        sub = "\231\188\186\229\137\141\231\189\174: " .. table.concat(miss, ", ")
        sr, sg, sb = 0.95, 0.68, 0.24
    elseif #r.requires > 0 then
        sub = sub .. "  |  \229\137\141\231\189\174 " .. tostring(#r.requires) .. " \233\161\185\229\183\178\229\176\177\231\187\170"
    end
    list:drawText(truncateText(UIFont.Small, sub, textMaxW), 60, y + 23, sr, sg, sb, 1.0, UIFont.Small)

    -- Right Action Pill
    local pillW = 98
    local pillX = w - pillW - 10
    local pillY = y + 9
    local pillH = 26
    if not r.available then
        list:drawRect(pillX, pillY, pillW, pillH, 0.25, 0.55, 0.18, 0.18)
        list:drawRectBorder(pillX, pillY, pillW, pillH, 0.65, 0.80, 0.28, 0.28)
        list:drawText("\228\184\141\229\143\175\231\148\168", pillX + 28, pillY + 5, 0.92, 0.48, 0.48, 1.0, UIFont.Small)
    elseif miss and #miss > 0 then
        list:drawRect(pillX, pillY, pillW, pillH, 0.35, 0.68, 0.44, 0.10)
        list:drawRectBorder(pillX, pillY, pillW, pillH, 0.90, 0.95, 0.68, 0.22)
        list:drawText("\232\174\162\233\152\133\229\137\141\231\189\174", pillX + 20, pillY + 5, 1.0, 0.86, 0.38, 1.0, UIFont.Small)
    elseif isOn then
        list:drawRect(pillX, pillY, pillW, pillH, 0.42, 0.12, 0.52, 0.32)
        list:drawRectBorder(pillX, pillY, pillW, pillH, 0.92, 0.26, 0.84, 0.54)
        list:drawText("\226\156\147 \229\183\178\229\144\175\231\148\168", pillX + 20, pillY + 5, 0.72, 1.0, 0.82, 1.0, UIFont.Small)
    else
        list:drawRect(pillX, pillY, pillW, pillH, 0.32, 0.16, 0.24, 0.38)
        list:drawRectBorder(pillX, pillY, pillW, pillH, 0.80, 0.36, 0.52, 0.76)
        list:drawText("+ \229\144\175\231\148\168", pillX + 28, pillY + 5, 0.86, 0.92, 1.0, 1.0, UIFont.Small)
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
    -- Clicking the right action pill (or anywhere on the row for fast 1-click brick toggling)
    if x >= w - 116 or x >= 8 then
        ui:toggleCatalogMod(r)
    end
end

function PZPlannerPanel.drawOrderItem(list, y, item, alt)
    local h = item.height or list.itemheight
    if (y + list:getYScroll() + h < 0) or (y + list:getYScroll() >= list.height) then
        return y + h
    end
    local payload = item.item
    local r = payload.row
    local rank = payload.rank
    local w = list:getWidth() - (list:isVScrollBarVisible() and 13 or 0)

    if list.mouseoverselected == item.index and list:isMouseOver() and not list:isMouseOverScrollBar() then
        list:drawRect(0, y, w, h - 1, 0.26, 0.18, 0.24, 0.34)
    elseif alt then
        list:drawRect(0, y, w, h - 1, 0.16, 0.10, 0.13, 0.18)
    end
    list:drawRectBorder(0, y, w, h, 0.30, 0.18, 0.24, 0.34)

    local cat = Categories.getMeta(r.category)
    list:drawText("#" .. tostring(rank), 8, y + 9, 0.56, 0.66, 0.80, 1.0, UIFont.Small)
    list:drawText("[" .. cat.short .. "]", 44, y + 9, math.min(1, cat.r + 0.2), math.min(1, cat.g + 0.2), math.min(1, cat.b + 0.2), 1.0, UIFont.Small)

    local nameMaxW = w - 92 - 96
    list:drawText(truncateText(UIFont.Small, r.name, nameMaxW), 88, y + 9, 0.94, 0.96, 1.0, 1.0, UIFont.Small)

    -- [<U+2191>] [<U+2193>] [<U+00D7>] mini buttons
    local bx = w - 90
    list:drawRect(bx, y + 6, 24, 24, 0.30, 0.16, 0.22, 0.32)
    list:drawRectBorder(bx, y + 6, 24, 24, 0.70, 0.32, 0.42, 0.58)
    list:drawText("\226\134\145", bx + 8, y + 9, 0.85, 0.90, 1.0, 1.0, UIFont.Small)

    list:drawRect(bx + 28, y + 6, 24, 24, 0.30, 0.16, 0.22, 0.32)
    list:drawRectBorder(bx + 28, y + 6, 24, 24, 0.70, 0.32, 0.42, 0.58)
    list:drawText("\226\134\147", bx + 36, y + 9, 0.85, 0.90, 1.0, 1.0, UIFont.Small)

    list:drawRect(bx + 56, y + 6, 26, 24, 0.32, 0.48, 0.16, 0.18)
    list:drawRectBorder(bx + 56, y + 6, 26, 24, 0.75, 0.82, 0.30, 0.32)
    list:drawText("\195\151", bx + 65, y + 9, 1.0, 0.65, 0.65, 1.0, UIFont.Small)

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
    local bx = w - 90
    if x >= bx and x < bx + 26 then
        ui:nudgeOrder(rowIdx, -1)
    elseif x >= bx + 28 and x < bx + 54 then
        ui:nudgeOrder(rowIdx, 1)
    elseif x >= bx + 56 then
        ui:disableModWithDependents(payload.row.id)
    end
end

-- ============================================================================
-- Brick Toggle, Dependency Closure, Bridge Auto-Snap & Clash Swap
-- ============================================================================
function PZPlannerPanel:openMissingDependencyInSteam(modId)
    if okIdx and WorkshopIndex then
        local hit = WorkshopIndex.resolveModId(modId)
        if hit and hit.workshopId then
            WorkshopIndex.openWorkshopItem(hit.workshopId)
            self:setToast("\229\183\178\229\156\168 Steam \232\166\134\231\155\150\229\177\130\230\137\147\229\188\128\229\137\141\231\189\174\227\128\140" .. modId .. "\227\128\141(\229\183\165\229\157\138 ID: " .. hit.workshopId .. ")", false)
            return
        end
        WorkshopIndex.openWorkshopSearch(modId)
        self:setToast("\229\183\178\230\137\147\229\188\128 Steam \229\183\165\229\157\138\230\144\156\231\180\162\231\188\186\229\164\177\229\137\141\231\189\174\239\188\154" .. modId, false)
    end
end

function PZPlannerPanel:toggleCatalogMod(r)
    if not r or not r.available then return end
    local miss = self.missingMap[r.id]
    if miss and #miss > 0 then
        self:openMissingDependencyInSteam(miss[1])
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
                    self:openMissingDependencyInSteam(dep)
                    return
                end
                if not toAdd[dep] then
                    toAdd[dep] = true
                    table.insert(queue, dep)
                end
            end
        end
    end

    -- Check direct & symmetric clashes against currently enabled mods
    local clashActive = {}
    for addId, _ in pairs(toAdd) do
        local ar = self.byId[addId]
        if ar then
            for i = 1, #ar.clashes do
                local cid = ar.clashes[i]
                if self.selectedSet[cid] and not toAdd[cid] then
                    clashActive[cid] = true
                end
            end
        end
    end
    for actId, _ in pairs(self.selectedSet) do
        if not toAdd[actId] and self.byId[actId] then
            local ar = self.byId[actId]
            for i = 1, #ar.clashes do
                if toAdd[ar.clashes[i]] then
                    clashActive[actId] = true
                end
            end
        end
    end
    for i = 1, #(self.hints.inferredClashes or {}) do
        local ic = self.hints.inferredClashes[i]
        if toAdd[ic.a] and self.selectedSet[ic.b] and not toAdd[ic.b] then clashActive[ic.b] = true end
        if toAdd[ic.b] and self.selectedSet[ic.a] and not toAdd[ic.a] then clashActive[ic.a] = true end
    end

    local removeList = {}
    local removeNames = {}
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
            "\229\143\145\231\142\176\228\186\146\230\150\165\229\134\178\231\170\129\239\188\154\230\152\175\229\144\166\229\136\135\230\141\162\228\184\186\227\128\140" .. r.name .. "\227\128\141\239\188\159",
            "\228\184\142\229\189\147\229\137\141\229\183\178\229\144\175\231\148\168\231\154\132\227\128\140" .. table.concat(removeNames, "\227\128\129") .. "\227\128\141\228\186\146\230\150\165"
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

    -- Auto-snap Compatibility Bridge Patches if all parents are now active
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

    self:recomputePlan()
    self:refreshLists()
    local msg = "\229\183\178\229\144\175\231\148\168\227\128\140" .. r.name .. "\227\128\141"
    if autoDeps > 0 then msg = msg .. "\239\188\136\232\135\170\229\138\168\232\161\165\233\189\144 " .. tostring(autoDeps) .. " \233\161\185\229\137\141\231\189\174\239\188\137" end
    if snapped > 0 then msg = msg .. "\239\188\136\232\135\170\229\138\168\230\140\130\232\189\189 " .. tostring(snapped) .. " \233\161\185\229\133\188\229\174\185\232\161\165\228\184\129\239\188\137" end
    self:setToast(msg, false)
end

function PZPlannerPanel:executeSwap(addIds, removeIds)
    for i = 1, #removeIds do
        self:collectAndRemoveDependents(removeIds[i])
    end
    for i = 1, #addIds do
        self.selectedSet[addIds[i]] = true
    end
    self:recomputePlan()
    self:refreshLists()
    self:setToast("\229\183\178\229\174\140\230\136\144\228\186\146\230\150\165\230\155\191\230\141\162\229\185\182\232\135\170\229\138\168\233\135\141\230\142\146\229\138\160\232\189\189\233\161\186\229\186\143", false)
end

function PZPlannerPanel:collectAndRemoveDependents(rootId)
    local dropped = { [rootId] = true }
    local changed = true
    while changed do
        changed = false
        for mid, _ in pairs(self.selectedSet) do
            if not dropped[mid] and self.byId[mid] then
                local reqs = self.byId[mid].requires
                for i = 1, #reqs do
                    if dropped[reqs[i]] then
                        dropped[mid] = true
                        changed = true
                        break
                    end
                end
            end
        end
    end
    local count = 0
    for mid, _ in pairs(dropped) do
        if self.selectedSet[mid] then
            self.selectedSet[mid] = nil
            count = count + 1
        end
    end
    return count
end

function PZPlannerPanel:disableModWithDependents(modId)
    local removed = self:collectAndRemoveDependents(modId)
    self:recomputePlan()
    self:refreshLists()
    local name = self.byId[modId] and self.byId[modId].name or modId
    if removed > 1 then
        self:setToast("\229\183\178\229\129\156\231\148\168\227\128\140" .. name .. "\227\128\141\229\143\138\228\190\157\232\181\150\229\174\131\231\154\132 " .. tostring(removed - 1) .. " \233\161\185\229\173\144\230\168\161\231\187\132", false)
    else
        self:setToast("\229\183\178\229\129\156\231\148\168\227\128\140" .. name .. "\227\128\141", false)
    end
end

function PZPlannerPanel:nudgeOrder(idx, delta)
    local targetIdx = idx + delta
    if targetIdx < 1 or targetIdx > #self.solvedOrder then return end
    local trial = {}
    for i = 1, #self.solvedOrder do trial[i] = self.solvedOrder[i] end
    trial[idx], trial[targetIdx] = trial[targetIdx], trial[idx]
    self.manualOrder = trial
    self:recomputePlan()
    self:refreshLists()
    if self.solvedOrder[targetIdx] == trial[targetIdx] then
        self:setToast("\229\183\178\232\176\131\230\149\180\229\138\160\232\189\189\233\161\186\229\186\143", false)
    else
        self:setToast("\229\143\151\229\137\141\231\189\174\228\190\157\232\181\150\231\186\166\230\157\159\228\191\157\230\138\164\239\188\140\232\175\165\230\168\161\231\187\132\229\191\133\233\161\187\228\189\141\228\186\142\229\133\182\229\137\141\231\189\174\228\185\139\229\144\142", true)
    end
end

function PZPlannerPanel:onFilterChanged()
    self:refreshLists()
end

function PZPlannerPanel:onAutoSortOrder()
    self.manualOrder = {}
    self:recomputePlan()
    self:refreshLists()
    self:setToast("\229\183\178\230\140\137\229\137\141\231\189\174\230\161\134\230\158\182\228\188\152\229\133\136\227\128\129\230\177\137\229\140\150\232\161\165\228\184\129\231\189\174\229\144\142\229\174\140\230\136\144\230\139\147\230\137\145\233\135\141\230\142\146", false)
end

function PZPlannerPanel:onKeepSuiteOnly()
    self.selectedSet = {}
    for suiteId, _ in pairs(SUITE_MOD_IDS) do
        if self.byId[suiteId] and self.byId[suiteId].available then
            self.selectedSet[suiteId] = true
        end
    end
    self:recomputePlan()
    self:refreshLists()
    self:setToast("\229\183\178\230\184\133\231\169\186\231\172\172\228\184\137\230\150\185\230\168\161\231\187\132\239\188\136\228\187\133\228\191\157\231\149\153\230\168\161\231\187\132\231\174\161\231\144\134\229\153\168\229\165\151\228\187\182\239\188\137", false)
end

-- ============================================================================
-- Sub-Views: 3-Bucket Bulk Triage | Missing Deps | End-to-End Diagnostics
-- ============================================================================
function PZPlannerPanel:onRunBulkTriage()
    local baseList = {}
    local incoming = {}
    for i = 1, #self.rows do
        local r = self.rows[i]
        if self.selectedSet[r.id] then
            table.insert(baseList, r.id)
        else
            table.insert(incoming, r.id)
        end
    end
    if #incoming == 0 then
        self:setToast("\229\189\147\229\137\141\230\137\128\230\156\137\229\143\175\231\148\168\230\168\161\231\187\132\229\157\135\229\183\178\229\144\175\231\148\168\239\188\140\230\151\160\233\156\128\230\137\185\233\135\143\232\175\149\230\139\188", false)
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
            index = i,
            card = yCard,
            choiceText = opt.label .. "  [\231\130\185\229\135\187\229\136\135\230\141\162\230\150\185\230\161\136 " .. tostring(yCard.selectedIdx) .. "/" .. tostring(#yCard.options) .. "]"
        })
    end

    for i = 1, #st.greenIds do
        local gid = st.greenIds[i]
        local r = self.byId[gid]
        self.subList:addItem(r and r.name or gid, {
            kind = "green",
            id = gid,
            name = r and r.name or gid,
            sub = "\233\155\182\229\134\178\231\170\129\231\155\180\232\163\133 \194\183 \231\130\185\229\135\187\229\185\182\229\133\165\229\144\142\229\176\134\232\135\170\229\138\168\230\140\137\230\139\147\230\137\145\228\189\141\231\189\174\230\140\130\232\189\189"
        })
    end

    for i = 1, #st.red do
        local item = st.red[i]
        self.subList:addItem(item.name, {
            kind = "red",
            item = item
        })
    end
end

function PZPlannerPanel:onOpenMissingView()
    self:setViewMode("missing")
    self.subList:clear()

    -- Gather missing prerequisites across all installed mods (active ones first)
    local entries = {}
    local seen = {}
    for i = 1, #self.rows do
        local r = self.rows[i]
        if self.selectedSet[r.id] and self.missingMap[r.id] then
            for _, dep in ipairs(self.missingMap[r.id]) do
                if not seen[dep] then
                    seen[dep] = { modId = dep, parents = { r.name }, activeParent = true }
                    table.insert(entries, seen[dep])
                else
                    table.insert(seen[dep].parents, r.name)
                end
            end
        end
    end
    for i = 1, #self.rows do
        local r = self.rows[i]
        if not self.selectedSet[r.id] and self.missingMap[r.id] then
            for _, dep in ipairs(self.missingMap[r.id]) do
                if not seen[dep] then
                    seen[dep] = { modId = dep, parents = { r.name }, activeParent = false }
                    table.insert(entries, seen[dep])
                else
                    if #seen[dep].parents < 3 then table.insert(seen[dep].parents, r.name) end
                end
            end
        end
    end

    local queryWids = {}
    for i = 1, #entries do
        local e = entries[i]
        local hit = (okIdx and WorkshopIndex) and WorkshopIndex.resolveModId(e.modId) or nil
        e.workshopId = hit and hit.workshopId or ""
        e.subscriptions = hit and hit.subscriptions or 0
        if e.workshopId ~= "" then table.insert(queryWids, e.workshopId) end
        self.subList:addItem(e.modId, { kind = "missing", entry = e })
    end

    if #entries == 0 then
        self.subList:addItem("\229\189\147\229\137\141\230\156\172\229\156\176\230\137\128\230\156\137\230\168\161\231\187\132\231\154\132\229\137\141\231\189\174\228\190\157\232\181\150\229\157\135\229\183\178\233\189\144\229\133\168\239\188\129", { kind = "info", sub = "\230\151\160\233\156\128\233\162\157\229\164\150\232\174\162\233\152\133\229\137\141\231\189\174\230\168\161\231\187\132" })
    elseif okIdx and WorkshopIndex and #queryWids > 0 then
        WorkshopIndex.queryLiveDetails(queryWids, function(liveMap)
            for wid, meta in pairs(liveMap or {}) do
                self.liveTitles[wid] = meta.title
            end
        end)
    end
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
        local s = summary[i]
        self.subList:addItem(s.category, {
            kind = "diag_summary",
            stat = s
        })
    end
    for i = #Telemetry.traces, 1, -1 do
        local tr = Telemetry.traces[i]
        for j = 1, #(tr.spans or {}) do
            local sp = tr.spans[j]
            self.subList:addItem(sp.name, {
                kind = "diag_span",
                trace = tr,
                span = sp
            })
        end
    end
end

function PZPlannerPanel.drawSubItem(list, y, item, alt)
    local h = item.height or list.itemheight
    if (y + list:getYScroll() + h < 0) or (y + list:getYScroll() >= list.height) then
        return y + h
    end
    local ui = list.parentUI
    local p = item.item
    local w = list:getWidth() - (list:isVScrollBarVisible() and 13 or 0)

    if list.mouseoverselected == item.index and list:isMouseOver() and not list:isMouseOverScrollBar() then
        list:drawRect(0, y, w, h - 1, 0.28, 0.18, 0.24, 0.36)
    elseif alt then
        list:drawRect(0, y, w, h - 1, 0.16, 0.10, 0.13, 0.18)
    end
    list:drawRectBorder(0, y, w, h, 0.35, 0.20, 0.26, 0.36)

    if p.kind == "yellow" then
        list:drawRect(8, y + 9, 76, 26, 0.32, 0.86, 0.62, 0.12)
        list:drawRectBorder(8, y + 9, 76, 26, 0.90, 0.95, 0.72, 0.24)
        list:drawText("\226\150\178 \228\186\140\233\128\137\228\184\128", 16, y + 14, 1.0, 0.86, 0.36, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, p.card.title .. "  (" .. p.card.reason .. ")", w - 110), 96, y + 5, 0.98, 0.92, 0.76, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, p.choiceText, w - 110), 96, y + 23, 0.56, 0.92, 0.68, 1.0, UIFont.Small)
    elseif p.kind == "green" then
        list:drawRect(8, y + 9, 76, 26, 0.30, 0.14, 0.62, 0.36)
        list:drawRectBorder(8, y + 9, 76, 26, 0.85, 0.26, 0.86, 0.54)
        list:drawText("\226\151\143 \229\143\175\231\155\180\232\163\133", 16, y + 14, 0.68, 1.0, 0.80, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, p.name .. "  [" .. p.id .. "]", w - 110), 96, y + 5, 0.94, 0.97, 1.0, 1.0, UIFont.Small)
        list:drawText(p.sub, 96, y + 23, 0.58, 0.68, 0.78, 1.0, UIFont.Small)
    elseif p.kind == "red" then
        local ri = p.item
        list:drawRect(8, y + 9, 76, 26, 0.30, 0.68, 0.20, 0.22)
        list:drawRectBorder(8, y + 9, 76, 26, 0.85, 0.92, 0.36, 0.38)
        list:drawText("\226\150\160 \229\183\178\233\154\148\231\166\187", 16, y + 14, 1.0, 0.64, 0.64, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, ri.name .. "  [" .. ri.id .. "]", w - 230), 96, y + 5, 0.94, 0.88, 0.88, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, ri.reason, w - 230), 96, y + 23, 0.92, 0.56, 0.56, 1.0, UIFont.Small)
        if ri.missingDeps and #ri.missingDeps > 0 then
            local px = w - 118
            list:drawRect(px, y + 9, 106, 26, 0.35, 0.68, 0.44, 0.10)
            list:drawRectBorder(px, y + 9, 106, 26, 0.90, 0.95, 0.68, 0.22)
            list:drawText("\231\130\185\230\173\164\232\174\162\229\137\141\231\189\174", px + 16, y + 14, 1.0, 0.86, 0.38, 1.0, UIFont.Small)
        end
    elseif p.kind == "missing" then
        local e = p.entry
        local badgeTxt = e.activeParent and "\229\189\147\229\137\141\230\128\165\233\156\128" or "\230\156\170\229\144\175\231\148\168\231\188\186"
        local br, bg, bb = 0.88, 0.56, 0.14
        if not e.activeParent then br, bg, bb = 0.36, 0.48, 0.66 end
        list:drawRect(8, y + 9, 76, 26, 0.32, br, bg, bb)
        list:drawRectBorder(8, y + 9, 76, 26, 0.88, br, bg, bb)
        list:drawText(badgeTxt, 16, y + 14, 1.0, 0.92, 0.72, 1.0, UIFont.Small)

        local liveTitle = (e.workshopId ~= "" and ui.liveTitles[e.workshopId]) or ""
        local head = "\231\188\186\229\164\177 ModID: " .. e.modId
        if e.workshopId ~= "" then
            head = head .. "   ->   \229\183\165\229\157\138 ID: " .. e.workshopId
            if liveTitle ~= "" then head = head .. " (" .. liveTitle .. ")" end
        end
        list:drawText(truncateText(UIFont.Small, head, w - 230), 96, y + 5, 0.96, 0.98, 1.0, 1.0, UIFont.Small)
        list:drawText(truncateText(UIFont.Small, "\233\156\128\230\177\130\230\150\185: " .. table.concat(e.parents, "\227\128\129"), w - 230), 96, y + 23, 0.62, 0.70, 0.82, 1.0, UIFont.Small)

        local px = w - 126
        list:drawRect(px, y + 9, 114, 26, 0.38, 0.14, 0.48, 0.76)
        list:drawRectBorder(px, y + 9, 114, 26, 0.92, 0.32, 0.72, 1.0)
        list:drawText(e.workshopId ~= "" and "\230\137\147\229\188\128\229\183\165\229\157\138\232\174\162\233\152\133" or "\230\144\156\231\180\162\229\183\165\229\157\138\232\174\162\233\152\133", px + 14, y + 14, 0.88, 0.96, 1.0, 1.0, UIFont.Small)
    elseif p.kind == "diag_summary" then
        local s = p.stat
        list:drawRect(8, y + 9, 86, 26, 0.30, 0.20, 0.36, 0.68)
        list:drawRectBorder(8, y + 9, 86, 26, 0.85, 0.38, 0.60, 0.96)
        list:drawText("\233\147\190\232\183\175\230\177\135\230\128\187", 20, y + 14, 0.82, 0.92, 1.0, 1.0, UIFont.Small)
        local line1 = string.format("[%s]  \232\176\131\231\148\168 %d \230\172\161  |  \231\180\175\232\174\161 %d ms  |  \229\185\179\229\157\135 %.1f ms  |  \229\179\176\229\128\188 %d ms  |  \233\148\153\232\175\175 %d",
            s.category, s.count, s.totalMs, s.avgMs, s.maxMs, s.errors)
        list:drawText(line1, 106, y + 14, 0.94, 0.96, 1.0, 1.0, UIFont.Small)
    elseif p.kind == "diag_span" then
        local sp = p.span
        local isErr = (sp.status == "error")
        local sr, sg, sb = 0.16, 0.62, 0.38
        if isErr then sr, sg, sb = 0.82, 0.24, 0.26 end
        list:drawRect(8, y + 9, 86, 26, 0.30, sr, sg, sb)
        list:drawRectBorder(8, y + 9, 86, 26, 0.88, sr, sg, sb)
        list:drawText(string.format("%d ms", sp.durationMs or 0), 22, y + 14, 0.96, 1.0, 0.96, 1.0, UIFont.Small)
        local title = string.format("[%s] %s   \231\155\174\230\160\135: %s", sp.category, sp.name, sp.target ~= "" and sp.target or "-")
        list:drawText(truncateText(UIFont.Small, title, w - 114), 106, y + 5, 0.94, 0.96, 1.0, 1.0, UIFont.Small)
        local sub = sp.reason
        if isErr and sp.errorMessage ~= "" then sub = sub .. "  |  \233\148\153\232\175\175: " .. sp.errorMessage end
        list:drawText(truncateText(UIFont.Small, sub, w - 114), 106, y + 23, isErr and 0.96 or 0.60, isErr and 0.56 or 0.70, isErr and 0.56 or 0.82, 1.0, UIFont.Small)
    else
        list:drawText(tostring(item.text or ""), 20, y + 13, 0.86, 0.92, 0.96, 1.0, UIFont.Small)
    end

    return y + h
end

function PZPlannerPanel.onSubMouseDown(list, x, y)
    if #list.items == 0 then return end
    local rowIdx = list:rowAt(x, y)
    if rowIdx < 1 or rowIdx > #list.items then return end
    list.selected = rowIdx
    local p = list.items[rowIdx].item
    local ui = list.parentUI
    if p.kind == "yellow" then
        local c = p.card
        c.selectedIdx = (c.selectedIdx % #c.options) + 1
        ui.triageEval = ui.triageState.evaluate()
        ui:populateTriageSubList()
    elseif p.kind == "red" and p.item.missingDeps and #p.item.missingDeps > 0 then
        ui:openMissingDependencyInSteam(p.item.missingDeps[1])
    elseif p.kind == "missing" then
        local e = p.entry
        if e.workshopId ~= "" and okIdx and WorkshopIndex then
            WorkshopIndex.openWorkshopItem(e.workshopId)
            ui:setToast("\229\183\178\229\156\168 Steam \232\166\134\231\155\150\229\177\130\230\137\147\229\188\128\229\183\165\229\157\138\230\157\161\231\155\174 " .. e.workshopId, false)
        else
            ui:openMissingDependencyInSteam(e.modId)
        end
    end
end

function PZPlannerPanel:onSubPrimaryAction()
    if self.viewMode == "triage" and self.triageState then
        local ev = self.triageState.evaluate()
        self.selectedSet = {}
        for i = 1, #ev.order do
            self.selectedSet[ev.order[i]] = true
        end
        for suiteId, _ in pairs(SUITE_MOD_IDS) do
            if self.byId[suiteId] and self.byId[suiteId].available then
                self.selectedSet[suiteId] = true
            end
        end
        self.manualOrder = ev.order
        self:recomputePlan()
        self:setViewMode("main")
        self:refreshLists()
        self:setToast("\229\183\178\228\184\128\233\148\174\229\185\182\229\133\165 " .. tostring(ev.addedCount) .. " \233\161\185\229\133\188\229\174\185\230\168\161\231\187\132\239\188\136\229\186\149\229\186\167\229\174\137\229\133\168\233\148\129\230\138\164\239\188\137", false)
    elseif self.viewMode == "diag" then
        local ok, savedPath = Telemetry.exportReport()
        self:populateDiagSubList()
        if ok then
            self:setToast("\229\183\178\229\175\188\229\135\186\229\133\168\233\147\190\232\183\175\232\175\138\230\150\173\230\138\165\229\145\138\232\135\179 " .. savedPath, false)
        else
            self:setToast("\229\175\188\229\135\186\232\175\138\230\150\173\230\150\135\228\187\182\229\164\177\232\180\165", true)
        end
    end
end

function PZPlannerPanel:onBackToMain()
    self:setViewMode("main")
    self:refreshLists()
end

-- ============================================================================
-- Presets, Rollback Snapshot, Apply & Engine Hot-Reload
-- ============================================================================
function PZPlannerPanel:onPresetSelected()
    local name = self.presetCombo:getOptionData(self.presetCombo.selected) or ""
    if name == "" or not self.presets[name] then return end
    self:applyIdListToWorkspace(self.presets[name], "\229\183\178\232\189\189\229\133\165\230\181\129\230\180\190\233\162\132\232\174\190\227\128\140" .. name .. "\227\128\141")
end

function PZPlannerPanel:onPromptSavePreset()
    local modal = PresetPromptModal:new(self, "\230\181\129\230\180\190_" .. tostring(#self.presetOrder + 1))
    modal:initialise()
    modal:addToUIManager()
    modal:bringToTop()
end

function PZPlannerPanel:saveNamedPreset(name)
    local list = {}
    for i = 1, #self.solvedOrder do list[i] = self.solvedOrder[i] end
    if not self.presets[name] then
        table.insert(self.presetOrder, name)
    end
    self.presets[name] = list
    savePresetsToDisk(self.presets, self.presetOrder)
    self:refreshPresetCombo()
    self:setToast("\229\183\178\228\191\157\229\173\152\230\181\129\230\180\190\233\162\132\232\174\190\227\128\140" .. name .. "\227\128\141\239\188\136\229\133\177 " .. tostring(#list) .. " \233\161\185\239\188\137", false)
end

function PZPlannerPanel:onRollbackSnapshot()
    local snap = self.presets[SNAPSHOT_KEY]
    if not snap then
        self:setToast("\230\154\130\230\151\160\229\143\175\229\155\158\233\128\128\231\154\132\229\142\134\229\143\178\229\191\171\231\133\167", true)
        return
    end
    self:applyIdListToWorkspace(snap, "\229\183\178\229\155\158\233\128\128\232\135\179\228\184\138\230\172\161\229\186\148\231\148\168\229\137\141\231\154\132\231\168\179\229\174\154\230\168\161\231\187\132\229\191\171\231\133\167")
end

function PZPlannerPanel:applyIdListToWorkspace(idList, toastMsg)
    self.selectedSet = {}
    self.manualOrder = {}
    for i = 1, #idList do
        local mid = idList[i]
        if self.byId[mid] and self.byId[mid].available then
            self.selectedSet[mid] = true
            table.insert(self.manualOrder, mid)
        end
    end
    for suiteId, _ in pairs(SUITE_MOD_IDS) do
        if self.byId[suiteId] and self.byId[suiteId].available then
            self.selectedSet[suiteId] = true
        end
    end
    self:recomputePlan()
    self:setViewMode("main")
    self:refreshLists()
    self:setToast(toastMsg, false)
end

function PZPlannerPanel:onOpenExternal()
    if openExternalBridge() then
        self:setToast("\229\183\178\229\144\145\230\161\140\233\157\162\229\143\170\232\175\187\233\154\148\231\166\187\232\136\177\229\143\145\233\128\129\230\137\147\229\188\128\230\140\135\228\187\164", false)
    end
end

function PZPlannerPanel:onApplyChanges()
    if self.cycleTrail and #self.cycleTrail > 0 then
        self:setToast("\229\173\152\229\156\168\229\190\170\231\142\175\228\190\157\232\181\150\231\142\175\232\183\175\239\188\140\232\175\183\229\133\136\231\167\187\233\153\164\229\134\178\231\170\129\233\161\185\229\134\141\229\186\148\231\148\168", true)
        return
    end

    Telemetry.span("ui.apply", "apply_loadout_and_reload", tostring(#self.solvedOrder) .. " mods", "\228\191\157\229\173\152\229\155\158\233\128\128\229\191\171\231\133\167\227\128\129\229\134\153\229\133\165 ActiveMods \230\139\147\230\137\145\233\161\186\229\186\143\229\185\182\232\167\166\229\143\145\229\188\149\230\147\142\233\135\141\232\189\189", { count = #self.solvedOrder }, function(sp)
        local defaultMods = ActiveMods.getById("default")
        -- 1. Save automatic rollback snapshot of previous active order
        local prevIds = {}
        local rawPrev = defaultMods:getMods()
        for i = 0, rawPrev:size() - 1 do
            local pid = Solver.cleanModToken(rawPrev:get(i))
            if pid ~= "" then table.insert(prevIds, pid) end
        end
        self.presets[SNAPSHOT_KEY] = prevIds
        savePresetsToDisk(self.presets, self.presetOrder)

        -- 2. Write exact solved topological order into ActiveMods("default")
        rawPrev:clear()
        for i = 1, #self.solvedOrder do
            rawPrev:add(self.solvedOrder[i])
        end

        -- 3. Synchronize map order via MapGroups
        Telemetry.span("solver.maps", "sync_map_groups", "default", "\229\144\140\230\173\165\229\156\176\229\155\190\230\168\161\231\187\132\229\140\186\229\157\151\228\188\152\229\133\136\231\186\167\233\161\186\229\186\143", {}, function(msp)
            if MapGroups and MapGroups.new then
                pcall(function()
                    local mg = MapGroups.new()
                    mg:createGroups(defaultMods, false)
                    local hasMapConflict = mg:checkMapConflicts()
                    msp.attrs.map_conflicts = hasMapConflict and true or false
                    local allMaps = mg:getAllMapsInOrder()
                    local mapOrder = defaultMods:getMapOrder()
                    mapOrder:clear()
                    if allMaps then
                        for i = 0, allMaps:size() - 1 do
                            mapOrder:add(allMaps:get(i))
                        end
                        msp.attrs.map_count = allMaps:size()
                    end
                end)
            end
            if defaultMods.checkMissingMods then defaultMods:checkMissingMods() end
            if defaultMods.checkMissingMaps then defaultMods:checkMissingMaps() end
        end)

        -- 4. Persist mods/default.txt and mirror to currentGame
        Telemetry.span("db.save_mods_file", "saveModsFile", "Zomboid/mods/default.txt", "\229\134\153\229\133\165\230\184\184\230\136\143\229\186\149\229\177\130\230\168\161\231\187\132\233\133\141\231\189\174 default.txt", { mod_count = #self.solvedOrder }, function()
            saveModsFile()
            local currentMods = ActiveMods.getById("currentGame")
            if currentMods and currentMods.copyFrom then
                currentMods:copyFrom(defaultMods)
            end
        end)

        local needsReset = ActiveMods.requiresResetLua and ActiveMods.requiresResetLua(defaultMods) or false
        sp.attrs.reset_lua = needsReset
        self:onClose()
        if needsReset then
            if MainScreen.instance and MainScreen.instance.bottomPanel then
                MainScreen.instance.bottomPanel:setVisible(false)
            end
            getCore():ResetLua("default", "modsChanged")
        end
    end)
end

function PZPlannerPanel:onClose()
    self:setVisible(false)
    self:removeFromUIManager()
    if MainScreen.instance and MainScreen.instance.bottomPanel then
        MainScreen.instance.bottomPanel:setVisible(true)
    end
end

function PZPlannerPanel:prerender()
    ISPanel.prerender(self)

    -- Header Bar Background
    self:drawRect(0, 0, self.width, 50, 0.92, 0.08, 0.11, 0.16)
    self:drawRectBorder(0, 0, self.width, 50, 0.80, 0.22, 0.30, 0.44)
    self:drawText("\229\164\167\229\188\186\230\168\161\231\187\132\231\174\161\231\144\134", 16, 14, 0.96, 0.98, 1.0, 1.0, UIFont.Medium)

    if self.viewMode == "main" then
        local ordTitle = string.format("\231\148\159\230\149\136\229\138\160\232\189\189\233\161\186\229\186\143 (%d \233\161\185 \194\183 \230\139\147\230\137\145\230\151\160\231\142\175)", #self.solvedOrder)
        local tr, tg, tb = 0.68, 0.92, 0.78
        if self.cycleTrail then
            ordTitle = "\230\163\128\230\181\139\229\136\176\229\190\170\231\142\175\228\190\157\232\181\150\231\142\175\232\183\175\239\188\129"
            tr, tg, tb = 0.96, 0.44, 0.44
        end
        self:drawText(ordTitle, self.rightX, self.bodyTop + 10, tr, tg, tb, 1.0, UIFont.Small)
    elseif self.viewMode == "triage" and self.triageState and self.triageEval then
        local st = self.triageState
        local ev = self.triageEval
        local banner = string.format(
            "\229\186\149\229\186\167\233\148\129\230\138\164 %d \233\161\185  |  \226\151\143 \229\143\175\231\155\180\232\163\133 %d  |  \226\150\178 \228\186\140\233\128\137\228\184\128 %d \231\187\132  |  \226\150\160 \229\183\178\233\154\148\231\166\187 %d  ->  \233\162\132\232\174\161\229\185\182\229\133\165 +%d \233\161\185",
            #st.baseIds, #st.greenIds, #st.yellow, #st.red, ev.addedCount
        )
        self:drawText(banner, 16, self.bodyTop + 10, 0.88, 0.95, 1.0, 1.0, UIFont.Small)
    elseif self.viewMode == "missing" then
        self:drawText("\231\188\186\229\164\177\229\137\141\231\189\174\229\183\165\229\157\138\230\163\128\231\180\162\239\188\136\231\166\187\231\186\191 7.5 \228\184\135 ModID \229\173\151\229\133\184 + Steam \232\166\134\231\155\150\229\177\130\228\184\128\233\148\174\232\174\162\233\152\133\239\188\137", 16, self.bodyTop + 10, 0.98, 0.86, 0.46, 1.0, UIFont.Small)
    elseif self.viewMode == "diag" then
        self:drawText("\229\133\168\233\147\190\232\183\175\232\128\151\230\151\182\228\184\142\229\188\130\229\184\184\231\128\145\229\184\131\230\181\129\239\188\136UI \230\137\171\230\143\143 / \230\177\130\232\167\163\229\153\168 / \229\136\134\231\137\135\231\180\162\229\188\149 / Steam UGC / \233\133\141\231\189\174\232\175\187\229\134\153\239\188\137", 16, self.bodyTop + 10, 0.76, 0.90, 1.0, 1.0, UIFont.Small)
    end

    -- Bottom Status Bar
    local footY = self.height - 28
    self:drawRect(0, footY - 4, self.width, 32, 0.92, 0.07, 0.09, 0.13)
    local leftSummary = string.format("\230\156\172\229\156\176\229\133\177 %d \228\184\170\230\168\161\231\187\132  |  \229\183\178\229\144\175\231\148\168 %d \228\184\170  |  \232\175\134\229\136\171\229\133\188\229\174\185\232\161\165\228\184\129 %d \228\184\170",
        #self.rows, #self.solvedOrder, #(self.hints.bridgePatches or {}))
    self:drawText(leftSummary, 16, footY + 3, 0.62, 0.70, 0.82, 1.0, UIFont.Small)

    if self.statusToast ~= "" then
        local tw = measureX(UIFont.Small, self.statusToast)
        local c = self.statusToastColor
        self:drawText(self.statusToast, self.width - tw - 18, footY + 3, c.r, c.g, c.b, 1.0, UIFont.Small)
    end
end

-- ============================================================================
-- Main Menu Entry Mounting (B42 & B41 Compatible)
-- ============================================================================
local function openInGamePlanner()
    if not okSol or not Solver or not okCat or not Categories then
        -- If user only enabled PZPlannerMenu without PZPlannerCore, offer friendly guidance or external bridge
        if isExternalBridgeAlive() and openExternalBridge() then return end
        local dlg = ISModalDialog:new(
            0, 0, 460, 165,
            "\232\175\183\229\133\136\229\156\168\230\184\184\230\136\143\227\128\140\230\168\161\231\187\132 (Mods)\227\128\141\228\184\173\229\144\140\230\151\182\229\139\190\233\128\137\229\144\175\231\148\168\229\137\141\231\189\174\230\160\184\229\191\131\229\186\147\227\128\140PZPlannerCore\227\128\141\239\188\140\233\135\141\232\189\189\229\144\142\229\141\179\229\143\175\228\189\191\231\148\168\229\134\133\231\189\174\230\168\161\231\187\132\231\174\161\231\144\134\229\153\168\239\188\129",
            false, nil, nil
        )
        dlg:initialise()
        dlg:addToUIManager()
        return
    end

    if PZPlannerPanel.instance and PZPlannerPanel.instance:getIsVisible() then
        PZPlannerPanel.instance:onClose()
        return
    end
    local panel = PZPlannerPanel:new()
    panel:initialise()
    panel:addToUIManager()
    panel:bringToTop()
    PZPlannerPanel.instance = panel
end

local function mountMainMenuButton()
    local screen = MainScreen.instance
    if not screen or screen.inGame or screen.pzPlannerBtn then return end

    local title = "\226\151\134 \229\164\167\229\188\186\230\168\161\231\187\132\231\174\161\231\144\134"
    local width = math.max(136, measureX(UIFont.Small, title) + 28)
    local x, y, h = screen:getWidth() - width - 24, screen:getHeight() - 48, 28

    if screen.reportBug then
        local anchor = screen.reportBug
        h = math.max(26, anchor:getHeight())
        x = anchor:getX() - width - 10
        y = anchor:getY()
    end

    local btn = ISButton:new(x, y, width, h, title, nil, openInGamePlanner)
    btn:initialise()
    btn:setAnchorLeft(false)
    btn:setAnchorRight(true)
    btn:setAnchorTop(false)
    btn:setAnchorBottom(true)
    btn.backgroundColor = { r = 0.10, g = 0.34, b = 0.24, a = 0.92 }
    btn.backgroundColorMouseOver = { r = 0.16, g = 0.48, b = 0.34, a = 0.98 }
    btn.borderColor = { r = 0.28, g = 0.80, b = 0.52, a = 0.95 }
    screen:addChild(btn)
    screen.pzPlannerBtn = btn
    screen.plannerButton = btn
    print("PZPlannerMenu: In-Game Main Menu Mod Manager mounted.")
end

if Events and Events.OnMainMenuEnter then
    Events.OnMainMenuEnter.Add(mountMainMenuButton)
end
