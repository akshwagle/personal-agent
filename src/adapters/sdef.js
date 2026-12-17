// Turns a Mac app's scripting dictionary (sdef) into tools. The dictionary is data from the app, so every name is checked before
// it can reach a script, and only what the dictionary itself lists can ever be asked for.
import { classifyTool } from "../mcp-tools.js";

const MAX_CLASSES = 12;
const MAX_PROPERTIES = 20;
const SAFE_NAME = /^[a-z][a-z0-9 -]{0,40}$/i;
const SIMPLE_TYPES = new Set(["text", "integer", "real", "boolean"]);
// Words the generic classifier does not know but that cannot be undone on a Mac.
const IRREVERSIBLE = new Set(["empty", "erase", "format", "eject", "restart", "shut", "log", "delete", "remove", "quit"]);
const FRONT = new Set(["show", "reveal", "activate", "open", "select", "bring"]);

const attr = (tag, name) => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag)?.slice(1).find(value => value !== undefined) ?? null;
const unescape = text => text.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const read = (tag, name) => { const value = attr(tag, name); return value === null ? null : unescape(value); };
const snake = name => name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
const camel = name => name.toLowerCase().replace(/[^a-z0-9]+(.)?/g, (_m, letter) => (letter ?? "").toUpperCase());

/** { commands, classes } from the dictionary text. Malformed input gives empty lists. */
export function parseSdef(xml) {
  const empty = { commands: [], classes: [] };
  if (typeof xml !== "string" || !xml.includes("<")) return empty;
  const text = xml.replace(/<!--[\s\S]*?-->/g, "");
  const tags = [...text.matchAll(/<(\/?)([a-z][a-z-]*)\b([^<>]*?)(\/?)>/gi)];
  const commands = []; const classes = [];
  let current = null;
  for (const [, closing, tag, body] of tags) {
    if (closing) { if (tag === "command" || tag === "class" || tag === "class-extension") current = null; continue; }
    if (tag === "command") {
      const name = read(body, "name");
      current = name && read(body, "hidden") !== "yes" ? { kind: "command", item: { name, description: read(body, "description") ?? "", direct: null, params: [] } } : null;
      if (current) commands.push(current.item);
      if (/\/\s*$/.test(body)) current = null;
    } else if (tag === "class" || tag === "class-extension") {
      const name = read(body, "name") ?? read(body, "extends");
      current = name && read(body, "hidden") !== "yes" ? { kind: "class", item: { name, plural: read(body, "plural") ?? `${name}s`, description: read(body, "description") ?? "", properties: [], elements: [] } } : null;
      if (current) classes.push(current.item);
      if (/\/\s*$/.test(body)) current = null;
    } else if (current?.kind === "command" && tag === "direct-parameter") {
      current.item.direct = { type: read(body, "type") ?? "text", optional: read(body, "optional") === "yes" };
    } else if (current?.kind === "command" && tag === "parameter") {
      const name = read(body, "name");
      if (name) current.item.params.push({ name, type: read(body, "type") ?? "text", optional: read(body, "optional") === "yes" });
    } else if (current?.kind === "class" && tag === "property" && read(body, "hidden") !== "yes") {
      const name = read(body, "name");
      if (name) current.item.properties.push({ name, type: read(body, "type") ?? "text", readOnly: read(body, "access") === "r", description: read(body, "description") ?? "" });
    } else if (current?.kind === "class" && tag === "element") {
      const type = read(body, "type"); if (type) current.item.elements.push(type);
    }
  }
  return { commands, classes };
}

// Only a command can bring an app to the front; a class named "open file alarm" cannot.
const flags = (name, base, isCommand) => {
  const words = name.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  return { ...base, irreversible: base.irreversible || words.some(word => IRREVERSIBLE.has(word)), needsFront: isCommand && words.some(word => FRONT.has(word)) };
};
const tool = (name, description, schema, extra) => {
  const verdict = classifyTool({ name });
  // A dictionary command that takes input can change things whatever its name says ("find ... replace"), so it is never a read.
  const changes = extra.op === "command" && (extra.direct || (extra.params ?? []).length > 0);
  return { name, description, kind: changes ? "act" : verdict.kind, money: verdict.money, ...flags(name, { irreversible: verdict.irreversible }, extra.op === "command"), inputSchema: { type: "object", properties: schema, additionalProperties: false }, ...extra };
};

/** The tools a dictionary offers. A class gives list, count, make and (when it has an id) delete tools; a command gives a tool
 *  when everything it needs is plain text, a number or a yes/no. A command that needs an object reference is left out. */
export function toolsFromSdef(parsed) {
  const tools = [];
  const seen = new Set();
  const add = item => { if (item.name && !seen.has(item.name)) { seen.add(item.name); tools.push(item); } };
  for (const cls of (parsed?.classes ?? []).filter(item => item.name !== "application" && SAFE_NAME.test(item.name) && SAFE_NAME.test(item.plural)).slice(0, MAX_CLASSES)) {
    const properties = cls.properties.filter(item => SAFE_NAME.test(item.name)).slice(0, MAX_PROPERTIES);
    if (!properties.length) continue;
    const plural = snake(cls.plural); const single = snake(cls.name);
    const base = { class: cls.name, plural: cls.plural };
    add({ ...tool(`list_${plural}`, `List ${cls.plural} (${cls.description || cls.name}), up to 50 at a time.`, {
      limit: { type: "integer", minimum: 1, maximum: 50 },
      properties: { type: "array", items: { type: "string", enum: properties.map(item => item.name) }, maxItems: 8 } }, { op: "list", ...base }), kind: "read", irreversible: false });
    add({ ...tool(`count_${plural}`, `Count the ${cls.plural}.`, {}, { op: "count", ...base }), kind: "read", irreversible: false });
    const writable = properties.filter(item => !item.readOnly);
    if (writable.length) add(tool(`make_${single}`, `Make a new ${cls.name}.`, { properties: { type: "object", properties: Object.fromEntries(writable.map(item => [item.name, { type: SIMPLE_TYPES.has(item.type) ? item.type : "string" }])), additionalProperties: false } }, { op: "make", ...base }));
    if (properties.some(item => item.name === "id")) add({ ...tool(`delete_${single}`, `Delete one ${cls.name} by its id.`, { id: { type: "string" } }, { op: "delete", ...base }), irreversible: true });
  }
  for (const cmd of parsed?.commands ?? []) {
    if (!SAFE_NAME.test(cmd.name)) continue;
    if ((cmd.direct && !SIMPLE_TYPES.has(cmd.direct.type)) || cmd.params.some(item => !SIMPLE_TYPES.has(item.type) || !SAFE_NAME.test(item.name))) continue;
    if (cmd.name === "show" || cmd.name === "get" || cmd.name === "set") continue;
    const schema = { ...(cmd.direct ? { value: { type: cmd.direct.type === "text" ? "string" : cmd.direct.type } } : {}), ...Object.fromEntries(cmd.params.map(item => [item.name, { type: item.type === "text" ? "string" : item.type }])) };
    add(tool(snake(cmd.name), cmd.description || cmd.name, schema, { op: "command", command: cmd.name, direct: Boolean(cmd.direct), params: cmd.params.map(item => item.name) }));
  }
  return tools;
}

export { camel, snake };
