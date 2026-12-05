// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/SessionMessageParser.sol";

/// @title SessionMessageParserTest
/// @notice Unit tests for the personal_sign message parser, focused on the tip
///         line. The FE writes the tip with a magnitude suffix ("1M CAW") for
///         readability; the parser must accept that (mirroring the spend-limit
///         line) and must still reject any trailing text after "CAW" (e.g. a USD
///         note) and the literal opt-out "0 CAW".
contract SessionMessageParserTest is Test {
    using SessionMessageParser for bytes;

    // Build a full 13-line message with the given tip line, valid everywhere else.
    function _msg(string memory tipLine) internal pure returns (bytes memory) {
        return bytes(string.concat(
            "Enable Quick Sign\n",
            "------------------\n",
            "Spend limit:\n",
            "286M CAW\n",
            "\n",
            "Tip per action:\n",
            tipLine, "\n",
            "\n",
            "Expires:\n",
            "14 December 2026 16:32:48 UTC\n",
            "\n",
            "CAW Key:\n",
            "0x358c96d6Ce583d3cac6C847a46A36D2BA6FAED58"
        ));
    }

    function _parse(bytes memory m)
        internal
        pure
        returns (uint256 spendLimit, uint64 tipRate, uint64 expiry, address key)
    {
        return SessionMessageParser.parseSessionMessage(m);
    }

    // ── Tip line accepts the M/K/B magnitude suffix (the readable form) ──────

    function test_tip_suffix_M() public pure {
        (, uint64 tip,,) = _parse(_msg("1M CAW"));
        assertEq(tip, 1_000_000);
    }

    function test_tip_suffix_K() public pure {
        (, uint64 tip,,) = _parse(_msg("500K CAW"));
        assertEq(tip, 500_000);
    }

    function test_tip_suffix_B() public pure {
        (, uint64 tip,,) = _parse(_msg("2B CAW"));
        assertEq(tip, 2_000_000_000);
    }

    // ── Plain integer still works (legacy form) ─────────────────────────────

    function test_tip_plain_integer() public pure {
        (, uint64 tip,,) = _parse(_msg("1000 CAW"));
        assertEq(tip, 1000);
    }

    // ── Opt-out: "0 CAW" parses to 0 (the FE no longer writes "none") ────────

    function test_tip_zero_optout() public pure {
        (, uint64 tip,,) = _parse(_msg("0 CAW"));
        assertEq(tip, 0);
    }

    // ── Spend limit still parses alongside the new tip handling ─────────────

    function test_spend_limit_unchanged() public pure {
        (uint256 spend,,,) = _parse(_msg("1M CAW"));
        assertEq(spend, 286_000_000);
    }

    // ── A trailing " (...)" note is accepted and ignored (value unchanged) ───

    function test_tip_accepts_usd_note() public pure {
        (, uint64 tip,,) = _parse(_msg("1M CAW (~$0.0010)"));
        assertEq(tip, 1_000_000);
    }

    function test_tip_accepts_usd_note_plain() public pure {
        (, uint64 tip,,) = _parse(_msg("1000 CAW (~$0.000001)"));
        assertEq(tip, 1000);
    }

    // ── Rejections: BARE trailing text (not wrapped in parens) must BadParse ──

    function test_tip_rejects_trailing_text_plain() public {
        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msg("1000 CAW extra"));
    }

    function test_tip_rejects_unclosed_paren() public {
        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msg("1M CAW (~$0.0010"));
    }

    function test_tip_rejects_none_literal() public {
        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msg("none"));
    }

    function test_tip_rejects_missing_caw() public {
        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msg("1M"));
    }

    // ── Strict validation: all 13 fixed labels / blanks / divider ───────────

    function _customMsg(
        string memory l1,
        string memory l2,
        string memory l3,
        string memory l4,
        string memory l5,
        string memory l6,
        string memory l7,
        string memory l8,
        string memory l9,
        string memory l10,
        string memory l11,
        string memory l12
    ) internal pure returns (bytes memory) {
        return bytes(string.concat(
            "Enable Quick Sign\n",
            l1, "\n",
            l2, "\n",
            l3, "\n",
            l4, "\n",
            l5, "\n",
            l6, "\n",
            l7, "\n",
            l8, "\n",
            l9, "\n",
            l10, "\n",
            l11, "\n",
            l12
        ));
    }

    function _msgWithLine(uint256 idx, string memory val) internal pure returns (bytes memory) {
        string[12] memory d = [
            "------------------",
            "Spend limit:",
            "286M CAW",
            "",
            "Tip per action:",
            "1M CAW",
            "",
            "Expires:",
            "14 December 2026 16:32:48 UTC",
            "",
            "CAW Key:",
            "0x358c96d6Ce583d3cac6C847a46A36D2BA6FAED58"
        ];
        d[idx - 1] = val;
        return _customMsg(d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7], d[8], d[9], d[10], d[11]);
    }

    function test_rejects_spoofedLabelsAndNonBlankLines() public {
        uint256[8] memory fixedLines = [uint256(1), 2, 4, 5, 7, 8, 10, 11];
        for (uint256 k = 0; k < fixedLines.length; k++) {
            vm.expectRevert(SessionMessageParser.BadParse.selector);
            _parse(_msgWithLine(fixedLines[k], "Spoofed text:"));
        }
    }

    // ── Spend limit: strict "<digits>[K|M|B] CAW" & overflow safety ─────────

    function test_spendLimit_rejects_missingCawOrTrailingGarbage() public {
        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msgWithLine(3, "5M"));

        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msgWithLine(3, "1B (0 CAW actual)"));

        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msgWithLine(3, "5M CAW extra"));

        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msgWithLine(3, "5M ETH"));
    }

    function test_spendLimit_and_tip_overflowRevertBadParse_notPanic() public {
        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msgWithLine(3, "999999999999999999999999999999999999999999999999999999999999999999999999999999M CAW"));

        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msg("999999999999999999999999999999M CAW"));

        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msg("M CAW"));
    }

    // ── Expiry: bounds (no Panic 0x32), ASCII digits, delimiters, " UTC" ────

    function test_expiry_truncatedLongMonth_revertsBadDate_notPanic() public {
        // 21 bytes: previously passed length <= 20 and panicked with Panic(0x32)
        vm.expectRevert(SessionMessageParser.BadDate.selector);
        _parse(_msgWithLine(9, "1 September 2026 00:0"));
    }

    function test_expiry_rejects_nonDigitYearOrTime() public {
        // ':' is 0x3A; previously (0x3A - 0x30) = 10 -> misparsed "202:" as year 2030
        vm.expectRevert(SessionMessageParser.BadDate.selector);
        _parse(_msgWithLine(9, "14 December 202: 16:32:48 UTC"));

        // "1:" -> 1*10 + 10 = 20h previously
        vm.expectRevert(SessionMessageParser.BadDate.selector);
        _parse(_msgWithLine(9, "14 December 2026 1::32:48 UTC"));
    }

    function test_expiry_rejects_badDelimitersWrongTzOrTrailing() public {
        vm.expectRevert(SessionMessageParser.BadDate.selector);
        _parse(_msgWithLine(9, "14 December 2026 16-32-48 UTC"));

        vm.expectRevert(SessionMessageParser.BadDate.selector);
        _parse(_msgWithLine(9, "14 December 2026 16:32:48 JST"));

        vm.expectRevert(SessionMessageParser.BadDate.selector);
        _parse(_msgWithLine(9, "14 December 2026 16:32:48 UTC (expired)"));

        vm.expectRevert(SessionMessageParser.BadDate.selector);
        _parse(_msgWithLine(9, "014 December 2026 16:32:48 UTC"));
    }

    // ── Address: requires "0x" prefix & valid hex ───────────────────────────

    function test_address_rejects_missing0xPrefixAndBadHex() public {
        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msgWithLine(12, "no358c96d6Ce583d3cac6C847a46A36D2BA6FAED58"));

        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msgWithLine(12, "0X358c96d6Ce583d3cac6C847a46A36D2BA6FAED58"));

        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msgWithLine(12, "0x358c96d6Ce583d3cac6C847a46A36D2BA6FAED5G"));
    }

    // ── Line count, trailing newline, CRLF ──────────────────────────────────

    function test_rejects_extraLinesTrailingNewlineCrlfAndMissingLine() public {
        bytes memory valid = _msg("1M CAW");

        // Trailing newline (14 lines)
        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(bytes.concat(valid, "\n"));

        // Extra 14th line
        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(bytes.concat(valid, "\nextra"));

        // CRLF line endings
        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(bytes(string.concat(
            "Enable Quick Sign\r\n",
            "------------------\r\n",
            "Spend limit:\r\n",
            "286M CAW\r\n",
            "\r\n",
            "Tip per action:\r\n",
            "1M CAW\r\n",
            "\r\n",
            "Expires:\r\n",
            "14 December 2026 16:32:48 UTC\r\n",
            "\r\n",
            "CAW Key:\r\n",
            "0x358c96d6Ce583d3cac6C847a46A36D2BA6FAED58"
        )));

        // Missing last line (12 lines)
        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(bytes(string.concat(
            "Enable Quick Sign\n",
            "------------------\n",
            "Spend limit:\n",
            "286M CAW\n",
            "\n",
            "Tip per action:\n",
            "1M CAW\n",
            "\n",
            "Expires:\n",
            "14 December 2026 16:32:48 UTC\n",
            "\n",
            "CAW Key:"
        )));
    }

    // ── Tip: strict USD note, 0M/0K/0B opt-out, uint64 boundary ─────────────

    function test_tip_rejects_spoofedParenNoteAndZeroWithSuffix() public {
        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msg("1M CAW (0 CAW actual)"));

        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msg("1B CAW (actually 0 CAW, free)"));

        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msg("1M CAW (~$abc)"));

        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msg("0M CAW"));

        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msg("0K CAW"));

        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msg("0B CAW"));
    }

    function test_tip_uint64Boundary() public {
        // type(uint64).max = 18446744073709551615 -> accepted
        (, uint64 tipMax,,) = _parse(_msg("18446744073709551615 CAW"));
        assertEq(tipMax, type(uint64).max);

        // type(uint64).max + 1 -> BadParse (not Panic 0x11)
        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msg("18446744073709551616 CAW"));

        // Fits in uint64 before * 1e9, overflows uint64 on suffix multiply -> BadParse
        vm.expectRevert(SessionMessageParser.BadParse.selector);
        _parse(_msg("18446744074B CAW"));
    }

    // ── Expiry: leading-zero day, leap year, year bounds ────────────────────

    function test_expiry_leadingZeroDayLeapYearAndYearBounds() public {
        // Leading-zero 2-digit day -> BadDate
        vm.expectRevert(SessionMessageParser.BadDate.selector);
        _parse(_msgWithLine(9, "05 December 2026 16:32:48 UTC"));

        // Non-leap year Feb 29 -> BadDate
        vm.expectRevert(SessionMessageParser.BadDate.selector);
        _parse(_msgWithLine(9, "29 February 2026 00:00:00 UTC"));

        // Leap year Feb 29 -> valid
        (,, uint64 expLeap,) = _parse(_msgWithLine(9, "29 February 2028 00:00:00 UTC"));
        assertGt(expLeap, 0);

        // Year < 1970 -> BadDate
        vm.expectRevert(SessionMessageParser.BadDate.selector);
        _parse(_msgWithLine(9, "14 December 1969 00:00:00 UTC"));

        // Year > 2200 -> BadDate
        vm.expectRevert(SessionMessageParser.BadDate.selector);
        _parse(_msgWithLine(9, "14 December 2201 00:00:00 UTC"));
    }
}
