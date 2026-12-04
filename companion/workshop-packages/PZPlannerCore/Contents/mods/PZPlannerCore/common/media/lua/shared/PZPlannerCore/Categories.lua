-- PZPlannerCore/Categories.lua
-- 9 Functional Mod Categories with distinct high-contrast RGB badge colors (Kahlua2 Lua 5.1 compatible).

PZPlannerCategories = PZPlannerCategories or {}
local C = PZPlannerCategories

C.LIST = {
    { id = "framework",   short = "\230\161\134\230\158\182", label = "\229\137\141\231\189\174\230\161\134\230\158\182\228\184\142\230\160\184\229\191\131\229\186\147", r = 0.36, g = 0.44, b = 0.95 },
    { id = "map",         short = "\229\156\176\229\155\190", label = "\229\156\176\229\155\190\229\140\186\229\159\159\228\184\142\229\187\186\231\173\145",   r = 0.12, g = 0.72, b = 0.64 },
    { id = "vehicle",     short = "\232\189\189\229\133\183", label = "\232\189\189\229\133\183\232\189\166\232\190\134\228\184\142\230\148\185\232\163\133",   r = 0.18, g = 0.65, b = 0.92 },
    { id = "weapon",      short = "\230\173\166\229\153\168", label = "\230\173\166\229\153\168\230\158\170\230\162\176\228\184\142\230\136\152\230\150\151",   r = 0.92, g = 0.28, b = 0.38 },
    { id = "character",   short = "\232\167\146\232\137\178", label = "\232\167\146\232\137\178\229\164\150\232\167\130\228\184\142\229\138\168\228\189\156",   r = 0.78, g = 0.34, b = 0.88 },
    { id = "gameplay",    short = "\231\142\169\230\179\149", label = "\231\148\159\229\173\152\230\156\186\229\136\182\228\184\142\231\137\169\229\147\129",   r = 0.88, g = 0.60, b = 0.16 },
    { id = "ui",          short = "\231\149\140\233\157\162", label = "\231\149\140\233\157\162\228\186\164\228\186\146\228\184\142\232\190\133\229\138\169",   r = 0.16, g = 0.75, b = 0.82 },
    { id = "visual_audio",short = "\232\167\134\229\144\172", label = "\231\148\187\232\180\168\230\157\144\232\180\168\228\184\142\233\159\179\230\149\136",   r = 0.58, g = 0.42, b = 0.94 },
    { id = "patch_lang",  short = "\232\161\165\228\184\129", label = "\230\177\137\229\140\150\231\191\187\232\175\145\228\184\142\229\133\188\229\174\185\232\161\165\228\184\129", r = 0.22, g = 0.78, b = 0.44 },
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
    patch_lang   = { "patch", "compat", "fix", "translate", "localiz", "_cn", "_chs", "zh_cn", "\230\177\137\229\140\150", "\232\161\165\228\184\129", "\229\133\188\229\174\185", "\228\191\174\230\173\163", "\231\191\187\232\175\145" },
    framework    = { "tsarslib", "modoptions", "framework", "library", "core", "api", "lib", "itemtweaker", "easyconfig", "mcm", "tcherno" },
    map          = { "map", "town", "city", "county", "creek", "valley", "island", "bunker", "shelter", "tiles", "\229\156\176\229\155\190", "\229\176\143\233\149\135", "\229\159\186\229\156\176" },
    vehicle      = { "vehicle", "car", "truck", "bus", "trailer", "motor", "bike", "yacht", "boat", "heli", "amgeneral", "oshkosh", "\232\189\189\229\133\183", "\232\189\166\232\190\134", "\230\177\189\232\189\166" },
    weapon       = { "weapon", "gun", "firearm", "rifle", "pistol", "ammo", "tactical", "brita", "arsenal", "melee", "blade", "\230\173\166\229\153\168", "\230\158\170\230\162\176", "\229\188\185\232\141\175" },
    character    = { "cloth", "armor", "vest", "hair", "body", "spongie", "tombbody", "authentic", "backpack", "anim", "pose", "costume", "\230\156\141\233\165\176", "\228\189\147\229\158\139", "\229\138\168\228\189\156", "\229\143\145\229\158\139" },
    ui           = { "hud", "ui", "menu", "panel", "indicator", "minimap", "inventory", "sort", "tooltip", "manager", "\231\149\140\233\157\162", "\232\143\156\229\141\149", "\230\152\190\231\164\186" },
    visual_audio = { "texture", "music", "sound", "audio", "radio", "weather", "light", "shader", "eto_", "optimized", "\231\148\187\232\180\168", "\232\180\180\229\155\190", "\233\159\179\230\149\136", "\233\159\179\228\185\144" },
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
