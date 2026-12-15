import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith(".ts") && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});

const { createConsoleModelAccess } = await import("../src/modelAccess.ts");
const { fleetGatewayEndpoint, invocationCurl } = await import("../src/invocationExample.ts");
const fleet = { site: "pilot", namespace: "models", name: "qwen-prod", uid: "fleet-a" };
const endpoint = "https://gateway.example/v1";
const response = { defaultName: "qwen-chat", keys: [{ id: "id", name: "team", masked: "ms_1234***" }],
  apiKeysPath: "/router/api-keys", baseURL: "https://console.example/v1/" };

test("reads the default name and applicable keys for this Fleet", async () => {
  const api = createConsoleModelAccess(async (path, init) => {
    const url = new URL(path, "https://console.example");
    assert.equal(init.method, "GET");
    assert.equal(url.pathname, "/oapis/router.modelsphere.dev/v1alpha1/me/model-access");
    assert.equal(url.searchParams.get("fleetUID"), fleet.uid);
    assert.equal(url.searchParams.get("site"), fleet.site);
    return Response.json(response);
  });
  const info = await api.getInvocation(fleet);
  assert.deepEqual(info.keys, response.keys);
  assert.equal(info.defaultName, response.defaultName);
  assert.equal(info.managementPath, response.apiKeysPath);
  assert.equal("baseURL" in info, false);
  assert.match(invocationCurl(info, endpoint), /^curl 'https:\/\/gateway\.example\/v1\/chat\/completions'/);
  assert.match(invocationCurl(info, endpoint), /"model": "qwen-chat"/);
  assert.match(invocationCurl(info, endpoint), /MODELSPHERE_API_KEY/);
  assert.doesNotMatch(invocationCurl(info, endpoint), /ms_1234/);
});

test("a user without a matching key sees the default name and the key management entry", async () => {
  const info = await createConsoleModelAccess(async () => Response.json({ ...response, keys: [], baseURL: "" })).getInvocation(fleet);
  assert.equal(info.defaultName, "qwen-chat");
  assert.equal(info.managementPath, response.apiKeysPath);
  assert.equal(invocationCurl(info, endpoint), "");
});

test("malformed or unavailable invocation information does not produce an example", async () => {
  for (const changes of [{ keys: null }, { keys: [{ id: "id" }] }, { defaultName: "" }]) {
    await assert.rejects(createConsoleModelAccess(async () => Response.json({ ...response, ...changes })).getInvocation(fleet));
  }
  await assert.rejects(createConsoleModelAccess(async () => Response.json({ error: "暂不可用" }, { status: 503 })).getInvocation(fleet), /暂不可用/);
  const info = await createConsoleModelAccess(async () => Response.json({ ...response, apiKeysPath: "//wrong.example" })).getInvocation(fleet);
  assert.equal(info.managementPath, undefined);
});

test("accepts published HTTP(S) gateway paths and rejects unsafe or incomplete addresses", () => {
  assert.equal(fleetGatewayEndpoint("  https://gateway.example/tenant/v1/// "), "https://gateway.example/tenant/v1");
  assert.equal(fleetGatewayEndpoint("http://127.0.0.1:8080/v1"), "http://127.0.0.1:8080/v1");
  for (const value of [undefined, "", "/v1", "//example/v1", "https://", "https://gateway.example",
    "ftp://example/v1", "https://user:pw@example/v1", "https://gateway.example/v1?key=1",
    "https://gateway.example/v1#section", "https://gateway.example/v1/chat/completions"]) {
    assert.equal(fleetGatewayEndpoint(value), undefined, value);
  }
});
