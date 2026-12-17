// Speaks a short completion notice on the Mac with the built-in say command. One owner switch (setting "macSpokenNotices").
const limit = 200;

function spoken(value) {
  const text = String(value ?? "").replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().replace(/^-+\s*/, "");
  return [...text].slice(0, limit).join("");
}

export function createMacSpeaker({ run, settings }) {
  return {
    async speak(value) {
      const text = spoken(value);
      if (!text || settings.setting("macSpokenNotices", true) === false) return false;
      try {
        // "--" ends the options, so nothing in the text can be read as one.
        return ((await run("say", ["--", text]))?.code ?? 0) === 0;
      } catch { return false; }
    },
  };
}
