// Pending L1 deposits for the StakeLedger.
//
// CawProfile.depositFor (and mintAndDeposit) emits `Deposited` on L1 in the
// same tx that hands a LayerZero packet to the L1 EndpointV2. CawProfileLedger
// only adds the amount to `totalCaw` and the token's balance when that packet
// is executed on L2 (`lzDepositMintSession`), usually minutes later, and it
// emits no deposit event of its own there. The ledger used to apply the
// deposit when DepositWatcher saw the L1 event, so every communal action
// recorded in between was costed against a `totalCaw` the chain did not have
// yet, and the running multiplier diverged (verifyMultiplier halts).
//
// Instead, DepositWatcher now queues the deposit together with the LZ packet
// it rode on (srcEid, sender, nonce, read from the L1 PacketSent log in the
// same receipt). The L2 EndpointV2 emits `PacketDelivered(origin, receiver)`
// in the tx that executes the packet, which gives the L2 (block, logIndex) at
// which the chain applied the deposit. ActionProcessor asks the ledger to
// apply every queued deposit that landed before the action it is about to
// record, so deposits and actions hit the ledger in the chain's order.
//
// Everything here is pure (no RPC, no DB) so it can be unit tested.

import { AbiCoder, getAddress, getBytes, hexlify, id, zeroPadValue } from 'ethers'

export const PACKET_SENT_TOPIC = id('PacketSent(bytes,bytes,address)')
export const PACKET_DELIVERED_TOPIC = id('PacketDelivered((uint32,bytes32,uint64),address)')

// CawProfile._lzBundleSelector — the only L1->L2 message that carries a deposit.
export const LZ_BUNDLE_SELECTOR = id(
  'lzDepositMintSession(uint32,uint32,uint256,string,address,uint64,uint256,uint64,uint32[],address[],uint64[])',
).slice(0, 10)
const LZ_BUNDLE_ARGS = [
  'uint32', 'uint32', 'uint256', 'string', 'address', 'uint64', 'uint256', 'uint64', 'uint32[]', 'address[]', 'uint64[]',
]

// LayerZero V2 packet layout: version(1) nonce(8) srcEid(4) sender(32)
// dstEid(4) receiver(32) | guid(32) | message. CawProfile prefixes every
// message with a 36-byte price sample (uint256 cumulative + uint32 ts)
// before the selector; CawProfileLedger._lzReceive strips it the same way.
const HEADER_LEN = 81
const GUID_LEN = 32
const PRICE_PREFIX_LEN = 36

export interface LogLike {
  address: string
  topics: readonly string[]
  data: string
  blockNumber?: number | bigint
  index?: number
  logIndex?: number
}

export interface PacketRef {
  srcEid: number
  sender32: string   // lowercase bytes32 hex
  nonce: string      // decimal
}

export interface Position {
  blockNumber: bigint
  logIndex: number
}

export interface PendingDeposit {
  // Source L1 Deposited event (also the DEPOSIT snapshot's dedup key).
  txHash: string
  logIndex: number
  blockNumber: string
  blockTimestamp: string  // ISO
  tokenId: number
  amountWei: string
  packet: PacketRef
  // Where the packet was executed on L2; null until seen.
  landedBlock: string | null
  landedLogIndex: number | null
}

export interface PendingDepositStore {
  deposits: PendingDeposit[]
  // Next L2 block to scan for PacketDelivered; null until the first scan.
  scanFrom: string | null
}

export const emptyStore = (): PendingDepositStore => ({ deposits: [], scanFrom: null })

export function pendingKey(d: { txHash: string; logIndex: number }): string {
  return `${d.txHash.toLowerCase()}:${d.logIndex}`
}

function lc(a: string): string {
  return a.toLowerCase()
}

function to32(address: string): string {
  return lc(zeroPadValue(getAddress(address), 32))
}

/** Strictly-before in (block, logIndex) order. */
export function isBefore(a: Position, b: Position): boolean {
  return a.blockNumber < b.blockNumber || (a.blockNumber === b.blockNumber && a.logIndex < b.logIndex)
}

/**
 * Find the LZ packet that carries a given deposit, from the logs of the L1
 * tx that emitted `Deposited`. Only PacketSent logs from the real L1
 * endpoint count (a router contract in the same tx could emit a look-alike),
 * and only an lzDepositMintSession bundle from CawProfile to the ledger whose
 * (tokenId, amount) match the deposit.
 */
