import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { createPlugin } from "../dist/native.mjs";
import {
  BRIDGE_BUDGET_EXHAUSTED_SYMBOL,
  BRIDGE_BUDGET_SAFE_CEILING,
  BridgeBudgetExhaustedError,
  SANDBOX_BRIDGE_LIMIT,
  createBridgeBudgetGate,
  isBridgeBudgetExhaustedError,
} from "../src/bridge-budget.ts";

const ALL_TEN_NAMESPACES = [
  "storage",
  "kv",
  "settings",
  "http",
  "email",
  "cron",
  "log",
  "users",
  "media",
  "content",
];

/**
 * Independent outer host-boundary spy (`D3`, `D14`): meters all 10 EmDash
 * bridge namespaces plus `schema` at the host boundary, counts failed calls,
 * preserves receiver binding, and asserts attempted calls <= ceiling in `finally`.
 */
function createHostBridgeSpy(rawCtx, { limit = SANDBOX_BRIDGE_LIMIT, label = "host-spy" } = {}) {
  let calls = 0;
  let overflowError = null;
  const ops = [];

  const debit = op => {
    calls += 1;
    ops.push(op);
    if (calls > limit) {
      const err = new Error(`${label}: sandbox bridge call ${calls} exceeded ${limit} (${op})`);
      if (!overflowError) overflowError = err;
      throw err;
    }
  };

  const wrapObj = (obj, ns) => {
    if (!obj || typeof obj !== "object") return obj;
    return new Proxy(obj, {
      get(target, prop) {
        if (typeof prop === "symbol") return Reflect.get(target, prop, target);
        const val = Reflect.get(target, prop, target);
        if (typeof val !== "function") return val;
        return (...args) => {
          debit(`${ns}.${prop}`);
          return Reflect.apply(val, target, args);
        };
      },
    });
  };

  const wrapStorage = storage => {
    if (!storage || typeof storage !== "object") return storage;
    return new Proxy(storage, {
      get(target, prop) {
        if (typeof prop === "symbol") return Reflect.get(target, prop, target);
        const col = Reflect.get(target, prop, target);
        if (typeof col === "function") {
          return (...args) => {
            debit(`storage.${prop}`);
            return Reflect.apply(col, target, args);
          };
        }
        if (col && typeof col === "object") {
          return wrapObj(col, `storage.${prop}`);
        }
        return col;
      },
    });
  };

  const meteredCtx = { ...rawCtx };
  for (const ns of [...ALL_TEN_NAMESPACES, "schema"]) {
    if (rawCtx[ns] !== undefined) {
      meteredCtx[ns] = ns === "storage" ? wrapStorage(rawCtx[ns]) : wrapObj(rawCtx[ns], ns);
    }
  }

  return {
    ctx: meteredCtx,
    get calls() {
      return calls;
    },
    get ops() {
      return ops;
    },
    get overflowError() {
      return overflowError;
    },
    assertWithinBudget(maxAllowed = limit) {
      if (overflowError) throw overflowError;
      if (calls > maxAllowed) {
        throw new Error(`${label}: attempted ${calls} bridge calls, exceeding ceiling ${maxAllowed}`);
      }
    },
  };
}

async function withHostBridgeSpy(rawCtx, options, fn) {
  const maxAllowed = options?.maxAllowed ?? options?.limit ?? SANDBOX_BRIDGE_LIMIT;
  const spy = createHostBridgeSpy(rawCtx, options);
  try {
    const result = await fn(spy.ctx, spy);
    return { result, calls: spy.calls, ops: spy.ops };
  } finally {
    spy.assertWithinBudget(maxAllowed);
  }
}

function createFullStoreFixtures({ collectionCount = 3, itemsPerCollection = 12, withDraftRevisions = true } = {}) {
  const collections = [];
  const itemsByCollection = {};
  const revisionsById = new Map();

  for (let c = 0; c < collectionCount; c++) {
    const slug = c === 0 ? "products" : c === 1 ? "pages" : c === 2 ? "posts" : `col_${c}`;
    const label = slug.charAt(0).toUpperCase() + slug.slice(1);
    collections.push({
      slug,
      label,
      supports: ["drafts", "revisions"],
    });
    const list = [];
    for (let i = 0; i < itemsPerCollection; i++) {
      const id = `${slug}_item_${i}`;
      const draftRevisionId = withDraftRevisions ? `rev_draft_${slug}_${i}` : `rev_live_${slug}_${i}`;
      const liveRevisionId = `rev_live_${slug}_${i}`;
      if (withDraftRevisions) {
        revisionsById.set(draftRevisionId, {
          id: draftRevisionId,
          data: {
            title: `${label} Entry ${i} (Staged)`,
            excerpt: `Staged draft excerpt for ${slug}/${i}`,
            description: `Staged draft description for ${slug}/${i}`,
          },
        });
      }
      list.push({
        id,
        slug: `${slug}-entry-${i}`,
        status: "published",
        version: 2,
        liveRevisionId,
        draftRevisionId,
        data: {
          title: `${label} Entry ${i}`,
          excerpt: `Live excerpt for ${slug}/${i}`,
          description: `Live description for ${slug}/${i}`,
          ...(c === 0 ? { priceCents: 2400 + i * 100 } : {}),
        },
      });
    }
    itemsByCollection[slug] = list;
  }

  return { collections, itemsByCollection, revisionsById };
}

