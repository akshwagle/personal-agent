// Turns a vague command into a precise task and lists what is still unclear. It only reads the words; it never calls a model.
const ops = { above: ">", over: ">", "more than": ">", "at least": ">=", below: "<", under: "<", "less than": "<" };
const knownApp = /\bapps?\b|swiggy|zomato|eatsure|magicpin|uber ?eats|domino|blinkit|zepto|instamart|amazon|flipkart|uber|ola|rapido/i;
const locationWord = /\bnear\b|\bat [A-Z]|\bin [A-Z]|\bto my\b|\bhome\b|\boffice\b|address/;
const moneyVerb = /\b(order|buy|pay|book|purchase|send|post|delete|share|transfer)\b/i;
const noCard = /\b(?:(?:do not|don'?t|dont) have (?:any|a)|no|without (?:a |any )?)\s*(?:credit |debit )?(?:card|payment method)/i;

function filtersIn(text) {
  const found = [];
  for (const match of text.matchAll(/\b(above|over|at least|more than|below|under|less than)\s+(\d+(?:\.\d+)?)\s*(\+|stars?|rating|rated)?/gi)) {
    const op = ops[match[1].toLowerCase()];
    const tail = text.slice(match.index, match.index + match[0].length + 12);
    const before = text.slice(Math.max(0, match.index - 3), match.index);
    const field = /rating|star/i.test(tail) ? "rating" : /₹|rs\.?|rupees|\$/i.test(before + tail) ? "price" : "value";
    found.push({ field, op, value: Number(match[2]) });
  }
  return found;
}

export function rewritePrompt({ text = "", answers = {} } = {}) {
  const source = String(text);
  const filters = filtersIn(source);
  const readOnly = noCard.test(source) || !moneyVerb.test(source);
  const compares = /compar|best|options|\ball\b.*\bapps\b/i.test(source);
  const cleaned = source.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  const constraints = [];
  if (noCard.test(source)) constraints.push("do not place an order");
  else if (readOnly) constraints.push("read only, change nothing");
  for (const filter of filters) constraints.push(`only include ${filter.field} ${filter.op} ${filter.value}`);
  const output = /list|compar|best|options/i.test(source) ? "A ranked list comparing the options, best first" : "A short answer";

  const needs = [];
  if (/\b(order|book|deliver)\b/i.test(source)) {
    if (!knownApp.test(source) && !answers.app) needs.push("app");
    if (!locationWord.test(source) && !answers.location) needs.push("location");
  }
  const text_ = { app: "Which app should I use?", location: "Where should it be delivered, or near which place?" };
  const questions = needs.slice(0, 3).map(key => text_[key]);
  const goal = compares ? `Compare options: ${cleaned}` : cleaned;
  return { goal, filters, constraints, output, readOnly, needs: needs.slice(0, 3), questions,
    prompt: [goal, ...constraints.map(item => `Constraint: ${item}.`), `Answer with: ${output}.`].join("\n") };
}
