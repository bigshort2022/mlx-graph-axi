const perPage = 12;

function glyph(tag, attributes, text) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
  if (text !== undefined) element.textContent = text;
  return element;
}

// One row per slot, not per distinct target. The list supplies the full text equivalents.
function diagram(id, deps, start, end) {
  const rowHeight = 46, height = (end - start) * rowHeight;
  const center = height / 2 + 5;
  const svg = glyph("svg", {
    viewBox: `0 0 340 ${height}`, "aria-hidden": "true", focusable: "false", "text-anchor": "middle",
  });
  svg.append(
    glyph("rect", { x: 1, y: center - 14, width: 60, height: 28, rx: 5, fill: "var(--blue)" }),
    glyph("text", { x: 31, y: center + 4, fill: "var(--white)" }, `#${id}`),
  );
  for (let i = start; i < end; i++) {
    const [slot, to] = deps[i];
    const y = (i - start + 0.5) * rowHeight + 5;
    svg.append(
      glyph("path", {
        d: `M61 ${center} C100 ${center} 90 ${y} 130 ${y} H273 l-6 -4 m6 4 l-6 4`,
        "stroke-linecap": "round", "stroke-linejoin": "round",
      }),
      glyph("text", { x: 199, y: y - 6 }, slot),
      glyph("rect", { x: 279, y: y - 14, width: 60, height: 28, rx: 5, fill: "var(--white)", stroke: "var(--blue)" }),
      glyph("text", { x: 309, y: y + 4 }, `#${to}`),
    );
  }
  return svg;
}

export function showGraph(target, data, node) {
  const stack = [];
  let id = data.roots[0], start = 0;
  const title = (index) => `${data.nodes[index].label} #${index}`;
  const output = node("label", "Selected output ");
  const roots = node("select");
  for (const index of data.roots) {
    const option = node("option", title(index));
    option.value = String(index);
    roots.append(option);
  }
  output.append(roots);
  const body = node("div");

  function button(text, run, disabled = false) {
    const control = node("button", text);
    control.type = "button";
    control.disabled = disabled;
    control.addEventListener("click", () => {
      run();
      draw(true);
    });
    return control;
  }

  function draw(focus) {
    const { deps } = data.nodes[id];
    const end = Math.min(start + perPage, deps.length);
    const heading = node("h3", title(id));
    heading.tabIndex = -1;
    const summary = node("p", deps.length
      ? `Dependencies ${start + 1}–${end} of ${deps.length}`
      : "No visible upstream dependencies; earlier evaluation is unknown.");
    summary.id = `${target.id}-range`;
    heading.setAttribute("aria-describedby", summary.id);
    const actions = node("div", undefined, "actions");
    actions.append(
      button("Back one node", () => { [id, start] = stack.pop(); }, !stack.length),
      button("Previous inputs", () => { start -= perPage; }, start === 0),
      button("Next inputs", () => { start += perPage; }, end === deps.length),
    );
    body.replaceChildren(heading, actions, summary);
    if (deps.length) {
      const pair = node("div", undefined, "dependency-pair");
      const list = node("ul");
      list.setAttribute("role", "list");
      for (let i = start; i < end; i++) {
        const [slot, to] = deps[i];
        const item = node("li");
        item.append(button(`${slot} → ${title(to)}`, () => {
          stack.push([id, start]);
          id = to;
          start = 0;
        }));
        list.append(item);
      }
      pair.append(diagram(id, deps, start, end), list);
      body.append(pair);
    }
    if (focus) heading.focus();
  }

  roots.addEventListener("change", () => {
    id = Number(roots.value);
    stack.length = 0;
    start = 0;
    draw(false);
  });
  target.replaceChildren(
    node("p", `${data.workload} / ${data.device} · MLX ${data.mlx} · ${data.point} · ${data.nodes.length} reachable nodes`),
    node("p", `DOT SHA-256: ${data.digest}`, "meta"),
    output, body,
  );
  draw(false);
}
