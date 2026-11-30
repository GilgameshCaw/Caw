import express, { type Express } from 'express'
import { randomInt } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { prisma } from '../../src/prismaClient'
import bookmarksRouter from '../../src/api/routes/bookmarks'
import cawsRouter from '../../src/api/routes/caws'

export { prisma }

const fixtureTokenIds = new Set<number>()
let cawonce = 0

export function assertTestDatabase(): void {
  const database = new URL(process.env.DATABASE_URL ?? '').pathname
  if (!/^\/caw_test_[A-Za-z0-9_]+$/.test(database)) {
    throw new Error('API fixtures require a caw_test_* PostgreSQL database')
  }
}

export async function cleanDatabase() {
  assertTestDatabase()
  const userId = { in: [...fixtureTokenIds] }
  await prisma.$transaction(async tx => {
    await tx.bookmark.deleteMany({ where: { userId } })
    await tx.caw.deleteMany({ where: { userId } })
    await tx.user.deleteMany({ where: { tokenId: userId } })
  })
  fixtureTokenIds.clear()
}

export async function createTestUser() {
  assertTestDatabase()
  const tokenId = randomInt(1_000_000, 2_000_000_000)
  const user = await prisma.user.create({
    data: {
      id: tokenId,
      tokenId,
      username: `testuser_${tokenId}`,
      address: '0x' + tokenId.toString(16).padStart(40, '0'),
      displayName: 'Test User',
    },
  })
  fixtureTokenIds.add(user.tokenId)
  return user
}

export async function createTestCaw(
  userId: number,
  data: Pick<Prisma.CawUncheckedCreateInput, 'content' | 'originalCawId' | 'action'> = {},
) {
  assertTestDatabase()
  return prisma.caw.create({
    data: { userId, cawonce: ++cawonce, action: 'CAW', content: 'Test caw content', ...data },
  })
}

export async function createTestBookmark(userId: number, cawId: number) {
  assertTestDatabase()
  return prisma.bookmark.create({ data: { userId, cawId } })
}

export function createTestApp(): Express {
  const app = express()
  app.use(express.json())
  app.use('/api/caws', cawsRouter)
  app.use('/api/bookmarks', bookmarksRouter)
  return app
}
