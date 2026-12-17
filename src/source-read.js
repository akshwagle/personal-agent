import { createHash } from "node:crypto";

export const sourceReadMode = "source-read";

export function sourceReadScope(read, standingRead) {
  return createHash("sha256").update(JSON.stringify([read, standingRead])).digest("hex");
}
