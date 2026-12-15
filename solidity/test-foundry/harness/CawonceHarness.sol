// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "../../contracts/CawActions.sol";

/// @notice Thin harness inheriting production `CawActions` so invariant tests
///         exercise the real cawonce bitmap (`useCawonce` / `isCawonceUsed` /
///         `nextCawonce` / `usedCawonce` / `currentCawonceMap`) directly.
/// @dev Because `CawonceHarness` inherits production `CawActions`, its runtime
///      bytecode is ~131 B larger than `CawActions` (24,279 B vs 24,148 B;
///      EIP-170 margin 297 B). Revisit this inheritance if `CawActions` nears the limit.
contract CawonceHarness is CawActions {
    constructor() CawActions(address(0), address(0), bytes32(0), address(0), address(0), 0, 0) {}

    /// @notice Public wrapper around internal `CawActions.useCawonce`.
    /// @dev Production `CawActions.useCawonce` is `internal` and only sets the
    ///      bitmap bit via bitwise OR; duplicate-use rejection is enforced by
    ///      its callers (`_applyAction` / `processGroupSingle` checking
    ///      `isCawonceUsed`). The `require(!isCawonceUsed(...))` below is a
    ///      harness-side guard mirroring that caller check.
    function markCawonce(uint32 senderId, uint256 cawonce) external {
        require(!isCawonceUsed(senderId, cawonce), "Cawonce already used");
        useCawonce(senderId, cawonce);
    }
}
