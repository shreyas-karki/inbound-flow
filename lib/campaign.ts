// The campaign type: which product the lead's campaign is for. Optional; Make sends it to /api/tier as
// `campaign_type`, and the Unbounce page can carry it as a hidden field of the same name.
// Accepted values: empty, "Thinking Math", "Math Journeys", or both (comma, semicolon or pipe separated, or an array).
// Only "Thinking Math" on its own keeps the Thinking Math flow. Empty, "Math Journeys", both, or an unknown value get
// the campaign Level 1 rule (rules.ts applyCampaignPolicy).
import type { Submission } from "./types";

export type Product = "thinking_math" | "math_journeys";

const PRODUCTS: { id: Product; label: string; match: RegExp }[] = [
  { id: "thinking_math", label: "Thinking Math", match: /^thinking\s*math!?$/i },
  { id: "math_journeys", label: "Math Journeys", match: /^math\s*journeys?$/i },
];

/** The products named in the campaign type, in a fixed order, without duplicates. Unknown parts are ignored. */
export function campaignProducts(campaignType: string): Product[] {
  const parts = campaignType.split(/[,;|]/).map((p) => p.trim()).filter(Boolean);
  return PRODUCTS.filter((p) => parts.some((part) => p.match.test(part))).map((p) => p.id);
}

/** "Thinking Math", "Math Journeys", "Thinking Math, Math Journeys" or "" (empty or unknown). */
export function campaignLabel(sub: Pick<Submission, "campaign_type">): string {
  const ids = campaignProducts(sub.campaign_type);
  return PRODUCTS.filter((p) => ids.includes(p.id)).map((p) => p.label).join(", ");
}

/** True only for a Thinking Math campaign: those leads keep the Thinking Math flow exactly as it was. */
export function isThinkingMathOnly(sub: Pick<Submission, "campaign_type">): boolean {
  const ids = campaignProducts(sub.campaign_type);
  return ids.length === 1 && ids[0] === "thinking_math";
}
