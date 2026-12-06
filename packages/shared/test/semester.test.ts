import { expect, it } from "vitest";
import { semesterOf } from "../src/index.ts";

it("names the semester after the German scheme, winter from October", () => {
  expect(semesterOf(new Date(2026, 9, 1))).toBe("WiSe26-27");
  expect(semesterOf(new Date(2027, 0, 15))).toBe("WiSe26-27");
  expect(semesterOf(new Date(2027, 3, 1))).toBe("SoSe27");
});
