import { EventEmitter, once } from "node:events";
import { expect, it } from "vitest";
import { ArtifactBusyError, ArtifactCancelledError, ArtifactRequests } from "../src/panel/requests.js";

it("bounds queued work and recovers capacity after completion", async () => {
  const queue = new ArtifactRequests();
  const gate = new EventEmitter();
  const work = [queue.run(async () => { await once(gate, "release"); return 0; })];
  for (let i = 1; i < 8; i++) work.push(queue.run(async () => i));
  await expect(queue.run(async () => 9)).rejects.toBeInstanceOf(ArtifactBusyError);
  gate.emit("release");
  expect(await Promise.all(work)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(await queue.run(async () => "ready")).toBe("ready");
});

it("does not execute work whose client disconnected while queued", async () => {
  const queue = new ArtifactRequests();
  const gate = new EventEmitter();
  const active = queue.run(async () => { await once(gate, "release"); });
  let gone = false;
  const performed: string[] = [];
  const abandoned = queue.run(async () => { performed.push("read"); }, () => gone);
  const rejected = expect(abandoned).rejects.toBeInstanceOf(ArtifactCancelledError);
  gone = true;
  await Promise.resolve(); gate.emit("release");
  await active; await rejected;
  expect(performed).toEqual([]);
});

it("close cancels queued and future reads but permits the active read to settle", async () => {
  const queue = new ArtifactRequests();
  const gate = new EventEmitter();
  const active = queue.run(async () => { await once(gate, "release"); return "active"; });
  await Promise.resolve();
  const queued = queue.run(async () => "must not execute");
  const rejected = expect(queued).rejects.toBeInstanceOf(ArtifactCancelledError);
  queue.close(); gate.emit("release");
  expect(await active).toBe("active"); await rejected;
  await expect(queue.run(async () => "closed")).rejects.toBeInstanceOf(ArtifactCancelledError);
});
