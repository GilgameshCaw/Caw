// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawProfile.sol";
import "../contracts/CawProfileLedger.sol";
import "../contracts/CawNetworkManager.sol";
import "../contracts/MintableCaw.sol";
import "../contracts/MockLayerZeroEndpoint.sol";

contract StubBuyAndBurn_Inv3 {
    uint256 public totalReceived;
    receive() external payable {
        totalReceived += msg.value;
    }
    function swapAndSplit(uint256, address) external payable returns (uint256) {
        totalReceived += msg.value;
        return 1;
    }
}

contract StubURI_Inv3 {
    function generate(string memory) external pure returns (string memory) { return ""; }
}

contract L1AccountingHandler is Test {
    CawProfile public profile;
    CawNetworkManager public nm;
    MintableCaw public caw;
    StubBuyAndBurn_Inv3 public bnb;

    address[] public actors;
    address[] public feeAddrs;
    uint32[] public networkIds;
    uint256 public nextUserCounter = 1;
    uint256 public depositSuccessCount;

    // Track monotonic ceilings per networkId
    mapping(uint32 => uint256) public lastWithdrawCeiling;
    mapping(uint32 => uint256) public lastDepositCeiling;
    mapping(uint32 => uint256) public lastAuthCeiling;
    mapping(uint32 => uint256) public lastMintCeiling;
    bool public ceilingIncreased;
    bool public aboveCeilingAccepted;
    uint256 public withdrawCeilingLowerCount;
    uint256 public depositCeilingLowerCount;
    uint256 public authCeilingLowerCount;
    uint256 public mintCeilingLowerCount;
    uint256 public aboveCeilingRejectedCount;

    constructor(
        CawNetworkManager _nm,
        MintableCaw _caw,
        StubBuyAndBurn_Inv3 _bnb,
        address[] memory _actors,
        address[] memory _feeAddrs
    ) {
        nm = _nm;
        caw = _caw;
        bnb = _bnb;
        actors = _actors;
        feeAddrs = _feeAddrs;
    }

    function setProfile(CawProfile _profile) external {
        require(address(profile) == address(0), "profile already set");
        profile = _profile;
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % actors.length];
    }

    function _netId(uint256 seed) internal view returns (uint32) {
        return networkIds[seed % networkIds.length];
    }

    function createNetwork(
        uint256 ownerSeed,
        uint256 wCeil,
        uint256 dCeil,
        uint256 aCeil,
        uint256 mCeil
    ) external {
        if (networkIds.length >= 6) return;
        address owner = _actor(ownerSeed);
        // Distinct feeAddress per network (excludes known PR #590 shared feeAddress)
        address fAddr = feeAddrs[networkIds.length];
        wCeil = bound(wCeil, 0, 0.05 ether);
        dCeil = bound(dCeil, 0, 0.05 ether);
        aCeil = bound(aCeil, 0, 0.05 ether);
        mCeil = bound(mCeil, 0, 0.05 ether);

        uint32 nid = nm.nextNetworkId();
        vm.prank(owner);
        try nm.createNetwork(
            string(abi.encodePacked("Net", vm.toString(nid))),
            fAddr,
            1, // L1_EID (bypassLZ)
            wCeil,
            dCeil,
            aCeil,
            mCeil,
            5e11
        ) {
            networkIds.push(nid);
            CawNetwork memory net = nm.getNetwork(nid);
            lastWithdrawCeiling[nid] = net.withdrawFeeCeiling;
            lastDepositCeiling[nid] = net.depositFeeCeiling;
            lastAuthCeiling[nid] = net.authFeeCeiling;
            lastMintCeiling[nid] = net.mintFeeCeiling;
        } catch {}
    }

    function setFees(uint256 netSeed, uint256 wFee, uint256 dFee, uint256 aFee, uint256 mFee) external {
        if (networkIds.length == 0) return;
        uint32 nid = _netId(netSeed);
        CawNetwork memory net = nm.getNetwork(nid);
        wFee = bound(wFee, 0, net.withdrawFeeCeiling);
        dFee = bound(dFee, 0, net.depositFeeCeiling);
        aFee = bound(aFee, 0, net.authFeeCeiling);
        mFee = bound(mFee, 0, net.mintFeeCeiling);

        vm.prank(net.ownerAddress);
        try nm.setWithdrawFee(nid, wFee) {} catch {}
        vm.prank(net.ownerAddress);
        try nm.setDepositFee(nid, dFee) {} catch {}
        vm.prank(net.ownerAddress);
        try nm.setAuthFee(nid, aFee) {} catch {}
        vm.prank(net.ownerAddress);
        try nm.setMintFee(nid, mFee) {} catch {}
    }

    function lowerCeilings(uint256 netSeed, uint256 newCeil) external {
        if (networkIds.length == 0) return;
        uint32 nid = _netId(netSeed);
        CawNetwork memory net = nm.getNetwork(nid);

        if (net.withdrawFeeCeiling > net.withdrawFee) {
            uint256 target = bound(newCeil, net.withdrawFee, net.withdrawFeeCeiling - 1);
            vm.prank(net.ownerAddress);
            try nm.lowerWithdrawFeeCeiling(nid, target) {
                withdrawCeilingLowerCount++;
                vm.prank(net.ownerAddress);
                try nm.setWithdrawFee(nid, target + 1) {
                    aboveCeilingAccepted = true;
                } catch {
                    aboveCeilingRejectedCount++;
                }
            } catch {}
        }
        if (net.depositFeeCeiling > net.depositFee) {
            uint256 target = bound(newCeil, net.depositFee, net.depositFeeCeiling - 1);
            vm.prank(net.ownerAddress);
            try nm.lowerDepositFeeCeiling(nid, target) {
                depositCeilingLowerCount++;
                vm.prank(net.ownerAddress);
                try nm.setDepositFee(nid, target + 1) {
                    aboveCeilingAccepted = true;
                } catch {
                    aboveCeilingRejectedCount++;
                }
            } catch {}
        }
        if (net.authFeeCeiling > net.authFee) {
            uint256 target = bound(newCeil, net.authFee, net.authFeeCeiling - 1);
            vm.prank(net.ownerAddress);
            try nm.lowerAuthFeeCeiling(nid, target) {
                authCeilingLowerCount++;
                vm.prank(net.ownerAddress);
                try nm.setAuthFee(nid, target + 1) {
                    aboveCeilingAccepted = true;
                } catch {
                    aboveCeilingRejectedCount++;
                }
            } catch {}
        }
        if (net.mintFeeCeiling > net.mintFee) {
            uint256 target = bound(newCeil, net.mintFee, net.mintFeeCeiling - 1);
            vm.prank(net.ownerAddress);
            try nm.lowerMintFeeCeiling(nid, target) {
                mintCeilingLowerCount++;
                vm.prank(net.ownerAddress);
                try nm.setMintFee(nid, target + 1) {
                    aboveCeilingAccepted = true;
                } catch {
                    aboveCeilingRejectedCount++;
                }
            } catch {}
        }

        CawNetwork memory afterNet = nm.getNetwork(nid);
        if (
            afterNet.withdrawFeeCeiling > lastWithdrawCeiling[nid] ||
            afterNet.depositFeeCeiling > lastDepositCeiling[nid] ||
            afterNet.authFeeCeiling > lastAuthCeiling[nid] ||
            afterNet.mintFeeCeiling > lastMintCeiling[nid]
        ) {
            ceilingIncreased = true;
        }
        lastWithdrawCeiling[nid] = afterNet.withdrawFeeCeiling;
        lastDepositCeiling[nid] = afterNet.depositFeeCeiling;
        lastAuthCeiling[nid] = afterNet.authFeeCeiling;
        lastMintCeiling[nid] = afterNet.mintFeeCeiling;
    }

    function lockFees(uint256 netSeed) external {
        if (networkIds.length == 0) return;
        uint32 nid = _netId(netSeed);
        CawNetwork memory net = nm.getNetwork(nid);
        vm.prank(net.ownerAddress);
        try nm.lockNetworkFees(nid) {} catch {}
    }

    function mintAndDeposit(uint256 netSeed, uint256 userSeed, uint256 depositAmt) external {
        if (networkIds.length == 0) return;
        uint32 nid = _netId(netSeed);
        address user = _actor(userSeed);
        depositAmt = bound(depositAmt, 1 ether, 10_000 ether);

        CawNetwork memory net = nm.getNetwork(nid);
        uint256 mintEthFee = net.mintFee * 2;
        // depositFor charges depositFee*2 + authFee*2 when the token is not yet authenticated on nid
        uint256 depositEthFee = (net.depositFee + net.authFee) * 2;
        uint32 newId = uint32(nextUserCounter++);
        string memory uname = string(abi.encodePacked("user", vm.toString(newId)));

        // profile.mint is minter-gated (handler == minter); depositFor is called by user
        vm.deal(address(this), address(this).balance + mintEthFee);
        profile.mint{value: mintEthFee}(nid, user, uname, newId, 0);

        vm.prank(user);
        profile.depositFor{value: depositEthFee}(nid, newId, depositAmt, 1, 0);
        depositSuccessCount++;
    }

    function withdrawFees(uint256 feeIdxSeed) external {
        if (feeAddrs.length == 0) return;
        address fAddr = feeAddrs[feeIdxSeed % feeAddrs.length];
        if (profile.accruedFees(fAddr) == 0) return;
        vm.prank(fAddr);
        try profile.withdrawFees(1) {} catch {}
    }

    function getNetworkCount() external view returns (uint256) {
        return networkIds.length;
    }
}

