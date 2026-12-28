import assert from "node:assert/strict";
import { once } from "node:events";
import { watch } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { QmdClient } from "./qmd.js";

test("QMD availability and collection probes finish during a pending subprocess search", {
  skip: process.platform === "win32",
  timeout: 15_000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "qmd-probes-"));
  const binary = join(dir, "qmd");
  let search: ReturnType<QmdClient["search"]> | undefined;
  try {
    await writeFile(binary, `#!/bin/sh
cd -- "$(dirname -- "$0")" || exit 1
if [ "$1" = "--index" ]; then shift 2; fi
case "$1" in
  --version) echo 'qmd 2.8.3' ;;
  collection) echo 'synthetic (qmd://synthetic/)' ;;
  search|query)
    touch ./search-active
    while [ ! -f ./release-search ]; do sleep 0.1; done
    echo '[]' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });

    const client = new QmdClient("synthetic", 4, {
      qmdPath: binary,
      qmdStrictPath: true,
      qmdIndexName: "synthetic-index",
      qmdSubprocessStrategy: "search",
    });
    assert.equal(await client.probe(), true);
    const startedWatcher = watch(dir);
    try {
      const started = once(startedWatcher, "change", { signal: AbortSignal.timeout(5_000) });
      search = client.search("synthetic");
      await started;
    } finally {
      startedWatcher.close();
    }

    const probe = new QmdClient("synthetic", 4, { qmdPath: binary, qmdStrictPath: true });
    const signal = AbortSignal.timeout(3_000);
    const [available, collection] = await Promise.all([probe.probe({ signal }), client.checkCollection({ signal })]);
    assert.equal(available, true);
    assert.equal(collection, "present");
  } finally {
    await writeFile(join(dir, "release-search"), "");
    try {
      await search;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
