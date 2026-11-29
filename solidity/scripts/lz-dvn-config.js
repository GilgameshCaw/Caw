/**
 * LayerZero V2 DVN configuration for CAW mainnet pathways.
 *
 * We use a 2-of-3 OPTIONAL DVN set on every cross-chain pathway:
 *   - Canary           (LZ-built, used as the client-diverse anchor today)
 *   - LayerZero Labs   (LZ-built)
 *   - Horizen          (LZ-built)
 *
 * WHY OPTIONAL 2-OF-3 INSTEAD OF REQUIRED 3-OF-3:
 *
 *   Required DVNs form a unanimity gate: if ANY required DVN goes offline or
 *   withholds signatures, every message on that pathway stalls permanently.
 *   A 3-of-3 required set gives each individual DVN an unconditional veto
 *   over the protocol — too much power for a set that is still largely
 *   LZ-operated.
 *
 *   Optional DVNs with a threshold of 2 mean: any 2 of the 3 must sign.
 *   A single DVN going offline (or going rogue) cannot halt the chain — the
 *   remaining two still carry messages through. Two would need to collude
 *   to forge, vs. one under the required model.
 *
 * ESCALATION PATH (on-chain, additions-only):
 *
 *   PathwayExpander.addDvnToPathway (commit 5052e454) lets the owner ADD a
 *   single optional DVN at a time along a fixed schedule:
 *     step 0 → 1: optional 3 → 4, threshold 2 → 3
 *     step 1 → 2: optional 4 → 5, threshold stays 3
 *     step 2+   : LOCKED
 *   At every step the honest-DVN majority is preserved. The plan is to
 *   escalate to 3-of-4 then 3-of-5 as client-diverse DVNs (not LZ-built)
 *   come online — per Dane at LZ, that is a couple of months out from
 *   the initial mainnet deploy. This script handles initial ULN
 *   configuration plus explicit send/receive message-library pinning;
 *   escalation is a separate operator action that runs addDvnToPathway directly.
 *
 * DVN DIVERSITY NOTE:
 *
 *   The starting 3 (Canary, LZ Labs, Horizen) are operator-diverse (separate
 *   organizations) but all three are LZ-build projects, so they're not yet
 *   client-diverse. Canary is the most independent in practice. True
 *   client-diverse DVNs (independent codebases) will be added in the first
 *   escalation step. This asymmetry is documented so future reviewers know
 *   why 3-of-5 is the eventual target, not the start.
 *
 * TESTNET IS INTENTIONALLY NOT COVERED: not every DVN operates on every
 * LZ testnet, and the security value on testnet is minimal. Testnet
 * stays on LayerZero's default ULN config.
 *
 * DVN MISMATCH PROTECTION: LZ's docs call out that if a sender sets
 * `optionalDVNs: [A]` and the receiver sets `optionalDVNs: [A, B]`, every
 * message is blocked because DVN B was never paid to sign on the send
 * side. We avoid this by configuring SEND and RECEIVE sides of each
 * pathway with the SAME provider set (the 3 above), sourced from the
 * same DVNS table keyed by chain. Symmetric by construction.
 *
 * DVN addresses verified against LayerZero's public deployments page
 * (https://docs.layerzero.network/v2/deployments/dvn-addresses) on 2026-06-06.
 * Review the chain-specific addresses below before deployment.
 */

