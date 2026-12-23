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

export function withoutArm(component: ComponentId): string {
  return `full-minus-${component}`;
}

/** `zero` is the control. Each `full-minus-X` arm isolates what X adds on top of everything else. */
export const ARMS: readonly Arm[] = [
  { id: ZERO_ARM, components: [] },
  { id: "memory", components: ["memory_recall"] },
  { id: "codegraph", components: COMPONENTS.filter((id) => id !== "memory_recall") },
  { id: FULL_ARM, components: COMPONENTS },
  ...COMPONENTS.map((component) => ({
    id: withoutArm(component),
    components: COMPONENTS.filter((id) => id !== component),
  })),
];
