// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import { MessagingParams, MessagingReceipt, MessagingFee } from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";
import "../contracts/CawProfile.sol";
import "../contracts/CawProfileQuoter.sol";

/// @notice Minimal ERC20 stub for CawProfile.mintAndDeposit transferFrom.
contract MockCawForQuoter {
    function transferFrom(address, address, uint256) external pure returns (bool) {
        return true;
    }
}

/// @notice Minimal CawNetworkManager stub returning zero protocol fees so
///         quoted fees reflect pure LayerZero nativeFee (gas + payload bytes).
contract MockNetworkManagerForQuoter {
    function getMintFee(uint32) external pure returns (uint256) { return 0; }
    function getDepositFee(uint32) external pure returns (uint256) { return 0; }
    function getAuthFee(uint32) external pure returns (uint256) { return 0; }
    function getMintFeeAndAddress(uint32) external pure returns (uint256, address) { return (0, address(0)); }
    function getDepositFeeAndAddress(uint32) external pure returns (uint256, address) { return (0, address(0)); }
    function getAuthFeeAndAddress(uint32) external pure returns (uint256, address) { return (0, address(0)); }
    function getWithdrawFee(uint32) external pure returns (uint256) { return 0; }
    function networkGasOverride(uint32, bytes4) external pure returns (uint128) { return 0; }
}

/// @notice LayerZero EndpointV2 stub that prices nativeFee strictly from both
///         executor L2 gas limit (parsed from TYPE_3 options) and message byte
///         length, and reverts `NotEnoughNative` on even a 1-wei shortfall.
contract FeeEnforcingLzEndpoint {
    error NotEnoughNative(uint256 provided, uint256 required);

    uint128 public lastSentGasLimit;
    uint256 public lastSentMessageLen;

    function setDelegate(address) external {}

    function _extractGasLimit(bytes calldata options) internal pure returns (uint128 gasLimit) {
        // TYPE_3 (2B) + workerId (1B) + size (2B) + optionType (1B) = 6B offset; uint128 gas follows.
        require(options.length >= 22, "bad options");
        assembly {
            gasLimit := shr(128, calldataload(add(options.offset, 6)))
        }
    }

    function _price(bytes calldata options, bytes calldata message) internal pure returns (uint256) {
        uint128 gasLimit = _extractGasLimit(options);
        return uint256(gasLimit) * 1 gwei + message.length * 100 gwei;
    }

    function quote(MessagingParams calldata _params, address) external pure returns (MessagingFee memory fee) {
        fee.nativeFee = _price(_params.options, _params.message);
    }

    function send(MessagingParams calldata _params, address) external payable returns (MessagingReceipt memory receipt) {
        uint256 required = _price(_params.options, _params.message);
        if (msg.value < required) revert NotEnoughNative(msg.value, required);
        lastSentGasLimit = _extractGasLimit(_params.options);
        lastSentMessageLen = _params.message.length;
        receipt.guid = bytes32(uint256(1));
        receipt.nonce = 1;
        receipt.fee = MessagingFee(required, 0);
    }
}

