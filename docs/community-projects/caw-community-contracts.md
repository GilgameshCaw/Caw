# New issue for GilgameshCaw/Caw

Title: Community utility contracts for CAW (CawFlow / CawMarket) — review invited

Hello,

Following the CAW manifesto ("it is up to the cawmmunity to write and deploy the protocol"), a set of separate community contracts that use CAW — without changing the CAW token itself — has been published and revised here:

https://github.com/khjbirjand/caw-community-contracts

Contents:
- CawFlow — social actions (post / like / reCAW) as real CAW transfers
- CawMarket — escrow marketplace: 2% fee (half to stakers, half burned), 14-day auto-release, dispute freeze, and a 5-juror staker jury. Juror selection was recently moved from block hash (manipulable) to a Chainlink VRF v2.5 randomness design.
- A single-file web dApp prototype (dapp/) with a browser-side post-quantum simulation layer (ML-DSA-65 / ML-KEM-768), labelled honestly as simulation.
- docs/PRODUCTION_REVIEW.md — a consolidated team production review: 6 critical and 17 high findings found and fixed; clean Foundry build (solc 0.8.20) with 39/39 tests passing.

Status: unaudited, testnet-only prototype. Nothing is deployed to mainnet and the CAW token is untouched.

We are posting here because this repository is where active CAW protocol development happens, and we would value this community's review — especially on the CawMarket jury/VRF design and on how separate community utility contracts should best align with the CawActions path. Issues and pull requests are welcome in the contracts repository.

Thank you.
