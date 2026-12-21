#!/usr/bin/env node
const argv = process.argv.slice(2);

if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
  console.log(`remnic-worker — standalone Remnic background plane

Usage:
  remnic-worker [options]

Options:
  --config <path>   Path to config file (default: remnic.config.json)
  --help            Show this help

Environment:
  REMNIC_CONFIG_PATH   Config file path (ENGRAM_CONFIG_PATH also supported)
  REMNIC_MEMORY_DIR    Override memory directory (ENGRAM_MEMORY_DIR also supported)
  OPENAI_API_KEY       OpenAI API key for extraction; ignored when config sets openaiApiKey=false

Runs the extraction backlog drain + maintenance without an HTTP listener.
Pair with server.backlogDrainEnabled=false on remnic-server for a split
serve/background deployment.
`);
  process.exit(0);
}

const { workerCliMain } = await import("../dist/worker.js");

await workerCliMain(argv).catch((err) => {
  process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
