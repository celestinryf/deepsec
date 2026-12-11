import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FileRecord } from "@deepsec/core";

export interface Fixture {
  tmp: string;
  targetRoot: string;
  projectId: string;
  dataRoot: string;
  recordPath: (relPath: string) => string;
  readRecord: (relPath: string) => FileRecord;
  writeRecord: (rec: FileRecord) => void;
}

export function setupProject(opts: { projectId?: string; files?: string[] } = {}): Fixture {
  const projectId = opts.projectId ?? "test-proj";
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deepsec-proc-"));
  const targetRoot = path.join(tmp, "target");
  const dataRoot = path.join(tmp, "data");
  fs.mkdirSync(targetRoot, { recursive: true });
  fs.mkdirSync(path.join(dataRoot, projectId, "files"), { recursive: true });

  for (const f of opts.files ?? []) {
    const abs = path.join(targetRoot, f);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, "// test file\n");
  }

  fs.writeFileSync(
    path.join(dataRoot, projectId, "project.json"),
    JSON.stringify({
      projectId,
      rootPath: targetRoot,
      createdAt: new Date().toISOString(),
    }),
  );

  process.env.DEEPSEC_DATA_ROOT = dataRoot;

  const recordPath = (relPath: string) =>
    path.join(dataRoot, projectId, "files", `${relPath}.json`);
  const readRecord = (relPath: string): FileRecord =>
    JSON.parse(fs.readFileSync(recordPath(relPath), "utf-8"));
  const writeRecord = (rec: FileRecord): void => {
    const p = recordPath(rec.filePath);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(rec));
  };

  return { tmp, targetRoot, projectId, dataRoot, recordPath, readRecord, writeRecord };
}

export function pendingRecord(projectId: string, filePath: string): FileRecord {
  return {
    filePath,
    projectId,
    candidates: [
      {
        vulnSlug: "auth-bypass",
        lineNumbers: [1],
        snippet: "// stub",
        matchedPattern: "test pattern",
      },
    ],
    lastScannedAt: new Date().toISOString(),
    lastScannedRunId: "scan-fixture",
    fileHash: "fixture-hash",
    findings: [],
    analysisHistory: [],
    status: "pending",
  };
}