export function findDepositPacket(
  logs: readonly LogLike[],
  opts: { endpoint: string; sender: string; receiver: string; tokenId: number; amountWei: bigint },
): PacketRef | null {
  const coder = AbiCoder.defaultAbiCoder()
  const sender32 = to32(opts.sender)
  const receiver32 = to32(opts.receiver)
  for (const log of logs) {
    if (lc(log.address) !== lc(opts.endpoint)) continue
    if (!log.topics.length || lc(log.topics[0]) !== lc(PACKET_SENT_TOPIC)) continue
    let packet: Uint8Array
    try {
      packet = getBytes(coder.decode(['bytes', 'bytes', 'address'], log.data)[0])
    } catch {
      continue
    }
    if (packet.length < HEADER_LEN + GUID_LEN + PRICE_PREFIX_LEN + 4) continue
    const header = packet.slice(0, HEADER_LEN)
    if (lc(hexlify(header.slice(13, 45))) !== sender32) continue
    if (lc(hexlify(header.slice(49, 81))) !== receiver32) continue
    const message = packet.slice(HEADER_LEN + GUID_LEN)
    if (lc(hexlify(message.slice(PRICE_PREFIX_LEN, PRICE_PREFIX_LEN + 4))) !== lc(LZ_BUNDLE_SELECTOR)) continue
    let args: any
    try {
      args = coder.decode(LZ_BUNDLE_ARGS, message.slice(PRICE_PREFIX_LEN + 4))
    } catch {
      continue
    }
    if (Number(args[1]) !== opts.tokenId || BigInt(args[2]) !== opts.amountWei) continue
    const view = new DataView(header.buffer, header.byteOffset)
    const nonce = (BigInt(view.getUint32(1)) << 32n) | BigInt(view.getUint32(5))
    return { srcEid: view.getUint32(9), sender32, nonce: nonce.toString() }
  }
  return null
}

/** Decode an L2 PacketDelivered log, or null if it isn't one. */
export function parsePacketDelivered(log: LogLike): (PacketRef & { receiver: string }) | null {
  if (!log.topics.length || lc(log.topics[0]) !== lc(PACKET_DELIVERED_TOPIC)) return null
  try {
    const [origin, receiver] = AbiCoder.defaultAbiCoder().decode(['tuple(uint32,bytes32,uint64)', 'address'], log.data)
    return {
      srcEid: Number(origin[0]),
      sender32: lc(origin[1]),
      nonce: BigInt(origin[2]).toString(),
      receiver: lc(receiver),
    }
  } catch {
    return null
  }
}

/**
 * Mark the pending deposits whose packet was delivered to `ledger` in `logs`.
 * Returns how many were newly marked. Mutates `deposits`.
 */
export function markLanded(deposits: PendingDeposit[], logs: readonly LogLike[], ledger: string): number {
  let marked = 0
  for (const log of logs) {
    const d = parsePacketDelivered(log)
    if (!d || d.receiver !== lc(ledger)) continue
    for (const p of deposits) {
      if (p.landedBlock !== null) continue
      if (p.packet.srcEid === d.srcEid && p.packet.sender32 === d.sender32 && p.packet.nonce === d.nonce) {
        p.landedBlock = BigInt(log.blockNumber ?? 0).toString()
        p.landedLogIndex = Number(log.index ?? log.logIndex ?? 0)
        marked++
      }
    }
  }
  return marked
}

/** Landed deposits strictly before `before`, in chain order. */
export function dueBefore(deposits: readonly PendingDeposit[], before: Position): PendingDeposit[] {
  return deposits
    .filter(d => d.landedBlock !== null && isBefore({ blockNumber: BigInt(d.landedBlock), logIndex: d.landedLogIndex ?? 0 }, before))
    .sort((a, b) => {
      const pa = { blockNumber: BigInt(a.landedBlock!), logIndex: a.landedLogIndex ?? 0 }
      const pb = { blockNumber: BigInt(b.landedBlock!), logIndex: b.landedLogIndex ?? 0 }
      return isBefore(pa, pb) ? -1 : isBefore(pb, pa) ? 1 : 0
    })
}
