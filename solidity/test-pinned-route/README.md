# Reproduce the funded withdrawal through deployment configuration

From the PR checkout, with the Solidity project dependencies installed, Node.js with ethers v6 and Foundry (forge and anvil) on PATH:

    cd solidity
    forge build contracts/CawBuyAndBurn.sol test-pinned-route/Funded.t.sol test-pinned-route/FreeNetwork.sol --evm-version cancun --via-ir --optimize --optimizer-runs 1
    node test-pinned-route/deployment.cjs

The runner starts two loopback Anvil nodes on ports 19465 and 19466. It reads Ethereum block 26521028 and Base block 63831317 from archive RPCs. All state changes occur on the local copies. ANVIL_BIN and FOUNDRY_OUT may override the binary and compiled artifact directory.

The test invokes the mainnet configuration callback from deploy.js, with three local verifier contracts per chain. It checks both directions, resumes the same configuration, rejects a changed confirmation policy, renounces the two expanders, replaces the LayerZero defaults and then rechecks the pinned route. It deposits 1,000 CAW through the profile, withdraws the credited balance through the ledger, and requires two attestations for each packet. It checks that only the holder claims the CAW, that a repeat claim fails and that the vault empties.

Run the paid variant with `CAW_TEST_PAID=1 node test-pinned-route/deployment.cjs` (PowerShell: `$env:CAW_TEST_PAID="1"`, then run the same Node command). The fixture selects a 0.0015 ETH withdrawal fee and a separate operator. The test checks that the holder pays twice that fee plus receipt gas, measures each accrued credit, collects both through the forked Uniswap V2 pool, and verifies both recipient CAW balances. The claim uses no extra LayerZero message. Upstream relay costs are outside the holder claim measurement.

The default variant waives fees and the fixture signer is the authorized ledger action caller. This test covers custody and route configuration. It does not exercise live verifier availability, the production fee schedule, or a full production rollout.

For a real mainnet configuration, supply CAW_LZ_CONFIRMATIONS_30101 (Ethereum), CAW_LZ_CONFIRMATIONS_30184 (Base), and CAW_LZ_CONFIRMATIONS_30110 when Arbitrum participates. Each value is the reviewed number of source-chain confirmations. The test values 11 and 12 are fixtures. Absent or reserved values and incompatible previously configured routes stop the deployment before finalization.
