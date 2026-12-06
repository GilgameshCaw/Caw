// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "./AuditRegressions2026_06_10.t.sol";

/**
 * @title ERC1271ContiguousCawoncesTest
 * @notice Regression tests for Audit #9:
 *         CawActions.processGroupSingle on the ERC-1271 sibling path
 *         (preVerifiedSigner != address(0)) must enforce NonContiguousCawonces()
 *         just like the ECDSA batch path.
 */
contract ERC1271ContiguousCawoncesTest is AuditRegressionBase {
    function _packTwoActions(
        uint32 senderId0, uint32 cawonce0,
        uint32 senderId1, uint32 cawonce1
    ) internal view returns (bytes memory) {
        bytes memory a0 = _packAction(1, senderId0, senderId0, NETWORK_ID, cawonce0); // LIKE
        bytes memory a1 = _packAction(1, senderId1, senderId1, NETWORK_ID, cawonce1); // LIKE
        return abi.encodePacked(a0, a1);
    }

    /// @notice Case 1: Gap in cawonces (1, 3) must revert NonContiguousCawonces().
    function test_erc1271_gap_cawonces_reverts() public {
        _mintAndDeposit(USER, TOKEN_ID, 100 ether);
        bytes memory groupBytes = _packTwoActions(TOKEN_ID, 1, TOKEN_ID, 3);

        vm.prank(ERC1271_SIBLING);
        vm.expectRevert(CawActions.NonContiguousCawonces.selector);
        cawActions.processGroupSingle(TOKEN_ID, groupBytes, 0, bytes32(0), bytes32(0), 2, USER);
    }

    /// @notice Case 2: Descending cawonces (2, 1) must revert NonContiguousCawonces().
    function test_erc1271_descending_cawonces_reverts() public {
        _mintAndDeposit(USER, TOKEN_ID, 100 ether);
        bytes memory groupBytes = _packTwoActions(TOKEN_ID, 2, TOKEN_ID, 1);

        vm.prank(ERC1271_SIBLING);
        vm.expectRevert(CawActions.NonContiguousCawonces.selector);
        cawActions.processGroupSingle(TOKEN_ID, groupBytes, 0, bytes32(0), bytes32(0), 2, USER);
    }

    /// @notice Case 3: Duplicate cawonces (1, 1) must revert NonContiguousCawonces().
    function test_erc1271_duplicate_cawonces_reverts() public {
        _mintAndDeposit(USER, TOKEN_ID, 100 ether);
        bytes memory groupBytes = _packTwoActions(TOKEN_ID, 1, TOKEN_ID, 1);

        vm.prank(ERC1271_SIBLING);
        vm.expectRevert(CawActions.NonContiguousCawonces.selector);
        cawActions.processGroupSingle(TOKEN_ID, groupBytes, 0, bytes32(0), bytes32(0), 2, USER);
    }

    /// @notice Case 4: Contiguous cawonces (1, 2) must pass both MixedSenders and NonContiguousCawonces guards.
    function test_erc1271_contiguous_cawonces_passes_guard() public {
        _mintAndDeposit(USER, TOKEN_ID, 100 ether);
        bytes memory groupBytes = _packTwoActions(TOKEN_ID, 1, TOKEN_ID, 2);

        vm.prank(ERC1271_SIBLING);
        try cawActions.processGroupSingle(TOKEN_ID, groupBytes, 0, bytes32(0), bytes32(0), 2, USER) {
            // Succeeded — passed both guards.
        } catch (bytes memory reason) {
            if (reason.length >= 4) {
                bytes4 selector;
                assembly { selector := mload(add(reason, 32)) }
                assertNotEq(selector, CawActions.NonContiguousCawonces.selector, "contiguous cawonces must not revert NonContiguousCawonces");
                assertNotEq(selector, CawActions.MixedSenders.selector, "same sender must not revert MixedSenders");
            }
        }
    }
}
