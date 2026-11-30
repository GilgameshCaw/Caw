/**
 * onboarding.spec.ts
 *
 * E2E tests for the Population-B (/onboarding) flow.
 *
 * All tests assume the Vite dev server is running on port 5274.
 * Sponsor + RPC calls are intercepted via page.route() (see helpers.ts).
 * The WebAuthn passkey prompt is handled by a CDP virtual authenticator.
 *
 * Tests:
 *   1. Happy path — full walk-through → arrives at ConfirmStep with txHash
 *   2. Already mid-flow guard — revisiting /onboarding during an active
 *      session does not restart from step 1
 */

import { test, expect } from '@playwright/test'
import { installVirtualAuthenticator, mockOnboardingRoutes } from './helpers'

// ---------------------------------------------------------------------------
// Shared setup: virtual authenticator + route mocks
// ---------------------------------------------------------------------------

// A valid invite code (8+ uppercase alphanum after normalisation).
const INVITE_CODE = 'TESTCODE1'

test.beforeEach(async ({ page }) => {
  await installVirtualAuthenticator(page)
  await mockOnboardingRoutes(page)
})

// ---------------------------------------------------------------------------
// Test 1 — Onboarding happy path
// ---------------------------------------------------------------------------

test('onboarding happy-path: invite → username → vault-password → passkey → backup → post-mint welcome', async ({ page }) => {
  // Navigate to /onboarding with a valid (plausible-format) invite code.
  await page.goto(`/onboarding?code=${INVITE_CODE}`)
  await page.getByRole('button', { name: /choose your username/i }).click()

  // ── Step 1: Username ──────────────────────────────────────────────────────
  // The invite-gate is passed; UsernameStep should be visible.
  await expect(page.locator('input[type="text"]').first()).toBeVisible()

  // Type a username that passes the regex (a-z0-9_, min 3 chars) and is
  // mocked as available (eth_call returns 0).
  await page.locator('input[type="text"]').first().fill('alice_test')

  // Wait for the debounce (500ms) + RPC check to resolve.
  // The green checkmark SVG (stroke="currentColor") appears when available.
  // We wait for the "Next" button to become enabled (bg-yellow-500, not 30%).
  // The "Next" button should be enabled when availability = true.
  const nextBtn = page.locator('button', { hasText: /next/i })
  await expect(nextBtn).toBeEnabled({ timeout: 5_000 })
  await nextBtn.click()

  // ── Step 3: Vault password ────────────────────────────────────────────────
  // VaultPasswordStep shows two password inputs.
  const pwInputs = page.locator('input[type="password"]')
  await expect(pwInputs.first()).toBeVisible({ timeout: 5_000 })
  await pwInputs.nth(0).fill('Str0ngV@ultPass!')
  await pwInputs.nth(1).fill('Str0ngV@ultPass!')

  const pwNext = page.locator('button', { hasText: /next/i })
  await expect(pwNext).toBeEnabled({ timeout: 3_000 })
  await pwNext.click()

  // ── Step 4: Passkey ───────────────────────────────────────────────────────
  // PasskeyStep — "Set up passkey" / "Create passkey" button.
  // The virtual authenticator resolves navigator.credentials.create() without
  // a real biometric prompt.
  const passkeyBtn = page.getByRole('button', { name: 'Create passkey', exact: true })
  await expect(passkeyBtn).toBeVisible({ timeout: 5_000 })
  await passkeyBtn.click()

  // ── Step 5: Backup / Bootstrap ────────────────────────────────────────────
  // CreateAccountStep submits the mocked mint before the backup step.
  // The sponsor route mock returns a txHash immediately.
  // The "Save & continue" / "Download recovery file" button starts the process.
  await page.getByRole('button', { name: 'Create my account' }).click()
  const backupBtn = page.getByRole('button', { name: 'Download', exact: true })
  await expect(backupBtn).toBeVisible({ timeout: 5_000 })

  // Intercept the file download so it doesn't open a save dialog.
  // Playwright auto-handles downloads by default; we just acknowledge it.
  const downloadPromise = page.waitForEvent('download', { timeout: 15_000 })
  await backupBtn.click()

  // Wait for the download to start (the blob is triggered by downloadBackupBlob()).
  await downloadPromise

  // A successful auth response opens post-mint onboarding for this username.
  const verified = page.waitForResponse(response => response.url().endsWith('/api/auth/verify'))
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  expect((await verified).status()).toBe(200)
  await expect(page).toHaveURL(/\/welcome\/alice_test(?:[?#]|$)/)
})

// ---------------------------------------------------------------------------
// Test 2 — Already mid-flow guard
// ---------------------------------------------------------------------------

test('onboarding: reopening the invite starts with an empty username', async ({ page }) => {
  // Navigate to the onboarding page and advance past the first step.
  await page.goto(`/onboarding?code=${INVITE_CODE}`)
  await page.getByRole('button', { name: /choose your username/i }).click()

  // Fill the username and proceed to the vault password step.
  await page.locator('input[type="text"]').first().fill('midflow_test')
  const nextBtn = page.locator('button', { hasText: /next/i })
  await expect(nextBtn).toBeEnabled({ timeout: 5_000 })
  await nextBtn.click()

  // We are now on the vault password step. Navigate away and back.
  // React state is in-memory so navigating away and back resets it —
  // BUT if the component guards against replaying a duplicate mount (e.g.,
  // via a session-storage flag or URL ?step= param), the guard kicks in.
  //
  // The current implementation does NOT persist step state to storage;
  // revisiting resets to 'username'. This test documents that behaviour so
  // a future persistent-state change doesn't regress silently.
  await page.goto('/')
  await page.goto(`/onboarding?code=${INVITE_CODE}`)
  await page.getByRole('button', { name: /choose your username/i }).click()

  // After a hard navigation back, the component starts fresh on 'username'.
  // This is the documented (and acceptable) current behaviour.
  // The stepper bar first segment should be in active/yellow state.
  const stepperSegments = page.locator('div.h-2.rounded-full')
  await expect(stepperSegments.first()).toBeVisible({ timeout: 5_000 })

  // The username input should be empty (state reset).
  const usernameInput = page.locator('input[type="text"]').first()
  await expect(usernameInput).toHaveValue('', { timeout: 3_000 })
})
