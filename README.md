# 审查看板 (Triage Inbox) for Orca

面向多工作区与多对话 Bot 的 Orca 右侧栏审查看板插件（`chaoc2624.triage-inbox`），将所有待审回复、全站 `Needs you` 拍板事项与进行中的上下游协作统一收拢到一处。

> 本项目基于开源插件 [`ahang008/orca-review-board`](https://github.com/ahang008/orca-review-board) v0.1.0（MIT License，保留上游 `LICENSE` 与 `ahang008` 版权声明）深度重构演进。

## 核心特性

1. **全站 `Needs you` 拍板事项融合与原地回复**
   - 自动汇总本机全部 Bot 的 `Needs you` 拍板事项，置顶展示于「待审」顶部，并与同 `chat.id` 的普通待审会话卡自动去重。
   - 卡片内直接展示背景上下文、加粗提问与一键预设选项（带推荐项高亮）以及自定义回复框，无需在多个窗口之间来回切换。
2. **四栏分流 + 防回弹持久化游标**
   - 原生四栏 Tabs：**待审 / 进行中 / 暂缓 / 已完成**，支持单行搜索与工作区筛选、紧凑/标准密度切换。
   - 持久化单调确认游标 `ackCursor` 与 Fencing Token，已确认完成的对话不会因短暂抖动、`NO_REPLY` 或重启反复回弹。
   - 支持一键「清空非阻塞」（自动跳过需拍板项与 `Needs you` 事项）并在底部右下角提供 60 秒无损撤销轻提示，全流程零列表挤压。
3. **进行中父子拓扑稳定排序与双向直达**
   - 锁定进入运行态的稳定时间锚点 `workingSinceAt`，并按父子拓扑自动成组（上游母对话在上，子任务以树形缩进 `├`/`└` 与 `子任务` 徽标紧随其下），并发输出期间卡片绝不上下互跳。
   - 协作卡片内置「看子任务 / 回上游」双向直达按钮；当前所在窗口卡片在四栏中均以鲜明翠绿边框与柔和底色高亮区分。
4. **低开销双轨同步与首屏零等待**
   - 快慢双轨按需同步、静默零写盘（`dirty === false` 不落盘），面板首帧直接水合本地缓存。
   - 首次启用支持只读兼容迁移旧版 `ahang008.review-board` 已完成游标锚点（不修改原版数据目录）。

## 安装方式

通过 Orca CLI 直接从 GitHub 安装（或从 Orca 客户端插件商店搜索 `Triage Inbox`）：

```bash
orca plugin install Chaoc2624/orca-triage-inbox
```

安装完成后按命令提示执行 `--approve <fingerprint>` 授权并启用，使用快捷键 `Mod+Alt+R`（或点击底栏托盘图标）随时展开/收起右侧审查看板。

## 本地开发与校验

```bash
orca plugin validate .
orca plugin test .
orca plugin check .
```

## License

[MIT](./LICENSE) — Includes upstream copyright © `ahang008` (`ahang008/orca-review-board`).
