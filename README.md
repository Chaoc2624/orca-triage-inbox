# Orca Board Pro

![Orca Board Pro](./assets/store/cover.png)

面向多工作区与多对话 Bot 的 Orca 四合一 Agent 指挥中心（`chaoc2624.triage-inbox`），在一个零构建原生体验插件中融合 **审查看板**、**现代指挥室**、**按天工作日志与 AI 总结** 以及 **轻量待办派单**，全面跟随 Orca 明暗双主题。

> 本项目基于开源插件 [`ahang008/orca-review-board`](https://github.com/ahang008/orca-review-board) v0.1.0（MIT License，保留上游 `LICENSE` 与 `ahang008` 版权声明）深度重构演进。

## 界面预览

### 1. 三合一侧栏：审查看板、进行中实时步骤与按天时间轴日志

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/store/review-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/store/review-light.png" />
  <img alt="审查看板、进行中实时步骤与按天时间轴日志" src="./assets/store/review-dark.png" />
</picture>

### 2. 全屏大看板：现代换肤指挥室（Bot 拓扑总览 + 项目办公室）

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/store/command-room-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/store/command-room-light.png" />
  <img alt="现代换肤指挥室与项目办公室" src="./assets/store/command-room-dark.png" />
</picture>

### 3. 全屏大看板：多维度 AI 总结报告与交互式状态流转图

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/store/ai-summary-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/store/ai-summary-light.png" />
  <img alt="多维度 AI 总结报告与交互式状态流转图" src="./assets/store/ai-summary-dark.png" />
</picture>

## 核心特性

1. **审查看板（Review Board）**
   - **全站 `Needs you` 拍板事项与交互题直出**：自动汇总本机全部 Bot 的 `Needs you` 拍板事项并置顶，默认展开结构化 Markdown 背景与多题推荐单选框，支持卡片内一键拍板；对阻塞于 `ask_question` 弹窗的普通会话直接预览题目与选项并一键直达。
   - **进行中实时步骤与父子拓扑**：稳定锁定时长并按父子关系成组（支持 `子任务 (N)` 折叠/展开），正在活跃执行的卡片以无断层流光边框区分「思考中 / 执行中（具体工具）」，并默认展开当前回合实时任务步骤进度条。
   - **智能分流 + 前端动态时间 + 后台 AI 语义改标题**：四栏（**待审 / 进行中 / 已完成 / 暂缓**）配合 60fps 滚轮数字计数器、智能空桶跳转、底部居中磨砂悬浮 Toast（零列表挤压），以及自动提炼纯净中文主题标题与前端动态 `今天 / 昨天 / 前天` 时间前缀。
2. **现代指挥室（Command Room）**
   - 原生明暗双主题重绘的宽屏指挥室，提供 **拓扑总览**（Owner → Bots → Workers 与独立会话）与 **项目办公室**（Bots 大厅 + 按项目分组的实时工位与休息区），一键直达任意 Bot 或工作区对话。
3. **按天工作日志与 AI 总结（Daily Worklog & AI Summary）**
   - 结合 Orca 原生 `history:read` 自动归档近 14 天各项目、分支、子任务、提交与 token 统计，支持侧栏吸顶日期时间轴与大看板 7 天日历条。
   - 内置多维度 **AI 总结报告**（今天 / 24h / 昨天 / 近 3 天 / 近 7 天 / 指定日期），自动生成 KPI 概览、可点击联动筛选的 **Statechart 状态流转图**、项目产出汇总表，支持一键复制 Markdown/Mermaid 或派 Agent 深度复盘。
4. **轻量待办与一键派单（Todo & Agent Dispatch）**
   - 侧栏回车快速记待办，星标一键切换高优，直接在卡片内选择工作区与 Agent 派发执行（`agent:launch`）；大看板内置 4 列看板，关联会话完成后自动归档并写入当日日志。

## 安装方式

通过 Orca CLI 直接从 GitHub 安装（或在 Orca 客户端插件商店搜索 `Orca Board Pro`）：

```bash
orca plugin install Chaoc2624/orca-triage-inbox
```

安装完成后按命令提示执行 `--approve <fingerprint>` 授权并启用：
- 使用快捷键 `Mod+Alt+R` 或点击底栏托盘图标展开/收起右侧栏；
- 点击侧栏右上角全屏图标，或在命令面板运行 `Orca Board Pro：打开全屏大看板` 打开指挥室、工作日志、AI 总结与待办看板。

## 本地开发与校验

```bash
orca plugin validate .
orca plugin test .
orca plugin check .
```

## License

[MIT](./LICENSE) — Includes upstream copyright © `ahang008` (`ahang008/orca-review-board`).
