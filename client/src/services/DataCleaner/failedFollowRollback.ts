// src/services/DataCleaner/failedFollowRollback.ts
//
// Guarded, atomic rollback for failed Follow / Unfollow TxQueue rows.
// Prevents stale failed TxQueue records from clobbering newer PENDING
// Follow/Unfollow rows, confirming the opposite action, or drifting from
// CountManager.

import { prisma } from '../../prismaClient'
import { countManager } from '../CountManager'

export interface FailedTxQueueRecordLike {
  id: number
  createdAt: Date
  updatedAt: Date
}

export interface FailedFollowTxData {
  actionType?: number | string
  senderId?: unknown
  receiverId?: unknown
}

export type OnStatusChangedFn = (
  tx: any,
  model: 'follow',
  id: number,
  fromStatus: string,
  toStatus: string,
  meta: { followerId: number; followingId: number },
) => Promise<void>

export interface FailedFollowRollbackDeps {
  prismaClient?: {
    $transaction: <T>(fn: (tx: any) => Promise<T>) => Promise<T>
  }
  onStatusChanged?: OnStatusChangedFn
  log?: (message: string) => void
}

export type FailedFollowRollbackResult =
  | { rolledBack: true; action: 'FOLLOW' | 'UNFOLLOW' }
  | {
      rolledBack: false
      reason:
        | 'unsupported_action'
        | 'invalid_ids'
        | 'state_mismatch'
        | 'newer_follow_row'
        | 'newer_txqueue_exists'
        | 'cas_conflict'
    }

function isFollowActionType(actionType: unknown): boolean {
  return actionType === 4 || actionType === 'follow'
}

function isUnfollowActionType(actionType: unknown): boolean {
  return actionType === 5 || actionType === 'unfollow'
}

function isFollowOrUnfollowActionType(actionType: unknown): boolean {
  return isFollowActionType(actionType) || isUnfollowActionType(actionType)
}

export async function rollbackFailedFollowFromTxQueue(
  txRecord: FailedTxQueueRecordLike,
  data: FailedFollowTxData,
  deps: FailedFollowRollbackDeps = {},
): Promise<FailedFollowRollbackResult> {
  const isFollow = isFollowActionType(data.actionType)
  const isUnfollow = isUnfollowActionType(data.actionType)
  if (!isFollow && !isUnfollow) {
    return { rolledBack: false, reason: 'unsupported_action' }
  }

  const followerId = Number(data.senderId)
  const followingId = Number(data.receiverId)
  if (!Number.isInteger(followerId) || followerId <= 0 || !Number.isInteger(followingId) || followingId <= 0) {
    return { rolledBack: false, reason: 'invalid_ids' }
  }

  const expectedAction = isFollow ? 'FOLLOW' : 'UNFOLLOW'
  const prismaClient: NonNullable<FailedFollowRollbackDeps['prismaClient']> =
    deps.prismaClient ?? (prisma as unknown as NonNullable<FailedFollowRollbackDeps['prismaClient']>)
  const onStatusChanged: OnStatusChangedFn =
    deps.onStatusChanged ??
    ((tx, model, id, fromStatus, toStatus, meta) =>
      countManager.onStatusChanged(tx, model, id, fromStatus, toStatus, meta))
  const log = deps.log ?? (() => {})

  return await prismaClient.$transaction(async (tx: any) => {
    const pending = await tx.follow.findUnique({
      where: {
        followerId_followingId: { followerId, followingId },
      },
    })

    if (!pending || pending.status !== 'PENDING' || pending.action !== expectedAction) {
      return { rolledBack: false, reason: 'state_mismatch' }
    }

    if (pending.updatedAt > txRecord.updatedAt) {
      return { rolledBack: false, reason: 'newer_follow_row' }
    }

    const newerCandidates = await tx.txQueue.findMany({
      where: {
        senderId: followerId,
        OR: [
          { createdAt: { gt: txRecord.createdAt } },
          { createdAt: txRecord.createdAt, id: { gt: txRecord.id } },
        ],
      },
      select: { id: true, payload: true },
    })

    const hasNewerFollowTx = newerCandidates.some((row: { id: number; payload: unknown }) => {
      const rowData = (row.payload as { data?: FailedFollowTxData } | null | undefined)?.data
      if (!rowData) return false
      return (
        isFollowOrUnfollowActionType(rowData.actionType) &&
        Number(rowData.senderId) === followerId &&
        Number(rowData.receiverId) === followingId
      )
    })

    if (hasNewerFollowTx) {
      return { rolledBack: false, reason: 'newer_txqueue_exists' }
    }

    if (isFollow) {
      const res = await tx.follow.updateMany({
        where: {
          id: pending.id,
          status: 'PENDING',
          action: 'FOLLOW',
          updatedAt: pending.updatedAt,
        },
        data: { status: 'FAILED' },
      })
      if (res.count !== 1) {
        return { rolledBack: false, reason: 'cas_conflict' }
      }
      log(` Marking failed pending follow as FAILED for user ${followerId} -> ${followingId}`)
      await onStatusChanged(tx, 'follow', pending.id, 'PENDING', 'FAILED', { followerId, followingId })
      return { rolledBack: true, action: 'FOLLOW' }
    } else {
      const res = await tx.follow.updateMany({
        where: {
          id: pending.id,
          status: 'PENDING',
          action: 'UNFOLLOW',
          updatedAt: pending.updatedAt,
        },
        data: { status: 'SUCCESS', action: 'FOLLOW' },
      })
      if (res.count !== 1) {
        return { rolledBack: false, reason: 'cas_conflict' }
      }
      log(` Reverting failed unfollow for user ${followerId} -> ${followingId}`)
      await onStatusChanged(tx, 'follow', pending.id, 'PENDING', 'SUCCESS-undo', { followerId, followingId })
      return { rolledBack: true, action: 'UNFOLLOW' }
    }
  })
}
