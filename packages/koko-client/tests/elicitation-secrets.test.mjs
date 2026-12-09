import { test } from "node:test";
import assert from "node:assert/strict";
import { isSecretElicitationField, secretElicitationFields } from "../src/elicitationSecrets.ts";

test("password format and writeOnly mark a field secret", () => {
  assert.equal(isSecretElicitationField("value", { type: "string", format: "password" }), true);
  assert.equal(isSecretElicitationField("value", { type: "string", format: "Password" }), true);
  assert.equal(isSecretElicitationField("value", { type: "string", writeOnly: true }), true);
  assert.equal(isSecretElicitationField("value", { format: "password" }), true);
});

test("key signals mark a field secret", () => {
  for (const key of ["password", "user_password", "passwd", "api_key", "apiKey", "APIKey", "apikey", "access_token", "authToken", "client_secret", "private_key", "accessKey", "credentials", "dbCredential"]) {
    assert.equal(isSecretElicitationField(key, { type: "string" }), true, key);
  }
});

test("title and description signals mark a field secret", () => {
  assert.equal(isSecretElicitationField("value", { type: "string", title: "API key" }), true);
  assert.equal(isSecretElicitationField("value", { type: "string", title: "Your password" }), true);
  assert.equal(isSecretElicitationField("value", { type: "string", description: "Paste your access token" }), true);
  assert.equal(isSecretElicitationField("value", { type: "string", description: "The client secret from the dashboard" }), true);
  assert.equal(isSecretElicitationField("value", { type: "string", description: "Your private key, PEM encoded" }), true);
});

test("ordinary fields stay unmasked", () => {
  for (const [key, spec] of [
    ["name", { type: "string" }],
    ["email", { type: "string", format: "email" }],
    ["url", { type: "string", format: "uri" }],
    ["date", { type: "string", format: "date" }],
    ["username", { type: "string" }],
    ["user_name", { type: "string", title: "Username" }],
    ["monkey", { type: "string" }],
    ["keyboard", { type: "string" }],
    ["secretary", { type: "string", title: "Secretary name" }],
    ["token_count", { type: "integer" }],
    ["tokenCount", { type: "number", description: "How many tokens to generate" }],
    ["description", { type: "string", description: "Describe the token's display name" }],
    ["color", { type: "string", enum: ["Blue", "Red"] }],
    ["confirm", { type: "boolean", title: "Use the saved password?" }],
    ["api_key", { type: "string", enum: ["saved", "new"] }],
  ]) {
    assert.equal(isSecretElicitationField(key, spec), false, key);
  }
});

test("secretElicitationFields lists only the secret keys, in order", () => {
  const schema = {
    type: "object",
    properties: {
      name: { type: "string" },
      api_key: { type: "string" },
      email: { type: "string", format: "email" },
      password: { type: "string", format: "password" },
    },
  };
  assert.deepEqual(secretElicitationFields(schema), ["api_key", "password"]);
  assert.deepEqual(secretElicitationFields(null), []);
  assert.deepEqual(secretElicitationFields({}), []);
});
