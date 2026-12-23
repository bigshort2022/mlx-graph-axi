import { spawn } from "node:child_process";
import { once } from "node:events";

/** OS argument array only; never shell-expand the capability URL. */
export async function openBrowser(url: string, signal?: AbortSignal): Promise<void> {
  if (process.platform !== "darwin") throw new Error("Use the printed URL in a browser");
  if (signal?.aborted) throw new Error("Browser launch cancelled");
  const child = spawn("/usr/bin/open", [url], { stdio: "ignore" });
  const abort = () => { child.kill("SIGKILL"); };
  const timeout = setTimeout(abort, 5000);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const [code] = await once(child, "close");
    if (code !== 0) throw new Error("Browser did not open");
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}
