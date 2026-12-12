/**
 * ZK prover shim.
 *
 * Spawns the Rust `prove-batch` binary at solidity/zk/sig-recovery/script/
 * with the validator's already-packed batch + grouped sigs, and returns the
 * Groth16 proof + the four committed public values. Intended to be called
 * by ValidatorService when ZK_PROVER_ENABLED=1.
 *
 * IMPORTANT: this is the LOCAL prover path. On this Mac it takes ~10–15
 * minutes per proof (one-shot setup work, then subsequent proofs are faster
 * once warm caches exist). For production we'll point the same Rust binary
 * at SP1's hosted prover network via `SP1_PROVER=network`, dropping latency
 * to ~5–10 seconds. The TS shim doesn't care which path the binary takes —
 * the prover client is selected by env in the Rust process.
 *
 * Failure modes that bubble up as exceptions:
 *   - Cargo workspace not built / `prove-batch` binary missing
 *   - Inputs malformed (caught Rust-side)
 *   - Proof generation OOM / panic (Mac runs out of headroom on large
 *     batches; mitigation is to drop batch size at the call site)
 *
 * Caller responsibility:
 *   - validate signers[] keccak matches the proof's signersHash before
 *     submitting on-chain (this catches accidental address-formatting bugs
 *     between Rust and TS — should never trigger in practice)
 */
import { spawn, type ChildProcess } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

export interface ProveBatchInput {
  /** wire-format packedActions bytes, as 0x-prefixed hex */
  packedActions: string
  /** wire-format grouped packedSigs bytes, as 0x-prefixed hex */
  packedSigs: string
  /** EIP-712 domain separator the validator's contract enforces, 32 bytes hex */
  domainSeparator: string
}

export interface ProveBatchOutput {
  /** SP1 verifying key (bytes32, 0x-prefixed) bound to the sig-recovery program */
  vkey: string
  /** abi-encoded PublicValuesStruct as 0x-prefixed hex */
  publicValues: string
  /** Groth16 proof bytes the on-chain verifier consumes */
  proof: string
  /** keccak256(packedActions) committed by the proof */
  packedActionsHash: string
  /** keccak256(packedSigs) committed by the proof */
  packedSigsHash: string
  /** keccak256(signers) committed by the proof — TS caller MUST recompute and compare */
  signersHash: string
  /** EIP-712 domain separator committed by the proof */
  domainSeparator: string
}

function repoRoot(): string {
  // services/ValidatorService → services → src → client
  // From client/src/services/ValidatorService back to repo root.
  return path.resolve(__dirname, '../../../../..')
}

function zkDir(): string {
  return path.resolve(repoRoot(), 'solidity/zk/sig-recovery')
}

export const DEFAULT_ZK_PROVER_TIMEOUT_MS = 20 * 60 * 1000
export const DEFAULT_ZK_PROVER_KILL_GRACE_MS = 5000
export const MAX_ZK_PROVER_TIMEOUT_MS = 2_147_483_647

/**
 * Parse ZK_PROVER_TIMEOUT_MS safely.
 * Only positive finite integers are accepted; invalid values fall back to defaultMs.
 * Values above Node.js setTimeout's 32-bit signed max (2_147_483_647 ms) are clamped
 * so setTimeout never overflows to 1 ms.
 */
export function parseZkProverTimeoutMs(
  raw: string | undefined,
  defaultMs: number = DEFAULT_ZK_PROVER_TIMEOUT_MS,
): number {
  if (raw === undefined) return defaultMs
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return defaultMs
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return defaultMs
  return Math.min(parsed, MAX_ZK_PROVER_TIMEOUT_MS)
}

/**
 * Returns true if any process in the POSIX process group `-pid` is still alive.
 */
export function isProcessGroupAlive(pid: number): boolean {
  if (process.platform === 'win32' || pid <= 0) return false
  try {
    process.kill(-pid, 0)
    return true
  } catch (err: any) {
    if (err?.code === 'EPERM') return true
    return false
  }
}

export interface ProveBatchOptions {
  timeoutMs?: number
  killGraceMs?: number
  spawnImpl?: typeof spawn
  tmpBaseDir?: string
}

/**
 * Send a signal to the spawned child's entire process group on POSIX (so cargo
 * and any descendant prove-batch/grandchild processes are terminated together),
 * falling back to child.kill(signal) on Windows, mock children, or non-ESRCH errors.
 */
export function terminateProcessTree(child: Pick<ChildProcess, 'pid' | 'kill'>, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch (err: any) {
      if (err?.code === 'ESRCH') {
        return
      }
      // Fall through to child.kill(signal) for EPERM / mock / non-group-leader
    }
  }
  try {
    child.kill(signal)
  } catch {
    // best effort
  }
}

/**
 * Run the Rust prover. Returns the parsed JSON output.
 *
 * The Rust binary writes the output to a file (so partial writes can't corrupt
 * stdout parsing) and we read it back. The temporary directory is always removed
 * in a finally block after the child process has exited (or been terminated).
 */
