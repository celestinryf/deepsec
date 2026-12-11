import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { dataDir, findingSchema, isPidAlive, revalidationSchema } from "@deepsec/core";
import { type ExpectedFinding, reconcileVerdicts } from "../reconcile.js";
import { envMs, parseInvestigateResults, parseRevalidateVerdicts } from "./shared.js";

export type HarnessTicketKind = "investigate" | "revalidate";

interface HarnessTicket {
  id: string;
  kind: HarnessTicketKind;
  projectId: string;
  projectRoot: string;
  files: string[];
  expected?: ExpectedFinding[];
  createdAt: string;
  pid: number;
  hostname: string;
}

export interface HarnessTicketState extends HarnessTicket {
  promptPath: string;
  claimedAt?: string;
  answered: boolean;
  orphaned: boolean;
}

export type HarnessAnswerSummary =
  | { kind: "investigate"; files: number; findings: number; leftOut: string[] }
  | { kind: "revalidate"; verdicts: number };

export class HarnessAnswerError extends Error {
  readonly problems: string[];

  constructor(message: string, problems: string[] = []) {
    super([message, ...problems.map((p) => `  - ${p}`)].join("\n"));
    this.name = "HarnessAnswerError";
    this.problems = problems;
  }
}

const TICKET_ID = /^(investigate|revalidate)-[0-9a-z]+-[0-9a-f]{6}$/;
const AGENT_VERDICTS: ReadonlySet<string> = new Set(
  revalidationSchema.shape.verdict.options.filter((v) => v !== "accepted-risk"),
);
const SEVERITIES: ReadonlySet<string> = new Set(findingSchema.shape.severity.options);

export function harnessPollMs(): number {
  return envMs("DEEPSEC_HARNESS_POLL_MS", 1_000);
}

export function harnessDir(projectId: string): string {
  return path.join(dataDir(projectId), "harness");
}

function ticketFiles(projectId: string, id: string) {
  if (!TICKET_ID.test(id)) throw new Error(`Not a harness ticket id: ${JSON.stringify(id)}`);
  const dir = harnessDir(projectId);
  return {
    ticket: path.join(dir, `${id}.json`),
    prompt: path.join(dir, `${id}.prompt.md`),
    claim: path.join(dir, `${id}.claim`),
    answer: path.join(dir, `${id}.answer.txt`),
  };
}

