// A fake DynamoDB for the store's tests: GetItem, PutItem, UpdateItem and
// DeleteItem on one table keyed by `pk`, with the expressions store/dynamo.js
// writes: conditions made of attribute_not_exists(x), x < v, x <= v, x = v,
// OR and parentheses; updates made of SET x = v and ADD x v.

const val = (a) => ("N" in a ? Number(a.N) : "S" in a ? a.S : "B" in a ? Buffer.from(a.B) : "BOOL" in a ? a.BOOL : null);
const eq = (a, b) => (Buffer.isBuffer(a) && Buffer.isBuffer(b) ? a.equals(b) : a === b);

function evalCond(expr, item, names, values) {
  const toks = expr.match(/attribute_not_exists\([^)]+\)|\(|\)|OR|AND|<=|<|=|[#:][A-Za-z0-9_]+|pk/g);
  let i = 0;
  const attr = (t) => (t === "pk" ? "pk" : names[t]);
  const get = (name) => (item && name in item ? val(item[name]) : undefined);
  function primary() {
    const t = toks[i++];
    if (t === "(") { const v = orExpr(); i++; return v; }
    if (t.startsWith("attribute_not_exists")) {
      const n = t.slice(21, -1).trim();
      return !item || !(attr(n) in item);
    }
    const left = get(attr(t));
    const op = toks[i++];
    const right = val(values[toks[i++]]);
    if (left === undefined) return false;
    if (op === "<") return left < right;
    if (op === "<=") return left <= right;
    if (op === "=") return eq(left, right);
    throw new Error(`fake: op ${op}`);
  }
  function andExpr() { let v = primary(); while (toks[i] === "AND") { i++; const r = primary(); v = v && r; } return v; }
  function orExpr() { let v = andExpr(); while (toks[i] === "OR") { i++; const r = andExpr(); v = v || r; } return v; }
  return orExpr();
}

const conditionFailed = (item) => Object.assign(new Error("The conditional request failed"), { name: "ConditionalCheckFailedException", Item: item });

export function fakeDynamo() {
  const table = new Map();
  const ops = [];
  const send = async ({ op, input }) => {
    ops.push({ op, input });
    const k = input.Key?.pk?.S ?? input.Item?.pk?.S;
    const cur = table.get(k);
    const check = () => {
      if (input.ConditionExpression && !evalCond(input.ConditionExpression, cur, input.ExpressionAttributeNames || {}, input.ExpressionAttributeValues || {})) {
        throw conditionFailed(input.ReturnValuesOnConditionCheckFailure === "ALL_OLD" ? cur : undefined);
      }
    };
    if (op === "GetItem") return { Item: cur };
    if (op === "PutItem") { check(); table.set(k, structuredClone(input.Item)); return {}; }
    if (op === "DeleteItem") { check(); table.delete(k); return {}; }
    if (op === "UpdateItem") {
      check();
      const next = structuredClone(cur || { pk: { S: k } });
      const names = input.ExpressionAttributeNames || {}, values = input.ExpressionAttributeValues || {};
      for (const [, verb, body] of input.UpdateExpression.matchAll(/(SET|ADD)\s+(.+?)(?=\s+(?:SET|ADD)\s|$)/g)) {
        for (const clause of body.split(",").map((s) => s.trim())) {
          if (verb === "SET") { const [n, v] = clause.split("=").map((s) => s.trim()); next[names[n]] = values[v]; }
          else {
            const [n, v] = clause.split(/\s+/);
            const old = next[names[n]] ? Number(next[names[n]].N) : 0;
            next[names[n]] = { N: String(old + Number(values[v].N)) };
          }
        }
      }
      table.set(k, next);
      return { Attributes: next };
    }
    throw new Error(`fake: ${op}`);
  };
  return { send, table, ops };
}
