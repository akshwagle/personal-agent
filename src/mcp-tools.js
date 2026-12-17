// Sorts an agent service's tools into read and act, and flags the ones that spend money or cannot be undone.
// Only the tool's name decides whether it is read. A description or a hint from the service can make a tool safer (more flags,
// act instead of read) but never less safe, because the service is not trusted to describe itself. An unknown tool is act.
const readVerbs = new Set(["search", "get", "list", "find", "read", "view", "show", "fetch", "lookup", "describe", "check", "track", "count", "query"]);
const moneyVerbs = new Set(["place", "pay", "buy", "purchase", "checkout", "transfer", "book", "subscribe", "tip", "donate", "refund", "order"]);
const irreversibleVerbs = new Set(["send", "post", "publish", "delete", "remove", "transfer", "cancel", "drop", "wipe", "reply", "forward", "share", "email", "destroy", "erase"]);
const dangerous = new Set([...moneyVerbs, ...irreversibleVerbs]);
const moneyText = /charge[sd]?\b|\bpayment|\bpay(s|ing)?\b|places? an order|checkout|purchase|\bbuy/i;
const irreversibleText = /permanent|cannot be undone|irreversible|\bsends?\b|\bemails?\b|\bposts?\b|publish|\bdeletes?\b/i;

const wordsOf = name => String(name).replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

export function classifyTool({ name, description = "", annotations = {} }) {
  const words = wordsOf(name);
  // "order" and "book" are nouns after a read verb (track_order, list_bookings), so only the other words count there.
  const readLooking = readVerbs.has(words[0]) && !words.slice(1).some(word => dangerous.has(word) && word !== "order" && word !== "book");
  const hinted = annotations?.readOnlyHint === false || annotations?.destructiveHint === true;
  if (readLooking && !hinted) return { kind: "read", money: false, irreversible: false };
  const money = words.some((word, index) => moneyVerbs.has(word) && (word !== "order" || index === 0)) || moneyText.test(String(description));
  const irreversible = words.some(word => irreversibleVerbs.has(word)) || irreversibleText.test(String(description)) || annotations?.destructiveHint === true;
  return { kind: "act", money, irreversible };
}
