'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const {
  MAINNET_CAW_WETH_PAIR,
  resolveCawWethPair,
  CONTRACTS,
  LINKING_STEPS,
  FatalDeployError,
} = require('../scripts/deploy');

function withEnv(key, value, fn) {
  const prev = process.env[key];
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    if (prev === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = prev;
    }
  }
}

test('DEP-01: mainnet resolves canonical CAW_WETH_PAIR when env var is unset', () => {
  withEnv('CAW_WETH_PAIR', undefined, () => {
    const state = { addresses: { MintableCaw: '0xf3b9569F82B18aEf890De263B84189bd33EBe452' } };
    assert.equal(resolveCawWethPair(state, 'mainnet'), MAINNET_CAW_WETH_PAIR);
    assert.equal(CONTRACTS.CawL1PriceReader.condition(state, null, 'mainnet'), true);
    const args = CONTRACTS.CawL1PriceReader.constructorArgs(state, 'mainnetL1', 'mainnet');
    assert.equal(args[0], MAINNET_CAW_WETH_PAIR);
    assert.equal(args[1], state.addresses.MintableCaw);
  });
});

test('DEP-01: dev and testnet skip CawL1PriceReader when CAW_WETH_PAIR is unset', () => {
  withEnv('CAW_WETH_PAIR', undefined, () => {
    const state = { addresses: {} };
    assert.equal(resolveCawWethPair(state, 'dev'), null);
    assert.equal(resolveCawWethPair(state, 'testnet'), null);
    assert.equal(CONTRACTS.CawL1PriceReader.condition(state, null, 'dev'), false);
    assert.equal(CONTRACTS.CawL1PriceReader.condition(state, null, 'testnet'), false);
  });
});

test('DEP-01: explicit zero address or invalid CAW_WETH_PAIR throws FatalDeployError', () => {
  for (const bad of [ethers.ZeroAddress, 'not-an-address', '0x1234']) {
    withEnv('CAW_WETH_PAIR', bad, () => {
      assert.throws(
        () => resolveCawWethPair({}, 'mainnet'),
        (err) => err instanceof FatalDeployError
      );
      assert.throws(
        () => resolveCawWethPair({}, 'testnet'),
        (err) => err instanceof FatalDeployError
      );
    });
  }
});

test('DEP-01: Phase 7 priceReader assertion rejects zero/missing/mismatched addresses and passes on match', async () => {
  const step = LINKING_STEPS.find((s) => s.name.includes('CawProfile.priceReader'));
  assert.ok(step, 'Phase 7 priceReader assertion step must exist');
  assert.equal(step.phase, 7);

  const readerAddr = '0x1111111111111111111111111111111111111111';
  const wrongAddr = '0x2222222222222222222222222222222222222222';
  const profileAddr = '0x3333333333333333333333333333333333333333';

  // Mainnet with missing CawL1PriceReader in state
  assert.equal(step.condition({ addresses: { CawProfile: profileAddr } }, null, 'mainnet'), true);
  await assert.rejects(
    () =>
      step.custom(
        { addresses: { CawProfile: profileAddr } },
        { env: 'mainnet', getContract: () => ({ priceReader: async () => ethers.ZeroAddress }) },
        { env: 'mainnet' }
      ),
    (err) => err instanceof FatalDeployError
  );

  // CawProfile.priceReader() == ZeroAddress on mainnet
  await assert.rejects(
    () =>
      step.custom(
        { addresses: { CawProfile: profileAddr, CawL1PriceReader: readerAddr } },
        { env: 'mainnet', getContract: () => ({ priceReader: async () => ethers.ZeroAddress }) },
        { env: 'mainnet' }
      ),
    (err) => err instanceof FatalDeployError
  );

  // CawProfile.priceReader() != state.addresses.CawL1PriceReader
  await assert.rejects(
    () =>
      step.custom(
        { addresses: { CawProfile: profileAddr, CawL1PriceReader: readerAddr } },
        { env: 'mainnet', getContract: () => ({ priceReader: async () => wrongAddr }) },
        { env: 'mainnet' }
      ),
    (err) => err instanceof FatalDeployError
  );

  // Exact match passes
  await step.custom(
    { addresses: { CawProfile: profileAddr, CawL1PriceReader: readerAddr } },
    { env: 'mainnet', getContract: () => ({ priceReader: async () => readerAddr }) },
    { env: 'mainnet' }
  );
});

