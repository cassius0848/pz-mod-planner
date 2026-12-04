# Project Zomboid Mod Manager & Read-Only Isolation Layer

[简体中文](README.md) | **English** · **[Steam Workshop In-Game Single Mod →](https://steamcommunity.com/sharedfiles/filedetails/?id=3850408498)**

> **Core Principle**: Leave determinism to algorithms, fault-tolerance to the filesystem, and one-click play to the player.

---

## 3-Step Quickstart

1. **Launch**: Double-click **`Open planner.cmd`** to automatically detect your local Steam *Project Zomboid* build (B41 / B42) and Workshop library. *(For offline planning without the game installed, open `portable/planner.html` in any browser.)*
2. **Snap Mods In / Out**:
   - **Single Mod**: Browse mods grouped into 9 functional categories and click **`＋ 启用` (Enable)** / **`✓ 已启用` (Enabled)**;
   - **Bulk Import**: Drag-slide checkboxes (or click **`＋ 试拼未启用模组`**) to stage large batches safely against your locked active base — automatically sorted into **🟢 Ready to Add / 🟡 Pick One / 🔴 Quarantined** with implicit override ordering and compatibility bridge patches snapped on automatically.
3. **Play & Instant Rollback**: When the status bar turns **`🟢 就绪` (Ready)**, click **`▶ 启动游戏` (Launch Game)**. Your Steam game folder remains **100% read-only** via hardlinks and ephemeral NTFS junctions (unmounted cleanly on exit). Click **`⏪ 回退` (Rollback)** anytime for instant 1-second recovery.

---

## Key Capabilities

| Scenario | UI Action | What Happens Automatically |
| :--- | :--- | :--- |
| **Missing Prerequisites** | **`创意工坊` (Workshop)** | Matches against a 67,000-entry offline Workshop index + batched Steam API (with 429 protection) and downloads via SteamCMD |
| **Inspect Conflicts Only** | **`冲突 (N)` (Conflicts)** | Hides 100% of healthy mods; shows only hard clashes and non-additive file overrides with 1-click resolution |
| **Pinpoint Crashes (CTD)** | **`排错与历史` (Rescue & History)** | Parses `console.txt` stack traces to name culprits instantly, or runs `O(log₂N)` DAG-aware sandbox bisect without touching real saves |
| **Isolated Playstyle Profiles** | **Top-left Profile Switcher / `＋`** | Separate mod loadouts and isolated `-cachedir` save directories per profile |
| **Share / Import Modpacks** | **`导入` (Import) / `导出` (Export)** | Auto-detects deterministic `.lock.json` files and `default.txt` lists; syncs missing Workshop packages automatically |
| **Clean Uninstall** | **Select Mods → `卸载删除` (Uninstall)** | Safely removes mod folders (preserving unselected sub-mods in bundles), unsubscribes on Steam, and purges config residuals while keeping `Saves/` untouched |
| **In-Game Mod Manager** | **Native `MODS` / `◆ 大强模组管理`** | Zero-dependency single Workshop package (`369 KB`) with 3-column poster inspector, mouse drag-and-drop ordering, reusable Mod Groups, 3-bucket bulk triage & real-time Steam UGC prerequisite lookup |
| **End-to-End Diagnostics** | **`排错与历史` → `链路诊断`** | Millisecond-precision request, outbound Steam HTTP, 67k index, and SQLite/fsync storage waterfall tracing with 1-click diagnostic bundle export |

---

## Documentation & Verification

- [Usage Guide (ZH)](使用说明.md) · [Technical Architecture Specification](TECHNICAL_ARCHITECTURE.md)

```powershell
node source/app/scripts/build-planner.mjs portable
node source/app/scripts/test-planner.mjs
python -B source/tools/build_workshop_suite.py
python -B -m unittest discover -s source/tools -p "test_*.py" -v
```
