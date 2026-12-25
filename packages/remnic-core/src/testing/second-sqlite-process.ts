/**
 * A second process that runs SQL on a database file and then waits, for tests
 * that need another process to hold a lock or to die with a transaction open.
 *
 * Locks of two connections in one process do not behave like locks of two
 * processes when a process dies, so these tests use a real one.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** The process leaves with its parent, and never outlives a test that lost track of it. */
const SCRIPT = `
  import Database from "better-sqlite3";
  const [dbPath, sql] = process.argv.slice(-2);
  const db = new Database(dbPath, { fileMustExist: true });
  db.exec(sql);
  process.stdout.write("ready\\n");
  process.stdin.on("end", () => { db.close(); process.exit(0); });
  process.stdin.resume();
  setTimeout(() => process.exit(0), 120_000);
`;

export interface SecondSqliteProcess {
  /** The process closes its connection, which rolls an open transaction back, and exits. */
  release(): Promise<void>;
  /** The process dies at once. Nothing is rolled back and nothing is closed. */
  kill(): Promise<void>;
}

/** Resolves once `sql` has run in the second process. An open transaction stays open until `release` or `kill`. */
export async function runSqlInSecondProcess(dbPath: string, sql: string): Promise<SecondSqliteProcess> {
  const child = spawn(process.execPath, ["--input-type=module", "-e", SCRIPT, dbPath, sql], {
    cwd: PACKAGE_ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let errors = "";
  child.stderr.on("data", (chunk: Buffer) => {
    errors += chunk.toString("utf8");
  });
  const exited = once(child, "exit");
  const ready = once(child.stdout, "data");
  const first = await Promise.race([ready.then(() => "ready"), exited.then(() => "exited")]);
  if (first === "exited") throw new Error(`the second process ended before its SQL had run: ${errors.trim()}`);
  return {
    async release() {
      child.stdin.end();
      await exited;
    },
    async kill() {
      child.kill("SIGKILL");
      await exited;
    },
  };
}
