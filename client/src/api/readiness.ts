import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'

const prismaModule = createRequire(import.meta.url).resolve('@prisma/client')
const deadlineMs = 2_000

const probeScript = `
  const { PrismaClient } = require(process.argv[1])
  const prisma = new PrismaClient()
  async function probe() {
    try {
      await prisma.$queryRaw\`SELECT 1\`
    } finally {
      await prisma.$disconnect()
    }
  }
  probe().catch(() => { process.exitCode = 1 })
`

function runProbe(): Promise<boolean> {
  return new Promise(resolve => {
    // A separate Prisma engine keeps the same database connection settings.
    // Killing this child closes the probe without touching the API's pool.
    const child = spawn(process.execPath, ['-e', probeScript, prismaModule], { stdio: 'ignore' })
    let failed = false
    const timer = setTimeout(() => {
      failed = true
      child.kill('SIGKILL')
    }, deadlineMs)
    child.once('error', () => { failed = true })
    child.once('close', code => {
      clearTimeout(timer)
      resolve(!failed && code === 0)
    })
  })
}

export function createReadinessCheck() {
  let pending: Promise<boolean> | undefined
  return () => {
    pending ??= runProbe().finally(() => { pending = undefined })
    return pending
  }
}
