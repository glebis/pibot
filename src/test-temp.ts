import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeEach } from "vitest";

/**
 * Temporary directories created by tests, removed automatically.
 *
 * Tests that call `mkdtempSync(os.tmpdir())` directly leak one directory per
 * test whenever the file forgets an `afterEach`: one full `npm test` left
 * ~19k `pibot-bot-*` directories (2.9 GB) in the system temp dir.
 *
 * Dirs created inside a test are removed after that test. Dirs created in
 * `beforeAll` (no test is running yet) live until the file's `afterAll`.
 */
const perTest: string[] = [];
const perFile: string[] = [];
let inTest = false;

beforeEach(() => {
  inTest = true;
});

afterEach(() => {
  inTest = false;
  for (const dir of perTest.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  for (const dir of perFile.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Create a temp dir that is deleted after the current test (or file, in `beforeAll`). */
export function testTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  (inTest ? perTest : perFile).push(dir);
  return dir;
}

/** Remove every tracked dir now (for suites that want to clean mid-test). */
export function cleanupTestTmpDirs(): void {
  for (const dir of [...perTest.splice(0), ...perFile.splice(0)]) fs.rmSync(dir, { recursive: true, force: true });
}
