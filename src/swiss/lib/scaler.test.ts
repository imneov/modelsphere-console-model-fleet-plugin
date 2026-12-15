import { describe, expect, it } from "vitest";
import type { Condition } from "@swiss/lib/api";
import { scalerFailing, scalerHold, scalerNeutral } from "@swiss/lib/scaler";

const c = (type: string, status: Condition["status"], reason?: string): Condition => ({ type, status, reason });

describe("scalerFailing", () => {
  it("does not treat ScalingLimited as a failure", () => {
    expect(scalerFailing([
      c("ScalingActive", "True", "DecisionReceived"),
      c("AbleToScale", "True", "Synced"),
      c("ScalingLimited", "False", "DesiredWithinRange"),
    ])).toBeUndefined();
  });
  it("fails on AbleToScale=False or ScalingActive=False", () => {
    expect(scalerFailing([c("AbleToScale", "False", "TargetNotFound")])?.reason).toBe("TargetNotFound");
    expect(scalerFailing([c("ScalingActive", "False", "InvalidSpec")])?.reason).toBe("InvalidSpec");
  });
  it("prefers AbleToScale when both are False", () => {
    expect(scalerFailing([c("ScalingActive", "False", "InvalidSpec"), c("AbleToScale", "False", "TargetWriteFailed")])?.reason)
      .toBe("TargetWriteFailed");
  });
  it("uses DecisionAvailable only when ScalingActive is absent", () => {
    expect(scalerFailing([c("DecisionAvailable", "False", "DecisionUnavailable")])?.reason).toBe("DecisionUnavailable");
    expect(scalerFailing([c("ScalingActive", "True", "MetricsAvailable"), c("DecisionAvailable", "False", "DecisionUnavailable")]))
      .toBeUndefined();
  });
});

describe("scalerHold", () => {
  it("returns the hold reason of AbleToScale=True", () => {
    for (const reason of ["RolloutInProgress", "ScaleDownSettling", "ScaleDownStabilized"])
      expect(scalerHold([c("AbleToScale", "True", reason)])).toBe(reason);
  });
  it("is undefined for a normal scale or a failure", () => {
    expect(scalerHold([c("AbleToScale", "True", "Synced")])).toBeUndefined();
    expect(scalerHold([c("AbleToScale", "True", "DeferralTimedOut")])).toBeUndefined();
    expect(scalerHold([c("AbleToScale", "False", "ScaleDownStabilized")])).toBeUndefined();
    expect(scalerHold(undefined)).toBeUndefined();
  });
});

describe("scalerNeutral", () => {
  it("mutes DecisionAvailable only next to ScalingActive", () => {
    expect(scalerNeutral([c("DecisionAvailable", "True", "DecisionReceived")])).toEqual([]);
    expect(scalerNeutral([c("ScalingActive", "True", "DecisionReceived")])).toEqual(["DecisionAvailable"]);
    expect(scalerNeutral(undefined)).toEqual([]);
  });
});

