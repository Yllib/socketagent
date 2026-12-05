const assert = require("node:assert/strict");
const test = require("node:test");
const zlib = require("node:zlib");

const { encodeJsonRecord, supportsCompressedJson } = require("../dist/json-record-wire.js");

const large = JSON.stringify({ type: "session_list", sessions: [...Array(200).keys()].map((i) => ({ id: `s${i}`, title: "A chat" })) });

test("a large message goes deflated to an app that reads 'Z' records", () => {
  const record = encodeJsonRecord(large, true);
  assert.equal(record[0], 0x5A);
  assert.ok(record.length < large.length / 4);
  assert.equal(zlib.inflateSync(record.subarray(1)).toString("utf8"), large);
});

test("small messages and older apps get plain JSON", () => {
  const plain = (/** @type {string} */ json, /** @type {boolean} */ compress) => {
    const record = encodeJsonRecord(json, compress);
    assert.equal(record[0], 0x4A);
    assert.equal(record.subarray(1).toString("utf8"), json);
  };
  plain(JSON.stringify({ type: "pong" }), true);
  plain(large, false);
});

test("only a client that names the version gets 'Z' records", () => {
  assert.equal(supportsCompressedJson({ compressedJsonVersion: 1 }), true);
  assert.equal(supportsCompressedJson({ binaryEnvelope: true }), false);
  assert.equal(supportsCompressedJson({ compressedJsonVersion: "1" }), false);
  assert.equal(supportsCompressedJson(null), false);
});
