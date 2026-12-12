// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawActionsERC1271.sol";

contract MockERC1271Wallet {
    bytes4 private constant MAGIC_VALUE = 0x1626ba7e;

    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return MAGIC_VALUE;
    }
}

contract MockLedgerForERC1271 {
    address public ownerAddr;
    bool public bypassLZ;
    uint256 public setWithdrawableCalls;
    uint256 public lastValueReceived;

    constructor(address _ownerAddr, bool _bypassLZ) {
        ownerAddr = _ownerAddr;
        bypassLZ = _bypassLZ;
    }

    function setBypassLZ(bool _bypassLZ) external {
        bypassLZ = _bypassLZ;
    }

    function ownerOf(uint256) external view returns (address) {
        return ownerAddr;
    }

    function setWithdrawable(
        uint32[] calldata,
        uint256[] calldata,
        uint256
    ) external payable {
        setWithdrawableCalls++;
        lastValueReceived = msg.value;
    }
}

contract MockCawActionsForERC1271 {
    address public immutable cawProfile;
    bytes32 public immutable eip712DomainHash = keccak256("CawActionsERC1271TestDomain");

    constructor(address _cawProfile) {
        cawProfile = _cawProfile;
    }

    function processGroupSingle(
        uint32,
        bytes calldata,
        uint8,
        bytes32,
        bytes32,
        uint16,
        address
    ) external {}
}

