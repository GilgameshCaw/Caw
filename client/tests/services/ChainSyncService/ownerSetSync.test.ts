/**
 * syncOwnerSetEvents and runOwnerSetSync: the L2 OwnerSet loop, with a fake provider and contract
 * and the Prisma calls replaced on the model delegates (no database, no RPC).
 */
import { describe, it, before, after, beforeEach } from 'mocha'
import { expect } from 'chai'

describe('syncOwnerSetEvents', function () {
  this.timeout(30000)

  let sync: (p: any, f?: any) => Promise<void>
  let run: (p: any, onError?: (e: unknown) => void, f?: any) => Promise<void>
  let resetSync: () => void
  let markStopped: () => void
  let bumpGen: (opts?: { forStop?: boolean; lockTimeoutMs?: number }) => Promise<number>
  let setCursorFn: (block: number, expectedGen: number) => Promise<void>
  let StaleGenerationErrorCtor: new (msg: string) => Error
  let recordOwnerSetFn: (t: number, o: string, b: number, l: number, opts?: { expectedGen?: number; genKey?: string }) => Promise<void>
  let OWNER_SET_GEN_KEY: string
  let failDb = false
  let failBump = false
  let lockTimeoutCalls: string[] = []
  let chainData: Map<string, any>
  let owners: Map<number, any>
  let firstRaw: any
  let floorFlags: any[]
  let ranges: Array<[number, number]>
  let restore: () => void = () => {}

  const A = '0xaaaa000000000000000000000000000000000001'
  const B = '0xbbbb000000000000000000000000000000000002'
  const ev = (tokenId: number, newOwner: string, blockNumber: number, index = 0) =>
    ({ args: { tokenId, newOwner }, blockNumber, index })
  const L2 = 84532
  const flag = (filled: boolean, chainId = L2, networkId = 1) => ({ key: `raw-events-gatherer:${chainId}:${networkId}:floor-filled`, value: { filled } })
  const provider = (head: number) => ({ getBlockNumber: async () => head, getNetwork: async () => ({ chainId: BigInt(L2) }) })
  const factory = (events: any[], failOn?: number) => () => ({
    filters: { OwnerSet: () => 'f' },
    queryFilter: async (_f: any, from: number, to: number) => {
      ranges.push([from, to])
      if (failOn !== undefined && from <= failOn && failOn <= to) throw new Error('rpc down')
      return events.filter(e => e.blockNumber >= from && e.blockNumber <= to)
    },
  })

  before(async () => {
    const { prisma } = await import('../../../src/prismaClient')
    const mod = await import('../../../src/services/ChainSyncService/ownerSetSync')
    const ownerSignedMod = await import('../../../src/utils/ownerSigned')
    sync = mod.syncOwnerSetEvents
    run = mod.runOwnerSetSync
    resetSync = mod.resetOwnerSetSync
    markStopped = mod.markOwnerSetSyncStopped
    bumpGen = mod.bumpOwnerSetGeneration
    setCursorFn = mod.setCursor
    StaleGenerationErrorCtor = mod.StaleGenerationError
    OWNER_SET_GEN_KEY = mod.OWNER_SET_GEN_KEY
    recordOwnerSetFn = ownerSignedMod.recordOwnerSet
    const restores: Array<() => void> = []
    const stub = (m: string, method: string, fn: (a: any) => any) => {
      const model: any = (prisma as any)[m]
      const had = Object.prototype.hasOwnProperty.call(model, method)
      const prev = model[method]
      model[method] = fn
      restores.push(() => { if (had) model[method] = prev; else delete model[method] })
    }
    stub('rawEvent', 'findFirst', async (a: any) => (firstRaw && (a?.where?.chainId === undefined || a.where.chainId === firstRaw.chainId)) ? firstRaw : null)
    stub('chainData', 'findMany', async (a: any) => floorFlags.filter(f => f.key.startsWith(a.where.key.startsWith)))
    stub('chainData', 'findUnique', async (a: any) => {
      if (failDb) throw new Error('relation "TokenOwnerSince" does not exist')
      return chainData.get(a.where.key) ?? null
    })
    stub('chainData', 'upsert', async (a: any) => { chainData.set(a.where.key, { value: a.update.value }); return {} })
    stub('tokenOwnerSince', 'findUnique', async (a: any) => owners.get(a.where.tokenId) ?? null)
    const prevQueryRaw = (prisma as any).$queryRaw
    ;(prisma as any).$queryRaw = async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join('?')
      if (sql.includes("set_config('lock_timeout'")) {
        lockTimeoutCalls.push(String(values[0]))
        return [{ set_config: String(values[0]) }]
      }
      if (sql.includes('INSERT INTO "ChainData"')) {
        if (failBump) throw new Error('canceling statement due to lock timeout')
        const key = values[0] as string
        const cur = chainData.get(key)
        const next = (cur?.value?.gen ?? 0) + 1
        chainData.set(key, { value: { gen: next } })
        return [{ gen: BigInt(next) }]
      }
      return []
    }
    restores.push(() => { (prisma as any).$queryRaw = prevQueryRaw })
    const prevTransaction = (prisma as any).$transaction
    ;(prisma as any).$transaction = async (fn: (tx: any) => Promise<any>) => fn(prisma)
    restores.push(() => { (prisma as any).$transaction = prevTransaction })
    const prevExecRaw = (prisma as any).$executeRaw
    ;(prisma as any).$executeRaw = async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join('?')
      if (sql.includes('INSERT INTO "ChainData"')) {
        const cursorKey = values[0] as string
        const block = Number(values[1])
        const genKey = values[2] as string
        const expectedGen = BigInt(values[3])
        const genRow = chainData.get(genKey)
        if (!genRow || BigInt(genRow.value?.gen ?? -1) !== expectedGen) return 0
        const cur = chainData.get(cursorKey)
        if (cur && Number(cur.value?.block ?? -1) >= block) return 0
        chainData.set(cursorKey, { value: { block } })
        return 1
      }
      const hasFence = sql.includes('WHERE EXISTS')
      const [tokenId, ownerLc, block, logIndex, lastBlock, lastLogIndex] = values as [number, string, bigint, number, bigint, number]
      if (hasFence) {
        const genKey = values[6] as string
        const expectedGen = BigInt(values[7])
        const genRow = chainData.get(genKey)
        if (!genRow || BigInt(genRow.value?.gen ?? -1) !== expectedGen) return 0
      }
      const cur = owners.get(tokenId)
      if (!cur) {
        owners.set(tokenId, {
          tokenId,
          owner: ownerLc,
          previousOwner: null,
          sinceBlock: block,
          sinceLogIndex: logIndex,
          lastEventBlock: lastBlock,
          lastEventLogIndex: lastLogIndex,
        })
        return 1
      }
      const newer = lastBlock > cur.lastEventBlock || (lastBlock === cur.lastEventBlock && lastLogIndex > cur.lastEventLogIndex)
      if (!newer) return 0
      if (cur.owner !== ownerLc) {
        owners.set(tokenId, {
          tokenId,
          owner: ownerLc,
          previousOwner: cur.owner,
          sinceBlock: block,
          sinceLogIndex: logIndex,
          lastEventBlock: lastBlock,
          lastEventLogIndex: lastLogIndex,
        })
      } else {
        owners.set(tokenId, { ...cur, lastEventBlock: lastBlock, lastEventLogIndex: lastLogIndex })
      }
      return 1
    }
    restores.push(() => { (prisma as any).$executeRaw = prevExecRaw })
    restore = () => restores.forEach(r => r())
  })

  after(() => restore())

  beforeEach(async () => {
    failDb = false
    failBump = false
    lockTimeoutCalls = []
    chainData = new Map()
    owners = new Map()
    ranges = []
    firstRaw = { chainId: L2, blockNumber: 40_001n }
    floorFlags = [flag(true)]
    resetSync()
    await bumpGen()
  })

  it('with no cursor it starts just before the earliest indexed action and records the events it finds', async () => {
    await sync(provider(50_000), factory([ev(7, A, 45_000), ev(7, B, 49_000, 2)]))
    expect(ranges[0][0]).to.equal(40_001)
    expect(owners.get(7)).to.deep.include({ owner: B, sinceBlock: 49_000n, sinceLogIndex: 2 })
    expect(chainData.get('l2_owner_set_last_synced_block').value.block).to.equal(50_000)
  })

  it('with no cursor and no indexed action it does not start, and sets no cursor', async () => {
    firstRaw = null
    await sync(provider(50_000), factory([ev(7, A, 45_000)]))
    expect(ranges).to.have.length(0)
    expect(chainData.get('l2_owner_set_last_synced_block')).to.equal(undefined)
  })

  it('with no cursor it waits until the raw-event history is filled down to its floor, and sets no cursor', async () => {
    floorFlags = []
    await sync(provider(50_000), factory([ev(7, A, 45_000)]))
    floorFlags = [flag(false)]
    await sync(provider(50_000), factory([ev(7, A, 45_000)]))
    expect(ranges).to.have.length(0)
    expect(chainData.get('l2_owner_set_last_synced_block')).to.equal(undefined)
    floorFlags = [flag(true)]
    await sync(provider(50_000), factory([ev(7, A, 45_000)]))
    expect(ranges).to.have.length.greaterThan(0)
    expect(owners.get(7)?.owner).to.equal(A)
  })

  it('another chain\'s history-fill flag and raw events do not set the start', async () => {
    // a flag for another chain, filled; this chain's history is not filled yet
    floorFlags = [flag(true, 1), flag(false)]
    await sync(provider(50_000), factory([ev(7, A, 45_000)]))
    expect(ranges).to.have.length(0)
    expect(chainData.get('l2_owner_set_last_synced_block')).to.equal(undefined)
    // this chain's is filled, but the only raw event on record is another chain's
    floorFlags = [flag(true)]
    firstRaw = { chainId: 1, blockNumber: 10n }
    await sync(provider(50_000), factory([ev(7, A, 45_000)]))
    expect(ranges).to.have.length(0)
    expect(chainData.get('l2_owner_set_last_synced_block')).to.equal(undefined)
  })

  it('a long way behind it takes 25 chunks per run and carries on from there on the next run', async () => {
    chainData.set('l2_owner_set_last_synced_block', { value: { block: 0 } })
    await sync(provider(1_000_000), factory([]))
    expect(ranges).to.have.length(25)
    expect(chainData.get('l2_owner_set_last_synced_block').value.block).to.equal(50_000)
    ranges = []
    await sync(provider(1_000_000), factory([]))
    expect(ranges[0][0]).to.equal(50_001)
  })

  it('scans in chunks of 2000 blocks from the cursor', async () => {
    chainData.set('l2_owner_set_last_synced_block', { value: { block: 1000 } })
    await sync(provider(5500), factory([]))
    expect(ranges).to.deep.equal([[1001, 3000], [3001, 5000], [5001, 5500]])
  })

  it('a failed range leaves the cursor where it was, so the next tick retries it', async () => {
    chainData.set('l2_owner_set_last_synced_block', { value: { block: 1000 } })
    let err: any
    try { await sync(provider(5500), factory([ev(7, A, 1500)], 4000)) } catch (e) { err = e }
    expect(err?.message).to.equal('rpc down')
    expect(chainData.get('l2_owner_set_last_synced_block').value.block).to.equal(3000)
    expect(owners.get(7)?.owner).to.equal(A)
    // the next tick: same events again, nothing breaks
    ranges = []
    await sync(provider(5500), factory([ev(7, A, 1500)]))
    expect(ranges[0]).to.deep.equal([3001, 5000])
    expect(owners.get(7)?.owner).to.equal(A)
  })

  it('skips a range the RPC has pruned, so it does not hold every later range', async () => {
    chainData.set('l2_owner_set_last_synced_block', { value: { block: 0 } })
    const f = () => ({
      filters: { OwnerSet: () => 'f' },
      queryFilter: async (_f: any, from: number, to: number) => {
        ranges.push([from, to])
        if (to <= 4000) throw new Error('code 4444 pruned history unavailable')
        return [ev(7, A, 5000)]
      },
    })
    await sync(provider(6000), f)
    expect(chainData.get('l2_owner_set_last_synced_block').value.block).to.equal(6000)
    expect(owners.get(7)?.owner).to.equal(A)
  })

  it('does not skip a range on an error that only carries the number 4444', async () => {
    chainData.set('l2_owner_set_last_synced_block', { value: { block: 0 } })
    const f = () => ({
      filters: { OwnerSet: () => 'f' },
      queryFilter: async () => { throw new Error('upstream said 4444 for no stated reason') },
    })
    let err: any
    try { await sync(provider(6000), f) } catch (e) { err = e }
    expect(err?.message).to.match(/4444/)
    expect(chainData.get('l2_owner_set_last_synced_block').value.block).to.equal(0)
  })

  it('does nothing without an L2 provider', async () => {
    await sync(null, factory([]))
    expect(ranges).to.have.length(0)
  })

  // ChainSyncService beats a loop's heartbeat only when its task resolves, and its
  // watchdog restarts the whole service when a declared loop has gone quiet for its
  // timeout. A task that rejects takes the session/auth loop and the others down
  // with it, every 4 minutes while the trouble lasts.
  describe('runOwnerSetSync (what ChainSyncService registers)', () => {
    const quiet = async (fn: () => Promise<void>) => {
      const real = console.error
      const lines: string[] = []
      console.error = (...a: any[]) => { lines.push(a.map(String).join(' ')) }
      try { await fn() } finally { console.error = real }
      return lines
    }

    it('resolves, logs and reports the error when a range fails, and keeps the cursor', async () => {
      chainData.set('l2_owner_set_last_synced_block', { value: { block: 1000 } })
      const seen: unknown[] = []
      const lines = await quiet(() => run(provider(5500), e => seen.push(e), factory([ev(7, A, 1500)], 4000)))
      expect(seen).to.have.length(1)
      expect((seen[0] as Error).message).to.equal('rpc down')
      expect(lines.join('\n')).to.contain('rpc down')
      expect(chainData.get('l2_owner_set_last_synced_block').value.block).to.equal(3000)
    })

    it('resolves when the provider cannot give the head', async () => {
      const seen: unknown[] = []
      await quiet(() => run({ getBlockNumber: async () => { throw new Error('circuit breaker is open') } }, e => seen.push(e), factory([])))
      expect((seen[0] as Error).message).to.equal('circuit breaker is open')
    })

    it('resolves when the database fails (the migration has not been applied)', async () => {
      failDb = true
      const seen: unknown[] = []
      await quiet(() => run(provider(5500), e => seen.push(e), factory([])))
      expect((seen[0] as Error).message).to.contain('TokenOwnerSince')
    })

    it('does not report anything on a clean run, and works without a callback', async () => {
      chainData.set('l2_owner_set_last_synced_block', { value: { block: 1000 } })
      const seen: unknown[] = []
      await run(provider(1500), e => seen.push(e), factory([ev(7, A, 1200)]))
      expect(seen).to.have.length(0)
      expect(owners.get(7)?.owner).to.equal(A)
      await quiet(() => run(provider(5500), undefined, factory([], 4000)))
    })

    it('does not resolve overlapping ticks while an RPC call is stalled, and ignores stale generations after reset (F-01)', async () => {
      chainData.set('l2_owner_set_last_synced_block', { value: { block: 1000 } })
      let releaseRpc!: (events: any[]) => void
      const stalledFactory = () => ({
        filters: { OwnerSet: () => 'f' },
        queryFilter: () => new Promise<any[]>(resolve => { releaseRpc = resolve }),
      })

      let tick2Resolved = false
      const p1 = run(provider(1500), undefined, stalledFactory)
      // Allow p1 to reach queryFilter
      await new Promise(r => setTimeout(r, 20))
      const p2 = run(provider(1500), undefined, stalledFactory).then(() => { tick2Resolved = true })
      await new Promise(r => setTimeout(r, 20))
      // Overlapping tick must NOT resolve (and therefore must not beat heartbeat) while p1 is stalled
      expect(tick2Resolved).to.equal(false)

      // Simulate same-process service restart: advance generation before the stalled RPC returns
      resetSync()
      releaseRpc([ev(7, A, 1200)])
      await Promise.all([p1, p2])

      // Stale generation must not have written owners or advanced the cursor
      expect(owners.get(7)).to.equal(undefined)
      expect(chainData.get('l2_owner_set_last_synced_block').value.block).to.equal(1000)
    })

    it('setCursor never regresses the durable cursor to an older block (F-01)', async () => {
      const gen = await bumpGen()
      await setCursorFn(16, gen)
      expect(chainData.get('l2_owner_set_last_synced_block').value.block).to.equal(16)
      await setCursorFn(15, gen)
      expect(chainData.get('l2_owner_set_last_synced_block').value.block).to.equal(16)
      await setCursorFn(16, gen)
      expect(chainData.get('l2_owner_set_last_synced_block').value.block).to.equal(16)
    })

    it('DB generation fence rejects stale expectedGen for both recordOwnerSet and setCursor after bump (F-01)', async () => {
      const oldGen = await bumpGen()
      await setCursorFn(10, oldGen)
      // Simulate restart bumping durable DB generation
      const newGen = await bumpGen()
      expect(newGen).to.equal(oldGen + 1)

      // Late-arriving writes from oldGen must be rejected at DB commit time
      await recordOwnerSetFn(7, A, 12, 0, { expectedGen: oldGen, genKey: OWNER_SET_GEN_KEY })
      let cursorErr: unknown
      try {
        await setCursorFn(15, oldGen)
      } catch (e) {
        cursorErr = e
      }
      expect(cursorErr).to.be.instanceOf(StaleGenerationErrorCtor)
      expect(owners.get(7)).to.equal(undefined)
      expect(chainData.get('l2_owner_set_last_synced_block').value.block).to.equal(10)

      // Writes from newGen succeed
      await recordOwnerSetFn(7, A, 12, 0, { expectedGen: newGen, genKey: OWNER_SET_GEN_KEY })
      await setCursorFn(16, newGen)
      expect(owners.get(7)?.owner).to.equal(A)
      expect(chainData.get('l2_owner_set_last_synced_block').value.block).to.equal(16)
    })

    it('suppresses onError recovery callback when a stale generation rejects after resetOwnerSetSync (F-01)', async () => {
      chainData.set('l2_owner_set_last_synced_block', { value: { block: 1000 } })
      let rejectHead!: (err: Error) => void
      const stalledProvider = {
        getBlockNumber: () => new Promise<number>((_res, rej) => { rejectHead = rej }),
        getNetwork: async () => ({ chainId: BigInt(L2) }),
      }

      const seen: unknown[] = []
      const p1 = run(stalledProvider, e => seen.push(e), factory([]))
      await new Promise(r => setTimeout(r, 20))

      // Simulate restart before the old generation's RPC rejects
      resetSync()
      rejectHead(new Error('old provider connection reset'))
      await p1

      // Obsolete generation must NOT invoke onError (maybeRebuildProviders)
      expect(seen).to.have.length(0)
    })

    it('coalesces concurrent start() bump and first tick so initial writes are not silently rejected (F-01)', async () => {
      chainData.set('l2_owner_set_last_synced_block', { value: { block: 1000 } })
      const genBefore = chainData.get(OWNER_SET_GEN_KEY).value.gen
      // Simulate ChainSyncService.start(): resetOwnerSetSync() then fire-and-forget bump + immediate first tick
      resetSync()
      const pBump = bumpGen()
      const pTick = run(provider(1500), undefined, factory([ev(7, A, 1200)]))
      await Promise.all([pBump, pTick])

      // Only a single DB generation increment should have occurred (no double-bump race)
      expect(chainData.get(OWNER_SET_GEN_KEY).value.gen).to.equal(genBefore + 1)
      expect(owners.get(7)?.owner).to.equal(A)
      expect(chainData.get('l2_owner_set_last_synced_block').value.block).to.equal(1500)
    })

    it('bumpOwnerSetGeneration rejects fail-closed on DB/lock-timeout error and sets local lock_timeout via set_config (R03-N-02)', async () => {
      lockTimeoutCalls = []
      await bumpGen()
      expect(lockTimeoutCalls).to.include('3000ms')

      failBump = true
      let err: any
      try {
        await bumpGen({ lockTimeoutMs: 1500 })
      } catch (e) {
        err = e
      }
      expect(err?.message).to.contain('lock timeout')
      expect(lockTimeoutCalls).to.include('1500ms')
    })

    it('markOwnerSetSyncStopped immediately blocks syncOwnerSetEvents without touching DB or RPC (R03-N-03)', async () => {
      markStopped()
      await bumpGen({ forStop: true })

      let rpcTouched = false
      const spyProvider = {
        getBlockNumber: async () => { rpcTouched = true; return 50_000 },
        getNetwork: async () => { rpcTouched = true; return { chainId: BigInt(L2) } },
      }
      failDb = true
      failBump = true

      // Must return immediately without hitting DB (failDb/failBump) or RPC
      await sync(spyProvider, factory([ev(7, A, 45_000)]))
      expect(rpcTouched).to.equal(false)
      expect(ranges).to.have.length(0)
      expect(owners.get(7)).to.equal(undefined)
    })

    it('setCursor throws StaleGenerationError when DB generation advanced, runOwnerSetSync rethrows without Indexed log, and monotonic no-op resolves (R03-N-04)', async () => {
      // 1) Monotonic cursor no-op with matching DB generation resolves cleanly
      const gen = await bumpGen()
      await setCursorFn(2000, gen)
      await setCursorFn(1500, gen) // 0 rows updated, same gen -> no-op
      expect(chainData.get('l2_owner_set_last_synced_block').value.block).to.equal(2000)

      // 2) External process bumps DB generation while sync is in flight -> StaleGenerationError rethrown, no "Indexed" log
      chainData.set('l2_owner_set_last_synced_block', { value: { block: 1000 } })
      const logs: string[] = []
      const realLog = console.log
      console.log = (...a: any[]) => { logs.push(a.map(String).join(' ')) }
      const externalFenceFactory = () => ({
        filters: { OwnerSet: () => 'f' },
        queryFilter: async () => {
          // Simulate another instance bumping DB generation behind our back
          chainData.set(OWNER_SET_GEN_KEY, { value: { gen: gen + 1 } })
          return [ev(7, A, 1200)]
        },
      })

      let caught: unknown
      try {
        await quiet(async () => {
          try {
            await run(provider(1500), undefined, externalFenceFactory)
          } catch (e) {
            caught = e
          }
        })
      } finally {
        console.log = realLog
      }

      expect(caught).to.be.instanceOf(StaleGenerationErrorCtor)
      expect(logs.join('\n')).to.not.contain('Indexed')
      expect(owners.get(7)).to.equal(undefined)
      expect(chainData.get('l2_owner_set_last_synced_block').value.block).to.equal(1000)
    })
  })
})
