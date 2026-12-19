import type { StorageManager } from "@remnic/core";
import { composeMemoryEnvelope } from "@remnic/core/write-envelope";

export const SCOPE = "default";
export const TOP_K = 4;
export const CONTEXT_CHARS = 1200;

// Gold values are fixed independently of the files read back by either retriever.
export const questions = [
  { subject: "Atlas deploy window", answer: "04:30 UTC" },
  { subject: "Atlas ingestion limit", answer: "200 requests per minute" },
  { subject: "Atlas primary region", answer: "eu-central-1" },
  { subject: "Atlas incident contact", answer: "Dana Reyes" },
  { subject: "Atlas staging cluster", answer: "ash-bench" },
  { subject: "Atlas pump seal part number", answer: "KX-4471" },
];

export interface Evidence {
  id: string;
  path: string;
  source: string;
  scope: string;
  body: string;
  retired: boolean;
}

export async function buildCorpus(storage: StorageManager): Promise<Map<string, Evidence>> {
  const pages = new Map<string, Evidence>();
  const change = "2025-06-01T00:00:00.000Z";
  async function store(body: string, source: string, retired = false) {
    const envelope = composeMemoryEnvelope({ content: body, category: "fact" }, { source });
    const { id } = await storage.writeSealedMemory(
      envelope,
      retired
        ? { validAt: "2025-01-01T00:00:00.000Z", invalidAt: change, status: "superseded" }
        : { validAt: change },
    );
    const page = await storage.getMemoryById(id);
    if (!page || page.frontmatter.source !== source) throw new Error(`Unattributed corpus page: ${id}`);
    if ((page.frontmatter.status === "superseded") !== retired) throw new Error(`Wrong lifecycle for ${id}`);
    pages.set(id, { id, path: page.path, source, scope: SCOPE, body: page.content.trim(), retired });
  }
  await store("The Atlas deploy window is 02:00 UTC.", "runbook", true);
  await store("The Atlas ingestion limit is 50 requests per minute.", "ingestion policy", true);
  await store("The Atlas primary region is us-east-1.", "operations", true);
  await store("The Atlas incident contact is Alex Lee.", "on-call schedule", true);
  await store("The Atlas deploy window is 04:30 UTC.", "runbook");
  await store("The Atlas ingestion limit is 200 requests per minute.", "ingestion policy");
  await store("The Atlas primary region is eu-central-1.", "operations");
  await store("The Atlas incident contact is Dana Reyes.", "on-call schedule");
  await store("The Atlas staging cluster is ash-bench.", "operations");
  await store("The Atlas pump seal part number is KX-4471.", "parts catalog");
  return pages;
}
