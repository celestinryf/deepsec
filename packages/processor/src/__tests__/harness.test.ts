import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { defineConfig, type FileRecord, type Finding, setLoadedConfig } from "@deepsec/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HARNESS_AGENT_TYPE } from "../agents/harness.js";
import {
  claimNextTicket,
  closeTicket,
  type HarnessTicketState,
  harnessDir,
  listTickets,
  openTicket,
  readTicket,
  releaseTicket,
  submitAnswer,
  validateAnswer,
  waitForAnswer,
  waitForTicket,
} from "../agents/harness-mailbox.js";
import { process as processProject, revalidate } from "../index.js";
import { type Fixture, pendingRecord, setupProject } from "./project-fixture.js";

const HIGH_FINDING = {
  severity: "HIGH",
  vulnSlug: "auth-bypass",
  title: "Route skips the auth check",
  description: "The handler runs before any session check.",
  lineNumbers: [1],
  recommendation: "Check the session first.",
  confidence: "high",
};

function investigateAnswer(entries: Array<{ filePath: string; findings: unknown[] }>): string {
  return `\`\`\`json\n${JSON.stringify(entries, null, 2)}\n\`\`\``;
}

function open(projectId: string, files = ["app.ts"]) {
  return openTicket({
    kind: "investigate",
    projectId,
    projectRoot: "/repo",
    files,
    prompt: "Investigate these files.",
  });
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  return child.pid as number;
}

function setTicketOwner(projectId: string, id: string, pid: number): void {
  const file = path.join(harnessDir(projectId), `${id}.json`);
  const ticket = JSON.parse(fs.readFileSync(file, "utf-8"));
  fs.writeFileSync(file, JSON.stringify({ ...ticket, pid }));
}

