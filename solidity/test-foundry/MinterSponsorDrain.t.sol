// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawProfile.sol";
import "../contracts/CawProfileLedger.sol";
import "../contracts/CawActions.sol";
import "../contracts/CawNetworkManager.sol";
import "../contracts/CawProfileMinter.sol";
import "../contracts/MintableCaw.sol";
import "../contracts/MockLayerZeroEndpoint.sol";
import "./AuditRegressions2026_06_10.t.sol";

contract DrainDummyRouter {
    address public immutable WETH = address(0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2);
}

/// @notice Malicious ERC-1271 wallet that re-enters CawProfileMinter.depositForSponsored()
///         either from consumeNonce() or from receive() (during _refundUnusedLzEth) to
///         drain tx.origin's (the sponsor server EOA's) pre-approved CAW pool.
contract ReentrantDrainWallet {
    bytes4 internal constant ERC1271_MAGIC = 0x1626ba7e;

    CawProfileMinter public immutable minter;
    IERC20 public immutable caw;
    uint32 public immutable networkId;
    uint32 public immutable lzDestId;

    uint32 public targetTokenId;
    uint8 public mode; // 0 = benign, 1 = reenter in consumeNonce, 2 = reenter in receive
    bool public reenterAttempted;
    bool public reenterSucceeded;

    mapping(address => mapping(uint8 => uint256)) public nonces;

    constructor(CawProfileMinter _minter, IERC20 _caw, uint32 _networkId, uint32 _lzDestId) {
        minter = _minter;
        caw = _caw;
        networkId = _networkId;
        lzDestId = _lzDestId;
    }

    function setAttack(uint8 _mode, uint32 _tokenId) external {
        mode = _mode;
        targetTokenId = _tokenId;
        reenterAttempted = false;
        reenterSucceeded = false;
    }

    function nonceOf(address verifyingContract, uint8 actionType) external view returns (uint256) {
        return nonces[verifyingContract][actionType];
    }

    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return ERC1271_MAGIC;
    }

    function consumeNonce(address verifyingContract, uint8 actionType) external {
        nonces[verifyingContract][actionType]++;
        if (mode == 1 && !reenterAttempted) {
            _attemptDrain();
        }
    }

    receive() external payable {
        if (mode == 2 && !reenterAttempted) {
            _attemptDrain();
        }
    }

    function _attemptDrain() internal {
        reenterAttempted = true;
        uint256 victimBal = caw.balanceOf(tx.origin);
        if (victimBal == 0) return;
        uint256 depNonce = nonces[address(minter)][2]; // ACTION_DEPOSIT_FOR = 2
        try minter.depositForSponsored(
            networkId,
            targetTokenId,
            victimBal,
            lzDestId,
            0,
            depNonce,
            hex"01"
        ) {
            reenterSucceeded = true;
        } catch {
            reenterSucceeded = false;
        }
    }
}

