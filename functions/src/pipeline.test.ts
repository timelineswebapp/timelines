import assert from "node:assert/strict";
import test from "node:test";
import { requiresHumanGovernanceReview } from "./pipeline";

test("autonomous generation always requires Founder Governance review", () => {
  assert.equal(
    requiresHumanGovernanceReview({ origin: "autonomous" }, { outcome: "routine" }),
    true
  );
});

test("only the explicit server-enabled pilot origin may use routine automated Governance", () => {
  const prior = process.env.AUTONOMOUS_PILOT_PUBLICATION_ENABLED;
  try {
    delete process.env.AUTONOMOUS_PILOT_PUBLICATION_ENABLED;
    assert.equal(requiresHumanGovernanceReview({ origin: "autonomous_pilot" }, { outcome: "routine" }), true);
    process.env.AUTONOMOUS_PILOT_PUBLICATION_ENABLED = "true";
    assert.equal(requiresHumanGovernanceReview({ origin: "autonomous_pilot" }, { outcome: "routine" }), false);
    assert.equal(requiresHumanGovernanceReview({ origin: "autonomous_pilot" }, { outcome: "exceptional" }), true);
  } finally {
    if (prior === undefined) delete process.env.AUTONOMOUS_PILOT_PUBLICATION_ENABLED;
    else process.env.AUTONOMOUS_PILOT_PUBLICATION_ENABLED = prior;
  }
});

test("routine non-autonomous generation retains the institutional transition path", () => {
  assert.equal(
    requiresHumanGovernanceReview({ origin: "founder" }, { outcome: "routine" }),
    false
  );
});

test("exceptional generation always requires Founder Governance review", () => {
  assert.equal(
    requiresHumanGovernanceReview({ origin: "user" }, { outcome: "exceptional" }),
    true
  );
});
