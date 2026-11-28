# Project Zomboid better模组包管理器与隔离环境

> **产品设计黄金法则**：把“确定性”留给算法，把“容错率”留给文件系统，把“一键开玩”留给玩家。

从第一性原理出发，本项目并非传统文件复制工具，而是游戏运行环境的**声明式包管理器（Declarative Package Manager）+ 状态隔离层**：

1. **绝对非破坏性与原子化回滚**：游戏本体 100% 只读（硬链接零拷贝隔离镜像 + 启动瞬间 NTFS Junction / Symlink 动态挂载，退出自动无痕卸载）；每次模组调整均为类 Git 原子提交，闪退后可一键秒级回退到上次稳定状态与存档锚点。
2. **算法接管约束求解**：DAG 拓扑排序 + 分支限界（Branch-and-Bound）自动识别并拉取缺失前置框架，按框架/本体/汉化补丁智能排定默认最优加载顺序；仅在同优先级互斥时提示二选一。
3. **冲突语义降维与红线图谱**：将底层路径冲突降维为「角色骨骼与动作」「地图世界区块」「文本汉化」等可理解语义并提供一键覆盖权裁决；神经脊线图谱直观呈现「绿色健康主干 + 红色阻断线」，点击红点即可一键解除阻断使整条链路变绿。
4. **起飞前静态安检（Pre-flight Check）与自动二分排错（Auto-Bisect）**：启动前自动拦截版本错配、前置缺失、地图区块重叠与 Java 字节码风险；崩溃后支持 `console.txt` 栈秒级定位与依赖感知对数级（`O(log₂N)`）自动二分排查。
5. **多流派隔离（Profiles）与确定性锁文件（Lockfile）**：不同玩法流派与各自存档完全隔离；支持一键导出/导入含精确哈希、版本号与覆盖规则的锁文件，自动同步创意工坊模组直接开玩。

## 在 Windows 上使用

双击 **Open planner.cmd** 启动本机只读隔离服务与管理界面（或用浏览器打开 `portable/planner.html` 使用离线规划、锁文件导入导出与崩溃日志定位）。双击 **Open snapshots.cmd** 可使用独立的 SHA-256 去重目录快照工具。[完整使用说明](使用说明.md)

## 源码与验证

桌面集成基于 [dgv-sudo/pz-mod-manager](https://github.com/dgv-sudo/pz-mod-manager) 的提交 `b3d7c62cb52a83f0a84dc570498cf7589e42af6b`。上游源码与 MIT 许可证保存在 [source](source/)。

```powershell
node source/app/scripts/build-planner.mjs portable
node source/app/scripts/test-planner.mjs
python -B -m unittest discover -s source/tools -p "test_*.py" -v
python -B research/previous/pz-priority-harness.py
```
