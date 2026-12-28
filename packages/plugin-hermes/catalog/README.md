# Remnic for Hermes

This catalog entry uses `remnic-hermes==1.0.10` as a Hermes memory provider. It needs Hermes 1.1.0 or newer and a running Remnic daemon on `127.0.0.1:4318`.

1. Run `remnic token generate hermes` on the daemon host. Keep the token private.
2. Run `hermes plugins install remnic` and set `REMNIC_TOKEN` in the active Hermes profile. Use this instead of `remnic connectors install hermes`, which installs the standalone provider in the same directory.
3. Set `provider: remnic` and `memory_enabled: true` under `memory:` in Hermes `config.yaml`, then restart Hermes.
4. Call `remnic_recall` with a query and check that the daemon returns a result. An empty store may return no matches.

The provider sends recall queries, conversation turns, session history and tool arguments to the local daemon over HTTP. Remnic can store and process that data according to its own configuration. Recall and turn observation use a background thread. The tools include memory reads, writes and administrative actions under both `remnic_*` and legacy `engram_*` names. They use the permissions of the supplied token.

Hermes supplies the token through its scoped secret API. The catalog adapter does not read Remnic token files, launch the daemon or start the optional LLM bridge.
