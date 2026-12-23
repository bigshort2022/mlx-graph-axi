// All admitted names are ASCII shell-safe. Only markers and options containing
// a marker need single quotes to match process_commands.py's shlex.join.
const REDACTED = "'<redacted>'";
const PYTHON = /^(?:python(?:\d+(?:\.\d+)*)?|pypy\d*)$/;
const JAVASCRIPT = /^(?:node|nodejs|bun|deno)$/;
const SHELL = /^(?:sh|bash|zsh|fish)$/;
const SCRIPT = /\.(?:py|pyw|js|mjs|cjs|ts|tsx|sh|bash|zsh|rb|pl)$/;
const OPTION = /^(?:--[A-Za-z][A-Za-z0-9_-]{0,63}|-[A-Za-z])$/;
const PREFIX: Record<string, "flag" | "value"> = {
  "-u": "flag", "-B": "flag", "-E": "flag", "-I": "flag", "-O": "flag", "-OO": "flag",
  "-s": "flag", "-S": "flag", "-q": "flag", "-v": "flag", "--no-warnings": "flag", "--expose-gc": "flag",
  "-W": "value", "-X": "value", "--check-hash-based-pycs": "value", "-r": "value",
  "--require": "value", "--import": "value", "--loader": "value", "--experimental-loader": "value",
};

function basename(value: string): string {
  const name = value.slice(value.lastIndexOf("/") + 1);
  return /^[A-Za-z0-9_.+@-]{1,128}$/.test(name) ? name : REDACTED;
}

function moduleName(value: string): string {
  return value.length <= 128 && /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(value) ? value : REDACTED;
}

export function sanitize(argv: string[]): string | null {
  if (!argv.length) return null;
  const executable = basename(argv[0]!);
  const python = PYTHON.test(executable);
  const javascript = JAVASCRIPT.test(executable);
  const shell = SHELL.test(executable);
  let entry = python || javascript || shell || executable === "perl" || executable === "ruby";
  let pending: "module" | "value" | "code" | null = null;
  let options = true;
  const out = [executable];

  // The bridge can supply a 129th argument only to signal truncation.
  const end = Math.min(argv.length, 128);
  for (let i = 1; i < end; i++) {
    const arg = argv[i]!;
    // An option operand takes precedence even if it looks like another flag or '--'.
    if (pending) {
      if (pending === "code" && arg === "--") {
        options = false;
        out.push("--");
      } else {
        out.push(pending === "module" ? moduleName(arg) : REDACTED);
      }
      pending = null;
      continue;
    }
    if (!options) {
      out.push(REDACTED);
      continue;
    }
    if (entry && python && arg.startsWith("-m")) {
      out.push("-m");
      if (arg === "-m") pending = "module";
      else out.push(moduleName(arg.slice(2)));
      entry = false;
      continue;
    }
    if (entry && ((python && arg.startsWith("-c")) ||
        (javascript && /^(?:--(?:eval|print)(?:=|$)|-[ep])/.test(arg)) ||
        (shell && arg.startsWith("-") && !arg.startsWith("--") && arg.includes("c")))) {
      out.push("'<inline-code>'");
      // A separate code operand is sensitive even when it resembles an option.
      if ((python && arg === "-c") || (javascript && /^(?:--eval|--print|-e|-p)$/.test(arg)) ||
          (shell && !arg.includes("="))) pending = "code";
      entry = false;
      continue;
    }
    if (arg === "--") {
      out.push(arg);
      options = false;
      entry = false;
    } else if (arg.startsWith("-")) {
      const separator = arg.indexOf("=");
      const name = separator < 0 ? arg : arg.slice(0, separator);
      const prefix = entry ? PREFIX[name] : undefined;
      if (prefix === "flag" || OPTION.test(name)) out.push(separator < 0 ? name : `'${name}=<redacted>'`);
      else out.push(REDACTED);
      // An unknown bare option may consume the next argument: don't expose it as a script.
      if (entry && separator < 0) {
        if (prefix === "value") pending = "value";
        else if (prefix !== "flag") entry = false;
      }
    } else {
      const name = entry ? basename(arg) : REDACTED;
      out.push(entry && SCRIPT.test(name) ? name : REDACTED);
      entry = false;
    }
  }
  if (argv.length > end) out.push("'<truncated>'");
  const command = out.join(" ");
  return command.length <= 4096 ? command : command.slice(0, 4080) + "<truncated>";
}
