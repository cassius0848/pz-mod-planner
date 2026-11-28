# DESIGN.md — Dark Telemetry Conflict Relationship Board & Category System

## 1. Zero-Noise Conflict Relationship View (`#graph-view`)

Retains the crisp **Dark Telemetry** aesthetic (`#050608` void, `#0A0C10` HUD surfaces, `1px solid #1E242E` precision borders, high-contrast semantic neon accents) while strictly adhering to engineering utility over visual complexity:

- **100% Hide Unrelated Healthy Mods**: Mods that run normally without any conflict or shared-file coupling are **never shown** in the conflict viewer.
- **Direct Left-to-Right Pair Cards (No Pan/Zoom Canvas Hairballs)**: Each conflict is rendered as a self-contained horizontal relationship card (`[左模组] ── 冲突/覆盖关系桥 ── [右模组]`) with direct one-click resolution buttons inside each card.
- **Two Explicit Engineering Tiers (Solving Latent / Order-Dependent Conflicts)**:
  1. **🔴 硬冲突与缺失前置（不能共存）**: Includes active blocking clashes, missing prerequisites, and **auto-dropped rival mods** (mods the user wanted that were automatically squeezed out due to `incompatible` rules, allowing 1-click reversal).
  2. **🟠 顺序敏感型覆盖关系（特定排列下不报错，但先后顺序决定谁生效）**: Surfaces pairs of enabled mods that modify the same `media/` files—clearly marking `[排前：重叠部分被覆盖] ───▶ [排后：最终覆盖生效]` and distinguishing freely swappable pairs from `🔒 依赖规则锁定的补丁覆盖`.

## 2. Nine-Category Functional Taxonomy & Colored Geometric Badges

Both the **Downloaded Mod List** (grouped by collapsible category headers) and the **Enabled Load-Order List** display matching colored geometric SVG icon badges (`categories.mjs`):

1. **前置框架与核心库 (`framework`)** — Indigo `#4338CA` · Hexagon Core
2. **地图区域与世界建筑 (`map`)** — Teal `#0F766E` · Folded Map
3. **载具车辆与驾驶改装 (`vehicle`)** — Sky Blue `#0369A1` · Steering Wheel
4. **武器枪械与战斗战术 (`weapon`)** — Crimson `#BE123C` · Crosshair
5. **角色外观、服饰与动作 (`character`)** — Fuchsia `#A21CAF` · Apparel Silhouette
6. **生存机制、物品与配方 (`gameplay`)** — Amber `#B45309` · Craft Diamond
7. **界面交互与信息辅助 (`ui`)** — Cyan `#0E7490` · HUD Grid
8. **画质材质与音效氛围 (`visual_audio`)** — Purple `#6D28D9` · Soundwave
9. **汉化翻译与兼容补丁 (`patch_lang`)** — Green `#15803D` · Tag Patch
