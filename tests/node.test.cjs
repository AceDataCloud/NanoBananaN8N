const { test } = require("node:test");
const assert = require("node:assert/strict");
const { NanoBanana } = require("../dist/nodes/NanoBanana/NanoBanana.node.js");
const { taskResult } = require("../dist/nodes/NanoBanana/helpers.js");
const {
  AceDataNanoBananaApi,
} = require("../dist/credentials/AceDataNanoBananaApi.credentials.js");
function context(
  parameters,
  responses,
  { count = 1, continueOnFail = false } = {},
) {
  const calls = [];
  let next = 0;
  return {
    calls,
    getInputData: () => Array.from({ length: count }, () => ({ json: {} })),
    getNode: () => ({
      name: "Test NanoBanana",
      type: "@acedatacloud/n8n-nodes-nano-banana.nanoBanana",
      typeVersion: 1,
      position: [0, 0],
      parameters: {},
    }),
    getNodeParameter: (name, index, fallback) => {
      const p = Array.isArray(parameters) ? parameters[index] : parameters;
      return name in p ? p[name] : fallback;
    },
    continueOnFail: () => continueOnFail,
    helpers: {
      httpRequestWithAuthentication: async (credential, request) => {
        calls.push({ credential, ...request });
        const response = responses[next++];
        if (response instanceof Error) throw response;
        return response;
      },
      returnJsonArray: (data) => data.map((json) => ({ json })),
      constructExecutionMetaData: (data, meta) =>
        data.map((item) => ({ ...item, pairedItem: meta.itemData })),
    },
  };
}

const node = new NanoBanana();
const create = {
  resource: "image",
  operation: "generate",
  prompt: "A clean product photo of a white ceramic mug on a blue tabletop",
  model: "nano-banana",
  count: 1,
  aspectRatio: "1:1",
  resolution: "1K",
  simplify: true,
};

test("generation submits once asynchronously, keeps model selection and input pairing", async () => {
  const ctx = context(create, [{ task_id: "new-task", trace_id: "trace" }]);
  const [items] = await node.execute.call(ctx);
  assert.equal(ctx.calls.length, 1);
  assert.equal(
    ctx.calls[0].url,
    "https://api.acedata.cloud/nano-banana/images",
  );
  assert.equal(ctx.calls[0].credential, "aceDataNanoBananaApi");
  assert.equal(ctx.calls[0].body.async, true);
  assert.equal(
    ctx.calls[0].body.model ?? ctx.calls[0].headers.model,
    create.model,
  );
  assert.deepEqual(items[0].json, {
    taskId: "new-task",
    status: "submitted",
    finished: false,
    successful: null,
    traceId: "trace",
  });
  assert.deepEqual(items[0].pairedItem, { item: 0 });
});
test("credential is masked and tested with a query-only empty batch", () => {
  const c = new AceDataNanoBananaApi();
  assert.equal(c.properties[0].typeOptions.password, true);
  assert.match(c.authenticate.properties.headers.Authorization, /Bearer/);
  assert.equal(c.test.request.url, "/nano-banana/tasks");
  assert.deepEqual(c.test.request.body, { action: "retrieve_batch", ids: [] });
});

