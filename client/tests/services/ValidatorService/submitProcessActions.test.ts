import { expect } from 'chai'
import { createSubmitProcessActions } from '../../../src/services/ValidatorService/index'
import { packActions, packSignatures, bytesToHex } from '../../../src/utils/packActions'

const WALLET_ADDR = '0x1111111111111111111111111111111111111111'
const CAW_ACTIONS_ADDR = '0x2222222222222222222222222222222222222222'
const DUMMY_SIG_R = '0x' + '11'.repeat(32)
const DUMMY_SIG_S = '0x' + '22'.repeat(32)

function buildMultiData(count: number) {
  const actions = Array.from({ length: count }, (_, i) => ({
    actionType: 1,
    senderId: 100 + i,
    receiverId: 0,
    receiverCawonce: 0,
    networkId: 1,
    cawonce: i + 1,
    recipients: [] as number[],
    amounts: [0n],
    text: '0x6869',
  }))
  const v = actions.map(() => 27)
  const r = actions.map(() => DUMMY_SIG_R)
  const s = actions.map(() => DUMMY_SIG_S)
  const packedActions = bytesToHex(packActions(actions))
  const packedSigs = bytesToHex(packSignatures(v.map((vi, i) => ({ v: vi, r: r[i], s: s[i] }))))
  return { actions, v, r, s, packedActions, packedSigs }
}

