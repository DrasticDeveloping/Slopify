import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { verifySession } from "../src/auth.ts";

test("a cancelled signing-key lookup leaves overlapping and later requests able to sign in", async (t) => {
  const host = "clerk.example.test";
  const env = { CLERK_PUBLISHABLE_KEY: "pk_test_" + Buffer.from(host + "$").toString("base64") };
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key" };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", kid: jwk.kid });
  const claims = encode({ iss: `https://${host}`, sub: "listener", exp: Math.floor(Date.now() / 1000) + 300 });
  const payload = `${header}.${claims}`;
  const token = `${payload}.${sign("sha256", Buffer.from(payload), privateKey).toString("base64url")}`;

  const firstFetch = Promise.withResolvers();
  const lookup = t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, `https://${host}/.well-known/jwks.json`);
    return Response.json({ keys: [jwk] });
  });
  lookup.mock.mockImplementationOnce(() => firstFetch.promise);

  const abandoned = assert.rejects(verifySession(token, env), /request ended/);
  const overlapping = verifySession(token, env);
  firstFetch.reject(new Error("request ended"));
  await abandoned;
  const expected = { userId: "listener", sessionId: null };
  assert.deepEqual(await overlapping, expected);
  assert.deepEqual(await verifySession(token, env), expected);
  assert.equal(lookup.mock.callCount(), 2);
});
