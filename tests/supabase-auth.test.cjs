"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Auth = require("../supabase-auth.js");

function token(claims) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return encode({ alg: "none", typ: "JWT" }) + "." + encode(claims) + ".signature";
}

const projectId = "am--tracker-41212";
const uid = "firebase-user-123";
const validClaims = {
  iss: "https://securetoken.google.com/" + projectId,
  aud: projectId,
  sub: uid,
  exp: 2000000000
};

test("accepts a current Firebase token for the expected project and UID", () => {
  const claims = Auth.validateFirebaseToken(token(validClaims), uid, projectId, 1900000000000);
  assert.equal(claims.sub, uid);
});

test("accepts the default anon role and a future authenticated role", () => {
  assert.equal(Auth.validateFirebaseToken(token({ ...validClaims, role: "anon" }), uid, projectId, 1900000000000).role, "anon");
  assert.equal(Auth.validateFirebaseToken(token({ ...validClaims, role: "authenticated" }), uid, projectId, 1900000000000).role, "authenticated");
});

test("rejects a token from a different Firebase project", () => {
  assert.throws(() => Auth.validateFirebaseToken(token({
    ...validClaims, iss: "https://securetoken.google.com/another-project"
  }), uid, projectId, 1900000000000), /issuer/);
  assert.throws(() => Auth.validateFirebaseToken(token({
    ...validClaims, aud: "another-project"
  }), uid, projectId, 1900000000000), /audience/);
});

test("rejects another user's token, expired tokens and elevated roles", () => {
  assert.throws(() => Auth.validateFirebaseToken(token({
    ...validClaims, sub: "someone-else"
  }), uid, projectId, 1900000000000), /subject/);
  assert.throws(() => Auth.validateFirebaseToken(token({
    ...validClaims, exp: 100
  }), uid, projectId, 1900000000000), /expired/);
  assert.throws(() => Auth.validateFirebaseToken(token({
    ...validClaims, role: "service_role"
  }), uid, projectId, 1900000000000), /unsupported database role/);
});

test("Supabase client receives Firebase ID tokens only through accessToken", async () => {
  const idToken = token(validClaims);
  const auth = { currentUser: { uid, getIdToken: async (force) => {
    assert.equal(force, false);
    return idToken;
  } } };
  let created;
  const supabase = { marker: true };
  const result = Auth.createClient({
    firebaseAuth: auth,
    firebaseConfig: { projectId },
    supabaseConfig: { url: "https://example.supabase.co", publishableKey: "sb_publishable_test" },
    createSupabaseClient: (...args) => { created = args; return supabase; }
  });
  assert.equal(result.client, supabase);
  assert.equal(created[0], "https://example.supabase.co");
  assert.equal(created[1], "sb_publishable_test");
  assert.equal(await created[2].accessToken(), idToken);
  auth.currentUser = null;
  assert.equal(await created[2].accessToken(), null);
});

test("client refuses to send a token for a different Firebase project", async () => {
  const auth = { currentUser: { uid, getIdToken: async () => token({
    ...validClaims, iss: "https://securetoken.google.com/other"
  }) } };
  const result = Auth.createClient({
    firebaseAuth: auth,
    firebaseConfig: { projectId },
    supabaseConfig: { url: "https://example.supabase.co", publishableKey: "sb_publishable_test" },
    createSupabaseClient: (_url, _key, options) => options
  });
  await assert.rejects(result.client.accessToken(), /issuer/);
});
