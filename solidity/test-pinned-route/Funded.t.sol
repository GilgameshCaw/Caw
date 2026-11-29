// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {CawProfile} from "../contracts/CawProfile.sol";
import {CawProfileLedger} from "../contracts/CawProfileLedger.sol";
import {PathwayExpander} from "../contracts/PathwayExpander.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Origin} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";

struct Log {
    bytes32[] topics;
    bytes data;
    address emitter;
}

interface Vm {
    function createSelectFork(string calldata, uint256) external returns (uint256);
    function selectFork(uint256) external;
    function prank(address) external;
    function recordLogs() external;
    function getRecordedLogs() external returns (Log[] memory);
    function expectRevert() external;
}

struct Config {
    uint64 confirmations;
    uint8 requiredCount;
    uint8 optionalCount;
    uint8 threshold;
    address[] required;
    address[] optional;
}

struct Default {
    uint32 eid;
    Config config;
}

interface Library {
    function owner() external view returns (address);
    function setDefaultUlnConfigs(Default[] calldata) external;
    function verify(bytes calldata, bytes32, uint64) external;
    function commitVerification(bytes calldata, bytes32) external;
}

interface Endpoint {
    function owner() external view returns (address);
    function getSendLibrary(address, uint32) external view returns (address);
    function getReceiveLibrary(address, uint32) external view returns (address, bool);
    function blockedLibrary() external view returns (address);
    function setDefaultSendLibrary(uint32, address) external;
    function setDefaultReceiveLibrary(uint32, address, uint256) external;
    function lzReceive(Origin calldata, address, bytes32, bytes calldata, bytes calldata) external payable;
}

interface Router {
    function swapExactETHForTokens(uint256, address[] calldata, address, uint256)
        external
        payable
        returns (uint256[] memory);
}

// This regression targets the library selection API proposed in #276.
interface Pinning {
    function pinSendLibrary(address, address, uint32, address) external;
    function pinReceiveLibrary(address, address, uint32, address) external;
}

// Test-only workers acknowledge the exact packet observed by this runner.
contract LocalWorker {
    address immutable runner = msg.sender;

    function attest(Library lib, bytes calldata header, bytes32 hash) external {
        require(msg.sender == runner);
        lib.verify(header, hash, 12);
    }

    fallback(bytes calldata) external returns (bytes memory) {
        return abi.encode(uint256(0));
    }
}