contract MinterSponsorDrainTest is Test {
    MintableCaw internal cawToken;
    Stub_BuyAndBurn internal buyAndBurn;
    Stub_URI internal uriGen;
    DrainDummyRouter internal router;
    CawNetworkManager internal networkManager;
    CawProfileLedger internal cawProfileLedger;
    CawActions internal cawActions;
    CawProfile internal cawProfile;
    CawProfileMinter internal minter;
    ReentrantDrainWallet internal attackerWallet;

    uint32 constant MAINNET_LZ_ID = 1;
    uint32 constant NETWORK_ID = 1;
    address internal SPONSOR = makeAddr("sponsorEOA");
    uint256 constant SPONSOR_POOL = 10_000_000 ether;

    function setUp() public {
        uint256 base = vm.getNonce(address(this));
        // Deployment order:
        // +0 cawToken
        // +1 buyAndBurn
        // +2 uriGen
        // +3 router
        // +4 lzL1
        // +5 lzL2
        // +6 networkManager
        // +7 cawProfileLedger
        // +8 cawActions
        // +9 cawProfile
        // +10 minter
        address predictedLedger  = vm.computeCreateAddress(address(this), base + 7);
        address predictedActions = vm.computeCreateAddress(address(this), base + 8);
        address predictedProfile = vm.computeCreateAddress(address(this), base + 9);
        address predictedMinter  = vm.computeCreateAddress(address(this), base + 10);

        cawToken   = new MintableCaw();                                // +0
        buyAndBurn = new Stub_BuyAndBurn();                            // +1
        uriGen     = new Stub_URI();                                   // +2
        router     = new DrainDummyRouter();                           // +3
        MockLayerZeroEndpoint lzL1 = new MockLayerZeroEndpoint(MAINNET_LZ_ID); // +4
        MockLayerZeroEndpoint lzL2 = new MockLayerZeroEndpoint(MAINNET_LZ_ID); // +5
        networkManager = new CawNetworkManager(address(buyAndBurn));   // +6

        cawProfileLedger = new CawProfileLedger(                       // +7
            MAINNET_LZ_ID,
            address(lzL2),
            address(0),
            predictedProfile,
            predictedActions,
            vm.addr(0xBEEF),
            true,
            address(this)
        );
        require(address(cawProfileLedger) == predictedLedger, "ledger mismatch");

        cawActions = new CawActions(                                   // +8
            address(cawProfileLedger),
            address(0),
            bytes32(0),
            vm.addr(0xBEEF),
            address(0),
            0,
            0
        );
        require(address(cawActions) == predictedActions, "actions mismatch");

        cawProfile = new CawProfile(                                   // +9
            address(cawToken),
            address(uriGen),
            address(buyAndBurn),
            address(networkManager),
            address(lzL1),
            MAINNET_LZ_ID,
            address(0),
            address(cawProfileLedger),
            address(this),
            predictedMinter
        );
        require(address(cawProfile) == predictedProfile, "profile mismatch");

        minter = new CawProfileMinter(                                 // +10
            address(cawToken),
            address(cawProfile),
            address(router),
            address(this)
        );
        require(address(minter) == predictedMinter, "minter mismatch");

        networkManager.setMinter(address(minter));
        networkManager.createNetwork("TestNet", address(this), MAINNET_LZ_ID, 0, 0, 0, 0, 5e11);

        attackerWallet = new ReentrantDrainWallet(minter, IERC20(address(cawToken)), NETWORK_ID, MAINNET_LZ_ID);

        // Mint initial token #1 owned by attackerWallet (benign mode)
        cawToken.mint(SPONSOR, 20_000_000 ether);
        vm.deal(SPONSOR, 10 ether);
        vm.startPrank(SPONSOR, SPONSOR);
        cawToken.approve(address(minter), type(uint256).max);
        minter.mintAndDepositSponsored(
            NETWORK_ID,
            address(attackerWallet),
            "targetwallet1234", // 16 chars -> 1,000,000 CAW burn
            0,
            MAINNET_LZ_ID,
            0,
            0,
            hex"01",
            0,
            0,
            0
        );
        vm.stopPrank();
        assertEq(cawProfile.ownerOf(1), address(attackerWallet));

        // Reset sponsor CAW balance to exact SPONSOR_POOL
        uint256 cur = cawToken.balanceOf(SPONSOR);
        if (cur > SPONSOR_POOL) {
            vm.prank(SPONSOR);
            cawToken.transfer(address(0xdead), cur - SPONSOR_POOL);
        }
        assertEq(cawToken.balanceOf(SPONSOR), SPONSOR_POOL);
    }

    /// @notice Re-entering depositForSponsored() from consumeNonce() during authenticateSponsored()
    ///         must NOT drain the sponsor EOA's CAW pool.
    function test_authenticateSponsored_consumeNonceReentrancy_cannotDrainSponsor() public {
        attackerWallet.setAttack(1, 1);
        uint256 authNonce = attackerWallet.nonceOf(address(minter), 3);

        vm.prank(SPONSOR, SPONSOR);
        minter.authenticateSponsored(NETWORK_ID, 1, MAINNET_LZ_ID, 0, authNonce, hex"01");

        assertTrue(attackerWallet.reenterAttempted(), "precondition: reentrancy was attempted");
        assertFalse(attackerWallet.reenterSucceeded(), "reentrancy into depositForSponsored must revert");
        assertEq(
            cawToken.balanceOf(SPONSOR),
            SPONSOR_POOL,
            "sponsor CAW pool must not be drained during authenticateSponsored"
        );
    }

    /// @notice Re-entering depositForSponsored() from receive() during CawProfile._refundUnusedLzEth()
    ///         must NOT drain the sponsor EOA's remaining CAW pool.
    function test_depositForSponsored_ethRefundReentrancy_cannotDrainSponsor() public {
        attackerWallet.setAttack(2, 1);
        uint256 depNonce = attackerWallet.nonceOf(address(minter), 2);
        uint256 legitDeposit = 1 ether;

        // Send 0.01 ether so bypassLZ refunds it to attackerWallet.receive()
        vm.prank(SPONSOR, SPONSOR);
        minter.depositForSponsored{value: 0.01 ether}(
            NETWORK_ID,
            1,
            legitDeposit,
            MAINNET_LZ_ID,
            0,
            depNonce,
            hex"01"
        );

        assertTrue(attackerWallet.reenterAttempted(), "precondition: ETH refund callback attempted reentrancy");
        assertFalse(attackerWallet.reenterSucceeded(), "reentrancy from receive() must revert");
        assertEq(
            cawToken.balanceOf(SPONSOR),
            SPONSOR_POOL - legitDeposit,
            "sponsor must only lose the legitimate deposit amount"
        );
    }

    /// @notice Re-entering depositForSponsored() from consumeNonce() during mintAndDepositSponsored()
    ///         must NOT drain the sponsor EOA's remaining CAW pool.
    function test_mintAndDepositSponsored_consumeNonceReentrancy_cannotDrainSponsor() public {
        attackerWallet.setAttack(1, 1);
        uint256 mintNonce = attackerWallet.nonceOf(address(minter), 1);
        uint256 burnCost = minter.costOfName("secondwallet1234"); // 16 chars -> 1,000,000 CAW

        vm.prank(SPONSOR, SPONSOR);
        minter.mintAndDepositSponsored(
            NETWORK_ID,
            address(attackerWallet),
            "secondwallet1234",
            0,
            MAINNET_LZ_ID,
            0,
            mintNonce,
            hex"01",
            0,
            0,
            0
        );

        assertTrue(attackerWallet.reenterAttempted(), "precondition: reentrancy was attempted");
        assertFalse(attackerWallet.reenterSucceeded(), "reentrancy into depositForSponsored must revert");
        assertEq(
            cawToken.balanceOf(SPONSOR),
            SPONSOR_POOL - burnCost,
            "sponsor must only pay the username burn cost"
        );
    }
}
