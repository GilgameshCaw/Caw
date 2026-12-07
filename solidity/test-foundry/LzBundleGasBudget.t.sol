// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawProfile.sol";
import "../contracts/CawProfileLedger.sol";
import "../contracts/CawCapOracle.sol";
import "../contracts/MintableCaw.sol";
import "../contracts/CawNetworkManager.sol";
import "../contracts/MockLayerZeroEndpoint.sol";
import "../contracts/test-helpers/MockCawActionsCapTarget.sol";

contract StubBuyAndBurn_GB {
    receive() external payable {}
    function swapAndSplit(uint256, address) external payable returns (uint256) { return 0; }
}

contract StubURI_GB {
    function generate(string memory) external pure returns (string memory) { return ""; }
}

/// @dev Thin harness exposing CawProfile's internal gasBaseFor / gasLimitFor
///      so tests execute lzReceive using the sender's actual configured budget
///      (fails on base 250k / passes on candidate 800k).
contract CawProfileGasHarness is CawProfile {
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

    function exposedGasBaseFor(bytes4 selector) external view returns (uint128) {
        return gasBaseFor[selector];
    }

    function exposedGasLimitFor(uint32 cawNetworkId, bytes4 selector, uint256 n) external view returns (uint128) {
        return gasLimitFor(cawNetworkId, selector, n);
    }
}

