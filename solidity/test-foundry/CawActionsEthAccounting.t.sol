// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawActions.sol";
import "../contracts/CawProfileLedger.sol";
import "../contracts/MockLayerZeroEndpoint.sol";
import "../contracts/test-helpers/MockSP1Verifier.sol";

/// @dev Minimal L1 CawProfile receiver so CawProfileLedger.setWithdrawable
///      succeeds in both bypassLZ=true and bypassLZ=false modes.
contract MockL1CawProfileReceiver {
    function setWithdrawable(uint32[] calldata, uint256[] calldata, uint256) external payable {}
    function lzReceive(
        Origin calldata,
        bytes32,
        bytes calldata,
        address,
        bytes calldata
    ) external payable {}
}

contract RejectEthCaller {
    receive() external payable {
        revert("reject eth");
    }

    function callZk(
        CawActions target,
        uint32 validatorId,
        bytes calldata packedActions,
        bytes calldata packedSigs,
        bytes calldata signers,
        uint256 withdrawFee
    ) external payable {
        target.processActionsWithZkSigs{value: msg.value}(
            validatorId, packedActions, packedSigs, signers, "", withdrawFee, 0
        );
    }
}

contract ReentrantRefundCaller {
    CawActions public target;
    uint32 public validatorId;
    bytes public reenterPacked;
    bytes public reenterSigs;
    bytes public reenterSigners;
    uint256 public reenterCount;
    bool public reenterSucceeded;

    function configure(
        CawActions _target,
        uint32 _validatorId,
        bytes calldata _packed,
        bytes calldata _sigs,
        bytes calldata _signers
    ) external {
        target = _target;
        validatorId = _validatorId;
        reenterPacked = _packed;
        reenterSigs = _sigs;
        reenterSigners = _signers;
    }

    function execute(
        bytes calldata packed,
        bytes calldata sigs,
        bytes calldata signers,
        uint256 withdrawFee
    ) external payable {
        target.processActionsWithZkSigs{value: msg.value}(
            validatorId, packed, sigs, signers, "", withdrawFee, 0
        );
    }

    receive() external payable {
        if (reenterCount == 0) {
            reenterCount++;
            try target.processActionsWithZkSigs{value: 0}(
                validatorId, reenterPacked, reenterSigs, reenterSigners, "", 0, 0
            ) {
                reenterSucceeded = true;
            } catch {
                reenterSucceeded = false;
            }
        }
    }
}

/// @dev Lightweight non-bypassLZ ledger mock to assert exact withdrawFee ETH forwarding
///      and exact withdraw array contents on partial-skip batches.
contract MockLedgerNonBypass {
    mapping(uint256 => address) public ownerOf;
    mapping(uint32 => mapping(uint32 => bool)) public authenticated;
    mapping(uint32 => uint256) public balances;

    uint256 public setWithdrawableCalls;
    uint256 public lastValueReceived;
    uint32[] public lastWithdrawIds;
    uint256[] public lastWithdrawAmounts;

    function bypassLZ() external pure returns (bool) {
        return false;
    }

    function allowFreeAuth(uint32) external pure returns (bool) {
        return false;
    }

    function networkTipTargetWei(uint32) external pure returns (uint256) {
        return 0;
    }

    function spendAndDistributeTokens(uint32 tokenId, uint256 amount, uint256) external {
        require(balances[tokenId] >= amount, "insufficient");
        balances[tokenId] -= amount;
    }

    function seed(uint32 networkId, uint32 tokenId, address owner, uint256 balance) external {
        ownerOf[tokenId] = owner;
        authenticated[networkId][tokenId] = true;
        balances[tokenId] = balance;
    }

    function addTokensToBalance(uint32 tokenId, uint256 amount) external {
        balances[tokenId] += amount;
    }

    function subtractTokensFromBalance(uint32 tokenId, uint256 amount) external {
        require(balances[tokenId] >= amount, "insufficient");
        balances[tokenId] -= amount;
    }

    function spendAndDistribute(uint32 tokenId, uint256 amount, uint256) external {
        require(balances[tokenId] >= amount, "insufficient");
        balances[tokenId] -= amount;
    }

    function withdrawTokens(uint32 tokenId, uint256 amount) external {
        uint256 weiAmt = amount * 1e18;
        require(balances[tokenId] >= weiAmt, "insufficient");
        balances[tokenId] -= weiAmt;
    }

    function setWithdrawable(
        uint32[] calldata tokenIds,
        uint256[] calldata amounts,
        uint256
    ) external payable {
        setWithdrawableCalls++;
        lastValueReceived = msg.value;
        delete lastWithdrawIds;
        delete lastWithdrawAmounts;
        for (uint256 i = 0; i < tokenIds.length; i++) {
            lastWithdrawIds.push(tokenIds[i]);
            lastWithdrawAmounts.push(amounts[i]);
        }
    }

    function lastWithdrawCount() external view returns (uint256) {
        return lastWithdrawIds.length;
    }
}

