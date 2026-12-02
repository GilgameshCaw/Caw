import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'

const prismaModule = createRequire(import.meta.url).resolve('@prisma/client')
const startupDeadlineMs = 10_000
const probeDeadlineMs = 2_000

const workerScript = `
  const { PrismaClient } = require(process.argv[1])
  const prisma = new PrismaClient()
  process.on('disconnect', () => process.exit(0))
  prisma.$connect().then(() => process.send('ready')).catch(() => process.exit(1))
  process.on('message', async () => {
    let ready = false
    try {
      await prisma.$queryRaw\`SELECT 1\`
      ready = true
    } catch {}
    process.send(ready)
  })
`

export function createReadinessCheck() {
  let worker: ChildProcess | undefined
  let connected = false
  let stopped = false
  let pending: Promise<boolean> | undefined
  let complete: ((ok: boolean) => void) | undefined

  function startWorker() {
    // Use Prisma so the probe retains the API's connection settings.
    const child = spawn(process.execPath, ['-e', workerScript, prismaModule], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    worker = child
    child.unref()
    child.channel?.unref()

    const startupTimer = setTimeout(() => child.kill('SIGKILL'), startupDeadlineMs)
    child.on('message', result => {
      if (result === 'ready') {
        clearTimeout(startupTimer)
        connected = true
      } else if (typeof result === 'boolean') {
        complete?.(result)
      }
    })
    child.on('error', () => { child.kill('SIGKILL') })
    child.once('close', () => {
      clearTimeout(startupTimer)
      worker = undefined
      connected = false
      complete?.(false)
    })
    return child
  }

  function probe(child: ChildProcess): Promise<boolean> {
    return new Promise(resolve => {
      let ending = false
      const terminate = () => {
        if (ending) return
        ending = true
        child.kill('SIGKILL')
      }
      const timer = setTimeout(terminate, probeDeadlineMs)
      complete = result => {
        // Keep the slot occupied until a timed-out worker has really exited.
        if (ending && worker === child) return
        clearTimeout(timer)
        complete = undefined
        resolve(result && !ending && !stopped)
      }
      child.send('probe', error => {
        if (error) terminate()
      })
    })
  }

  return {
    check(): Promise<boolean> {
      if (stopped) return Promise.resolve(false)
      const child = worker ?? startWorker()
      if (!connected) return Promise.resolve(false)
      pending ??= probe(child).finally(() => { pending = undefined })
      return pending
    },
    stop() {
      stopped = true
      worker?.kill('SIGKILL')
    },
  }
}
