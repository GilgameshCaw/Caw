// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../contracts/PathwayExpander.sol";

/// @notice Minimal LZ EndpointV2 stub recording the latest applied UlnConfig.
contract MockRealEndpoint {
    bytes public lastConfig;
    uint256 public setConfigCalls;
    bool public shouldRevert;

    function setShouldRevert(bool v) external { shouldRevert = v; }

    function setConfig(address, address, ILzEndpoint.SetConfigParam[] calldata _params) external {
        if (shouldRevert) revert("endpoint setConfig failed");
        setConfigCalls++;
        lastConfig = _params[0].config;
    }
}

/// @notice Compromised-owner / malicious-endpoint attacker that attempts to
///         re-enter PathwayExpander.addDvnToPathway() from inside setConfig()
///         to rewind _dvnEscalationStep (2 -> 1) and desync _ulnConfigHash.
contract ReentrantEndpointAttacker {
    PathwayExpander public expander;
    address public oapp;
    address public realEndpoint;
    address public lib;
    uint32  public eid;

    bytes public cfg0;
    bytes public cfg1Real;
    bytes public cfg2Real;
    bytes public cfg1Fake;
    bytes public cfg2Evil;

    bool public reenterAttempted;

    constructor(
        PathwayExpander _expander,
        address _oapp,
        address _realEndpoint,
        address _lib,
        uint32 _eid
    ) {
        expander = _expander;
        oapp = _oapp;
        realEndpoint = _realEndpoint;
        lib = _lib;
        eid = _eid;
    }

    function configureInitial(bytes calldata _cfg0) external {
        cfg0 = _cfg0;
        expander.configureNewPathway(oapp, realEndpoint, lib, eid, _cfg0);
    }

    function attack(
        bytes calldata _cfg1Real,
        bytes calldata _cfg2Real,
        bytes calldata _cfg1Fake,
        bytes calldata _cfg2Evil
    ) external {
        cfg1Real = _cfg1Real;
        cfg2Real = _cfg2Real;
        cfg1Fake = _cfg1Fake;
        cfg2Evil = _cfg2Evil;

        // Outer call: pass address(this) as malicious endpointAddr at step 0
        expander.addDvnToPathway(oapp, address(this), lib, eid, cfg0, cfg1Fake);
    }

    function setConfig(address, address, ILzEndpoint.SetConfigParam[] calldata) external {
        if (!reenterAttempted) {
            reenterAttempted = true;
            // Re-enter twice on realEndpoint: step 0 -> 1 -> 2 (now locked!)
            expander.addDvnToPathway(oapp, realEndpoint, lib, eid, cfg0, cfg1Real);
            expander.addDvnToPathway(oapp, realEndpoint, lib, eid, cfg1Real, cfg2Real);
        }
    }

    function postRewindOverwrite() external {
        // After outer call overwrites step back to 1 and hash to keccak256(cfg1Fake),
        // call addDvnToPathway a 3rd time to replace DVNs on realEndpoint.
        expander.addDvnToPathway(oapp, realEndpoint, lib, eid, cfg1Fake, cfg2Evil);
    }
}

/// @notice Malicious endpoint that is itself pinned at configureNewPathway and
///         attempts to re-enter addDvnToPathway during setConfig().
contract PinnedReentrantEndpoint {
    PathwayExpander public expander;
    address public oapp;
    address public lib;
    uint32  public eid;
    bytes   public cfg0;
    bytes   public cfg1;
    bool    public armed;

    function configure(
        PathwayExpander _expander,
        address _oapp,
        address _lib,
        uint32 _eid,
        bytes calldata _cfg0,
        bytes calldata _cfg1
    ) external {
        expander = _expander;
        oapp = _oapp;
        lib = _lib;
        eid = _eid;
        cfg0 = _cfg0;
        cfg1 = _cfg1;
        expander.configureNewPathway(oapp, address(this), lib, eid, _cfg0);
    }

    function trigger() external {
        armed = true;
        expander.addDvnToPathway(oapp, address(this), lib, eid, cfg0, cfg1);
    }

    function setConfig(address, address, ILzEndpoint.SetConfigParam[] calldata) external {
        if (armed) {
            armed = false;
            // Attempt re-entry on the same pinned endpoint
            expander.addDvnToPathway(oapp, address(this), lib, eid, cfg0, cfg1);
        }
    }
}

