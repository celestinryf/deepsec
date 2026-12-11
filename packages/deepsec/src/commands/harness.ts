import fs from "node:fs";
import {
  type HarnessTicketState,
  listTickets,
  releaseTicket,
  submitAnswer,
  waitForTicket,
} from "@deepsec/processor";
import { BOLD, DIM, RESET } from "../formatters.js";
import { resolveProjectId } from "../resolve-project-id.js";

interface ProjectOpts {
  projectId?: string;
}

function stateLabel(ticket: HarnessTicketState): string {
  if (ticket.orphaned) return "orphaned (its process exited)";
  if (ticket.answered) return "answered";
  if (ticket.claimedAt) return `claimed ${ticket.claimedAt}`;
  return "open";
}

function describeTicket(ticket: HarnessTicketState): string[] {
  return [
    `${BOLD}Ticket ${ticket.id}${RESET}`,
    `  Kind:   ${ticket.kind}, ${ticket.files.length} file(s)`,
    `  Root:   ${ticket.projectRoot}`,
    `  Prompt: ${ticket.promptPath}`,
    `  Files:  ${ticket.files.join(", ")}`,
  ];
}

export async function harnessNextCommand(opts: ProjectOpts & { wait?: number; json?: boolean }) {
  const projectId = resolveProjectId(opts.projectId);
  const ticket = await waitForTicket(projectId, { waitMs: opts.wait ?? 0 });
  if (opts.json) {
    console.log(JSON.stringify(ticket ?? null, null, 2));
    return;
  }
  if (!ticket) {
    const waiting = listTickets(projectId).filter((t) => t.claimedAt && !t.answered).length;
    console.log("No open tickets.");
    if (waiting > 0)
      console.log(`${DIM}${waiting} claimed ticket(s) still need an answer.${RESET}`);
    return;
  }
  for (const line of describeTicket(ticket)) console.log(line);
  console.log();
  console.log("Answer with the JSON the prompt asks for, saved to a file, then run:");
  console.log(`  deepsec harness submit ${ticket.id} <answer-file>`);
}

export async function harnessSubmitCommand(
  ticketId: string,
  answerFile: string,
  opts: ProjectOpts,
) {
  const projectId = resolveProjectId(opts.projectId);
  const answer = fs.readFileSync(answerFile === "-" ? 0 : answerFile, "utf-8");
  const summary = submitAnswer(projectId, ticketId, answer);
  if (summary.kind === "revalidate") {
    console.log(`Accepted ${ticketId}: ${summary.verdicts} verdict(s).`);
    return;
  }
  console.log(
    `Accepted ${ticketId}: ${summary.files} file(s) reviewed, ${summary.findings} finding(s).`,
  );
  if (summary.leftOut.length > 0) {
    console.log(
      `Left out, so they stay unreviewed and the next run retries them: ${summary.leftOut.join(", ")}`,
    );
  }
}

export async function harnessStatusCommand(opts: ProjectOpts & { json?: boolean }) {
  const projectId = resolveProjectId(opts.projectId);
  const tickets = listTickets(projectId);
  if (opts.json) {
    console.log(JSON.stringify(tickets, null, 2));
    return;
  }
  if (tickets.length === 0) {
    console.log("No open tickets.");
    return;
  }
  for (const t of tickets) {
    console.log(`${t.id}  ${t.kind}  ${t.files.length} file(s)  ${stateLabel(t)}`);
  }
}

export async function harnessReleaseCommand(ticketId: string, opts: ProjectOpts) {
  const projectId = resolveProjectId(opts.projectId);
  releaseTicket(projectId, ticketId);
  console.log(`Released ${ticketId}. The next \`deepsec harness next\` can claim it.`);
}