// DVN addresses per mainnet chain, provided in ASCENDING order by address
// (UlnConfig requires this — unordered arrays revert).
//
// To add a new L2 (e.g. mainnetL2c for Optimism): append the chain to
// L2_CHAIN_KEYS in deploy.js, add a CHAINS entry, and add an entry here
// + in LZ_LIBRARIES_MAINNET below. The PATHWAYS list regenerates from
// L2_CHAIN_KEYS so no code changes needed in this file.
// Addresses pulled from the LZ metadata API
//   https://metadata.layerzero-api.com/v1/metadata/dvns
// on 2026-06-07. Each entry is the canonical, NON-deprecated,
// NON-lzReadCompatible V2 deployment for that (chain, provider) — the
// "regular" DVN that signs ordinary OApp send/receive messages. The
// lzRead sibling deployments for the same provider/chain DO NOT sign
// regular messages and would silently stall every cross-chain tx if
// configured here.
//
// Pre-existing pitfall: the Base mainnet LZ Labs address that lived in
// this file before 2026-06-07 was the lzRead variant
// (0xb1473ac9f58fb27597a21710da9d1071841e8163, lzReadCompatible: true).
// It has been replaced with 0x9e059a54... — the regular Base DVN.
// Verify ALL nine addresses against the metadata endpoint before signing.
//
// .sort() at array construction enforces the lowercase-ascending ordering
// LZ's UlnConfig requires.
const DVNS_BY_CHAIN_MAINNET = {
  // Ethereum mainnet (lzEid 30101)
  mainnetL1: [
    '0xa4fe5a5b9a846458a70cd0748228aed3bf65c2cd', // Canary           (id: canary)
    '0x589dedbd617e0cbcb916a9223f4d1300c294236b', // LayerZero Labs   (id: layerzero-labs)
    '0x380275805876ff19055ea900cdb2b46a94ecf20d', // Horizen          (id: horizen-labs)
  ].sort(),
  // Base mainnet (lzEid 30184)
  mainnetL2: [
    '0x554833698ae0fb22ecc90b01222903fd62ca4b47', // Canary           (id: canary)
    '0x9e059a54699a285714207b43b055483e78faac25', // LayerZero Labs   (id: layerzero-labs)
    '0xa7b5189bca84cd304d8553977c7c614329750d99', // Horizen          (id: horizen-labs)
  ].sort(),
  // Arbitrum mainnet (lzEid 30110)
  mainnetL2b: [
    '0xf2e380c90e6c09721297526dbc74f870e114dfcb', // Canary           (id: canary)
    '0x2f55c492897526677c5b68fb199ea31e2c126416', // LayerZero Labs   (id: layerzero-labs)
    '0x19670df5e16bea2ba9b9e68b48c054c5baea06b8', // Horizen          (id: horizen-labs)
  ].sort(),
};

// LayerZero V2 send/receive library addresses per chain. Also from the
// metadata API. Same endpoint address across all three mainnets.
const LZ_LIBRARIES_MAINNET = {
  mainnetL1: {
    endpoint:     '0x1a44076050125825900e736c501f859c50fE728c',
    sendUln302:   '0xbB2Ea70C9E858123480642Cf96acbcCE1372dCe1',
    receiveUln302:'0xc02Ab410f0734EFa3F14628780e6e695156024C2',
  },
  mainnetL2: {
    endpoint:     '0x1a44076050125825900e736c501f859c50fE728c',
    sendUln302:   '0xB5320B0B3a13cC860893E2Bd79FCd7e13484Dda2',
    receiveUln302:'0xc70AB6f32772f59fBfc23889Caf4Ba3376C84bAf',
  },
  mainnetL2b: {
    endpoint:     '0x1a44076050125825900e736c501f859c50fE728c',
    sendUln302:   '0x975bcD720be66659e3EB3C0e4F1866a3020E493A',
    receiveUln302:'0x7B9E184e07a6EE1aC23eAe0fe8D6Be2f663f05e6',
  },
};

// PathwayExpander is the delegate for the deployment writes.
const PATHWAY_EXPANDER_ABI = [
  'function configureNewPathway(address oapp, address endpointAddr, address lib, uint32 eid, bytes calldata ulnConfig) external',
  'function isPathwayConfigured(address oapp, address lib, uint32 eid) external view returns (bool)',
  'function pinSendLibrary(address oapp, address endpointAddr, uint32 eid, address lib) external',
  'function pinReceiveLibrary(address oapp, address endpointAddr, uint32 eid, address lib) external',
];

const ULN_CONFIG_TUPLE = 'tuple(uint64 confirmations,uint8 requiredDVNCount,uint8 optionalDVNCount,uint8 optionalDVNThreshold,address[] requiredDVNs,address[] optionalDVNs)';
const ULN_ABI = [
  'function getAppUlnConfig(address,uint32) view returns (' + ULN_CONFIG_TUPLE + ')',
  'function getUlnConfig(address,uint32) view returns (' + ULN_CONFIG_TUPLE + ')',
];

// Each direction uses the source chain's reviewed count on BOTH ends.
// Neither 0 (inherit) nor uint64.max (disable confirmations) is acceptable.
function sourceConfirmations(eid) {
  const key = 'CAW_LZ_CONFIRMATIONS_' + eid;
  const value = process.env[key] || '';
  if (!/^[1-9][0-9]{0,19}$/.test(value) || BigInt(value) >= (1n << 64n) - 1n) {
    throw new Error('Set ' + key + ' to the reviewed positive source confirmation count');
  }
  return BigInt(value);
}

