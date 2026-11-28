require "ISUI/ISButton"
require "ISUI/ISModalDialog"
require "OptionScreens/MainScreen"

local function openPlanner()
    local writer = getFileWriter("pz-planner-open.txt", true, false)
    if writer then
        writer:write("open")
        writer:close()
    end
    local reader = getFileReader("pz-planner-ready.txt", false)
    local ping = reader and tonumber(reader:readLine())
    if reader then reader:close() end
    if writer and ping and math.abs(getTimestamp() - ping) < 15 then return end
    local hint = ISModalDialog:new(0, 0, 420, 150,
        "请先在电脑上双击 Open planner.cmd，再点首页按钮。", false, nil, nil)
    hint:initialise()
    hint:addToUIManager()
end

local function addPlannerButton()
    local screen = MainScreen.instance
    if not screen or screen.inGame or not screen.modsOption or screen.plannerButton then return end
    local anchor = screen.reportBug
    if not anchor then return end
    local title = "模组管理器"
    local width = math.max(110, getTextManager():MeasureStringX(UIFont.Small, title) + 24)
    local button = ISButton:new(anchor:getX() - width - 8, anchor:getY(), width,
        anchor:getHeight(), title, nil, openPlanner)
    button:initialise()
    button:setAnchorLeft(false)
    button:setAnchorRight(true)
    button:setAnchorTop(false)
    button:setAnchorBottom(true)
    screen:addChild(button)
    screen.plannerButton = button
    print("PZPlannerMenu: main menu button ready")
end

Events.OnMainMenuEnter.Add(addPlannerButton)