export async function proveBatch(
  input: ProveBatchInput,
  opts: ProveBatchOptions = {},
): Promise<ProveBatchOutput> {
  const baseDir = opts.tmpBaseDir ?? os.tmpdir()
  const spawnFn = opts.spawnImpl ?? spawn
  const timeoutMs =
    opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.min(opts.timeoutMs, MAX_ZK_PROVER_TIMEOUT_MS)
      : parseZkProverTimeoutMs(process.env.ZK_PROVER_TIMEOUT_MS)
  const killGraceMs =
    opts.killGraceMs !== undefined && Number.isFinite(opts.killGraceMs) && opts.killGraceMs > 0
      ? Math.min(opts.killGraceMs, MAX_ZK_PROVER_TIMEOUT_MS)
      : DEFAULT_ZK_PROVER_KILL_GRACE_MS

  const tmp = await fs.promises.mkdtemp(path.join(baseDir, 'caw-zk-'))
  const inputPath = path.join(tmp, 'inputs.json')
  const outputPath = path.join(tmp, 'proof.json')

  try {
    await fs.promises.writeFile(inputPath, JSON.stringify(input))

    await new Promise<void>((resolve, reject) => {
      let settled = false
      let timedOut = false
      let killGraceTimer: ReturnType<typeof setTimeout> | undefined
      let finalSettleTimer: ReturnType<typeof setTimeout> | undefined

      const child = spawnFn(
        'cargo',
        ['run', '--release', '--bin', 'prove-batch', '--', '--input', inputPath, '--output', outputPath],
        {
          cwd: zkDir(),
          detached: process.platform !== 'win32',
          env: {
            ...process.env,
            // sp1 needs these on macOS arm64 — same flags as evm.rs setup.
            PATH: `${process.env.HOME}/.sp1/bin:/opt/homebrew/bin:${process.env.PATH ?? ''}`,
            LIBCLANG_PATH: process.env.LIBCLANG_PATH ?? '/Library/Developer/CommandLineTools/usr/lib',
            RUST_LOG: process.env.RUST_LOG ?? 'info',
          },
          stdio: ['ignore', 'inherit', 'inherit'],
        },
      )

      let cleanedSync = false
      const cleanupSync = () => {
        if (cleanedSync) return
        cleanedSync = true
        try {
          terminateProcessTree(child, 'SIGKILL')
        } catch {
          // best effort
        }
        try {
          fs.rmSync(tmp, { recursive: true, force: true })
        } catch {
          // best effort
        }
      }

      // Note: an OS-level SIGKILL to the parent process is uncatchable and
      // remains out of scope for in-process cleanup.
      const onParentExit = () => {
        cleanupSync()
      }

      const removeProcessListeners = () => {
        process.off('exit', onParentExit)
        process.off('SIGTERM', onSigTerm)
        process.off('SIGINT', onSigInt)
      }

      const makeSignalHandler = (sig: 'SIGTERM' | 'SIGINT') => () => {
        removeProcessListeners()
        cleanupSync()
        if (process.listenerCount(sig) === 0) {
          process.kill(process.pid, sig)
        }
      }
      const onSigTerm = makeSignalHandler('SIGTERM')
      const onSigInt = makeSignalHandler('SIGINT')

      process.once('exit', onParentExit)
      process.once('SIGTERM', onSigTerm)
      process.once('SIGINT', onSigInt)

      const clearAllTimers = () => {
        clearTimeout(timeoutTimer)
        if (killGraceTimer !== undefined) {
          clearTimeout(killGraceTimer)
          killGraceTimer = undefined
        }
        if (finalSettleTimer !== undefined) {
          clearTimeout(finalSettleTimer)
          finalSettleTimer = undefined
        }
      }

      const finish = (err?: Error) => {
        if (settled) return
        settled = true
        clearAllTimers()
        removeProcessListeners()
        if (err) reject(err)
        else resolve()
      }

      const timeoutTimer = setTimeout(() => {
        if (settled) return
        timedOut = true
        terminateProcessTree(child, 'SIGTERM')

        killGraceTimer = setTimeout(() => {
          if (settled) return
          terminateProcessTree(child, 'SIGKILL')

          const finalWaitMs = Math.min(killGraceMs, 200)
          finalSettleTimer = setTimeout(() => {
            finish(new Error(`prove-batch timed out after ${timeoutMs}ms`))
          }, finalWaitMs)
        }, killGraceMs)
      }, timeoutMs)

      child.on('error', (err) => finish(err))
      child.on('exit', (code, signal) => {
        if (timedOut) {
          if (
            process.platform !== 'win32' &&
            typeof child.pid === 'number' &&
            child.pid > 0 &&
            isProcessGroupAlive(child.pid)
          ) {
            // Parent exited on SIGTERM, but descendants in the process group
            // are still alive; keep killGraceTimer running so SIGKILL escalates.
            return
          }
          finish(new Error(`prove-batch timed out after ${timeoutMs}ms`))
        } else if (code === 0) {
          finish()
        } else {
          finish(new Error(`prove-batch exited with code ${code}${signal ? ` (signal ${signal})` : ''}`))
        }
      })
    })

    const raw = await fs.promises.readFile(outputPath, 'utf8')
    const out: ProveBatchOutput = JSON.parse(raw)
    return out
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * True if the validator should prefer processActionsWithZkSigs over
 * processActions. Gated by env so the existing hot path remains the
 * default until the prover infra is dependable.
 *
 * Why a runtime flag rather than a code path swap: proof generation latency
 * is incompatible with the validator's sub-second submission cadence today.
 * We want to be able to flip ZK on for a single instance (e.g. an off-peak
 * mirror) without recompiling.
 */
export function isZkProverEnabled(): boolean {
  return process.env.ZK_PROVER_ENABLED === '1'
}
