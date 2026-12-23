import { copyFile, cp } from "node:fs/promises";

for (const file of ["graph.py", "graph_diff.py", "profiling.py", "trace.py", "coordination.py", "activity.py",
  "process_commands.py", "linux_activity.py", "vm_activity.py", "process_sampler.py", "monitor.py"]) {
  await copyFile(new URL(`../src/worker/${file}`, import.meta.url), new URL(`../dist/worker/${file}`, import.meta.url));
}
await cp(new URL("../src/panel/public", import.meta.url), new URL("../dist/panel/public", import.meta.url), { recursive: true });