function createMockHost({
  role = 50,
  userId = "u_admin",
  collections,
  itemsByCollection,
  revisionsById = new Map(),
  sharedSettings = new Map(),
  sharedKv = new Map(),
  httpFetch = async () => Response.json({ choices: [{ message: { content: "Completed via HTTP" } }] }),
  kvWrites = [],
} = {}) {
  let revCounter = 1;
  const ctx = {
    plugin: { id: "dinkus-openclaw", version: "0.1.0" },
    site: { url: "https://site.example.test", name: "Example Store", locale: "en" },
    schema: {
      listCollections: async () => collections,
    },
    content: {
      list: async (slug, opts) => {
        const all = itemsByCollection[slug] ?? [];
        const limit = typeof opts?.limit === "number" ? opts.limit : all.length;
        return { items: all.slice(0, limit) };
      },
      get: async (slug, id) => (itemsByCollection[slug] ?? []).find(it => it.id === id) ?? null,
      getRevision: async (_slug, _id, revId) => revisionsById.get(revId) ?? null,
    },
    settings: {
      get: async k => sharedSettings.get(k)?.value ?? null,
      delete: async k => sharedSettings.delete(k),
      getVersioned: async k => sharedSettings.get(k) ?? null,
      compareAndSet: async (k, expectedRev, value) => {
        if ((sharedSettings.get(k)?.revision ?? null) !== expectedRev) return { applied: false };
        sharedSettings.set(k, { value, revision: String(++revCounter) });
        return { applied: true };
      },
    },
    kv: {
      get: async k => (sharedKv.has(k) ? sharedKv.get(k) : null),
      set: async (k, v) => {
        kvWrites.push(k);
        sharedKv.set(k, v);
      },
      delete: async k => sharedKv.delete(k),
    },
    http: { fetch: httpFetch },
    log: { info() {}, warn() {}, error() {}, debug() {} },
  };

  const makeRoute = (input, extra = {}) => ({
    input,
    ui: { surface: "admin-page", locale: "en", direction: "ltr", ...extra.ui },
    user: { id: userId, email: `${userId}@example.test`, name: userId, role, createdAt: "" },
    request: {
      url: "https://site.example.test/_emdash/api/plugins/dinkus-openclaw/chat",
      method: "POST",
      headers: extra.headers ?? {},
    },
  });

  return { ctx, makeRoute, sharedSettings, sharedKv, kvWrites };
}

test("manifest matches all exported sandbox and native plugin entrypoints and no raw ctx leaks below entrypoints", () => {
  const manifest = JSON.parse(
    fs.readFileSync(new URL("../bridge-budget.manifest.json", import.meta.url), "utf8"),
  );
  assert.equal(manifest.hardLimit, 30);
  assert.equal(manifest.defaultCeiling, 27);

  const manifestRoutes = new Set(
    manifest.entrypoints.filter(e => e.surface === "route").map(e => e.name),
  );
  for (const routeName of Object.keys(plugin.routes ?? {})) {
    assert.ok(manifestRoutes.has(routeName), `Sandbox route "${routeName}" missing from manifest`);
  }

  const nativePlugin = createPlugin();
  for (const routeName of Object.keys(nativePlugin.routes ?? {})) {
    assert.ok(manifestRoutes.has(routeName), `Native route "${routeName}" missing from manifest`);
  }
  assert.deepEqual(Object.keys(nativePlugin.hooks ?? {}), []);
  assert.deepEqual(Object.keys(nativePlugin.mcp?.tools ?? {}), []);

  // CI guardrail (`D4`): raw `ctx: PluginContext` must only appear on the 4 manifest route entrypoints.
  for (const relPath of ["../src/chat-engine.ts", "../src/admin.ts"]) {
    const src = fs.readFileSync(new URL(relPath, import.meta.url), "utf8");
    const matches = [...src.matchAll(/(\w+)\s*\([^)]*?\bctx\s*:\s*PluginContext\b/gs)].map(
      m => m[1],
    );
    const allowedEntrypoints = new Set([
      "openclawChatRoute",
      "openclawAdmin",
      "openclawEditorPanel",
      "openclawPairRoute",
    ]);
    for (const fnName of matches) {
      assert.ok(
        allowedEntrypoints.has(fnName),
        `Unexpected raw ctx: PluginContext helper "${fnName}" in ${relPath}`,
      );
    }
  }
});

test("bridge gate meters all 10 namespaces + schema, preserves receiver binding, counts failures, and fails closed on unknown surfaces", async () => {
  const makeNamespace = name => ({
    selfName: name,
    async ping() {
      if (this.selfName !== name) throw new Error(`wrong receiver for ${name}`);
      return name;
    },
    async fail() {
      throw new Error(`${name}-boom`);
    },
  });

  const rawCtx = {
    plugin: { id: "dinkus-openclaw", version: "0.1.0" },
    site: { url: "https://site.example.test", name: "Site", locale: "en" },
    storage: {
      orders: makeNamespace("storage.orders"),
    },
    kv: makeNamespace("kv"),
    settings: makeNamespace("settings"),
    http: makeNamespace("http"),
    email: makeNamespace("email"),
    cron: makeNamespace("cron"),
    log: makeNamespace("log"),
    users: makeNamespace("users"),
    media: makeNamespace("media"),
    content: makeNamespace("content"),
    schema: makeNamespace("schema"),
    unknownInternalBridge: { call: async () => "should-not-run" },
  };

  const gate = createBridgeBudgetGate(rawCtx, { label: "namespace-test" });

  // Detached method calls across storage nested collection + other 9 namespaces + schema
  const detachedStorageGet = gate.ctx.storage.orders.ping;
  assert.equal(await detachedStorageGet(), "storage.orders");
  for (const ns of ALL_TEN_NAMESPACES.filter(n => n !== "storage").concat("schema")) {
    const detached = gate.ctx[ns].ping;
    assert.equal(await detached(), ns);
  }
  assert.equal(gate.spent, 11);

  // Failed calls are still counted and never refunded
  await assert.rejects(() => gate.ctx.kv.fail(), /kv-boom/);
  assert.equal(gate.spent, 12);

  // Unknown top-level surface must fail closed without dispatching
  assert.throws(
    () => gate.ctx.unknownInternalBridge.call(),
    /unknown or un-metered bridge surface "unknownInternalBridge"/,
  );
  assert.equal(gate.spent, 12);
});

