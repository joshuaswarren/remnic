import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseConfig } from "./config.js";
import { EngramAccessService } from "./access-service.js";
import { Orchestrator } from "./orchestrator.js";
import type { RecallContextComposition } from "./recall-context-composition.js";
import type { StorageManager } from "./storage.js";

async function makeOrchestrator(injectQuestions: boolean): Promise<{
  orchestrator: Orchestrator;
  memoryDir: string;
}> {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-curiosity-composition-"));
  const orchestrator = new Orchestrator(
    parseConfig({
      openaiApiKey: "test-key",
      memoryDir,
      workspaceDir: path.join(memoryDir, "workspace"),
      injectQuestions,
      qmdEnabled: false,
      embeddingFallbackEnabled: false,
      recallPlannerEnabled: false,
      sharedContextEnabled: false,
    }),
  );
  await orchestrator.initialize();
  return { orchestrator, memoryDir };
}

async function recallWithComposition(orchestrator: Orchestrator): Promise<{
  legacyContext: string;
  composition: RecallContextComposition | undefined;
}> {
  let composition: RecallContextComposition | undefined;
  const legacyContext = await orchestrator.recall("Which deployment decision matters?", "session-a", {
    onContextComposition: (value: RecallContextComposition) => {
      composition = value;
    },
  });
  return { legacyContext, composition };
}

