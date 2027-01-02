# CAW research: independent digest vectors
These five synthetic CAW post cases cover empty dynamic fields, 135 and 136-byte
Keccak boundaries, and maximum 32/64-bit field values. The standalone Python
implementation checks its Keccak primitive against known answers and compares
domain, action and final digests against the fixed expected values.

```sh
python3 docs/humbabacaw-wire-oracle.py docs/humbabacaw-wire-vectors.json
```

All five cases were cross-checked against Node/OpenSSL in the offline lab.
This does not establish byte-for-byte agreement with a compiled or deployed
Solidity verifier. That comparison remains the next integration step.
No network calls, keys, deployment, or production changes are involved.
