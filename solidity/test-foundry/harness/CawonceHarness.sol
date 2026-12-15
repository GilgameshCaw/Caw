// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "../../contracts/CawActions.sol";

/// @notice Thin harness inheriting production `CawActions` so invariant tests
///         exercise the real cawonce bitmap (`useCawonce` / `isCawonceUsed` /
///         `nextCawonce` / `usedCawonce` / `currentCawonceMap`) directly.
contract CawonceHarness is CawActions {
    constructor() CawActions(address(0), address(0), bytes32(0), address(0), address(0), 0, 0) {}

    /// @notice Public wrapper around internal `CawActions.useCawonce`.
    ///         Reverts if already used; otherwise marks the slot via production code.
    function markCawonce(uint32 senderId, uint256 cawonce) external {
        require(!isCawonceUsed(senderId, cawonce), "Cawonce already used");
        useCawonce(senderId, cawonce);
    }
}