test("reservation algebra rejects invalid numbers, prevents capacity manufacturing in nested scopes, and handles concurrent Promise.all contention", async () => {
  const rawCtx = {
    plugin: { id: "dinkus-openclaw", version: "0.1.0" },
    site: { url: "https://site.example.test", name: "Site", locale: "en" },
    kv: { get: async k => k },
    settings: { get: async () => null },
    log: { info() {} },
  };

  for (const badLimit of [-1, 31, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => createBridgeBudgetGate(rawCtx, { limit: badLimit }), RangeError);
  }

  // Zero limit is allowed and immediately blocks dispatch
  const zeroGate = createBridgeBudgetGate(rawCtx, { limit: 0 });
  assert.equal(zeroGate.remainingUnreserved(), 0);
  assert.equal(zeroGate.canAfford(0), true);
  assert.equal(zeroGate.canAfford(1), false);
  assert.throws(() => zeroGate.ctx.kv.get("a"), BridgeBudgetExhaustedError);

  const gate = createBridgeBudgetGate(rawCtx, { limit: 30, label: "algebra" });
  for (const badArg of [-1, 1.2, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => gate.canAfford(badArg), RangeError);
    assert.throws(() => gate.tryReserve(badArg), RangeError);
  }

  const parent = gate.tryReserve(10, "parent");
  assert.ok(parent);
  assert.equal(gate.reserved, 10);
  assert.equal(gate.remainingUnreserved(), 20);

  // Boundary+1 on remaining unreserved fails proactively
  assert.equal(gate.tryReserve(21, "too-much"), null);
  assert.equal(gate.reserved, 10);

  // Nested sub-reservation carves from parent without manufacturing capacity
  const child = parent.tryReserve(4, "child");
  assert.ok(child);
  assert.equal(parent.remaining(), 6);
  assert.equal(child.remaining(), 4);
  assert.equal(gate.reserved, 10);
  assert.equal(parent.tryReserve(7, "exceeds-parent"), null);

  await child.ctx.kv.get("one");
  assert.equal(gate.spent, 1);
  assert.equal(gate.reserved, 9);
  assert.equal(child.remaining(), 3);

  // Exceeding child reservation fails closed without stealing parent's remaining 6
  await child.ctx.kv.get("two");
  await child.ctx.kv.get("three");
  await child.ctx.kv.get("four");
  assert.throws(() => child.ctx.kv.get("five"), err => isBridgeBudgetExhaustedError(err));
  assert.equal(parent.remaining(), 6);

  // Releasing parent returns unused 6 calls back to gate
  parent.release();
  assert.equal(gate.reserved, 0);
  assert.equal(gate.remainingUnreserved(), 26);

  // Concurrent Promise.all sub-reservation contention never oversubscribes
  const freshGate = createBridgeBudgetGate(rawCtx, { limit: 30, label: "concurrent" });
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      freshGate.withReservation(8, `worker-${idx}`, async scope => {
        await scope.ctx.kv.get(`w-${idx}`);
        return idx;
      }),
    ),
  );
  const succeeded = results.filter(r => r.ok).length;
  const deferred = results.filter(r => !r.ok).length;
  assert.equal(succeeded, 3);
  assert.equal(deferred, 2);
  assert.equal(freshGate.spent, 3);
  assert.equal(freshGate.reserved, 0);
});

