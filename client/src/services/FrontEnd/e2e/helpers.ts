/**
 * helpers.ts
 *
 * Shared utilities for Population-B E2E tests.
 *
 * virtual-authenticator setup: Chromium exposes the WebAuthn CDP domain at
 * the protocol level. We reach it via page.context().newCDPSession(page).
 * Once addVirtualAuthenticator returns, navigator.credentials.create()
 * and .get() route through the CDP-controlled authenticator instead of
 * hitting a real OS prompt.
 *
 * route mocking: page.route() intercepts network calls so tests don't
 * need a live sponsor server, RPC node, or contract.
 */

import type { CDPSession, Page } from '@playwright/test'
import { decodeFunctionData, encodeFunctionResult, parseAbi, type Hex } from 'viem'

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

/** Minimal type for AddVirtualAuthenticatorResponse */
export interface VirtualAuthenticatorOptions {
  protocol: 'ctap2' | 'u2f'
  transport: 'internal' | 'usb' | 'nfc' | 'ble'
  hasResidentKey: boolean
  hasUserVerification: boolean
  isUserVerified: boolean
}

// ────────────────────────────────────────────────────────────────────────────
// Virtual authenticator
// ────────────────────────────────────────────────────────────────────────────

/**
 * Install a CDP virtual WebAuthn authenticator on the given page.
 *
 * Returns the CDPSession so callers can tear it down or inspect credentials
 * if needed. The authenticator is `internal` (platform) so residentKey=required
 * in navigator.credentials.create() is satisfied without user-gesture prompts.
 *
 * Reference: https://chromedevtools.github.io/devtools-protocol/tot/WebAuthn/
 */
export async function installVirtualAuthenticator(
  page: Page,
  opts: Partial<VirtualAuthenticatorOptions> = {},
): Promise<{ session: CDPSession; authenticatorId: string }> {
  const session = await page.context().newCDPSession(page)

  // Enable the WebAuthn CDP domain.
  await session.send('WebAuthn.enable', { enableUI: false })

  const { authenticatorId } = await session.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: opts.protocol ?? 'ctap2',
      transport: opts.transport ?? 'internal',
      hasResidentKey: opts.hasResidentKey ?? true,
      hasUserVerification: opts.hasUserVerification ?? true,
      isUserVerified: opts.isUserVerified ?? true,
    },
  }) as { authenticatorId: string }

  return { session, authenticatorId }
}

// ────────────────────────────────────────────────────────────────────────────
// Route mocks
// ────────────────────────────────────────────────────────────────────────────

/**
 * Mount all route mocks required for the onboarding happy-path test.
 *
 * Intercepted:
 *   POST /api/sponsor/bootstrap → { txHash }
 *   POST /api/rpc/l1 (eth_call idByUsername) → tokenId = 0 (available)
 *   POST /api/rpc/l2 (eth_getTransactionReceipt) → { status: 1 }
 */
export async function mockOnboardingRoutes(page: Page): Promise<void> {
  await page.route('**/api/sponsor/code/*', route => route.fulfill({
    json: { valid: true, giftCaw: (10n ** 27n).toString(), gasCaw: '0' },
  }))

  let mintedOwner: string | undefined

  // Sponsor bootstrap: return a fake txHash immediately.
  await page.route('**/api/sponsor/bootstrap', async route => {
    mintedOwner = route.request().postDataJSON().ecdsaFallbackAddr
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        txHash: '0xdeadbeef1234567890abcdef1234567890abcdef1234567890abcdef12345678',
      }),
    })
  })

  await page.route('**/api/auth/verify', async route => {
    if (!mintedOwner) throw new Error('Wallet verification ran before the sponsor mint')
    await route.fulfill({
      json: {
        sessionToken: 'playwright-test-session',
        authorizedTokenIds: [42],
        authorizedAddresses: [mintedOwner],
        recoveredAddress: mintedOwner,
        recoveredTokenIds: [42],
        expiresAt: Date.now() + 60_000,
      },
    })
  })

  const zeroWord = `0x${'0'.repeat(64)}` as Hex
  await mockChainRpc(page, 'l1', zeroWord)
  await mockChainRpc(page, 'l2', zeroWord)
}

const multicallAbi = parseAbi([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
])

export async function mockChainRpc(page: Page, chain: 'l1' | 'l2', callResult: Hex): Promise<void> {
  await page.route(`**/api/rpc/${chain}`, async route => {
    type RpcRequest = { id: number; method: string; params?: [{ data?: Hex }] }
    const body = route.request().postDataJSON() as RpcRequest | RpcRequest[]
    const response = ({ id, method, params }: RpcRequest) => {
      const rpc = { jsonrpc: '2.0', id }
      switch (method) {
        case 'eth_call': {
          const data = params?.[0]?.data
          if (!data?.startsWith('0x82ad56cb')) return { ...rpc, result: callResult }
          const { args: [calls] } = decodeFunctionData({ abi: multicallAbi, data })
          const result = encodeFunctionResult({
            abi: multicallAbi,
            functionName: 'aggregate3',
            result: calls.map(() => ({ success: true, returnData: callResult })),
          })
          return { ...rpc, result }
        }
        case 'eth_chainId': return { ...rpc, result: chain === 'l1' ? '0xaa36a7' : '0x14a34' }
        case 'eth_getTransactionCount': return { ...rpc, result: '0x0' }
        case 'eth_getBlockNumber': return { ...rpc, result: '0x100' }
        default: return { ...rpc, error: { code: -32601, message: `Unhandled test RPC ${method}` } }
      }
    }
    await route.fulfill({ json: Array.isArray(body) ? body.map(response) : response(body) })
  })
}

/**
 * Build a minimal valid BackupBlob JSON string.
 *
 * The decryptBackupBlob function uses PBKDF2 when argon2.memorySize === 0.
 * We supply a real AES-GCM encrypted payload so the recovery test can
 * actually decrypt with the correct password.
 *
 * This helper uses the Web Crypto API via Node (Node 20+) — Playwright
 * runs tests in Node where globalThis.crypto is available.
 */
export async function buildValidBackupBlob(password: string): Promise<string> {
  // Derive a PBKDF2 key from the password (matches the PBKDF2 fallback path
  // in vaultPassword.ts / backupBlob.ts).
  const enc = new TextEncoder()
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  )
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 600_000, hash: 'SHA-512' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  )

  // The plaintext is a deterministic 32-byte secp256k1 private key.
  const fakePrivateKey = new Uint8Array(32).fill(0x42)
  const ciphertextBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    fakePrivateKey,
  )

  const bytesToHex = (b: Uint8Array): string =>
    '0x' + Array.from(b).map(x => x.toString(16).padStart(2, '0')).join('')

  // This is the address derived from the deterministic private key above.
  const blob = {
    version: 1,
    argon2: { memorySize: 0, iterations: 600_000, parallelism: 1 },
    salt: bytesToHex(salt),
    iv: bytesToHex(iv),
    ciphertext: bytesToHex(new Uint8Array(ciphertextBuffer)),
    pubkeyAddress: '0x17c5185167401eD00cF5F5b2fc97D9BBfDb7D025',
  }
  return JSON.stringify(blob)
}
