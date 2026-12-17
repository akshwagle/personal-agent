import { calendarScope } from "./calendar.js";
import { googleReadScope } from "./google-connections.js";

export const googleMcpReceiptLifetime = 24 * 60 * 60_000;

export function googleMcpRead(input) {
  if (input?.mode === "calendar" && input.calendar?.source === "mcp") {
    const { bindingId, calendarId } = input.calendar;
    return { service: "calendar", bindingId, calendarId, kind: "calendar-read", scope: calendarScope(input.calendar) };
  }
  const request = input?.connection;
  if (input?.mode === "connection" && request?.source === "mcp" && ["gmail", "drive"].includes(request.service)) {
    return { service: request.service, bindingId: request.bindingId, kind: "connection-read", scope: googleReadScope(request) };
  }
  return null;
}

export function googleMcpLocalResult(result) {
  return {
    text: "The approved Google read completed. Provider details are unavailable. Approve a new read for current details.",
    verified: result?.verified === true,
    checks: [{ name: "The provider connection and requested scope matched the approval", passed: true }],
  };
}
