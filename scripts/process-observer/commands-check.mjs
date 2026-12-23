import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { sanitize } from "../../.corpus/ts-observer/commands.js";

// Compare in the child so a mismatch never prints a command or argument diff.
function check(cases) {
  const outputs = cases.map(sanitize);
  for (const [i, value] of outputs.entries()) {
    if (value === null) continue;
    assert.ok(!/HIDDEN|[\\/]|[^ -~]/.test(value), `unsafe output at case ${i}`);
    assert.ok(value.length <= 4096, `oversize output at case ${i}`);
  }
  const reference = spawnSync(process.env.PYTHON, ["-I", "-B", "-c", `
import json, sys
sys.path.insert(0, 'src/worker')
from process_commands import sanitize_command
cases, outputs = json.load(sys.stdin)
for i, (argv, result) in enumerate(zip(cases, outputs, strict=True)):
    if sanitize_command(argv) != result:
        print(i)
        sys.exit(1)
`], {
    cwd: new URL("../../", import.meta.url),
    input: JSON.stringify([cases, outputs]),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
  });
  const index = reference.stdout?.trim();
  assert.equal(reference.status, 0, /^\d+$/.test(index) ? `Python mismatch at case ${index}` : "Python reference failed");
}

test("inline code is recognized only at the interpreter entry point", () => {
  check([
    ["python", "-cHIDDEN"], ["pypy3", "-u", "-c", "HIDDEN.py", "--mode=HIDDEN"],
    ["python", "run.py", "-c", "HIDDEN.py"], ["python", "-m", "pkg", "-cHIDDEN"],
    ["node", "--eval=HIDDEN"], ["nodejs", "--print", "HIDDEN.js"],
    ["bun", "-eHIDDEN"], ["deno", "-p", "HIDDEN.ts"],
    ["node", "--eval-extra=HIDDEN", "app.js"], ["node", "app.js", "--eval=HIDDEN"],
    ["bash", "-lc", "echo HIDDEN"], ["zsh", "-icHIDDEN"],
    ["bash", "-c", "--", "--HIDDEN"], ["sh", "-lc", "--", "--HIDDEN", "--HIDDEN"],
    ["fish", "--command", "HIDDEN.sh"], ["sh", "run.sh", "-c", "HIDDEN"],
    ["mysql", "-pHIDDEN", "--user=HIDDEN=HIDDEN", "-a=HIDDEN", "-9", "-"],
  ]);
});

// The reference treats a dash-prefixed code operand as an option. Do not
// reproduce that disclosure in the candidate: code is never a flag name.
test("standalone inline switches hide option-shaped source text", () => {
  for (const [exe, flag] of [["python", "-c"], ["node", "-e"], ["node", "--eval"],
    ["node", "--print"], ["node", "-p"], ["bash", "-lc"], ["sh", "-c"]]) {
    const result = sanitize([exe, flag, "--HIDDEN", "--later=HIDDEN"]);
    assert.ok(result.includes("<inline-code>") && !result.includes("HIDDEN"));
    assert.ok(result.includes("--later="));
  }
});

test("prefix values, modules, ambiguous options and terminators control script visibility", () => {
  check([
    [], [""], ["/HIDDEN/python3.12", "-u", "-OO", "/HIDDEN/train.py", "--key=HIDDEN"],
    ["python", "-X", "HIDDEN.py", "main.py", "--", "--HIDDEN"],
    ["python", "-W", "--", "-m", "mlx_lm.generate", "HIDDEN"],
    ["python", "--check-hash-based-pycs", "-c", "run.pyw"],
    ["python", "-mpkg.run", "--model=HIDDEN"], ["python", "-m", "--", "--flag"],
    ["python", "-m", "pkg..HIDDEN"], ["python", "-mHIDDEN/path"], ["python", "-m"],
    ["python", "--unknown", "HIDDEN.py"], ["python", "--unknown=HIDDEN", "train.py"],
    ["python", "--", "HIDDEN.py", "-m", "--HIDDEN"], ["python", "-XHIDDEN", "HIDDEN.py"],
    ["node", "--require", "HIDDEN.js", "a.js"], ["node", "--import=HIDDEN", "app.mjs"],
    ["node", "--no-warnings", "--expose-gc", "-r", "--HIDDEN", "entry.tsx", "HIDDEN.js"],
    ["node", "--loader", "HIDDEN.js", "--experimental-loader", "HIDDEN.js", "entry.cjs"],
    ["ruby", "/HIDDEN/task.rb"], ["perl", "task.pl"], ["tool", "HIDDEN.py", "https://host/HIDDEN"],
  ]);
});

test("control characters, malformed names and non-ASCII tokens never pass through", () => {
  check(["\n", "\r", "\t", "\0", "\x1b", "\x7f", "\\", "'", "é", "\u2028", "\ufffd"].flatMap(c => [
    [`HIDDEN${c}`, "HIDDEN.py"], ["python", `HIDDEN${c}script.py`, `--HIDDEN${c}=value`],
    ["python", "-m", `pkg.HIDDEN${c}`], ["node", `--eval${c}`, "HIDDEN.js"],
  ]));
});

test("name, option, argument and quoted command limits match Python exactly", () => {
  const name = "a".repeat(128);
  const option = "--" + "a".repeat(64);
  const full = Array(127).fill("--flag");
  const long = Array(61).fill(option); // 61 * 67 including spaces; 9 more characters reach 4096.
  check([
    [name], [name + "x"], ["python", "-m", name], ["python", "-m" + name + "x"],
    ["node", "a".repeat(125) + ".js", option, option + "x"], ["node", "a".repeat(126) + ".js"],
    ["tool", ...full], ["tool", ...full, "--HIDDEN"],
    ["a".repeat(9), ...long], ["a".repeat(10), ...long],
    ["node", "a.js", ...Array(150).fill(option + "=HIDDEN")],
  ]);
});