test("task states distinguish acknowledgment, processing, success and failure", () => {
  assert.equal(taskResult({ id: "a", success: true }).finished, false);
  assert.equal(taskResult({ id: "a", response: { data: [] } }).finished, false);
  assert.equal(
    taskResult({
      id: "a",
      finished_at: 1,
      response: {
        success: true,
        data: [{ image_url: "https://example.com/a.png" }],
      },
    }).status,
    "succeeded",
  );
  assert.equal(
    taskResult({
      id: "a",
      state: "succeeded",
      response: { success: false, error: { code: "rejected" } },
    }).status,
    "failed",
  );
  const missingImage = taskResult({
    id: "a",
    finished_at: 1,
    response: {
      success: true,
      data: [],
      cost: { amount: 1, currency: "credit" },
    },
  });
  assert.equal(missingImage.status, "failed");
  assert.equal(missingImage.error.code, "missing_image");
  assert.equal(missingImage.cost.amount, 1);
});
test("query emits failed task data instead of treating it as a successful generation", async () => {
  const ctx = context(
    { resource: "task", operation: "get", taskId: "a", simplify: true },
    [{ id: "a", error: { code: "content_moderation", message: "Rejected" } }],
  );
  const [items] = await node.execute.call(ctx);
  assert.equal(items[0].json.successful, false);
  assert.equal(items[0].json.error.code, "content_moderation");
});
test("batch query emits separate items and preserves item links", async () => {
  const ctx = context(
    { resource: "task", operation: "getMany", taskIds: "a, b", simplify: true },
    [
      {
        items: [
          { id: "a" },
          { id: "b", response: { success: true, data: [] } },
        ],
      },
    ],
  );
  const [items] = await node.execute.call(ctx);
  assert.deepEqual(ctx.calls[0].body, {
    action: "retrieve_batch",
    ids: ["a", "b"],
  });
  assert.equal(items.length, 2);
  assert.deepEqual(items[1].pairedItem, { item: 0 });
});
test("empty or excessive batch IDs and missing tasks fail clearly", async () => {
  for (const taskIds of ["", Array(51).fill("id").join(",")]) {
    const ctx = context(
      { resource: "task", operation: "getMany", taskIds },
      [],
    );
    await assert.rejects(node.execute.call(ctx));
    assert.equal(ctx.calls.length, 0);
  }
  await assert.rejects(
    node.execute.call(
      context({ resource: "task", operation: "get", taskId: "missing" }, [{}]),
    ),
    /not found/i,
  );
});
test("continue-on-fail preserves later inputs without retrying paid requests", async () => {
  const ctx = context(
    [create, create],
    [new Error("429 rate limit"), { task_id: "second" }],
    { count: 2, continueOnFail: true },
  );
  const [items] = await node.execute.call(ctx);
  assert.equal(ctx.calls.length, 2);
  assert.match(items[0].json.error, /429/);
  assert.equal(items[1].json.taskId, "second");
  assert.deepEqual(items[1].pairedItem, { item: 1 });
});
test("malformed acknowledgments and API errors fail", async () => {
  await assert.rejects(
    node.execute.call(context(create, [{ success: true }])),
    /task ID/i,
  );
  await assert.rejects(
    node.execute.call(
      context(create, [
        { success: false, error: { message: "Invalid request" } },
      ]),
    ),
    /Invalid request/i,
  );
});
test("raw task output remains unchanged", async () => {
  const raw = {
    id: "a",
    finished_at: 1,
    response: { success: true, data: [] },
    request: { prompt: "original" },
  };
  const [items] = await node.execute.call(
    context(
      { resource: "task", operation: "get", taskId: "a", simplify: false },
      [raw],
    ),
  );
  assert.deepEqual(items[0].json, raw);
});
test("the bounded polling workflow cannot submit Create again", () => {
  const w = require("../examples/generate-and-wait.json");
  const queue = ["Get Task"];
  const seen = new Set();
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    seen.add(name);
    for (const branch of w.connections[name]?.main ?? [])
      for (const edge of branch) queue.push(edge.node);
  }
  assert.equal(seen.has("Create"), false);
  assert.equal(seen.has("Stop Waiting"), true);
  assert.equal(seen.has("Generation Failed"), true);
  assert.equal(w.nodes.find((n) => n.name === "Create").retryOnFail, false);
  assert.equal(JSON.stringify(w).includes("apiToken"), false);
});

test("image editing validates references and sends their full URLs", async () => {
  const ctx = context(
    {
      ...create,
      operation: "edit",
      imageUrls: "https://example.com/a.png\nhttps://example.com/b.png",
    },
    [{ task_id: "edit" }],
  );
  await node.execute.call(ctx);
  assert.equal(ctx.calls[0].body.action, "edit");
  assert.deepEqual(ctx.calls[0].body.image_urls, [
    "https://example.com/a.png",
    "https://example.com/b.png",
  ]);
});
test("unsupported lite resolution fails before any paid request", async () => {
  const ctx = context(
    { ...create, model: "nano-banana-2-lite", resolution: "4K" },
    [],
  );
  await assert.rejects(node.execute.call(ctx), /only 1K/);
  assert.equal(ctx.calls.length, 0);
});
test("image count is bounded and references are required for edit", async () => {
  for (const invalid of [
    { count: 5 },
    { count: 1.5 },
    { operation: "edit", imageUrls: "" },
  ]) {
    const ctx = context({ ...create, ...invalid }, []);
    await assert.rejects(node.execute.call(ctx));
    assert.equal(ctx.calls.length, 0);
  }
});

