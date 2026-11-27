// The store on DynamoDB: one on-demand table, partition key `pk` (a string),
// TTL on the `ttl` attribute. Same interface as store/memory.js.
//
//   createDynamoStore({ table, send })
//     send({ op, input }) -> the DynamoDB API's answer for op
//       op: "GetItem" | "UpdateItem" | "PutItem" | "DeleteItem"
//
// `send` is a thin wrapper over the AWS SDK (sdkSend below, used in Lambda,
// where the Node.js runtime ships @aws-sdk/client-dynamodb). Tests pass a fake
// that understands the few expressions built here.

import { holds } from "./memory.js";

const ATTR = /^[A-Za-z][A-Za-z0-9_]*$/;

export function marshal(v) {
  if (typeof v === "number") return { N: String(v) };
  if (typeof v === "string") return { S: v };
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { B: v };
  if (typeof v === "boolean") return { BOOL: v };
  if (v == null) return { NULL: true };
  throw new Error("The store keeps numbers, strings and bytes only.");
}

export function unmarshal(a) {
  if (!a) return undefined;
  if ("N" in a) return Number(a.N);
  if ("S" in a) return a.S;
  if ("B" in a) return Buffer.from(a.B);
  if ("BOOL" in a) return a.BOOL;
  if ("NULL" in a) return null;
  return undefined;
}

const fromItem = (item) => {
  if (!item) return null;
  const out = {};
  for (const [k, v] of Object.entries(item)) if (k !== "pk") out[k] = unmarshal(v);
  return out;
};

// A condition (see store/memory.js) as a DynamoDB ConditionExpression.
export function compileWhen(when, names, values) {
  const name = (f) => {
    if (!ATTR.test(f)) throw new Error(`Bad attribute name ${f}`);
    const k = `#${f}`; names[k] = f; return k;
  };
  const value = (v) => { const k = `:w${Object.keys(values).length}`; values[k] = marshal(v); return k; };
  const one = (w) => {
    if (w.or) return `(${w.or.map(one).join(" OR ")})`;
    if (w.absent) return "attribute_not_exists(pk)";
    if ("lt" in w) return `${name(w.field)} < ${value(w.lt)}`;
    if ("eq" in w) return `${name(w.field)} = ${value(w.eq)}`;
    throw new Error("Unknown condition.");
  };
  return one(when);
}

const failed = (e) => e?.name === "ConditionalCheckFailedException" || e?.__type?.endsWith?.("ConditionalCheckFailedException");

export function createDynamoStore({ table, send }) {
  if (!table) throw new Error("createDynamoStore needs a table name.");
  const Key = (key) => ({ pk: { S: key } });

  return {
    kind: "dynamodb",

    async get(key) {
      const res = await send({ op: "GetItem", input: { TableName: table, Key: Key(key), ConsistentRead: true } });
      return fromItem(res?.Item);
    },

    async add(key, deltas, { ttl, cap } = {}) {
      const names = {}, values = {};
      const adds = Object.entries(deltas).map(([f, d], i) => {
        if (!ATTR.test(f)) throw new Error(`Bad attribute name ${f}`);
        names[`#a${i}`] = f; values[`:a${i}`] = marshal(d);
        return `#a${i} :a${i}`;
      });
      let expr = `ADD ${adds.join(", ")}`;
      if (ttl != null) { names["#ttl"] = "ttl"; values[":ttl"] = marshal(ttl); expr = `SET #ttl = :ttl ${expr}`; }
      let cond;
      if (cap) {
        // No item, or no such field yet, or room for the delta.
        if (!ATTR.test(cap.field)) throw new Error(`Bad attribute name ${cap.field}`);
        names["#cap"] = cap.field;
        values[":cap"] = marshal(cap.max - (deltas[cap.field] || 0));
        cond = "attribute_not_exists(#cap) OR #cap <= :cap";
      }
      try {
        const res = await send({ op: "UpdateItem", input: {
          TableName: table, Key: Key(key), UpdateExpression: expr,
          ExpressionAttributeNames: names, ExpressionAttributeValues: values,
          ...(cond ? { ConditionExpression: cond } : {}), ReturnValues: "ALL_NEW",
          ...(cond ? { ReturnValuesOnConditionCheckFailure: "ALL_OLD" } : {}),
        } });
        return { ok: true, item: fromItem(res?.Attributes) };
      } catch (e) {
        if (failed(e)) return { ok: false, item: fromItem(e.Item) };
        throw e;
      }
    },

    async put(key, item, { ttl, when } = {}) {
      const Item = { pk: { S: key } };
      for (const [k, v] of Object.entries({ ...item, ...(ttl != null ? { ttl } : {}) })) {
        if (!ATTR.test(k)) throw new Error(`Bad attribute name ${k}`);
        Item[k] = marshal(v);
      }
      const names = {}, values = {};
      const cond = when ? compileWhen(when, names, values) : null;
      try {
        await send({ op: "PutItem", input: {
          TableName: table, Item,
          ...(cond ? { ConditionExpression: cond } : {}),
          ...(Object.keys(names).length ? { ExpressionAttributeNames: names } : {}),
          ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
        } });
        return true;
      } catch (e) { if (failed(e)) return false; throw e; }
    },

    async del(key, { when } = {}) {
      const names = {}, values = {};
      const cond = when ? compileWhen(when, names, values) : null;
      try {
        await send({ op: "DeleteItem", input: {
          TableName: table, Key: Key(key),
          ...(cond ? { ConditionExpression: cond } : {}),
          ...(Object.keys(names).length ? { ExpressionAttributeNames: names } : {}),
          ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
        } });
        return true;
      } catch (e) { if (failed(e)) return false; throw e; }
    },
  };
}

// In Lambda: the AWS SDK v3 that the Node.js 22 runtime includes. Loaded only
// there, so nothing here needs it installed.
export async function sdkSend({ region } = {}) {
  const sdk = await import("@aws-sdk/client-dynamodb");
  const client = new sdk.DynamoDBClient({ region });
  const Commands = { GetItem: sdk.GetItemCommand, UpdateItem: sdk.UpdateItemCommand, PutItem: sdk.PutItemCommand, DeleteItem: sdk.DeleteItemCommand };
  return ({ op, input }) => client.send(new Commands[op](input));
}

export { holds };
export default createDynamoStore;
