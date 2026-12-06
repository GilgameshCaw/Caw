# Simulate a contract-wallet post before changing signing policy

Use a trusted local node on the action chain and the expected action engine address from your deployment. Save a JSON file containing `actions` (engine address), `owner` (expected wallet) and `calldata` (the complete signed processActionsERC1271 input for one POST). Keep the input private because it can be submitted until its nonce is spent.

From the solidity directory with the project dependencies installed:

    node scripts/check-wallet-post.js http://127.0.0.1:8545 private-post.json
    node --test scripts/check-wallet-post.test.js

The check reads the paired contracts and profile owner and simulates the actual signed bytes at the same canonical block, including the sibling's wallet verification gas limit. It sends no transaction. An accepted result applies only to that deployment, wallet, message and block. It does not establish which signature algorithm the wallet used or whether alternative authorization routes are disabled.
