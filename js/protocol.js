/*
 * ToneChat protocol (prototype)
 *
 * Physical layer: 17 tones, one symbol every 80 ms.
 *   - SYNC tone (800 Hz) marks the preamble.
 *   - 16 data tones at 1000 + k * 200 Hz (k = 0..15), each carrying one 4-bit nibble.
 *
 * Frame layout (bytes; each byte is sent as two nibbles, high nibble first):
 *   [0]     MAGIC   0x54
 *   [1]     TYPE    1 = HELLO, 2 = DATA, 3 = ACK
 *   [2]     SEQ     0 for HELLO, 1..255 for DATA; ACK echoes the acknowledged SEQ
 *   [3]     LEN     payload length, 0..120
 *   [4..]   PAYLOAD UTF-8 text (HELLO and ACK-of-HELLO carry a display name)
 *   [..+1]  CRC-16/CCITT-FALSE over bytes 0..(end of payload), big-endian
 *
 * On air, each transmission is PREAMBLE_SYMBOLS SYNC symbols followed by the frame nibbles.
 * This is an error-detecting protocol, not an encrypted one.
 */
(function () {
  'use strict';

  var NS = (window.ToneChat = window.ToneChat || {});

  var MAGIC = 0x54;
  var TYPE_HELLO = 1;
  var TYPE_DATA = 2;
  var TYPE_ACK = 3;
  var MAX_PAYLOAD = 120;
  var MAX_NAME = 24;
  var SYMBOL_MS = 80;
  var SYNC_FREQ = 800;
  var TONE_BASE = 1000;
  var TONE_STEP = 200;
  var DATA_SYMBOLS = 16;
  var SYNC = -1;
  var PREAMBLE_SYMBOLS = 8;
  var ACK_TIMEOUT_MS = 4000;
  var MAX_ATTEMPTS = 3;
  var HEADER_BYTES = 4;
  var CRC_BYTES = 2;

  var encoder = new TextEncoder();
  var decoder = new TextDecoder('utf-8');

  function encodeText(text) {
    return encoder.encode(String(text));
  }

  function decodeText(bytes) {
    return decoder.decode(bytes);
  }

  function byteLength(text) {
    return encoder.encode(String(text)).length;
  }

  function crc16(bytes) {
    var crc = 0xFFFF;
    for (var i = 0; i < bytes.length; i++) {
      crc ^= bytes[i] << 8;
      for (var b = 0; b < 8; b++) {
        crc = (crc & 0x8000) ? (((crc << 1) ^ 0x1021) & 0xFFFF) : ((crc << 1) & 0xFFFF);
      }
    }
    return crc;
  }

  function symbolFrequency(sym) {
    return sym === SYNC ? SYNC_FREQ : TONE_BASE + sym * TONE_STEP;
  }

  function dataFrequencies() {
    var freqs = [];
    for (var k = 0; k < DATA_SYMBOLS; k++) {
      freqs.push(TONE_BASE + k * TONE_STEP);
    }
    return freqs;
  }

  function validateName(name) {
    var trimmed = String(name || '').trim();
    if (!trimmed) {
      return 'Please enter a display name.';
    }
    if (Array.from(trimmed).length > MAX_NAME || byteLength(trimmed) > MAX_NAME) {
      return 'Names can be up to 24 characters long.';
    }
    return null;
  }

  function buildFrame(type, seq, payload) {
    var body = payload || new Uint8Array(0);
    if (body.length > MAX_PAYLOAD) {
      throw new Error('Payload too long');
    }
    var end = HEADER_BYTES + body.length;
    var out = new Uint8Array(end + CRC_BYTES);
    out[0] = MAGIC;
    out[1] = type;
    out[2] = seq & 0xFF;
    out[3] = body.length;
    out.set(body, HEADER_BYTES);
    var crc = crc16(out.subarray(0, end));
    out[end] = crc >> 8;
    out[end + 1] = crc & 0xFF;
    return out;
  }

  function bytesToSymbols(bytes) {
    var symbols = [];
    for (var i = 0; i < bytes.length; i++) {
      symbols.push(bytes[i] >> 4, bytes[i] & 0x0F);
    }
    return symbols;
  }

  function buildTransmission(type, seq, payload) {
    var frame = buildFrame(type, seq, payload);
    var symbols = [];
    for (var i = 0; i < PREAMBLE_SYMBOLS; i++) {
      symbols.push(SYNC);
    }
    return symbols.concat(bytesToSymbols(frame));
  }

  /*
   * Incremental frame parser. Feed it one nibble (0..15) at a time.
   * Returns null while more symbols are needed, {frame} when a valid frame is complete,
   * or {error: reason} when the frame is invalid (the parser resets itself).
   */
  function createParser() {
    var high = -1;
    var bytes = [];
    var expected = 0;

    function reset() {
      high = -1;
      bytes = [];
      expected = 0;
    }

    function fail(reason) {
      reset();
      return { error: reason };
    }

    return {
      reset: reset,
      pushSymbol: function (sym) {
        if (sym < 0 || sym > 15) {
          return fail('symbol');
        }
        if (high < 0) {
          high = sym;
          return null;
        }
        var byte = (high << 4) | sym;
        high = -1;
        bytes.push(byte);

        if (bytes.length === 1 && byte !== MAGIC) {
          return fail('magic');
        }
        if (bytes.length === HEADER_BYTES) {
          var len = bytes[3];
          if (len > MAX_PAYLOAD) {
            return fail('length');
          }
          expected = HEADER_BYTES + len + CRC_BYTES;
        }
        if (expected && bytes.length === expected) {
          var body = bytes.slice(0, expected - CRC_BYTES);
          var received = (bytes[expected - 2] << 8) | bytes[expected - 1];
          var type = body[1];
          var ok = crc16(body) === received;
          var frame = {
            type: type,
            seq: body[2],
            payload: new Uint8Array(body.slice(HEADER_BYTES))
          };
          reset();
          if (!ok) {
            return { error: 'checksum' };
          }
          if (type !== TYPE_HELLO && type !== TYPE_DATA && type !== TYPE_ACK) {
            return { error: 'type' };
          }
          return { frame: frame };
        }
        return null;
      }
    };
  }

  NS.Protocol = {
    MAGIC: MAGIC,
    TYPE_HELLO: TYPE_HELLO,
    TYPE_DATA: TYPE_DATA,
    TYPE_ACK: TYPE_ACK,
    MAX_PAYLOAD: MAX_PAYLOAD,
    MAX_NAME: MAX_NAME,
    SYMBOL_MS: SYMBOL_MS,
    SYNC_FREQ: SYNC_FREQ,
    SYNC: SYNC,
    PREAMBLE_SYMBOLS: PREAMBLE_SYMBOLS,
    ACK_TIMEOUT_MS: ACK_TIMEOUT_MS,
    MAX_ATTEMPTS: MAX_ATTEMPTS,
    symbolFrequency: symbolFrequency,
    dataFrequencies: dataFrequencies,
    encodeText: encodeText,
    decodeText: decodeText,
    byteLength: byteLength,
    validateName: validateName,
    crc16: crc16,
    buildFrame: buildFrame,
    buildTransmission: buildTransmission,
    createParser: createParser
  };
})();