contract PathwayExpanderReentrancyTest is Test {
    address constant OAPP = address(0x1001);
    address constant LIB  = address(0x2002);
    uint32  constant EID  = 40245;

    address constant H1 = address(0x1111);
    address constant H2 = address(0x2222);
    address constant H3 = address(0x3333);
    address constant D4 = address(0x4444);
    address constant D5 = address(0x5555);
    address constant EVIL4 = address(0xE004);
    address constant EVIL5 = address(0xE005);

    function _encodeUln(uint8 threshold, address[] memory optDvns) internal pure returns (bytes memory) {
        PathwayExpander.UlnConfig memory cfg = PathwayExpander.UlnConfig({
            confirmations: 15,
            requiredDVNCount: 0,
            optionalDVNCount: uint8(optDvns.length),
            optionalDVNThreshold: threshold,
            requiredDVNs: new address[](0),
            optionalDVNs: optDvns
        });
        return abi.encode(cfg);
    }

    function _arr3(address a, address b, address c) internal pure returns (address[] memory arr) {
        arr = new address[](3); arr[0] = a; arr[1] = b; arr[2] = c;
    }

    function _arr4(address a, address b, address c, address d) internal pure returns (address[] memory arr) {
        arr = new address[](4); arr[0] = a; arr[1] = b; arr[2] = c; arr[3] = d;
    }

    function _arr5(address a, address b, address c, address d, address e) internal pure returns (address[] memory arr) {
        arr = new address[](5); arr[0] = a; arr[1] = b; arr[2] = c; arr[3] = d; arr[4] = e;
    }

    function test_maliciousEndpoint_reentrancy_cannotUnlockStep2OrReplaceDvn() public {
        MockRealEndpoint realEp = new MockRealEndpoint();
        PathwayExpander expander = new PathwayExpander(address(this));
        ReentrantEndpointAttacker attacker = new ReentrantEndpointAttacker(
            expander, OAPP, address(realEp), LIB, EID
        );
        expander.transferOwnership(address(attacker));

        bytes memory cfg0     = _encodeUln(2, _arr3(H1, H2, H3));
        bytes memory cfg1Real = _encodeUln(3, _arr4(H1, H2, H3, D4));
        bytes memory cfg2Real = _encodeUln(3, _arr5(H1, H2, H3, D4, D5));
        bytes memory cfg1Fake = _encodeUln(3, _arr4(H1, H2, H3, EVIL4));
        bytes memory cfg2Evil = _encodeUln(3, _arr5(H1, H2, H3, EVIL4, EVIL5));

        attacker.configureInitial(cfg0);
        assertEq(expander.dvnEscalationStep(OAPP, LIB, EID), 0);

        // Substituting a malicious endpointAddr must revert immediately
        vm.expectRevert("PathwayExpander: endpoint mismatch");
        attacker.attack(cfg1Real, cfg2Real, cfg1Fake, cfg2Evil);

        assertEq(expander.dvnEscalationStep(OAPP, LIB, EID), 0, "step must remain 0");
        assertEq(realEp.setConfigCalls(), 1, "only initial configureNewPathway call allowed");
    }

    function test_reentrancyGuard_blocksEvenIfPinnedEndpointReenters() public {
        PathwayExpander expander = new PathwayExpander(address(this));
        PinnedReentrantEndpoint pinnedEp = new PinnedReentrantEndpoint();
        expander.transferOwnership(address(pinnedEp));

        bytes memory cfg0 = _encodeUln(2, _arr3(H1, H2, H3));
        bytes memory cfg1 = _encodeUln(3, _arr4(H1, H2, H3, D4));

        pinnedEp.configure(expander, OAPP, LIB, EID, cfg0, cfg1);

        vm.expectRevert("ReentrancyGuard: reentrant call");
        pinnedEp.trigger();
    }

    function test_normalEscalation_step0To1To2_thenLocked_stillWorks() public {
        MockRealEndpoint realEp = new MockRealEndpoint();
        PathwayExpander expander = new PathwayExpander(address(this));

        bytes memory cfg0 = _encodeUln(2, _arr3(H1, H2, H3));
        bytes memory cfg1 = _encodeUln(3, _arr4(H1, H2, H3, D4));
        bytes memory cfg2 = _encodeUln(3, _arr5(H1, H2, H3, D4, D5));
        bytes memory cfg3 = _encodeUln(3, _arr5(H1, H2, H3, D4, EVIL5));

        expander.configureNewPathway(OAPP, address(realEp), LIB, EID, cfg0);
        expander.addDvnToPathway(OAPP, address(realEp), LIB, EID, cfg0, cfg1);
        assertEq(expander.dvnEscalationStep(OAPP, LIB, EID), 1);

        expander.addDvnToPathway(OAPP, address(realEp), LIB, EID, cfg1, cfg2);
        assertEq(expander.dvnEscalationStep(OAPP, LIB, EID), 2);
        assertEq(keccak256(realEp.lastConfig()), keccak256(cfg2));

        // Step 2+ is permanently locked
        vm.expectRevert("PathwayExpander: escalation locked");
        expander.addDvnToPathway(OAPP, address(realEp), LIB, EID, cfg2, cfg3);
    }

    function test_revertRollback_and_noEndpointReconfiguration() public {
        MockRealEndpoint realEp = new MockRealEndpoint();
        MockRealEndpoint otherEp = new MockRealEndpoint();
        PathwayExpander expander = new PathwayExpander(address(this));

        bytes memory cfg0 = _encodeUln(2, _arr3(H1, H2, H3));
        bytes memory cfg1 = _encodeUln(3, _arr4(H1, H2, H3, D4));

        // 1. Zero endpoint rejected at configureNewPathway
        vm.expectRevert("PathwayExpander: zero endpoint");
        expander.configureNewPathway(OAPP, address(0), LIB, EID, cfg0);

        // 2. If setConfig() reverts during configureNewPathway(), state rolls back completely
        realEp.setShouldRevert(true);
        vm.expectRevert("endpoint setConfig failed");
        expander.configureNewPathway(OAPP, address(realEp), LIB, EID, cfg0);
        assertFalse(expander.isPathwayConfigured(OAPP, LIB, EID), "configureNewPathway revert must roll back _pathwayConfigured");

        // Disarm revert and configure cleanly
        realEp.setShouldRevert(false);
        expander.configureNewPathway(OAPP, address(realEp), LIB, EID, cfg0);
        assertTrue(expander.isPathwayConfigured(OAPP, LIB, EID));

        // 3. Reconfiguring the same pathway with a different endpoint reverts
        vm.expectRevert("PathwayExpander: pathway already configured");
        expander.configureNewPathway(OAPP, address(otherEp), LIB, EID, cfg0);

        // 4. If setConfig() reverts during addDvnToPathway(), step & hash roll back completely
        realEp.setShouldRevert(true);
        vm.expectRevert("endpoint setConfig failed");
        expander.addDvnToPathway(OAPP, address(realEp), LIB, EID, cfg0, cfg1);
        assertEq(expander.dvnEscalationStep(OAPP, LIB, EID), 0, "addDvnToPathway revert must roll back step");

        // Subsequent valid call with cfg0 succeeds, proving _ulnConfigHash was also rolled back
        realEp.setShouldRevert(false);
        expander.addDvnToPathway(OAPP, address(realEp), LIB, EID, cfg0, cfg1);
        assertEq(expander.dvnEscalationStep(OAPP, LIB, EID), 1);
    }
}