function policyBytes(ethers, confirmations, dvns) {
  return ethers.AbiCoder.defaultAbiCoder().encode([ULN_CONFIG_TUPLE], [
    [confirmations, 255, 3, 2, [], dvns],
  ]);
}

async function verifyPolicy(ethers, provider, app, lib, eid, confirmations, dvns) {
  const uln = new ethers.Contract(lib, ULN_ABI, provider);
  const [stored, effective] = await Promise.all([
    uln.getAppUlnConfig(app, eid), uln.getUlnConfig(app, eid),
  ]);
  // Stored NIL (255) resolves to an effective empty required set (0).
  for (const [actual, requiredCount] of [[stored, 255n], [effective, 0n]]) {
    if (actual.confirmations !== confirmations || actual.requiredDVNCount !== requiredCount ||
        actual.requiredDVNs.length !== 0 || actual.optionalDVNCount !== 3n ||
        actual.optionalDVNThreshold !== 2n || actual.optionalDVNs.length !== dvns.length ||
        !actual.optionalDVNs.every((address, i) => address.toLowerCase() === dvns[i].toLowerCase())) {
      throw new Error('Verifier policy mismatch for ' + app + ' on library ' + lib + ', peer ' + eid);
    }
  }
}

/**
 * Build the full PATHWAYS list from the active L2 chain set. Each pathway
 * produces two setConfig txs: send on source, receive on destination.
 *
 * Includes:
 *   * Profile L1 ↔ each L2 (CawProfile setL2Peer'd to that chain).
 *   * Fraud-proof mesh: every CawChallengeRelay_<L> ↔ every other
 *     CawActionsArchive_<L'>. N×(N-1) directed pairs.
 *
 * Format: { oapp: string (state.addresses key), srcChain, destChain }
 * srcChain/destChain are the chain *abstract* names (L1/L2/L2b/...); the
 * deployer resolves them to concrete keys (mainnetL1 etc) at runtime.
 */
function buildPathways(l2ChainKeys) {
  const pathways = [];
  for (const L of l2ChainKeys) {
    // Profile: L1 CawProfile ↔ this L2's CawProfileLedger_<L>
    pathways.push({ oapp: 'CawProfile',         srcChain: 'L1', destChain: L  });
    pathways.push({ oapp: `CawProfileLedger_${L}`,  srcChain: L,    destChain: 'L1' });
  }
  // Fraud-proof mesh: relay on L → archive on L' for every L != L'.
  for (const L of l2ChainKeys) {
    for (const Lp of l2ChainKeys) {
      if (Lp === L) continue;
      pathways.push({ oapp: `CawChallengeRelay_${L}`,    srcChain: L,  destChain: Lp });
      pathways.push({ oapp: `CawActionsArchive_${Lp}`,   srcChain: Lp, destChain: L  });
    }
  }
  return pathways;
}

/**
 * Runs the full DVN config + message-library-pin reconciliation.
 * For each SEND/RECEIVE side:
 *  1. If PathwayExpander already recorded the pathway, re-check its explicit pin.
 *  2. Otherwise route the desired ULN config through configureNewPathway.
 *  3. Explicitly pin the corresponding ULN302 message library.
 *
 * Safe to re-run: configured pathways are not rewritten, and the pin helpers
 * are idempotent when the expected explicit library is already selected.
 *
 * @param state - deployer.state
 * @param deployer - Deployer instance (provides getContract, initChain, etc.)
 * @param chainConfig - { env, ... }
 */
