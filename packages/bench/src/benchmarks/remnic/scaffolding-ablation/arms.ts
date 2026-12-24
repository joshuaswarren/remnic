/** The scaffolding under test: Remnic recall and the read-side codegraph tools an agent calls about a symbol. */
export const COMPONENTS = [
  "memory_recall",
  "codegraph_search_graph",
  "codegraph_trace_path",
  "codegraph_get_snippet",
  "codegraph_get_architecture",
] as const;
export type ComponentId = (typeof COMPONENTS)[number];

export interface Arm {
  id: string;
  components: readonly ComponentId[];
}

export const ZERO_ARM = "zero";
export const FULL_ARM = "full";

export function withoutArm(...removed: readonly ComponentId[]): string {
  return [FULL_ARM, ...removed].join("-minus-");
}

/** The full stack with some components taken out. */
export function stackWithout(removed: readonly ComponentId[]): Arm {
  return { id: withoutArm(...removed), components: COMPONENTS.filter((id) => !removed.includes(id)) };
}

/** `zero` is the control. Each `full-minus-X` arm isolates what X adds on top of everything else. */
export const ARMS: readonly Arm[] = [
  { id: ZERO_ARM, components: [] },
  { id: "memory", components: ["memory_recall"] },
  { id: "codegraph", components: COMPONENTS.filter((id) => id !== "memory_recall") },
  stackWithout([]),
  ...COMPONENTS.map((component) => stackWithout([component])),
];
