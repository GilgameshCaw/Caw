import { expect } from 'chai'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runOnce } from '../src/services/CawAI/index'
import { fetchNewMentions, type Cursor, type PendingMention } from '../src/services/CawAI/mentionWatcher'
import type { CawAIConfig } from '../src/services/CawAI/config'
import type { BudgetTracker } from '../src/services/CawAI/budget'
import type { RagIndex } from '../src/services/CawAI/rag/search'

const dummyCfg = {
  apiUrl: 'https://example.test',
  profileTokenId: 1,
  dailyUsdBudget: 1,
  maxReplyChars: 400,
  aiMarker: ' [AI]',
  pollIntervalMs: 60_000,
  ragIndexPath: '',
  anthropicApiKey: 'test',
  model: 'claude-test',
  sessionPrivateKey: '0x' + '11'.repeat(32),
  sessionAddress: '0x' + '22'.repeat(20),
  l2ChainId: 84532,
  cawActionsAddress: '0x' + '33'.repeat(20),
  networkId: 1,
} as unknown as CawAIConfig

const dummyRag = {
  search: async () => [],
  formatForPrompt: () => '',
} as unknown as RagIndex

function makeMention(id: number): PendingMention {
  return {
    notificationId: id,
    cawId: `caw-${id}`,
    cawText: `hello ${id}`,
    authorTokenId: 100 + id,
    authorUsername: `user${id}`,
    createdAt: new Date().toISOString(),
  }
}

