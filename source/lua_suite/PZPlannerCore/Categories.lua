-- PZPlannerCore/Categories.lua
-- 9 Functional Mod Categories with distinct high-contrast RGB badge colors (Kahlua2 Lua 5.1 compatible).

PZPlannerCategories = PZPlannerCategories or {}
local C = PZPlannerCategories

C.LIST = {
    { id = "framework",   short = "框架", label = "前置框架与核心库", r = 0.36, g = 0.44, b = 0.95 },
    { id = "map",         short = "地图", label = "地图区域与建筑",   r = 0.12, g = 0.72, b = 0.64 },
    { id = "vehicle",     short = "载具", label = "载具车辆与改装",   r = 0.18, g = 0.65, b = 0.92 },
    { id = "weapon",      short = "武器", label = "武器枪械与战斗",   r = 0.92, g = 0.28, b = 0.38 },
    { id = "character",   short = "角色", label = "角色外观与动作",   r = 0.78, g = 0.34, b = 0.88 },
    { id = "gameplay",    short = "玩法", label = "生存机制与物品",   r = 0.88, g = 0.60, b = 0.16 },
    { id = "ui",          short = "界面", label = "界面交互与辅助",   r = 0.16, g = 0.75, b = 0.82 },
    { id = "visual_audio",short = "视听", label = "画质材质与音效",   r = 0.58, g = 0.42, b = 0.94 },
    { id = "patch_lang",  short = "补丁", label = "汉化翻译与兼容补丁", r = 0.22, g = 0.78, b = 0.44 },
}

C.BY_ID = {}
for i = 1, #C.LIST do
    local item = C.LIST[i]
    item.order = i
    C.BY_ID[item.id] = item
end

local function hasAny(haystack, words)
    for i = 1, #words do
        if string.find(haystack, words[i], 1, true) then
            return true
        end
    end
    return false
end

C.KEYWORDS = {
    patch_lang   = { "patch", "compat", "fix", "translate", "localiz", "_cn", "_chs", "zh_cn", "汉化", "补丁", "兼容", "修正", "翻译" },
    framework    = { "tsarslib", "modoptions", "framework", "library", "core", "api", "lib", "itemtweaker", "easyconfig", "mcm", "tcherno" },
    map          = { "map", "town", "city", "county", "creek", "valley", "island", "bunker", "shelter", "tiles", "地图", "小镇", "基地" },
    vehicle      = { "vehicle", "car", "truck", "bus", "trailer", "motor", "bike", "yacht", "boat", "heli", "amgeneral", "oshkosh", "载具", "车辆", "汽车" },
    weapon       = { "weapon", "gun", "firearm", "rifle", "pistol", "ammo", "tactical", "brita", "arsenal", "melee", "blade", "武器", "枪械", "弹药" },
    character    = { "cloth", "armor", "vest", "hair", "body", "spongie", "tombbody", "authentic", "backpack", "anim", "pose", "costume", "服饰", "体型", "动作", "发型" },
    ui           = { "hud", "ui", "menu", "panel", "indicator", "minimap", "inventory", "sort", "tooltip", "manager", "界面", "菜单", "显示" },
    visual_audio = { "texture", "music", "sound", "audio", "radio", "weather", "light", "shader", "eto_", "optimized", "画质", "贴图", "音效", "音乐" },
}

function C.classify(mod, dependedByCount)
    local rawCat = string.lower(tostring(mod.rawCategory or ""))
    local text = string.lower(tostring(mod.id or "") .. " " .. tostring(mod.name or ""))

    if hasAny(text, C.KEYWORDS.patch_lang) then return "patch_lang" end
    if (dependedByCount or 0) >= 2 or rawCat == "framework" or hasAny(text, C.KEYWORDS.framework) then return "framework" end
    if rawCat == "map" or hasAny(text, C.KEYWORDS.map) then return "map" end
    if rawCat == "vehicle" or hasAny(text, C.KEYWORDS.vehicle) then return "vehicle" end
    if hasAny(text, C.KEYWORDS.weapon) then return "weapon" end
    if hasAny(text, C.KEYWORDS.character) then return "character" end
    if hasAny(text, C.KEYWORDS.ui) then return "ui" end
    if hasAny(text, C.KEYWORDS.visual_audio) then return "visual_audio" end
    return "gameplay"
end

function C.getMeta(catId)
    return C.BY_ID[catId] or C.BY_ID["gameplay"]
end

return C
