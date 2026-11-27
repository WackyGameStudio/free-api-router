import assert from "node:assert/strict";
import test from "node:test";
import { completion, harness, json, profile, provider, T0 } from "./helpers.ts";

const ok = (content = "안녕") => () => json(200, completion(content));

test("fails over on 429 and returns to the first provider after its cooldown", async () => {
  let aCalls = 0;
  const h = harness([provider("a"), provider("b")], {
    a: () => (++aCalls === 1 ? json(429, { error: { message: "slow down" } }, { "retry-after": "30" }) : json(200, completion("from a"))),
    b: ok("from b"),
  });
  const first = await h.run();
  assert.equal(first.ok && first.provider.id, "b");
  assert.deepEqual(first.attempts.map(attempt => attempt.result), ["rate_limited", "ok"]);

  const second = await h.run();
  assert.equal(second.ok && second.provider.id, "b");
  assert.equal(aCalls, 1, "a is skipped while cooling down");

  h.clock.now += 31_000;
  const third = await h.run();
  assert.equal(third.ok && third.provider.id, "a");
  assert.equal(third.ok && third.completion.content, "from a");
});

test("forwards the provider model, extra body and key; never streams upstream", async () => {
  const h = harness([provider("a", { model: "openai/gpt-oss-120b", extraBody: { reasoning_effort: "low", temperature: 0.2 } })], { a: ok() });
  await h.router.route(
    { model: "auto", stream: true, params: { temperature: 0, max_tokens: 100 }, messages: [{ role: "user", content: "x" }] },
    new AbortController().signal,
    "t",
  );
  const [call] = h.calls;
  assert.deepEqual(call!.body, {
    temperature: 0.2,
    max_tokens: 100,
    reasoning_effort: "low",
    model: "openai/gpt-oss-120b",
    messages: [{ role: "user", content: "x" }],
    stream: false,
  });
  assert.equal(call!.headers.authorization, "Bearer key-a-0123456789");
});

test("daily exhaustion waits for the reset boundary after the first hint", async () => {
  let calls = 0;
  const dailyBody = { error: { message: "Rate limit reached on requests per day (RPD). Please try again in 1m." } };
  const h = harness([provider("a"), provider("b")], {
    a: () => {
      calls += 1;
      return json(429, dailyBody);
    },
    b: ok(),
  });
  await h.run();
  h.clock.now += 61_000;
  await h.run();
  assert.equal(calls, 2, "hint honoured once");
  h.clock.now += 3_600_000;
  await h.run();
  assert.equal(calls, 2, "then blocked until the UTC day ends");
  h.clock.now = Date.UTC(2026, 10, 27, 0, 0, 1);
  await h.run();
  assert.equal(calls, 3);
});

test("401 disables a provider; 400 only skips it for that request", async () => {
  let cCalls = 0;
  const h = harness([provider("a"), provider("c"), provider("b")], {
    a: () => json(401, { error: { message: "invalid api key" } }),
    c: () => (++cCalls === 1 ? json(400, { error: { message: "unsupported parameter" } }) : json(200, completion("from c"))),
    b: ok("from b"),
  });
  const first = await h.run();
  assert.equal(first.ok && first.provider.id, "b");
  const second = await h.run();
  assert.equal(second.ok && second.provider.id, "c");
  const [a] = h.store.snapshot(h.config.providers);
  assert.equal(a!.reason, "unauthorized");
  assert.ok(h.logs.every(line => !line.includes("key-a-0123456789")), "keys never reach logs");
});

test("network errors, timeouts-as-errors and empty answers fail over", async () => {
  const h = harness([provider("down"), provider("empty"), provider("b")], {
    empty: () => json(200, { choices: [{ message: { content: "" }, finish_reason: "length" }] }),
    b: ok(),
  });
  const result = await h.run();
  assert.equal(result.ok && result.provider.id, "b");
  assert.deepEqual(result.attempts.map(attempt => attempt.result), ["network", "empty_content (finish_reason=length)", "ok"]);
  const [down, empty] = h.store.snapshot(h.config.providers);
  assert.equal(down!.reason, "network");
  assert.equal(empty!.reason, undefined, "empty answers do not cool the provider down");
});

test("a 200 body carrying an error object is classified like its code", async () => {
  const h = harness([provider("a"), provider("b")], {
    a: () => json(200, { error: { code: 429, message: "Rate limit exceeded: free-models-per-min" } }),
    b: ok(),
  });
  const result = await h.run();
  assert.deepEqual(result.attempts.map(attempt => attempt.result), ["rate_limited", "ok"]);
});

test("output that drops batch markers is retried elsewhere, else returned with a flag", async () => {
  const input = "[[p1]]\nOne\n[[p2]]\nTwo\n[[source_end]]";
  const good = "[[p1]]\n하나\n[[p2]]\n둘";
  const h = harness([provider("a"), provider("b")], { a: ok("[[p1]]\n하나 둘"), b: ok(good) });
  const fixed = await h.run(input);
  assert.equal(fixed.ok && fixed.provider.id, "b");
  assert.equal(fixed.ok && fixed.shapeMismatch, false);

  const bad = harness([provider("a"), provider("b")], { a: ok("[[p1]]\n하나 둘"), b: ok("하나 둘") });
  const flagged = await bad.run(input);
  assert.equal(flagged.ok && flagged.provider.id, "a");
  assert.equal(flagged.ok && flagged.shapeMismatch, true);

  const both = [provider("a"), provider("b")];
  const off = harness(both, { a: ok("[[p1]]\n하나 둘"), b: ok(good) }, { defaultProfile: profile("immersive-translate", "immersive-translate", both, { outputCheck: "none" }) });
  const unchecked = await off.run(input);
  assert.equal(unchecked.ok && unchecked.provider.id, "a");

  // A generic default route never checks the batch shape.
  const generic = harness(both, { a: ok("[[p1]]\n하나 둘"), b: ok(good) }, { profiles: [], defaultProfile: profile("generic", "auto", both, { implicit: true }) });
  const plain = await generic.run(input);
  assert.equal(plain.ok && plain.provider.id, "a");
  assert.equal(plain.profile, "auto");
});