async function configureLzDvns(state, deployer, chainConfig, chainsMap, l2ChainKeys) {
  const ethers = require('ethers');
  const env = chainConfig.env;

  if (env !== 'mainnet') {
    console.log(`  DVN config is mainnet-only (env=${env}), skipping.`);
    return;
  }

  const pathways = buildPathways(l2ChainKeys);
  console.log(`\n  Reconciling DVN config across ${pathways.length} pathway(s)…`);
  console.log(`  Optional DVNs: Canary + LayerZero Labs + Horizen (2-of-3 threshold).`);

  const confirmations = new Map();
  for (const { srcChain } of pathways) {
    const eid = getChainEid(chainsMap, deployer, srcChain);
    confirmations.set(eid, sourceConfirmations(eid));
  }
  let applied = 0;
  let skipped = 0;

  for (const pathway of pathways) {
    const srcChainKey = deployer.getChainKey(pathway.srcChain);
    const destChainKey = deployer.getChainKey(pathway.destChain);
    const oappAddress = state.addresses[pathway.oapp];

    if (!oappAddress) {
      throw new Error(`Missing deployed route contract: ${pathway.oapp}`);
    }

    const destEid = getChainEid(chainsMap, deployer, pathway.destChain);
    const srcEid  = getChainEid(chainsMap, deployer, pathway.srcChain);

    // --- SEND side on source chain ---
    {
      const result = await reconcileOneSide({
        ethers,
        deployer,
        chainKey: srcChainKey,
        oappAddress,
        confirmations: confirmations.get(srcEid),
        libraryKind: 'sendUln302',
        peerEid: destEid,
        label: `SEND ${pathway.oapp} (${srcChainKey} → ${destChainKey})`,
        state,
        l2ChainAbstract: pathway.srcChain,
      });
      if (result === 'applied') applied++;
      else if (result === 'skipped') skipped++;
    }

    // --- RECEIVE side on destination chain ---
    // The destination OApp is on destChain; find its state.addresses key
    // by convention. For the Profile pathways, the destination contract
    // key is deterministic:
    const destOappKey = destOappKeyFor(pathway);
    const destOappAddress = state.addresses[destOappKey];
    if (!destOappAddress) {
      throw new Error(`Missing deployed route contract: ${destOappKey}`);
    }

    {
      const result = await reconcileOneSide({
        ethers,
        deployer,
        chainKey: destChainKey,
        oappAddress: destOappAddress,
        confirmations: confirmations.get(srcEid),
        libraryKind: 'receiveUln302',
        peerEid: srcEid,
        label: `RECV ${destOappKey} (${srcChainKey} → ${destChainKey})`,
        state,
        l2ChainAbstract: pathway.destChain,
      });
      if (result === 'applied') applied++;
      else if (result === 'skipped') skipped++;
    }
  }

  console.log(`\n  DVN config summary: ${applied} applied, ${skipped} resumed/pin-checked, ${pathways.length * 2 - applied - skipped} skipped (missing contracts)`);
}

/**
 * Look up the OApp key for the destination end of a pathway. Derived from
 * the source contract's role:
 *   * CawProfile (on L1) ↔ CawProfileLedger_<destChain>
 *   * CawChallengeRelay_<src> ↔ CawActionsArchive_<dest>
 */
function destOappKeyFor(pathway) {
  // Profile L1 → L2: dest is the chain's CawProfileLedger_<destChain>.
  if (pathway.oapp === 'CawProfile') return `CawProfileLedger_${pathway.destChain}`;
  // Profile L2 → L1: dest is L1's CawProfile.
  if (pathway.oapp.startsWith('CawProfileLedger_')) return 'CawProfile';
  // Fraud-proof relay → archive: dest is the destChain's CawActionsArchive.
  if (pathway.oapp.startsWith('CawChallengeRelay_')) return `CawActionsArchive_${pathway.destChain}`;
  // Fraud-proof archive ← relay: dest is the destChain's CawChallengeRelay.
  if (pathway.oapp.startsWith('CawActionsArchive_')) return `CawChallengeRelay_${pathway.destChain}`;
  throw new Error(`No destination mapping for pathway ${pathway.oapp}`);
}

/**
 * Get the LZ eid for a chain abstract name in current env. Accepts the
 * CHAINS map as a parameter since it's a module-level const in deploy.js
 * and not exposed via the deployer instance.
 */
function getChainEid(chainsMap, deployer, abstractChain) {
  const chainKey = deployer.getChainKey(abstractChain);
  const cfg = chainsMap[chainKey];
  if (!cfg) throw new Error(`No CHAINS entry for ${chainKey}`);
  return cfg.lzEid;
}

/**
 * Reconcile SEND or RECEIVE side for one pathway on one chain.
 *
 * Calls endpoint.getConfig (read-only) when PathwayExpander lacks its local
 * pathway guard, then routes the desired config through
 * PathwayExpander.configureNewPathway instead of calling endpoint.setConfig directly. PathwayExpander is the
 * registered LZ delegate for all CAW OApps, so only it can call setConfig on
 * their behalf. The deployer EOA is never the delegate after this change.
 *
 * Idempotency: PathwayExpander.isPathwayConfigured is checked first. If the
 * expander has already applied a config for this (oapp, lib, eid) triple,
 * the ULN config is not rewritten, but the corresponding explicit message
 * library pin is still checked through the expander's idempotent pin method.
 */
