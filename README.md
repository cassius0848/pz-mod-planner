# Project Zomboid 模组组合规划器

根据本地模组、目标游戏版本和保留优先级选择组合，解释冲突并生成加载顺序。内置示例可以直接试用。

## 在 Windows 上使用

下载并解压仓库，双击 **Open planner.cmd**，或用浏览器打开 `portable/planner.html`。第一次使用可以点击「载入示例」和「计算组合」。使用自己的库时，选择 Steam Workshop 的 `108600` 目录，再读取 `Zomboid/mods/default.txt`。

双击 **Open snapshots.cmd** 可以备份所选模组目录和配置、比较更新差异、恢复到单独目录。此工具需要 Python 3.10 或更高版本并带有 Tk。

规则求解、目录扫描和快照均在本机运行。计算结果覆盖已识别的规则，实际游戏启动及存档兼容性需要单独验证。[完整使用说明](使用说明.md)

## 源码与验证

桌面集成基于 [dgv-sudo/pz-mod-manager](https://github.com/dgv-sudo/pz-mod-manager) 的提交 `b3d7c62cb52a83f0a84dc570498cf7589e42af6b`。上游源码与 MIT 许可证保存在 [source](source/)。

```powershell
node source/app/scripts/test-planner.mjs
node source/app/scripts/build-planner.mjs portable
python -B research/previous/pz-priority-harness.py
```
