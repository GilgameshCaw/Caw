// Read-only preflight for one signed post on a selected action deployment.
const fs = require('node:fs')
const { JsonRpcProvider, Interface, getAddress, getBytes, keccak256 } = require('ethers')

const engine = new Interface(['function erc1271Sibling() view returns (address)', 'function cawProfile() view returns (address)'])
const sibling = new Interface(['function cawActions() view returns (address)', 'function processActionsERC1271(uint32,bytes,bytes[],bytes32[],uint256,uint256) payable'])
const profile = new Interface(['function ownerOf(uint256) view returns (address)'])

async function checkWalletPost(rpc, { actions, owner, calldata }) {
  const target = getAddress(actions)
  const wallet = getAddress(owner)
  const [validator, packed, sigs, commitments, fee, tokenFee] = sibling.decodeFunctionData('processActionsERC1271', calldata)
  const body = Buffer.from(getBytes(packed))
  if (body.length < 27 || body.readUInt16BE() !== 1 || body[2] !== 0 ||
      sigs.length !== 1 || commitments.length !== 1 || keccak256(sigs[0]) !== commitments[0] ||
      fee !== 0n || tokenFee !== 0n) throw Error('Expected one signed POST with zero withdrawal fees.')
  const profileId = body.readUInt32BE(3)
  const head = await rpc('eth_getBlockByNumber', ['latest', false])
  const block = { blockHash: head.hash, requireCanonical: true }
  const call = (to, data) => rpc('eth_call', [{ to, data }, block])
  async function addressAt(to, abi, method, args = []) {
    const raw = await call(to, abi.encodeFunctionData(method, args))
    return abi.decodeFunctionResult(method, raw)[0]
  }
  const route = await addressAt(target, engine, 'erc1271Sibling')
  if (await addressAt(route, sibling, 'cawActions') !== target) throw Error('Sibling points to another engine.')
  const ledger = await addressAt(target, engine, 'cawProfile')
  if (await addressAt(ledger, profile, 'ownerOf', [profileId]) !== wallet ||
      await rpc('eth_getCode', [wallet, block]) === '0x') throw Error('Expected a contract-owned profile.')
  await call(route, calldata)
  return { block: head.hash, actions: target, sibling: route, owner: wallet, profileId,
    validatorId: Number(validator), signatureBytes: getBytes(sigs[0]).length, simulation: 'accepted' }
}

if (require.main === module) {
  const [endpoint, file] = process.argv.slice(2)
  const url = new URL(endpoint)
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))
    throw Error('Use your own loopback RPC. The input contains a usable signed post.')
  const provider = new JsonRpcProvider(endpoint)
  checkWalletPost(provider.send.bind(provider), JSON.parse(fs.readFileSync(file, 'utf8')))
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(() => { console.error('Preflight failed. Check the deployment, signature, current profile and RPC support for block-hash reads.'); process.exitCode = 1 })
    .finally(() => provider.destroy())
}
module.exports = { checkWalletPost }