test("the 2.1 model and automatic aspect ratio survive request preparation", async () => {
  const ctx = context(
    { ...create, model: "nano-banana-2.1", aspectRatio: "auto" },
    [{ task_id: "new" }],
  );
  await node.execute.call(ctx);
  assert.equal(ctx.calls[0].body.model, "nano-banana-2.1");
  assert.equal(ctx.calls[0].body.aspect_ratio, "auto");
});

test("unfinished previews remain pending and finished tasks need an image", () => {
  const pending = taskResult({
    id: "a",
    finished_at: null,
    response: {
      success: true,
      data: [{ image_url: "https://example.com/preview.png" }],
    },
  });
  assert.equal(pending.status, "processing");
  assert.equal(pending.data, null);
  const missing = taskResult({
    id: "a",
    finished_at: 1,
    response: { success: true, data: [] },
  });
  assert.equal(missing.status, "failed");
  assert.equal(missing.error.code, "missing_image");
  const done = taskResult({
    id: "a",
    finished_at: 1,
    response: {
      success: true,
      data: [{ image_url: "https://example.com/final.png" }],
    },
  });
  assert.equal(done.status, "succeeded");
});

test("task lookups reject wrong or duplicate returned IDs", async () => {
  for (const [parameters, response] of [
    [{ operation: "get", taskId: "requested" }, { id: "other" }],
    [
      { operation: "get", taskId: "requested" },
      { id: "requested", response: { task_id: "other" } },
    ],
    [
      { operation: "getMany", taskIds: "a,b" },
      { items: [{ id: "a" }, { id: "a" }] },
    ],
  ]) {
    const ctx = context({ resource: "task", ...parameters }, [response]);
    await assert.rejects(node.execute.call(ctx), /different|duplicate/i);
    assert.equal(ctx.calls.length, 1);
  }
});

test("batch query reports missing tasks instead of silently dropping them", async () => {
  for (const items of [[], [{ id: "first" }], [{ id: "first" }, null]]) {
    const ctx = context(
      {
        resource: "task",
        operation: "getMany",
        taskIds: "first,second",
        simplify: true,
      },
      [{ items }],
    );
    await assert.rejects(node.execute.call(ctx), /not found/i);
    assert.equal(ctx.calls.length, 1);
  }
});

test("batch query accepts complete results in any order", async () => {
  const ctx = context(
    { resource: "task", operation: "getMany", taskIds: "a,b" },
    [{ items: [{ id: "b" }, { id: "a" }] }],
  );
  const [items] = await node.execute.call(ctx);
  assert.deepEqual(items.map((item) => item.json.taskId), ["b", "a"]);
  assert.ok(items.every((item) => item.pairedItem.item === 0));
});

test("duplicate input task IDs are rejected before the request", async () => {
  for (const taskIds of [
    "first,first",
    "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA,aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  ]) {
    const ctx = context({ resource: "task", operation: "getMany", taskIds }, []);
    await assert.rejects(node.execute.call(ctx), /duplicate/i);
    assert.equal(ctx.calls.length, 0);
  }
});

test("different case-sensitive non-UUID task IDs remain distinct", async () => {
  const ctx = context(
    { resource: "task", operation: "getMany", taskIds: "a,A" },
    [{ items: [{ id: "a" }, { id: "A" }] }],
  );
  const [items] = await node.execute.call(ctx);
  assert.deepEqual(items.map((item) => item.json.taskId), ["a", "A"]);
});

test("an incomplete raw batch can continue to the next input on error", async () => {
  const ctx = context(
    [
      { resource: "task", operation: "getMany", taskIds: "a,b", simplify: false },
      { resource: "task", operation: "getMany", taskIds: "c", simplify: false },
    ],
    [{ items: [{ id: "a" }] }, { items: [{ id: "c" }] }],
    { count: 2, continueOnFail: true },
  );
  const [items] = await node.execute.call(ctx);
  assert.match(items[0].json.error, /not found/i);
  assert.deepEqual(items[0].pairedItem, { item: 0 });
  assert.equal(items[1].json.id, "c");
  assert.deepEqual(items[1].pairedItem, { item: 1 });
});
