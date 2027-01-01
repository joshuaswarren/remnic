/**
 * The frozen Remnic memory fixture for base-model swap replay (G07).
 *
 * A hand-authored, version-pinned snapshot of a fictional workshop memory
 * namespace: twelve memories and eight recall queries with their frozen
 * expected ranked memory ids. The fixture is tamper-evident —
 * `loadFrozenMemoryFixture()` recomputes the canonical SHA-256 and refuses to
 * serve a fixture whose bytes no longer match the pinned
 * `FROZEN_MEMORY_FIXTURE_SHA256`, so an accidental edit cannot silently move
 * the replay gate.
 *
 * Re-freezing (deliberate recall-behavior change only): recompute the ranked
 * ids with `rankFrozenMemories`, fill each query's `expectedIds`, then set
 * `FROZEN_MEMORY_FIXTURE_SHA256` to `hashFrozenMemoryFixture()` of the new
 * data. The determinism tests fail until both are updated together.
 */

import { createHash } from "node:crypto";

export interface FrozenMemoryRecord {
  id: string;
  session: string;
  createdAtUtc: string;
  category: "fact" | "preference" | "project" | "event";
  title: string;
  body: string;
  entities: string[];
}

export interface FrozenQueryRecord {
  id: string;
  text: string;
  /** Frozen top-k size the replay compares against. */
  k: number;
  /** Frozen expected ranking produced by the deterministic recall ranker. */
  expectedIds: string[];
}

export interface FrozenMemoryFixture {
  fixtureId: string;
  version: 1;
  frozenAtUtc: string;
  description: string;
  memories: FrozenMemoryRecord[];
  queries: FrozenQueryRecord[];
}

export const FROZEN_MEMORY_FIXTURE_ID = "remnic-memory-fixture-v1";

export const FROZEN_MEMORY_FIXTURE: FrozenMemoryFixture = {
  fixtureId: FROZEN_MEMORY_FIXTURE_ID,
  version: 1,
  frozenAtUtc: "2026-12-30T00:00:00Z",
  description:
    "Fictional workshop persona used to gate recall fidelity across base-model swaps. No real operator data.",
  memories: [
    {
      id: "mem-001",
      session: "workshop-log",
      createdAtUtc: "2026-11-03T14:05:00Z",
      category: "fact",
      title: "Shop notebook covers the spray booth",
      body: "The shop notebook lives on the shelf above the spray booth and lists every finish formula validated so far.",
      entities: ["shop notebook", "spray booth"],
    },
    {
      id: "mem-002",
      session: "workshop-log",
      createdAtUtc: "2026-11-04T09:30:00Z",
      category: "fact",
      title: "Cutting board finish formula",
      body: "The cutting board finish is food-safe mineral oil warmed slightly, followed by a thin beeswax coat buffed by hand. Reapply the mineral oil coat monthly.",
      entities: ["cutting board", "mineral oil", "beeswax"],
    },
    {
      id: "mem-003",
      session: "workshop-log",
      createdAtUtc: "2026-11-06T11:15:00Z",
      category: "project",
      title: "Spray booth filter replacement schedule",
      body: "The spray booth intake filter swaps every forty spray hours and the exhaust pad every twenty. Filter hours are logged on a card taped inside the booth door.",
      entities: ["spray booth", "intake filter", "exhaust pad"],
    },
    {
      id: "mem-004",
      session: "workshop-log",
      createdAtUtc: "2026-11-10T16:40:00Z",
      category: "preference",
      title: "Hand planes preferred over sanding",
      body: "For final smoothing the No. 4 hand plane comes off the wall before any sandpaper, then a light card scrape. Sandpaper is reserved for curves.",
      entities: ["hand plane", "card scraper"],
    },
    {
      id: "mem-005",
      session: "workshop-log",
      createdAtUtc: "2026-11-12T10:00:00Z",
      category: "fact",
      title: "Cabinet scraper burr angle",
      body: "The cabinet scraper burr is turned at a forty-five degree burnish angle after the edge is jointed square. Two light passes raise an even burr.",
      entities: ["cabinet scraper", "burnisher"],
    },
    {
      id: "mem-006",
      session: "workshop-log",
      createdAtUtc: "2026-11-14T09:00:00Z",
      category: "event",
      title: "Drawer fitting session",
      body: "Marco helped fit the half-blind drawers for the walnut bookcase on a Saturday morning. The tails went in first, then the drawer fronts were eased.",
      entities: ["walnut bookcase", "drawers"],
    },
    {
      id: "mem-007",
      session: "workshop-log",
      createdAtUtc: "2026-11-18T13:20:00Z",
      category: "project",
      title: "Walnut bookcase commission budget",
      body: "The commission budget for the walnut bookcase is capped at nine hundred dollars including hardware and finish. Lumber landed under cap; hardware is the open line.",
      entities: ["walnut bookcase", "budget"],
    },
    {
      id: "mem-008",
      session: "workshop-log",
      createdAtUtc: "2026-11-20T15:10:00Z",
      category: "preference",
      title: "Water-based topcoats for interior pieces",
      body: "Interior pieces get a water-based polyurethane topcoat because it stays clear and cleans up with water. Solvent topcoats are for outdoor work only.",
      entities: ["topcoat", "polyurethane"],
    },
    {
      id: "mem-009",
      session: "workshop-log",
      createdAtUtc: "2026-11-24T08:45:00Z",
      category: "event",
      title: "Band saw tension spring repair",
      body: "A service technician replaced the broken band saw tension spring on a Tuesday visit and re-shimmed the blade guide bearings during the same visit.",
      entities: ["band saw", "tension spring"],
    },
    {
      id: "mem-010",
      session: "workshop-log",
      createdAtUtc: "2026-11-27T17:05:00Z",
      category: "fact",
      title: "Shop compressor drains weekly",
      body: "The shop compressor tank is drained every Friday before shutdown so standing water never starts rust. The point-of-use trap catches the rest.",
      entities: ["compressor", "water trap"],
    },
    {
      id: "mem-011",
      session: "workshop-log",
      createdAtUtc: "2026-11-28T12:30:00Z",
      category: "fact",
      title: "Dust extractor filter sizes",
      body: "The dust extractor takes a one-micron cartridge filter; the older felt filter is retired. The pleated cartridge holds static pressure lower at the same airflow.",
      entities: ["dust extractor", "cartridge filter"],
    },
    {
      id: "mem-012",
      session: "workshop-log",
      createdAtUtc: "2026-12-01T09:55:00Z",
      category: "preference",
      title: "Glue-up pacing rule",
      body: "Long grain glue-ups get twenty minutes of clamp time before clamps come off and squeeze-out is scraped; cross grain waits a full hour.",
      entities: ["glue-up", "clamp time"],
    },
  ],
  queries: [
    {
      id: "q01",
      text: "when does the spray booth intake filter get replaced",
      k: 3,
      expectedIds: ["mem-003", "mem-001", "mem-011"],
    },
    { id: "q02", text: "how is the cabinet scraper burr raised", k: 3, expectedIds: ["mem-005", "mem-004"] },
    { id: "q03", text: "what is the budget cap for the walnut bookcase", k: 3, expectedIds: ["mem-007", "mem-006"] },
    { id: "q04", text: "who fixed the band saw tension spring", k: 3, expectedIds: ["mem-009"] },
    {
      id: "q05",
      text: "cutting board finish mineral oil beeswax steps",
      k: 3,
      expectedIds: ["mem-002", "mem-001", "mem-007"],
    },
    { id: "q06", text: "which topcoat is preferred for interior pieces", k: 3, expectedIds: ["mem-008", "mem-004"] },
    { id: "q07", text: "how often is the compressor tank drained", k: 3, expectedIds: ["mem-010"] },
    {
      id: "q08",
      text: "clamp time before removing clamps from a long grain glue-up",
      k: 3,
      expectedIds: ["mem-012", "mem-008", "mem-010"],
    },
  ],
};