contract FundedTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    Endpoint constant ep = Endpoint(0x1a44076050125825900e736c501f859c50fE728c);
    IERC20 constant caw = IERC20(0xf3b9569F82B18aEf890De263B84189bd33EBe452);
    uint256 constant amount = 1000 ether;
    address constant holder = address(0xCa070001);
    uint256 ethFork;
    uint256 baseFork;
    CawProfile profile;
    CawProfileLedger ledger;
    PathwayExpander ethExp;
    PathwayExpander baseExp;

    struct Side {
        address send;
        address recv;
        LocalWorker a;
        LocalWorker b;
    }
    Side eth;
    Side base;
    event log_named_uint(string name, uint256 value);
    receive() external payable {}

    // Zero-fee network and unrestricted test minter. Base action submission
    // is a fixture; both balance accounting and message handling are upstream.
    fallback(bytes calldata) external returns (bytes memory) {
        return abi.encode(uint256(0), address(0));
    }

    function configure(PathwayExpander exp, address app, uint32 eid) internal returns (Side memory s) {
        s.a = new LocalWorker();
        s.b = new LocalWorker();
        address[] memory w = new address[](3);
        w[0] = address(s.a);
        w[1] = address(s.b);
        w[2] = address(new LocalWorker());
        for (uint256 i = 0; i < 3; i++) {
            for (uint256 j = i + 1; j < 3; j++) {
                if (w[i] > w[j]) (w[i], w[j]) = (w[j], w[i]);
            }
        }
        bytes memory config = abi.encode(Config(12, 255, 3, 2, new address[](0), w));
        s.send = ep.getSendLibrary(app, eid);
        (s.recv,) = ep.getReceiveLibrary(app, eid);
        exp.configureNewPathway(app, address(ep), s.send, eid, config);
        exp.configureNewPathway(app, address(ep), s.recv, eid, config);
        Pinning(address(exp)).pinSendLibrary(app, address(ep), eid, s.send);
        Pinning(address(exp)).pinReceiveLibrary(app, address(ep), eid, s.recv);
        exp.renounceOwnership();
        require(exp.owner() == address(0));
        Default[] memory d = new Default[](1);
        address[] memory other = new address[](1);
        other[0] = address(new LocalWorker());
        d[0] = Default(eid, Config(42, 1, 0, 0, other, new address[](0)));
        address own = Library(s.send).owner();
        vm.prank(own);
        Library(s.send).setDefaultUlnConfigs(d);
        own = Library(s.recv).owner();
        vm.prank(own);
        Library(s.recv).setDefaultUlnConfigs(d);
        own = ep.owner();
        address blocked = ep.blockedLibrary();
        vm.prank(own);
        ep.setDefaultSendLibrary(eid, blocked);
        vm.prank(own);
        ep.setDefaultReceiveLibrary(eid, blocked, 0);
        require(ep.getSendLibrary(app, eid) == s.send, "send library changed");
        (address selected, bool inherited) = ep.getReceiveLibrary(app, eid);
        require(!inherited && selected == s.recv, "receive library changed");
    }

    function packet() internal returns (bytes memory) {
        Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter == address(ep) && logs[i].topics[0] == keccak256("PacketSent(bytes,bytes,address)")) {
                (bytes memory data,,) = abi.decode(logs[i].data, (bytes, bytes, address));
                return data;
            }
        }
        revert("missing PacketSent");
    }

    function deliver(bytes calldata data, bool toEth) external {
        require(msg.sender == address(this));
        Side memory s = toEth ? eth : base;
        bytes calldata header = data[:81];
        bytes32 hash = keccak256(data[81:]);
        Library lib = Library(s.recv);
        s.a.attest(lib, header, hash);
        vm.expectRevert();
        lib.commitVerification(header, hash);
        s.b.attest(lib, header, hash);
        lib.commitVerification(header, hash);
        Origin memory origin = Origin(uint32(bytes4(data[9:13])), bytes32(data[13:45]), uint64(bytes8(data[1:9])));
        ep.lzReceive(origin, address(uint160(uint256(bytes32(data[49:81])))), bytes32(data[81:113]), data[113:], "");
    }

    function testFundedClaim() external {
        ethFork = vm.createSelectFork("https://eth.drpc.org", 26521028);
        ethExp = new PathwayExpander(address(this));
        profile = new CawProfile(
            address(caw),
            address(0),
            address(0),
            address(this),
            address(ep),
            30101,
            address(0),
            address(0),
            address(ethExp),
            address(this)
        );
        baseFork = vm.createSelectFork("https://base-rpc.publicnode.com", 63831317);
        baseExp = new PathwayExpander(address(this));
        ledger = new CawProfileLedger(
            30101, address(ep), address(0), address(profile), address(this), address(1), false, address(baseExp)
        );
        base = configure(baseExp, address(ledger), 30101);
        vm.selectFork(ethFork);
        ethExp.addPeer(address(profile), 30184, bytes32(uint256(uint160(address(ledger)))));
        eth = configure(ethExp, address(profile), 30184);
        profile.mint(1, holder, "localholder", 1, 0);
        require(profile.ownerOf(1) == holder);
        address[] memory path = new address[](2);
        path[0] = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
        path[1] = address(caw);
        Router(0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D).swapExactETHForTokens{value: 0.1 ether}(
            amount, path, address(this), block.timestamp
        );
        caw.approve(address(profile), amount);
        vm.recordLogs();
        profile.depositFor{value: 0.1 ether}(1, 1, amount, 30184, 0);
        bytes memory dep = packet();
        require(caw.balanceOf(address(profile)) == amount);
        vm.selectFork(baseFork);
        this.deliver(dep, false);
        require(ledger.cawBalanceOf(1) == amount);
        ledger.withdraw(1, amount);
        uint32[] memory ids = new uint32[](1);
        ids[0] = 1;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = amount;
        vm.recordLogs();
        ledger.setWithdrawable{value: 0.1 ether}(ids, amounts, 0);
        bytes memory credit = packet();
        require(ledger.cawBalanceOf(1) == 0);
        vm.selectFork(ethFork);
        require(profile.withdrawable(1) == 0);
        this.deliver(credit, true);
        require(profile.withdrawable(1) == amount);
        uint256 before_ = caw.balanceOf(holder);
        vm.expectRevert();
        profile.withdraw(1, 1, 0, 0);
        vm.prank(holder);
        profile.withdraw(1, 1, 0, 0);
        uint256 after_ = caw.balanceOf(holder);
        require(after_ - before_ == amount && caw.balanceOf(address(profile)) == 0 && profile.withdrawable(1) == 0);
        require(profile.totalCaw() == 0 && profile.cawDepositedByPeer(30184) == 0, "custody remained");
        vm.prank(holder);
        vm.expectRevert();
        profile.withdraw(1, 1, 0, 0);
        emit log_named_uint("owner CAW before (whole tokens)", before_ / 1 ether);
        emit log_named_uint("owner CAW after (whole tokens)", after_ / 1 ether);
    }
}
