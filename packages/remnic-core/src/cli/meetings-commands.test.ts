import assert from "node:assert/strict";
import { test, mock } from "node:test";

import type { CliCommand } from "../cli.js";
import { DEFAULT_MEETINGS_CONFIG } from "../meetings/config.js";
import type { Orchestrator } from "../orchestrator.js";
import { registerMeetingsCommands } from "./meetings-commands.js";

type Action = (...args: unknown[]) => Promise<void>;

// A recording CliCommand fake: the registrar chains .description/.option and
// ends each subcommand with .action, and we need the action per subcommand
// name. The fake implements the full CliCommand interface (chaining members
// return the command; the rest are identity no-ops), so no cast chain exists.
function fakeCommandTree() {
	const actions = new Map<string, Action>();
	// SAFETY: the recording fake implements the registrar's chain
	// (description/command/option/action, each returning the command for
	// further chaining) and the remaining CliCommand members as identity
	// no-ops, so the object satisfies the interface directly and no
	// assertion chain is needed. The actions map is the state under test -
	// the tests never invoke another member for its behavior.
	const chain = (name: string): CliCommand => {
		const node: CliCommand = {
			description: () => node,
			// the registrar nests subcommands (meetings -> list/build); key the
			// recording by the leaf name, which is what the tests read back
			command: (sub: string) => chain(sub),
			option: () => node,
			requiredOption: () => node,
			argument: () => node,
			action: (fn: Action) => {
				actions.set(name, fn);
				return node;
			},
		};
		return node;
	};
	const cli: CliCommand = {
		description: () => cli,
		command: (sub: string) => chain(sub),
		option: () => cli,
		requiredOption: () => cli,
		argument: () => cli,
		action: (fn: Action) => {
			actions.set("meetings", fn);
			return cli;
		},
	};
	return { actions, cli };
}

// The registrar only touches the service; a stub service is enough because
// both refusal paths validate the date before reading the store.
function fakeOrchestrator(): Orchestrator {
	// SAFETY: the registrar reads only getMeetingsService off the
	// orchestrator; this stub implements exactly that member, and the single
	// assertion narrows the stub to the interface the registrar consumes.
	const getMeetingsService = async () => ({
		store: {},
		builder: {},
		config: DEFAULT_MEETINGS_CONFIG,
	});
	const orchestrator = { getMeetingsService };
	// SAFETY: the registrar reads only getMeetingsService off the orchestrator;
	// this stub supplies exactly that member, so the assertion cannot hide a
	// missing dependency.
	return orchestrator as Orchestrator;
}

async function withCapturedIo(run: () => Promise<void>): Promise<{ stderr: string[]; exitCodes: number[] }> {
	const stderr: string[] = [];
	const exitCodes: number[] = [];
	const errMock = mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
		stderr.push(String(chunk));
		return true;
	});
	const outMock = mock.method(process.stdout, "write", () => true);
	const exitDesc = Object.getOwnPropertyDescriptor(process, "exitCode");
	Object.defineProperty(process, "exitCode", {
		get: () => exitCodes[exitCodes.length - 1] ?? 0,
		set: (v: number | string | undefined) => {
			exitCodes.push(Number(v ?? 0));
		},
		configurable: true,
	});
	try {
		await run();
	} finally {
		errMock.mock.restore();
		outMock.mock.restore();
		if (exitDesc) Object.defineProperty(process, "exitCode", exitDesc);
	}
	return { stderr, exitCodes };
}

test("an explicit empty --date on meetings list is forwarded and refused, not widened to all days", async () => {
	const { actions, cli } = fakeCommandTree();
	registerMeetingsCommands(cli, fakeOrchestrator());
	const list = actions.get("list");
	assert.ok(list, "the registrar must register meetings list");
	const { stderr, exitCodes } = await withCapturedIo(() => list({ date: "", json: false }));
	assert.match(stderr.join(""), /--date must be a real YYYY-MM-DD/);
	assert.equal(exitCodes[exitCodes.length - 1], 1);
});

test("meetings build keeps refusing an empty --date (parity with list)", async () => {
	const { actions, cli } = fakeCommandTree();
	registerMeetingsCommands(cli, fakeOrchestrator());
	const build = actions.get("build");
	assert.ok(build, "the registrar must register meetings build");
	const { stderr, exitCodes } = await withCapturedIo(() => build({ date: "", json: false }));
	assert.match(stderr.join(""), /--date must be a real YYYY-MM-DD/);
	assert.equal(exitCodes[exitCodes.length - 1], 1);
});