test("enabled injectQuestions emits one separate curiosity footer while preserving legacy context", async () => {
  const { orchestrator, memoryDir } = await makeOrchestrator(true);
  try {
    await orchestrator.storage.writeQuestion(
      "Which deployment decision needs an owner?",
      "The rollout is waiting for an owner.",
      1,
    );

    const { composition, legacyContext } = await recallWithComposition(orchestrator);

    assert.equal(composition?.context.includes("## Open Question"), false);
    assert.equal(
      composition?.footer,
      "## Open Question\n\n" +
        "Something I've been curious about: Which deployment decision needs an owner?\n\n" +
        "_Context: The rollout is waiting for an owner._",
    );
    assert.match(legacyContext, /## Open Question/);
  } finally {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("disabled or empty injectQuestions emits no curiosity footer", async () => {
  const disabled = await makeOrchestrator(false);
  const empty = await makeOrchestrator(true);
  try {
    await disabled.orchestrator.storage.writeQuestion("Should this stay hidden?", "Disabled.", 1);

    const disabledResult = await recallWithComposition(disabled.orchestrator);
    const emptyResult = await recallWithComposition(empty.orchestrator);

    assert.equal(disabledResult.composition?.footer, undefined);
    assert.doesNotMatch(disabledResult.legacyContext, /## Open Question/);
    assert.equal(emptyResult.composition?.footer, undefined);
    assert.doesNotMatch(emptyResult.legacyContext, /## Open Question/);
  } finally {
    await disabled.orchestrator.destroy();
    await empty.orchestrator.destroy();
    await rm(disabled.memoryDir, { recursive: true, force: true });
    await rm(empty.memoryDir, { recursive: true, force: true });
  }
});

test("injectQuestions reads the question queue for the recalled namespace", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-curiosity-namespace-"));
  const orchestrator = new Orchestrator(
    parseConfig({
      openaiApiKey: "test-key",
      memoryDir,
      workspaceDir: path.join(memoryDir, "workspace"),
      injectQuestions: true,
      namespacesEnabled: true,
      defaultNamespace: "default",
      sharedNamespace: "shared",
      namespacePolicies: [
        { name: "alpha", readPrincipals: ["reader"], writePrincipals: ["reader"] },
        { name: "beta", readPrincipals: ["reader"], writePrincipals: ["reader"] },
      ],
      principalFromSessionKeyMode: "disabled",
      defaultRecallNamespaces: [],
      qmdEnabled: false,
      embeddingFallbackEnabled: false,
      recallPlannerEnabled: false,
      sharedContextEnabled: false,
    }),
  );
  await orchestrator.initialize();
  try {
    await (await orchestrator.getStorage("alpha")).writeQuestion(
      "Which alpha decision needs review?",
      "Alpha context.",
      1,
    );
    await (await orchestrator.getStorage("beta")).writeQuestion(
      "Which beta decision needs review?",
      "Beta context.",
      1,
    );

    let composition: RecallContextComposition | undefined;
    await orchestrator.recall("Which decision matters?", "session-alpha", {
      namespace: "alpha",
      principalOverride: "reader",
      onContextComposition: (value: RecallContextComposition) => {
        composition = value;
      },
    });

    assert.match(composition?.footer ?? "", /Which alpha decision needs review\?/);
    assert.doesNotMatch(composition?.footer ?? "", /Which beta decision needs review\?/);
  } finally {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("every recall questions read carries deadlineMs so a cold scan cannot tail recall", async () => {
  const { orchestrator, memoryDir } = await makeOrchestrator(true);
  try {
    type ReadQuestionsOpts = { unresolvedOnly?: boolean; deadlineMs?: number };
    const calls: ReadQuestionsOpts[] = [];
    // SAFETY: `orchestrator.storage` is a StorageManager, so its prototype is
    // StorageManager.prototype — patching `readQuestions` there intercepts the
    // same method the recall's composite profile storage calls on it.
    const proto = Object.getPrototypeOf(orchestrator.storage) as StorageManager;
    const original = proto.readQuestions;
    proto.readQuestions = (opts?: ReadQuestionsOpts): ReturnType<typeof original> => {
      calls.push(opts ?? {});
      // A bounded cold read returns empty at its deadline while the
      // single-flight scan keeps filling the cache (#3845 shape).
      return Promise.resolve([]);
    };
    try {
      await orchestrator.recall("Which deployment decision matters?", "proactive-deadline-session");
    } finally {
      proto.readQuestions = original;
    }
    assert.ok(calls.length > 0, "recall should read the question queue");
    for (const call of calls) {
      assert.ok(
        Number.isFinite(call.deadlineMs),
        `readQuestions called without deadlineMs: ${JSON.stringify(call)}`,
      );
    }
  } finally {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("access recall returns the configured curiosity footer in its server response", async () => {
  const { orchestrator, memoryDir } = await makeOrchestrator(true);
  try {
    await orchestrator.storage.writeQuestion(
      "Which server-side decision needs review?",
      "The daemon should compose the same footer.",
      1,
    );

    const response = await new EngramAccessService(orchestrator).recall({
      query: "Which decision matters?",
      sessionKey: "daemon-session",
    });

    assert.match(response.context, /## Open Question/);
    assert.equal(
      response.contextComposition?.footer,
      "## Open Question\n\n" +
        "Something I've been curious about: Which server-side decision needs review?\n\n" +
        "_Context: The daemon should compose the same footer._",
    );
    assert.match(response.context, /Which server-side decision needs review\?/);
  } finally {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
});
test("a throwing composition observer cannot discard the recall result", async () => {
  const { orchestrator, memoryDir } = await makeOrchestrator(true);
  try {
    await orchestrator.storage.writeQuestion(
      "Which deployment decision needs an owner?",
      "The rollout is waiting for an owner.",
      1,
    );

    const recalled = await orchestrator.recall("Which deployment decision matters?", "observer-session", {
      onContextComposition: () => {
        throw new Error("observer failed");
      },
    });

    assert.match(recalled, /Which deployment decision needs an owner\?/);
  } finally {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("questions section maxChars bounds the curiosity footer and reports it in recall metadata", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-curiosity-section-cap-"));
  const orchestrator = new Orchestrator(
    parseConfig({
      openaiApiKey: "test-key",
      memoryDir,
      workspaceDir: path.join(memoryDir, "workspace"),
      injectQuestions: true,
      recallPipeline: [{ id: "questions", enabled: true, maxChars: 40 }],
      qmdEnabled: false,
      embeddingFallbackEnabled: false,
      recallPlannerEnabled: false,
      sharedContextEnabled: false,
    }),
  );
  await orchestrator.initialize();
  try {
    await orchestrator.storage.writeQuestion(
      "Which deployment decision needs an owner?",
      "The rollout is waiting for an owner.",
      1,
    );

    let composition: RecallContextComposition | undefined;
    const recalled = await orchestrator.recall("Which deployment decision matters?", "section-cap-session", {
      onContextComposition: (value: RecallContextComposition) => {
        composition = value;
      },
    });
    const footer = composition?.footer ?? "";
    const snapshot = orchestrator.getLastRecall("section-cap-session");

    assert.ok(footer.length > 0);
    assert.ok(footer.length <= 40);
    assert.match(recalled, /\.\.\.\(memory context trimmed\)$/);
    assert.ok(snapshot?.sourcesUsed?.includes("questions"));
    assert.ok(snapshot?.budgetsApplied?.includedSections?.includes("questions"));
  } finally {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("questions section maxChars zero suppresses the curiosity footer", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-curiosity-section-disabled-"));
  const orchestrator = new Orchestrator(
    parseConfig({
      openaiApiKey: "test-key",
      memoryDir,
      workspaceDir: path.join(memoryDir, "workspace"),
      injectQuestions: true,
      recallPipeline: [{ id: "questions", enabled: true, maxChars: 0 }],
      qmdEnabled: false,
      embeddingFallbackEnabled: false,
      recallPlannerEnabled: false,
      sharedContextEnabled: false,
    }),
  );
  await orchestrator.initialize();
  try {
    await orchestrator.storage.writeQuestion(
      "Which deployment decision needs an owner?",
      "The rollout is waiting for an owner.",
      1,
    );

    let composition: RecallContextComposition | undefined;
    const recalled = await orchestrator.recall("Which deployment decision matters?", "section-zero-session", {
      onContextComposition: (value: RecallContextComposition) => {
        composition = value;
      },
    });

    assert.equal(composition?.footer, undefined);
    assert.doesNotMatch(recalled, /## Open Question/);
  } finally {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
});
test("an async composition observer rejection cannot become unhandled", async () => {
  const { orchestrator, memoryDir } = await makeOrchestrator(true);
  let unhandled = false;
  const onUnhandledRejection = () => {
    unhandled = true;
  };
  process.on("unhandledRejection", onUnhandledRejection);
  try {
    await orchestrator.storage.writeQuestion(
      "Which deployment decision needs an owner?",
      "The rollout is waiting for an owner.",
      1,
    );

    await orchestrator.recall("Which deployment decision matters?", "async-observer-session", {
      onContextComposition: async () => {
        throw new Error("async observer failed");
      },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(unhandled, false);
  } finally {
    process.off("unhandledRejection", onUnhandledRejection);
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
});