const DEFAULT_QUOTE = {
  nativeFee: 0n,
  withdrawFee: 0n,
  withdrawLzTokenAmount: 0n,
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${ms}ms (${label}) — likely _submitChain self-deadlock`))
    }, ms)
    promise.then(
      (val) => {
        clearTimeout(timer)
        resolve(val)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

function createHarness(opts: {
  sendTransaction: (tx: any, callIndex: number) => Promise<any>
  getFeeData?: () => Promise<{ maxFeePerGas?: bigint | null; maxPriorityFeePerGas?: bigint | null }>
  getTransactionCount?: () => Promise<number>
  withWalletLock?: <T>(address: string, fn: () => Promise<T>) => Promise<T>
  sleep?: (ms: number) => Promise<void>
}) {
  let submitChain: Promise<unknown> = Promise.resolve()
  let sendCalls = 0
  const sentTxs: any[] = []

  const submitProcessActions = createSubmitProcessActions({
    getSubmitChain: () => submitChain,
    setSubmitChain: (next) => {
      submitChain = next
    },
    httpProvider: {
      getFeeData: async () =>
        opts.getFeeData
          ? opts.getFeeData()
          : { maxFeePerGas: 1000n, maxPriorityFeePerGas: 100n },
      getTransactionCount: async () =>
        opts.getTransactionCount ? opts.getTransactionCount() : 10,
    },
    signer: {
      getAddress: () => WALLET_ADDR,
      asEthersSigner: () => ({
        sendTransaction: async (tx: any) => {
          sentTxs.push(tx)
          const idx = sendCalls++
          return opts.sendTransaction(tx, idx)
        },
      }),
    },
    cawActionsAddress: CAW_ACTIONS_ADDR,
    iface: {
      parseLog: () => ({ name: 'ActionsProcessed', args: {} }),
    },
    encodeProcessActionsCalldata: () => ({
      calldata: '0x12345678abcdef',
      isZk: false,
    }),
    withWalletLock: opts.withWalletLock ?? (async (_addr, fn) => fn()),
    sleep: opts.sleep ?? (async () => {}),
  })

  return {
    submitProcessActions,
    sentTxs,
    getSubmitChain: () => submitChain,
    setSubmitChain: (next: Promise<unknown>) => {
      submitChain = next
    },
  }
}

function okTx(hash: string) {
  return {
    hash,
    wait: async () => ({ blockNumber: 42, logs: [{}] }),
  }
}

describe('ValidatorService submitProcessActions', () => {
  it('retries REPLACEMENT_UNDERPRICED with bumped gas without self-deadlocking _submitChain', async () => {
    const h = createHarness({
      sendTransaction: async (_tx, idx) => {
        if (idx === 0) {
          const err: any = new Error('replacement transaction underpriced')
          err.code = 'REPLACEMENT_UNDERPRICED'
          throw err
        }
        return okTx('0xretry_ok')
      },
    })

    const res = await withTimeout(
      h.submitProcessActions(1, buildMultiData(1), DEFAULT_QUOTE, 200_000n),
      300,
      'REPLACEMENT_UNDERPRICED retry',
    )

    expect(res.processed).to.deep.equal([{ senderId: 100, cawonce: 1 }])
    expect(h.sentTxs).to.have.lengthOf(2)
    expect(h.sentTxs[0].maxFeePerGas).to.equal(1000n)
    expect(h.sentTxs[1].maxFeePerGas).to.equal(1150n) // +15%
    expect(h.sentTxs[1].maxPriorityFeePerGas).to.equal(115n)
  })

  it('retries nonce error without self-deadlocking _submitChain', async () => {
    let nonce = 10
    const h = createHarness({
      getTransactionCount: async () => nonce,
      sendTransaction: async (_tx, idx) => {
        if (idx === 0) {
          nonce = 11
          throw new Error('nonce too low')
        }
        return okTx('0xnonce_ok')
      },
    })

    const res = await withTimeout(
      h.submitProcessActions(1, buildMultiData(1), DEFAULT_QUOTE, 200_000n),
      300,
      'nonce retry',
    )

    expect(res.processed).to.deep.equal([{ senderId: 100, cawonce: 1 }])
    expect(h.sentTxs).to.have.lengthOf(2)
    expect(h.sentTxs[0].nonce).to.equal(10)
    expect(h.sentTxs[1].nonce).to.equal(11)
  })

  it('retries transient RPC error (ETIMEDOUT) without self-deadlocking _submitChain', async () => {
    const h = createHarness({
      sendTransaction: async (_tx, idx) => {
        if (idx === 0) {
          throw new Error('ETIMEDOUT while sending request')
        }
        return okTx('0xrpc_ok')
      },
    })

    const res = await withTimeout(
      h.submitProcessActions(1, buildMultiData(1), DEFAULT_QUOTE, 200_000n),
      300,
      'transient RPC retry',
    )

    expect(res.processed).to.deep.equal([{ senderId: 100, cawonce: 1 }])
    expect(h.sentTxs).to.have.lengthOf(2)
  })

  it('splits oversized data (2 actions -> 1 action) and retries without self-deadlocking _submitChain', async () => {
    const h = createHarness({
      sendTransaction: async (_tx, idx) => {
        if (idx === 0) {
          throw new Error('oversized data')
        }
        return okTx('0xsplit_ok')
      },
    })

    const res = await withTimeout(
      h.submitProcessActions(1, buildMultiData(2), DEFAULT_QUOTE, 200_000n),
      300,
      'oversized data split retry',
    )

    expect(res.processed).to.deep.equal([{ senderId: 100, cawonce: 1 }])
    expect(h.sentTxs).to.have.lengthOf(2)
  })

  it('unblocks concurrent _submitChain waiter (e.g. submitERC1271Actions) during and after retry', async () => {
    let releaseBackoff!: () => void
    let enteredBackoff!: () => void
    const backoffEntered = new Promise<void>((r) => {
      enteredBackoff = r
    })
    const backoffGate = new Promise<void>((r) => {
      releaseBackoff = r
    })

    const h = createHarness({
      sleep: async () => {
        enteredBackoff()
        await backoffGate
      },
      sendTransaction: async (_tx, idx) => {
        if (idx === 0) {
          const err: any = new Error('replacement transaction underpriced')
          err.code = 'REPLACEMENT_UNDERPRICED'
          throw err
        }
        return okTx('0xafter_waiter')
      },
    })

    const submitPromise = h.submitProcessActions(1, buildMultiData(1), DEFAULT_QUOTE, 200_000n)
    await backoffEntered

    // Simulate a sibling caller (submitERC1271Actions) queuing onto _submitChain
    // while submitProcessActions is sleeping before its retry.
    const siblingPrev = h.getSubmitChain()
    let siblingRelease: () => void = () => {}
    h.setSubmitChain(new Promise<void>((r) => { siblingRelease = r }))

    let siblingRanDuringBackoff = false
    await withTimeout(
      (async () => {
        await siblingPrev
        siblingRanDuringBackoff = true
        siblingRelease()
      })(),
      300,
      'sibling _submitChain waiter during backoff',
    )
    expect(siblingRanDuringBackoff).to.equal(true)

    releaseBackoff()
    const res = await withTimeout(submitPromise, 300, 'submitProcessActions after backoff')
    expect(res.processed).to.deep.equal([{ senderId: 100, cawonce: 1 }])
  })

  it('reads pending nonce INSIDE withWalletLock so concurrent session tx advances 10 -> 11 before sendTransaction', async () => {
    let pendingNonce = 10
    let lockChain: Promise<void> = Promise.resolve()
    const events: string[] = []

    const testWithWalletLock = async <T>(_addr: string, fn: () => Promise<T>): Promise<T> => {
      const prev = lockChain
      let release!: () => void
      lockChain = new Promise<void>((r) => { release = r })
      await prev
      try {
        return await fn()
      } finally {
        release()
      }
    }

    const h = createHarness({
      getTransactionCount: async () => {
        events.push(`getTransactionCount:${pendingNonce}`)
        return pendingNonce
      },
      withWalletLock: testWithWalletLock,
      sendTransaction: async (tx) => {
        events.push(`sendTransaction:${tx.nonce}`)
        return okTx('0xlocked_nonce')
      },
    })

    let releaseSessionLock!: () => void
    let sessionLockAcquired!: () => void
    const sessionAcquired = new Promise<void>((r) => { sessionLockAcquired = r })

    // Simulate api/routes/sessions.ts holding withWalletLock while broadcasting nonce 10
    const sessionPromise = testWithWalletLock(WALLET_ADDR, async () => {
      sessionLockAcquired()
      await new Promise<void>((r) => { releaseSessionLock = r })
      pendingNonce = 11
      events.push('session_sent_10_pending_now_11')
    })

    await sessionAcquired

    // Start submitProcessActions while the session tx still holds withWalletLock
    const submitPromise = h.submitProcessActions(1, buildMultiData(1), DEFAULT_QUOTE, 200_000n)

    // Let microtasks run so any pre-lock getTransactionCount would fire immediately
    await new Promise((r) => setTimeout(r, 20))
    releaseSessionLock()

    await sessionPromise
    const res = await withTimeout(submitPromise, 300, 'withWalletLock nonce test')

    expect(res.processed).to.deep.equal([{ senderId: 100, cawonce: 1 }])
    expect(h.sentTxs).to.have.lengthOf(1)
    expect(h.sentTxs[0].nonce).to.equal(11)
    expect(events).to.deep.equal([
      'session_sent_10_pending_now_11',
      'getTransactionCount:11',
      'sendTransaction:11',
    ])
  })

  it('releases _submitChain if getFeeData() throws so subsequent submissions do not deadlock', async () => {
    let feeCalls = 0
    const h = createHarness({
      getFeeData: async () => {
        if (feeCalls++ === 0) {
          throw new Error('RPC getFeeData failure')
        }
        return { maxFeePerGas: 1000n, maxPriorityFeePerGas: 100n }
      },
      sendTransaction: async () => okTx('0xafter_fee_err'),
    })

    let caught: Error | null = null
    try {
      await h.submitProcessActions(1, buildMultiData(1), DEFAULT_QUOTE, 200_000n)
    } catch (e: any) {
      caught = e
    }
    expect(caught?.message).to.equal('RPC getFeeData failure')

    // Subsequent call must not hang on leaked _submitChain
    const res = await withTimeout(
      h.submitProcessActions(1, buildMultiData(1), DEFAULT_QUOTE, 200_000n),
      300,
      'subsequent submit after getFeeData error',
    )
    expect(res.processed).to.deep.equal([{ senderId: 100, cawonce: 1 }])
  })

  it('releases both withWalletLock and _submitChain if getTransactionCount throws', async () => {
    let lockChain: Promise<void> = Promise.resolve()
    const testWithWalletLock = async <T>(_addr: string, fn: () => Promise<T>): Promise<T> => {
      const prev = lockChain
      let release!: () => void
      lockChain = new Promise<void>((r) => { release = r })
      await prev
      try {
        return await fn()
      } finally {
        release()
      }
    }

    let nonceCalls = 0
    const h = createHarness({
      withWalletLock: testWithWalletLock,
      getTransactionCount: async () => {
        if (nonceCalls++ === 0) {
          throw new Error('RPC getTransactionCount failure')
        }
        return 12
      },
      sendTransaction: async () => okTx('0xafter_nonce_err'),
    })

    let caught: Error | null = null
    try {
      await h.submitProcessActions(1, buildMultiData(1), DEFAULT_QUOTE, 200_000n)
    } catch (e: any) {
      caught = e
    }
    expect(caught?.message).to.equal('RPC getTransactionCount failure')

    // Subsequent call must acquire both _submitChain and withWalletLock without hanging
    const res = await withTimeout(
      h.submitProcessActions(1, buildMultiData(1), DEFAULT_QUOTE, 200_000n),
      300,
      'subsequent submit after getTransactionCount error',
    )
    expect(res.processed).to.deep.equal([{ senderId: 100, cawonce: 1 }])
    expect(h.sentTxs).to.have.lengthOf(1)
    expect(h.sentTxs[0].nonce).to.equal(12)
  })

  it('releases _submitChain before ALREADY_KNOWN 5s wait and still propagates the error', async () => {
    let releaseWait!: () => void
    let enteredWait!: () => void
    let observedDelayMs = -1
    const waitEntered = new Promise<void>((r) => { enteredWait = r })
    const waitGate = new Promise<void>((r) => { releaseWait = r })

    const h = createHarness({
      sleep: async (ms: number) => {
        observedDelayMs = ms
        enteredWait()
        await waitGate
      },
      sendTransaction: async () => {
        const err: any = new Error('already known')
        err.code = 'ALREADY_KNOWN'
        throw err
      },
    })

    const submitPromise = h.submitProcessActions(1, buildMultiData(1), DEFAULT_QUOTE, 200_000n)
    await waitEntered
    expect(observedDelayMs).to.equal(5000)

    // A concurrent _submitChain caller must proceed immediately during the 5s wait
    const siblingPrev = h.getSubmitChain()
    let siblingRelease: () => void = () => {}
    h.setSubmitChain(new Promise<void>((r) => { siblingRelease = r }))

    let siblingRanDuringWait = false
    await withTimeout(
      (async () => {
        await siblingPrev
        siblingRanDuringWait = true
        siblingRelease()
      })(),
      300,
      'sibling _submitChain waiter during ALREADY_KNOWN wait',
    )
    expect(siblingRanDuringWait).to.equal(true)

    releaseWait()

    let caught: any = null
    try {
      await withTimeout(submitPromise, 300, 'ALREADY_KNOWN error propagation')
    } catch (e) {
      caught = e
    }
    expect(caught).to.not.equal(null)
    expect(caught.code).to.equal('ALREADY_KNOWN')
  })
})
