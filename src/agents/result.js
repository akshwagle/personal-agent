// Turns whatever an agent returned into the one bounded shape the app keeps: text, and small text files.
import { cleanText, limits } from "./limits.js";

export function collector() {
  const texts = [];
  const artifacts = [];
  let length = 0;
  let kept = 0;
  let dropped = 0;
  return {
    text(value) {
      if (typeof value !== "string" || !value || length > limits.text) return;
      texts.push(value.slice(0, limits.text + 1));
      length += value.length;
    },
    file(name, mime, bytes) {
      const text = bytes.toString("utf8");
      // The name is only ever a label for a download: never a path.
      const safe = cleanText(String(name ?? "").split(/[/\\]/).pop(), 100, { lines: false }).replace(/^\.+/, "") || "file.txt";
      if (artifacts.length >= limits.artifacts || kept + bytes.length > limits.artifactBytes || !Buffer.from(text).equals(bytes) || text.includes("\u0000")) {
        dropped++;
        return;
      }
      kept += bytes.length;
      let unique = safe;
      for (let n = 2; artifacts.some(item => item.name === unique); n++) unique = `${n}-${safe}`;
      artifacts.push({ name: unique, mime: cleanText(mime, 100, { lines: false }) || "text/plain", bytes });
    },
    skip() { dropped++; },
    done() {
      const joined = cleanText(texts.join("\n"), limits.text);
      const note = dropped ? `\n\n(${dropped} item${dropped === 1 ? "" : "s"} not kept: only small text files are saved.)` : "";
      return { text: (joined || "The agent returned no text.") + note, artifacts };
    },
  };
}
