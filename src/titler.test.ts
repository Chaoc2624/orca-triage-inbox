import { assert, describe, test } from 'orca/testing'
import {
  buildTitleContextFromTranscript,
  isVagueOpeningMessage,
  normalizeTitleLedger,
  rememberTitle,
  sanitizeGeneratedTitle,
  stripLegacyStampPrefix,
  titleNeedsAiUpgrade,
  trimTitleAtWordBoundary
} from './titler'

describe('semantic AI title engine', () => {
  test('strips legacy ChatStamp prefixes and detects vague opening messages', () => {
    assert.equal(stripLegacyStampPrefix('1211 | 探索 | /poteto-mode你看这个'), '/poteto-mode你看这个')
    assert.equal(stripLegacyStampPrefix('1210｜优化｜卡片布局重构'), '卡片布局重构')
    assert.equal(isVagueOpeningMessage('/poteto-mode https://x.com/foo/status/123 你看这个'), true)
    assert.equal(isVagueOpeningMessage('继续'), true)
    assert.equal(isVagueOpeningMessage('把爆款选题工作台集成到在线看板 acme-board 里面'), false)
  })

  test('waits for later turns when turn 1 is vague and uses assistant summary to enrich context', () => {
    const vagueOnly = buildTitleContextFromTranscript([
      { role: 'user', text: '/poteto-mode https://x.com/a/1 你看这个' }
    ])
    assert.equal(vagueOnly.ready, false)

    const enriched = buildTitleContextFromTranscript([
      { role: 'user', text: '/poteto-mode https://x.com/a/1 你看这个' },
      { role: 'assistant', text: '你的目标是拆清爆款选题工作台差异，并将其最小改动集成到在线看板 acme-board 中。' }
    ])
    assert.equal(enriched.ready, true)
    assert.equal(enriched.richEnough, true)
  })

  test('sanitizes AI output to pure concise topic without date or category prefixes', () => {
    assert.equal(sanitizeGeneratedTitle('“1211 | 探索 | 爆款选题工作台集成至 acme-board。”'), '爆款选题工作台集成至 acme-board')
    assert.equal(sanitizeGeneratedTitle('标题：今天 23:41 修复审批状态滞留'), '修复审批状态滞留')
    // Never slices through the middle of a version or English token (e.g. `v0.1.10` -> lone `v`).
    assert.equal(sanitizeGeneratedTitle('收口迁移改动并升级 Shiponce SDK v0.1.10'), '收口迁移改动并升级 Shiponce SDK')
    assert.equal(trimTitleAtWordBoundary('优化 TypeScript 类型推导与 tsconfig 配置项', 24, 28), '优化 TypeScript 类型推导与 tsconfig')
    assert.equal(trimTitleAtWordBoundary('优化 TypeScript 类型推导与 tsconfig.compilerOptions', 24, 28), '优化 TypeScript 类型推导')
    // When a short English token completes right within soft cap (<= 28), keep it whole instead of chopping mid-word.
    assert.equal(trimTitleAtWordBoundary('排查并修复 Orca Board Pro 卡片样式', 24, 28), '排查并修复 Orca Board Pro 卡片样')
  })

  test('respects manual user renames and avoids redundant re-titling once settled', () => {
    const ledger = rememberTitle(normalizeTitleLedger(null), 'sess-1', {
      title: '爆款选题工作台集成至 acme-board',
      turnCount: 2,
      updatedAt: 1000,
      settled: true
    })
    assert.equal(titleNeedsAiUpgrade('爆款选题工作台集成至 acme-board', ledger.records['sess-1']), false)
    assert.equal(titleNeedsAiUpgrade('我手动改的自定义标题', ledger.records['sess-1']), false)
    assert.equal(titleNeedsAiUpgrade('1211 | 探索 | /poteto-mode你看这个', undefined), true)
    assert.equal(titleNeedsAiUpgrade('主聊天', undefined), false)
  })
})
