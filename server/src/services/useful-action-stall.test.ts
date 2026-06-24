import { describe, expect, it } from "vitest";
import { classifyUsefulActionStall, USEFUL_ACTION_STALL_THRESHOLD_MS } from "./useful-action-stall.js";

const NOW = new Date("2026-06-24T20:00:00.000Z");
const min = 60 * 1000;

describe("useful-action stall detector (Yang spec, MMB-142 Control 2)", () => {
  it("threshold is 20 minutes (not 15)", () => {
    expect(USEFUL_ACTION_STALL_THRESHOLD_MS).toBe(20 * 60 * 1000);
  });

  it("flags a chatty run with no useful action past 20 min", () => {
    const result = classifyUsefulActionStall({
      now: NOW,
      runStatus: "running",
      lastUsefulActionAt: null,
      outputActive: true,
      startedAt: new Date(NOW.getTime() - 25 * min),
    });
    expect(result.stalled).toBe(true);
  });

  it("flags when last useful action is older than 20 min", () => {
    const result = classifyUsefulActionStall({
      now: NOW,
      runStatus: "running",
      lastUsefulActionAt: new Date(NOW.getTime() - 30 * min),
      outputActive: true,
      startedAt: new Date(NOW.getTime() - 60 * min),
    });
    expect(result.stalled).toBe(true);
  });

  it("does NOT flag within the 20-min window", () => {
    const result = classifyUsefulActionStall({
      now: NOW,
      runStatus: "running",
      lastUsefulActionAt: new Date(NOW.getTime() - 10 * min),
      outputActive: true,
      startedAt: new Date(NOW.getTime() - 60 * min),
    });
    expect(result.stalled).toBe(false);
  });

  it("does NOT flag a silent run (output not active — handled by the silent-run watchdog)", () => {
    const result = classifyUsefulActionStall({
      now: NOW,
      runStatus: "running",
      lastUsefulActionAt: null,
      outputActive: false,
      startedAt: new Date(NOW.getTime() - 120 * min),
    });
    expect(result.stalled).toBe(false);
  });

  it("does NOT flag a non-running run", () => {
    const result = classifyUsefulActionStall({
      now: NOW,
      runStatus: "succeeded",
      lastUsefulActionAt: null,
      outputActive: true,
      startedAt: new Date(NOW.getTime() - 120 * min),
    });
    expect(result.stalled).toBe(false);
  });

  it("boundary: exactly 20 min since start is not stalled (> is required)", () => {
    const result = classifyUsefulActionStall({
      now: NOW,
      runStatus: "running",
      lastUsefulActionAt: null,
      outputActive: true,
      startedAt: new Date(NOW.getTime() - USEFUL_ACTION_STALL_THRESHOLD_MS),
    });
    expect(result.stalled).toBe(false);
  });
});
