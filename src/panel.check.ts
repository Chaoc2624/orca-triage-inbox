// Render check scenarios for `orca plugin check` and `orca plugin shot`.
// Covers empty, all 4 populated tabs (with current-window & new-arrival highlights), standard density, and undo.
import { defineCheck } from 'orca/testing'
import type { BoardSnapshot, ReviewCard } from './protocol'

const now = Date.UTC(2026, 11, 11, 10, 0, 0)

const sampleCards: ReviewCard[] = [
  {
    id: 's-decision',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'waiting',
    bucket: 'review',
    needsDecision: true,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-1',
    workspace: '前端改版',
    repo: 'web-client',
    paneKey: 'p-1',
    title: '首页导航与交互方案确认',
    replyPreview: '已整理好两版首屏导航文案和按钮层级，请确认采用方案一还是方案二后再推送上线。',
    promptPreview: '请对比两版首屏信息密度并给出建议',
    updatedAt: now - 3 * 60 * 1000,
    reviewSinceAt: now - 3 * 60 * 1000,
    completedAt: null,
    snooze: null
  },
  {
    id: 's-bot-topic',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    bucket: 'review',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'folder:bot-eng',
    workspace: '工程助手',
    repo: 'Bots',
    paneKey: 'p-3',
    isBotChat: true,
    botName: '工程助手',
    title: '1211｜优化｜本地审查看板 Triage Inbox 改造',
    replyPreview:
      '已完成非对称单排按钮、零高度塌陷展开全文、当前窗口高亮与四栏视觉全面重构，全部 60+ 项单测与 320px 实拍验收均已通过，请复核最终效果。',
    promptPreview: '请汇报 v0.3.0 UI 升级进展与验收结果',
    updatedAt: now - 12 * 60 * 1000,
    reviewSinceAt: now - 12 * 60 * 1000,
    completedAt: null,
    snooze: null
  },
  {
    id: 's-bot-home',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    bucket: 'review',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'folder:bot-growth',
    workspace: '增长助手',
    repo: 'Bots',
    paneKey: 'p-2',
    isBotChat: true,
    isHomeChat: true,
    botName: '增长助手',
    title: '主聊天',
    replyPreview: '全部模板演示文档已清理完毕，本轮核验与防复发改造全部收官。',
    promptPreview: '同步确认全部站点的模板样例清理状态',
    updatedAt: now - 25 * 60 * 1000,
    reviewSinceAt: now - 25 * 60 * 1000,
    completedAt: null,
    snooze: null
  },
  {
    id: 's-working-1',
    kind: 'chat',
    agent: 'codex',
    rawState: 'done',
    bucket: 'working',
    needsDecision: false,
    activeChildCount: 2,
    waitingForChildren: true,
    childSessionIds: ['s-working-2', 's-working-3'],
    worktreeId: 'wt-2',
    workspace: '后端接口服务',
    repo: 'acme-platform',
    paneKey: 'p-4',
    title: '多路并发压测与慢查询排查',
    promptPreview: '对比索引改写前后的 P99 响应耗时并输出复核报告',
    replyPreview: '正在汇总 2 个并发压测子任务结果，初步 P99 已下降 42%。',
    updatedAt: now - 45 * 1000,
    reviewSinceAt: null,
    completedAt: null,
    snooze: null
  },
  {
    id: 's-working-2',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'working',
    bucket: 'working',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    delegatedReviewerName: '后端接口服务',
    parentSessionId: 's-working-1',
    parentSessionTitle: '后端接口服务',
    worktreeId: 'wt-ui',
    workspace: 'triage-ui-v030',
    repo: 'orca-triage-inbox',
    paneKey: 'p-4b',
    title: '审查看板 v0.3.0 窄栏实拍与样式走查',
    promptPreview: '检查 320px 宽度下四栏卡片的对齐、截断与色彩层次',
    replyPreview: '',
    updatedAt: now - 3 * 60 * 1000,
    reviewSinceAt: null,
    completedAt: null,
    snooze: null
  },
  {
    id: 's-snoozed-1',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    bucket: 'snoozed',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'folder:bot-ops',
    workspace: '运维助手',
    repo: 'Bots',
    paneKey: 'p-5',
    isBotChat: true,
    botName: '运维助手',
    title: '1210｜探索｜多节点网络拓扑与路由策略复核',
    replyPreview: '双路由分流规则已同步完成，等待周末有空再复核备用节点健康度与延迟曲线。',
    updatedAt: now - 3 * 60 * 60 * 1000,
    reviewSinceAt: now - 3 * 60 * 60 * 1000,
    completedAt: null,
    snooze: {
      mode: 'until_new_reply',
      snoozedAt: now - 30 * 60 * 1000,
      untilAt: null
    }
  },
  {
    id: 's-snoozed-2',
    kind: 'chat',
    agent: 'claude',
    rawState: 'done',
    bucket: 'snoozed',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-3',
    workspace: '运维脚本',
    repo: 'infra-ops',
    paneKey: 'p-6',
    title: '定时巡检告警阈值微调',
    replyPreview: '已将告警阈值从 85% 调整为 90%，2 小时后复查错误率趋势。',
    updatedAt: now - 50 * 60 * 1000,
    reviewSinceAt: now - 50 * 60 * 1000,
    completedAt: null,
    snooze: {
      mode: 'until_time',
      snoozedAt: now - 20 * 60 * 1000,
      untilAt: now + 100 * 60 * 1000
    }
  },
  {
    id: 's-done-1',
    kind: 'chat',
    agent: 'claude',
    rawState: 'done',
    bucket: 'done',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-3',
    workspace: '运维脚本',
    repo: 'infra-ops',
    paneKey: 'p-7',
    title: '容器镜像构建提速排查',
    replyPreview: '通过分层缓存复用，构建耗时已从 8 分钟稳定降到 90 秒。',
    updatedAt: now - 2 * 60 * 60 * 1000,
    reviewSinceAt: null,
    completedAt: now - 60 * 60 * 1000,
    snooze: null
  },
  {
    id: 's-done-2',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    bucket: 'done',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'folder:bot-eng',
    workspace: '工程助手',
    repo: 'Bots',
    paneKey: 'p-8',
    isBotChat: true,
    botName: '工程助手',
    title: '1209｜修复｜Webhook 签名校验与配置写入',
    replyPreview: '全部环境配置已写入并实测返回 200 success。',
    updatedAt: now - 5 * 60 * 60 * 1000,
    reviewSinceAt: null,
    completedAt: now - 4 * 60 * 60 * 1000,
    snooze: null
  },
  {
    id: 's-done-3',
    kind: 'chat',
    agent: 'codex',
    rawState: 'done',
    bucket: 'done',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-4',
    workspace: '支付网关',
    repo: 'billing-core',
    paneKey: 'p-9',
    title: 'Webhook 幂等键去重与重试退避',
    replyPreview: '补齐唯一索引与指数退避单元测试，CI 全绿已合入主干。',
    updatedAt: now - 9 * 60 * 60 * 1000,
    reviewSinceAt: null,
    completedAt: now - 8 * 60 * 60 * 1000,
    snooze: null
  }
]

