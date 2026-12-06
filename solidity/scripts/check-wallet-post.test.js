const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Interface, AbiCoder, keccak256 } = require('ethers')
const { checkWalletPost } = require('./check-wallet-post')
const abi = new Interface(['function processActionsERC1271(uint32,bytes,bytes[],bytes32[],uint256,uint256)'])
const [actions, route, ledger, owner] = [1, 2, 3, 4].map(n => '0x' + String(n).padStart(40, '0'))
const hash = '0x' + 'ab'.repeat(32)
const proof = '0x' + '42'.repeat(3309)
const packed = '0x0001000000000700000000000000000000000100000001000000026869'
const calldata = abi.encodeFunctionData('processActionsERC1271', [0, packed, [proof], [keccak256(proof)], 0, 0])
const input = { actions, owner, calldata }

function receiver({ reverse = actions, reject = false } = {}) {
  const calls = []
  async function rpc(method, params) {
    if (method === 'eth_getBlockByNumber') return { hash }
    assert.deepEqual(params[1], { blockHash: hash, requireCanonical: true })
    if (method === 'eth_getCode') return '0x60'
    assert.equal(method, 'eth_call')
    calls.push(params[0])
    const {to, data} = params[0]
    if (data === calldata) {
      assert.equal(to, route)
      if (reject) throw Error('wallet refused')
      return '0x'
    }
    const addresses = new Interface(['function erc1271Sibling()', 'function cawProfile()', 'function cawActions()', 'function ownerOf(uint256)'])
    const result = { erc1271Sibling: route, cawProfile: ledger, cawActions: reverse, ownerOf: owner }[addresses.getFunction(data.slice(0,10)).name]
    return AbiCoder.defaultAbiCoder().encode(['address'], [result])
  }
  return { rpc, calls }
}

test('simulates the exact signed bytes against the paired sibling at one block', async () => {
  const node = receiver()
  const result = await checkWalletPost(node.rpc,input)
  assert.equal(result.profileId,7)
  assert.equal(result.signatureBytes,3309)
  assert.deepEqual(node.calls.at(-1),{to:route,data:calldata})
})
test('rejects wrong engine, owner and reverted execution', async () => {
  await assert.rejects(checkWalletPost(receiver({reverse:ledger}).rpc,input), /another engine/)
  await assert.rejects(checkWalletPost(receiver().rpc,{...input,owner:actions}), /contract-owned/)
  await assert.rejects(checkWalletPost(receiver({reject:true}).rpc,input), /wallet refused/)
})
