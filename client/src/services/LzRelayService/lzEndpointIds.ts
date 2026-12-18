// src/services/LzRelayService/lzEndpointIds.ts
//
// LayerZero endpoint IDs for the chains LzRelayService can run between.
//
// The relay used to hard-code SRC_EID = 40161 (Sepolia) and DST_EID = 40245
// (Base Sepolia) while taking l1ChainId / l2ChainId from its config. A node
// configured for Ethereum -> Base therefore matched no PacketSent at all and
// relayed nothing, with no error. The EIDs now follow the configured chain
// IDs (same values as abi/deployments.ts lzEids), and an explicit srcEid /
// dstEid in the service config wins for a chain this table does not know.

export const LZ_EID_BY_CHAIN_ID: Readonly<Record<number, number>> = {
  1: 30101,        // Ethereum
  8453: 30184,     // Base
  42161: 30110,    // Arbitrum One
  11155111: 40161, // Sepolia
  84532: 40245,    // Base Sepolia
  421614: 40231,   // Arbitrum Sepolia
}

export interface RelayEidInput {
  l1ChainId: number
  l2ChainId: number
  srcEid?: number
  dstEid?: number
}

export function resolveRelayEids(cfg: RelayEidInput): { srcEid: number; dstEid: number } {
  const srcEid = cfg.srcEid ?? LZ_EID_BY_CHAIN_ID[cfg.l1ChainId]
  const dstEid = cfg.dstEid ?? LZ_EID_BY_CHAIN_ID[cfg.l2ChainId]
  if (srcEid === undefined) {
    throw new Error(`[LzRelay] No LayerZero EID known for l1ChainId ${cfg.l1ChainId}; set srcEid in the service config`)
  }
  if (dstEid === undefined) {
    throw new Error(`[LzRelay] No LayerZero EID known for l2ChainId ${cfg.l2ChainId}; set dstEid in the service config`)
  }
  return { srcEid, dstEid }
}
