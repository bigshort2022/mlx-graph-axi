import { EventEmitter, once } from "node:events";
import { resolve } from "node:path";
import type { CommandModule } from "../cli/router.js";
import { panelSpec, TOOL } from "../cli/commands.js";
import { AxiError, UsageError } from "../output/errors.js";
import { emitKV } from "../output/toon.js";
import { startPanel } from "../panel/server.js";
import { openBrowser } from "../panel/open-browser.js";

export const panelCommand: CommandModule = {
  spec: panelSpec,
  async run(parsed) {
    const rawPort = String(parsed.flags.port);
    const port = Number(rawPort);
    if (!/^(0|[1-9]\d*)$/.test(rawPort) || (port !== 0 && (port < 1024 || port > 65535))) {
      throw new UsageError("--port must be 0 or an integer from 1024 to 65535", `${TOOL} panel --help`);
    }
    const directory = parsed.flags["session-dir"];
    if (directory !== undefined && (typeof directory !== "string" || !directory.trim())) {
      throw new UsageError("--session-dir requires a nonempty directory", `${TOOL} panel --help`);
    }
    const showCapture = parsed.flags["show-capture"] === true;
    if (showCapture && directory === undefined) {
      throw new UsageError("--show-capture requires --session-dir", `${TOOL} panel --help`);
    }
    const python = parsed.flags.python;
    if (python !== undefined && (typeof python !== "string" || !python.trim())) {
      throw new UsageError("--python requires a nonempty interpreter path", `${TOOL} panel --help`);
    }
    let handle;
    try {
      handle = await startPanel({
        port,
        sessionDirectory: resolve(typeof directory === "string" ? directory : ".corpus/gate"),
        explicitSessionDirectory: directory !== undefined,
        showCapture,
        sharedGpu: parsed.flags["shared-gpu"] === true,
        python: typeof python === "string" ? python : undefined,
        vm: parsed.flags.vm === true,
      });
    } catch (error) {
      if (error instanceof AxiError) throw error;
      throw new AxiError("Cannot open the panel session directory", "choose a readable directory with --session-dir, or omit it for an empty session list");
    }
    const lifecycle = new EventEmitter();
    const stopped = once(lifecycle, "stopped");
    const launch = new AbortController();
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      launch.abort();
      void handle.close().catch(() => { process.stderr.write("Panel observer cleanup failed\n"); })
        .finally(() => { lifecycle.emit("stopped"); });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    const startup = { url: handle.url, pid: process.pid, sources: handle.sources, sessionDirectoryAvailable: handle.sessionDirectoryAvailable };
    process.stdout.write((parsed.flags.json === true ? JSON.stringify(startup) : emitKV(Object.entries(startup))) + "\n");
    if (parsed.flags["no-open"] !== true) {
      try { await openBrowser(handle.url, launch.signal); }
      catch { process.stderr.write("Browser launch unavailable; open the printed URL manually.\n"); }
    }
    try { await stopped; }
    finally { process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); await handle.close(); }
    return 0;
  },
};
