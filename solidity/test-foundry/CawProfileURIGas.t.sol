// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../contracts/CawFontDataA.sol";
import "../contracts/CawFontDataB.sol";
import "../contracts/CawProfileURI.sol";

contract CawProfileURISvgHarness is CawProfileURI {
  constructor(address a, address b) CawProfileURI(a, b) {}

  function rawSvg(string memory name) external view returns (bytes memory) {
    bytes memory nameBytes = bytes(name);
    (uint8[] memory tokenSlots, uint256 tokenCount, uint256 advUpem) = _tokenize(nameBytes);
    (uint256 fontSize, uint256 xpercentE2, uint256 yposition) = _computeParams(nameBytes, advUpem, tokenCount);
    return _buildSvg(name, tokenSlots, tokenCount, fontSize, xpercentE2, yposition);
  }

  function copyBytesExternal(
    bytes memory dst,
    uint256 dstOff,
    bytes memory src,
    uint256 srcOff,
    uint256 len
  ) external pure returns (bytes memory) {
    _copyBytes(dst, dstOff, src, srcOff, len);
    return dst;
  }
}

/// @notice Regression, gas benchmark, and SVG-structure suite for CawProfileURI.generate().
///         Validates:
///           1. Long valid usernames (50, 100, and 255 chars — permitted by
///              CawProfileMinter.isValidUsername) including worst-case glyph sizes and
///              all-54-slot diversity render well within a 30M RPC eth_call gas budget.
///           2. Each font data contract's DATA() getter is called at most once per generate().
///           3. Generated SVG uses `<defs><path id="gN" .../></defs>` + `<g ...><use href="#gN" .../></g>`
///              preserving identical geometry, transforms, and styling, and empty-token inputs
///              match unmodified master byte-for-byte.
contract CawProfileURIGasTest is Test {
  CawFontDataA internal fontA;
  CawFontDataB internal fontB;
  CawProfileURI internal uri;

  // Baseline keccak256 from unmodified master (97cd13f3) for unsupported-only chars (0 tokens).
  bytes32 internal constant MASTER_UNSUPPORTED_HASH =
    0x5db890cf32bdcf196bd1913a37995d13e54b1b1f90c876b4718f940e03dedb93;

  function setUp() public {
    fontA = new CawFontDataA();
    fontB = new CawFontDataB();
    uri = new CawProfileURI(address(fontA), address(fontB));
  }

  function _repeat(bytes1 ch, uint256 len) internal pure returns (string memory) {
    bytes memory out = new bytes(len);
    for (uint256 i = 0; i < len; i++) {
      out[i] = ch;
    }
    return string(out);
  }

  function _countOccurrences(bytes memory haystack, bytes memory needle) internal pure returns (uint256 count) {
    if (needle.length == 0 || needle.length > haystack.length) return 0;
    uint256 limit = haystack.length - needle.length;
    for (uint256 i = 0; i <= limit; i++) {
      bool ok = true;
      for (uint256 j = 0; j < needle.length; j++) {
        if (haystack[i + j] != needle[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        count++;
        i += needle.length - 1;
      }
    }
  }

  function test_gas_10_chars() public view {
    uint256 g0 = gasleft();
    string memory res = uri.generate(_repeat("a", 10));
    uint256 g = g0 - gasleft();
    console2.log("gas_10_a", g);
    assertGt(bytes(res).length, 0);
    assertLt(g, 1_500_000, "10-char gas too high");
  }

  function test_gas_50_chars() public view {
    uint256 g0 = gasleft();
    string memory res = uri.generate(_repeat("a", 50));
    uint256 g = g0 - gasleft();
    console2.log("gas_50_a", g);
    assertGt(bytes(res).length, 0);
    assertLt(g, 3_500_000, "50-char gas too high");
  }

  function test_gas_100_chars() public view {
    uint256 g0 = gasleft();
    string memory res = uri.generate(_repeat("a", 100));
    uint256 g = g0 - gasleft();
    console2.log("gas_100_a", g);
    assertGt(bytes(res).length, 0);
    assertLt(g, 7_000_000, "100-char gas too high");
  }

  function test_gas_255_chars_a() public view {
    string memory name255 = _repeat("a", 255);
    uint256 g0 = gasleft();
    string memory res = uri.generate{gas: 30_000_000}(name255);
    uint256 g = g0 - gasleft();
    console2.log("gas_255_a", g);
    assertGt(bytes(res).length, 0);
    assertLt(g, 15_000_000, "255-char 'a' should stay well below 30M eth_call limit");
  }

  function test_gas_255_chars_m_worstBase() public view {
    // 'm' (slot 22) has the largest base glyph path (766 bytes).
    string memory name255 = _repeat("m", 255);
    uint256 g0 = gasleft();
    string memory res = uri.generate{gas: 30_000_000}(name255);
    uint256 g = g0 - gasleft();
    console2.log("gas_255_m", g);
    assertGt(bytes(res).length, 0);
    assertLt(g, 15_000_000, "255-char 'm' should stay well below 30M eth_call limit");
  }

  function test_gas_255_chars_g_ligatureHeavy() public view {
    // 'gg' (slot 53, fontDataB) has the largest ligature path (1647 bytes).
    string memory name255 = _repeat("g", 255);
    uint256 g0 = gasleft();
    string memory res = uri.generate{gas: 30_000_000}(name255);
    uint256 g = g0 - gasleft();
    console2.log("gas_255_g", g);
    assertGt(bytes(res).length, 0);
    assertLt(g, 15_000_000, "255-char 'g' should stay well below 30M eth_call limit");
  }

  function test_gas_255_chars_all54SlotsDiversity() public {
    // Exercises all 36 base chars + all 18 ligatures (both fontDataA and fontDataB),
    // padded to the maximum valid username length (255 chars; 195 tokens due to ligatures).
    bytes memory seed = bytes(
      "0123456789abcdefghijklmnopqrstuvwxyz"
      "ffifflfiflfffjfrfufyllthtitrtttytetogg"
    );
    bytes memory full = new bytes(255);
    for (uint256 i = 0; i < 255; i++) {
      full[i] = seed[i % seed.length];
    }
    string memory name = string(full);
    uint256 g0 = gasleft();
    string memory res = uri.generate{gas: 30_000_000}(name);
    uint256 g = g0 - gasleft();
    console2.log("gas_255_all54", g);
    assertGt(bytes(res).length, 0);
    assertLt(g, 25_000_000, "255-char all-54-slot diversity case must stay below 30M budget");

    // Verify all 54 glyph slots (g0..g53, including slot 49 'tt') are emitted once in <defs>
    // via a single O(|svg|) scan for '<path id="g'.
    CawProfileURISvgHarness harness = new CawProfileURISvgHarness(address(fontA), address(fontB));
    bytes memory svg = harness.rawSvg(name);
    uint64 seenMask = 0;
    uint256 defsCount = 0;
    uint256 limit = svg.length - 14;
    for (uint256 i = 0; i < limit; ) {
      if (
        svg[i] == "<" && svg[i + 1] == "p" && svg[i + 2] == "a" && svg[i + 3] == "t" &&
        svg[i + 4] == "h" && svg[i + 5] == " " && svg[i + 6] == "i" && svg[i + 7] == "d" &&
        svg[i + 8] == "=" && svg[i + 9] == '"' && svg[i + 10] == "g"
      ) {
        uint64 slot = uint64(uint8(svg[i + 11]) - 48);
        if (svg[i + 12] != '"') {
          slot = slot * 10 + uint64(uint8(svg[i + 12]) - 48);
        }
        uint64 bit = uint64(1) << slot;
        assertEq(seenMask & bit, 0, "duplicate glyph slot def");
        seenMask |= bit;
        unchecked { ++defsCount; i += 12; }
      } else {
        unchecked { ++i; }
      }
    }
    assertEq(defsCount, 54, "expected 54 unique glyph defs");
    assertEq(seenMask, (uint64(1) << 54) - 1, "not all 54 glyph slots covered");
  }

  function test_dataCallCount_fontAOnly() public {
    bytes memory dataCall = abi.encodeCall(ICawFontData.DATA, ());
    vm.expectCall(address(fontA), dataCall, 1);
    vm.expectCall(address(fontB), dataCall, 0);
    uint256 g0 = gasleft();
    uri.generate("alice");
    console2.log("gas_alice", g0 - gasleft());
  }

  function test_dataCallCount_fontBOnly() public {
    // "gg" tokenizes to single ligature slot 53 (in fontDataB).
    bytes memory dataCall = abi.encodeCall(ICawFontData.DATA, ());
    vm.expectCall(address(fontA), dataCall, 0);
    vm.expectCall(address(fontB), dataCall, 1);
    uri.generate("gg");
  }

  function test_dataCallCount_mixed100() public {
    bytes memory dataCall = abi.encodeCall(ICawFontData.DATA, ());
    string memory mixed = "official0123456789fluffyaffluentggthsttrtwtetogg01official0123456789fluffyaffluentggthsttrtwtetogg01";
    vm.expectCall(address(fontA), dataCall, 1);
    vm.expectCall(address(fontB), dataCall, 1);
    uri.generate(mixed);
  }

  function test_dataCallCount_unsupportedOnly() public {
    bytes memory dataCall = abi.encodeCall(ICawFontData.DATA, ());
    vm.expectCall(address(fontA), dataCall, 0);
    vm.expectCall(address(fontB), dataCall, 0);
    string memory res = uri.generate("---");
    assertEq(keccak256(bytes(res)), MASTER_UNSUPPORTED_HASH, "0-token URI must match master byte-for-byte");
  }

  function test_svgStructure_and_edgeCases() public {
    // Verify valid data URI prefix for key reference names (single-char override 'f',
    // ligatures across fontDataA and fontDataB, all 36 base chars).
    string[6] memory names = ["f", "alice", "official", "affluent", "fluffy", "gg"];
    bytes memory prefix = bytes("data:application/json;base64,");
    for (uint256 i = 0; i < names.length; i++) {
      bytes memory out = bytes(uri.generate(names[i]));
      assertGt(out.length, prefix.length);
      for (uint256 j = 0; j < prefix.length; j++) {
        assertEq(out[j], prefix[j], "missing data URI prefix");
      }
    }

    // Verify SVG <defs>/<use> deduplication and shared <g> styling directly.
    CawProfileURISvgHarness harness = new CawProfileURISvgHarness(address(fontA), address(fontB));
    bytes memory svgAA = harness.rawSvg("aa");
    // 'a' is slot 10: defined once in <defs>, referenced twice via <use>.
    assertEq(_countOccurrences(svgAA, bytes('<path id="g10" d="')), 1, "slot 10 should be defined once");
    assertEq(_countOccurrences(svgAA, bytes('<use href="#g10" transform="translate(')), 2, "slot 10 should be used twice");
    assertEq(
      _countOccurrences(
        svgAA,
        bytes('</defs><g fill="rgb(235,192,70)" stroke="rgb(235,192,70)" stroke-width="50" stroke-linejoin="round" stroke-linecap="round">')
      ),
      1,
      "shared glyph style group missing"
    );

    bytes memory svgOfficial = harness.rawSvg("official");
    // "official" contains trigram "ffi" (slot 39, fontDataB) and base chars (fontDataA).
    assertEq(_countOccurrences(svgOfficial, bytes("<title>official</title>")), 1, "missing title");
    assertEq(_countOccurrences(svgOfficial, bytes('<path id="g39" d="')), 1, "ffi ligature def missing");
    assertEq(_countOccurrences(svgOfficial, bytes('<use href="#g39" transform="translate(')), 1, "ffi ligature use missing");
    assertEq(_countOccurrences(svgOfficial, bytes("</linearGradient></defs></svg>")), 1, "missing closing svg");

    // Empty name still reverts.
    vm.expectRevert("empty name");
    uri.generate("");

    // Constructor zero-address guards still hold.
    vm.expectRevert("data addr 0");
    new CawProfileURI(address(0), address(fontB));
    vm.expectRevert("data addr 0");
    new CawProfileURI(address(fontA), address(0));
  }

  function test_boundaries_singleChar_slots_ligatures_mixed() public {
    CawProfileURISvgHarness harness = new CawProfileURISvgHarness(address(fontA), address(fontB));

    // Single-char boundaries: '0' (slot 0, fontDataA start), 'a' (slot 10), 'f' (override), 'z' (slot 35).
    string[4] memory singles = ["0", "a", "f", "z"];
    for (uint256 i = 0; i < singles.length; i++) {
      bytes memory svg = harness.rawSvg(singles[i]);
      assertGt(svg.length, 0);
      assertEq(_countOccurrences(svg, bytes("<use href=\"#g")), 1, "single char must emit 1 use");
      assertEq(_countOccurrences(svg, bytes("<path id=\"g")), 1, "single char must emit 1 def");
    }

    // Slot-table & data-contract split boundaries:
    //   slot 0  = '0'   (fontDataA start, offset 0)
    //   slot 38 = 'ff'  (DATA_A_LAST_SLOT, fontDataA end)
    //   slot 39 = 'ffi' (DATA_A_LAST_SLOT + 1, fontDataB start, local offset 0)
    //   slot 53 = 'gg'  (last slot, fontDataB end)
    bytes memory svgSlot0 = harness.rawSvg("0");
    assertEq(_countOccurrences(svgSlot0, bytes('<path id="g0" d="')), 1, "slot 0 def missing");

    bytes memory svgSlot38 = harness.rawSvg("ff");
    assertEq(_countOccurrences(svgSlot38, bytes('<path id="g38" d="')), 1, "slot 38 (fontA last) def missing");

    bytes memory svgSlot39 = harness.rawSvg("ffi");
    assertEq(_countOccurrences(svgSlot39, bytes('<path id="g39" d="')), 1, "slot 39 (fontB first) def missing");

    bytes memory svgSlot53 = harness.rawSvg("gg");
    assertEq(_countOccurrences(svgSlot53, bytes('<path id="g53" d="')), 1, "slot 53 (fontB last) def missing");

    // Ligature boundary & tie-break: 'ffy' prefers f (slot 15) + fy (slot 44), not ff (slot 38) + y (slot 34).
    bytes memory svgFfy = harness.rawSvg("ffy");
    assertEq(_countOccurrences(svgFfy, bytes('<use href="#g15"')), 1, "ffy should emit f");
    assertEq(_countOccurrences(svgFfy, bytes('<use href="#g44"')), 1, "ffy should emit fy");
    assertEq(_countOccurrences(svgFfy, bytes('<use href="#g38"')), 0, "ffy must not emit ff");

    // Odd-length ligature run: 'ggg' -> gg (slot 53) + g (slot 16).
    bytes memory svgGgg = harness.rawSvg("ggg");
    assertEq(_countOccurrences(svgGgg, bytes('<use href="#g53"')), 1, "ggg should emit gg");
    assertEq(_countOccurrences(svgGgg, bytes('<use href="#g16"')), 1, "ggg should emit trailing g");

    // Character-class transitions & unsupported chars at start/middle/end: "-a-0-ffi-gg-".
    bytes memory svgMixed = harness.rawSvg("-a-0-ffi-gg-");
    assertEq(_countOccurrences(svgMixed, bytes('<use href="#g10"')), 1, "mixed missing a");
    assertEq(_countOccurrences(svgMixed, bytes('<use href="#g0"')), 1, "mixed missing 0");
    assertEq(_countOccurrences(svgMixed, bytes('<use href="#g39"')), 1, "mixed missing ffi");
    assertEq(_countOccurrences(svgMixed, bytes('<use href="#g53"')), 1, "mixed missing gg");
    assertEq(_countOccurrences(svgMixed, bytes("<use href=\"#g")), 4, "mixed must skip unsupported chars");
  }

  function test_copyBytes_boundaries_and_oob() public {
    CawProfileURISvgHarness harness = new CawProfileURISvgHarness(address(fontA), address(fontB));

    // Build deterministic 96-byte source with unique bytes.
    bytes memory src = new bytes(96);
    for (uint256 i = 0; i < 96; i++) {
      src[i] = bytes1(uint8(i + 1));
    }

    // Test lengths across 32-byte word boundaries: 0, 1, 31, 32, 33, 63, 64, 65.
    uint256[8] memory lens = [uint256(0), 1, 31, 32, 33, 63, 64, 65];
    uint256[3] memory offsets = [uint256(0), 5, 17];

    for (uint256 li = 0; li < lens.length; li++) {
      uint256 len = lens[li];
      for (uint256 oi = 0; oi < offsets.length; oi++) {
        uint256 srcOff = offsets[oi];
        uint256 dstOff = offsets[oi] + 3; // non-aligned dst offset

        // Fill dst with 0xAA canary bytes so any overwrite outside [dstOff, dstOff+len) is caught.
        bytes memory dst = new bytes(dstOff + len + 7);
        for (uint256 k = 0; k < dst.length; k++) dst[k] = 0xAA;

        bytes memory out = harness.copyBytesExternal(dst, dstOff, src, srcOff, len);
        for (uint256 k = 0; k < dstOff; k++) {
          assertEq(out[k], bytes1(0xAA), "corrupted canary before dstOff");
        }
        for (uint256 k = 0; k < len; k++) {
          assertEq(out[dstOff + k], src[srcOff + k], "copied byte mismatch");
        }
        for (uint256 k = dstOff + len; k < out.length; k++) {
          assertEq(out[k], bytes1(0xAA), "corrupted canary after dstOff+len");
        }
      }
    }

    // OOB reverts: src overflow & dst overflow.
    bytes memory small = new bytes(10);
    vm.expectRevert("copy oob");
    harness.copyBytesExternal(small, 0, small, 5, 6);
    vm.expectRevert("copy oob");
    harness.copyBytesExternal(small, 5, small, 0, 6);
  }
}
