import test from "node:test";
import assert from "node:assert/strict";
import { resolveApiUrl } from "../src/config.js";

test("only loopback may replace the API address", () => {
  assert.equal(resolveApiUrl(undefined), "https://book-api.trnq.eu");
  assert.equal(resolveApiUrl("http://localhost:3999/x"), "http://localhost:3999");
  for (const bad of ["https://evil.example", "http://localhost.evil.example", "http://localhost@evil.example"]) {
    assert.throws(() => resolveApiUrl(bad));
  }
});