/**
 * Deterministic serialization used for the freeze hash: an explicit typed
 * projection with alphabetically ordered fields and fixture array order
 * preserved (ranking order is meaningful), JSON.stringify with no
 * whitespace. Adding a fixture field means extending this projection and
 * re-freezing — the hash only covers what this function emits.
 */
export function canonicalFixtureJson(fixture: FrozenMemoryFixture): string {
  return JSON.stringify({
    description: fixture.description,
    fixtureId: fixture.fixtureId,
    frozenAtUtc: fixture.frozenAtUtc,
    memories: fixture.memories.map((memory) => ({
      body: memory.body,
      category: memory.category,
      createdAtUtc: memory.createdAtUtc,
      entities: memory.entities,
      id: memory.id,
      session: memory.session,
      title: memory.title,
    })),
    queries: fixture.queries.map((query) => ({
      expectedIds: query.expectedIds,
      id: query.id,
      k: query.k,
      text: query.text,
    })),
    version: fixture.version,
  });
}

export function hashFrozenMemoryFixture(fixture: FrozenMemoryFixture): string {
  return createHash("sha256").update(canonicalFixtureJson(fixture)).digest("hex");
}

/** Pinned SHA-256 of `canonicalFixtureJson(FROZEN_MEMORY_FIXTURE)`. */
export const FROZEN_MEMORY_FIXTURE_SHA256 = "9a3dbb3829c9558ed9a3aefa822e48454839bf0570cb1695eaca8caee8bd8b04";

/**
 * Returns the frozen fixture after verifying its bytes against the pin.
 * Throws when the fixture was edited without a deliberate re-freeze —
 * the swap replay gate must never score against moved goalposts.
 */
export function loadFrozenMemoryFixture(fixture: FrozenMemoryFixture = FROZEN_MEMORY_FIXTURE): FrozenMemoryFixture {
  const actual = hashFrozenMemoryFixture(fixture);
  if (actual !== FROZEN_MEMORY_FIXTURE_SHA256) {
    throw new Error(
      `frozen Remnic memory fixture hash mismatch: pinned ${FROZEN_MEMORY_FIXTURE_SHA256}, computed ${actual}. The fixture changed without a re-freeze; update expectedIds and FROZEN_MEMORY_FIXTURE_SHA256 together.`
    );
  }
  return FROZEN_MEMORY_FIXTURE;
}
