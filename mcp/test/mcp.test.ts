import test from "node:test";
import assert from "node:assert/strict";
import { resolveApiUrl } from "../src/config.js";
import { buildGoogleQuery } from "../src/api.js";

test("only loopback may replace the API address", () => {
  assert.equal(resolveApiUrl(undefined), "https://book-api.trnq.eu");
  assert.equal(resolveApiUrl("http://localhost:3999/x"), "http://localhost:3999");
  for (const bad of ["https://evil.example", "http://localhost.evil.example", "http://localhost@evil.example"]) {
    assert.throws(() => resolveApiUrl(bad));
  }
});

test("Google query: ISBN wins, quotes can't break out", () => {
  assert.equal(buildGoogleQuery({ isbn: "978-88-04-66823-7", title: "x" }), "isbn:9788804668237");
  assert.equal(buildGoogleQuery({ title: 'A "b"', author: "C" }), 'intitle:"A  b" inauthor:"C"');
  assert.throws(() => buildGoogleQuery({ author: "C" }));
});
