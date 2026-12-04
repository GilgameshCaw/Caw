import { PrismaClient } from '@prisma/client'

// Singleton Prisma client shared across every service in this process.
// Services previously each instantiated their own `new PrismaClient()`, but
// that meant a network blip (laptop sleep, WiFi drop, DB restart) could leave
// each engine stuck in "Engine is not yet connected" with no recovery.
//
// This module centralises:
//   1. ONE shared engine per process (no pool multiplication).
//   2. Auto-reconnect on model calls that lose their connection. Only known
//      read operations retry once, because a write may already have committed.
//   3. A neutered `$disconnect()` — individual service `stop()` handlers used
//      to call it on their own private client; with a shared client, honoring
//      those calls would kill DB access for every other service in the
//      process. Real teardown happens on process exit via `shutdownPrisma()`.
const basePrisma = new PrismaClient()

let reconnecting: Promise<void> | undefined
const RECONNECT_ERRORS = ['Engine is not yet connected', 'Engine is not running']
const RETRYABLE_READ_METHODS = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
])

function reconnectOnce(): Promise<void> {
  return reconnecting ??= reconnectEngine().finally(() => {
    reconnecting = undefined
  })
}

async function reconnectEngine() {
  console.log('[Prisma] Engine disconnected — reconnecting...')
  try { await basePrisma.$disconnect() } catch {}
  try {
    await basePrisma.$connect()
    console.log('[Prisma] Reconnected successfully')
  } catch (connectErr: any) {
    console.error('[Prisma] Reconnection failed:', connectErr.message)
  }
}

function wrapModelMethod(fn: Function, thisArg: any, modelName?: string, methodName?: string) {
  return async (...args: any[]) => {
    // Trace TxQueue deletes. Every disappearance of a TxQueue row should be
    // explainable — orphaned PENDING Caw rows traced back to "where did the
    // TxQueue row go?" with no answer in the codebase audit. Log every
    // delete with a stack trace so the next occurrence pins the call site.
    // Cheap (one stack capture per delete) and high signal.
    if (
      modelName === 'txQueue' &&
      typeof methodName === 'string' &&
      (methodName === 'delete' || methodName === 'deleteMany')
    ) {
      const where = (args?.[0] as any)?.where
      const stack = new Error().stack?.split('\n').slice(2, 8).join('\n') ?? '(no stack)'
      console.warn(`[Prisma trace] TxQueue.${methodName} where=${JSON.stringify(where)}\n${stack}`)
    }
    try {
      return await fn.apply(thisArg, args)
    } catch (err) {
      const error = err as { code?: string; message?: string } | null | undefined
      const message = error?.message
      if (error?.code === 'P1017' || (typeof message === 'string' && RECONNECT_ERRORS.some(text => message.includes(text)))) {
        await reconnectOnce()
        if (methodName !== undefined && RETRYABLE_READ_METHODS.has(methodName)) {
          return await fn.apply(thisArg, args)
        }
      }
      throw err
    }
  }
}

export const prisma = new Proxy(basePrisma, {
  get(target, prop, receiver) {
    // Intercept `$disconnect` — individual services must not be able to
    // nuke the shared engine. Real shutdown goes through `shutdownPrisma()`.
    if (prop === '$disconnect') {
      return async () => { /* no-op for shared client */ }
    }

    const value = Reflect.get(target, prop, receiver)

    // Pass through $-prefixed APIs ($transaction, $executeRaw, $queryRaw,
    // $connect, $extends, etc.). CRITICAL: bind functions to the underlying
    // target. Without binding, `this` inside Prisma internals becomes the
    // proxy itself — and when Prisma reads `this.<something>` to access
    // internal state, our get-trap routes it through the model-wrapping
    // path, which then mis-interprets the request and triggers
    // "data did not match any variant of untagged enum JsonBody".
    if (typeof prop === 'string' && prop.startsWith('$')) {
      return typeof value === 'function' ? value.bind(target) : value
    }
    if (value === null || typeof value !== 'object') return value

    // Wrap model delegates (prisma.user, prisma.txQueue, ...) to reconnect
    // on connection loss while preserving the caller's write outcome.
    const modelName = typeof prop === 'string' ? prop : undefined
    return new Proxy(value, {
      get(modelTarget: any, modelProp: any) {
        const modelValue = modelTarget[modelProp]
        if (typeof modelValue !== 'function') return modelValue
        const methodName = typeof modelProp === 'string' ? modelProp : undefined
        return wrapModelMethod(modelValue, modelTarget, modelName, methodName)
      },
    })
  },
}) as PrismaClient

/**
 * Call this ONCE at process shutdown. Services' own stop() handlers should
 * NOT call prisma.$disconnect() directly (it's a no-op on this shared client).
 */
export async function shutdownPrisma() {
  try { await basePrisma.$disconnect() } catch {}
}

