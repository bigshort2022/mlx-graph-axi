import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { openBrowser } from "../src/panel/open-browser.js";
vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function launcher() {
  const child = new EventEmitter();
  const kill = vi.fn(() => { queueMicrotask(() => child.emit("close", null, "SIGKILL")); return true; });
  Object.assign(child, { kill });
  vi.mocked(spawn).mockReturnValue(child as ChildProcess);
  return { child, kill };
}

it.skipIf(process.platform !== "darwin")("cancels and reaps the launcher without waiting for its normal exit", async () => {
  const { kill } = launcher();
  const abort = new AbortController();
  const opened = openBrowser("http://127.0.0.1:1234/#token=private", abort.signal);
  const rejected = expect(opened).rejects.toThrow("Browser did not open");
  abort.abort(); await rejected;
  expect(kill).toHaveBeenCalledWith("SIGKILL");
  expect(spawn).toHaveBeenCalledWith("/usr/bin/open", ["http://127.0.0.1:1234/#token=private"], { stdio: "ignore" });
});
it.skipIf(process.platform !== "darwin")("bounds a stuck LaunchServices invocation to five seconds", async () => {
  vi.useFakeTimers();
  const { kill } = launcher();
  const opened = openBrowser("http://127.0.0.1:1234/");
  const rejected = expect(opened).rejects.toThrow("Browser did not open");
  await vi.advanceTimersByTimeAsync(5000); await rejected;
  expect(kill).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it.skipIf(process.platform !== "darwin")("clears its deadline on launch failure without forwarding private URLs", async () => {
  vi.useFakeTimers();
  const { child } = launcher();
  const opened = openBrowser("http://127.0.0.1:1234/#token=private");
  child.emit("close", 1);
  await expect(opened).rejects.toThrow("Browser did not open");
  expect(vi.getTimerCount()).toBe(0);
});
