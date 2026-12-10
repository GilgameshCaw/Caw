import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { verifyTypedData } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import {
  signAction,
  MAX_COMPRESSED_TEXT_BYTES,
  getCompressedTextByteLength,
  type SignedAction,
} from "../src/signing.js"
import { handleToolCall, getWriteConfig } from "../src/tools.js"
import { CawApi } from "../src/api.js"

const TEST_SESSION_KEY = ("0x" + "11".repeat(32)) as `0x${string}`
const TEST_VERIFYING_CONTRACT = ("0x" + "22".repeat(20)) as `0x${string}`
const TEST_ACCOUNT = privateKeyToAccount(TEST_SESSION_KEY)

const BASE_SIGN_OPTS = {
  sessionKey: TEST_SESSION_KEY,
  chainId: 84532,
  verifyingContract: TEST_VERIFYING_CONTRACT,
  senderId: 42,
  networkId: 1,
  cawonce: 7,
  actionType: "caw" as const,
}

// 300 Japanese chars (< 420 chars) that compress to > 420 bytes in smltxt
const OVER_420_COMPRESSED_JP = "あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほ".repeat(10)

test("signAction omits amounts ([]) when tip is undefined and produces a valid EIP-712 signature", async () => {
  const signed = await signAction({
    ...BASE_SIGN_OPTS,
    text: "hello caw",
  })

  assert.deepEqual(signed.data.recipients, [])
  assert.deepEqual(signed.data.amounts, [])

  const ok = await verifyTypedData({
    address: TEST_ACCOUNT.address,
    domain: signed.domain as any,
    types: signed.types as any,
    primaryType: "ActionData",
    message: {
      ...signed.data,
      amounts: (signed.data.amounts as string[]).map(BigInt),
    } as any,
    signature: signed.signature,
  })
  assert.equal(ok, true)
})

test("signAction sets explicit amounts when tip is provided and rejects negative tip", async () => {
  const signed = await signAction({
    ...BASE_SIGN_OPTS,
    text: "with tip",
    tip: 5n,
  })

  assert.deepEqual(signed.data.amounts, ["5"])
  const ok = await verifyTypedData({
    address: TEST_ACCOUNT.address,
    domain: signed.domain as any,
    types: signed.types as any,
    primaryType: "ActionData",
    message: {
      ...signed.data,
      amounts: (signed.data.amounts as string[]).map(BigInt),
    } as any,
    signature: signed.signature,
  })
  assert.equal(ok, true)

  await assert.rejects(
    () => signAction({ ...BASE_SIGN_OPTS, text: "bad tip", tip: -1n }),
    /non-negative/i,
  )
})

test("signAction rejects multibyte text exceeding 420 compressed bytes even when under 420 chars", async () => {
  assert.ok(OVER_420_COMPRESSED_JP.length < 420)
  assert.ok(getCompressedTextByteLength(OVER_420_COMPRESSED_JP) > MAX_COMPRESSED_TEXT_BYTES)

  await assert.rejects(
    () => signAction({ ...BASE_SIGN_OPTS, text: OVER_420_COMPRESSED_JP }),
    /exceeds 420 byte limit/i,
  )
})

function withWriteEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void> | void,
) {
  const keys = [
    "CAW_SESSION_KEY",
    "CAW_SENDER_ID",
    "CAW_NETWORK_ID",
    "CAW_CHAIN_ID",
    "CAW_VERIFYING_CONTRACT",
  ] as const
  const saved: Record<string, string | undefined> = {}
  for (const k of keys) saved[k] = process.env[k]

  const defaults: Record<string, string> = {
    CAW_SESSION_KEY: TEST_SESSION_KEY,
    CAW_SENDER_ID: "42",
    CAW_NETWORK_ID: "1",
    CAW_CHAIN_ID: "84532",
    CAW_VERIFYING_CONTRACT: TEST_VERIFYING_CONTRACT,
  }
  for (const k of keys) {
    const val = k in overrides ? overrides[k] : defaults[k]
    if (val === undefined) delete process.env[k]
    else process.env[k] = val
  }

  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    })
}

