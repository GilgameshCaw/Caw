export const DEFAULT_CLEANUP_INTERVAL_MS = 60 * 1000
export const DEFAULT_STOP_TIMEOUT_MS = 15 * 1000

export interface DataCleanerLoopOptions {
  runTick: () => Promise<void>
  onHeartbeat?: () => void
  onOverlapSkip?: () => void
  onTickError?: (err: unknown) => void
  onStopTimeout?: () => void
  intervalMs?: number
  stopTimeoutMs?: number
}

export interface DataCleanerLoopHandle {
  start(): void
  stop(): Promise<void>
  isRunning(): boolean
}

/**
 * Create a reentrancy-guarded periodic loop with graceful bounded-timeout stop.
 */
export function createDataCleanerLoop(opts: DataCleanerLoopOptions): DataCleanerLoopHandle {
  const intervalMs = opts.intervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS
  const stopTimeoutMs = opts.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS

  let started = false
  let stopped = false
  let timer: ReturnType<typeof setInterval> | null = null
  let inFlight: Promise<void> | null = null
  let stopPromise: Promise<void> | null = null

  const triggerTick = (): void => {
    if (stopped) return
    if (inFlight !== null) {
      opts.onOverlapSkip?.()
      return
    }
    const run = (async () => {
      try {
        await opts.runTick()
      } catch (err) {
        opts.onTickError?.(err)
      } finally {
        inFlight = null
        if (!stopped) {
          opts.onHeartbeat?.()
        }
      }
    })()
    inFlight = run
  }

  return {
    start(): void {
      if (started || stopped) return
      started = true
      triggerTick()
      timer = setInterval(triggerTick, intervalMs)
    },

    stop(): Promise<void> {
      if (stopPromise !== null) return stopPromise

      stopped = true
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }

      stopPromise = (async () => {
        const active = inFlight
        if (!active) return

        let timeoutId: ReturnType<typeof setTimeout> | null = null
        try {
          const timeoutPromise = new Promise<'timeout'>((resolve) => {
            timeoutId = setTimeout(() => resolve('timeout'), stopTimeoutMs)
          })
          const outcome = await Promise.race([
            active.then(() => 'done' as const),
            timeoutPromise,
          ])
          if (outcome === 'timeout') {
            opts.onStopTimeout?.()
          }
        } finally {
          if (timeoutId !== null) {
            clearTimeout(timeoutId)
          }
        }
      })()

      return stopPromise
    },

    isRunning(): boolean {
      return started && !stopped
    },
  }
}
