import { expect } from 'chai'
import { createDataCleanerLoop } from '../../../src/services/DataCleaner/workerLifecycle'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('DataCleaner workerLifecycle', () => {
  it('skips overlapping ticks without running concurrently and does not heartbeat on skip', async () => {
    let active = 0
    let maxActive = 0
    let runs = 0
    let skips = 0
    let heartbeats = 0
    let releaseFirst!: () => void

    const loop = createDataCleanerLoop({
      intervalMs: 20,
      stopTimeoutMs: 500,
      runTick: async () => {
        runs++
        active++
        if (active > maxActive) maxActive = active
        if (runs === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
        }
        active--
      },
      onOverlapSkip: () => {
        skips++
      },
      onHeartbeat: () => {
        heartbeats++
      },
    })

    loop.start()
    expect(loop.isRunning()).to.equal(true)

    // Wait long enough for multiple interval ticks while the 1st run is blocked
    await delay(75)
    expect(runs).to.equal(1)
    expect(maxActive).to.equal(1)
    expect(skips).to.be.greaterThan(0)
    expect(heartbeats).to.equal(0)

    releaseFirst()
    await delay(10)
    expect(heartbeats).to.be.at.least(1)

    await loop.stop()
    expect(loop.isRunning()).to.equal(false)
  })

  it('releases inFlight, calls onTickError and onHeartbeat on throw, and runs next tick normally', async () => {
    let runs = 0
    const errors: unknown[] = []
    let heartbeats = 0

    const loop = createDataCleanerLoop({
      intervalMs: 25,
      stopTimeoutMs: 500,
      runTick: async () => {
        runs++
        if (runs === 1) {
          throw new Error('transient cleanup error')
        }
      },
      onTickError: (err) => errors.push(err),
      onHeartbeat: () => {
        heartbeats++
      },
    })

    loop.start()
    await delay(70)
    await loop.stop()

    expect(errors).to.have.lengthOf(1)
    expect((errors[0] as Error).message).to.equal('transient cleanup error')
    expect(runs).to.be.at.least(2)
    expect(heartbeats).to.be.at.least(2)
  })

  it('stop() clears interval, prevents new ticks, and waits for in-flight tick to finish', async () => {
    let runs = 0
    let finished = false
    let releaseTick!: () => void

    const loop = createDataCleanerLoop({
      intervalMs: 20,
      stopTimeoutMs: 500,
      runTick: async () => {
        runs++
        await new Promise<void>((resolve) => {
          releaseTick = resolve
        })
        finished = true
      },
    })

    loop.start()
    await delay(10)
    expect(runs).to.equal(1)
    expect(finished).to.equal(false)

    let stopResolved = false
    const stopP = loop.stop().then(() => {
      stopResolved = true
    })

    await delay(30)
    expect(stopResolved).to.equal(false)

    releaseTick()
    await stopP
    expect(finished).to.equal(true)
    expect(stopResolved).to.equal(true)

    // Ensure no new ticks fire after stop
    await delay(50)
    expect(runs).to.equal(1)
  })

  it('stop() is idempotent across multiple calls', async () => {
    let runs = 0
    const loop = createDataCleanerLoop({
      intervalMs: 25,
      stopTimeoutMs: 500,
      runTick: async () => {
        runs++
        await delay(15)
      },
    })

    loop.start()
    const p1 = loop.stop()
    const p2 = loop.stop()
    expect(p1).to.equal(p2)
    await Promise.all([p1, p2])
    expect(loop.isRunning()).to.equal(false)
    expect(runs).to.equal(1)
  })

  it('stop() resolves after stopTimeoutMs and calls onStopTimeout when active tick hangs', async () => {
    let timedOut = 0
    let releaseHung!: () => void

    const loop = createDataCleanerLoop({
      intervalMs: 50,
      stopTimeoutMs: 40,
      runTick: async () => {
        await new Promise<void>((resolve) => {
          releaseHung = resolve
        })
      },
      onStopTimeout: () => {
        timedOut++
      },
    })

    loop.start()
    await delay(10)

    const start = Date.now()
    await loop.stop()
    const elapsed = Date.now() - start

    expect(timedOut).to.equal(1)
    expect(elapsed).to.be.at.least(30)
    expect(elapsed).to.be.lessThan(300)

    // Clean up hung promise so no dangling closure remains
    releaseHung()
  })
})
