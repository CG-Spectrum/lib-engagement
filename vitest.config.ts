import { defineConfig } from "vitest/config";

// Fake timers move the monotonic clock (performance.now) as well as Date, so
// durations in tests follow the timers.
export default defineConfig({
  test: {
    fakeTimers: { toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] },
  },
});
