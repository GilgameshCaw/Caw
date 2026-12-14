# CAW offline post-quantum payload sizes

Measured using a fixed synthetic mixed-signature fixture (legacy POST, opt-in rotation, and two-post PQ batch), Node.js 24.22.3. Values below are from the local research suite, not from a deployed contract or network.

| Measurement | Bytes |
| --- | ---: |
| Legacy public key, SPKI DER | 88 |
| ML-DSA-65 public key, SPKI DER | 1,974 |
| Legacy POST signature, ECDSA DER (fixture sample; length varies) | 71 |
| ML-DSA-65 signature (one proof or one batch signature) | 3,309 |
| Legacy POST record, compact JSON UTF-8 | 202 |
| Rotation record, compact JSON UTF-8 | 7,249 |
| Two-post batch record, compact JSON UTF-8 | 4,589 |
| Full ledger, compact JSON UTF-8 | 12,261 |

The JSON fields represent binary values using base64url. Record sizes depend on encoding and message content; they are not EVM calldata sizes, verifier gas, or a recommendation for a production limit. The local fixture-size regression and research suite passed (47/47 native Keccak and 47/47 with the portable fallback); those counts do not describe upstream CI. The public [restart smoke test](./humbabacaw-pq-migration-smoke.mjs) is a separate, shorter demonstration.

Before an isolated testnet trial: measure the actual transport envelope and verifier cost independently, and confirm that oversized input, stale authorization and duplicate retry are handled without changing existing posting behavior. No deployment is proposed in this PR.
