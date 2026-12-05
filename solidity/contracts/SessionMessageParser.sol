// contracts/SessionMessageParser.sol
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

/// @title SessionMessageParser
/// @notice External library for parsing the human-readable personal_sign session
///         message used by `registerSessionPersonal` in CawProfileLedger.
///         Extracted to keep CawProfileLedger under the EIP-170 24,576-byte
///         deployed-bytecode limit. `parseSessionMessage` and `uint2str` are
///         `external` so they live in the library's own deployed bytecode —
///         the consuming contract only carries a small delegatecall stub
///         (~50 bytes per linked function).
///
///         Message format (13 newline-separated lines):
///           Enable Quick Sign
///           ------------------
///           Spend limit:
///           5M CAW
///           (blank)
///           Tip per action:
///           1000 CAW
///           (blank)
///           Expires:
///           25 April 2026 00:00:00 UTC
///           (blank)
///           CAW Key:
///           0x742d...3e
library SessionMessageParser {

  error BadParse();
  error BadDate();

  /// @notice Parse the multi-line session message.
  /// @return spendLimit      Parsed CAW spend limit (whole tokens with M/K/B suffix).
  /// @return perActionTipRate Parsed tip-rate in whole CAW tokens.
  /// @return expiry          Unix timestamp parsed from the human-readable date line.
  /// @return sessionKey      Session key address parsed from the hex line.
  function parseSessionMessage(bytes memory msg_)
    external pure returns (uint256 spendLimit, uint64 perActionTipRate, uint64 expiry, address sessionKey)
  {
    bytes[] memory lines = _splitLines(msg_);
    if (lines.length != 13) revert BadParse();

    // Line 0: "Enable Quick Sign"
    if (keccak256(lines[0]) != keccak256("Enable Quick Sign")) revert BadParse();
    // Line 1: "------------------"
    if (keccak256(lines[1]) != keccak256("------------------")) revert BadParse();
    // Line 2: "Spend limit:"
    if (keccak256(lines[2]) != keccak256("Spend limit:")) revert BadParse();

    // Line 3: "5M CAW"
    spendLimit = _parseSpendLimitValue(lines[3]);

    // Line 4: "" (blank)
    if (lines[4].length != 0) revert BadParse();
    // Line 5: "Tip per action:"
    if (keccak256(lines[5]) != keccak256("Tip per action:")) revert BadParse();

    // Line 6: "1000 CAW"
    perActionTipRate = _parseTipRateValue(lines[6]);

    // Line 7: "" (blank)
    if (lines[7].length != 0) revert BadParse();
    // Line 8: "Expires:"
    if (keccak256(lines[8]) != keccak256("Expires:")) revert BadParse();

    // Line 9: "25 April 2026 00:00:00 UTC"
    expiry = _parseExpiryValue(lines[9]);

    // Line 10: "" (blank)
    if (lines[10].length != 0) revert BadParse();
    // Line 11: "CAW Key:"
    if (keccak256(lines[11]) != keccak256("CAW Key:")) revert BadParse();

    // Line 12: "0x..."
    sessionKey = _parseAddressLine(lines[12]);
  }

  /// @notice Convert a uint256 to its decimal ASCII bytes representation.
  ///         Used by `registerSessionPersonal` to build the EIP-191 prefix.
  function uint2str(uint256 value) external pure returns (bytes memory) {
    if (value == 0) return "0";
    uint256 temp = value;
    uint256 digits;
    while (temp != 0) { digits++; temp /= 10; }
    bytes memory buffer = new bytes(digits);
    while (value != 0) {
      digits--;
      buffer[digits] = bytes1(uint8(48 + value % 10));
      value /= 10;
    }
    return buffer;
  }

  // -------------------------------------------------------------------------
  // Internal helpers (only called within parseSessionMessage chain)
  // -------------------------------------------------------------------------

  /// @dev Parse a tip-rate line like "1000 CAW", "1M CAW", "0 CAW", or with a
  ///      trailing human-readable note "1M CAW (~$0.0010)" → uint64 whole tokens.
  ///      Accepts the same M/K/B magnitude suffix as the spend-limit line so the
  ///      message can stay short, and IGNORES an optional " (...)" note after
  ///      "CAW" (the FE shows a USD estimate there; it does not affect the value).
  ///      Grammar: <digits>[M|K|B]<space>CAW[<space>(...)] . 0 (opt-out) allowed.
  function _parseTipRateValue(bytes memory line) internal pure returns (uint64) {
    if (line.length < 5) revert BadParse();
    uint256 number = 0;
    uint256 i = 0;
    while (i < line.length && line[i] >= 0x30 && line[i] <= 0x39) {
      uint256 digit = uint8(line[i]) - 0x30;
      if (number > (type(uint64).max - digit) / 10) revert BadParse();
      number = number * 10 + digit;
      i++;
    }
    if (i == 0) revert BadParse();
    // Optional magnitude suffix (M/K/B), mirroring _parseSpendLimitValue. A 0
    // value never carries a suffix ("0 CAW"), so this only fires for number > 0.
    if (i < line.length && (line[i] == 'M' || line[i] == 'K' || line[i] == 'B')) {
      if (number == 0) revert BadParse();
      uint256 mult = line[i] == 'M' ? 1_000_000 : (line[i] == 'K' ? 1_000 : 1_000_000_000);
      if (number > type(uint64).max / mult) revert BadParse();
      number = number * mult;
      i++;
    }
    if (number > type(uint64).max) revert BadParse();
    // Require "<space>CAW" at position i.
    if (!(i + 3 < line.length && line[i] == 0x20 &&
          line[i+1] == 'C' && line[i+2] == 'A' && line[i+3] == 'W')) revert BadParse();
    uint256 end = i + 4; // first index after "CAW"
    // Accept either end-of-line, or a strict USD estimate note " (~$<digits>.<digits>)"
    // matching useSessionKey.ts:formatTipCeilingForMessage(). Rejects arbitrary text
    // inside parentheses to prevent wallet-display spoofing (e.g. "(0 CAW actual)").
    if (end != line.length) {
      if (!(
        end + 7 < line.length &&
        line[end] == 0x20 &&
        line[end + 1] == '(' &&
        line[end + 2] == '~' &&
        line[end + 3] == '$' &&
        line[line.length - 1] == ')'
      )) revert BadParse();
      uint256 p = end + 4;
      uint256 intDigits = 0;
      while (p < line.length - 1 && line[p] >= 0x30 && line[p] <= 0x39) {
        intDigits++;
        p++;
      }
      if (intDigits == 0 || p >= line.length - 1 || line[p] != '.') revert BadParse();
      p++; // skip '.'
      uint256 fracDigits = 0;
      while (p < line.length - 1 && line[p] >= 0x30 && line[p] <= 0x39) {
        fracDigits++;
        p++;
      }
      if (fracDigits == 0 || p != line.length - 1) revert BadParse();
    }
    return uint64(number);
  }

  function _splitLines(bytes memory data) internal pure returns (bytes[] memory) {
    // Count newlines
    uint256 count = 1;
    for (uint256 i = 0; i < data.length; i++) {
      if (data[i] == 0x0A) count++;
    }
    bytes[] memory lines = new bytes[](count);
    uint256 lineIdx = 0;
    uint256 start = 0;
    for (uint256 i = 0; i < data.length; i++) {
      if (data[i] == 0x0A) {
        lines[lineIdx] = _slice(data, start, i);
        lineIdx++;
        start = i + 1;
      }
    }
    lines[lineIdx] = _slice(data, start, data.length);
    return lines;
  }

  function _slice(bytes memory data, uint256 from, uint256 to) internal pure returns (bytes memory) {
    bytes memory result = new bytes(to - from);
    for (uint256 i = from; i < to; i++) result[i - from] = data[i];
    return result;
  }

  /// @dev Parse "5M CAW" → 5000000. Grammar: <digits>[K|M|B]<space>CAW (exact).
  function _parseSpendLimitValue(bytes memory line) internal pure returns (uint256) {
    if (line.length < 6) revert BadParse();
    uint256 number = 0;
    uint256 i = 0;
    while (i < line.length && line[i] >= 0x30 && line[i] <= 0x39) {
      uint256 digit = uint8(line[i]) - 0x30;
      if (number > (type(uint256).max - digit) / 10) revert BadParse();
      number = number * 10 + digit;
      i++;
    }
    if (i == 0 || number == 0) revert BadParse();
    if (i + 5 != line.length) revert BadParse();
    if (
      line[i + 1] != 0x20 ||
      line[i + 2] != 'C' ||
      line[i + 3] != 'A' ||
      line[i + 4] != 'W'
    ) revert BadParse();

    uint256 mult;
    if (line[i] == 'M') mult = 1_000_000;
    else if (line[i] == 'K') mult = 1_000;
    else if (line[i] == 'B') mult = 1_000_000_000;
    else revert BadParse();

    if (number > type(uint256).max / mult) revert BadParse();
    return number * mult;
  }

  function _parseDigit(bytes1 b) internal pure returns (uint256) {
    if (b < 0x30 || b > 0x39) revert BadDate();
    return uint8(b) - 0x30;
  }

  /// @dev Parse "25 April 2026 00:00:00 UTC" → unix timestamp
  function _parseExpiryValue(bytes memory line) internal pure returns (uint64) {
    if (line.length <= 20) revert BadDate();
    uint256 i = 0;

    // Day (1-2 ASCII digits, no leading zero — matches Date.getUTCDate())
    if (line[0] == '0') revert BadDate();
    uint256 day = 0;
    while (i < line.length && line[i] >= 0x30 && line[i] <= 0x39) {
      day = day * 10 + (uint8(line[i]) - 0x30);
      i++;
      if (i > 2) revert BadDate();
    }
    if (i == 0 || day < 1 || day > 31) revert BadDate();
    if (i >= line.length || line[i] != 0x20) revert BadDate();
    i++; // skip space

    // Month name
    uint256 monthStart = i;
    while (i < line.length && line[i] != 0x20) i++;
    uint256 month = _parseMonth(_slice(line, monthStart, i));
    if (i >= line.length || line[i] != 0x20) revert BadDate();
    i++; // skip space

    // Remaining must be exact 17 bytes: "YYYY HH:MM:SS UTC"
    if (line.length - i != 17) revert BadDate();

    // Year (4 strict ASCII digits)
    uint256 year = _parseDigit(line[i]) * 1000
      + _parseDigit(line[i + 1]) * 100
      + _parseDigit(line[i + 2]) * 10
      + _parseDigit(line[i + 3]);

    // Delimiters: space after year, ':' between HH:MM:SS, exact " UTC" suffix
    if (
      line[i + 4] != 0x20 ||
      line[i + 7] != ':' ||
      line[i + 10] != ':' ||
      line[i + 13] != 0x20 ||
      line[i + 14] != 'U' ||
      line[i + 15] != 'T' ||
      line[i + 16] != 'C'
    ) revert BadDate();

    // HH:MM:SS (strict ASCII digits)
    uint256 hour   = _parseDigit(line[i + 5]) * 10 + _parseDigit(line[i + 6]);
    uint256 minute = _parseDigit(line[i + 8]) * 10 + _parseDigit(line[i + 9]);
    uint256 second = _parseDigit(line[i + 11]) * 10 + _parseDigit(line[i + 12]);

    // Validate ranges so silent rollover can't extend the user's intended
    // expiry. Without these: "Feb 31" parses fine and rolls into March, or
    // "30:99:99" parses and rolls into the next day + extra hours/minutes.
    // Audit fix: L2 M-4 (range validation).
    if (hour >= 24) revert BadDate();
    if (minute >= 60) revert BadDate();
    if (second >= 60) revert BadDate();
    // Month-aware day bound. 28-day Feb default; +1 for leap years.
    uint8[12] memory daysInMonth = [31,28,31,30,31,30,31,31,30,31,30,31];
    if (_isLeapYear(year)) daysInMonth[1] = 29;
    if (day > uint256(daysInMonth[month - 1])) revert BadDate();
    // Sanity cap on year so the for-loop in _toUnixTimestamp can't be
    // weaponized into a 30M-gas DoS (~10K iterations max from 1970).
    if (year > 2200) revert BadDate();

    return uint64(_toUnixTimestamp(year, month, day, hour, minute, second));
  }

  function _parseMonth(bytes memory m) internal pure returns (uint256) {
    bytes32 h = keccak256(m);
    if (h == keccak256("January"))   return 1;
    if (h == keccak256("February"))  return 2;
    if (h == keccak256("March"))     return 3;
    if (h == keccak256("April"))     return 4;
    if (h == keccak256("May"))       return 5;
    if (h == keccak256("June"))      return 6;
    if (h == keccak256("July"))      return 7;
    if (h == keccak256("August"))    return 8;
    if (h == keccak256("September")) return 9;
    if (h == keccak256("October"))   return 10;
    if (h == keccak256("November"))  return 11;
    if (h == keccak256("December"))  return 12;
    revert BadParse();
  }

  /// @dev Convert date components to unix timestamp (UTC). Only valid for years >= 1970.
  function _toUnixTimestamp(uint256 year, uint256 month, uint256 day, uint256 hour, uint256 minute, uint256 second) internal pure returns (uint256) {
    if (year < 1970) revert BadDate();
    uint256 timestamp = 0;
    // Years
    for (uint256 y = 1970; y < year; y++) {
      timestamp += _isLeapYear(y) ? 366 days : 365 days;
    }
    // Months
    uint8[12] memory daysInMonth = [31,28,31,30,31,30,31,31,30,31,30,31];
    if (_isLeapYear(year)) daysInMonth[1] = 29;
    for (uint256 m = 1; m < month; m++) {
      timestamp += uint256(daysInMonth[m - 1]) * 1 days;
    }
    // Days, hours, minutes, seconds
    timestamp += (day - 1) * 1 days + hour * 1 hours + minute * 1 minutes + second;
    return timestamp;
  }

  function _isLeapYear(uint256 year) internal pure returns (bool) {
    return (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0);
  }

  /// @dev Parse "0x742d...3e" → address
  function _parseAddressLine(bytes memory line) internal pure returns (address) {
    // "0x" + 40 hex chars = 42 bytes
    if (line.length != 42 || line[0] != '0' || line[1] != 'x') revert BadParse();
    bytes memory hexStr = _slice(line, 2, 42);
    return address(uint160(_hexToUint(hexStr)));
  }

  function _hexToUint(bytes memory hexStr) internal pure returns (uint256 result) {
    for (uint256 i = 0; i < hexStr.length; i++) {
      uint8 c = uint8(hexStr[i]);
      uint8 val;
      if (c >= 0x30 && c <= 0x39) val = c - 0x30;
      else if (c >= 0x61 && c <= 0x66) val = c - 0x61 + 10;
      else if (c >= 0x41 && c <= 0x46) val = c - 0x41 + 10;
      else revert BadParse();
      result = result * 16 + val;
    }
  }
}