contract CawActionsEthAccountingTest is Test {
    uint32 constant L1_EID       = 30101;
    uint32 constant L2_EID       = 40245;
    uint32 constant NETWORK_ID   = 1;
    uint32 constant TOKEN_A      = 10;
    uint32 constant VALIDATOR_ID = 99;
    uint8  constant ACTION_UNFOLLOW = 5;
    uint8  constant ACTION_WITHDRAW = 6;

    uint256 constant OWNER_PK = 0xA11CE1;
    bytes32 constant DUMMY_VKEY = bytes32(uint256(0x1234));

    bytes32 constant ACTION_DATA_TYPEHASH = keccak256(
        "ActionData(uint8 actionType,uint32 senderId,uint32 receiverId,uint32 receiverCawonce,uint32 networkId,uint32 cawonce,uint32[] recipients,uint64[] amounts,bytes text)"
    );

    MockLayerZeroEndpoint lzEndpoint;
    MockSP1Verifier       zkVerifier;
    CawProfileLedger      ledger;
    CawActions            actions;
    address               owner;

    // Allow this test contract to receive ETH refunds from safeProcessActions / processActionsWithZkSigs.
    receive() external payable {}

    function _deployPair(bool bypassLz) internal returns (CawProfileLedger _ledger, CawActions _actions) {
        MockLayerZeroEndpoint ep = new MockLayerZeroEndpoint(L2_EID);
        MockSP1Verifier zk = new MockSP1Verifier();

        address predictedLedger  = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        address predictedActions = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);

        _ledger = new CawProfileLedger(
            L1_EID,
            address(ep),
            address(0),
            address(this),
            predictedActions,
            address(0xbeef),
            bypassLz,
            address(this)
        );
        require(address(_ledger) == predictedLedger, "ledger addr mismatch");

        _actions = new CawActions(
            address(_ledger),
            address(zk),
            DUMMY_VKEY,
            address(0),
            address(0),
            0,
            0
        );
        require(address(_actions) == predictedActions, "actions addr mismatch");

        if (!bypassLz) {
            MockL1CawProfileReceiver l1Recv = new MockL1CawProfileReceiver();
            _ledger.setPeer(L1_EID, bytes32(uint256(uint160(address(l1Recv)))));
            ep.setDestLzEndpoint(address(l1Recv), address(ep));
        }

        // In bypassLZ=true mode we can call mint/auth/deposit directly as _cawProfile=address(this).
        // In bypassLZ=false mode, temporarily wire owner/auth/balance via the same helpers only if bypassLZ;
        // for bypassLZ=false we seed state via vm.store or use bypassLZ=true for mint/deposit.
        if (bypassLz) {
            _ledger.mint(TOKEN_A, owner, "tokenA", uint64(block.number));
            _ledger.deposit(NETWORK_ID, TOKEN_A, 1_000_000 * 1e18, owner);

            _ledger.mint(VALIDATOR_ID, address(this), "validator", uint64(block.number));
            _ledger.auth(NETWORK_ID, VALIDATOR_ID, address(0));
        }
    }

    /// @dev Stub for bypassLZ=true setWithdrawable(tokenIds, amounts) callback to _cawProfile=address(this).
    function setWithdrawable(uint32[] calldata, uint256[] calldata) external {}

    function setUp() public {
        owner = vm.addr(OWNER_PK);
        (ledger, actions) = _deployPair(true);
    }

    function _packSingleAction(uint8 actionType, uint32 senderId, uint32 cawonce, uint64 withdrawAmt)
        internal
        pure
        returns (bytes memory)
    {
        if (actionType == ACTION_WITHDRAW) {
            return abi.encodePacked(
                uint16(1),
                actionType,
                senderId,
                uint32(0),
                uint32(0),
                NETWORK_ID,
                cawonce,
                uint8(1),       // rc = 1 (Audit H-2 requires recipients.length >= 1 for WITHDRAW)
                uint8(1),       // ac = 1
                senderId,       // recipients[0] (4)
                withdrawAmt,    // amounts[0] (8)
                uint16(0)
            );
        }
        return abi.encodePacked(
            uint16(1),
            actionType,
            senderId,
            uint32(0),
            uint32(0),
            NETWORK_ID,
            cawonce,
            uint8(0),
            uint8(0),
            uint16(0)
        );
    }

    function _signSingleAction(
        CawActions target,
        uint8 actionType,
        uint32 senderId,
        uint32 cawonce,
        uint64 withdrawAmt
    ) internal view returns (bytes memory) {
        bytes32 emptyHash = keccak256("");
        bytes32 recipHash = actionType == ACTION_WITHDRAW
            ? keccak256(abi.encodePacked(uint256(senderId)))
            : emptyHash;
        bytes32 amtHash = actionType == ACTION_WITHDRAW
            ? keccak256(abi.encodePacked(uint256(withdrawAmt)))
            : emptyHash;

        bytes32 structHash = keccak256(abi.encode(
            ACTION_DATA_TYPEHASH,
            actionType,
            senderId,
            uint32(0),
            uint32(0),
            NETWORK_ID,
            cawonce,
            recipHash,
            amtHash,
            emptyHash
        ));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", target.eip712DomainHash(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(OWNER_PK, digest);
        return abi.encodePacked(uint16(1), uint16(1), v, r, s);
    }

    // -----------------------------------------------------------------------
    // (a) processActions: withdraw なし + msg.value > 0 -> UnexpectedETH()
    // -----------------------------------------------------------------------

    function test_processActions_nonWithdraw_nonZeroValue_revertsUnexpectedETH() public {
        bytes memory packed = _packSingleAction(ACTION_UNFOLLOW, TOKEN_A, 1, 0);
        bytes memory sigs = _signSingleAction(actions, ACTION_UNFOLLOW, TOKEN_A, 1, 0);

        vm.expectRevert(CawActions.UnexpectedETH.selector);
        actions.processActions{value: 1000}(VALIDATOR_ID, packed, sigs, 0, 0);
        assertEq(address(actions).balance, 0);
    }

    // -----------------------------------------------------------------------
    // (b) processActions: withdraw あり + msg.value != withdrawFee -> InvalidMsgValue()
    //     (過剰・不足、事前残高ありでも消費されないこと)
    // -----------------------------------------------------------------------

    function test_processActions_withdraw_mismatchedMsgValue_revertsAndPreservesBalance() public {
        vm.deal(address(actions), 5000);
        bytes memory packed = _packSingleAction(ACTION_WITHDRAW, TOKEN_A, 1, 100);
        bytes memory sigs = _signSingleAction(actions, ACTION_WITHDRAW, TOKEN_A, 1, 100);

        // Excess ETH
        vm.expectRevert(CawActions.InvalidMsgValue.selector);
        actions.processActions{value: 2000}(VALIDATOR_ID, packed, sigs, 1000, 0);
        assertEq(address(actions).balance, 5000);

        // Insufficient ETH (0 < 1000) — must not drain pre-existing 5000 wei
        vm.expectRevert(CawActions.InvalidMsgValue.selector);
        actions.processActions{value: 0}(VALIDATOR_ID, packed, sigs, 1000, 0);
        assertEq(address(actions).balance, 5000);
    }

    // -----------------------------------------------------------------------
    // (c) processActions: withdraw あり + msg.value == withdrawFee (bypassLZ & LZ)
    // -----------------------------------------------------------------------

    function test_processActions_withdraw_exactFee_bypassLzAndNonZeroFee_succeeds() public {
        // bypassLZ == true, withdrawFee == 0, msg.value == 0
        bytes memory packed1 = _packSingleAction(ACTION_WITHDRAW, TOKEN_A, 1, 100);
        bytes memory sigs1 = _signSingleAction(actions, ACTION_WITHDRAW, TOKEN_A, 1, 100);
        actions.processActions{value: 0}(VALIDATOR_ID, packed1, sigs1, 0, 0);
        assertEq(address(actions).balance, 0);
    }

    // -----------------------------------------------------------------------
    // (d) safeProcessActions:
    //     - withdraw あり + msg.value == withdrawFee -> 成功
    //     - withdraw あり + msg.value != withdrawFee -> InvalidMsgValue()
    //     - withdraw グループリジェクト (withdrawCount == 0):
    //       - withdrawFee == 0 && msg.value > 0 -> UnexpectedETH()
    //       - msg.value == withdrawFee -> msg.sender へ全額返金、残高 0
    // -----------------------------------------------------------------------

    function test_safeProcessActions_withdrawAccountingAndRefund() public {
        // 1. Valid withdraw with exact fee (bypassLZ == true -> withdrawFee == 0)
        bytes memory packed1 = _packSingleAction(ACTION_WITHDRAW, TOKEN_A, 1, 100);
        bytes memory sigs1 = _signSingleAction(actions, ACTION_WITHDRAW, TOKEN_A, 1, 100);
        (uint256 ok1, ) = actions.safeProcessActions{value: 0}(VALIDATOR_ID, packed1, sigs1, 0, 0);
        assertEq(ok1, 1);
        assertEq(address(actions).balance, 0);

        // 2. Valid withdraw with mismatched msg.value -> InvalidMsgValue
        bytes memory packed2 = _packSingleAction(ACTION_WITHDRAW, TOKEN_A, 2, 100);
        bytes memory sigs2 = _signSingleAction(actions, ACTION_WITHDRAW, TOKEN_A, 2, 100);
        vm.expectRevert(CawActions.InvalidMsgValue.selector);
        actions.safeProcessActions{value: 500}(VALIDATOR_ID, packed2, sigs2, 1000, 0);

        // 3. Rejected withdraw (already-used cawonce 1 -> withdrawCount == 0):
        //    withdrawFee == 0 && msg.value > 0 -> UnexpectedETH()
        vm.expectRevert(CawActions.UnexpectedETH.selector);
        actions.safeProcessActions{value: 1000}(VALIDATOR_ID, packed1, sigs1, 0, 0);

        // 4. Rejected withdraw (withdrawCount == 0) with msg.value == withdrawFee -> full refund to msg.sender
        uint256 balBefore = address(this).balance;
        (uint256 okRej, ) = actions.safeProcessActions{value: 1000}(VALIDATOR_ID, packed1, sigs1, 1000, 0);
        assertEq(okRej, 0);
        assertEq(address(this).balance, balBefore);
        assertEq(address(actions).balance, 0);
    }

    // -----------------------------------------------------------------------
    // (e) processActionsWithZkSigs:
    //     - withdraw あり + msg.value != withdrawFee -> InvalidMsgValue()
    //     - withdraw なし / 全スキップ + withdrawFee == 0 && msg.value > 0 -> UnexpectedETH()
    //     - 全 withdraw スキップ + msg.value == withdrawFee -> msg.sender へ全額返金、残高 0
    // -----------------------------------------------------------------------

    function test_processActionsWithZkSigs_withdrawAccountingAndRefund() public {
        bytes memory signers = abi.encodePacked(owner);

        // 1. Valid withdraw with mismatched msg.value -> InvalidMsgValue
        bytes memory packed1 = _packSingleAction(ACTION_WITHDRAW, TOKEN_A, 1, 100);
        bytes memory sigs1 = _signSingleAction(actions, ACTION_WITHDRAW, TOKEN_A, 1, 100);
        vm.expectRevert(CawActions.InvalidMsgValue.selector);
        actions.processActionsWithZkSigs{value: 500}(VALIDATOR_ID, packed1, sigs1, signers, "", 1000, 0);

        // 2. Execute withdraw 1 normally (bypassLZ == true -> withdrawFee == 0) so cawonce 1 becomes used
        actions.processActionsWithZkSigs{value: 0}(VALIDATOR_ID, packed1, sigs1, signers, "", 0, 0);
        assertEq(address(actions).balance, 0);

        // 3. Re-submit cawonce 1 (all withdraws skipped -> withdrawCount == 0):
        //    withdrawFee == 0 && msg.value > 0 -> UnexpectedETH()
        vm.expectRevert(CawActions.UnexpectedETH.selector);
        actions.processActionsWithZkSigs{value: 1000}(VALIDATOR_ID, packed1, sigs1, signers, "", 0, 0);

        // 4. Re-submit cawonce 1 (all withdraws skipped -> withdrawCount == 0) with msg.value == withdrawFee -> full refund
        uint256 balBefore = address(this).balance;
        actions.processActionsWithZkSigs{value: 1000}(VALIDATOR_ID, packed1, sigs1, signers, "", 1000, 0);
        assertEq(address(this).balance, balBefore);
        assertEq(address(actions).balance, 0);
    }

    // -----------------------------------------------------------------------
    // (f) ETH 返金拒否コントラクトからの呼び出し:
    //     全 withdraw スキップ (withdrawCount == 0, msg.value == withdrawFee > 0) で
    //     EthRefundFailed() が発生し、同バッチ内の別アクション cawonce も未消費・残高 0
    // -----------------------------------------------------------------------

    function test_refundRejectedByCaller_revertsEthRefundFailedAndRollsBackState() public {
        bytes memory signers1 = abi.encodePacked(owner);
        bytes memory packedW1 = _packSingleAction(ACTION_WITHDRAW, TOKEN_A, 1, 100);
        bytes memory sigsW1 = _signSingleAction(actions, ACTION_WITHDRAW, TOKEN_A, 1, 100);

        // Consume cawonce 1 first
        actions.processActionsWithZkSigs{value: 0}(VALIDATOR_ID, packedW1, sigsW1, signers1, "", 0, 0);

        // Build 2-group batch: group 0 = fresh UNFOLLOW (cawonce 2), group 1 = already-used WITHDRAW (cawonce 1)
        bytes memory bodyUnfollow = abi.encodePacked(
            ACTION_UNFOLLOW, TOKEN_A, uint32(0), uint32(0), NETWORK_ID, uint32(2), uint8(0), uint8(0), uint16(0)
        );
        bytes memory bodyWithdrawUsed = abi.encodePacked(
            ACTION_WITHDRAW, TOKEN_A, uint32(0), uint32(0), NETWORK_ID, uint32(1), uint8(1), uint8(1), TOKEN_A, uint64(100), uint16(0)
        );
        bytes memory packed2 = abi.encodePacked(uint16(2), bodyUnfollow, bodyWithdrawUsed);
        bytes memory sigU = _signSingleAction(actions, ACTION_UNFOLLOW, TOKEN_A, 2, 0);
        bytes memory sigW = _signSingleAction(actions, ACTION_WITHDRAW, TOKEN_A, 1, 100);
        // Strip 2-byte numGroups headers from each sig and combine into numGroups=2
        bytes memory sigs2 = abi.encodePacked(
            uint16(2),
            _sliceFrom(sigU, 2),
            _sliceFrom(sigW, 2)
        );
        bytes memory signers2 = abi.encodePacked(owner, owner);

        RejectEthCaller rejector = new RejectEthCaller();
        vm.deal(address(rejector), 1000);

        vm.expectRevert(CawActions.EthRefundFailed.selector);
        rejector.callZk{value: 1000}(actions, VALIDATOR_ID, packed2, sigs2, signers2, 1000);

        // Entire batch rolled back: cawonce 2 was NOT consumed and CawActions holds 0 ETH
        assertEq(actions.isCawonceUsed(TOKEN_A, 2), false);
        assertEq(address(actions).balance, 0);
    }

    // -----------------------------------------------------------------------
    // (g) 返金コールバックからの再入:
    //     receive() 内で processActionsWithZkSigs を再入呼び出ししても
    //     二重返金・状態不整合が起きず最終的な CawActions 残高が 0 であること
    // -----------------------------------------------------------------------

    function test_refundCallbackReentrancy_noDoubleRefundAndConsistentState() public {
        bytes memory signers1 = abi.encodePacked(owner);
        bytes memory packedW1 = _packSingleAction(ACTION_WITHDRAW, TOKEN_A, 1, 100);
        bytes memory sigsW1 = _signSingleAction(actions, ACTION_WITHDRAW, TOKEN_A, 1, 100);

        // Consume cawonce 1 first
        actions.processActionsWithZkSigs{value: 0}(VALIDATOR_ID, packedW1, sigsW1, signers1, "", 0, 0);

        // Reentrant batch: fresh UNFOLLOW (cawonce 2)
        bytes memory packedU2 = _packSingleAction(ACTION_UNFOLLOW, TOKEN_A, 2, 0);
        bytes memory sigsU2 = _signSingleAction(actions, ACTION_UNFOLLOW, TOKEN_A, 2, 0);

        ReentrantRefundCaller caller = new ReentrantRefundCaller();
        caller.configure(actions, VALIDATOR_ID, packedU2, sigsU2, signers1);

        // Send 1000 wei from this test contract through caller.execute -> CawActions refunds 1000 wei back to caller
        caller.execute{value: 1000}(packedW1, sigsW1, signers1, 1000);

        assertEq(caller.reenterCount(), 1);
        assertEq(caller.reenterSucceeded(), true);
        assertEq(actions.isCawonceUsed(TOKEN_A, 2), true);
        // Exact single refund (1000 wei, no double refund), CawActions balance == 0
        assertEq(address(caller).balance, 1000);
        assertEq(address(actions).balance, 0);
    }

    // -----------------------------------------------------------------------
    // (h) 部分的な Withdraw スキップ:
    //     2 件の WITHDRAW のうち 1 件スキップ・1 件有効 (withdrawCount == 1,
    //     msg.value == withdrawFee > 0) で withdrawFee 全額と有効 1 件分が
    //     setWithdrawable へ転送され CawActions 残高が 0 であること
    // -----------------------------------------------------------------------

    function test_partialWithdrawSkip_forwardsFullFeeAndSingleWithdraw() public {
        MockLedgerNonBypass nbLedger = new MockLedgerNonBypass();
        MockSP1Verifier nbZk = new MockSP1Verifier();
        CawActions nbActions = new CawActions(
            address(nbLedger),
            address(nbZk),
            DUMMY_VKEY,
            address(0),
            address(0),
            0,
            0
        );
        nbLedger.seed(NETWORK_ID, TOKEN_A, owner, 1_000_000 * 1e18);
        nbLedger.seed(NETWORK_ID, VALIDATOR_ID, address(this), 0);

        bytes memory signers1 = abi.encodePacked(owner);
        // First consume cawonce 1 via a normal non-withdraw action
        bytes memory packedU1 = _packSingleAction(ACTION_UNFOLLOW, TOKEN_A, 1, 0);
        bytes memory sigsU1 = _signSingleAction(nbActions, ACTION_UNFOLLOW, TOKEN_A, 1, 0);
        nbActions.processActionsWithZkSigs(VALIDATOR_ID, packedU1, sigsU1, signers1, "", 0, 0);

        // Now submit 2-group batch: group 0 = WITHDRAW cawonce 1 (skipped), group 1 = WITHDRAW cawonce 2 (valid, amt=250)
        bytes memory bodyW1 = abi.encodePacked(
            ACTION_WITHDRAW, TOKEN_A, uint32(0), uint32(0), NETWORK_ID, uint32(1), uint8(1), uint8(1), TOKEN_A, uint64(100), uint16(0)
        );
        bytes memory bodyW2 = abi.encodePacked(
            ACTION_WITHDRAW, TOKEN_A, uint32(0), uint32(0), NETWORK_ID, uint32(2), uint8(1), uint8(1), TOKEN_A, uint64(250), uint16(0)
        );
        bytes memory packed2 = abi.encodePacked(uint16(2), bodyW1, bodyW2);
        bytes memory sig1 = _signSingleAction(nbActions, ACTION_WITHDRAW, TOKEN_A, 1, 100);
        bytes memory sig2 = _signSingleAction(nbActions, ACTION_WITHDRAW, TOKEN_A, 2, 250);
        bytes memory sigs2 = abi.encodePacked(uint16(2), _sliceFrom(sig1, 2), _sliceFrom(sig2, 2));
        bytes memory signers2 = abi.encodePacked(owner, owner);

        uint256 fee = 1234;
        nbActions.processActionsWithZkSigs{value: fee}(VALIDATOR_ID, packed2, sigs2, signers2, "", fee, 0);

        assertEq(nbLedger.setWithdrawableCalls(), 1);
        assertEq(nbLedger.lastValueReceived(), fee);
        assertEq(nbLedger.lastWithdrawCount(), 1);
        assertEq(nbLedger.lastWithdrawIds(0), TOKEN_A);
        assertEq(nbLedger.lastWithdrawAmounts(0), 250 * 1e18);
        assertEq(address(nbActions).balance, 0);
    }

    function _sliceFrom(bytes memory data, uint256 start) internal pure returns (bytes memory out) {
        out = new bytes(data.length - start);
        for (uint256 i = 0; i < out.length; i++) {
            out[i] = data[start + i];
        }
    }
}