function createMockApi() {
  let cawonceCalls = 0
  let submitCalls = 0
  let lastSigned: SignedAction | null = null

  const api = {
    async getCawonceHint() {
      cawonceCalls += 1
      return { cawonce: 99 }
    },
    async submitAction(signed: SignedAction) {
      submitCalls += 1
      lastSigned = signed
      return { ok: true }
    },
  } as unknown as CawApi

  return {
    api,
    getCounts: () => ({ cawonceCalls, submitCalls, lastSigned }),
  }
}

test("handleToolCall create_post rejects >420 compressed bytes before calling getCawonceHint or submitAction", async () => {
  await withWriteEnv({}, async () => {
    const { api, getCounts } = createMockApi()
    const res = await handleToolCall(api, "create_post", { text: OVER_420_COMPRESSED_JP })
    assert.equal(res.isError, true)
    assert.match((res.content[0] as any).text, /420 compressed byte limit/)
    assert.equal(getCounts().cawonceCalls, 0)
    assert.equal(getCounts().submitCalls, 0)
  })
})

test("handleToolCall rejects invalid IDs (0, negative, float, NaN) in like_post, repost, and follow_user before network calls", async () => {
  await withWriteEnv({}, async () => {
    const badPositiveIds = [0, -1, 1.5, Number.NaN, 0x1_0000_0000]
    const badPostIds = [-1, 1.5, Number.NaN, 0x1_0000_0000]

    for (const bad of badPositiveIds) {
      const m1 = createMockApi()
      const rLike = await handleToolCall(m1.api, "like_post", { author_id: bad, post_id: 1 })
      assert.equal(rLike.isError, true)
      assert.equal(m1.getCounts().cawonceCalls, 0)
      assert.equal(m1.getCounts().submitCalls, 0)

      const m3 = createMockApi()
      const rFollow = await handleToolCall(m3.api, "follow_user", { user_id: bad })
      assert.equal(rFollow.isError, true)
      assert.equal(m3.getCounts().cawonceCalls, 0)
      assert.equal(m3.getCounts().submitCalls, 0)
    }

    for (const bad of badPostIds) {
      const m2 = createMockApi()
      const rRepost = await handleToolCall(m2.api, "repost", { author_id: 1, post_id: bad })
      assert.equal(rRepost.isError, true)
      assert.equal(m2.getCounts().cawonceCalls, 0)
      assert.equal(m2.getCounts().submitCalls, 0)
    }
  })
})

test("handleToolCall allows post_id: 0 for like_post and repost (first post cawonce=0)", async () => {
  await withWriteEnv({}, async () => {
    const mLike = createMockApi()
    const rLike = await handleToolCall(mLike.api, "like_post", { author_id: 10, post_id: 0 })
    assert.equal(rLike.isError, undefined)
    assert.equal(mLike.getCounts().submitCalls, 1)
    assert.equal(mLike.getCounts().lastSigned?.data.receiverId, 10)
    assert.equal(mLike.getCounts().lastSigned?.data.receiverCawonce, 0)

    const mRepost = createMockApi()
    const rRepost = await handleToolCall(mRepost.api, "repost", { author_id: 10, post_id: 0 })
    assert.equal(rRepost.isError, undefined)
    assert.equal(mRepost.getCounts().submitCalls, 1)
    assert.equal(mRepost.getCounts().lastSigned?.data.receiverId, 10)
    assert.equal(mRepost.getCounts().lastSigned?.data.receiverCawonce, 0)
  })
})

test("CawApi.getCawonceHint defaults to cawonce: 0 when minSafeCawonce is null", async () => {
  const origFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ minSafeCawonce: null, hasScheduledPosts: false }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch
  try {
    const api = new CawApi("https://example.test")
    const hint = await api.getCawonceHint(42)
    assert.deepEqual(hint, { cawonce: 0 })
  } finally {
    globalThis.fetch = origFetch
  }
})