test("chat-engine.ts 42+ call fan-out path stays <= 27 calls under outer host-boundary finally spy across local, HTTP, and paired-agent modes", async () => {
  const { collections, itemsByCollection, revisionsById } = createFullStoreFixtures({
    collectionCount: 3,
    itemsPerCollection: 12,
    withDraftRevisions: true,
  });

  // 1. Local preview mode with boundEntry + 3 collections x 12 pending-draft items + proposal staging
  {
    const { ctx, makeRoute } = createMockHost({
      role: 50,
      collections,
      itemsByCollection,
      revisionsById,
    });
    const { result, calls } = await withHostBridgeSpy(
      ctx,
      { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: "chat:local-42+" },
      meteredCtx =>
        plugin.routes.chat.handler(
          makeRoute({
            action: "send_message",
            prompt: "Update excerpt for products_item_0 in products, pages, and posts",
            boundEntry: { collection: "products", entryId: "products_item_0", title: "Products Entry 0" },
          }),
          meteredCtx,
        ),
    );
    assert.equal(result.ok, true);
    assert.ok(calls <= BRIDGE_BUDGET_SAFE_CEILING, `Expected <= 27 calls, got ${calls}`);
    assert.ok(result.proposals.length >= 1, "Proposal should stage cleanly using hydrated target draft");
  }

  // 2. Live HTTP Gateway mode with boundEntry + 3 collections x 12 pending-draft items
  {
    const sharedSettings = new Map([
      [
        "connection",
        {
          revision: "1",
          value: JSON.stringify({
            gatewayUrl: "https://gateway.example.test",
            agentId: "blaze",
            gatewayToken: "oc_tok_test_value",
            authorityMode: "propose_with_approval",
            enabledCollections: ["products", "pages", "posts"],
          }),
        },
      ],
    ]);
    const { ctx, makeRoute } = createMockHost({
      role: 50,
      collections,
      itemsByCollection,
      revisionsById,
      sharedSettings,
      httpFetch: async () =>
        Response.json({
          choices: [
            {
              message: {
                content:
                  'Here is an update:\n```emdash-proposal\n{"collection":"products","entryId":"products_item_0","summary":"Refine copy","proposedFields":{"excerpt":"Refined live copy"}}\n```',
              },
            },
          ],
        }),
    });
    const { result, calls } = await withHostBridgeSpy(
      ctx,
      { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: "chat:http-42+" },
      meteredCtx =>
        plugin.routes.chat.handler(
          makeRoute({
            action: "send_message",
            prompt: "Check products, pages, and posts and refine products_item_0",
            boundEntry: { collection: "products", entryId: "products_item_0" },
          }),
          meteredCtx,
        ),
    );
    assert.equal(result.ok, true);
    assert.ok(calls <= BRIDGE_BUDGET_SAFE_CEILING, `Expected <= 27 calls, got ${calls}`);
    assert.equal(result.proposals.length, 1);
  }

  // 3. Paired-agent mode with boundEntry + 3 collections x 12 pending-draft items
  {
    const sharedSettings = new Map([
      [
        "connection",
        {
          revision: "1",
          value: JSON.stringify({
            gatewayUrl: "https://agent-session.openclaw.local",
            agentId: "openclaw",
            gatewayToken: "oc_sess_test_value",
            authorityMode: "propose_with_approval",
            pairedAgentPoll: true,
            enabledCollections: ["products", "pages", "posts"],
          }),
        },
      ],
    ]);
    const { ctx, makeRoute } = createMockHost({
      role: 50,
      collections,
      itemsByCollection,
      revisionsById,
      sharedSettings,
    });
    const { result, calls } = await withHostBridgeSpy(
      ctx,
      { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: "chat:paired-42+" },
      meteredCtx =>
        plugin.routes.chat.handler(
          makeRoute({
            action: "send_message",
            prompt: "Inspect products, pages, and posts",
            boundEntry: { collection: "products", entryId: "products_item_0" },
          }),
          meteredCtx,
        ),
    );
    assert.equal(result.ok, true);
    assert.ok(calls <= BRIDGE_BUDGET_SAFE_CEILING, `Expected <= 27 calls, got ${calls}`);
  }
});

test("many-collection fan-out and workspace snapshots return explicit continuations instead of silent truncation and keep reads side-effect-free", async () => {
  const { collections, itemsByCollection, revisionsById } = createFullStoreFixtures({
    collectionCount: 25,
    itemsPerCollection: 4,
    withDraftRevisions: false,
  });
  const sharedKv = new Map([
    ["pairing_code", "oc_pair_existing123"],
    ["pairing_code_expires_at", Date.now() + 600_000],
  ]);
  const kvWrites = [];
  const { ctx, makeRoute } = createMockHost({
    role: 50,
    collections,
    itemsByCollection,
    revisionsById,
    sharedKv,
    kvWrites,
  });

  // 1. Standalone get_workspace across 25 collections stays <= 27 calls, records pendingCollectionSlugs, and performs zero automations writes
  const { result: wsSnap, calls: wsCalls } = await withHostBridgeSpy(
    ctx,
    { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: "chat:get_workspace-25cols" },
    meteredCtx => plugin.routes.chat.handler(makeRoute({ action: "get_workspace" }), meteredCtx),
  );
  assert.equal(wsSnap.ok, true);
  assert.ok(wsCalls <= BRIDGE_BUDGET_SAFE_CEILING, `Expected <= 27 calls, got ${wsCalls}`);
  assert.ok(
    (wsSnap.snapshotContinuation?.pendingCollectionSlugs?.length ?? 0) > 0,
    "Unqueried collections must be reported in snapshotContinuation.pendingCollectionSlugs",
  );
  assert.equal(
    kvWrites.includes("openclaw_automations_v1"),
    false,
    "Read path must not write default automations to KV",
  );

  // 2. Prompt mentioning 15 collections stays <= 27 calls and reports deferredQueryCollections explicitly
  const mentionPrompt = collections
    .slice(0, 15)
    .map(c => `@${c.slug}`)
    .join(" ");
  const { result: turnSnap, calls: turnCalls } = await withHostBridgeSpy(
    ctx,
    { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: "chat:send_message-15cols" },
    meteredCtx =>
      plugin.routes.chat.handler(
        makeRoute({ action: "send_message", prompt: `Review ${mentionPrompt}` }),
        meteredCtx,
      ),
  );
  assert.equal(turnSnap.ok, true);
  assert.ok(turnCalls <= BRIDGE_BUDGET_SAFE_CEILING, `Expected <= 27 calls, got ${turnCalls}`);
  assert.ok(
    (turnSnap.snapshotContinuation?.deferredQueryCollections?.length ?? 0) > 0,
    "Collections beyond per-turn budget must be surfaced in snapshotContinuation.deferredQueryCollections",
  );
});

