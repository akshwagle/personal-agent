// Every installed app is listed. Apps in sensitive categories wait until the owner allows that category; paying or moving money
// asks every time even after that (see hardActions in permissions.js).
import { defaultOffLimits } from "./permissions.js";

const rules = [
  ["password-manager", /1password|bitwarden|lastpass|dashlane|keychain access|passwords|samsung pass|keepass|digilocker|aadhaar|yoti|secure folder/i],
  ["crypto-wallet", /coinbase|metamask|ledger|trust wallet|binance|crypto/i],
  ["payments", /phonepe|paytm|google pay|gpay|paypal|venmo|cash app|apple pay|razorpay|bhim|wise\b|mobikwik|slice|famapp|fampay|freecharge|amazon pay|\bwallet\b|\bcred\b|navi\b/i],
  ["banking", /\bbank\b|hdfc|icici|sbi\b|axis|kotak|chase|citi|wells fargo|revolut|monzo|barclays|hsbc|\bau 0101|yono|small finance|\bupi\b/i],
  ["system-settings", /^settings$|system settings|system preferences|terminal|activity monitor|disk utility|console\b/i],
  ["security-settings", /security|firewall|vpn|little snitch/i],
  ["health", /\bhealth\b|fitness|medical/i],
  ["messaging", /messages|whatsapp|telegram|signal|slack|discord|teams|zoom|facetime|mail\b|outlook|gmail/i],
  ["browser", /safari|chrome|firefox|arc\b|edge|brave/i],
  ["developer", /xcode|visual studio|vs code|android studio|iterm|github|docker|postman|cursor/i],
];
const moneyCategories = new Set(["banking", "payments", "crypto-wallet"]);

export function classifyApp(name) {
  const match = rules.find(([, pattern]) => pattern.test(name));
  return { category: match?.[0] ?? "other" };
}

export function appStates({ names, allowed = [] }) {
  return names.map(name => {
    const { category } = classifyApp(name);
    const waiting = defaultOffLimits.includes(category) && !allowed.includes(category);
    return { name, category, state: waiting ? "allow-first" : "ready", moneyAlwaysAsks: moneyCategories.has(category) };
  });
}