contract CawActionsERC1271HardeningTest is Test {
    uint32 constant VALIDATOR_ID = 1;
    uint32 constant SENDER_ID = 10;
    uint32 constant NETWORK_ID = 1;
    uint8 constant ACTION_CAW = 0;
    uint8 constant ACTION_WITHDRAW = 6;

    MockERC1271Wallet wallet;
    MockLedgerForERC1271 ledger;
    MockCawActionsForERC1271 mockActions;
    CawActionsERC1271 sibling;

    function setUp() public {
        wallet = new MockERC1271Wallet();
        ledger = new MockLedgerForERC1271(address(wallet), false);
        mockActions = new MockCawActionsForERC1271(address(ledger));
        sibling = new CawActionsERC1271(address(mockActions));
    }

    function _packGroupOneAction(uint8 actionType, uint32 cawonce, uint64 withdrawAmount)
        internal
        pure
        returns (bytes memory)
    {
        if (actionType == ACTION_WITHDRAW) {
            return abi.encodePacked(
                uint16(1),        // groupSize = 1
                actionType,       // actionType (1)
                SENDER_ID,        // senderId (4)
                uint32(0),        // receiverId (4)
                uint32(0),        // receiverCawonce (4)
                NETWORK_ID,       // networkId (4)
                cawonce,          // cawonce (4)
                uint8(0),         // rc = 0 (1)
                uint8(1),         // ac = 1 (1)
                withdrawAmount,   // amounts[0] (8)
                uint16(0)         // textLen = 0 (2)
            );
        }
        return abi.encodePacked(
            uint16(1),        // groupSize = 1
            actionType,       // actionType (1)
            SENDER_ID,        // senderId (4)
            uint32(0),        // receiverId (4)
            uint32(0),        // receiverCawonce (4)
            NETWORK_ID,       // networkId (4)
            cawonce,          // cawonce (4)
            uint8(0),         // rc = 0 (1)
            uint8(0),         // ac = 0 (1)
            uint16(0)         // textLen = 0 (2)
        );
    }

    function _singleSigAndR() internal pure returns (bytes[] memory sigs, bytes32[] memory rs) {
        sigs = new bytes[](1);
        sigs[0] = hex"11223344";
        rs = new bytes32[](1);
        rs[0] = keccak256(sigs[0]);
    }

    // (a) WITHDRAW なし (withdrawCount == 0) で msg.value == 0 が成功すること
    function test_nonWithdraw_zeroValue_succeeds() public {
        bytes memory packed = _packGroupOneAction(ACTION_CAW, 1, 0);
        (bytes[] memory sigs, bytes32[] memory rs) = _singleSigAndR();

        sibling.processActionsERC1271(VALIDATOR_ID, packed, sigs, rs, 0, 0);
        assertEq(ledger.setWithdrawableCalls(), 0);
        assertEq(address(sibling).balance, 0);
    }

    // (b) WITHDRAW なし (withdrawCount == 0) で msg.value > 0 を渡すと "Unexpected ETH" でリバートし残高 0 のまま
    function test_nonWithdraw_nonZeroValue_revertsUnexpectedEth() public {
        bytes memory packed = _packGroupOneAction(ACTION_CAW, 1, 0);
        (bytes[] memory sigs, bytes32[] memory rs) = _singleSigAndR();

        vm.expectRevert(bytes("Unexpected ETH"));
        sibling.processActionsERC1271{value: 1000}(VALIDATOR_ID, packed, sigs, rs, 0, 0);
        assertEq(address(sibling).balance, 0);
    }

    // (c) WITHDRAW あり (withdrawCount > 0) で msg.value > withdrawFee を渡すと "msg.value != withdrawFee" でリバート
    function test_withdraw_excessValue_reverts() public {
        bytes memory packed = _packGroupOneAction(ACTION_WITHDRAW, 1, 500);
        (bytes[] memory sigs, bytes32[] memory rs) = _singleSigAndR();

        vm.expectRevert(bytes("msg.value != withdrawFee"));
        sibling.processActionsERC1271{value: 2000}(VALIDATOR_ID, packed, sigs, rs, 1000, 0);
        assertEq(address(sibling).balance, 0);
    }

    // (d) WITHDRAW あり (withdrawCount > 0) で msg.value < withdrawFee (事前残高あり) を渡すと
    //     "msg.value != withdrawFee" でリバートし、事前残高が抜き取られないこと
    function test_withdraw_insufficientValue_revertsAndPreservesPreexistingBalance() public {
        vm.deal(address(sibling), 5000);
        bytes memory packed = _packGroupOneAction(ACTION_WITHDRAW, 1, 500);
        (bytes[] memory sigs, bytes32[] memory rs) = _singleSigAndR();

        vm.expectRevert(bytes("msg.value != withdrawFee"));
        sibling.processActionsERC1271{value: 0}(VALIDATOR_ID, packed, sigs, rs, 1000, 0);
        assertEq(address(sibling).balance, 5000);
        assertEq(ledger.setWithdrawableCalls(), 0);
    }

    // (e) WITHDRAW あり (withdrawCount > 0) で msg.value == withdrawFee
    //     (withdrawFee > 0 の通常モード、および bypassLZ == true かつ withdrawFee == 0 の両方) が成功し残高 0
    function test_withdraw_exactFee_normalAndBypassLz_succeeds() public {
        bytes memory packed1 = _packGroupOneAction(ACTION_WITHDRAW, 1, 500);
        (bytes[] memory sigs, bytes32[] memory rs) = _singleSigAndR();

        // 1. Normal mode (bypassLZ == false, withdrawFee > 0)
        sibling.processActionsERC1271{value: 1000}(VALIDATOR_ID, packed1, sigs, rs, 1000, 0);
        assertEq(ledger.setWithdrawableCalls(), 1);
        assertEq(ledger.lastValueReceived(), 1000);
        assertEq(address(sibling).balance, 0);

        // 2. bypassLZ == true, withdrawFee == 0, msg.value == 0
        ledger.setBypassLZ(true);
        bytes memory packed2 = _packGroupOneAction(ACTION_WITHDRAW, 2, 500);
        sibling.processActionsERC1271{value: 0}(VALIDATOR_ID, packed2, sigs, rs, 0, 0);
        assertEq(ledger.setWithdrawableCalls(), 2);
        assertEq(ledger.lastValueReceived(), 0);
        assertEq(address(sibling).balance, 0);
    }

    // -----------------------------------------------------------------------
    // S3-2: Calldata parser bounds & withdraw amount guards
    // -----------------------------------------------------------------------

    // (f) packedActions < 2 bytes (empty or 1 byte) -> "Truncated group header"
    function test_truncatedGroupHeader_reverts() public {
        (bytes[] memory sigs, bytes32[] memory rs) = _singleSigAndR();

        vm.expectRevert(bytes("Truncated group header"));
        sibling.processActionsERC1271(VALIDATOR_ID, bytes(""), sigs, rs, 0, 0);

        vm.expectRevert(bytes("Truncated group header"));
        sibling.processActionsERC1271(VALIDATOR_ID, hex"01", sigs, rs, 0, 0);
    }

    // (g) groupSize == 1 but action header < 23 bytes -> "Truncated action header"
    function test_truncatedActionHeader_reverts() public {
        (bytes[] memory sigs, bytes32[] memory rs) = _singleSigAndR();
        bytes memory packed = abi.encodePacked(uint16(1), hex"0011223344"); // only 5 bytes after groupSize

        vm.expectRevert(bytes("Truncated action header"));
        sibling.processActionsERC1271(VALIDATOR_ID, packed, sigs, rs, 0, 0);
    }

    // (h) truncated action body / textLen exceeding remaining bytes -> "Truncated action body" / "Truncated action text"
    function test_truncatedActionBodyAndText_reverts() public {
        (bytes[] memory sigs, bytes32[] memory rs) = _singleSigAndR();

        // Body truncated before 2-byte textLen (rc=0, ac=1 requires 8 bytes + 2 bytes textLen, give only 4 bytes)
        bytes memory truncatedBody = abi.encodePacked(
            uint16(1),
            ACTION_CAW,
            SENDER_ID,
            uint32(0),
            uint32(0),
            NETWORK_ID,
            uint32(1),
            uint8(0), // rc
            uint8(1), // ac = 1 -> expects 8 bytes of amounts
            uint32(123) // only 4 bytes
        );
        vm.expectRevert(bytes("Truncated action body"));
        sibling.processActionsERC1271(VALIDATOR_ID, truncatedBody, sigs, rs, 0, 0);

        // textLen = 10 but only 2 bytes of text provided
        bytes memory truncatedText = abi.encodePacked(
            uint16(1),
            ACTION_CAW,
            SENDER_ID,
            uint32(0),
            uint32(0),
            NETWORK_ID,
            uint32(1),
            uint8(0),  // rc
            uint8(0),  // ac
            uint16(10), // textLen = 10
            hex"aabb"   // only 2 bytes
        );
        vm.expectRevert(bytes("Truncated action text"));
        sibling.processActionsERC1271(VALIDATOR_ID, truncatedText, sigs, rs, 0, 0);
    }

    // (i) index 0 ACTION_WITHDRAW with ac == 0 (and non-zero text bytes) -> "Missing withdraw amount"
    function test_withdrawIndex0_missingAmount_reverts() public {
        (bytes[] memory sigs, bytes32[] memory rs) = _singleSigAndR();
        bytes memory packed = abi.encodePacked(
            uint16(1),
            ACTION_WITHDRAW,
            SENDER_ID,
            uint32(0),
            uint32(0),
            NETWORK_ID,
            uint32(1),
            uint8(0), // rc = 0
            uint8(0), // ac = 0 (missing withdraw amount)
            uint16(8),
            uint64(0x1122334455667788) // non-zero text bytes that would otherwise be misread
        );

        vm.expectRevert(bytes("Missing withdraw amount"));
        sibling.processActionsERC1271(VALIDATOR_ID, packed, sigs, rs, 0, 0);
    }

    // (j) index 1 (second action in group) ACTION_WITHDRAW with ac == 0 -> "Missing withdraw amount"
    function test_withdrawIndex1_missingAmount_reverts() public {
        (bytes[] memory sigs, bytes32[] memory rs) = _singleSigAndR();
        bytes memory action0 = abi.encodePacked(
            ACTION_CAW,
            SENDER_ID,
            uint32(0),
            uint32(0),
            NETWORK_ID,
            uint32(1),
            uint8(0),
            uint8(0),
            uint16(0)
        );
        bytes memory action1BadWithdraw = abi.encodePacked(
            ACTION_WITHDRAW,
            SENDER_ID,
            uint32(0),
            uint32(0),
            NETWORK_ID,
            uint32(2),
            uint8(0), // rc = 0
            uint8(0), // ac = 0 (missing withdraw amount)
            uint16(8),
            uint64(0x1122334455667788)
        );
        bytes memory packed = abi.encodePacked(uint16(2), action0, action1BadWithdraw);

        vm.expectRevert(bytes("Missing withdraw amount"));
        sibling.processActionsERC1271(VALIDATOR_ID, packed, sigs, rs, 0, 0);
    }
}
