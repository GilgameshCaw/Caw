const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { verifyPolicy } = require("../scripts/lz-dvn-config");

const addr = (n) => ethers.getAddress(ethers.toBeHex(n, 20));
const verifiers = [addr(1), addr(2), addr(3)];
const layout = "tuple(uint64,uint8,uint8,uint8,address[],address[])";
const abi = new ethers.Interface([
  "function getAppUlnConfig(address,uint32) view returns (" + layout + ")",
  "function getUlnConfig(address,uint32) view returns (" + layout + ")",
]);

function check(stored, effective) {
  const reader = {
    async call({ to, data }) {
      assert.equal(to, addr(5));
      const query = abi.parseTransaction({ data });
      assert.deepEqual([...query.args], [addr(4), 30184n]);
      return abi.encodeFunctionResult(query.name, [
        query.name === "getAppUlnConfig" ? stored : effective,
      ]);
    },
  };
  return verifyPolicy(ethers, reader, addr(4), addr(5), 30184, 12n, verifiers);
}

test("both stored and effective verifier policy must match", async () => {
  const stored = [12n, 255, 3, 2, [], verifiers];
  const effective = [12n, 0, 3, 2, [], verifiers];
  await check(stored, effective);
  for (const [index, wrong] of [
    [0, 11n], [1, 1], [2, 2], [3, 1], [4, [addr(6)]],
    [5, [addr(1), addr(2), addr(6)]],
  ]) {
    for (const side of [0, 1]) {
      const pair = [[...stored], [...effective]];
      pair[side][index] = wrong;
      await assert.rejects(check(...pair), /Verifier policy mismatch/);
    }
  }
  // A matching current default must never stand in for an explicit stored rule.
  await assert.rejects(check(effective, effective), /Verifier policy mismatch/);
});
