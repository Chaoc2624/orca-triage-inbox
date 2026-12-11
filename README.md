# Orca Board Pro

面向多工作区与多对话 Bot 的 Orca 三合一 Agent 指挥中心（`chaoc2624.triage-inbox`），在一个零构建原生体验插件中融合 **审查看板**、**按天工作日志** 与 **轻量待办派单**。

> 本项目基于开源插件 [`ahang008/orca-review-board`](https://github.com/ahang008/orca-review-board) v0.1.0（MIT License，保留上游 `LICENSE` 与 `ahang008` 版权声明）深度重构演进。

## 核心特性

1. **审查看板（Review Board）**
   - **全站 `Needs you` 拍板事项融合与原地回复**：自动汇总本机全部 Bot 的 `Needs you` 拍板事项，置顶展示于「待审」顶部，并与同 `chat.id` 普通待审卡自动去重；卡片内直接展示上下文、加粗提问、带推荐高亮的一键选项和自定义回复框。
   - **四栏分流 + 60fps 滚轮数字计数器**：原生四栏（**待审 / 进行中 / 暂缓 / 已完成**）配合垂直翻滚 Odometer 动效、单行搜索与工作区筛选、标准/紧凑密度切换（暂缓与已完成均支持回复预览与原地展开全文）。
   - **防回弹持久化游标 + 零挤压轻提示**：单调确认游标 `ackCursor` 与 Fencing Token 杜绝历史对话误回弹；「清空非阻塞」自动保护拍板项，所有报错、通知与 60 秒撤销统一悬浮在右下角，零列表重排。
   - **进行中父子拓扑树与双向直达**：锁定 `workingSinceAt` 稳定锚点并按父子关系成组（子任务以 `├`/`└` 树形缩进与 `子任务` 徽标紧随上游），提供「看子任务 / 回上游」直达按钮；当前所在窗口卡片在四栏均以翠绿边框高亮。
2. **按天工作日志（Daily Worklog，零入侵）**
   - 自动捕获审查完成、拍板决策与待办完成，并结合 Orca 原生 `history:read` 汇总近 14 天各项目、分支、Agent 会话、提交记录与 token 统计（不启本地 HTTP 端口，不依赖外部 MCP 服务）。
   - 侧栏提供「今天 / 昨天 / 近 7 天」左侧卡片时间轴；全屏主编辑区大看板提供 7 天日历条、单日/3 天/7 天切换、项目与 Agent 筛选、一键打开/恢复原会话，以及一键复制 Markdown 日报。
3. **轻量待办与一键派单（Todo & Agent Dispatch）**
   - 侧栏回车快速创建待办，支持显示创建时间、星标一键置顶高优，并在卡片内直接选择工作区与 Agent 派发执行（`agent:launch`）。
   - 主编辑区全屏大看板内置 4 列看板（`待规划 / 待执行 / 执行中 / 已完成`），派发关联的会话完成后自动归档并写入当日工作日志。

## 安装方式

通过 Orca CLI 直接从 GitHub 安装（或从 Orca 客户端插件商店搜索 `Orca Board Pro`）：

```bash
orca plugin install Chaoc2624/orca-triage-inbox
```

安装完成后按命令提示执行 `--approve <fingerprint>` 授权并启用：
- 使用快捷键 `Mod+Alt+R` 或点击底栏托盘图标展开/收起右侧栏；
- 点击侧栏右上角全屏图标，或在命令面板运行 `Orca Board Pro：打开全屏大看板` 打开宽屏日志与 4 列待办看板。

## 本地开发与校验

```bash
orca plugin validate .
orca plugin test .
orca plugin check .
```

## License

[MIT](./LICENSE) — Includes upstream copyright © `ahang008` (`ahang008/orca-review-board`).
