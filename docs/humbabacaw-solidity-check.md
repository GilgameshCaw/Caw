# Offline Solidity cross-check for the CAW digest
In a separate temporary directory install the exact development tools:

```sh
runtime="$(mktemp -d)"
(cd "$runtime" && npm init -y && npm install --ignore-scripts --no-audit --no-fund --save-exact solc@0.8.20 @ethereumjs/evm@3.1.1 ethers@6.13.5)
CAW_SOLIDITY_RUNTIME="$runtime" node docs/humbabacaw-solidity-check.mjs
```

The runner compiles the reference harness, executes its bytecode locally and
checks domain, action and final digests against all five published vectors.
All five passed. The harness reflects the published action encoding and
simulates chain and contract addresses. It is not the production contract;
no on-chain execution, deployment or quantum assurance is claimed.
