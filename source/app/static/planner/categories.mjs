/** Functional category taxonomy, automatic mod classifier, and colored geometric SVG icon badges. */
export const MOD_CATEGORIES = [
  {
    id: 'framework',
    label: '前置框架与核心库',
    short: '前置框架',
    color: '#4338ca',
    bg: '#eef2ff',
    border: '#c7d2fe',
    darkColor: '#a5b4fc',
    darkBg: '#1e1b4b',
    // Hexagon core icon
    svg: '<path d="M7 1.2L12.2 4.2V9.8L7 12.8L1.8 9.8V4.2L7 1.2Z" stroke="currentColor" stroke-width="1.5" fill="none"/><circle cx="7" cy="7" r="2" fill="currentColor"/>'
  },
  {
    id: 'map',
    label: '地图区域与世界建筑',
    short: '地图建筑',
    color: '#0f766e',
    bg: '#ccfbf1',
    border: '#99f6e4',
    darkColor: '#5eead4',
    darkBg: '#042f2e',
    // Folded map / pin icon
    svg: '<path d="M1.5 3.2L5.2 1.8L8.8 3.2L12.5 1.8V10.8L8.8 12.2L5.2 10.8L1.5 12.2V3.2Z" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M5.2 1.8V10.8M8.8 3.2V12.2" stroke="currentColor" stroke-width="1.2"/>'
  },
  {
    id: 'vehicle',
    label: '载具车辆与驾驶改装',
    short: '载具改装',
    color: '#0369a1',
    bg: '#e0f2fe',
    border: '#bae6fd',
    darkColor: '#7dd3fc',
    darkBg: '#082f49',
    // Steering wheel / vehicle icon
    svg: '<circle cx="7" cy="7" r="5.2" stroke="currentColor" stroke-width="1.5" fill="none"/><circle cx="7" cy="7" r="1.5" fill="currentColor"/><path d="M7 1.8V5.5M2.2 8.8L5.6 7.5M11.8 8.8L8.4 7.5" stroke="currentColor" stroke-width="1.3"/>'
  },
  {
    id: 'weapon',
    label: '武器枪械与战斗战术',
    short: '武器战斗',
    color: '#be123c',
    bg: '#ffe4e6',
    border: '#fecdd3',
    darkColor: '#fda4af',
    darkBg: '#4c0519',
    // Tactical crosshair icon
    svg: '<circle cx="7" cy="7" r="4.5" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M7 1V4M7 10V13M1 7H4M10 7H13" stroke="currentColor" stroke-width="1.4"/>'
  },
  {
    id: 'character',
    label: '角色外观、服饰与动作',
    short: '角色服饰',
    color: '#a21caf',
    bg: '#fae8ff',
    border: '#f5d0fe',
    darkColor: '#f0abfc',
    darkBg: '#4a044e',
    // Character silhouette / apparel icon
    svg: '<circle cx="7" cy="4" r="2.2" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M2.5 12.2C2.5 9.6 4.5 8 7 8C9.5 8 11.5 9.6 11.5 12.2" stroke="currentColor" stroke-width="1.5" fill="none"/>'
  },
  {
    id: 'gameplay',
    label: '生存机制、物品与配方',
    short: '生存玩法',
    color: '#b45309',
    bg: '#fef3c7',
    border: '#fde68a',
    darkColor: '#fcd34d',
    darkBg: '#451a03',
    // Craft cube / wrench diamond icon
    svg: '<path d="M7 1.5L12.5 7L7 12.5L1.5 7L7 1.5Z" stroke="currentColor" stroke-width="1.4" fill="none"/><rect x="5.3" y="5.3" width="3.4" height="3.4" fill="currentColor"/>'
  },
  {
    id: 'ui',
    label: '界面交互与信息辅助',
    short: '界面辅助',
    color: '#0e7490',
    bg: '#cffafe',
    border: '#a5f3fc',
    darkColor: '#67e8f9',
    darkBg: '#083344',
    // HUD layout window icon
    svg: '<rect x="1.6" y="2.2" width="10.8" height="9.6" rx="1.2" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M1.6 5.2H12.4M5.2 5.2V11.8" stroke="currentColor" stroke-width="1.2"/>'
  },
  {
    id: 'visual_audio',
    label: '画质材质与音效氛围',
    short: '视听氛围',
    color: '#6d28d9',
    bg: '#ede9fe',
    border: '#ddd6fe',
    darkColor: '#c4b5fd',
    darkBg: '#2e1065',
    // Soundwave / visual sparkle icon
    svg: '<path d="M2 8.5V5.5M4.5 10.5V3.5M7 12V2M9.5 10.5V3.5M12 8.5V5.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>'
  },
  {
    id: 'patch_lang',
    label: '汉化翻译与兼容补丁',
    short: '汉化补丁',
    color: '#15803d',
    bg: '#dcfce7',
    border: '#bbf7d0',
    darkColor: '#86efac',
    darkBg: '#052e16',
    // Puzzle / translation tag icon
    svg: '<path d="M2 3H8.5L12 7L8.5 11H2V3Z" stroke="currentColor" stroke-width="1.4" fill="none"/><circle cx="5.2" cy="7" r="1.2" fill="currentColor"/>'
  }
];

const CATEGORY_BY_ID = new Map(MOD_CATEGORIES.map(c => [c.id, c]));

export function getCategoryMeta(catId) {
  return CATEGORY_BY_ID.get(catId) || CATEGORY_BY_ID.get('gameplay');
}

