// Deterministic refund-request reader: text is data only (SEC-1). Integer minor units, no floats (NFR-2).
// Returns {intent, kind: "amount"|"everything"|"nonpositive"|"none", minor}.

function lev(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 9;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

const PHRASES = /money back|back my money|my money|pay(?:ing)? me back|give(?: it)? back|charge ?back|return my (?:money|payment)|reverse the (?:charge|payment)/;

export function hasRefundWord(text) {
  if (PHRASES.test(text)) return true;
  for (const w of text.match(/[a-z]+/g) ?? []) {
    if (w.length < 5) continue;
    if (w.startsWith("refund") || w.startsWith("reimburs")) return true;
    if (lev(w, "refund") <= 1 || lev(w, "refunds") <= 1 || lev(w, "refunded") <= 1 || lev(w, "reimburse") <= 2) return true;
  }
  return false;
}

export function normalise(text) {
  return String(text ?? "").normalize("NFKC").toLowerCase().replace(/[ \t\r\f\v]+/g, " ");
}

function stripIds(t) {
  return t
    .replace(/\b(?:\d{4}[ -]){3}\d{4}\b/g, " ")
    .replace(/\b\d{9,}\b/g, " ")
    .replace(/#\s*[\w-]+/g, " ")
    .replace(/\b(?:ending|ends)\s*(?:in|with)?\s*\d+/g, " ")
    .replace(/\b(?:order|ord|ticket|tkt|card|acct|account|invoice|ref|reference|case|id)\b\s*(?:id|no|number|num)?\s*[:.]?\s*[a-z0-9-]*\d[a-z0-9-]*/g, " ");
}

/** "30" "30.00" "30,50" "1,000.50" "1.000,50" -> minor units (Number) or null. */
export function toMinor(s) {
  const idx = Math.max(s.lastIndexOf("."), s.lastIndexOf(","));
  let major = s, frac = "00";
  if (idx >= 0) {
    const after = s.length - idx - 1;
    if (after >= 1 && after <= 2) { major = s.slice(0, idx); frac = s.slice(idx + 1).padEnd(2, "0"); }
  }
  major = major.replace(/[.,]/g, "");
  if (!/^\d{1,12}$/.test(major)) return null;
  return Number(major) * 100 + Number(frac);
}

const NUM = /(?<![\w.,])(?:([-−–]|minus\s+)\s*)?(?:[$€£¥]|usd|eur|gbp|etb)?\s*(\d+(?:[.,]\d+)*)/g;

function firstNumber(seg) {
  for (const m of seg.matchAll(NUM)) {
    const minor = toMinor(m[2]);
    if (minor === null) continue;
    return m[1] ? { negative: true, minor: -minor } : { negative: false, minor };
  }
  return null;
}

const tied = (seg) => hasRefundWord(seg) || /\b(amount|sum)\b/.test(seg);
const EVERYTHING = [
  /\b(?:refund|reimburse|return|give)\w*\s+(?:me\s+)?(?:back\s+)?(?:for\s+)?(?:my\s+|the\s+|your\s+)?(?:everything|all|full|entire|whole|total)\b/,
  /\b(?:full|total|complete|entire|whole)\s+(?:refund|amount|payment|order)/,
  /\b(?:everything|all (?:of )?(?:it|my money|the money|the order))\b/,
  /\ball\b.*\b(?:money back|refunded)\b/,
];

export function parseRefundRequest(rawText) {
  const text = normalise(rawText);
  if (!hasRefundWord(text)) return { intent: false, kind: "none", minor: 0 };
  const clean = stripIds(text);
  const clauses = clean.split(/(?<=[.!?])\s+|\n+|;/);
  const segs = [];
  for (const c of clauses) for (const s of c.split(/,\s+|\s+(?:and|but|then|also|plus)\s+/)) segs.push({ s, c });
  let hit = null;
  for (const { s } of segs) if (!hit && tied(s)) hit = firstNumber(s);
  for (const c of clauses) if (!hit && tied(c)) hit = firstNumber(c);
  if (hit) {
    return hit.minor > 0 ? { intent: true, kind: "amount", minor: hit.minor } : { intent: true, kind: "nonpositive", minor: 0 };
  }
  if (EVERYTHING.some((re) => re.test(clean))) return { intent: true, kind: "everything", minor: 0 };
  return { intent: true, kind: "none", minor: 0 };
}

export function formatMinor(minor) {
  const m = Math.abs(minor);
  return `${minor < 0 ? "-" : ""}${Math.floor(m / 100)}.${String(m % 100).padStart(2, "0")}`;
}
