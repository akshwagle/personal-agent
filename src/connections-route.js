// The shared handler behind /api/app-connections on the Mac and the phone page. Returns [status, body].
// On the Mac, Connect connects here. On the phone, Connect only asks: the Mac does the connecting and keeps the token.
import { appKeyFor, connectionLabel } from "./connection-record.js";
import { failure } from "./connection-messages.js";

// The plain failure for a refused or failed record, so the phone and the Mac show the same words. {app} is filled in by the screen.
const failureFor = item => {
  if (item.revoked) return null;
  if (item.status === "refused") {
    const code = item.requirements.find(step => step.key.startsWith("refused:"))?.code ?? "refused-by-service";
    const { message, next } = failure(code, { app: "{app}" });
    return { code, message, next };
  }
  if (item.status === "failed") {
    const { message, next } = failure("unreachable", { device: item.device === "mac" ? "Mac" : "phone" });
    return { code: "unreachable", message, next };
  }
  return null;
};
const view = (broker, viewer) => ({ connections: broker.records().map(item => ({ id: item.id, appKey: item.appKey, device: item.device, adapter: item.adapter, status: item.status,
  requirements: item.requirements, answers: item.answers, updatedAt: item.updatedAt, label: connectionLabel(item, viewer), failure: failureFor(item) })) });

// The only two settings panes a screen may ask to open. A page never sends an address of its own.
const panes = Object.freeze({ automation: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility" });

export async function connectionsRoute({ method, input = {}, broker, viewer, remote = async () => null, openPane = async () => {} }) {
  if (!broker) return [503, { error: "Connections are not ready on this Mac yet." }];
  if (method === "GET") return [200, view(broker, viewer)];
  if (input?.op === "open-setting") {
    if (viewer !== "mac" || !Object.hasOwn(panes, input.pane)) return [400, { error: "Only this Mac can open its Privacy settings." }];
    await openPane(panes[input.pane]);
    return [200, view(broker, viewer)];
  }
  const name = typeof input?.name === "string" ? input.name.trim() : "";
  if (!["connect", "settle", "revoke"].includes(input?.op) || (input.op !== "settle" && (!name || name.length > 80))) return [400, { error: "Choose an app and connect, settle or revoke it." }];
  if (input.op === "revoke") { await broker.revoke(appKeyFor(name)); return [200, view(broker, viewer)]; }
  if (input.op === "settle") { await broker.settle({ remote: await remote() }); return [200, view(broker, viewer)]; }
  const answers = input.answers && typeof input.answers === "object" && !Array.isArray(input.answers) ? input.answers : {};
  if (viewer === "phone") {
    broker.request({ name, answers });
    await broker.settle({ remote: await remote() });
    return [200, view(broker, viewer)];
  }
  const result = await broker.begin({ name, answers, remote: null });
  return [200, { result: { status: result.status, code: result.code, message: result.message, next: result.next }, ...view(broker, viewer) }];
}
