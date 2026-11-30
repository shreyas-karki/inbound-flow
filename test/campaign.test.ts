import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { campaignLabel, campaignProducts, isThinkingMathOnly } from "../lib/campaign";
import { decisionKey, memoryStore } from "../lib/decisions";
import { handleSubmission, type Deps } from "../lib/router";
import { applyCampaignPolicy } from "../lib/rules";
import { createSalesforce } from "../lib/salesforce";
import { mockScorer } from "../lib/score";
import { mockDrafter } from "../lib/sdr";
import { lookupAccountScore } from "../lib/starbridge";
import { handleTier } from "../lib/tier";
import { SubmissionSchema, type Decision, type SfContext } from "../lib/types";
import { TABLES } from "./fixtures/routing";

const sub = (over: Record<string, unknown> = {}) =>
  SubmissionSchema.parse({ name: "A", surname: "B", email: "a@b.org", job_title: "Teacher", school: "X", ...over });
const sf = (parr?: number): SfContext => ({ matchedBy: "email", account: { id: "1", name: "X", parr } });
const unmatched: SfContext = { matchedBy: "none" };
const at = (level: 0 | 1 | 2 | 3): Decision => ({
  level, route: level === 3 ? "gm" : level === 2 ? "bdr" : "email", meeting: level === 3 ? "first_touch" : level === 2 ? "discovery" : undefined, reason: "Scored.", source: "claude",
});

describe("Campaign type parsing", () => {
  it("reads empty, Thinking Math, Math Journeys and both, whatever the case or separator", () => {
    expect(campaignProducts("")).toEqual([]);
    expect(campaignProducts("Thinking Math")).toEqual(["thinking_math"]);
    expect(campaignProducts("thinking math!")).toEqual(["thinking_math"]);
    expect(campaignProducts("Math Journeys")).toEqual(["math_journeys"]);
    expect(campaignProducts("Math Journeys; Thinking Math")).toEqual(["thinking_math", "math_journeys"]);
    expect(campaignProducts("Thinking Math | Math Journeys | Thinking Math")).toEqual(["thinking_math", "math_journeys"]);
    expect(campaignProducts("Something else")).toEqual([]);
  });

  it("accepts a missing, null or array value from Make", () => {
    expect(sub().campaign_type).toBe("");
    expect(sub({ campaign_type: null }).campaign_type).toBe("");
    expect(sub({ campaign_type: ["Thinking Math", "Math Journeys"] }).campaign_type).toBe("Thinking Math, Math Journeys");
    expect(campaignLabel(sub({ campaign_type: "math journeys;thinking math" }))).toBe("Thinking Math, Math Journeys");
  });

  it("keeps the Thinking Math flow only for Thinking Math on its own", () => {
    expect(isThinkingMathOnly(sub({ campaign_type: "Thinking Math" }))).toBe(true);
    for (const campaign_type of ["", "Math Journeys", "Thinking Math, Math Journeys", "Other"]) {
      expect(isThinkingMathOnly(sub({ campaign_type })), campaign_type).toBe(false);
    }
  });

  it("is part of the decision key, so different campaign types never share a cached decision", () => {
    expect(decisionKey(sub({ campaign_type: "Thinking Math" }))).not.toBe(decisionKey(sub({ campaign_type: "Math Journeys" })));
    expect(decisionKey(sub({ campaign_type: "Thinking Math" }))).toBe(decisionKey(sub({ campaign_type: "thinking math" })));
  });
});

