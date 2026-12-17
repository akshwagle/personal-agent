// Picks the project a spoken or typed command is about, so the agent can use that project's voice and people.
// It never chooses a write destination: it only names a project, or asks one question when two fit.

function normalize(value) {
  return String(value ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

// Text inside quotation marks is the message being written, not the command, so it never selects a project.
function withoutQuotes(words) {
  return String(words ?? "").replace(/"[^"]*"|“[^”]*”|'[^']{3,}'/gu, " ");
}

const hasPhrase = (haystack, phrase) => phrase !== "" && ` ${haystack} `.includes(` ${phrase} `);
const minimumWord = 4;

function peopleOf(project) {
  return String(project.relevantPeople ?? "").split(/[\n,;]+/).map(normalize).filter(Boolean)
    .flatMap(entry => [entry, entry.split(" ")[0]]).filter(word => word.length >= minimumWord || word.includes(" "));
}

export function resolveProject({ words, projects }) {
  const text = normalize(withoutQuotes(words));
  if (!text) return { status: "none" };
  const decide = matches => matches.length === 1 ? { status: "one", project: matches[0] } : { status: "ask", options: matches };

  const byName = projects.filter(project => hasPhrase(text, normalize(project.name)));
  if (byName.length) return decide(byName);

  const byWord = projects.filter(project => normalize(project.name).split(" ").some(word => word.length >= minimumWord && hasPhrase(text, word)));
  if (byWord.length) return decide(byWord);

  const byPerson = projects.filter(project => peopleOf(project).some(entry => hasPhrase(text, entry)));
  if (byPerson.length) return decide(byPerson);

  return { status: "none" };
}
