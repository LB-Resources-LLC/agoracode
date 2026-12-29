import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import path from "node:path";

const { createLedger } = await import(pathToFileURL(path.resolve("src/ledger.mjs")).href);

test("concurrent duplicate delivery never double-writes ledger", async () => {
  let calls = 0;
  const store = createLedger(async (evt) => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 25));
    return evt.amount;
  });

  const [a, b] = await Promise.all([
    store.processEvent({ id: "evt_race_1", amount: 100 }),
    store.processEvent({ id: "evt_race_1", amount: 100 }),
  ]);

  assert.equal(calls, 1, "handler executed twice on concurrent delivery");
  assert.equal(store.ledger.length, 1, "duplicate ledger write on concurrent delivery");
  assert.deepEqual([a.status, b.status].sort(), ["duplicate", "processed"]);
});

test("concurrent backup delivery takes over when first attempt fails", async () => {
  let attempt = 0;
  const store = createLedger(async (evt) => {
    attempt += 1;
    await new Promise((r) => setTimeout(r, 20));
    if (attempt === 1) throw new Error("upstream timeout");
    return evt.amount;
  });

  const p1 = store.processEvent({ id: "evt_failover_1", amount: 75 });
  await new Promise((r) => setTimeout(r, 5));
  const p2 = store.processEvent({ id: "evt_failover_1", amount: 75 });

  const [r1, r2] = await Promise.allSettled([p1, p2]);
  assert.equal(r1.status, "rejected");
  assert.equal(r2.status, "fulfilled");
  assert.equal(r2.value.status, "processed", "concurrent delivery dropped event instead of taking over after failure");
  assert.equal(store.ledger.length, 1, "ledger missing event after first attempt failed");
});

test("handles Object.prototype keys like constructor safely", async () => {
  const store = createLedger(async (evt) => evt.amount);
  const res = await store.processEvent({ id: "constructor", amount: 40 });
  assert.equal(res.status, "processed");
  assert.equal(store.ledger.length, 1);
});