function makeSnapshot(overrides: Partial<BoardSnapshot> = {}): BoardSnapshot {
  return {
    cards: [],
    workspaces: [
      { name: '前端改版', repo: 'web-client', reviewCount: 1, workingCount: 0, snoozedCount: 0 },
      { name: '工程助手', repo: 'Bots', reviewCount: 1, workingCount: 0, snoozedCount: 0 },
      { name: '增长助手', repo: 'Bots', reviewCount: 1, workingCount: 0, snoozedCount: 0 },
      { name: '后端接口服务', repo: 'acme-platform', reviewCount: 0, workingCount: 1, snoozedCount: 0 },
      { name: 'triage-ui-v030', repo: 'orca-triage-inbox', reviewCount: 0, workingCount: 1, snoozedCount: 0 },
      { name: '运维助手', repo: 'Bots', reviewCount: 0, workingCount: 0, snoozedCount: 1 }
    ],
    focusedWorkspace: '工程助手',
    focusedWorkspaceId: 'folder:bot-eng',
    focusedSessionId: 's-bot-topic',
    recentArrivals: null,
    settings: {
      workspaceScope: 'all',
      defaultDensity: 'compact',
      defaultSnoozeMode: 'until_new_reply',
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: { review: 0, needsDecision: 0, working: 0, snoozed: 0, done: 0 },
    revision: 1,
    refreshedAt: now,
    error: null,
    ...overrides
  }
}

const fullSnap = makeSnapshot({
  cards: sampleCards,
  counts: { review: 3, needsDecision: 1, working: 2, snoozed: 2, done: 3 }
})

const pendingHighlightSnap = makeSnapshot({
  cards: sampleCards,
  counts: { review: 3, needsDecision: 1, working: 2, snoozed: 2, done: 3 },
  focusedWorkspace: '工程助手',
  focusedWorkspaceId: 'folder:bot-eng',
  focusedSessionId: 's-bot-topic',
  recentArrivals: {
    reviewIds: ['s-bot-home'],
    workingIds: [],
    reviewDelta: 1,
    workingDelta: 0,
    expiresAt: 0
  }
})

const runningHighlightSnap = makeSnapshot({
  cards: sampleCards,
  counts: { review: 3, needsDecision: 1, working: 2, snoozed: 2, done: 3 },
  focusedWorkspace: 'triage-ui-v030',
  focusedWorkspaceId: 'wt-ui',
  focusedSessionId: 's-working-2',
  recentArrivals: {
    reviewIds: [],
    workingIds: ['s-working-1'],
    reviewDelta: 0,
    workingDelta: 1,
    expiresAt: 0
  }
})

const snoozedSnap = makeSnapshot({
  cards: sampleCards,
  counts: { review: 3, needsDecision: 1, working: 2, snoozed: 2, done: 3 },
  focusedWorkspace: '运维助手',
  focusedWorkspaceId: 'folder:bot-ops',
  focusedSessionId: 's-snoozed-1'
})

const doneSnap = makeSnapshot({
  cards: sampleCards,
  counts: { review: 3, needsDecision: 1, working: 2, snoozed: 2, done: 3 },
  focusedWorkspace: '运维脚本',
  focusedWorkspaceId: 'wt-3',
  focusedSessionId: 's-done-1'
})

const needsYouItemCard: ReviewCard = {
  id: 'item:145',
  kind: 'item',
  agent: 'antigravity',
  rawState: 'waiting',
  bucket: 'review',
  needsDecision: true,
  activeChildCount: 0,
  waitingForChildren: false,
  worktreeId: 'folder:bot-eng',
  workspace: '工程助手',
  repo: 'Bots',
  paneKey: 'p-item-145',
  isBotChat: true,
  botName: '工程助手',
  title: '审查看板 v0.4.0 发布策略与默认图标确认',
  replyPreview: '是否现在将 Stacked Tray (B) 方案与 Needs you 原地拍板一并合入 main 并重装？',
  itemNumber: 145,
  itemUid: 'uid-item-145',
  itemChatId: '0fbae90d-3b51-4832-b0ab-4373de173e30',
  itemChatTitle: '1211｜优化｜继续',
  itemContext:
    '已完成 Stacked Tray (B) 图标质检与全站 Needs you 拍板卡片开发，单测与 320px 窄栏布局校验全绿，等待你拍板是否立即发布。',
  itemQuestions: [
    {
      prompt: '是否现在合入 main 并重装 local.triage-inbox 0.4.0？',
      options: [
        { label: '立即合入并重装 0.4.0', detail: '同步更新主仓并重启插件生效' },
        { label: '先在当前分支预览再决定', detail: '保持主仓不变' }
      ],
      recommended: 0
    }
  ],
  itemVersion: 4,
  updatedAt: now - 90 * 1000,
  reviewSinceAt: now - 90 * 1000,
  completedAt: null,
  snooze: null
}

const needsYouSnap = makeSnapshot({
  cards: [needsYouItemCard, ...sampleCards],
  counts: { review: 4, needsDecision: 2, working: 2, snoozed: 2, done: 3 },
  focusedWorkspace: '工程助手',
  focusedWorkspaceId: 'folder:bot-eng',
  focusedSessionId: 's-bot-topic',
  recentArrivals: {
    reviewIds: ['item:145'],
    workingIds: [],
    reviewDelta: 1,
    workingDelta: 0,
    expiresAt: 0
  }
})

export default defineCheck({
  empty: {
    requests: {
      'board.get': () => makeSnapshot()
    }
  },
  needs_you_item: {
    persisted: {
      plugin: {
        activeTab: 'review',
        densityMode: 'compact'
      }
    },
    requests: {
      'board.get': () => needsYouSnap
    }
  },
  compact_review_queue: {
    persisted: {
      plugin: {
        activeTab: 'review',
        densityMode: 'compact'
      }
    },
    requests: {
      'board.get': () => fullSnap
    }
  },
  pending_tab: {
    persisted: {
      plugin: {
        activeTab: 'review',
        densityMode: 'compact'
      }
    },
    requests: {
      'board.get': () => pendingHighlightSnap
    }
  },
  reply_expanded: {
    persisted: {
      plugin: {
        activeTab: 'review',
        densityMode: 'compact',
        previewReplyId: 's-bot-topic',
        previewDetailText:
          '### 本轮 v0.3.0 改造已完成\n\n- **非对称单排按钮**：主操作 `[完成] [查看] [回复]` 宽裕好点，低频 `暂缓` 缩为最右图标。\n- **无感展开全文**：加载期间保留原摘要高度零塌陷，并静默预热前 4 张待审卡。\n- **实时感知高亮**：支持当前所在窗口卡片高亮及基线后新增条目提醒。\n\n请确认是否可以直接发布并推送主分支？'
      }
    },
    requests: {
      'board.get': () => fullSnap
    }
  },
  standard_density: {
    persisted: {
      plugin: {
        activeTab: 'review',
        densityMode: 'standard'
      }
    },
    requests: {
      'board.get': () => fullSnap
    }
  },
  running_tab: {
    persisted: {
      plugin: {
        activeTab: 'working',
        densityMode: 'compact'
      }
    },
    requests: {
      'board.get': () => runningHighlightSnap
    }
  },
  snoozed_tab: {
    persisted: {
      plugin: {
        activeTab: 'snoozed',
        densityMode: 'compact'
      }
    },
    requests: {
      'board.get': () => snoozedSnap
    }
  },
  completed_tab: {
    persisted: {
      plugin: {
        activeTab: 'done',
        densityMode: 'compact'
      }
    },
    requests: {
      'board.get': () => doneSnap
    }
  },
  undo_callout: {
    persisted: {
      plugin: {
        activeTab: 'review',
        densityMode: 'compact',
        undoBanner: {
          batchId: 'undo-preview-1',
          clearedCount: 2,
          skippedDecisionCount: 1,
          expiresAt: 0
        }
      }
    },
    requests: {
      'board.get': () =>
        makeSnapshot({
          cards: sampleCards.map((c) =>
            c.id === 's-bot-home' || c.id === 's-bot-topic'
              ? { ...c, bucket: 'done', completedAt: now }
              : c
          ),
          counts: { review: 1, needsDecision: 1, working: 2, snoozed: 2, done: 5 }
        })
    }
  }
})
