# Publishing a weekly teardown (one step)

The weekly cadence is: audit, fill the form, run one publish command.

The command handles teardowns written as `teardowns/<YYYY-MM-DD>-<slug>.md`. Teardowns kept in
their own directory here, as `docs/teardowns/<slug>/README.md`, are still published by hand.

## 1. Start the week's file

Start from an up-to-date `main`. This fills in the date, the slug and the next free teardown number:

```bash
./scripts/publish-teardown.sh --new <slug>
```

Write the audit into `teardowns/<YYYY-MM-DD>-<slug>.md`, add its repro script
`scripts/repro-teardown-<n>-<slug>.sh` (`chmod +x`), and save its sample output to
`teardowns/<YYYY-MM-DD>-<slug>.receipts.log`.

The number comes from the index and the "Next candidates" list in
[`teardowns/README.md`](../../teardowns/README.md). Numbers used only in open PRs are not seen.
To publish a listed candidate under its own number, remove its line from that list, then use that
number in the teardown's title, its repro script name and its links to the script.

## 2. Publish

```bash
./scripts/publish-teardown.sh teardowns/<YYYY-MM-DD>-<slug>.md
```

This one command:

- checks every section the [template](../../teardowns/TEMPLATE.md) requires, and refuses leftover
  template markers, links to missing files, and a missing or non-executable repro script;
- adds the index row;
- commits the teardown, repro script, evidence files and index on a non-main branch;
- pushes the branch and opens the PR with `gh`.

Evidence files are every `teardowns/<YYYY-MM-DD>-<slug>.*` file and every file the teardown links
to, plus `scripts/` files that share the repro script's name. A linked file in a subdirectory
brings that whole subdirectory, unless it is markdown. Linked markdown and files outside
`teardowns/` are added on their own, and only if not yet committed.

The command refuses to add a teardown to another teardown's branch. If `gh` is missing or not
logged in, it still pushes the branch and says that it skipped the PR.

## Safe stops

- `--check` validates and prints the index row. It does not touch files or git.
- `--no-push` stops after the local commit.

The script needs bash 4+ with GNU `date` and `realpath`.
