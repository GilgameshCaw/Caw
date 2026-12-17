// An action naming a tokenId with no L1 owner (e.g. a LIKE to an unminted
// receiverId) applies on chain: CawActions charges the sender and credits
// the empty tokenId. ActionProcessor must skip the domain rows for it but
// still hand it to the stake ledger, or the ledger falls short by the cost.
//
// The service module is loaded offline with every import replaced, so no
// DB, Redis or RPC is touched.

import { expect } from 'chai'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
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

const LIKE = 1
const event = (id: number, data: any) => ({
  id, data, chainId: 84532, blockNumber: BigInt(1000 + id), logIndex: 0,
  transactionHash: '0x' + String(id).padStart(64, '0'), topics: [], createdAt: new Date(0),
  contractAddress: 'mock-contract',
})

async function run(events: any[], staleTokenIds: number[]) {
  const ledgerWrites: Array<{ senderId: number; receiverId?: number }> = []
  const actionRows: any[] = []
  const domainCalls: number[] = []
  const prisma: any = {
    async $connect() {},
    async $disconnect() {},
    async $transaction(cb: any) { return cb(prisma) },
    rawEvent: {
      async findMany({ where }: any) { return events.filter(e => e.id > where.id.gt) },
      async findUnique({ where }: any) { return events.find(e => e.id === where.id) ?? null },
    },
    action: { async findFirst() { return null }, async count() { return actionRows.length } },
    chainData: { async findUnique() { return null }, async upsert() {} },
  }
  const quiet = { log() {}, warn() {}, error() {} }
  const realConsole = globalThis.console
  ;(globalThis as any).console = quiet
  try {
    const { actionProcessorService } = loadOffline({
      '@prisma/client': {},
      '../../prismaClient': { prisma },
      '../../Service': {},
      ioredis: class { async subscribe() {} on() {} disconnect() {} },
      zod: { z: { object: () => ({ parse: (v: any) => v, safeParse: () => ({ success: true }) }), string: () => ({ optional: () => ({ default: () => ({}) }) }) } },
      './actionCreation': {
        async createOrFindAction(_tx: any, rawId: number, _chainId: number, rawAction: any) {
          const action = { id: actionRows.length + 1, rawEventId: rawId, ...rawAction }
          actionRows.push(action)
          return { action, shouldProcessDomain: true }
        },
        async ensureActionExists(_tx: any, _rawId: number, action: any) { return action },
      },
      './domainProcessor': {
        async resolveActionUsers(rawAction: any) {
          for (const id of [rawAction.senderId, rawAction.receiverId, ...(rawAction.recipients ?? [])]) {
            if (staleTokenIds.includes(Number(id))) throw new StaleTokenError(`Token ${id} does not exist on L1 contract`)
          }
          return { authorId: rawAction.senderId, receiverId: rawAction.receiverId }
        },
        async processDomainEffects(_tx: any, _action: any, rawAction: any) { domainCalls.push(rawAction.senderId) },
      },
      '../UserService': { StaleTokenError },
      './actionHandlers': { CawNotFoundError },
      '../../abi/addresses': { CAW_ACTIONS_ADDRESS: 'mock-contract' },
      '../../utils/trace': { span: (_n: string, _a: any, work: () => any) => work() },
      '../../abi/getActionType': () => 'LIKE',
      '../StakeLedger': {
        async verifyMultiplier() {},
        async recordAction(_tx: any, p: any) {
          ledgerWrites.push({ senderId: p.rawAction.senderId, receiverId: p.rawAction.receiverId })
          return null
        },
      },
    })
    const svc = actionProcessorService.start({ redisUrl: 'mock' }, { declareLoop() {}, heartbeat() {} })
    await svc.started
    await svc.stop()
  } finally {
    ;(globalThis as any).console = realConsole
  }
  return { ledgerWrites, actionRows, domainCalls }
}

describe('ActionProcessor / action naming an unminted profile', () => {
  it('records the stake-ledger effect of a LIKE to an unminted receiver, without domain rows', async () => {
    const r = await run([
      event(1, { actionType: LIKE, senderId: 5, receiverId: 999_999, receiverCawonce: 1, cawonce: 7, text: '' }),
    ], [999_999])
    expect(r.ledgerWrites).to.deep.equal([{ senderId: 5, receiverId: 999_999 }])
    expect(r.actionRows).to.have.length(0)
    expect(r.domainCalls).to.deep.equal([])
  })

  it('records a tip to an unminted recipient the same way', async () => {
    const r = await run([
      event(1, { actionType: 7, senderId: 5, cawonce: 8, text: 'tip:', recipients: [888_888], amounts: ['100', '1'] }),
    ], [888_888])
    expect(r.ledgerWrites).to.deep.equal([{ senderId: 5, receiverId: undefined }])
    expect(r.actionRows).to.have.length(0)
  })

  it('leaves normal actions unchanged', async () => {
    const r = await run([
      event(1, { actionType: LIKE, senderId: 5, receiverId: 6, receiverCawonce: 1, cawonce: 9, text: '' }),
    ], [])
    expect(r.ledgerWrites).to.deep.equal([{ senderId: 5, receiverId: 6 }])
    expect(r.actionRows).to.have.length(1)
    expect(r.domainCalls).to.deep.equal([5])
  })
})
