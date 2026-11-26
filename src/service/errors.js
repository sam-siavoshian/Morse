// JSON-RPC error codes and a small typed error the service and CLI share.
// Kept local to src/service (the daemon owns its wire protocol).

export const RPC = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  // Morse application codes (reserved -32000..-32099 is "server error").
  app: -32000,
  noSession: -32001,
  cancelled: -32002,
  permission: -32003,
  unsupported: -32004,
  busy: -32005,
};

export class RpcError extends Error {
  constructor(message, code = RPC.app, data = undefined) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }
  toJSON() {
    return { code: this.code, message: this.message, ...(this.data !== undefined && { data: this.data }) };
  }
}

export const notFound = (what) => new RpcError(what, RPC.methodNotFound);
export const badParams = (msg) => new RpcError(msg, RPC.invalidParams);
export const noSession = (id) => new RpcError(`No session ${id}`, RPC.noSession);
