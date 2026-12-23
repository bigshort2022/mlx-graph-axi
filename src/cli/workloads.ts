export const workloads = [
  { id: "attention", inputs: ["fixture"], operations: ["trace", "profile"], devices: ["gpu"] },
  { id: "gcn", inputs: ["fixture", "graph.json"], operations: ["inspect", "bench", "trace", "profile"], devices: ["cpu", "gpu"] },
] as const;