describe('CawAI mention cursor safety (N-1)', () => {
  it('1. stops cursor at last completed mention on mid-batch budget exhaustion and processes rest next tick', async () => {
    const allMentions = [makeMention(10), makeMention(11), makeMention(12)]
    const replied = new Set<number>()
    const persisted: number[] = []
    let remainingBudget = 1 // enough for 1 reply

    const budget = {
      hasBudget: () => remainingBudget > 0,
      record: async () => { remainingBudget -= 1 },
    } as unknown as BudgetTracker

    const deps = {
      fetchNewMentions: async (_cfg: CawAIConfig, cursor: Cursor) => ({
        mentions: allMentions.filter(m => m.notificationId > cursor.lastSeenNotificationId && !replied.has(m.notificationId)),
        newCursor: { lastSeenNotificationId: 12 },
      }),
      embedQuery: async () => [],
      generateReply: async (_cfg: CawAIConfig, p: any) => ({ text: `reply to ${p.userContent}`, usdCost: 1 }),
      postReply: async (_cfg: CawAIConfig, p: any) => ({ ok: true as const, cawId: `reply-${p.parentCawId}` }),
      markReplied: async (_cfg: CawAIConfig, ids: number[]) => { ids.forEach(id => replied.add(id)) },
      persistCursor: async (c: Cursor) => { persisted.push(c.lastSeenNotificationId) },
    }

    // Tick 1: only 10 fits in budget -> cursor must stop at 10 (not 12)
    const cursorAfterTick1 = await runOnce(dummyCfg, dummyRag, budget, { lastSeenNotificationId: 0 }, deps)
    expect(cursorAfterTick1.lastSeenNotificationId).to.equal(10)
    expect(persisted).to.deep.equal([10])
    expect([...replied]).to.deep.equal([10])

    // Tick 2: budget reset -> 11 and 12 are processed and cursor reaches 12
    remainingBudget = 10
    const cursorAfterTick2 = await runOnce(dummyCfg, dummyRag, budget, cursorAfterTick1, deps)
    expect(cursorAfterTick2.lastSeenNotificationId).to.equal(12)
    expect([...replied]).to.deep.equal([10, 11, 12])
  })

  it('2. breaks immediately on transient postReply failure (preventing Lambda cold-start duplicates) and recovers next tick', async () => {
    const allMentions = [makeMention(10), makeMention(11), makeMention(12)]
    const posted: string[] = []
    const persisted: number[] = []
    let fail11Once = true

    const budget = {
      hasBudget: () => true,
      record: async () => {},
    } as unknown as BudgetTracker

    // Simulate Lambda cold start: no local replied set persisted across invocations
    const deps = {
      fetchNewMentions: async (_cfg: CawAIConfig, cursor: Cursor) => ({
        mentions: allMentions.filter(m => m.notificationId > cursor.lastSeenNotificationId),
        newCursor: { lastSeenNotificationId: 12 },
      }),
      embedQuery: async () => [],
      generateReply: async (_cfg: CawAIConfig, p: any) => ({ text: `reply to ${p.userContent}`, usdCost: 0.01 }),
      postReply: async (_cfg: CawAIConfig, p: any) => {
        if (p.parentCawId === 'caw-11' && fail11Once) {
          fail11Once = false
          return { ok: false as const, error: 'temporary 503' }
        }
        posted.push(p.parentCawId)
        return { ok: true as const, cawId: `reply-${p.parentCawId}` }
      },
      markReplied: async () => {},
      persistCursor: async (c: Cursor) => { persisted.push(c.lastSeenNotificationId) },
    }

    // Tick 1: 10 succeeds, 11 fails -> breaks immediately so 12 is NOT processed yet; cursor stops at 10
    const cursor1 = await runOnce(dummyCfg, dummyRag, budget, { lastSeenNotificationId: 0 }, deps)
    expect(cursor1.lastSeenNotificationId).to.equal(10)
    expect(persisted).to.deep.equal([10])
    expect(posted).to.deep.equal(['caw-10'])

    // Tick 2: [11, 12] are processed once each and cursor advances to 12
    const cursor2 = await runOnce(dummyCfg, dummyRag, budget, cursor1, deps)
    expect(cursor2.lastSeenNotificationId).to.equal(12)
    expect(posted).to.deep.equal(['caw-10', 'caw-11', 'caw-12'])
    expect(persisted).to.deep.equal([10, 11, 12])
  })

  it('3. preserves cursor for completed mention when generateReply throws on subsequent mention', async () => {
    const persisted: number[] = []
    const replied = new Set<number>()

    const budget = {
      hasBudget: () => true,
      record: async () => {},
    } as unknown as BudgetTracker

    const cursor1 = await runOnce(dummyCfg, dummyRag, budget, { lastSeenNotificationId: 0 }, {
      fetchNewMentions: async () => ({
        mentions: [makeMention(10), makeMention(11)],
        newCursor: { lastSeenNotificationId: 11 },
      }),
      embedQuery: async () => [],
      generateReply: async (_cfg, p) => {
        if (p.userContent === 'hello 11') throw new Error('Anthropic 529 overloaded')
        return { text: 'ok', usdCost: 0.01 }
      },
      postReply: async (_cfg, p) => ({ ok: true as const, cawId: `reply-${p.parentCawId}` }),
      markReplied: async (_cfg, ids) => { ids.forEach(id => replied.add(id)) },
      persistCursor: async (c) => { persisted.push(c.lastSeenNotificationId) },
    })

    expect(cursor1.lastSeenNotificationId).to.equal(10)
    expect(persisted).to.deep.equal([10])
    expect([...replied]).to.deep.equal([10])
  })

  it('4. advances cursor to trailing newCursor (15) after all actionable mentions succeed', async () => {
    const persisted: number[] = []

    const budget = {
      hasBudget: () => true,
      record: async () => {},
    } as unknown as BudgetTracker

    const cursor1 = await runOnce(dummyCfg, dummyRag, budget, { lastSeenNotificationId: 0 }, {
      fetchNewMentions: async () => ({
        mentions: [makeMention(10), makeMention(11)],
        newCursor: { lastSeenNotificationId: 15 },
      }),
      embedQuery: async () => [],
      generateReply: async () => ({ text: 'ok', usdCost: 0.01 }),
      postReply: async (_cfg, p) => ({ ok: true as const, cawId: `reply-${p.parentCawId}` }),
      markReplied: async () => {},
      persistCursor: async (c) => { persisted.push(c.lastSeenNotificationId) },
    })

    expect(cursor1.lastSeenNotificationId).to.equal(15)
    expect(persisted).to.deep.equal([10, 11, 15])
  })

  it('5. advances and persists cursor when mentions is empty but newCursor advanced', async () => {
    const persisted: number[] = []

    const budget = {
      hasBudget: () => true,
      record: async () => {},
    } as unknown as BudgetTracker

    const cursor1 = await runOnce(dummyCfg, dummyRag, budget, { lastSeenNotificationId: 10 }, {
      fetchNewMentions: async () => ({
        mentions: [],
        newCursor: { lastSeenNotificationId: 14 },
      }),
      persistCursor: async (c) => { persisted.push(c.lastSeenNotificationId) },
    })

    expect(cursor1.lastSeenNotificationId).to.equal(14)
    expect(persisted).to.deep.equal([14])
  })

  it('6. fetchNewMentions does not persist cursor as a side effect', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cawai-cursor-test-'))
    const origCwd = process.cwd()
    const origFetch = globalThis.fetch

    process.chdir(tmpDir)
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          notifications: [
            {
              id: 25,
              createdAt: new Date().toISOString(),
              actor: { tokenId: 125, username: 'alice' },
              caw: { id: 'caw-25', content: 'ping' },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch

    try {
      const { mentions, newCursor } = await fetchNewMentions(dummyCfg, { lastSeenNotificationId: 0 })
      expect(mentions.length).to.equal(1)
      expect(newCursor.lastSeenNotificationId).to.equal(25)
      // state/cawai-cursor.json must NOT have been written by fetchNewMentions
      expect(fs.existsSync(path.join(tmpDir, 'state', 'cawai-cursor.json'))).to.equal(false)
    } finally {
      globalThis.fetch = origFetch
      process.chdir(origCwd)
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('7. catches postReply throw, stops batch, and returns advanced cursor for completed mentions', async () => {
    const persisted: number[] = []
    const attempted: string[] = []
    const replied = new Set<number>()

    const budget = {
      hasBudget: () => true,
      record: async () => {},
    } as unknown as BudgetTracker

    const cursor1 = await runOnce(dummyCfg, dummyRag, budget, { lastSeenNotificationId: 0 }, {
      fetchNewMentions: async () => ({
        mentions: [makeMention(10), makeMention(11), makeMention(12)],
        newCursor: { lastSeenNotificationId: 12 },
      }),
      embedQuery: async () => [],
      generateReply: async () => ({ text: 'ok', usdCost: 0.01 }),
      postReply: async (_cfg, p) => {
        attempted.push(p.parentCawId)
        if (p.parentCawId === 'caw-11') {
          throw new Error('fetchParentCawInfo failed')
        }
        return { ok: true as const, cawId: `reply-${p.parentCawId}` }
      },
      markReplied: async (_cfg, ids) => { ids.forEach(id => replied.add(id)) },
      persistCursor: async (c) => { persisted.push(c.lastSeenNotificationId) },
    })

    expect(cursor1.lastSeenNotificationId).to.equal(10)
    expect(persisted).to.deep.equal([10])
    expect(attempted).to.deep.equal(['caw-10', 'caw-11'])
    expect([...replied]).to.deep.equal([10])
  })

  it('8. skips poison-pill mention after maxRetriesPerMention failures and advances through subsequent mentions', async () => {
    const allMentions = [makeMention(10), makeMention(11), makeMention(12)]
    const failureCounts = new Map<number, number>()
    const posted: string[] = []
    const persisted: number[] = []

    const budget = {
      hasBudget: () => true,
      record: async () => {},
    } as unknown as BudgetTracker

    const deps = {
      fetchNewMentions: async (_cfg: CawAIConfig, cursor: Cursor) => ({
        mentions: allMentions.filter(m => m.notificationId > cursor.lastSeenNotificationId),
        newCursor: { lastSeenNotificationId: 12 },
      }),
      embedQuery: async () => [],
      generateReply: async () => ({ text: 'ok', usdCost: 0.01 }),
      postReply: async (_cfg: CawAIConfig, p: any) => {
        if (p.parentCawId === 'caw-11') {
          return { ok: false as const, error: 'permanent 400' }
        }
        posted.push(p.parentCawId)
        return { ok: true as const, cawId: `reply-${p.parentCawId}` }
      },
      markReplied: async () => {},
      persistCursor: async (c: Cursor) => { persisted.push(c.lastSeenNotificationId) },
      failureCounts,
      maxRetriesPerMention: 3,
    }

    // Attempt 1: 10 succeeds (cursor=10), 11 fails (count=1) -> break (12 untouched)
    const c1 = await runOnce(dummyCfg, dummyRag, budget, { lastSeenNotificationId: 0 }, deps)
    expect(c1.lastSeenNotificationId).to.equal(10)
    expect(failureCounts.get(11)).to.equal(1)
    expect(posted).to.deep.equal(['caw-10'])

    // Attempt 2: 11 fails (count=2) -> break (cursor remains 10)
    const c2 = await runOnce(dummyCfg, dummyRag, budget, c1, deps)
    expect(c2.lastSeenNotificationId).to.equal(10)
    expect(failureCounts.get(11)).to.equal(2)
    expect(posted).to.deep.equal(['caw-10'])

    // Attempt 3: 11 fails 3rd time -> skipped as poison-pill, 12 succeeds, cursor reaches 12
    const c3 = await runOnce(dummyCfg, dummyRag, budget, c2, deps)
    expect(c3.lastSeenNotificationId).to.equal(12)
    expect(failureCounts.has(11)).to.equal(false)
    expect(posted).to.deep.equal(['caw-10', 'caw-12'])
    expect(persisted).to.deep.equal([10, 11, 12])
  })
})
