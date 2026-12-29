import test from "node:test";
import assert from "node:assert/strict";
import { createLedger } from "../src/ledger.mjs";

test("processes distinct events and rejects sequential duplicate", async () => {
  let calls = 0;
  const store = createLedger(async (evt) => {
    calls += 1;
    return evt.amount * 2;
  });

  const first = await store.processEvent({ id: "evt_101", amount: 50 });
  const dup = await store.processEvent({ id: "evt_101", amount: 50 });
  const second = await store.processEvent({ id: "evt_102", amount: 25 });

  assert.equal(first.status, "processed");
  assert.equal(dup.status, "duplicate");
  assert.equal(second.status, "processed");
  assert.equal(calls, 2);
  assert.equal(store.ledger.length, 2);
});