test("handleToolCall create_post submits signed payload with amounts: [] on valid input", async () => {
  await withWriteEnv({}, async () => {
    const { api, getCounts } = createMockApi()
    const res = await handleToolCall(api, "create_post", { text: "hello from mcp" })
    assert.equal(res.isError, undefined)
    const { cawonceCalls, submitCalls, lastSigned } = getCounts()
    assert.equal(cawonceCalls, 1)
    assert.equal(submitCalls, 1)
    assert.ok(lastSigned)
    assert.deepEqual(lastSigned.data.amounts, [])
    assert.deepEqual(lastSigned.data.recipients, [])
    assert.equal(lastSigned.data.cawonce, 99)
  })
})

test("getWriteConfig returns null for invalid CAW_SENDER_ID or CAW_SESSION_KEY", async () => {
  await withWriteEnv({ CAW_SENDER_ID: "abc" }, () => {
    assert.equal(getWriteConfig(), null)
  })
  await withWriteEnv({ CAW_SESSION_KEY: "not-a-hex-key" }, () => {
    assert.equal(getWriteConfig(), null)
  })
  await withWriteEnv({ CAW_VERIFYING_CONTRACT: "0x1234" }, () => {
    assert.equal(getWriteConfig(), null)
  })
  await withWriteEnv({}, () => {
    const cfg = getWriteConfig()
    assert.ok(cfg)
    assert.equal(cfg.senderId, 42)
  })
})

test("signAction boundary: accepts exactly 420 compressed bytes and rejects 421 compressed bytes", async () => {
  // Build a string whose smltxt compressed byte length is exactly 420
  let exact420 = ""
  while (getCompressedTextByteLength(exact420) < MAX_COMPRESSED_TEXT_BYTES) {
    exact420 += "x"
  }
  assert.equal(getCompressedTextByteLength(exact420), MAX_COMPRESSED_TEXT_BYTES)

  const signed = await signAction({ ...BASE_SIGN_OPTS, text: exact420 })
  assert.ok(signed.signature.startsWith("0x"))

  let over421 = exact420
  while (getCompressedTextByteLength(over421) <= MAX_COMPRESSED_TEXT_BYTES) {
    over421 += "x"
  }
  assert.ok(getCompressedTextByteLength(over421) >= MAX_COMPRESSED_TEXT_BYTES + 1)

  await assert.rejects(
    () => signAction({ ...BASE_SIGN_OPTS, text: over421 }),
    /exceeds 420 byte limit/i,
  )
})

test("signAction distinguishes explicit tip: 0n (amounts: ['0']) from undefined tip (amounts: [])", async () => {
  const explicitZero = await signAction({ ...BASE_SIGN_OPTS, text: "zero tip", tip: 0n })
  assert.deepEqual(explicitZero.data.amounts, ["0"])

  const implicitTip = await signAction({ ...BASE_SIGN_OPTS, text: "implicit tip" })
  assert.deepEqual(implicitTip.data.amounts, [])
})

test("signAction rejects uint64 overflow tip (1n << 64n)", async () => {
  await assert.rejects(
    () => signAction({ ...BASE_SIGN_OPTS, text: "overflow tip", tip: 1n << 64n }),
    /uint64/i,
  )
})

test("CawApi.submitAction timeout surfaces clear error mentioning action may already have been accepted", async () => {
  const pendingTimers: NodeJS.Timeout[] = []
  const server = http.createServer((_req, res) => {
    const t = setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
    }, 500)
    pendingTimers.push(t)
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === "string") {
    server.close()
    throw new Error("Failed to bind test HTTP server")
  }

  try {
    const api = new CawApi(`http://127.0.0.1:${addr.port}`, 50)
    const signed = await signAction({ ...BASE_SIGN_OPTS, text: "timeout test" })
    await assert.rejects(
      () => api.submitAction(signed),
      /may already have been accepted/i,
    )
  } finally {
    for (const t of pendingTimers) clearTimeout(t)
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
