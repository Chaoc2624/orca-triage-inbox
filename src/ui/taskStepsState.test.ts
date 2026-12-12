import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import {
  isTaskStepsDefaultOpen,
  resolveTaskStepsExpanded,
  toggleTaskStepsOverride
} from './taskStepsState'

describe('ui/taskStepsState (Item 159 / Item 165)', () => {
  test('isTaskStepsDefaultOpen opens for all working cards (home chat, parent task, subtask) and stays collapsed for others', () => {
    assert.equal(isTaskStepsDefaultOpen({ bucket: 'working' }), true)
    assert.equal(isTaskStepsDefaultOpen({ bucket: 'review' }), false)
    assert.equal(isTaskStepsDefaultOpen({ bucket: 'snoozed' }), false)
    assert.equal(isTaskStepsDefaultOpen({ bucket: 'done' }), false)
  })

  test('working home chats, parent tasks, and subtasks all default to open, remember manual collapse across refreshes, and can reopen', () => {
    const overrides = new Map<string, boolean>()
    const workingCardIds = ['chat:home-chaobao', 'chat:parent-1', 'chat:sub-1']
    const defaultOpen = isTaskStepsDefaultOpen({ bucket: 'working' })
    assert.equal(defaultOpen, true)

    for (const cardId of workingCardIds) {
      // Initial render: expanded by default without an override entry.
      assert.equal(resolveTaskStepsExpanded(cardId, defaultOpen, overrides), true)
      assert.equal(overrides.has(cardId), false)

      // User clicks toggle-steps to collapse: stored as explicit false.
      assert.equal(toggleTaskStepsOverride(cardId, defaultOpen, overrides), false)
      assert.equal(overrides.get(cardId), false)

      // Subsequent snapshot refreshes keep it collapsed.
      assert.equal(resolveTaskStepsExpanded(cardId, defaultOpen, overrides), false)
      assert.equal(resolveTaskStepsExpanded(cardId, true, overrides), false)

      // User clicks toggle-steps again to re-expand: stored as explicit true.
      assert.equal(toggleTaskStepsOverride(cardId, defaultOpen, overrides), true)
      assert.equal(overrides.get(cardId), true)
      assert.equal(resolveTaskStepsExpanded(cardId, defaultOpen, overrides), true)
    }
  })

  test('non-working cards default to collapsed and remember manual expand across refreshes', () => {
    const overrides = new Map<string, boolean>()
    const cases: Array<{ id: string; bucket: 'review' | 'snoozed' | 'done' }> = [
      { id: 'chat:rev-1', bucket: 'review' },
      { id: 'chat:snz-1', bucket: 'snoozed' },
      { id: 'chat:done-1', bucket: 'done' }
    ]

    for (const c of cases) {
      const defaultOpen = isTaskStepsDefaultOpen({ bucket: c.bucket })
      assert.equal(defaultOpen, false)
      assert.equal(resolveTaskStepsExpanded(c.id, defaultOpen, overrides), false)

      // Click to expand -> remembered across refreshes.
      assert.equal(toggleTaskStepsOverride(c.id, defaultOpen, overrides), true)
      assert.equal(overrides.get(c.id), true)
      assert.equal(resolveTaskStepsExpanded(c.id, defaultOpen, overrides), true)

      // Click again to collapse -> remembered as false.
      assert.equal(toggleTaskStepsOverride(c.id, defaultOpen, overrides), false)
      assert.equal(overrides.get(c.id), false)
      assert.equal(resolveTaskStepsExpanded(c.id, defaultOpen, overrides), false)
    }
  })

  test('overrides are isolated per card id', () => {
    const overrides = new Map<string, boolean>()
    toggleTaskStepsOverride('chat:work-a', true, overrides)
    toggleTaskStepsOverride('chat:done-a', false, overrides)

    assert.equal(resolveTaskStepsExpanded('chat:work-a', true, overrides), false)
    assert.equal(resolveTaskStepsExpanded('chat:work-b', true, overrides), true)
    assert.equal(resolveTaskStepsExpanded('chat:done-a', false, overrides), true)
    assert.equal(resolveTaskStepsExpanded('chat:done-b', false, overrides), false)
  })

  test('panel.ts wiring invariants for Item 159 / Item 165', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')

    assert.equal(panelSrc.includes('expandedStepsIds'), false, 'legacy Set expandedStepsIds should be replaced')
    assert.ok(panelSrc.includes('let taskStepsOpenOverride = new Map<string, boolean>()'))
    assert.ok(panelSrc.includes('const defaultOpen = isTaskStepsDefaultOpen(card)'))
    assert.ok(panelSrc.includes('const isExpanded = resolveTaskStepsExpanded(card.id, defaultOpen, taskStepsOpenOverride)'))
    assert.ok(panelSrc.includes('data-default-open="${defaultOpen ? \'true\' : \'false\'}"'))
    assert.ok(panelSrc.includes('${renderTaskStepsBlock(card)}'))
    assert.equal(panelSrc.includes('renderTaskStepsBlock(card, { isSubtask })'), false)
    assert.ok(panelSrc.includes("const defaultOpen = btn.dataset.defaultOpen === 'true'"))
    assert.ok(panelSrc.includes('toggleTaskStepsOverride(id, defaultOpen, taskStepsOpenOverride)'))
  })
})