test("legacy proposal hydration (chat-engine.ts:992) stays <= 27 calls per invocation and drains 20 items losslessly across continuations", async () => {
  const { collections, itemsByCollection, revisionsById } = createFullStoreFixtures({
    collectionCount: 2,
    itemsPerCollection: 20,
    withDraftRevisions: true,
  });
  const twentyLegacy = Array.from({ length: 20 }, (_, i) => ({
    proposalId: `prop_legacy_batch_${i}`,
    collection: "products",
    entryId: `products_item_${i}`,
    summary: `Legacy update ${i}`,
    proposedFields: { excerpt: `Updated excerpt ${i}` },
  }));
  const sharedSettings = new Map([
    [
      "connection",
      {
        revision: "1",
        value: JSON.stringify({
          gatewayUrl: "https://agent-session.openclaw.local",
          agentId: "openclaw",
          gatewayToken: "oc_sess_tok",
          authorityMode: "propose_with_approval",
          pairedAgentPoll: true,
          enabledCollections: ["products", "pages"],
        }),
      },
    ],
  ]);
  const sharedKv = new Map([
    ["pairing_code", "oc_pair_legacy123"],
    ["pairing_code_expires_at", Date.now() + 600_000],
    ["pending_proposals", twentyLegacy],
  ]);
  const { ctx, makeRoute } = createMockHost({
    role: 50,
    collections,
    itemsByCollection,
    revisionsById,
    sharedSettings,
    sharedKv,
  });

  // Pass 1: migrates prefix within budget and leaves tail durably in pending_proposals
  const { result: snap1, calls: calls1 } = await withHostBridgeSpy(
    ctx,
    { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: "legacy-drain-1" },
    meteredCtx => plugin.routes.chat.handler(makeRoute({ action: "get_workspace" }), meteredCtx),
  );
  assert.ok(calls1 <= BRIDGE_BUDGET_SAFE_CEILING, `Expected <= 27 calls, got ${calls1}`);
  assert.equal(snap1.snapshotContinuation?.legacyMigrationPending, true);
  assert.ok(snap1.proposals.length >= 1 && snap1.proposals.length < 20);
  assert.ok(Array.isArray(sharedKv.get("pending_proposals")) && sharedKv.get("pending_proposals").length > 0);

  // Subsequent continuation calls drain all remaining legacy proposals without drops or duplicates
  let latestSnap = snap1;
  for (let round = 2; round <= 6 && latestSnap.snapshotContinuation?.legacyMigrationPending; round++) {
    const { result, calls } = await withHostBridgeSpy(
      ctx,
      { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: `legacy-drain-${round}` },
      meteredCtx => plugin.routes.chat.handler(makeRoute({ action: "get_workspace" }), meteredCtx),
    );
    assert.ok(calls <= BRIDGE_BUDGET_SAFE_CEILING, `Round ${round} used ${calls} > 27`);
    latestSnap = result;
  }

  assert.equal(latestSnap.snapshotContinuation?.legacyMigrationPending, undefined);
  assert.equal(sharedKv.has("pending_proposals"), false);
  const ids = new Set(latestSnap.proposals.map(p => p.proposalId));
  assert.equal(ids.size, 20, "All 20 legacy proposals must be hydrated with zero drops or duplicates");
});