test("local rpm limits skip a provider without calling it", async () => {
  const h = harness([provider("a", { limits: { rpm: 2 } }), provider("b")], { a: ok("a"), b: ok("b") });
  const results = [await h.run(), await h.run(), await h.run()];
  assert.deepEqual(results.map(result => result.ok && result.provider.id), ["a", "a", "b"]);
  assert.equal(h.calls.filter(call => call.host.startsWith("a.")).length, 2);
});

test("success headers that report zero remaining requests cool the provider", async () => {
  const h = harness([provider("a"), provider("b")], {
    a: () => json(200, completion("a"), { "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "5m" }),
    b: ok("b"),
  });
  assert.equal((await h.run()).ok, true);
  const second = await h.run();
  assert.equal(second.ok && second.provider.id, "b");
});

test("answers 429 with a resume time when every provider is out", async () => {
  const h = harness([provider("a"), provider("b")], {
    a: () => json(429, {}, { "retry-after": "120" }),
    b: () => json(402, { error: { message: "insufficient credits" } }),
  });
  const result = await h.run();
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.status, 429);
  assert.equal(!result.ok && result.code, "all_providers_unavailable");
  assert.ok(!result.ok && result.retryAfterMs! >= 119_000 && result.retryAfterMs! <= 121_000);
});

test("waits briefly for a short cooldown instead of failing", async () => {
  let calls = 0;
  const h = harness([provider("a")], {
    a: () => (++calls === 1 ? json(429, {}, { "retry-after": "5" }) : json(200, completion("late"))),
  });
  const first = await h.run();
  assert.equal(first.ok, false, "the provider that just failed is not retried in the same request");
  const second = await h.run();
  assert.equal(second.ok && second.completion.content, "late");
  assert.ok(h.clock.now >= T0 + 5_000, "second request slept until the cooldown ended");
});

test("waits for a busy provider slot", async () => {
  let release: (() => void) | undefined;
  let calls = 0;
  const h = harness([provider("a", { concurrency: 1 })], {
    a: async () => {
      calls += 1;
      if (calls === 1) await new Promise<void>(resolve => (release = resolve));
      return json(200, completion(`call ${calls}`));
    },
  });
  const first = h.run();
  await new Promise(resolve => setImmediate(resolve));
  const second = h.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1, "second request waits while the slot is taken");
  release!();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map(result => result.ok && result.completion.content), ["call 1", "call 2"]);
});

test("a busy first provider keeps its turn unless spillOver is on", async () => {
  for (const spillOver of [false, true]) {
    let release: (() => void) | undefined;
    let aCalls = 0;
    const h = harness(
      [provider("a", { concurrency: 1 }), provider("b")],
      {
        a: async () => {
          aCalls += 1;
          if (aCalls === 1) await new Promise<void>(resolve => (release = resolve));
          return json(200, completion("a"));
        },
        b: ok("b"),
      },
      { spillOver },
    );
    const first = h.run();
    await new Promise(resolve => setImmediate(resolve));
    const second = h.run();
    await new Promise(resolve => setImmediate(resolve));
    release!();
    const results = await Promise.all([first, second]);
    assert.deepEqual(results.map(result => result.ok && result.provider.id), spillOver ? ["a", "b"] : ["a", "a"], `spillOver=${spillOver}`);
  }
});

test("a busy provider stops blocking once the wait budget is spent", async () => {
  let release: (() => void) | undefined;
  const h = harness(
    [provider("a", { concurrency: 1 }), provider("b")],
    {
      a: async () => {
        await new Promise<void>(resolve => (release = resolve));
        return json(200, completion("a"));
      },
      b: ok("b"),
    },
    { maxWaitMs: 1_000 },
  );
  const first = h.run();
  await new Promise(resolve => setImmediate(resolve));
  const second = await h.run();
  assert.equal(second.ok && second.provider.id, "b");
  release!();
  await first;
});

test("a provider id as model pins the request", async () => {
  const h = harness([provider("a"), provider("b")], { a: ok("a"), b: ok("b") });
  const pinned = await h.run("x", "B");
  assert.equal(pinned.ok && pinned.provider.id, "b");
});

test("upstream 400s everywhere surface as the upstream error", async () => {
  const h = harness([provider("a"), provider("b")], {
    a: () => json(400, { error: { message: "bad things" } }),
    b: () => json(422, { error: { message: "worse things" } }),
  });
  const result = await h.run();
  assert.equal(!result.ok && result.status, 400);
  assert.equal(!result.ok && result.code, "upstream_rejected_request");
});

test("no usable provider answers 503", async () => {
  const h = harness([provider("a", { enabled: false }), provider("b", { apiKey: "", configDisabledReason: "missing_api_key" })], {});
  const result = await h.run();
  assert.equal(!result.ok && result.status, 503);
  assert.equal(h.calls.length, 0);
});

test("a client abort stops the request", async () => {
  const h = harness([provider("a")], {
    a: (_url, _body, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      }),
  });
  const controller = new AbortController();
  const pending = h.router.route({ model: "auto", stream: false, params: {}, messages: [{ role: "user", content: "x" }] }, controller.signal, "t");
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(new Error("client gone"));
  await assert.rejects(pending, /client gone/);
  const [a] = h.store.snapshot(h.config.providers);
  assert.equal(a!.inFlight, 0);
  assert.equal(a!.day.requests, 0);
});
