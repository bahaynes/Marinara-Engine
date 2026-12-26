// The message the client shows for a failed request: a field error from the server is shown as is, and an error with
// only a code and request ID falls back to the caller's message. A bare status line also gives way to the caller's
// message, whether it came as an ApiError (an empty 504's "Gateway Timeout") or as an Error a service built from the
// response (TTS preview, profile export). A stream refused with a proxy's HTML error page names the failure, not the HTML.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { api, ApiError, getApiErrorMessage } from "../../../packages/client/src/lib/api-client.js";
import { describeError } from "../../../packages/client/src/lib/error-text.js";
import { i18n } from "../../../packages/client/src/localization/i18n.js";

assert.equal(
  getApiErrorMessage(
    { formErrors: [], fieldErrors: { handle: ["Handle must contain at most 40 characters."] } },
    "Invalid profile",
  ),
  "Handle must contain at most 40 characters.",
);
assert.equal(getApiErrorMessage({ code: "USER_NOT_FOUND", requestId: "abc-123" }, "Request failed"), "Request failed");

assert.equal(describeError(new ApiError(504, "Gateway Timeout"), "Import failed.").message, "Import failed.");
assert.equal(describeError(new Error("Internal Server Error"), "Preview failed.").message, "Preview failed.");
assert.equal(describeError(new Error("Voice not found"), "Preview failed.").message, "Voice not found");

i18n.addResourceBundle(
  "en",
  "translation",
  JSON.parse(
    readFileSync(new URL("../../../packages/client/src/localization/locales/en.json", import.meta.url), "utf8"),
  ),
);
const realFetch = globalThis.fetch;
const streamFailure = async (body: string, status: number) => {
  globalThis.fetch = async () => new Response(body, { status });
  try {
    await api.streamEvents("/generate", {}).next();
  } catch (error) {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, status);
    return error.message;
  } finally {
    globalThis.fetch = realFetch;
  }
  return assert.fail("the stream should have been refused");
};
const proxyMessage = await streamFailure(
  '<!doctype html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie"> <![endif]-->',
  530,
);
assert.match(proxyMessage, /proxy.*HTTP 530/);
assert.doesNotMatch(proxyMessage, /</);
assert.equal(await streamFailure("plain refusal", 400), "plain refusal");
assert.equal(await streamFailure('{"error":"No connection"}', 400), "No connection");