/// @notice Regression tests for CawProfileQuoter mint quote under-quoting:
///         1. All 6 mint quote functions must produce identical quotes under
///            default eth_call (`msg.sender == address(0)`) and non-zero callers
///            (`includeOwner == 1` → +65,000 L2 gas and +96B payload).
///         2. `mintAndDepositQuote` / `mintAndDepositAndQuickSignQuote` (and
///            Zap wrappers) must size the username payload consistently with
///            `mintAndAuthQuote` ("placeholdr", +32B vs ""), so paying the exact
///            quoted `nativeFee` succeeds in real `CawProfile.mintAndDeposit`.
contract QuoterMintUnderquoteTest is Test {
    uint32 constant L1_EID = 1;
    uint32 constant L2_EID = 2;
    uint32 constant NET_ID = 1;

    FeeEnforcingLzEndpoint ep;
    CawProfile profile;
    CawProfileQuoter quoter;

    address alice = makeAddr("alice");
    address sessionKey = makeAddr("sessionKey");
    address minter = makeAddr("minter");
    address pathwayExpander = makeAddr("pathwayExpander");

    function setUp() public {
        ep = new FeeEnforcingLzEndpoint();
        MockCawForQuoter caw = new MockCawForQuoter();
        MockNetworkManagerForQuoter nm = new MockNetworkManagerForQuoter();

        profile = new CawProfile(
            address(caw),
            makeAddr("uriGen"),
            makeAddr("buyAndBurn"),
            address(nm),
            address(ep),
            L1_EID,
            address(0),
            makeAddr("ledger"),
            pathwayExpander,
            minter
        );
        vm.prank(pathwayExpander);
        profile.setPeer(L2_EID, bytes32(uint256(uint160(makeAddr("l2Ledger")))));

        quoter = new CawProfileQuoter(address(profile));
        vm.deal(minter, 10 ether);
    }

    function test_allSixMintQuotes_matchBetweenZeroSenderAndNonZeroSender() public {
        // Simulate default eth_call (from == address(0)) vs explicit non-zero caller (alice)
        vm.prank(address(0));
        MessagingFee memory qDepZero = quoter.mintAndDepositQuote(NET_ID, 1_000 ether, L2_EID, false);
        vm.prank(alice);
        MessagingFee memory qDepAlice = quoter.mintAndDepositQuote(NET_ID, 1_000 ether, L2_EID, false);
        assertEq(qDepZero.nativeFee, qDepAlice.nativeFee, "mintAndDepositQuote must not underquote for msg.sender == 0");

        vm.prank(address(0));
        MessagingFee memory qAuthZero = quoter.mintAndAuthQuote(NET_ID, L2_EID, false);
        vm.prank(alice);
        MessagingFee memory qAuthAlice = quoter.mintAndAuthQuote(NET_ID, L2_EID, false);
        assertEq(qAuthZero.nativeFee, qAuthAlice.nativeFee, "mintAndAuthQuote must not underquote for msg.sender == 0");

        vm.prank(address(0));
        MessagingFee memory qDepQsZero = quoter.mintAndDepositAndQuickSignQuote(NET_ID, 1_000 ether, L2_EID, false, sessionKey);
        vm.prank(alice);
        MessagingFee memory qDepQsAlice = quoter.mintAndDepositAndQuickSignQuote(NET_ID, 1_000 ether, L2_EID, false, sessionKey);
        assertEq(qDepQsZero.nativeFee, qDepQsAlice.nativeFee, "mintAndDepositAndQuickSignQuote must not underquote for msg.sender == 0");

        vm.prank(address(0));
        MessagingFee memory qAuthQsZero = quoter.mintAndAuthAndQuickSignQuote(NET_ID, L2_EID, false, sessionKey);
        vm.prank(alice);
        MessagingFee memory qAuthQsAlice = quoter.mintAndAuthAndQuickSignQuote(NET_ID, L2_EID, false, sessionKey);
        assertEq(qAuthQsZero.nativeFee, qAuthQsAlice.nativeFee, "mintAndAuthAndQuickSignQuote must not underquote for msg.sender == 0");

        vm.prank(address(0));
        MessagingFee memory qDepZapZero = quoter.mintAndDepositZapQuote(NET_ID, L2_EID, false);
        vm.prank(alice);
        MessagingFee memory qDepZapAlice = quoter.mintAndDepositZapQuote(NET_ID, L2_EID, false);
        assertEq(qDepZapZero.nativeFee, qDepZapAlice.nativeFee, "mintAndDepositZapQuote must not underquote for msg.sender == 0");

        vm.prank(address(0));
        MessagingFee memory qDepQsZapZero = quoter.mintAndDepositAndQuickSignZapQuote(NET_ID, sessionKey, L2_EID, false);
        vm.prank(alice);
        MessagingFee memory qDepQsZapAlice = quoter.mintAndDepositAndQuickSignZapQuote(NET_ID, sessionKey, L2_EID, false);
        assertEq(qDepQsZapZero.nativeFee, qDepQsZapAlice.nativeFee, "mintAndDepositAndQuickSignZapQuote must not underquote for msg.sender == 0");
    }

    function test_mintAndDepositQuote_fromZeroSender_fundsRealMintAndDepositExactly() public {
        // Quote under default eth_call (msg.sender == address(0))
        vm.prank(address(0));
        MessagingFee memory quote = quoter.mintAndDepositQuote(NET_ID, 1_000 ether, L2_EID, false);

        // Real mintAndDeposit with a 10-char username ("alice12345") must succeed with exact quoted nativeFee
        vm.prank(minter);
        profile.mintAndDeposit{value: quote.nativeFee}(
            NET_ID, alice, "alice12345", 1, 1_000 ether, L2_EID, 0, "", 0, 0
        );
        assertEq(profile.ownerOf(1), alice);
    }

    function test_mintAndDepositAndQuickSignQuote_fromZeroSender_fundsRealBundledMintExactly() public {
        vm.prank(address(0));
        MessagingFee memory quote = quoter.mintAndDepositAndQuickSignQuote(NET_ID, 1_000 ether, L2_EID, false, sessionKey);

        bytes memory sessionExtra = abi.encode(sessionKey, uint64(block.timestamp + 1 days), uint256(1_000_000), uint64(1000));
        vm.prank(minter);
        profile.mintAndDeposit{value: quote.nativeFee}(
            NET_ID, alice, "alice12345", 1, 1_000 ether, L2_EID, 0, sessionExtra, 0, 0
        );
        assertEq(profile.ownerOf(1), alice);
    }

    function test_mintAndAuthQuote_fromZeroSender_fundsRealMintAndAuthExactly() public {
        vm.prank(address(0));
        MessagingFee memory quote = quoter.mintAndAuthQuote(NET_ID, L2_EID, false);

        vm.prank(minter);
        profile.mintAndAuth{value: quote.nativeFee}(
            NET_ID, alice, "alice12345", 1, L2_EID, 0, ""
        );
        assertEq(profile.ownerOf(1), alice);
    }

    function test_zapQuotes_fromZeroSender_fundRealMintAndDepositExactly() public {
        // 1. mintAndDepositZapQuote (no session) -> CawProfile.mintAndDeposit
        vm.prank(address(0));
        MessagingFee memory zapQuote = quoter.mintAndDepositZapQuote(NET_ID, L2_EID, false);

        vm.prank(minter);
        profile.mintAndDeposit{value: zapQuote.nativeFee}(
            NET_ID, alice, "alice12345", 1, 5_000 ether, L2_EID, 0, "", 0, 0
        );
        assertEq(profile.ownerOf(1), alice);

        // 2. mintAndDepositAndQuickSignZapQuote (with session) -> CawProfile.mintAndDeposit
        vm.prank(address(0));
        MessagingFee memory zapQsQuote = quoter.mintAndDepositAndQuickSignZapQuote(NET_ID, sessionKey, L2_EID, false);

        bytes memory sessionExtra = abi.encode(sessionKey, uint64(block.timestamp + 1 days), uint256(1_000_000), uint64(1000));
        vm.prank(minter);
        profile.mintAndDeposit{value: zapQsQuote.nativeFee}(
            NET_ID, alice, "alice67890", 2, 5_000 ether, L2_EID, 0, sessionExtra, 0, 0
        );
        assertEq(profile.ownerOf(2), alice);
    }
}
