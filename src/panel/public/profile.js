function microseconds(ns) {
  const digits = String(ns).padStart(4, "0");
  return `${digits.slice(0, -3)}.${digits.slice(-3)} µs`;
}

function timingRows(samples, node) {
  // Even an all-zero recording needs a positive meter range.
  const scale = samples.reduce((max, sample) => Math.max(max, sample.buildNs, sample.evalWaitNs), 1);
  function phase(label, ns, valueText) {
    const meter = node("meter");
    meter.max = scale;
    meter.value = ns;
    meter.setAttribute("aria-label", label);
    meter.setAttribute("aria-valuetext", valueText);
    return meter;
  }

  const rows = node("ol");
  for (const [index, { buildNs, evalWaitNs }] of samples.entries()) {
    const build = microseconds(buildNs), wait = microseconds(evalWaitNs);
    const row = node("li");
    const pair = node("div", undefined, "actions profile-sample");
    const meters = node("span", undefined, "profile-phases");
    meters.setAttribute("role", "group");
    meters.setAttribute("aria-label", `Sample ${index + 1}`);
    meters.append(phase("Build", buildNs, build), " ", phase("Evaluation and wait", evalWaitNs, wait));
    const text = node("span", `${build} build + ${wait} evaluation/wait`);
    text.setAttribute("aria-hidden", "true");
    pair.append(meters, text);
    row.append(pair);
    rows.append(row);
  }
  return rows;
}

export function showProfile(target, p, node, detailsList) {
  const memory = node("div");
  const m = p.memory;
  if (m) {
    memory.append(
      node("h3", `MLX allocator peak · Above baseline: ${m.aboveBaselineBytes} B`),
      detailsList([
        ["Prepared baseline", `${m.baselineBytes} B`],
        ["Peak", `${m.peakBytes} B`],
        ["Output held", `${m.heldBytes} B`],
        ["After release: active", `${m.releasedActiveBytes} B`],
        ["After release: cache", `${m.releasedCacheBytes} B`],
      ]),
    );
  } else {
    memory.append(node("h3", "Allocator counters unavailable"));
  }
  target.replaceChildren(
    node("h3", `${p.workload} / ${p.device} · MLX ${p.mlx} · ${p.recordedAt}`),
    detailsList([["Source revision", p.revision], ["Input identity", p.input]]),
    node("p", "Five warm-ups excluded. Five synchronized samples:"),
    node("p", "Each pair shows build on the left and evaluation/wait on the right. All meters use the same scale.", "meta"),
    timingRows(p.samples, node),
    memory,
  );
}
