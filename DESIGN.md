# DESIGN.md — Dark Telemetry Conflict & Override Blueprint

The primary screen is the mod list and pre-flight readiness view. The relationship viewer (`#graph-view`) is an **engineering-first conflict & override blueprint**, retaining the minimalist Dark Telemetry aesthetic while eliminating all decorative visual noise.

## 1. Core Engineering Goal (Zero Show-Off Clutter)

Beginners and modpack builders open this view to answer three concrete questions in under 3 seconds:
1. **Which mods conflict or override each other?**
2. **Why do they conflict (hard incompatibility, missing prerequisite, or same-file override) and which mod currently wins?**
3. **Which single button resolves it?**

Therefore:
- **Default to Conflict-Only Scope (`仅看冲突与覆盖`)**: When a library has 600+ mods, hide the 580 unrelated mods by default and render **only** the mods participating in active conflicts or file overrides. Provide one-click switches for `全部启用主干` and `全库`.
- **Straight Vertical Load-Order Spine (`上先加载 → 下后加载覆盖`)**: Position mods along a clean vertical axis in exact load order, with readable mod names and `#rank` directly beside each node—never scatter random dust clouds or sine-wave wiggles.
- **Separate Left/Right Arc Channels & On-Demand Dependencies**:
  - **Left channel (`#FF3B5C` Red)**: Hard blockers (declared incompatibility, missing prerequisite, load-order cycle).
  - **Right channel (`#F59E0B` Amber with directional arrow)**: Same-path file overrides labeled by plain-Chinese gameplay domain (e.g. `[角色骨骼 · 2项]`), pointing to the later-loaded winning mod.
  - **Dependencies (`#38BDF8` Cyan)**: Shown **only** when inspecting a specific mod so dependency lines never create a hairball.
- **Three-Pane Engineering Layout**:
  - **Left Pane (280px)**: Grouped list of all detected conflicts and overrides for instant selection.
  - **Center Stage**: Clean Dark Telemetry vertical spine blueprint.
  - **Right Pane (320px)**: Plain-language impact explanation, one-click resolution buttons (`保留 A 禁用 B`, `对调覆盖顺序`, `禁用模组`), and collapsible file path evidence.

## 2. Dark Telemetry Palette

| Token | Value | Use |
|---|---|---|
| Void | `#050608` | Blueprint canvas stage |
| HUD | `#0A0C10`, `#1E242E` | Crisp 1px side panes and header |
| Healthy Spine | `#10B981`, `#38BDF8` | Valid load-order trunk |
| Hard Conflict | `#FF3B5C` | Blocking incompatibilities & missing prerequisites |
| File Override | `#F59E0B` | Shared-file override arcs & winner arrows |
| Typography | `#E2E8F0`, `#94A3B8` | Crisp readable UI text + monospace indices |
