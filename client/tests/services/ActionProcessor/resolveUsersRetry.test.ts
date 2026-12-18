// A transient failure while resolving an action's profiles must not drop it.
//
// resolveActionUsers() reads L1 (ownerOf / usernames) the first time a node
// sees a profile. Before: any error other than StaleTokenError (an RPC
// timeout on both transports, a 429, a reset connection) made handleRawAction
// log and return. The event counted as handled, so it never reached the
// failed-event registry: no Action row, no post/like/follow, and no
// stake-ledger entry, which later halts the ledger with DIVERGENCE.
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

function makeWorld(events: any[]) {
  return {
    events,
    actions: new Map<number, any>(),   // cawonce -> Action row
    domainDone: new Set<number>(),     // cawonces with domain rows
    ledger: [] as number[],            // cawonces applied to the ledger, in order
    resolveFailures: new Map<number, number>(), // cawonce -> failures left
    staleCawonces: new Set<number>(),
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
        async resolveActionUsers(rawAction: any) {
          if (world.staleCawonces.has(rawAction.cawonce)) throw new StaleTokenError('mock: token does not exist')
          const left = world.resolveFailures.get(rawAction.cawonce) ?? 0
          if (left > 0) {
            world.resolveFailures.set(rawAction.cawonce, left - 1)
            throw new Error('mock: L1 query timed out after 15000ms')
          }
          return { authorId: rawAction.senderId }
        },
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

describe('ActionProcessor / profile resolution failures', () => {
  it('retries a transient resolve failure in place', async () => {
    const w = makeWorld([event(1), event(2)])
    w.resolveFailures.set(1, 2)
    await start(w)
    expect([...w.actions.keys()].sort()).to.deep.equal([1, 2])
    expect(w.domainDone.has(1)).to.equal(true)
    expect(w.ledger).to.deep.equal([1, 2])
    expect(Object.keys(w.registry)).to.deep.equal([])
  })

  it('keeps the ledger in order and queues the event when resolving keeps failing', async () => {
    const w = makeWorld([event(1), event(2)])
    w.resolveFailures.set(1, 99)
    await start(w)
    // The ledger saw event 1 before event 2, so it stays in block order.
    expect(w.ledger).to.deep.equal([1, 2])
    // Event 1's rows are not written yet, but it is in the retry registry.
    expect(w.actions.has(1)).to.equal(false)
    expect(Object.keys(w.registry)).to.deep.equal(['1'])
    // The next event is unaffected.
    expect(w.domainDone.has(2)).to.equal(true)
  })

  it('still skips a stale token without queueing it', async () => {
    const w = makeWorld([event(1), event(2)])
    w.staleCawonces.add(1)
    await start(w)
    expect(w.actions.has(1)).to.equal(false)
    expect(Object.keys(w.registry)).to.deep.equal([])
    expect(w.ledger).to.deep.equal([2])
  })
})