describe("Campaign Level 1 rule", () => {
  it("leaves a Thinking Math campaign exactly as it was", () => {
    const one = at(1);
    for (const account of [unmatched, sf(), sf(604162), sf(50000)]) {
      expect(applyCampaignPolicy(one, sub({ campaign_type: "Thinking Math" }), account)).toBe(one);
    }
  });

  it("moves Math Journeys and empty campaigns from Level 1 to a BDR Discovery over $100k PARR or with no PARR", () => {
    for (const campaign_type of ["Math Journeys", "", "Thinking Math, Math Journeys"]) {
      const s = sub({ campaign_type });
      expect(applyCampaignPolicy(at(1), s, sf(100001)), campaign_type).toMatchObject({ level: 2, route: "bdr", meeting: "discovery", reason: expect.stringContaining("$100,001 PARR") });
      expect(applyCampaignPolicy(at(1), s, sf()), campaign_type).toMatchObject({ level: 2, route: "bdr", reason: expect.stringContaining("no PARR") });
      expect(applyCampaignPolicy(at(1), s, unmatched), campaign_type).toMatchObject({ level: 2, route: "bdr" });
    }
    expect(applyCampaignPolicy(at(1), sub({ campaign_type: "Math Journeys" }), sf()).reason).toContain("Math Journeys:");
    expect(applyCampaignPolicy(at(1), sub(), sf()).reason).toContain("No campaign type:");
  });

  it("keeps Level 1 with PARR filled and up to $100k", () => {
    for (const campaign_type of ["Math Journeys", ""]) {
      for (const parr of [0, 50000, 100000]) {
        const one = at(1);
        expect(applyCampaignPolicy(one, sub({ campaign_type }), sf(parr)), `${campaign_type} ${parr}`).toBe(one);
      }
    }
  });

  it("never touches Level 0, 2, 3 or existing owners", () => {
    const owner: Decision = { level: 3, route: "owner", reason: "Existing customer.", source: "rules" };
    for (const d of [at(0), at(2), at(3), owner]) {
      expect(applyCampaignPolicy(d, sub({ campaign_type: "Math Journeys" }), sf(900000))).toBe(d);
    }
  });
});

describe("Campaign type through /api/tier and the page", () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const SECRET = "test-secret";
  const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, "fixtures", `unbounce-${name}.json`), "utf8"));
  const deps = (): Deps => {
    const salesforce = createSalesforce();
    return {
      salesforce: { lookup: (s) => salesforce.lookup(s), upsertContact: (...a) => salesforce.upsertContact(...a) },
      starbridge: lookupAccountScore, scorer: mockScorer, drafter: mockDrafter, slack: async () => {},
      routing: async () => TABLES, store: memoryStore(), actionsOwner: "app",
    };
  };
  const district = (parr: string) => ({
    matched_by: "account-name", contact_id: "", account_id: "0017Q00000mdpF0QAI", owner_id: "", owner_name: "",
    account_name: "[School District] Cicero SD 99 (Cicero, IL)", account_parr: parr,
  });

  it("a Level 1 teacher stays Level 1 for Thinking Math and moves to a BDR for Math Journeys or no campaign type", async () => {
    const lead = { ...fixture("level1"), salesforce: district("604162") };
    expect((await handleTier(SECRET, { ...lead, campaign_type: "Thinking Math" }, deps(), SECRET)).body)
      .toMatchObject({ level: 1, route: "email", campaign_type: "Thinking Math" });
    expect((await handleTier(SECRET, { ...lead, campaign_type: "Math Journeys" }, deps(), SECRET)).body)
      .toMatchObject({ level: 2, route: "bdr", meeting: "discovery", campaign_type: "Math Journeys", reason: expect.stringContaining("Math Journeys: Level 1 moved") });
    expect((await handleTier(SECRET, lead, deps(), SECRET)).body).toMatchObject({ level: 2, route: "bdr", campaign_type: "" });
  });

  it("keeps Level 1 for Math Journeys at a district with $100k PARR or less", async () => {
    const out = await handleTier(SECRET, { ...fixture("level1"), salesforce: district("80000"), campaign_type: "Math Journeys" }, deps(), SECRET);
    expect(out.body).toMatchObject({ level: 1, route: "email", campaign_type: "Math Journeys" });
  });

  it("reads the campaign type from the form data too; a top-level campaign_type wins", async () => {
    const f = fixture("level1");
    const inData = { ...f, salesforce: district("604162"), data: { ...f.data, campaign_type: ["Thinking Math"] } };
    expect((await handleTier(SECRET, inData, deps(), SECRET)).body).toMatchObject({ level: 1, campaign_type: "Thinking Math" });
    expect((await handleTier(SECRET, { ...inData, campaign_type: "Math Journeys" }, deps(), SECRET)).body).toMatchObject({ level: 2, campaign_type: "Math Journeys" });
  });

  it("the page applies the same rule from the Unbounce handoff's campaign_type", async () => {
    const page = { name: "Dana", surname: "W", email: "d@example.org", country: "United States of America", job_title: "Teacher", school: "Riverside Unified", needs: "ideas for fractions" };
    const tm = await handleSubmission({ ...page, campaign_type: "Thinking Math" }, deps());
    await tm.background;
    expect(tm.body.level).toBe(1);
    const mj = await handleSubmission({ ...page, campaign_type: "Math Journeys" }, deps());
    await mj.background;
    expect(mj.body).toMatchObject({ level: 2, route: "bdr" });
  });
});
