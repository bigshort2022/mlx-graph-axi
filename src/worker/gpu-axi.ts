import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, resolve } from "node:path";
import { AxiError } from "../output/errors.js";

/** Replaces the gpu-axi path. Tests point it at a fake executable (specs/commands.md). */
export const GPU_AXI_ENV = "MLX_GRAPH_AXI_GPU_AXI";
const UNAVAILABLE = "GPU_AXI_UNAVAILABLE";
const install = `Put gpu-axi on PATH or set ${GPU_AXI_ENV} to its executable; bench --coordinate never runs uncoordinated.`;

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** The env override (no PATH fallback when it is invalid), else the first executable gpu-axi on PATH. */
export async function resolveGpuAxi(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const configured = env[GPU_AXI_ENV];
  if (configured !== undefined) {
    const path = resolve(configured);
    if (configured !== "" && await isExecutableFile(path)) return path;
    throw new AxiError(`${GPU_AXI_ENV} is not an executable file: ${JSON.stringify(configured)}`, install, UNAVAILABLE);
  }
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const path = resolve(dir, "gpu-axi");
    if (await isExecutableFile(path)) return path;
  }
  throw new AxiError("gpu-axi is not on PATH", install, UNAVAILABLE);
}
