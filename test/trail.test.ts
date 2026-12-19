import { describe, expect, it } from "vitest";
import { createConnectTrail } from "../src/trail";

describe("createConnectTrail", () => {
  it("lists each step with the seconds since the trail started, first time only", () => {
    let t = 1000;
    const trail = createConnectTrail(() => t);

    t += 800;
    trail.add("joined");
    t += 3100;
    trail.add("camera_sent");
    t += 500;
    trail.add("joined");

    expect(trail.text()).toBe("joined@0.8 camera_sent@3.9");
  });

  it("is empty until a step is reported, and ignores blank steps", () => {
    const trail = createConnectTrail();
    trail.add("");

    expect(trail.text()).toBe("");
  });

  it("is cut to the 300 characters the server keeps", () => {
    const trail = createConnectTrail(() => 0);
    for (let i = 0; i < 100; i++)
      trail.add(`step_number_${i}`);

    expect(trail.text().length).toBe(300);
  });
});
