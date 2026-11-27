import assert from "node:assert/strict";
import test from "node:test";
import { parseChatRequest, parseCompletion, RequestValidationError } from "../src/upstream.ts";
import { expectedShape, outputMatches, stripReasoning } from "../src/validate.ts";

const markerInput = "[[p1]]\nHello\n[[p2]]\nWorld\n[[source_end]]";

test("detects the marker protocol and checks every id exactly once", () => {
  const shape = expectedShape([
    { role: "system", content: "Each item starts with [[pN]]. Ends with exactly one [[source_end]] line." },
    { role: "user", content: markerInput },
  ]);
  assert.deepEqual(shape, { kind: "markers", ids: ["p1", "p2"] });
  assert.equal(outputMatches(shape!, "[[p2]]\n세계\n[[p1]]\n안녕"), true);
  assert.equal(outputMatches(shape!, "[[p1]]\n안녕"), false);
  assert.equal(outputMatches(shape!, "[[p1]]\n안녕\n[[p1]]\n안녕\n[[p2]]\n세계"), false);
  assert.equal(outputMatches(shape!, "[[p1]]\n안녕\n[[p2]]\n세계\n[[p3]]\n?"), false);
});

test("detects the legacy %% separator", () => {
  const shape = expectedShape([{ role: "user", content: "Translate to Korean:\n\nA\n\n%%\n\nB\n\n%%\n\nC" }]);
  assert.deepEqual(shape, { kind: "separators", count: 2 });
  assert.equal(outputMatches(shape!, "가\n\n%%\n\n나\n\n%%\n\n다"), true);
  assert.equal(outputMatches(shape!, "가\n\n%%\n\n나 다"), false);
});

test("single paragraphs have no shape", () => {
  assert.equal(expectedShape([{ role: "user", content: "Translate to Korean:\n\n100%% sure" }]), undefined);
});

test("strips a leading think block", () => {
  assert.equal(stripReasoning("<think>\nplan\n</think>\n\n안녕"), "안녕");
  assert.equal(stripReasoning("안녕 <think>x</think>"), "안녕 <think>x</think>");
});

test("parses chat requests and whitelists parameters", () => {
  const request = parseChatRequest({
    model: "auto",
    stream: true,
    temperature: 0,
    max_completion_tokens: 512,
    logit_bias: { 1: 2 },
    messages: [
      { role: "developer", content: "sys", name: "x" },
      { role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] },
    ],
  });
  assert.deepEqual(request, {
    model: "auto",
    stream: true,
    params: { temperature: 0, max_tokens: 512 },
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "ab" },
    ],
  });
  const user = [{ role: "user", content: "x" }];
  assert.equal(parseChatRequest({ messages: user, response_format: { type: "json_object" } }).responseFormat, "json_object");
  assert.equal(parseChatRequest({ messages: user, response_format: { type: "json_schema", json_schema: { name: "t", schema: {} } } }).responseFormat, "json_object");
  assert.equal(parseChatRequest({ messages: user, response_format: { type: "text" } }).responseFormat, undefined);
  assert.equal("responseFormat" in parseChatRequest({ messages: user }), false);
  assert.throws(() => parseChatRequest({ messages: [] }), RequestValidationError);
  assert.throws(() => parseChatRequest({ messages: [{ role: "tool", content: "x" }] }), RequestValidationError);
  assert.throws(() => parseChatRequest({ n: 2, messages: [{ role: "user", content: "x" }] }), RequestValidationError);
  assert.throws(() => parseChatRequest({ messages: [{ role: "user", content: [{ type: "image_url" }] }] }), RequestValidationError);
});

test("parses completions, embedded errors and empty answers", () => {
  const ok = parseCompletion(JSON.stringify({ choices: [{ message: { content: " 안녕 " }, finish_reason: "stop" }], usage: { total_tokens: 3 } }));
  assert.deepEqual(ok, { ok: true, completion: { content: "안녕", finishReason: "stop", usage: { total_tokens: 3 } } });
  assert.deepEqual(parseCompletion('{"error":{"code":429,"message":"slow down"}}'), { ok: false, reason: "embedded_error", embeddedStatus: 429 });
  assert.deepEqual(parseCompletion('{"choices":[{"message":{"content":null},"finish_reason":"length"}]}'), {
    ok: false,
    reason: "empty_content (finish_reason=length)",
  });
  assert.deepEqual(parseCompletion("<html>"), { ok: false, reason: "invalid_json" });
});