async function answerTickets(
  projectId: string,
  answer: (ticket: HarnessTicketState) => string,
  done: () => boolean,
): Promise<string[]> {
  const answered: string[] = [];
  while (!done()) {
    const ticket = claimNextTicket(projectId);
    if (ticket) {
      submitAnswer(projectId, ticket.id, answer(ticket));
      answered.push(ticket.id);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return answered;
}

async function runWithAnswers<T>(
  projectId: string,
  run: Promise<T>,
  answer: (ticket: HarnessTicketState) => string,
): Promise<{ result: T; answered: string[] }> {
  let finished = false;
  const tracked = run.finally(() => {
    finished = true;
  });
  const answering = answerTickets(projectId, answer, () => finished);
  const [result, answered] = await Promise.all([tracked, answering]);
  return { result, answered };
}

describe("harness mailbox", () => {
  let fx: Fixture;
  let prevDataRoot: string | undefined;

  beforeEach(() => {
    prevDataRoot = process.env.DEEPSEC_DATA_ROOT;
    fx = setupProject();
  });

  afterEach(() => {
    if (prevDataRoot === undefined) delete process.env.DEEPSEC_DATA_ROOT;
    else process.env.DEEPSEC_DATA_ROOT = prevDataRoot;
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  });

  it("opens a ticket with its prompt on disk and lists it as open", () => {
    const ticket = open(fx.projectId, ["a.ts", "b.ts"]);

    const [listed] = listTickets(fx.projectId);
    expect(listed.id).toBe(ticket.id);
    expect(listed.files).toEqual(["a.ts", "b.ts"]);
    expect(listed.claimedAt).toBeUndefined();
    expect(listed.answered).toBe(false);
    expect(listed.orphaned).toBe(false);
    expect(fs.readFileSync(listed.promptPath, "utf-8")).toBe("Investigate these files.");
  });

  it("gives an absolute prompt path when the data root is relative", () => {
    process.env.DEEPSEC_DATA_ROOT = path.relative(process.cwd(), fx.dataRoot);
    open(fx.projectId);

    const [ticket] = listTickets(fx.projectId);
    expect(path.isAbsolute(ticket.promptPath)).toBe(true);
    expect(fs.readFileSync(ticket.promptPath, "utf-8")).toBe("Investigate these files.");
  });

  it("returns no tickets when the mailbox does not exist yet", () => {
    expect(listTickets(fx.projectId)).toEqual([]);
    expect(claimNextTicket(fx.projectId)).toBeUndefined();
  });

  it("claims the oldest open ticket once and skips claimed ones", async () => {
    const first = open(fx.projectId);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = open(fx.projectId);

    expect(claimNextTicket(fx.projectId)?.id).toBe(first.id);
    expect(claimNextTicket(fx.projectId)?.id).toBe(second.id);
    expect(claimNextTicket(fx.projectId)).toBeUndefined();
    expect(readTicket(fx.projectId, first.id).claimedAt).toBeDefined();
  });

  it("makes a released ticket claimable again", () => {
    const ticket = open(fx.projectId);
    claimNextTicket(fx.projectId);

    releaseTicket(fx.projectId, ticket.id);

    expect(claimNextTicket(fx.projectId)?.id).toBe(ticket.id);
  });

  it("refuses to release an answered ticket", () => {
    const ticket = open(fx.projectId);
    submitAnswer(
      fx.projectId,
      ticket.id,
      investigateAnswer([{ filePath: "app.ts", findings: [] }]),
    );

    expect(() => releaseTicket(fx.projectId, ticket.id)).toThrow(/already answered/);
  });

  it("closes a ticket whose process died instead of handing it out", () => {
    const ticket = open(fx.projectId);
    setTicketOwner(fx.projectId, ticket.id, deadPid());

    expect(listTickets(fx.projectId)[0].orphaned).toBe(true);
    expect(claimNextTicket(fx.projectId)).toBeUndefined();
    expect(listTickets(fx.projectId)).toEqual([]);
  });

  it("rejects ticket ids that could leave the mailbox", () => {
    expect(() => readTicket(fx.projectId, "../project")).toThrow(/Not a harness ticket id/);
    expect(() => submitAnswer(fx.projectId, "investigate-x/../../y-abcdef", "[]")).toThrow(
      /Not a harness ticket id/,
    );
  });

  it("rejects an answer to a ticket that is not open", () => {
    expect(() => submitAnswer(fx.projectId, "investigate-abc-abcdef", "[]")).toThrow(
      /No open harness ticket/,
    );
  });

  it("accepts a valid investigation answer once and reports files left out", () => {
    const ticket = open(fx.projectId, ["a.ts", "b.ts"]);
    const answer = investigateAnswer([{ filePath: "a.ts", findings: [HIGH_FINDING] }]);

    expect(submitAnswer(fx.projectId, ticket.id, answer)).toEqual({
      kind: "investigate",
      files: 1,
      findings: 1,
      leftOut: ["b.ts"],
    });
    expect(readTicket(fx.projectId, ticket.id).answered).toBe(true);
    expect(() => submitAnswer(fx.projectId, ticket.id, answer)).toThrow(/already answered/);
  });

  it("rejects prose, answers that name no target file, and findings with bad fields", () => {
    const ticket = open(fx.projectId);

    expect(() => submitAnswer(fx.projectId, ticket.id, "Nothing found.")).toThrow(
      /wasn't a parseable JSON findings array/,
    );
    expect(() =>
      submitAnswer(
        fx.projectId,
        ticket.id,
        investigateAnswer([{ filePath: "other.ts", findings: [] }]),
      ),
    ).toThrow(/did not include any of the 1 target file/);
    expect(() =>
      submitAnswer(
        fx.projectId,
        ticket.id,
        investigateAnswer([
          { filePath: "app.ts", findings: [{ ...HIGH_FINDING, severity: "SEVERE" }] },
        ]),
      ),
    ).toThrow(/1 finding\(s\) have invalid fields[\s\S]*app\.ts: severity/);
    expect(readTicket(fx.projectId, ticket.id).answered).toBe(false);
  });

  it("pairs a lone leftover verdict with a lone leftover finding, as the processor does", () => {
    const ticket = openTicket({
      kind: "revalidate",
      projectId: fx.projectId,
      projectRoot: "/repo",
      files: ["app.ts"],
      expected: [{ findingId: "finding_a", filePath: "app.ts", title: "Only", alias: "F1" }],
      prompt: "Revalidate.",
    });

    expect(
      validateAnswer(
        ticket,
        JSON.stringify([{ findingId: "F9", verdict: "fixed", reasoning: "Gone." }]),
      ),
    ).toEqual({ kind: "revalidate", verdicts: 1 });
  });

  it("checks revalidation verdicts against the findings the ticket asked about", () => {
    const ticket = openTicket({
      kind: "revalidate",
      projectId: fx.projectId,
      projectRoot: "/repo",
      files: ["app.ts"],
      expected: [
        { findingId: "finding_a", filePath: "app.ts", title: "First", alias: "F1" },
        { findingId: "finding_b", filePath: "app.ts", title: "Second", alias: "F2" },
        { findingId: "finding_c", filePath: "app.ts", title: "Third", alias: "F3" },
      ],
      prompt: "Revalidate.",
    });
    const bad = JSON.stringify([
      { findingId: "F1", verdict: "TP", reasoning: "" },
      { findingId: "F7", verdict: "duplicate", reasoning: "same", adjustedSeverity: "SEVERE" },
    ]);

    let problems: string[] = [];
    try {
      validateAnswer(ticket, bad);
    } catch (err) {
      problems = (err as { problems: string[] }).problems;
    }

    expect(problems).toEqual([
      "verdict 1 (F1): verdict must be one of true-positive, false-positive, fixed, uncertain, duplicate",
      "verdict 1 (F1): reasoning must be a non-empty string",
      "verdict 2 (F7): adjustedSeverity must be one of CRITICAL, HIGH, MEDIUM, HIGH_BUG, BUG, LOW",
      "verdict 2 (F7): a duplicate verdict needs duplicateOf",
      'no verdict for F2 "Second"',
      'no verdict for F3 "Third"',
      'verdict for "F7" matches no single finding',
    ]);
    expect(
      submitAnswer(
        fx.projectId,
        ticket.id,
        JSON.stringify([
          { findingId: "F1", verdict: "true-positive", reasoning: "Reachable without auth." },
          { findingId: "F2", verdict: "duplicate", duplicateOf: "F1", reasoning: "Same line." },
          { findingId: "F3", verdict: "uncertain", reasoning: "Depends on the deploy." },
        ]),
      ),
    ).toEqual({ kind: "revalidate", verdicts: 3 });
  });

  it("refuses an answer that arrives after the ticket closed", () => {
    const ticket = open(fx.projectId);
    closeTicket(fx.projectId, ticket.id);

    expect(() => submitAnswer(fx.projectId, ticket.id, "[]")).toThrow(/No open harness ticket/);
    expect(fs.readdirSync(harnessDir(fx.projectId))).toEqual([]);
  });

  it("waits for an answer, and gives up after the timeout or on abort", async () => {
    const ticket = open(fx.projectId);
    await expect(
      waitForAnswer(fx.projectId, ticket.id, { pollMs: 5, timeoutMs: 30 }),
    ).rejects.toThrow(/No answer for harness ticket/);

    const controller = new AbortController();
    const waiting = waitForAnswer(fx.projectId, ticket.id, {
      pollMs: 5,
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    controller.abort(new Error("stopped"));
    await expect(waiting).rejects.toThrow();

    const answered = waitForAnswer(fx.projectId, ticket.id, { pollMs: 5, timeoutMs: 60_000 });
    submitAnswer(
      fx.projectId,
      ticket.id,
      investigateAnswer([{ filePath: "app.ts", findings: [] }]),
    );
    await expect(answered).resolves.toContain('"filePath": "app.ts"');
  });

  it("waits for a ticket to open, or returns nothing when none does", async () => {
    process.env.DEEPSEC_HARNESS_POLL_MS = "5";
    try {
      expect(await waitForTicket(fx.projectId, { waitMs: 20 })).toBeUndefined();
      const pending = waitForTicket(fx.projectId, { waitMs: 60_000 });
      const ticket = open(fx.projectId);
      expect((await pending)?.id).toBe(ticket.id);
    } finally {
      delete process.env.DEEPSEC_HARNESS_POLL_MS;
    }
  });
});

describe("harness agent inside process() and revalidate()", () => {
  let fx: Fixture;
  let prevDataRoot: string | undefined;

  beforeEach(() => {
    prevDataRoot = process.env.DEEPSEC_DATA_ROOT;
    process.env.DEEPSEC_HARNESS_POLL_MS = "5";
    fx = setupProject({ files: ["a.ts", "b.ts"] });
    fx.writeRecord(pendingRecord(fx.projectId, "a.ts"));
    fx.writeRecord(pendingRecord(fx.projectId, "b.ts"));
    setLoadedConfig(defineConfig({ projects: [{ id: fx.projectId, root: fx.targetRoot }] }));
  });

  afterEach(() => {
    if (prevDataRoot === undefined) delete process.env.DEEPSEC_DATA_ROOT;
    else process.env.DEEPSEC_DATA_ROOT = prevDataRoot;
    delete process.env.DEEPSEC_HARNESS_POLL_MS;
    delete process.env.DEEPSEC_HARNESS_TIMEOUT_MS;
    setLoadedConfig(defineConfig({ projects: [] }));
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  });

  it("hands each batch out as a ticket and saves the answers like any other agent", async () => {
    const prompts: string[] = [];
    const { result, answered } = await runWithAnswers(
      fx.projectId,
      processProject({
        projectId: fx.projectId,
        agentType: HARNESS_AGENT_TYPE,
        concurrency: 2,
        batchSize: 1,
      }),
      (ticket) => {
        prompts.push(fs.readFileSync(ticket.promptPath, "utf-8"));
        expect(ticket.projectRoot).toBe(fx.targetRoot);
        return investigateAnswer(
          ticket.files.map((filePath) => ({
            filePath,
            findings: filePath === "a.ts" ? [HIGH_FINDING] : [],
          })),
        );
      },
    );

    expect(answered).toHaveLength(2);
    expect(prompts.every((p) => p.includes("## Target Files") && p.includes("auth-bypass"))).toBe(
      true,
    );
    expect(result).toMatchObject({ analysisCount: 2, findingCount: 1, errorBatchCount: 0 });
    const a = fx.readRecord("a.ts");
    expect(a.status).toBe("analyzed");
    expect(a.findings.map((f: Finding) => f.title)).toEqual([HIGH_FINDING.title]);
    expect(a.analysisHistory[0]).toMatchObject({ agentType: "harness", phase: "process" });
    expect(fx.readRecord("b.ts").status).toBe("analyzed");
    expect(listTickets(fx.projectId)).toEqual([]);
  });

  it("leaves files the answer left out unreviewed and counts the batch as failed", async () => {
    const { result } = await runWithAnswers(
      fx.projectId,
      processProject({ projectId: fx.projectId, agentType: HARNESS_AGENT_TYPE, concurrency: 1 }),
      () => investigateAnswer([{ filePath: "a.ts", findings: [] }]),
    );

    expect(result).toMatchObject({ analysisCount: 1, errorBatchCount: 1 });
    expect(fx.readRecord("a.ts").status).toBe("analyzed");
    expect(fx.readRecord("b.ts").status).toBe("error");
  });

  it("fails the batch and closes the ticket when nobody answers in time", async () => {
    process.env.DEEPSEC_HARNESS_TIMEOUT_MS = "30";

    const result = await processProject({
      projectId: fx.projectId,
      agentType: HARNESS_AGENT_TYPE,
      concurrency: 1,
    });

    expect(result).toMatchObject({ analysisCount: 0, errorBatchCount: 1 });
    expect(fx.readRecord("a.ts").status).toBe("error");
    expect(fx.readRecord("b.ts").status).toBe("error");
    expect(listTickets(fx.projectId)).toEqual([]);
  });

  it("hands revalidation out as a ticket and applies the verdicts", async () => {
    const record: FileRecord = {
      ...pendingRecord(fx.projectId, "a.ts"),
      status: "analyzed",
      findings: [{ ...HIGH_FINDING } as Finding],
    };
    fx.writeRecord(record);
    fs.rmSync(fx.recordPath("b.ts"));

    const { result } = await runWithAnswers(
      fx.projectId,
      revalidate({ projectId: fx.projectId, agentType: HARNESS_AGENT_TYPE, concurrency: 1 }),
      (ticket) => {
        expect(ticket.kind).toBe("revalidate");
        expect(ticket.expected?.map((e) => e.alias)).toEqual(["F1"]);
        return JSON.stringify([
          { findingId: "F1", verdict: "false-positive", reasoning: "The router is never mounted." },
        ]);
      },
    );

    expect(result).toMatchObject({ revalidated: 1, falsePositives: 1, unresolved: [] });
    expect(fx.readRecord("a.ts").findings[0].revalidation).toMatchObject({
      verdict: "false-positive",
      reasoning: "The router is never mounted.",
    });
  });
});
