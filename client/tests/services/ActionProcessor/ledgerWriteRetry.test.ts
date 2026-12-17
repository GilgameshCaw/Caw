// A failed stake-ledger write (Tx3) must not be lost.
//
// Before: the failure was logged, the event counted as handled, and any
// replay found the existing domain rows and returned before Tx3. A restart
// between Tx2 and Tx3 had the same effect, since the backlog resumed after
// the newest Action's RawEvent.
//
// The service module is loaded offline with every import replaced, so no
// DB, Redis or RPC is touched.

import { expect } from 'chai'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { compileFunction } from 'node:vm'
import ts from 'typescript'

const SRC = path.resolve(__dirname, '../../../src/services/ActionProcessor/index.ts')

function loadOffline(mocks: Record<string, any>) {
  const { outputText } = ts.transpileModule(readFileSync(SRC, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: SRC,
  })
  const offlineRequire = (name: string) => {
    if (!Object.prototype.hasOwnProperty.call(mocks, name)) throw new Error('Unexpected offline import: ' + name)
    return mocks[name]
  }
  const mod = { exports: {} as any }
  compileFunction(outputText, ['require', 'exports', 'module'], { filename: SRC })(offlineRequire, mod.exports, mod)
  return mod.exports
}

class StaleTokenError extends Error {}
class CawNotFoundError extends Error {}

const event = (id: number) => ({
  id, chainId: 84532, blockNumber: BigInt(1000 + id), logIndex: 0,
  transactionHash: '0x' + String(id).padStart(64, '0'), topics: [], createdAt: new Date(0),
  contractAddress: 'mock-contract',
  data: { actionType: 0, senderId: 5, cawonce: id, text: 'hi' },
})

/** Shared "database" so a second start sees what the first one wrote. */
function makeWorld(events: any[]) {
  return {
    events,
    actions: new Map<number, any>(),   // cawonce -> Action row
    domainDone: new Set<number>(),     // cawonces with domain rows
    ledger: [] as number[],            // cawonces applied to the ledger
    ledgerFailuresLeft: 0,
    registry: {} as Record<string, any>,
  }
}

async function start(world: ReturnType<typeof makeWorld>) {
  const prisma: any = {
    async $connect() {},
    async $disconnect() {},
    async $transaction(cb: any) { return cb(prisma) },
    rawEvent: {
      async findMany({ where }: any) { return world.events.filter(e => e.id > where.id.gt) },
      async findUnique({ where }: any) { return world.events.find(e => e.id === where.id) ?? null },
    },
    action: {
      async findFirst() {
        const rows = [...world.actions.values()].sort((a, b) => b.rawEventId - a.rawEventId)
        return rows[0] ?? null
      },
      async count() { return world.actions.size },
    },
    chainData: {
      async findUnique() { return { value: structuredClone(world.registry) } },
      async upsert({ update }: any) { world.registry = structuredClone(update.value) },
    },
  }
  const realConsole = globalThis.console
  const realSetTimeout = globalThis.setTimeout
  ;(globalThis as any).console = { log() {}, warn() {}, error() {} }
  // Make the in-place back-off instant.
  ;(globalThis as any).setTimeout = (fn: () => void) => { fn(); return 0 }
  try {
    const { actionProcessorService } = loadOffline({
      '@prisma/client': {},
      '../../prismaClient': { prisma },
      '../../Service': {},
      ioredis: class { async subscribe() {} on() {} disconnect() {} },
      zod: { z: { object: () => ({ parse: (v: any) => v, safeParse: () => ({ success: true }) }), string: () => ({ optional: () => ({ default: () => ({}) }) }) } },
      './actionCreation': {
        async createOrFindAction(_tx: any, rawId: number, _chainId: number, rawAction: any) {
          const existing = world.actions.get(rawAction.cawonce)
          if (existing) return { action: existing, shouldProcessDomain: !world.domainDone.has(rawAction.cawonce) }
          const action = { rawEventId: rawId, cawonce: rawAction.cawonce }
          world.actions.set(rawAction.cawonce, action)
          return { action, shouldProcessDomain: true }
        },
        async ensureActionExists(_tx: any, _rawId: number, action: any) { return action },
      },
      './domainProcessor': {
        async resolveActionUsers(rawAction: any) { return { authorId: rawAction.senderId } },
        async processDomainEffects(_tx: any, _action: any, rawAction: any) { world.domainDone.add(rawAction.cawonce) },
      },
      '../UserService': { StaleTokenError },
      './actionHandlers': { CawNotFoundError },
      '../../abi/addresses': { CAW_ACTIONS_ADDRESS: 'mock-contract' },
      '../../utils/trace': { span: (_n: string, _a: any, work: () => any) => work() },
      '../../abi/getActionType': () => 'CAW',
      '../StakeLedger': {
        async verifyMultiplier() {},
        async recordAction(_tx: any, p: any) {
          if (world.ledgerFailuresLeft > 0) { world.ledgerFailuresLeft--; throw new Error('mock: transaction timeout') }
          const c = p.rawAction.cawonce
          if (!world.ledger.includes(c)) world.ledger.push(c)
          return null
        },
      },
    })
    const svc = actionProcessorService.start({ redisUrl: 'mock' }, { declareLoop() {}, heartbeat() {} })
    await svc.started
    await svc.stop()
  } finally {
    ;(globalThis as any).console = realConsole
    ;(globalThis as any).setTimeout = realSetTimeout
  }
}

describe('ActionProcessor / stake-ledger write failures', () => {
  it('retries a transient Tx3 failure in place', async () => {
    const w = makeWorld([event(1), event(2)])
    w.ledgerFailuresLeft = 2
    await start(w)
    expect(w.ledger).to.deep.equal([1, 2])
    expect(Object.keys(w.registry)).to.deep.equal([])
  })

  it('queues the event when Tx3 keeps failing, and a replay applies the ledger step', async () => {
    const w = makeWorld([event(1)])
    w.ledgerFailuresLeft = 99
    await start(w)
    expect(w.ledger).to.deep.equal([])
    expect(Object.keys(w.registry)).to.deep.equal(['1'])
    expect(w.domainDone.has(1)).to.equal(true)

    // Next run: domain rows exist, so the replay takes the existing-action path.
    w.ledgerFailuresLeft = 0
    await start(w)
    expect(w.ledger).to.deep.equal([1])
  })

  it('re-runs the newest event on restart, so a stop between Tx2 and Tx3 is recovered', async () => {
    const w = makeWorld([event(1), event(2)])
    // State left by a stop after event 2's Tx2: Action + domain rows, no ledger.
    w.actions.set(1, { rawEventId: 1, cawonce: 1 }); w.domainDone.add(1); w.ledger.push(1)
    w.actions.set(2, { rawEventId: 2, cawonce: 2 }); w.domainDone.add(2)
    await start(w)
    expect(w.ledger).to.deep.equal([1, 2])
  })
})
