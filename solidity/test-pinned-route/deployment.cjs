const { ethers: e } = require("ethers"),
  { spawn } = require("node:child_process"),
  fs = require("node:fs"),
  assert = require("node:assert/strict");
const {
  configureLzDvns,
  DVNS_BY_CHAIN_MAINNET: D,
  LZ_LIBRARIES_MAINNET: L,
} = require("../scripts/lz-dvn-config");
const nodes = [],
  RPC = {},
  wallets = {},
  zero = e.ZeroAddress,
  amount = e.parseEther("1000");
const cfg = "tuple(uint64,uint8,uint8,uint8,address[],address[])";
const packetAbi = new e.Interface([
  "event PacketSent(bytes encodedPayload,bytes options,address sendLibrary)",
]);
function artifact(n) {
  return JSON.parse(
    fs.readFileSync(
      (process.env.FOUNDRY_OUT ||
        require("node:path").resolve(__dirname, "../foundry-out")) +
        "/" +
        (["LocalWorker", "FundedTest"].includes(n) ? "Funded.t" : n) +
        ".sol/" +
        n +
        ".json",
    ),
  );
}
async function mine(tx) {
  return (await tx).wait();
}
async function deploy(k, n, args = [], links = {}) {
  const a = artifact(n);
  let code = a.bytecode.object;
  for (const refs of Object.values(a.bytecode.linkReferences))
    for (const [name, locations] of Object.entries(refs))
      for (const loc of locations) {
        const i = 2 + 2 * loc.start;
        code =
          code.slice(0, i) +
          links[name].slice(2) +
          code.slice(i + 2 * loc.length);
      }
  const c = await new e.ContractFactory(a.abi, code, wallets[k]).deploy(
    ...args,
  );
  await c.waitForDeployment();
  return c;
}
async function start(k, port, url, block, expectedHash) {
  const proc = spawn(
    process.env.ANVIL_BIN || "anvil",
    [
      "--port",
      String(port),
      "--fork-chain-id",
      k === "mainnetL1" ? "1" : "8453",
      "--accounts",
      "3",
      "--host",
      "127.0.0.1",
      "--fork-url",
      url,
      "--fork-block-number",
      String(block),
      "--silent",
    ],
    { windowsHide: true },
  );
  nodes.push(proc);
  proc.stderr.on("data", (v) => process.stderr.write(v));
  const rpc = (RPC[k] = new e.JsonRpcProvider(
    "http://127.0.0.1:" + port,
    undefined,
    { cacheTimeout: -1, batchMaxCount: 1 },
  ));
  rpc.pollingInterval = 100;
  for (let i = 0; i < 120; i++) {
    try {
      const client = await rpc.send("web3_clientVersion", []);
      assert.match(client, /anvil/i);
      assert.equal(await rpc.getBlockNumber(), block);
      assert.equal((await rpc.getBlock(block)).hash, expectedHash);
      wallets[k] = await rpc.getSigner();
      return;
    } catch (err) {
      if (i === 119) throw err;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}
const epAbi = [
  "function owner() view returns(address)",
  "function blockedLibrary() view returns(address)",
  "function setDefaultSendLibrary(uint32,address)",
  "function setDefaultReceiveLibrary(uint32,address,uint256)",
  "function lzReceive((uint32,bytes32,uint64),address,bytes32,bytes,bytes) payable",
];
const libAbi = [
  "function owner() view returns(address)",
  "function setDefaultUlnConfigs(tuple(uint32 eid," + cfg + " config)[])",
  "function commitVerification(bytes,bytes32)",
];
async function admin(k, c) {
  const a = await c.owner();
  await RPC[k].send("anvil_impersonateAccount", [a]);
  await RPC[k].send("anvil_setBalance", [a, "0x56BC75E2D63100000"]);
  return c.connect(new e.JsonRpcSigner(RPC[k], a));
}
const workers = {};
async function defaults(k, eid) {
  for (const name of ["sendUln302", "receiveUln302"]) {
    const c = await admin(k, new e.Contract(L[k][name], libAbi, wallets[k]));
    await mine(
      c.setDefaultUlnConfigs([
        [eid, [42, 1, 0, 0, [await wallets[k].getAddress()], []]],
      ]),
    );
  }
  const ep = await admin(k, new e.Contract(L[k].endpoint, epAbi, wallets[k]));
  const blocked = await ep.blockedLibrary();
  await mine(ep.setDefaultSendLibrary(eid, blocked));
  await mine(ep.setDefaultReceiveLibrary(eid, blocked, 0));
}
async function deliver(receipt, k) {
  const l = receipt.logs.find(
    (x) => x.topics[0] === packetAbi.getEvent("PacketSent").topicHash,
  );
  const [data] = packetAbi.parseLog(l).args;
  const sl = (a, b) => e.dataSlice(data, a, b),
    header = sl(0, 81),
    hash = e.keccak256(sl(81));
  const lib = new e.Contract(L[k].receiveUln302, libAbi, wallets[k]);
  await mine(workers[k][0].attest(lib.target, header, hash));
  await assert.rejects(lib.commitVerification.staticCall(header, hash));
  await mine(workers[k][1].attest(lib.target, header, hash));
  await mine(lib.commitVerification(header, hash));
  const ep = new e.Contract(L[k].endpoint, epAbi, wallets[k]);
  await mine(
    ep.lzReceive(
      [BigInt(sl(9, 13)), sl(13, 45), BigInt(sl(1, 9))],
      sl(61, 81),
      sl(81, 113),
      sl(113),
      "0x",
    ),
  );
}
async function main() {
  const A = "mainnetL1",
    B = "mainnetL2";
  await Promise.all([
    start(A, 19465, process.env.ETHEREUM_ARCHIVE_RPC || "https://eth.drpc.org", 26521028, "0x10d34e9e0d48239100b656ed01a972fab1fda6e2c3c5a4cb4e3dd3eab87ac412"),
    start(B, 19466, process.env.BASE_ARCHIVE_RPC || "https://base-rpc.publicnode.com", 63831317, "0x9c6630641dcd83d31623c9547731b2499b5dcba52eb29949c68d4078f0f19cb7"),
  ]);
  const x = {};
  for (const k of [A, B]) {
    x[k] = await deploy(k, "PathwayExpander", [await wallets[k].getAddress()]);
    workers[k] = [];
    for (let i = 0; i < 3; i++) workers[k].push(await deploy(k, "LocalWorker"));
    D[k] = workers[k].map((w) => w.target.toLowerCase()).sort();
  }
  const operator = await RPC[A].getSigner(2);
  const operatorAddress = await operator.getAddress();
  const fee = e.parseEther(process.env.CAW_TEST_PAID === "1" ? "0.0015" : "0");
  const value = fee * 2n;
  const fixture = await deploy(A, "FreeNetwork", [fee, operatorAddress]);
  const token = new e.Contract(
    "0xf3b9569F82B18aEf890De263B84189bd33EBe452",
    [
      "function balanceOf(address) view returns(uint)",
      "function approve(address,uint) returns(bool)",
    ],
    wallets[A],
  );
  const burn = await deploy(A, "CawBuyAndBurn", [
    token.target,
    "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D",
  ]);
  const p = await deploy(A, "CawProfile", [
    token.target,
    zero,
    burn.target,
    fixture.target,
    L[A].endpoint,
    30101,
    zero,
    zero,
    x[A].target,
    fixture.target,
  ]);
  await mine(burn.setCawProfile(p.target));
  const parser = await deploy(B, "SessionMessageParser");
  const ledger = await deploy(
    B,
    "CawProfileLedger",
    [
      30101,
      L[B].endpoint,
      zero,
      p.target,
      await wallets[B].getAddress(),
      await wallets[B].getAddress(),
      false,
      x[B].target,
    ],
    { SessionMessageParser: parser.target },
  );
  await mine(x[A].addPeer(p.target, 30184, e.zeroPadValue(ledger.target, 32)));
  const state = {
    addresses: {
      CawProfile: p.target,
      CawProfileLedger_L2: ledger.target,
      PathwayExpander_L1: x[A].target,
      PathwayExpander_L2: x[B].target,
    },
  };
  const dep = {
    getChainKey: (s) => "mainnet" + s,
    initChain: async () => {},
    wallets,
  };
  const chains = { [A]: { lzEid: 30101 }, [B]: { lzEid: 30184 } };
  process.env.CAW_LZ_CONFIRMATIONS_30101 = "11";
  process.env.CAW_LZ_CONFIRMATIONS_30184 = "12";
  const configure = () =>
    configureLzDvns(state, dep, { env: "mainnet" }, chains, ["L2"]);
  // An invalid policy on the second chain must fail before either chain is changed.
  const deployerNonces = () =>
    Promise.all([wallets[A].getNonce(), wallets[B].getNonce()]);
  const beforeSetup = await deployerNonces();
  for (const invalid of [undefined, "0", "18446744073709551615"]) {
    if (invalid === undefined) delete process.env.CAW_LZ_CONFIRMATIONS_30184;
    else process.env.CAW_LZ_CONFIRMATIONS_30184 = invalid;
    await assert.rejects(configure(), /Set CAW_LZ_CONFIRMATIONS_30184/);
    assert.deepEqual(await deployerNonces(), beforeSetup);
  }
  console.log(
    "PASS missing, inherited and disabled confirmations rejected before writes",
  );
  process.env.CAW_LZ_CONFIRMATIONS_30184 = "12";
  await configure();
  await configure();
  process.env.CAW_LZ_CONFIRMATIONS_30184 = "13";
  await assert.rejects(configure(), /Verifier policy mismatch/);
  process.env.CAW_LZ_CONFIRMATIONS_30184 = "12";
  for (const k of [A, B]) {
    await mine(x[k].renounceOwnership());
    assert.equal(await x[k].owner(), zero);
    await defaults(k, k === A ? 30184 : 30101);
  }
  await configure();
  // A fork may carry deployed wallet code at Anvil's well-known test addresses.
  const holder = e.Wallet.createRandom().connect(RPC[A]);
  const address = holder.address;
  assert.equal(await RPC[A].getCode(address), "0x");
  await mine(wallets[A].sendTransaction({to: address, value: e.parseEther("1")}));
  await mine(fixture.mintProfile(p.target, address));
  assert.equal(await p.ownerOf(1), address);
  const router = new e.Contract(
    "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D",
    [
      "function swapExactETHForTokens(uint,address[],address,uint) payable returns(uint[])",
    ],
    wallets[A],
  );
  await mine(
    router.swapExactETHForTokens(
      amount,
      ["0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", token.target],
      await wallets[A].getAddress(),
      e.MaxUint256,
      { value: e.parseEther("0.1") },
    ),
  );
  await mine(token.approve(p.target, amount));
  await deliver(
    await mine(
      p.depositFor(1, 1, amount, 30184, 0, { value: e.parseEther("0.1") }),
    ),
    B,
  );
  assert.equal(await ledger.cawBalanceOf(1), amount);
  await mine(ledger.withdraw(1, amount));
  await deliver(
    await mine(
      ledger.setWithdrawable([1], [amount], 0, { value: e.parseEther("0.1") }),
    ),
    A,
  );
  assert.equal(await ledger.cawBalanceOf(1), 0n);
  assert.equal(await p.withdrawable(1), amount);
  const before = await token.balanceOf(address);
  await assert.rejects(p.withdraw.staticCall(1, 1, 0, 0, { value }), (error) =>
    error.data === p.interface.getError("NotOwner").selector
  );
  const profileEthBefore = await RPC[A].getBalance(p.target);
  const holderEthBefore = await RPC[A].getBalance(address);
  assert.equal(await p.accruedFees(operatorAddress), 0n);
  assert.equal(await p.accruedFees(burn.target), 0n);
  if (fee)
    await assert.rejects(
      p.connect(holder).withdraw.staticCall(1, 1, 0, 0, { value: fee }),
    );
  const surplus = process.env.CAW_TEST_OVERPAY === "1" ? e.parseEther("0.001") : 0n;
  const transaction = await p.connect(holder).withdraw(1, 1, 0, 0, { value: value + surplus });
  const claim = await mine(transaction);
  const spent = holderEthBefore - (await RPC[A].getBalance(address));
  assert.equal(spent, value + claim.fee);
  const refund = transaction.value - (spent - claim.fee);
  assert.equal(refund, surplus);
  console.log("PASS claim ETH supplied", e.formatEther(transaction.value), "refunded", e.formatEther(refund));
  assert.equal((await RPC[A].getBalance(p.target)) - profileEthBefore, value);
  assert.equal(await p.accruedFees(operatorAddress), fee);
  assert.equal(await p.accruedFees(burn.target), fee);
  if (fee) {
    const dead = await burn.DEAD();
    const beforeOperator = await token.balanceOf(operatorAddress);
    const beforeDead = await token.balanceOf(dead);
    const quoted = await burn.getExpectedCawOut(value);
    await mine(p.connect(operator).withdrawFees(quoted));
    const operatorCaw =
      (await token.balanceOf(operatorAddress)) - beforeOperator;
    const burnedCaw = (await token.balanceOf(dead)) - beforeDead;
    assert.equal(operatorCaw, quoted / 2n);
    assert.equal(burnedCaw, quoted - operatorCaw);
    assert.equal(await p.accruedFees(operatorAddress), 0n);
    assert.equal(await p.accruedFees(burn.target), 0n);
    assert.equal(await RPC[A].getBalance(p.target), profileEthBefore);
    console.log(
      "PASS holder ETH spent",
      e.formatEther(spent),
      "gas",
      e.formatEther(claim.fee),
      "credit ETH each",
      e.formatEther(fee),
      "operator CAW",
      e.formatEther(operatorCaw),
      "burn sink CAW",
      e.formatEther(burnedCaw),
    );
  }
  const after = await token.balanceOf(address);
  assert.equal(after - before, amount);
  await assert.rejects(p.connect(holder).withdraw.staticCall(1, 1, 0, 0, { value }), (error) =>
    error.data === p.interface.getError("NothingToWithdraw").selector
  );
  assert.equal(await p.withdrawable(1), 0n);
  assert.equal(await p.totalCaw(), 0n);
  assert.equal(await token.balanceOf(p.target), 0n);
  console.log(
    "PASS owner CAW before=" +
      e.formatEther(before) +
      " after=" +
      e.formatEther(after) +
      " delta=" +
      e.formatEther(after - before),
  );
}
main()
  .catch((err) => {
    console.error(err.shortMessage || String(err).slice(0, 1000));
    process.exitCode = 1;
  })
  .finally(() => {
    for (const p of nodes) p.kill();
    for (const r of Object.values(RPC)) r.destroy();
  });
