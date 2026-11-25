// TOON (Token-Oriented Object Notation) emitter. All stdout flows through
// this module so every command stays consistent (AXI principle 1).

export function print(text: string): void {
  process.stdout.write(text + "\n");
}

export function toonValue(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "string") return String(value);
  if (value === "" || value !== value.trim() || /^[\s]*[-]/.test(value)
    || /[,:\"\\\u0000-\u001f]/.test(value) || /^(true|false|null|-?\d+(\.\d+)?([eE][+-]?\d+)?)$/.test(value)) {
    return JSON.stringify(value);
  }
  return value;
}


export function emitList(
  name: string,
  rows: Array<Record<string, unknown>>,
  fields: string[],
): string {
  const header = `${name}[${rows.length}]{${fields.join(",")}}:`;
  const lines = rows.map(
    (row) => "  " + fields.map((f) => toonValue(row[f])).join(","),
  );
  return [header, ...lines].join("\n");
}

/** A compact TOON primitive array. */
export function emitBlock(name: string, lines: string[]): string {
  return `${name}[${lines.length}]:${lines.length ? ` ${lines.map(toonValue).join(",")}` : ""}`;
}

export function emitKV(pairs: Array<[string, unknown]>): string {
  return pairs.map(([k, v]) => `${k}: ${toonValue(v)}`).join("\n");
}