async function pinConfiguredLibrary({
  expander,
  oappAddress,
  endpointAddr,
  libraryKind,
  peerEid,
  libAddress,
  label,
}) {
  let tx;

  if (libraryKind === 'sendUln302') {
    console.log(`     ${label}: pinning send library...`);
    tx = await expander.pinSendLibrary(
      oappAddress,
      endpointAddr,
      peerEid,
      libAddress
    );
  } else if (libraryKind === 'receiveUln302') {
    console.log(`     ${label}: pinning receive library...`);
    tx = await expander.pinReceiveLibrary(
      oappAddress,
      endpointAddr,
      peerEid,
      libAddress
    );
  } else {
    throw new Error(
      `Unsupported LayerZero library kind: ${libraryKind}`
    );
  }

  console.log(`       pin tx=${tx.hash}`);
  const receipt = await tx.wait();
  console.log(`       pin confirmed in block ${receipt.blockNumber}`);
}

async function reconcileOneSide({ ethers, deployer, chainKey, oappAddress, libraryKind, peerEid, label, state, l2ChainAbstract, confirmations }) {
  const libs = LZ_LIBRARIES_MAINNET[chainKey];
  if (!libs) {
    throw new Error(`Missing LayerZero library configuration for ${chainKey}: ${label}`);
  }
  const libAddress = libs[libraryKind];

  await deployer.initChain(chainKey);
  const wallet = deployer.wallets[chainKey];
  if (!wallet) throw new Error(`No wallet initialized for ${chainKey}`);

  // Resolve PathwayExpander address for this chain.
  // Convention: the per-chain expander key is PathwayExpander_<abstractChain>
  // where abstractChain is the abstract name used in CONTRACTS (L1/L2/L2b…).
  const expanderKey = `PathwayExpander_${l2ChainAbstract}`;
  const expanderAddress = state.addresses[expanderKey];
  if (!expanderAddress) {
    throw new Error(`Missing ${expanderKey} for ${label}`);
  }
  const expander = new ethers.Contract(expanderAddress, PATHWAY_EXPANDER_ABI, wallet);

  // Check whether expander already applied this config (additions-only guard).
  const alreadyConfigured = await expander.isPathwayConfigured(oappAddress, libAddress, peerEid);
  const dvns = DVNS_BY_CHAIN_MAINNET[chainKey];
  if (!alreadyConfigured) {
    const config = policyBytes(ethers, confirmations, dvns);
    const tx = await expander.configureNewPathway(oappAddress, libs.endpoint, libAddress, peerEid, config);
    await tx.wait();
  }
  await verifyPolicy(ethers, wallet, oappAddress, libAddress, peerEid, confirmations, dvns);
  const isSend = libraryKind === 'sendUln302';
  const endpoint = new ethers.Contract(libs.endpoint, [
    'function getSendLibrary(address,uint32) view returns(address)',
    'function isDefaultSendLibrary(address,uint32) view returns(bool)',
    'function getReceiveLibrary(address,uint32) view returns(address,bool)',
  ], wallet);
  const [selected, inherited] = isSend
    ? await Promise.all([endpoint.getSendLibrary(oappAddress, peerEid), endpoint.isDefaultSendLibrary(oappAddress, peerEid)])
    : await endpoint.getReceiveLibrary(oappAddress, peerEid);
  if (!inherited) {
    if (selected.toLowerCase() !== libAddress.toLowerCase()) throw new Error('Unexpected explicit library: ' + label);
    return alreadyConfigured ? 'skipped' : 'applied';
  }
  await pinConfiguredLibrary({
    expander,
    oappAddress,
    endpointAddr: libs.endpoint,
    libraryKind,
    peerEid,
    libAddress,
    label,
  });

  return alreadyConfigured ? 'skipped' : 'applied';
}

module.exports = {
  configureLzDvns,
  verifyPolicy,
  sourceConfirmations,
  DVNS_BY_CHAIN_MAINNET,
  LZ_LIBRARIES_MAINNET,
};
