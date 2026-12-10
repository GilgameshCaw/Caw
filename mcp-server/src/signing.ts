import { privateKeyToAccount } from "viem/accounts"
import { bytesToHex } from "viem"
import SmlTxt from "smltxt"

export const MAX_COMPRESSED_TEXT_BYTES = 420

let _smlTxt: SmlTxt | undefined
function getSmlTxt(): SmlTxt {
  if (!_smlTxt) _smlTxt = SmlTxt.fromPkg()
  return _smlTxt
}

export function getCompressedTextByteLength(text: string): number {
  if (!text) return 0
  return getSmlTxt().compress(text).length
}

function compressText(text: string): `0x${string}` {
  if (!text) return "0x"
  const compressed = getSmlTxt().compress(text)
  if (compressed.length > MAX_COMPRESSED_TEXT_BYTES) {
    throw new Error(
      `Compressed post text exceeds ${MAX_COMPRESSED_TEXT_BYTES} byte limit (${compressed.length} bytes).`,
    )
  }
  return bytesToHex(compressed)
}

const ActionTypeMap = {
  caw: 0,
  like: 1,
  unlike: 2,
  recaw: 3,
  follow: 4,
  unfollow: 5,
} as const

type SocialAction = keyof typeof ActionTypeMap

const TYPES = {
  ActionData: [
    { name: "actionType", type: "uint8" },
    { name: "senderId", type: "uint32" },
    { name: "receiverId", type: "uint32" },
    { name: "receiverCawonce", type: "uint32" },
    { name: "networkId", type: "uint32" },
    { name: "cawonce", type: "uint32" },
    { name: "recipients", type: "uint32[]" },
    { name: "amounts", type: "uint64[]" },
    { name: "text", type: "bytes" },
  ],
} as const

export interface SignedAction {
  data: Record<string, unknown>
  domain: Record<string, unknown>
  types: Record<string, readonly { name: string; type: string }[]>
  signature: `0x${string}`
}

export async function signAction(opts: {
  sessionKey: `0x${string}`
  chainId: number
  verifyingContract: `0x${string}`
  senderId: number
  networkId: number
  cawonce: number
  actionType: SocialAction
  receiverId?: number
  receiverCawonce?: number
  text?: string
  tip?: bigint
}): Promise<SignedAction> {
  const domain = {
    name: "Caw Protocol",
    version: "1",
    chainId: opts.chainId,
    verifyingContract: opts.verifyingContract,
  }

  if (opts.tip !== undefined && (opts.tip < 0n || opts.tip > (1n << 64n) - 1n)) {
    throw new Error("Tip amount must be a non-negative uint64.")
  }
  const amounts: bigint[] = opts.tip !== undefined ? [opts.tip] : []
  const message = {
    actionType: ActionTypeMap[opts.actionType],
    senderId: opts.senderId,
    receiverId: opts.receiverId ?? 0,
    receiverCawonce: opts.receiverCawonce ?? 0,
    networkId: opts.networkId,
    cawonce: opts.cawonce,
    recipients: [] as number[],
    amounts,
    text: compressText(opts.text ?? ""),
  }

  const account = privateKeyToAccount(opts.sessionKey)
  const signature = await account.signTypedData({
    domain,
    types: TYPES,
    primaryType: "ActionData",
    message,
  })

  const apiMessage = { ...message, amounts: message.amounts.map(String) }
  return { data: apiMessage, domain, types: TYPES, signature }
}
