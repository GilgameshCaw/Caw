// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawNetworkManager.sol";
import "../contracts/CawProfile.sol";
import "../contracts/CawProfileLedger.sol";
import "../contracts/MintableCaw.sol";
import "../contracts/MockLayerZeroEndpoint.sol";

contract StubBuyAndBurn_AFPP {
    receive() external payable {}
    function swapAndSplit(uint256, address) external payable returns (uint256) { return 0; }
}

contract StubURI_AFPP {
    function generate(string memory) external pure returns (string memory) { return ""; }
}

contract CawProfileAllowFreeAuthHarness is CawProfile {
    constructor(
        address _cawToken,
        address _uriGenerator,
        address _buyAndBurn,
        address _networkManager,
        address _lzEndpoint,
        uint32 _mainnetLzId,
        address _uniswapV3Pool,
        address _ledger,
        address _minter,
        address _pathwayExpander
    )
        CawProfile(
            _cawToken,
            _uriGenerator,
            _buyAndBurn,
            _networkManager,
            _lzEndpoint,
            _mainnetLzId,
            _uniswapV3Pool,
            _ledger,
            _minter,
            _pathwayExpander
        )
    {}

    function exposedAllowFreeAuthSeq(uint32 networkId) external view returns (uint64) {
        return allowFreeAuthSeq[networkId];
    }
}

contract AllowFreeAuthPrePoisonTest is Test {
    uint32 constant L1_EID = 1;
    uint32 constant L2_EID = 2;

    CawNetworkManager networkManager;
    CawProfileAllowFreeAuthHarness cawProfile;
    CawProfileLedger ledger;
    MockLayerZeroEndpoint ep1;
    MockLayerZeroEndpoint ep2;

    receive() external payable {}

    function setUp() public {
        MintableCaw cawToken = new MintableCaw();
        StubBuyAndBurn_AFPP bnb = new StubBuyAndBurn_AFPP();
        StubURI_AFPP uriGen = new StubURI_AFPP();
        ep1 = new MockLayerZeroEndpoint(L1_EID);
        ep2 = new MockLayerZeroEndpoint(L2_EID);
        networkManager = new CawNetworkManager(address(bnb));

        uint64 nonce = vm.getNonce(address(this));
        address predictedLedger = vm.computeCreateAddress(address(this), nonce);
        address predictedProfile = vm.computeCreateAddress(address(this), nonce + 1);

        ledger = new CawProfileLedger(
            L1_EID,
            address(ep2),
            address(0),
            predictedProfile,
            address(0xdead),
            address(0xcafe),
            false,
            address(this)
        );
        require(address(ledger) == predictedLedger, "ledger mismatch");

        cawProfile = new CawProfileAllowFreeAuthHarness(
            address(cawToken),
            address(uriGen),
            address(bnb),
            address(networkManager),
            address(ep1),
            L1_EID,
            address(0),
            address(ledger),
            address(this),
            address(this)
        );
        require(address(cawProfile) == predictedProfile, "profile mismatch");

        ep1.setDestLzEndpoint(address(ledger), address(ep2));
        ep2.setDestLzEndpoint(address(cawProfile), address(ep1));
        cawProfile.setPeer(L2_EID, bytes32(uint256(uint160(address(ledger)))));
        networkManager.setCawProfile(address(cawProfile));
    }

    // -------------------------------------------------------------------------
    // Unit tests: CawNetworkManager.getAuthFee existence guard
    // -------------------------------------------------------------------------

    function test_getAuthFee_revertsForNonExistentNetworkIds() public {
        vm.expectRevert("Network does not exist");
        networkManager.getAuthFee(0);

        uint32 nextId = networkManager.nextNetworkId();
        vm.expectRevert("Network does not exist");
        networkManager.getAuthFee(nextId);
    }

    function test_getAuthFee_returnsFeeForExistingZeroAndPaidNetworks() public {
        uint32 freeNetId = networkManager.nextNetworkId();
        networkManager.createNetwork{value: 0.1 ether}("FreeNet", makeAddr("freeFee"), L2_EID, 0, 0, 0, 0, 5e11);
        assertEq(networkManager.getAuthFee(freeNetId), 0);

        uint32 paidNetId = networkManager.nextNetworkId();
        networkManager.createNetwork{value: 0.1 ether}("PaidNet", makeAddr("paidFee"), L2_EID, 0, 0, 0.01 ether, 0, 5e11);
        networkManager.setAuthFee{value: 0.1 ether}(paidNetId, 0.01 ether);
        assertEq(networkManager.getAuthFee(paidNetId), 0.01 ether);
    }

    // -------------------------------------------------------------------------
    // Cross-contract integration tests: broadcastAllowFreeAuth pre-poisoning
    // -------------------------------------------------------------------------

    function test_broadcastAllowFreeAuth_revertsForUncreatedFutureNetwork_andPaidNetworkStaysFalse() public {
        uint32 futureNetId = networkManager.nextNetworkId();
        address attacker = makeAddr("attacker");
        vm.deal(attacker, 1 ether);

        // Uncreated futureNetId must revert before incrementing seq or sending LZ message
        vm.prank(attacker);
        vm.expectRevert("Network does not exist");
        cawProfile.broadcastAllowFreeAuth{value: 0.1 ether}(futureNetId, L2_EID, 0);

        assertEq(cawProfile.exposedAllowFreeAuthSeq(futureNetId), 0, "seq must not advance");
        assertFalse(ledger.allowFreeAuth(futureNetId), "L2 allowFreeAuth must remain false");

        // Later, a legitimate operator creates a paid network (authFeeCeiling > 0) and sets authFee > 0
        address operator = makeAddr("operator");
        vm.deal(operator, 1 ether);
        vm.startPrank(operator);
        networkManager.createNetwork{value: 0.1 ether}(
            "PaidFutureNet", makeAddr("opFee"), L2_EID, 0, 0, 0.02 ether, 0, 5e11
        );
        networkManager.setAuthFee{value: 0.1 ether}(futureNetId, 0.02 ether);
        vm.stopPrank();
        assertEq(networkManager.getAuthFee(futureNetId), 0.02 ether);

        // Broadcasting allowFreeAuth for the paid network keeps L2 allowFreeAuth == false
        cawProfile.broadcastAllowFreeAuth{value: 0.1 ether}(futureNetId, L2_EID, 0);
        assertFalse(ledger.allowFreeAuth(futureNetId), "Paid network must remain allowFreeAuth == false on L2");
    }

    function test_broadcastAllowFreeAuth_succeedsForLegitimateFreeNetwork() public {
        uint32 freeNetId = networkManager.nextNetworkId();
        address operator = makeAddr("operator");
        vm.deal(operator, 1 ether);

        vm.prank(operator);
        networkManager.createNetwork{value: 0.1 ether}(
            "LegitFreeNet", makeAddr("freeOpFee"), L2_EID, 0, 0, 0, 0, 5e11
        );
        assertEq(networkManager.getAuthFee(freeNetId), 0);

        cawProfile.broadcastAllowFreeAuth{value: 0.1 ether}(freeNetId, L2_EID, 0);
        assertEq(cawProfile.exposedAllowFreeAuthSeq(freeNetId), 1);
        assertTrue(ledger.allowFreeAuth(freeNetId), "Free network must become allowFreeAuth == true on L2");
    }
}