test("complete_turn with 20 emdash-proposal fences and all admin/editor/pair/native entrypoints stay <= 27 calls", async () => {
  const { collections, itemsByCollection, revisionsById } = createFullStoreFixtures({
    collectionCount: 2,
    itemsPerCollection: 20,
    withDraftRevisions: true,
  });
  const sharedSettings = new Map([
    [
      "connection",
      {
        revision: "1",
        value: JSON.stringify({
          gatewayUrl: "https://agent-session.openclaw.local",
          agentId: "openclaw",
          gatewayToken: "oc_sess_pair_tok",
          authorityMode: "propose_with_approval",
          pairedAgentPoll: true,
          enabledCollections: ["products", "pages"],
        }),
      },
    ],
  ]);
  const sharedKv = new Map([
    ["pairing_code", "oc_pair_code_1"],
    ["pairing_code_expires_at", Date.now() + 600_000],
  ]);
  const { ctx, makeRoute } = createMockHost({
    role: 50,
    collections,
    itemsByCollection,
    revisionsById,
    sharedSettings,
    sharedKv,
  });

  // Enqueue paired turn
  const { result: queued } = await withHostBridgeSpy(
    ctx,
    { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: "enqueue-paired" },
    meteredCtx =>
      plugin.routes.chat.handler(
        makeRoute({ action: "send_message", prompt: "Update all products" }),
        meteredCtx,
      ),
  );
  const turnId = queued.threads[0].activeRunId;
  assert.ok(turnId);

  // Reply containing 20 uncached emdash-proposal fences must fail closed with PROPOSAL_BATCH_EXCEEDS_BUDGET
  // (zero silent truncation, turn remains active so agent can split/retry)
  const twentyFences = Array.from(
    { length: 20 },
    (_, i) =>
      `\`\`\`emdash-proposal\n{"collection":"products","entryId":"products_item_${i}","summary":"Update ${i}","proposedFields":{"excerpt":"New excerpt ${i}"}}\n\`\`\``,
  ).join("\n");

  const { result: batchRejected, calls: rejectCalls } = await withHostBridgeSpy(
    ctx,
    { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: "pair:complete_turn-20fences-reject" },
    meteredCtx =>
      plugin.routes.pair.handler(
        makeRoute({
          action: "complete_turn",
          sessionToken: "oc_sess_pair_tok",
          turnId,
          reply: `Done:\n${twentyFences}`,
        }),
        meteredCtx,
      ),
  );
  assert.equal(batchRejected.ok, false);
  assert.equal(batchRejected.error, "PROPOSAL_BATCH_EXCEEDS_BUDGET");
  assert.ok(rejectCalls <= BRIDGE_BUDGET_SAFE_CEILING, `complete_turn reject used ${rejectCalls} > 27`);

  // Bounded batch (4 fences) + 45 crowded threads completes cleanly <= 27 calls
  const fortyFiveThreads = Array.from({ length: 45 }, (_, i) => ({
    conversationId: `conv_pair_crowd_${i}`,
    ownerUserId: "u_admin",
    visibility: "personal",
    title: `Thread ${i}`,
    scopeGroup: "products",
    status: "idle",
    createdAt: new Date(Date.now() - i * 1000).toISOString(),
    updatedAt: new Date(Date.now() - i * 1000).toISOString(),
    messages: [],
  }));
  const existingThreads = sharedKv.get("chat_threads_v2") ?? [];
  sharedKv.set("chat_threads_v2", [...existingThreads, ...fortyFiveThreads]);

  const fourFences = Array.from(
    { length: 4 },
    (_, i) =>
      `\`\`\`emdash-proposal\n{"collection":"products","entryId":"products_item_${12 + i}","summary":"Update ${12 + i}","proposedFields":{"excerpt":"New excerpt ${12 + i}"}}\n\`\`\``,
  ).join("\n");

  const { result: completed, calls: completeCalls } = await withHostBridgeSpy(
    ctx,
    { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: "pair:complete_turn-4fences" },
    meteredCtx =>
      plugin.routes.pair.handler(
        makeRoute({
          action: "complete_turn",
          sessionToken: "oc_sess_pair_tok",
          turnId,
          reply: `Done:\n${fourFences}`,
        }),
        meteredCtx,
      ),
  );
  assert.equal(completed.ok, true);
  assert.equal(completed.proposalIds.length, 4);
  assert.ok(completeCalls <= BRIDGE_BUDGET_SAFE_CEILING, `complete_turn used ${completeCalls} > 27`);

  // Also cover admin, editor/assistant, and native createPlugin() routes under outer spy
  const { calls: adminCalls } = await withHostBridgeSpy(
    ctx,
    { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: "route:admin" },
    meteredCtx => plugin.routes.admin.handler(makeRoute({ type: "page_load" }), meteredCtx),
  );
  assert.ok(adminCalls <= BRIDGE_BUDGET_SAFE_CEILING);

  const { calls: editorCalls } = await withHostBridgeSpy(
    ctx,
    { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: "route:editor/assistant" },
    meteredCtx =>
      plugin.routes["editor/assistant"].handler(
        makeRoute(
          { type: "form_submit", action_id: "collaborate_entry", values: { instruction: "Tighten copy" } },
          { ui: { entry: { collection: "products", id: "products_item_0" } } },
        ),
        meteredCtx,
      ),
  );
  assert.ok(editorCalls <= BRIDGE_BUDGET_SAFE_CEILING);

  const nativePlugin = createPlugin();
  const { calls: nativeCalls } = await withHostBridgeSpy(
    ctx,
    { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: "native:chat" },
    meteredCtx =>
      nativePlugin.routes.chat.handler({
        ...meteredCtx,
        ...makeRoute({ action: "get_workspace" }),
      }),
  );
  assert.ok(nativeCalls <= BRIDGE_BUDGET_SAFE_CEILING);
});

test("budget exhaustion injected at every step 1..N is never swallowed by catch blocks and causes zero side effects on overflow", async () => {
  const { collections, itemsByCollection, revisionsById } = createFullStoreFixtures({
    collectionCount: 2,
    itemsPerCollection: 3,
    withDraftRevisions: true,
  });

  // Probe baseline call count for get_workspace + send_message
  const probeHost = createMockHost({ role: 50, collections, itemsByCollection, revisionsById });
  const { calls: wsBaseline } = await withHostBridgeSpy(
    probeHost.ctx,
    { limit: 30, label: "probe" },
    meteredCtx => plugin.routes.chat.handler(probeHost.makeRoute({ action: "get_workspace" }), meteredCtx),
  );

  for (let failAt = 1; failAt <= wsBaseline; failAt++) {
    const { ctx, makeRoute } = createMockHost({
      role: 50,
      collections,
      itemsByCollection,
      revisionsById,
    });
    let dispatchCount = 0;
    const injectingProxy = {
      ...ctx,
      schema: new Proxy(ctx.schema, {
        get(t, p) {
          const v = Reflect.get(t, p, t);
          if (typeof v !== "function") return v;
          return (...args) => {
            dispatchCount += 1;
            if (dispatchCount === failAt) {
              throw new BridgeBudgetExhaustedError("injected exhaustion", {
                operation: `schema.${String(p)}`,
                spent: dispatchCount - 1,
                reserved: 0,
                limit: failAt - 1,
                requested: 1,
                reason: "limit_exceeded",
              });
            }
            return Reflect.apply(v, t, args);
          };
        },
      }),
      settings: new Proxy(ctx.settings, {
        get(t, p) {
          const v = Reflect.get(t, p, t);
          if (typeof v !== "function") return v;
          return (...args) => {
            dispatchCount += 1;
            if (dispatchCount === failAt) {
              throw new BridgeBudgetExhaustedError("injected exhaustion", {
                operation: `settings.${String(p)}`,
                spent: dispatchCount - 1,
                reserved: 0,
                limit: failAt - 1,
                requested: 1,
                reason: "limit_exceeded",
              });
            }
            return Reflect.apply(v, t, args);
          };
        },
      }),
      kv: new Proxy(ctx.kv, {
        get(t, p) {
          const v = Reflect.get(t, p, t);
          if (typeof v !== "function") return v;
          return (...args) => {
            dispatchCount += 1;
            if (dispatchCount === failAt) {
              throw new BridgeBudgetExhaustedError("injected exhaustion", {
                operation: `kv.${String(p)}`,
                spent: dispatchCount - 1,
                reserved: 0,
                limit: failAt - 1,
                requested: 1,
                reason: "limit_exceeded",
              });
            }
            return Reflect.apply(v, t, args);
          };
        },
      }),
      content: new Proxy(ctx.content, {
        get(t, p) {
          const v = Reflect.get(t, p, t);
          if (typeof v !== "function") return v;
          return (...args) => {
            dispatchCount += 1;
            if (dispatchCount === failAt) {
              throw new BridgeBudgetExhaustedError("injected exhaustion", {
                operation: `content.${String(p)}`,
                spent: dispatchCount - 1,
                reserved: 0,
                limit: failAt - 1,
                requested: 1,
                reason: "limit_exceeded",
              });
            }
            return Reflect.apply(v, t, args);
          };
        },
      }),
    };

    await assert.rejects(
      () => plugin.routes.chat.handler(makeRoute({ action: "get_workspace" }), injectingProxy),
      err => Boolean(err && err[BRIDGE_BUDGET_EXHAUSTED_SYMBOL] === true),
      `Exhaustion at step ${failAt} must not be swallowed`,
    );
    assert.equal(
      dispatchCount,
      failAt,
      `No extra fallback/log calls may run after exhaustion at step ${failAt}`,
    );
  }
});

