// Schema & validation for outside OS surface parts (`kind: "os"`).
//
//   {
//     kind: "os",
//     surface: "scripting" | "document" | "device" | "ui-action",
//     verb: string,
//     args?: object,
//     undo?: { verb: string, args?: object }
//   }

export const OS_SURFACES = Object.freeze(["scripting", "document", "device", "ui-action"]);

export function validateOsPart(part) {
  const errors = [];
  const bad = (m) => errors.push(m);
  if (!part || typeof part !== "object") return { ok: false, errors: ["os part is not an object"] };
  if (part.kind !== "os") bad(`os part kind must be "os", got ${JSON.stringify(part.kind)}`);
  if (!OS_SURFACES.includes(part.surface)) bad(`os part surface must be one of ${OS_SURFACES.join(", ")}`);
  if (typeof part.verb !== "string" || !part.verb.trim()) bad("os part needs a non-empty verb");
  if (part.args != null && (typeof part.args !== "object" || Array.isArray(part.args))) bad("os part args must be an object");
  if (part.undo != null && (typeof part.undo !== "object" || typeof part.undo.verb !== "string")) bad("os part undo must be { verb, args? }");

  const a = part.args || {};
  if (part.surface === "document" && ["write", "write-document", "import", "open-document"].includes(part.verb)) {
    if (typeof a.path !== "string" || !a.path.trim()) bad("document os part needs args.path");
    if (["write", "write-document"].includes(part.verb) && typeof a.content !== "string") bad("document write needs args.content (string)");
  }
  if (part.surface === "scripting" && ["run", "send-event", "tell", "invoke-com"].includes(part.verb)) {
    if (typeof a.script !== "string" && typeof a.command !== "string") bad("scripting os part needs args.script or args.command");
  }
  return { ok: errors.length === 0, errors };
}

export default { OS_SURFACES, validateOsPart };
