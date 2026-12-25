import assert from "node:assert/strict";
import { test, mock } from "node:test";

import type { CliCommand } from "../cli.js";
import { DEFAULT_MEETINGS_CONFIG } from "../meetings/config.js";
import type { Orchestrator } from "../orchestrator.js";
import { registerMeetingsCommands } from "./meetings-commands.js";

type Action = (...args: unknown[]) => Promise<void>;

// A recording CliCommand fake: the registrar chains .description/.option and
// ends each subcommand with .action, and we need the action per subcommand
// name. The fake cannot structurally match the full CliCommand interface, so
// the cast at the factory boundary is deliberate.
function fakeCommandTree() {
	const actions = new Map<string, Action>();
	const chain = (name: string): CliCommand => {
		const node = {
			description: () => node,
			// the registrar nests subcommands (meetings -> list/build); key the
			// recording by the leaf name, which is what the tests read back
			command: (sub: string) => chain(sub),
			option: () => node,
			action: (fn: Action) => {
				actions.set(name, fn);
				return undefined;
			},
		};
		// SAFETY: the recording fake implements only description/command/
		// option/action; this double assertion is the single deliberate seam
		// at the factory boundary, and the actions map is the state under
		// test - the tests never invoke another CliCommand member on it.
		// oxlint-disable-next-line anti-slop/no-chained-type-assertions
		return node as unknown as CliCommand;
	};
	// SAFETY: same recording-fake contract as the node cast above; the tests
	// only read the captured actions and never touch real command behavior.
	const cli = {
		command: (sub: string) => chain(sub),
		// SAFETY: this closing cast is the same single recording-fake seam.
		// oxlint-disable-next-line anti-slop/no-chained-type-assertions
	} as unknown as CliCommand;
	return { actions, cli };
}

// The registrar only touches the service; a stub service is enough because
// both refusal paths validate the date before reading the store.
function fakeOrchestrator(): Orchestrator {
	const orchestrator = {
		getMeetingsService: async () => ({
			store: {},
			builder: {},
			config: DEFAULT_MEETINGS_CONFIG,
		}),
	};
	// SAFETY: the registrar reads only getMeetingsService off the
	// orchestrator; this stub is the test seam for exactly that one member.
	// oxlint-disable-next-line anti-slop/no-chained-type-assertions
	return orchestrator as unknown as Orchestrator; // stub service seam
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
