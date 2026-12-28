import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testTmpDir } from "./test-temp.js";
import { loadConfig } from "./config.js";

const ENV_KEYS = ["TELEGRAM_BOT_TOKEN", "PIBOT_TRANSPORT", "PIBOT_DATA_DIR", "PIBOT_AGENTS_DIR", "PIBOT_DEFAULT_AGENT", "PIBOT_HEARTBEAT_MODEL", "TELEGRAM_ALLOWED_CHATS"] as const;

function clearEnv(): void {
  for (const k of ENV_KEYS) delete process.env[k];
}

describe("loadConfig", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = testTmpDir("pibot-config-");
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    expect(path.resolve(".env")).toBe(path.join(cwd, ".env"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    clearEnv();
  });

  it("defaults to cli transport without a token", () => {
    clearEnv();
    delete process.env.TELEGRAM_ALLOWED_CHATS; // a real .env from other tests may linger
    const c = loadConfig();
    expect(c.transport).toBe("cli");
    expect(c.allowedChats).toEqual([]);
  });

  it("keeps runtime agent personas and memory outside the source checkout by default", () => {
    clearEnv();
    expect(loadConfig().agentsDir).toBe(path.join(os.homedir(), ".local", "share", "pibot", "agents"));
  });

  it("defaults to telegram when a token is present", () => {
    clearEnv();
    process.env.TELEGRAM_BOT_TOKEN = "x:y";
    expect(loadConfig().transport).toBe("telegram");
  });

  it("respects explicit transport override", () => {
    clearEnv();
    process.env.TELEGRAM_BOT_TOKEN = "x:y";
    process.env.PIBOT_TRANSPORT = "cli";
    expect(loadConfig().transport).toBe("cli");
  });

  it("parses allowed chats and heartbeat model", () => {
    clearEnv();
    process.env.TELEGRAM_ALLOWED_CHATS = " 111, 222 ,";
    process.env.PIBOT_HEARTBEAT_MODEL = "same";
    const c = loadConfig();
    expect(c.allowedChats).toEqual(["111", "222"]);
    expect(c.heartbeatModel).toBeUndefined(); // "same" is not an override
  });

  it("defaults the burst-message window to 2.5s and honors PIBOT_BUFFER_MS", () => {
    clearEnv();
    expect(loadConfig().messageBufferMs).toBe(2500);
    process.env.PIBOT_BUFFER_MS = "0"; // 0 = combine messages off
    expect(loadConfig().messageBufferMs).toBe(0);
  });

  it("reads values from .env without clobbering real env", () => {
    clearEnv();
    fs.writeFileSync(path.join(cwd, ".env"), "PIBOT_DEFAULT_AGENT=env-agent\nPIBOT_TRANSPORT=telegram\n");
    process.env.PIBOT_TRANSPORT = "cli"; // real env must win
    const c = loadConfig();
    expect(c.defaultAgentId).toBe("env-agent");
    expect(c.transport).toBe("cli");
  });
});
