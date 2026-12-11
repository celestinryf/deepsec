import type { ExpectedFinding } from "../reconcile.js";
import {
  closeTicket,
  type HarnessTicketKind,
  harnessPollMs,
  openTicket,
  waitForAnswer,
} from "./harness-mailbox.js";
import {
  buildInvestigatePrompt,
  buildRevalidatePrompt,
  envMs,
  parseInvestigateResults,
  parseRevalidateVerdicts,
  runInvestigateFieldRepairLoop,
  writeParseFailureDebug,
} from "./shared.js";
import type {
  AgentPlugin,
  AgentProgress,
  InvestigateOutput,
  InvestigateParams,
  RevalidateOutput,
  RevalidateParams,
} from "./types.js";

export const HARNESS_AGENT_TYPE = "harness";

const DEFAULT_TIMEOUT_MS = 60 * 60_000;

interface HandOff {
  kind: HarnessTicketKind;
  projectId?: string;
  projectRoot: string;
  files: string[];
  expected?: ExpectedFinding[];
  prompt: string;
  signal?: AbortSignal;
}

export class HarnessAgentPlugin implements AgentPlugin {
  readonly type = HARNESS_AGENT_TYPE;

  async *investigate(params: InvestigateParams): AsyncGenerator<AgentProgress, InvestigateOutput> {
    const { batch, projectRoot, promptTemplate, projectInfo, signal, projectId } = params;
    const startTime = Date.now();
    const answer = yield* this.handOff({
      kind: "investigate",
      projectId,
      projectRoot,
      files: batch.map((r) => r.filePath),
      prompt: buildInvestigatePrompt({ promptTemplate, projectInfo, batch }),
      signal,
    });

    let parsed: ReturnType<typeof parseInvestigateResults>;
    try {
      parsed = parseInvestigateResults(answer, batch);
    } catch (err) {
      writeParseFailureDebug({
        projectId,
        phase: "investigate",
        agentType: this.type,
        resultText: answer,
        error: err,
        batch,
      });
      throw err;
    }
    const { results } = yield* runInvestigateFieldRepairLoop({
      results: parsed.results,
      invalid: parsed.invalid,
      batch,
      followUp: undefined,
      agentLabel: "Harness",
      agentType: this.type,
      projectId,
    });

    const durationMs = Date.now() - startTime;
    yield {
      type: "complete",
      message: `Harness answer accepted (${(durationMs / 1000).toFixed(1)}s, ${results.length}/${batch.length} file(s) reviewed)`,
    };
    return { results, meta: { durationMs } };
  }

  async *revalidate(params: RevalidateParams): AsyncGenerator<AgentProgress, RevalidateOutput> {
    const { batch, projectRoot, projectInfo, force = false, onlyFindingIds, signal } = params;
    const startTime = Date.now();
    const { prompt, expected } = buildRevalidatePrompt({
      batch,
      projectRoot,
      projectInfo,
      force,
      onlyFindingIds: onlyFindingIds ? new Set(onlyFindingIds) : undefined,
    });
    const answer = yield* this.handOff({
      kind: "revalidate",
      projectId: params.projectId,
      projectRoot,
      files: batch.map((r) => r.filePath),
      expected,
      prompt,
      signal,
    });

    let verdicts: ReturnType<typeof parseRevalidateVerdicts>;
    try {
      verdicts = parseRevalidateVerdicts(answer);
    } catch (err) {
      writeParseFailureDebug({
        projectId: params.projectId,
        phase: "revalidate",
        agentType: this.type,
        resultText: answer,
        error: err,
        batch,
      });
      throw err;
    }

    const durationMs = Date.now() - startTime;
    yield {
      type: "complete",
      message: `Harness answer accepted (${(durationMs / 1000).toFixed(1)}s, ${verdicts.length} verdict(s))`,
    };
    return {
      verdicts,
      meta: { durationMs },
      rawResponses: [{ kind: "initial", rawText: answer, parsedCount: verdicts.length }],
      repairAttempts: 0,
    };
  }

  private async *handOff(params: HandOff): AsyncGenerator<AgentProgress, string> {
    const { projectId, signal, ...ticketFields } = params;
    if (!projectId) throw new Error("The harness agent needs a project id to open a ticket");
    const ticket = openTicket({ ...ticketFields, projectId });
    yield {
      type: "started",
      message: `Ticket ${ticket.id}: ${params.kind} ${params.files.length} file(s), waiting for \`deepsec harness next\``,
    };
    try {
      return await waitForAnswer(projectId, ticket.id, {
        pollMs: harnessPollMs(),
        timeoutMs: envMs("DEEPSEC_HARNESS_TIMEOUT_MS", DEFAULT_TIMEOUT_MS),
        signal,
      });
    } finally {
      closeTicket(projectId, ticket.id);
    }
  }
}
