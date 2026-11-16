// Real-process fixture for src/core/publication-ledger-init.test.ts (bd pibot-dkpg finding 1).
//
// Constructs a PublicationLedger in its own process against the given store, then reports —
// as one line of JSON on stdout — whether construction wrote anything and what scope it sees.
// A late-starting process must NOT write unless it recovered an interrupted submit, and when it
// does recover it must keep every newer approval a cooperating process committed.

import { readFileSync } from "node:fs";
import { PublicationLedger } from "../publication-ledger.js";

const file = process.argv[2];
if (!file) {
  process.stderr.write("usage: publication-init.ts <ledger.json>\n");
  process.exit(2);
}

const timeout = Number(process.env.INIT_LOCK_TIMEOUT_MS);
const options = {
  file,
  ...(Number.isFinite(timeout) && timeout > 0 ? { lockTimeoutMs: timeout } : {}),
};

const readFile = (): string | undefined => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};
const before = readFile();

const ledger = new PublicationLedger(options);

const canonical = "brief:dkpg-init";
const approval = ledger.currentApproval(canonical);
const maxSequence = ledger.listApprovals(canonical).reduce((max, entry) => Math.max(max, entry.sequence), 0);
const record = ledger.list().find((entry) => entry.id === "interrupted-row");

const after = readFile();
const wrote = before !== after;

process.stdout.write(
  `${JSON.stringify({
    wrote,
    approvalRef: approval?.approvalRef ?? null,
    revokedAll: approval?.revokedAll ?? false,
    maxSequence,
    state: record?.state ?? null,
    attempts: record?.attempts ?? null,
  })}\n`,
);