contract L1AccountingInvariantTest is Test {
    CawProfile profile;
    CawProfileLedger ledger;
    CawNetworkManager nm;
    MintableCaw caw;
    StubBuyAndBurn_Inv3 bnb;
    L1AccountingHandler handler;

    address[] actors;
    address[] feeAddrs;

    function setUp() public {
        caw = new MintableCaw();
        bnb = new StubBuyAndBurn_Inv3();
        StubURI_Inv3 uri = new StubURI_Inv3();
        MockLayerZeroEndpoint ep = new MockLayerZeroEndpoint(1);
        nm = new CawNetworkManager(address(bnb));

        for (uint256 i = 0; i < 4; i++) {
            actors.push(address(uint160(0x3000 + i)));
        }
        for (uint256 i = 0; i < 6; i++) {
            feeAddrs.push(address(uint160(0x4000 + i)));
        }

        // Deploy handler first so its address is known without nonce prediction across external calls (isolate=true safe)
        handler = new L1AccountingHandler(nm, caw, bnb, actors, feeAddrs);

        // Deploy ledger and profile back-to-back with no intervening external calls
        uint64 nonce = vm.getNonce(address(this));
        address predictedProfile = vm.computeCreateAddress(address(this), nonce + 1);

        ledger = new CawProfileLedger(
            1, address(ep), address(0), predictedProfile, address(0xdead), address(0xcafe), true, address(this)
        );
        profile = new CawProfile(
            address(caw), address(uri), address(bnb), address(nm), address(ep),
            1, address(0), address(ledger), address(this), address(handler)
        );
        require(address(profile) == predictedProfile, "profile mismatch");

        handler.setProfile(profile);
        nm.setCawProfile(address(profile));

        for (uint256 i = 0; i < actors.length; i++) {
            address a = actors[i];
            vm.deal(a, 100 ether);
            caw.mint(a, 10_000_000 ether);
            vm.prank(a);
            caw.approve(address(profile), type(uint256).max);
        }

        caw.mint(address(handler), 1_000_000_000 ether);
        vm.prank(address(handler));
        caw.approve(address(profile), type(uint256).max);

        // Seed one initial network with non-zero ceilings so lowerCeilings / setFees / mintAndDeposit
        // can execute meaningful transitions from the first call of every run
        handler.createNetwork(0, 0.05 ether, 0.05 ether, 0.05 ether, 0.05 ether);

        bytes4[] memory selectors = new bytes4[](6);
        selectors[0] = handler.createNetwork.selector;
        selectors[1] = handler.setFees.selector;
        selectors[2] = handler.lowerCeilings.selector;
        selectors[3] = handler.lockFees.selector;
        selectors[4] = handler.mintAndDeposit.selector;
        selectors[5] = handler.withdrawFees.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    function invariant_l1EthFeeConservation() public view {
        uint256 sumAccrued = profile.accruedFees(address(bnb));
        for (uint256 i = 0; i < feeAddrs.length; i++) {
            sumAccrued += profile.accruedFees(feeAddrs[i]);
        }
        assertEq(address(profile).balance, sumAccrued, "L1 ETH balance != sum(accruedFees)");
    }

    function invariant_l1CawDepositConservation() public view {
        assertEq(
            caw.balanceOf(address(profile)),
            profile.cawDepositedByPeer(1),
            "L1 CAW balance != cawDepositedByPeer(1)"
        );
    }

    function invariant_feeCeilingsMonotonicAndBoundCurrentFees() public view {
        assertFalse(handler.ceilingIncreased(), "Fee ceiling increased!");
        assertFalse(handler.aboveCeilingAccepted(), "Fee update above lowered ceiling was accepted!");
        uint256 count = handler.getNetworkCount();
        for (uint256 i = 0; i < count; i++) {
            uint32 nid = handler.networkIds(i);
            CawNetwork memory net = nm.getNetwork(nid);
            assertLe(net.withdrawFee, net.withdrawFeeCeiling, "withdrawFee > ceiling");
            assertLe(net.depositFee, net.depositFeeCeiling, "depositFee > ceiling");
            assertLe(net.authFee, net.authFeeCeiling, "authFee > ceiling");
            assertLe(net.mintFee, net.mintFeeCeiling, "mintFee > ceiling");
        }
    }

    function afterInvariant() public view {
        console2.log("RUN_L1_WD", handler.withdrawCeilingLowerCount(), handler.depositCeilingLowerCount());
        console2.log("RUN_L1_AM", handler.authCeilingLowerCount(), handler.mintCeilingLowerCount());
        console2.log("RUN_L1_REJ", handler.aboveCeilingRejectedCount());
    }

    function invariant_callSummary() public view {
        console2.log("L1 ceiling lowers (w/d):", handler.withdrawCeilingLowerCount(), handler.depositCeilingLowerCount());
        console2.log("L1 ceiling lowers (a/m):", handler.authCeilingLowerCount(), handler.mintCeilingLowerCount());
        console2.log("L1 aboveCeilingRejectedCount:", handler.aboveCeilingRejectedCount());
    }
}
