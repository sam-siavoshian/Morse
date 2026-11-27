// The store's two versions behave the same: in memory, and on DynamoDB (here
// against a fake that evaluates the expressions the DynamoDB version writes).
import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryStore } from "../src/store/memory.js";
import { createDynamoStore, compileWhen } from "../src/store/dynamo.js";
import { fakeDynamo } from "./fake-dynamo.js";

const kinds = {
  memory: () => createMemoryStore(),
  dynamodb: () => createDynamoStore({ table: "morse", send: fakeDynamo().send }),
};

for (const [kind, make] of Object.entries(kinds)) {
  test(`${kind}: get, put, del`, async () => {
    const s = make();
    assert.equal(await s.get("a"), null);
    assert.equal(await s.put("a", { state: "x", n: 2, body: Buffer.from("hi") }, { ttl: 4e9 }), true);
    const it = await s.get("a");
    assert.equal(it.state, "x"); assert.equal(it.n, 2); assert.equal(it.ttl, 4e9);
    assert.equal(Buffer.from(it.body).toString(), "hi");
    assert.equal(await s.del("a"), true);
    assert.equal(await s.get("a"), null);
  });

  test(`${kind}: add counts up, and a cap stops at the limit`, async () => {
    const s = make();
    for (let i = 1; i <= 3; i++) assert.deepEqual((await s.add("c", { n: 1 }, { cap: { field: "n", max: 3 } })).ok, true);
    const over = await s.add("c", { n: 1 }, { cap: { field: "n", max: 3 } });
    assert.equal(over.ok, false);
    assert.equal((await s.get("c")).n, 3);
    const multi = await s.add("d", { credits: 1.25, steps: 1 }, { ttl: 4e9 });
    assert.equal(multi.item.credits, 1.25);
    await s.add("d", { credits: 0.5, steps: 1 });
    const d = await s.get("d");
    assert.equal(d.credits, 1.75); assert.equal(d.steps, 2);
    // A cap on a field the item doesn't have yet passes.
    assert.equal((await s.add("d", { n: 1 }, { cap: { field: "n", max: 1 } })).ok, true);
  });

  test(`${kind}: conditions`, async () => {
    const s = make();
    assert.equal(await s.put("k", { runId: "r1", expiresAt: 10 }, { when: { absent: true } }), true);
    assert.equal(await s.put("k", { runId: "r2", expiresAt: 10 }, { when: { absent: true } }), false);
    assert.equal(await s.put("k", { runId: "r2", expiresAt: 20 }, { when: { or: [{ absent: true }, { field: "expiresAt", lt: 5 }] } }), false);
    assert.equal(await s.put("k", { runId: "r2", expiresAt: 20 }, { when: { or: [{ absent: true }, { field: "expiresAt", lt: 11 }] } }), true);
    assert.equal(await s.del("k", { when: { field: "runId", eq: "r1" } }), false);
    // lt on a missing field is false, as in DynamoDB.
    await s.put("done", { state: "done" });
    assert.equal(await s.put("done", { state: "running", claimUntil: 9 }, { when: { or: [{ absent: true }, { field: "claimUntil", lt: 1e15 }] } }), false);
    assert.equal(await s.del("k", { when: { field: "runId", eq: "r2" } }), true);
  });
}

test("dynamodb: the expressions it sends", async () => {
  const d = fakeDynamo();
  const s = createDynamoStore({ table: "morse", send: d.send });
  await s.add("rq#u#1", { n: 1 }, { ttl: 99, cap: { field: "n", max: 6 } });
  const u = d.ops[0].input;
  assert.equal(d.ops[0].op, "UpdateItem");
  assert.equal(u.TableName, "morse");
  assert.equal(u.UpdateExpression, "SET #ttl = :ttl ADD #a0 :a0");
  assert.equal(u.ConditionExpression, "attribute_not_exists(#cap) OR #cap <= :cap");
  assert.deepEqual(u.ExpressionAttributeValues[":cap"], { N: "5" });
  const names = {}, values = {};
  assert.equal(compileWhen({ or: [{ absent: true }, { field: "expiresAt", lt: 5 }] }, names, values), "(attribute_not_exists(pk) OR #expiresAt < :w0)");
  assert.throws(() => compileWhen({ field: "bad name", eq: 1 }, {}, {}), /Bad attribute/);
  // Other errors are not swallowed.
  const broken = createDynamoStore({ table: "t", send: async () => { throw Object.assign(new Error("throttled"), { name: "ProvisionedThroughputExceededException" }); } });
  await assert.rejects(broken.put("a", { x: 1 }, { when: { absent: true } }), /throttled/);
});

test("memory: items long past their ttl are dropped", async () => {
  let t = 0;
  const s = createMemoryStore({ now: () => t });
  await s.put("a", { x: 1 }, { ttl: 10 });
  t = 10_000 + 3_600_000 + 1;
  assert.equal(await s.get("a"), null);
});
