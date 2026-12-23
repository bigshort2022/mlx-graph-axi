export type TopologyRequest = {
  action: "topology";
  directory: string;
  identity?: { dev: string; ino: string };
};
export type Topology = {
  version: 1;
  mlx: "0.32.4" | "0.32.5";
  digest: string;
  device: string;
  workload: string;
  point: string;
  roots: number[];
  nodes: { label: string; deps: [string, number][] }[];
};

function record(value: unknown, fields: number): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === fields;
}

function field(value: unknown): boolean {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value);
}

/** Check the worker projection without interpreting DOT or expanding shared subgraphs. */
export function isTopology(value: unknown): value is Topology {
  if (!record(value, 8) || value.version !== 1 || (value.mlx !== "0.32.4" && value.mlx !== "0.32.5")
      || typeof value.digest !== "string" || !/^[0-9a-f]{64}$/.test(value.digest)
      || !field(value.device) || !field(value.workload) || !field(value.point)
      || !Array.isArray(value.nodes) || !value.nodes.length || value.nodes.length > 10_000
      || !Array.isArray(value.roots) || !value.roots.length || value.roots.length > 256) return false;

  const { nodes, roots } = value;
  const ref = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id >= 0 && id < nodes.length;
  const consumers = new Uint16Array(nodes.length);
  const kinds: ("array" | "operation" | undefined)[] = new Array(nodes.length);
  for (const root of roots) {
    if (!ref(root) || kinds[root]) return false;
    kinds[root] = "array";
  }

  let edges = 0;
  const outputs = new Set<string>();
  for (let id = 0; id < nodes.length; id++) {
    const node = nodes[id];
    if (!record(node, 2) || typeof node.label !== "string" || !Array.isArray(node.deps)) return false;
    edges += node.deps.length;
    if (edges > 50_000) return false;
    for (let i = 0; i < node.deps.length; i++) {
      const dep = node.deps[i];
      if (!Array.isArray(dep) || dep.length !== 2 || typeof dep[0] !== "string" || !ref(dep[1])) return false;
      const [slot, target] = dep;
      if (slot === `input:${i}`) {
        if (kinds[id] === "array" || kinds[target] === "operation") return false;
        kinds[id] = "operation";
        kinds[target] = "array";
      } else {
        // One producer per array. Its native output ordinal can skip unselected siblings.
        if (node.deps.length !== 1 || !/^producer:(0|[1-9][0-9]{0,3})$/.test(slot)
            || kinds[id] === "operation" || kinds[target] === "array") return false;
        const output = `${target}:${slot}`;
        if (outputs.has(output)) return false;
        outputs.add(output);
        kinds[id] = "array";
        kinds[target] = "operation";
      }
      consumers[target]!++;
    }
  }

  // Peel only from selected outputs. Cycles and unrelated components cannot drain.
  const queue = roots.filter(id => consumers[id] === 0);
  for (const id of queue) {
    const { label, deps } = nodes[id];
    if (kinds[id] === "array") {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(label)) return false;
    } else if (!/^[A-Za-z_][A-Za-z0-9_]{0,95}$/.test(label) && !(value.mlx === "0.32.5" && label === "Scatter Sum")) {
      return false;
    }
    for (const [, target] of deps) {
      if (--consumers[target]! === 0) queue.push(target);
    }
  }
  return queue.length === nodes.length;
}
