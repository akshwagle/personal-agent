// The one script every Mac app tool runs. It is a constant: the app, the operation and every value arrive as one JSON argument,
// so nothing the app, the model or the owner typed is ever spliced into script text. Property and class names come from the
// app's own dictionary (checked in sdef.js) and are only used as object keys here.
export const MAC_SCRIPT = `
function run(argv) {
  var job = JSON.parse(argv[0]);
  var camel = function (name) { return String(name).toLowerCase().replace(/[^a-z0-9]+(.)?/g, function (m, c) { return (c || "").toUpperCase(); }); };
  var plain = function (value) { return value instanceof Date ? value.toISOString() : (value === undefined ? null : value); };
  var out;
  if (job.op === "ax-read" || job.op === "ax-press") {
    var windows = Application("System Events").processes.byName(job.name).windows;
    if (job.op === "ax-press") { windows[0].buttons.byName(job.label).click(); return JSON.stringify({ pressed: job.label }); }
    var found = windows[0].entireContents().slice(0, Math.min(job.limit || 100, 200));
    var rows = [];
    for (var i = 0; i < found.length; i++) {
      var row = {};
      ["role", "name", "value"].forEach(function (key) { try { row[key] = plain(found[i][key]()); } catch (e) { row[key] = null; } });
      rows.push(row);
    }
    return JSON.stringify(rows);
  }
  var app = Application(job.path);
  if (job.op === "ping") return JSON.stringify({ name: app.name() });
  if (job.op === "command") {
    var args = [];
    if (job.direct) args.push(job.value);
    var named = {};
    Object.keys(job.params || {}).forEach(function (key) { named[camel(key)] = job.params[key]; });
    if (Object.keys(named).length) args.push(named);
    var result = app[camel(job.command)].apply(app, args);
    return JSON.stringify({ done: true, result: plain(result) });
  }
  var collection = app[camel(job.plural)];
  if (job.op === "count") return JSON.stringify({ count: collection.length });
  if (job.op === "list") {
    var total = Math.min(job.limit, collection.length);
    out = [];
    for (var n = 0; n < total; n++) {
      var item = collection[n]; var record = {};
      job.properties.forEach(function (name) { try { record[name] = plain(item[camel(name)]()); } catch (e) { record[name] = null; } });
      out.push(record);
    }
    return JSON.stringify(out);
  }
  if (job.op === "make") {
    var values = {};
    Object.keys(job.values || {}).forEach(function (key) { values[camel(key)] = job.values[key]; });
    var made = app[camel(job.class).charAt(0).toUpperCase() + camel(job.class).slice(1)](values);
    collection.push(made);
    return JSON.stringify({ made: true });
  }
  if (job.op === "delete") { collection.byId(job.id).delete(); return JSON.stringify({ deleted: true }); }
  throw new Error("Unknown operation");
}`;