function writeAtomic(file: string, contents: string): void {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, contents, "utf-8");
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function readIfPresent(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

export function openTicket(params: {
  kind: HarnessTicketKind;
  projectId: string;
  projectRoot: string;
  files: string[];
  expected?: ExpectedFinding[];
  prompt: string;
}): HarnessTicket {
  const { prompt, ...fields } = params;
  const ticket: HarnessTicket = {
    id: `${params.kind}-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`,
    ...fields,
    createdAt: new Date().toISOString(),
    pid: process.pid,
    hostname: os.hostname(),
  };
  const files = ticketFiles(params.projectId, ticket.id);
  fs.mkdirSync(harnessDir(params.projectId), { recursive: true });
  writeAtomic(files.prompt, prompt);
  writeAtomic(files.ticket, `${JSON.stringify(ticket, null, 2)}\n`);
  return ticket;
}

export function closeTicket(projectId: string, id: string): void {
  const files = ticketFiles(projectId, id);
  fs.rmSync(files.ticket, { force: true });
  fs.rmSync(files.claim, { force: true });
  fs.rmSync(files.answer, { force: true });
  fs.rmSync(files.prompt, { force: true });
}

export async function waitForAnswer(
  projectId: string,
  id: string,
  options: { pollMs: number; timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
  const { answer } = ticketFiles(projectId, id);
  const deadline = Date.now() + options.timeoutMs;
  for (;;) {
    options.signal?.throwIfAborted();
    const text = readIfPresent(answer);
    if (text !== undefined) return text;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(
        `No answer for harness ticket ${id} within ${Math.round(options.timeoutMs / 1000)}s`,
      );
    }
    await sleep(Math.min(options.pollMs, remaining), undefined, { signal: options.signal });
  }
}

function ticketState(projectId: string, ticket: HarnessTicket): HarnessTicketState {
  const files = ticketFiles(projectId, ticket.id);
  return {
    ...ticket,
    promptPath: path.resolve(files.prompt),
    claimedAt: readIfPresent(files.claim)?.trim() || undefined,
    answered: fs.existsSync(files.answer),
    orphaned: ticket.hostname === os.hostname() && !isPidAlive(ticket.pid),
  };
}

function findTicket(projectId: string, id: string): HarnessTicketState | undefined {
  const text = readIfPresent(ticketFiles(projectId, id).ticket);
  return text === undefined ? undefined : ticketState(projectId, JSON.parse(text) as HarnessTicket);
}

export function readTicket(projectId: string, id: string): HarnessTicketState {
  const ticket = findTicket(projectId, id);
  if (!ticket) throw new Error(`No open harness ticket ${id} in project ${projectId}`);
  return ticket;
}

export function listTickets(projectId: string): HarnessTicketState[] {
  let names: string[];
  try {
    names = fs.readdirSync(harnessDir(projectId));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const tickets: HarnessTicketState[] = [];
  for (const name of names) {
    const id = name.slice(0, -".json".length);
    if (!name.endsWith(".json") || !TICKET_ID.test(id)) continue;
    const ticket = findTicket(projectId, id);
    if (ticket) tickets.push(ticket);
  }
  return tickets.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function claimNextTicket(projectId: string): HarnessTicketState | undefined {
  for (const ticket of listTickets(projectId)) {
    if (ticket.answered || ticket.claimedAt) continue;
    if (ticket.orphaned) {
      closeTicket(projectId, ticket.id);
      continue;
    }
    const claimedAt = new Date().toISOString();
    try {
      fs.writeFileSync(ticketFiles(projectId, ticket.id).claim, claimedAt, { flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
    return { ...ticket, claimedAt };
  }
  return undefined;
}

export async function waitForTicket(
  projectId: string,
  options: { waitMs: number; signal?: AbortSignal },
): Promise<HarnessTicketState | undefined> {
  const deadline = Date.now() + options.waitMs;
  for (;;) {
    const ticket = claimNextTicket(projectId);
    const remaining = deadline - Date.now();
    if (ticket || remaining <= 0) return ticket;
    await sleep(Math.min(harnessPollMs(), remaining), undefined, { signal: options.signal });
  }
}

export function releaseTicket(projectId: string, id: string): void {
  const ticket = readTicket(projectId, id);
  if (ticket.answered) throw new Error(`Harness ticket ${id} is already answered`);
  fs.rmSync(ticketFiles(projectId, id).claim, { force: true });
}

function isOneOf(allowed: ReadonlySet<string>, value: unknown): boolean {
  return typeof value === "string" && allowed.has(value);
}

function verdictProblems(verdicts: unknown[]): string[] {
  const problems: string[] = [];
  for (const [index, raw] of verdicts.entries()) {
    const v = (raw ?? {}) as Record<string, unknown>;
    const label = `verdict ${index + 1}${typeof v.findingId === "string" ? ` (${v.findingId})` : ""}`;
    if (!isOneOf(AGENT_VERDICTS, v.verdict)) {
      problems.push(`${label}: verdict must be one of ${[...AGENT_VERDICTS].join(", ")}`);
    }
    if (typeof v.reasoning !== "string" || v.reasoning.trim() === "") {
      problems.push(`${label}: reasoning must be a non-empty string`);
    }
    if (v.adjustedSeverity !== undefined && !isOneOf(SEVERITIES, v.adjustedSeverity)) {
      problems.push(`${label}: adjustedSeverity must be one of ${[...SEVERITIES].join(", ")}`);
    }
    if (v.verdict === "duplicate" && typeof v.duplicateOf !== "string") {
      problems.push(`${label}: a duplicate verdict needs duplicateOf`);
    }
  }
  return problems;
}

export function validateAnswer(ticket: HarnessTicket, text: string): HarnessAnswerSummary {
  if (ticket.kind === "investigate") {
    const { results, invalid } = parseInvestigateResults(
      text,
      ticket.files.map((filePath) => ({ filePath })),
    );
    if (invalid.length > 0) {
      throw new HarnessAnswerError(
        `${invalid.length} finding(s) have invalid fields. Fix them and submit again.`,
        invalid.map((entry) => `${entry.filePath}: ${entry.issues}`),
      );
    }
    const answered = new Set(results.map((r) => r.filePath));
    return {
      kind: "investigate",
      files: results.length,
      findings: results.reduce((sum, r) => sum + r.findings.length, 0),
      leftOut: ticket.files.filter((f) => !answered.has(f)),
    };
  }
  const verdicts = parseRevalidateVerdicts(text);
  const problems = verdictProblems(verdicts);
  const { missing, unknown, ambiguous } = reconcileVerdicts(ticket.expected ?? [], verdicts);
  for (const e of missing) problems.push(`no verdict for ${e.alias ?? e.findingId} "${e.title}"`);
  for (const v of [...unknown, ...ambiguous]) {
    problems.push(
      `verdict for ${JSON.stringify(v.findingId ?? v.title)} matches no single finding`,
    );
  }
  if (problems.length > 0) {
    throw new HarnessAnswerError(
      "The verdicts do not answer this ticket. Fix them and submit again.",
      problems,
    );
  }
  return { kind: "revalidate", verdicts: verdicts.length };
}

export function submitAnswer(projectId: string, id: string, text: string): HarnessAnswerSummary {
  const ticket = readTicket(projectId, id);
  if (ticket.answered) throw new Error(`Harness ticket ${id} is already answered`);
  const summary = validateAnswer(ticket, text);
  const files = ticketFiles(projectId, id);
  writeAtomic(files.answer, text);
  if (!fs.existsSync(files.ticket)) {
    fs.rmSync(files.answer, { force: true });
    throw new Error(`Harness ticket ${id} closed before the answer arrived`);
  }
  return summary;
}
