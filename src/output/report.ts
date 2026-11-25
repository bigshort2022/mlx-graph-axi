import type { Parsed } from "../cli/args.js";
import { emitBlock, print } from "./toon.js";

export function respond(parsed: Parsed, data: object, help: string[], toon: () => string[]): void {
  print(parsed.flags.json
    ? JSON.stringify({ ...data, help })
    : [...toon(), emitBlock("help", help)].join("\n"));
}
