import { describe, expect, it } from "vitest";
import * as game from "../src/logic.js";

function soloCitizen(): any {
  let state: any = game.setup();
  state = game.applyAction(state, "human", {
    type: "claim_role", country: "ZA", role: "Гражданин", name: "Solo Citizen",
  });
  state = game.applyAction(state, "human", { type: "fill_bots" });
  return state;
}

describe("autonomous delegations", () => {
  it("make national budget and cabinet decisions in all ten countries", () => {
    const state: any = game.runAutonomousDelegations(soloCitizen(), "budget");
    expect(Object.keys(state.bots)).toHaveLength(99);
    expect(Object.keys(state.allocations["2030"])).toHaveLength(10);
    for (const country of Object.keys(state.allocations["2030"])) {
      const allocation = state.allocations["2030"][country];
      expect(Object.values(allocation as Record<string, number>).reduce((sum: number, value: number) => sum + value, 0)).toBeLessThanOrEqual(state.budgets[country]);
      expect(state.teamStrategies["2030"][country]).toBeTruthy();
      expect(new Set(state.teamMessages["2030"][country].map((message: any) => message.id)).size).toBeGreaterThanOrEqual(2);
    }
  });

  it("execute policy, diplomacy and role-specific actions within the annual treasury cap", () => {
    let state: any = game.runAutonomousDelegations(soloCitizen(), "budget");
    state = game.runAutonomousDelegations(state, "action");
    expect(Object.keys(state.challengeProgress["2030"])).toHaveLength(10);
    expect(state.challengeProgress["2030"].BR).toBe(50);
    expect(state.actions.some((action: any) => action.type === "Дипломатия")).toBe(true);
    expect(state.actions.some((action: any) => action.type === "Промышленный проект")).toBe(true);
    for (const [country, spent] of Object.entries(state.botSpend["2030"] as Record<string, number>)) {
      expect(spent).toBeLessThanOrEqual(Math.round(({BR:1200,RU:1150,IN:1400,CN:1600,ZA:850,EG:720,ET:680,IR:760,AE:950,ID:820})[country]! * 0.28));
    }
    expect(Object.values(state.budgets as Record<string, number>).every((budget: number) => budget >= 0)).toBe(true);
  });

  it("produce summit speeches, negotiated agreements and role activities", () => {
    let state: any = game.runAutonomousDelegations(soloCitizen(), "summit");
    expect(Object.keys(state.speeches["2030"])).toHaveLength(10);
    expect(state.summitDeals.filter((deal: any) => deal.status === "accepted")).toHaveLength(5);
    expect(Object.keys(state.summitActivities["2030"])).toHaveLength(89);
    expect(state.actions.some((action: any) => action.type === "Международное соглашение")).toBe(true);
  });

  it("can autonomously progress a non-leadership solo campaign through 2035", () => {
    let state: any = soloCitizen();
    for (let year = 2030; year <= 2035; year++) {
      state = game.runAutonomousDelegations(state, "budget");
      state = game.applyAction(state, "__system__", { type: "advance_phase" });
      state = game.runAutonomousDelegations(state, "planning");
      const question: any = (game.viewFor(state, "human") as any).quizQuestion;
      state = game.applyAction(state, "human", { type: "quiz", answer: question.a });
      state = game.applyAction(state, "__system__", { type: "advance_phase" });
      state = game.runAutonomousDelegations(state, "action");
      state = game.applyAction(state, "human", { type: "initiative", area: "civic" });
      state = game.applyAction(state, "__system__", { type: "advance_phase" });
      state = game.runAutonomousDelegations(state, "summit");
      state = game.applyAction(state, "__system__", { type: "advance_phase" });
    }
    expect(state.phase).toBe("results");
    expect(game.isGameOver(state).over).toBe(true);
    expect(Object.values(state.challengeOutcomes["2035"]).filter((outcome: any) => outcome.active)).toHaveLength(10);
  });
});