test("proposal actions with 10 legacy pending_proposals stay <= 27 calls and preserve legacyMigrationPending", async () => {
  const { collections, itemsByCollection, revisionsById } = createFullStoreFixtures({
    collectionCount: 2,
    itemsPerCollection: 12,
    withDraftRevisions: true,
  });
  const tenLegacy = Array.from({ length: 10 }, (_, i) => ({
    proposalId: `prop_legacy_act_${i}`,
    collection: "products",
    entryId: `products_item_${i}`,
    summary: `Legacy ${i}`,
    proposedFields: { excerpt: `Excerpt ${i}` },
  }));
  const baseProposal = {
    proposalId: "prop_active_1",
    revisionNumber: 1,
    conversationId: "conv_default",
    agentId: "blaze",
    collection: "products",
    entryId: "products_item_0",
    entrySlug: "products-entry-0",
    entryTitle: "Products Entry 0",
    baseRev: "pending-browser-rev",
    summary: "Update excerpt",
    targetTool: "emdash.content.saveDraft",
    proposedFields: { excerpt: "Updated excerpt" },
    diffs: [
      {
        field: "excerpt",
        label: "excerpt",
        before: "Staged draft excerpt for products/0",
        after: "Updated excerpt",
        addedLines: 1,
        removedLines: 1,
      },
    ],
    status: "pending",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  for (const [actionName, payload] of [
    ["stamp_proposal_rev", { action: "stamp_proposal_rev", proposalId: "prop_active_1", baseRev: "v2:rev_draft_products_0" }],
    ["rebase_proposal", { action: "rebase_proposal", proposalId: "prop_active_1", baseRev: "v2:rev_draft_products_0" }],
    ["revise_proposal", { action: "revise_proposal", proposalId: "prop_active_1", proposedFields: { excerpt: "Revised copy" } }],
    ["begin_apply_proposal", { action: "begin_apply_proposal", proposalId: "prop_active_1" }],
    ["record_proposal_receipt", { action: "record_proposal_receipt", proposalId: "prop_active_1", status: "rejected" }],
    ["reconcile_proposal", { action: "reconcile_proposal", proposalId: "prop_active_1", status: "outcome_unknown" }],
  ]) {
    const seededProposal =
      actionName === "reconcile_proposal"
        ? { ...baseProposal, status: "outcome_unknown" }
        : baseProposal;
    const sharedSettings = new Map([
      [
        "connection",
        {
          revision: "1",
          value: JSON.stringify({
            gatewayUrl: "https://agent-session.openclaw.local",
            agentId: "blaze",
            gatewayToken: "oc_tok",
            authorityMode: "propose_with_approval",
            enabledCollections: ["products", "pages"],
          }),
        },
      ],
    ]);
    const sharedKv = new Map([
      ["pairing_code", "oc_pair_prop_act"],
      ["pairing_code_expires_at", Date.now() + 600_000],
      ["pending_proposals", structuredClone(tenLegacy)],
      ["revision_proposals_v2", [structuredClone(seededProposal)]],
    ]);
    const { ctx, makeRoute } = createMockHost({
      role: 50,
      collections,
      itemsByCollection,
      revisionsById,
      sharedSettings,
      sharedKv,
    });
    const { result, calls } = await withHostBridgeSpy(
      ctx,
      { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: `proposal:${actionName}` },
      meteredCtx => plugin.routes.chat.handler(makeRoute(payload), meteredCtx),
    );
    assert.equal(result.ok, true, `${actionName} failed: ${JSON.stringify(result)}`);
    assert.ok(calls <= BRIDGE_BUDGET_SAFE_CEILING, `${actionName} used ${calls} > 27`);
    assert.equal(
      result.snapshotContinuation?.legacyMigrationPending,
      true,
      `${actionName} must propagate legacyMigrationPending`,
    );
  }
});

test("40-thread exact cap + boundEntry never evicts threads holding pending proposals/approvals and send_message tail migrates legacy proposals", async () => {
  const { collections, itemsByCollection, revisionsById } = createFullStoreFixtures({
    collectionCount: 2,
    itemsPerCollection: 4,
    withDraftRevisions: false,
  });

  const make40Threads = () =>
    Array.from({ length: 40 }, (_, i) => ({
      conversationId: `conv_p_${i}`,
      ownerUserId: "u_admin",
      visibility: "personal",
      title: `Thread ${i}`,
      scopeGroup: "products",
      status: "idle",
      createdAt: new Date(Date.now() - i * 1000).toISOString(),
      updatedAt: new Date(Date.now() - i * 1000).toISOString(),
      messages: [],
    }));

  // 1. Exact 40 threads + boundEntry (41st thread) in get_workspace preserves oldest thread conv_p_39 holding pending proposal
  {
    const sharedKv = new Map([
      ["pairing_code", "oc_pair_40"],
      ["pairing_code_expires_at", Date.now() + 600_000],
      ["chat_threads_v2", make40Threads()],
      [
        "revision_proposals_v2",
        [
          {
            proposalId: "prop_protect_39",
            revisionNumber: 1,
            conversationId: "conv_p_39",
            agentId: "openclaw",
            collection: "products",
            entryId: "products_item_0",
            entrySlug: "products-entry-0",
            entryTitle: "Products Entry 0",
            baseRev: "v2:rev_live_products_0",
            summary: "Protected proposal",
            targetTool: "emdash.content.saveDraft",
            proposedFields: { excerpt: "New" },
            diffs: [],
            status: "pending",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      ],
    ]);
    const { ctx, makeRoute } = createMockHost({
      role: 50,
      collections,
      itemsByCollection,
      revisionsById,
      sharedKv,
    });
    const { result, calls } = await withHostBridgeSpy(
      ctx,
      { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: "40cap:get_workspace" },
      meteredCtx =>
        plugin.routes.chat.handler(
          makeRoute({
            action: "get_workspace",
            boundEntry: { collection: "products", entryId: "products_item_0", title: "Products Entry 0" },
          }),
          meteredCtx,
        ),
    );
    assert.ok(calls <= BRIDGE_BUDGET_SAFE_CEILING, `get_workspace used ${calls} > 27`);
    assert.equal(
      result.threads.some(t => t.conversationId === "conv_p_39"),
      true,
      "Oldest thread holding pending proposal must survive 40-thread boundEntry addition in get_workspace",
    );
  }

  // 2. Exact 40 threads + boundEntry in send_message preserves conv_p_39 holding pending exec approval
  {
    const sharedKv = new Map([
      ["pairing_code", "oc_pair_40_send"],
      ["pairing_code_expires_at", Date.now() + 600_000],
      ["chat_threads_v2", make40Threads()],
      [
        "gateway_exec_approvals_v1",
        [
          {
            approvalId: "appr_protect_39",
            conversationId: "conv_p_39",
            kind: "exec",
            agentId: "openclaw",
            command: "echo hi",
            allowedDecisions: ["allow-once", "deny"],
            reviewerBound: true,
            status: "pending",
            createdAt: new Date().toISOString(),
          },
        ],
      ],
    ]);
    const { ctx, makeRoute } = createMockHost({
      role: 50,
      collections,
      itemsByCollection,
      revisionsById,
      sharedKv,
    });
    const { result, calls } = await withHostBridgeSpy(
      ctx,
      { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: "40cap:send_message" },
      meteredCtx =>
        plugin.routes.chat.handler(
          makeRoute({
            action: "send_message",
            prompt: "Inspect products",
            boundEntry: { collection: "products", entryId: "products_item_0", title: "Products Entry 0" },
          }),
          meteredCtx,
        ),
    );
    assert.ok(calls <= SANDBOX_BRIDGE_LIMIT, `send_message used ${calls} > 30`);
    assert.equal(
      result.threads.some(t => t.conversationId === "conv_p_39"),
      true,
      "Oldest thread holding pending approval must survive 40-thread boundEntry addition in send_message",
    );
  }

  // 3. send_message with 10 legacy pending_proposals inside tailScope migrates non-zero prefix cleanly
  {
    const tenLegacy = Array.from({ length: 10 }, (_, i) => ({
      proposalId: `prop_send_legacy_${i}`,
      collection: "products",
      entryId: `products_item_${i % 4}`,
      summary: `Legacy ${i}`,
      proposedFields: { excerpt: `Excerpt ${i}` },
    }));
    const sharedKv = new Map([
      ["pairing_code", "oc_pair_send_leg"],
      ["pairing_code_expires_at", Date.now() + 600_000],
      ["pending_proposals", tenLegacy],
    ]);
    const { ctx, makeRoute } = createMockHost({
      role: 50,
      collections,
      itemsByCollection,
      revisionsById,
      sharedKv,
    });
    const { result, calls } = await withHostBridgeSpy(
      ctx,
      { limit: SANDBOX_BRIDGE_LIMIT, maxAllowed: BRIDGE_BUDGET_SAFE_CEILING, label: "send_message:legacy" },
      meteredCtx =>
        plugin.routes.chat.handler(
          makeRoute({ action: "send_message", prompt: "Inspect products" }),
          meteredCtx,
        ),
    );
    assert.ok(calls <= BRIDGE_BUDGET_SAFE_CEILING, `send_message used ${calls} > 27`);
    assert.ok(result.proposals.length > 0, "tailScope must hydrate legacy proposals instead of zero-room truncation");
    assert.ok(sharedKv.get("pending_proposals").length < 10, "pending_proposals must shrink");
  }
});