test('DEP-01: CawProfile.constructorArgs throws FatalDeployError on mainnet when CawL1PriceReader is missing', () => {
  const baseState = {
    addresses: {
      MintableCaw: '0xf3b9569F82B18aEf890De263B84189bd33EBe452',
      CawProfileURI: '0x1111111111111111111111111111111111111111',
      CawBuyAndBurn: '0x2222222222222222222222222222222222222222',
      CawNetworkManager: '0x3333333333333333333333333333333333333333',
      CawProfileLedger_L1: '0x4444444444444444444444444444444444444444',
      PathwayExpander_L1: '0x5555555555555555555555555555555555555555',
    },
    predictedAddresses: {
      CawProfileMinter: '0x6666666666666666666666666666666666666666',
    },
  };

  assert.throws(
    () => CONTRACTS.CawProfile.constructorArgs(baseState, 'mainnetL1', 'mainnet'),
    (err) => err instanceof FatalDeployError
  );

  assert.throws(
    () =>
      CONTRACTS.CawProfile.constructorArgs(
        { ...baseState, addresses: { ...baseState.addresses, CawL1PriceReader: ethers.ZeroAddress } },
        'mainnetL1',
        'mainnet'
      ),
    (err) => err instanceof FatalDeployError
  );

  // Non-mainnet still allows missing priceReader (ZeroAddress)
  const devArgs = CONTRACTS.CawProfile.constructorArgs(baseState, 'devL1', 'dev');
  assert.equal(devArgs[6], ethers.ZeroAddress);
});

test('DEP-01: Phase 8 @cawai seed stays disabled on mainnet unless CAW_WETH_PAIR is explicitly set', () => {
  const step = LINKING_STEPS.find((s) => s.name.includes('Seed @cawai profile'));
  assert.ok(step, 'Phase 8 @cawai seed step must exist');
  const state = { addresses: { CawProfileMinter: '0x4444444444444444444444444444444444444444' } };

  withEnv('CAW_WETH_PAIR', undefined, () => {
    assert.equal(step.condition(state, null, 'mainnet'), false);
  });
  withEnv('CAW_WETH_PAIR', MAINNET_CAW_WETH_PAIR, () => {
    assert.equal(step.condition(state, null, 'mainnet'), true);
  });
});

test('DEP-02: CawProfileQuoter and CawProfileMarketplace depend on CawProfileMinter and topological sort places Minter immediately after Profile', () => {
  assert.ok(
    CONTRACTS.CawProfileQuoter.dependencies.includes('CawProfileMinter'),
    'CawProfileQuoter.dependencies must include CawProfileMinter'
  );
  assert.ok(
    CONTRACTS.CawProfileMarketplace.dependencies.includes('CawProfileMinter'),
    'CawProfileMarketplace.dependencies must include CawProfileMinter'
  );

  // Topological sort of L1 phase-2 contracts when Quoter and Marketplace are visited before Minter
  const l1Phase2 = Object.entries(CONTRACTS)
    .filter(([, cfg]) => cfg.chain === 'L1' && cfg.phase === 2)
    .map(([name]) => name);

  // Adversarial input order: put CawProfileQuoter and CawProfileMarketplace before CawProfileMinter
  const adversarial = [
    'CawProfileQuoter',
    'CawProfileMarketplace',
    ...l1Phase2.filter(
      (k) => k !== 'CawProfileQuoter' && k !== 'CawProfileMarketplace' && k !== 'CawProfileMinter'
    ),
    'CawProfileMinter',
  ];

  const l1Phase2Set = new Set(l1Phase2);
  const visited = new Set();
  const order = [];
  function visit(name) {
    if (visited.has(name)) return;
    visited.add(name);
    for (const dep of CONTRACTS[name].dependencies || []) {
      if (l1Phase2Set.has(dep)) visit(dep);
    }
    order.push(name);
  }
  for (const name of adversarial) visit(name);

  const profileIdx = order.indexOf('CawProfile');
  const minterIdx = order.indexOf('CawProfileMinter');
  const quoterIdx = order.indexOf('CawProfileQuoter');
  const marketplaceIdx = order.indexOf('CawProfileMarketplace');

  assert.ok(profileIdx >= 0 && minterIdx >= 0 && quoterIdx >= 0 && marketplaceIdx >= 0);
  assert.equal(minterIdx, profileIdx + 1, 'CawProfileMinter must land immediately after CawProfile');
  assert.ok(quoterIdx > minterIdx, 'CawProfileQuoter must come after CawProfileMinter');
  assert.ok(marketplaceIdx > minterIdx, 'CawProfileMarketplace must come after CawProfileMinter');
});

test('DEP-02: Phase 7 minter assertion rejects mismatch and passes on match', async () => {
  const step = LINKING_STEPS.find((s) => s.name.includes('CawProfile.minter'));
  assert.ok(step, 'Phase 7 minter assertion step must exist');
  assert.equal(step.phase, 7);

  const profileAddr = '0x3333333333333333333333333333333333333333';
  const minterAddr = '0x4444444444444444444444444444444444444444';
  const wrongAddr = '0x5555555555555555555555555555555555555555';

  await assert.rejects(
    () =>
      step.custom(
        { addresses: { CawProfile: profileAddr, CawProfileMinter: minterAddr } },
        { getContract: () => ({ minter: async () => wrongAddr }) }
      ),
    (err) => err instanceof FatalDeployError
  );

  await step.custom(
    { addresses: { CawProfile: profileAddr, CawProfileMinter: minterAddr } },
    { getContract: () => ({ minter: async () => minterAddr }) }
  );
});