contract LzBundleGasBudgetTest is Test {
    uint32 constant L1_EID = 1;
    uint32 constant L2_EID = 2;
    uint256 constant PRICE_BINDING_WEI_PER_CAW = 1e9;
    uint256 constant MIN_WINDOW_SECS = 1 days;

    function setUp() public {
        vm.warp(1_750_000_000);
    }

    function _uq(uint256 weiPerCaw) internal pure returns (uint256) {
        return (weiPerCaw * (2 ** 112)) / 1e18;
    }

    function _longUsername255() internal pure returns (string memory) {
        bytes memory b = new bytes(255);
        for (uint256 i = 0; i < 255; i++) b[i] = "a";
        return string(b);
    }

    function _deployCrossChain(bool withOracle) internal returns (
        CawNetworkManager nm,
        CawProfileLedger ledger,
        CawProfileGasHarness profile,
        MockLayerZeroEndpoint ep1,
        MockLayerZeroEndpoint ep2,
        CawCapOracle oracle,
        MockCawActionsCapTarget capTarget
    ) {
        MintableCaw cawToken = new MintableCaw();
        StubBuyAndBurn_GB bnb = new StubBuyAndBurn_GB();
        StubURI_GB uriGen = new StubURI_GB();
        ep1 = new MockLayerZeroEndpoint(L1_EID);
        ep2 = new MockLayerZeroEndpoint(L2_EID);
        nm = new CawNetworkManager(address(bnb));

        uint64 nonce = vm.getNonce(address(this));
        address predictedLedger;
        address predictedProfile;

        if (withOracle) {
            capTarget = new MockCawActionsCapTarget();
            // nonce+0: capTarget already deployed -> recompute
            nonce = vm.getNonce(address(this));
            // oracle at nonce+0, ledger at nonce+1, profile at nonce+2
            predictedLedger = vm.computeCreateAddress(address(this), nonce + 1);
            predictedProfile = vm.computeCreateAddress(address(this), nonce + 2);
            oracle = new CawCapOracle(predictedLedger, address(capTarget));
        } else {
            predictedLedger = vm.computeCreateAddress(address(this), nonce);
            predictedProfile = vm.computeCreateAddress(address(this), nonce + 1);
        }

        ledger = new CawProfileLedger(
            L1_EID,
            address(ep2),
            address(oracle),
            predictedProfile,
            address(0xdead),
            address(0xcafe),
            false,
            address(this)
        );
        require(address(ledger) == predictedLedger, "ledger mismatch");

        profile = new CawProfileGasHarness(
            address(cawToken),
            address(uriGen),
            address(bnb),
            address(nm),
            address(ep1),
            L1_EID,
            address(0),
            address(ledger),
            address(this),
            address(this)
        );
        require(address(profile) == predictedProfile, "profile mismatch");

        ep1.setDestLzEndpoint(address(ledger), address(ep2));
        ep2.setDestLzEndpoint(address(profile), address(ep1));
        profile.setPeer(L2_EID, bytes32(uint256(uint160(address(ledger)))));

        nm.createNetwork("CrossNet", makeAddr("fee"), L2_EID, 0, 0, 0, 0, 5e11);
    }

    function _buildBundleMsg(
        uint32 tokenId,
        string memory username,
        uint32[] memory tids,
        address[] memory owners,
        uint64[] memory stamps,
        uint256 cumulativePrice,
        uint32 priceTs
    ) internal returns (bytes memory) {
        bytes memory inner = abi.encodeWithSelector(
            CawProfileLedger.lzDepositMintSession.selector,
            uint32(1),
            tokenId,
            uint256(1_000_000 ether),
            username,
            makeAddr("sessionKey"),
            uint64(block.timestamp + 1 days),
            uint256(100_000),
            uint64(0),
            tids,
            owners,
            stamps
        );
        return abi.encodePacked(cumulativePrice, priceTs, inner);
    }

    // 0. Regression control: old 315_000 gas budget (250k + 65k*1) OOGs on 255-byte username
    function test_255ByteUsername_old315kBudget_revertsOOG() public {
        (, CawProfileLedger ledger, CawProfileGasHarness profile, , MockLayerZeroEndpoint ep2, , ) = _deployCrossChain(false);

        uint32[] memory tids = new uint32[](1);
        address[] memory owners = new address[](1);
        uint64[] memory stamps = new uint64[](1);
        tids[0] = 1;
        owners[0] = makeAddr("alice");
        stamps[0] = uint64(block.number);

        bytes memory lzMsg = _buildBundleMsg(1, _longUsername255(), tids, owners, stamps, 0, 0);
        Origin memory origin = Origin({
            srcEid: L1_EID,
            sender: bytes32(uint256(uint160(address(profile)))),
            nonce: 1
        });

        vm.prank(address(ep2));
        (bool ok, ) = address(ledger).call{gas: 315_000}(
            abi.encodeWithSelector(ledger.lzReceive.selector, origin, bytes32(uint256(1)), lzMsg, address(0), bytes(""))
        );
        assertFalse(ok, "Expected old 315,000 gas budget to OOG on 255-byte username");
    }

    // 1. Cold state, 255-byte username, no oracle push, n=1
    //    Uses sender's actual gasLimitFor(1, _lzBundleSelector, 1) (800_000 + 65_000 = 865_000)
    function test_255ByteUsername_noOraclePush_succeedsWithinProfileBudget() public {
        (, CawProfileLedger ledger, CawProfileGasHarness profile, , MockLayerZeroEndpoint ep2, , ) = _deployCrossChain(false);

        uint32[] memory tids = new uint32[](1);
        address[] memory owners = new address[](1);
        uint64[] memory stamps = new uint64[](1);
        tids[0] = 1;
        owners[0] = makeAddr("alice");
        stamps[0] = uint64(block.number);

        bytes memory lzMsg = _buildBundleMsg(1, _longUsername255(), tids, owners, stamps, 0, 0);
        Origin memory origin = Origin({
            srcEid: L1_EID,
            sender: bytes32(uint256(uint160(address(profile)))),
            nonce: 1
        });

        uint256 base = profile.exposedGasBaseFor(CawProfileLedger.lzDepositMintSession.selector);
        uint256 budget = profile.exposedGasLimitFor(1, CawProfileLedger.lzDepositMintSession.selector, 1);
        assertEq(budget, base + 65_000, "gasLimitFor mismatch");

        vm.prank(address(ep2));
        uint256 g0 = gasleft();
        (bool ok, ) = address(ledger).call{gas: budget}(
            abi.encodeWithSelector(ledger.lzReceive.selector, origin, bytes32(uint256(1)), lzMsg, address(0), bytes(""))
        );
        uint256 gasUsed = g0 - gasleft();

        assertTrue(ok, "Expected lzReceive to succeed within CawProfile gasLimitFor budget");
        assertEq(base, 800_000, "Expected _lzBundleSelector gasBaseFor == 800_000");
        assertEq(budget, 865_000, "Expected n=1 budget == 865_000");
        assertEq(ledger.ownerOf(1), owners[0]);
        emit log_named_uint("n=1 255B username (no oracle push) budget", budget);
        emit log_named_uint("n=1 255B username (no oracle push) gasUsed", gasUsed);
        emit log_named_uint("n=1 255B username (no oracle push) headroom", budget - gasUsed);
    }

    // 2. Worst case (cold state): 255-byte username + live CawCapOracle push (cap + tip ratios), n=1
    //    Uses sender's actual gasLimitFor(1, _lzBundleSelector, 1) (865_000)
    function test_255ByteUsername_withLiveOraclePush_succeedsWithinProfileBudget() public {
        (, CawProfileLedger ledger, CawProfileGasHarness profile, , MockLayerZeroEndpoint ep2, CawCapOracle oracle, MockCawActionsCapTarget capTarget) = _deployCrossChain(true);

        uint256 now_ = block.timestamp;
        uint32 t0 = uint32(now_ - MIN_WINDOW_SECS - 60);
        uint32 t1 = uint32(now_);
        uint256 uq = _uq(PRICE_BINDING_WEI_PER_CAW);

        // Seed first oracle sample so the next _lzReceive completes the TWAP window and pushes both ratios
        vm.prank(address(ledger));
        oracle.recordSample(0, t0);

        uint32[] memory tids = new uint32[](1);
        address[] memory owners = new address[](1);
        uint64[] memory stamps = new uint64[](1);
        tids[0] = 1;
        owners[0] = makeAddr("alice");
        stamps[0] = uint64(block.number);

        bytes memory lzMsg = _buildBundleMsg(1, _longUsername255(), tids, owners, stamps, uq * (t1 - t0), t1);
        Origin memory origin = Origin({
            srcEid: L1_EID,
            sender: bytes32(uint256(uint160(address(profile)))),
            nonce: 1
        });

        uint256 budget = profile.exposedGasLimitFor(1, CawProfileLedger.lzDepositMintSession.selector, 1);

        vm.prank(address(ep2));
        uint256 g0 = gasleft();
        (bool ok, ) = address(ledger).call{gas: budget}(
            abi.encodeWithSelector(ledger.lzReceive.selector, origin, bytes32(uint256(1)), lzMsg, address(0), bytes(""))
        );
        uint256 gasUsed = g0 - gasleft();

        assertTrue(ok, "Expected worst-case lzReceive (255B + oracle push) to succeed within CawProfile budget");
        assertEq(budget, 865_000, "Expected n=1 budget == 865_000");
        assertEq(ledger.ownerOf(1), owners[0]);
        assertGt(capTarget.setRatioCallCount(), 0, "Expected real setCapRatio push during _lzReceive");
        emit log_named_uint("WORST CASE (n=1, 255B + live oracle push) budget", budget);
        emit log_named_uint("WORST CASE (n=1, 255B + live oracle push) gasUsed", gasUsed);
        emit log_named_uint("WORST CASE headroom vs 865,000 budget", budget - gasUsed);
    }

    // 3. Pending transfer piggyback (n=2, budget = 800_000 + 65_000 * 2 = 930_000) + 255B + live oracle push
    function test_255ByteUsername_withPendingTransfer_n2_succeedsWithinProfileBudget() public {
        (, CawProfileLedger ledger, CawProfileGasHarness profile, , MockLayerZeroEndpoint ep2, , MockCawActionsCapTarget capTarget) = _deployCrossChain(true);

        uint256 now_ = block.timestamp;
        uint32 t0 = uint32(now_ - MIN_WINDOW_SECS - 60);
        uint32 t1 = uint32(now_);
        uint256 uq = _uq(PRICE_BINDING_WEI_PER_CAW);

        // Pre-populate token 99 AND seed oracle window start (0, t0) via the first _lzReceive
        uint32[] memory initTids = new uint32[](1);
        address[] memory initOwners = new address[](1);
        uint64[] memory initStamps = new uint64[](1);
        initTids[0] = 99;
        initOwners[0] = makeAddr("prevOwner");
        initStamps[0] = 1;

        bytes memory initInner = abi.encodeWithSelector(CawProfileLedger.updateOwners.selector, initTids, initOwners, initStamps);
        bytes memory initMsg = abi.encodePacked(uint256(0), t0, initInner);
        Origin memory initOrigin = Origin({
            srcEid: L1_EID,
            sender: bytes32(uint256(uint160(address(profile)))),
            nonce: 1
        });
        vm.prank(address(ep2));
        ledger.lzReceive(initOrigin, bytes32(uint256(1)), initMsg, address(0), bytes(""));

        // n=2: [re-transferred token 99, newly minted token 1] with explicit monotonic stamp=2
        uint32[] memory tids = new uint32[](2);
        address[] memory owners = new address[](2);
        uint64[] memory stamps = new uint64[](2);
        tids[0] = 99;
        owners[0] = makeAddr("newOwner99");
        stamps[0] = 2;
        tids[1] = 1;
        owners[1] = makeAddr("alice");
        stamps[1] = 2;

        bytes memory lzMsg = _buildBundleMsg(1, _longUsername255(), tids, owners, stamps, uq * (t1 - t0), t1);
        Origin memory origin = Origin({
            srcEid: L1_EID,
            sender: bytes32(uint256(uint160(address(profile)))),
            nonce: 2
        });

        uint256 budget = profile.exposedGasLimitFor(1, CawProfileLedger.lzDepositMintSession.selector, 2);

        vm.prank(address(ep2));
        uint256 g0 = gasleft();
        (bool ok, ) = address(ledger).call{gas: budget}(
            abi.encodeWithSelector(ledger.lzReceive.selector, origin, bytes32(uint256(2)), lzMsg, address(0), bytes(""))
        );
        uint256 gasUsed = g0 - gasleft();

        assertTrue(ok, "Expected n=2 worst-case lzReceive to succeed within CawProfile budget");
        assertEq(budget, 930_000, "Expected n=2 budget == 930_000");
        assertEq(ledger.ownerOf(99), owners[0]);
        assertEq(ledger.ownerOf(1), owners[1]);
        assertGt(capTarget.setRatioCallCount(), 0, "Expected real setCapRatio push during n=2 _lzReceive");
        emit log_named_uint("n=2 WORST CASE (re-transfer + 255B + live oracle push) budget", budget);
        emit log_named_uint("n=2 WORST CASE (re-transfer + 255B + live oracle push) gasUsed", gasUsed);
        emit log_named_uint("n=2 WORST CASE headroom vs 930,000 budget", budget - gasUsed);
    }

    // 4. Max queue (transferUpdateLimit=50 re-transfers + 1 new mint = n=51, budget = 800_000 + 65_000 * 51 = 4_115_000)
    //    + 255-byte username + live CawCapOracle push
    function test_255ByteUsername_maxQueue50Transfers_n51_succeedsWithinProfileBudget() public {
        (, CawProfileLedger ledger, CawProfileGasHarness profile, , MockLayerZeroEndpoint ep2, , MockCawActionsCapTarget capTarget) = _deployCrossChain(true);

        uint256 now_ = block.timestamp;
        uint32 t0 = uint32(now_ - MIN_WINDOW_SECS - 60);
        uint32 t1 = uint32(now_);
        uint256 uq = _uq(PRICE_BINDING_WEI_PER_CAW);

        // Pre-populate 50 distinct tokens (100..149) with distinct prior owners and seed oracle window start (0, t0)
        uint32[] memory initTids = new uint32[](50);
        address[] memory initOwners = new address[](50);
        uint64[] memory initStamps = new uint64[](50);
        for (uint256 i = 0; i < 50; i++) {
            initTids[i] = uint32(100 + i);
            initOwners[i] = address(uint160(0x10000 + i));
            initStamps[i] = 1;
        }

        bytes memory initInner = abi.encodeWithSelector(CawProfileLedger.updateOwners.selector, initTids, initOwners, initStamps);
        bytes memory initMsg = abi.encodePacked(uint256(0), t0, initInner);
        Origin memory initOrigin = Origin({
            srcEid: L1_EID,
            sender: bytes32(uint256(uint160(address(profile)))),
            nonce: 1
        });
        vm.prank(address(ep2));
        ledger.lzReceive(initOrigin, bytes32(uint256(1)), initMsg, address(0), bytes(""));

        // n=51: 50 re-transfers (100..149 -> distinct new owners) + newly minted token 1 with explicit stamp=2
        uint32[] memory tids = new uint32[](51);
        address[] memory owners = new address[](51);
        uint64[] memory stamps = new uint64[](51);
        for (uint256 i = 0; i < 50; i++) {
            tids[i] = uint32(100 + i);
            owners[i] = address(uint160(0x20000 + i));
            stamps[i] = 2;
        }
        tids[50] = 1;
        owners[50] = makeAddr("alice");
        stamps[50] = 2;

        bytes memory lzMsg = _buildBundleMsg(1, _longUsername255(), tids, owners, stamps, uq * (t1 - t0), t1);
        Origin memory origin = Origin({
            srcEid: L1_EID,
            sender: bytes32(uint256(uint160(address(profile)))),
            nonce: 2
        });

        uint256 budget = profile.exposedGasLimitFor(1, CawProfileLedger.lzDepositMintSession.selector, 51);

        vm.prank(address(ep2));
        uint256 g0 = gasleft();
        (bool ok, ) = address(ledger).call{gas: budget}(
            abi.encodeWithSelector(ledger.lzReceive.selector, origin, bytes32(uint256(2)), lzMsg, address(0), bytes(""))
        );
        uint256 gasUsed = g0 - gasleft();

        assertTrue(ok, "Expected n=51 max-queue lzReceive to succeed within CawProfile budget");
        assertEq(budget, 4_115_000, "Expected n=51 budget == 4_115_000");
        assertEq(ledger.ownerOf(100), owners[0]);
        assertEq(ledger.ownerOf(149), owners[49]);
        assertEq(ledger.ownerOf(1), owners[50]);
        assertGt(capTarget.setRatioCallCount(), 0, "Expected real setCapRatio push during n=51 _lzReceive");
        emit log_named_uint("n=51 MAX QUEUE (50 re-transfers + 255B + live oracle push) budget", budget);
        emit log_named_uint("n=51 MAX QUEUE (50 re-transfers + 255B + live oracle push) gasUsed", gasUsed);
        emit log_named_uint("n=51 MAX QUEUE headroom vs 4,115,000 budget", budget - gasUsed);
    }
}