export function classifyModCatalog(rows, overlaps) {
  const dependedCount = new Map();
  for (const r of rows) {
    for (const req of r.requires || []) {
      dependedCount.set(req, (dependedCount.get(req) || 0) + 1);
    }
  }
  const result = new Map();
  for (const r of rows) {
    const tr = overlaps?.traits?.(r.id) || null;
    const text = `${r.id} ${r.name || ''} ${r.rawCategory || ''} ${r.description || ''}`.toLowerCase();
    const titleText = `${r.id} ${r.name || ''} ${r.rawCategory || ''}`.toLowerCase();
    const depUsers = dependedCount.get(r.id) || 0;

    let cat = 'gameplay';

    // 1. Translation / Compatibility Patch first (if clearly a patch/translation)
    if (
      (tr && tr.translate > 0 && tr.translate === tr.total) ||
      /(?:^|[\s_\-[\]()])(cn|chs|cht|zh|zh_cn|translate|translation|patch|hotfix|compat|compatibility|fix)(?:$|[\s_\-[\]()])|汉化|中文|译文|翻译|兼容补丁|修正补丁|修复补丁/.test(titleText)
    ) {
      cat = 'patch_lang';
    }
    // 2. Framework / Core Library (depended upon by >=2 mods, or explicit library/API/framework)
    else if (
      depUsers >= 2 ||
      (depUsers >= 1 && /\b(lib|library|api|core|framework|base|shared|util|utils|modoptions|mcm|tsarslib|easyconfig|itemtweaker|zombiebuddy)\b|前置|核心库|框架/.test(titleText)) ||
      /\b(modoptions|tsarslib|kanelib|errorMagnifier|framework|api|library)\b|前置框架|公共.*框架/.test(titleText)
    ) {
      cat = 'framework';
    }
    // 3. Maps & World Lots
    else if (
      (tr && tr.maps > 0) ||
      /\b(map|maps|tiledef|tileset|muldraugh|westpoint|riverside|rosewood|louisville|raven\s*creek|bedford|cherbourg|overgrown|spawnpoint)\b|地图|小镇|城市|街区|出生点|建筑包/.test(titleText)
    ) {
      cat = 'map';
    }
    // 4. Vehicles & Driving
    else if (
      (tr && tr.vehicles > 0 && tr.vehicles >= tr.weapons) ||
      /\b(vehicle|vehicles|car|cars|truck|trailer|bus|bike|motorcycle|motorious|autotsar|filibuster|ki5|oshkosh|mustang|chevy|ford|toyota|jeep|bmw|nissan|rv\s*interior)\b|载具|车辆|汽车|跑车|装甲车|卡车|房车|摩托|改装车/.test(titleText)
    ) {
      cat = 'vehicle';
    }
    // 5. Weapons, Firearms & Combat
    else if (
      (tr && tr.weapons > 0) ||
      /\b(weapon|weapons|firearm|firearms|gun|guns|rifle|pistol|shotgun|ammo|bullet|brita|arsenal|melee|katana|blade|tactical\s*weapons|combat|silencer|suppressor)\b|武器|枪械|弹药|射击|近战|刀剑|消音|军火/.test(titleText)
    ) {
      cat = 'weapon';
    }
    // 6. Character Appearance, Clothing, Gear & Animations
    else if (
      (tr && tr.character > 0) ||
      /\b(clothing|clothes|outfit|armor|armour|backpack|bag|hair|beard|skin|body|model|anim|animation|animations|pose|dance|authentic\s*z|spongie|frockin|cosplay|alice\s*pack)\b|角色|人物|服装|服饰|穿搭|发型|体型|美化|动作|姿态|背包|护甲|战术装备/.test(titleText)
    ) {
      cat = 'character';
    }
    // 7. UI, HUD, Menus & QoL Info
    else if (
      (tr && tr.ui > 0 && tr.scripts === 0) ||
      /\b(ui|hud|menu|minimap|radar|tooltip|indicator|status\s*bar|weapon\s*condition|combat\s*text|craft\s*helper|inventory|sort|organizer|plannermenu)\b|界面|菜单|状态栏|小地图|显示|提示|详情|整理|搜索/.test(titleText)
    ) {
      cat = 'ui';
    }
    // 8. Visual Retextures, Lighting, Weather & Sound/Music
    else if (
      (tr && tr.total > 0 && tr.textures + tr.audio === tr.total) ||
      /\b(sound|sounds|music|radio|cassette|true\s*music|retexture|texture|textures|hd\s|lighting|weather|fog|snow|rain|blood|ambient)\b|音效|音乐|电台|磁带|画质|高清贴图|材质|光影|天气|氛围/.test(titleText)
    ) {
      cat = 'visual_audio';
    }
    // Secondary fallback check on description if title had no strong keyword
    else if (/vehicle|car\s+pack|载具|车辆/.test(text)) cat = 'vehicle';
    else if (/firearm|weapon\s+pack|枪械|武器/.test(text)) cat = 'weapon';
    else if (/map\s+mod|new\s+town|地图/.test(text)) cat = 'map';
    else if (/clothing|animation|服装|动作/.test(text)) cat = 'character';

    result.set(r.id, cat);
  }
  return result;
}

export function createCategoryBadge(catId, { compact = false, dark = false } = {}) {
  const meta = getCategoryMeta(catId);
  const badge = document.createElement('span');
  badge.className = 'cat-badge' + (compact ? ' compact' : '') + (dark ? ' dark' : '');
  badge.style.setProperty('--cat-fg', dark ? meta.darkColor : meta.color);
  badge.style.setProperty('--cat-bg', dark ? meta.darkBg : meta.bg);
  badge.style.setProperty('--cat-bd', dark ? meta.darkColor + '55' : meta.border);
  badge.title = meta.label;

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 14 14');
  svg.setAttribute('width', compact ? '12' : '13');
  svg.setAttribute('height', compact ? '12' : '13');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = meta.svg;

  const txt = document.createElement('span');
  txt.textContent = compact ? meta.short : meta.label;
  badge.append(svg, txt);
  return badge;
}
