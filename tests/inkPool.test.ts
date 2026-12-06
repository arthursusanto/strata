import assert from "node:assert/strict";
import test from "node:test";
import { inkPoolBlurPx, inkPoolStops } from "../src/ui/inkPool.ts";

test("ink pools retain the previous center-to-edge gradient profile", () => {
  const color = "hsl(198 78% 46%)";
  assert.deepEqual(inkPoolStops(color), [
    [0, color],
    [0.72, "transparent"],
    [1, "transparent"],
  ]);
});

test("ink pool blur preserves the old fixed CSS radius for every blob size", () => {
  const containerWidth = 1090;
  for (const sizePercent of [42, 55, 75, 78]) {
    const sourceBlur = inkPoolBlurPx(containerWidth, sizePercent);
    const renderedBlur = sourceBlur * (containerWidth * sizePercent / 100) / 128;
    assert.ok(Math.abs(renderedBlur - 26) < 1e-9);
  }
});
