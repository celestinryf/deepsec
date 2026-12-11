import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openTicket } from "@deepsec/processor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  harnessNextCommand,
  harnessReleaseCommand,
  harnessStatusCommand,
  harnessSubmitCommand,
} from "../commands/harness.js";

const PROJECT = "harness-cli";

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("deepsec harness commands", () => {
  let tmp: string;
  let prevDataRoot: string | undefined;
  let output: string[];

  beforeEach(() => {
    prevDataRoot = process.env.DEEPSEC_DATA_ROOT;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deepsec-harness-cli-"));
    process.env.DEEPSEC_DATA_ROOT = tmp;
    output = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      output.push(stripAnsi(args.join(" ")));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevDataRoot === undefined) delete process.env.DEEPSEC_DATA_ROOT;
    else process.env.DEEPSEC_DATA_ROOT = prevDataRoot;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function open(files = ["src/a.ts", "src/b.ts"]) {
    return openTicket({
      kind: "investigate",
      projectId: PROJECT,
      projectRoot: "/repo",
      files,
      prompt: "Investigate.",
    });
  }

  function answerFile(contents: string): string {
    const file = path.join(tmp, `answer-${Math.random().toString(16).slice(2)}.json`);
    fs.writeFileSync(file, contents);
    return file;
  }

  it("says so when there is no ticket, in text and as JSON", async () => {
    await harnessNextCommand({ projectId: PROJECT });
    await harnessNextCommand({ projectId: PROJECT, json: true });

    expect(output).toEqual(["No open tickets.", "null"]);
  });

  it("claims a ticket and prints where its prompt is and how to answer", async () => {
    const ticket = open();

    await harnessNextCommand({ projectId: PROJECT });

    const text = output.join("\n");
    expect(text).toContain(`Ticket ${ticket.id}`);
    expect(text).toContain("Kind:   investigate, 2 file(s)");
    expect(text).toContain(
      `Prompt: ${path.join(tmp, PROJECT, "harness", `${ticket.id}.prompt.md`)}`,
    );
    expect(text).toContain("Files:  src/a.ts, src/b.ts");
    expect(text).toContain(`deepsec harness submit ${ticket.id} <answer-file>`);
  });

  it("prints the claimed ticket as JSON and notes claimed tickets still waiting", async () => {
    const ticket = open();

    await harnessNextCommand({ projectId: PROJECT, json: true });
    await harnessNextCommand({ projectId: PROJECT });

    expect(JSON.parse(output[0])).toMatchObject({ id: ticket.id, kind: "investigate" });
    expect(output.slice(1)).toEqual([
      "No open tickets.",
      "1 claimed ticket(s) still need an answer.",
    ]);
  });

  it("accepts an answer and names the files it left out", async () => {
    const ticket = open();

    await harnessSubmitCommand(
      ticket.id,
      answerFile(JSON.stringify([{ filePath: "src/a.ts", findings: [] }])),
      { projectId: PROJECT },
    );

    expect(output).toEqual([
      `Accepted ${ticket.id}: 1 file(s) reviewed, 0 finding(s).`,
      "Left out, so they stay unreviewed and the next run retries them: src/b.ts",
    ]);
  });

  it("rejects an answer that is not the JSON the prompt asked for", async () => {
    const ticket = open();

    await expect(
      harnessSubmitCommand(ticket.id, answerFile("Looks fine to me."), { projectId: PROJECT }),
    ).rejects.toThrow(/parseable JSON findings array/);
  });

  it("fails clearly when the answer file is missing", async () => {
    const ticket = open();

    await expect(
      harnessSubmitCommand(ticket.id, path.join(tmp, "missing.json"), { projectId: PROJECT }),
    ).rejects.toThrow(/ENOENT/);
  });

  it("lists each ticket with its state", async () => {
    const answered = open(["one.ts"]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const claimed = open(["two.ts"]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const waiting = open(["three.ts"]);
    await harnessNextCommand({ projectId: PROJECT, json: true });
    await harnessNextCommand({ projectId: PROJECT, json: true });
    await harnessSubmitCommand(
      answered.id,
      answerFile(JSON.stringify([{ filePath: "one.ts", findings: [] }])),
      { projectId: PROJECT },
    );
    output = [];

    await harnessStatusCommand({ projectId: PROJECT });

    expect(output[0]).toBe(`${answered.id}  investigate  1 file(s)  answered`);
    expect(output[1]).toMatch(new RegExp(`^${claimed.id}  investigate  1 file\\(s\\)  claimed `));
    expect(output[2]).toBe(`${waiting.id}  investigate  1 file(s)  open`);
  });

  it("releases a claimed ticket so it can be claimed again", async () => {
    const ticket = open();
    await harnessNextCommand({ projectId: PROJECT, json: true });

    await harnessReleaseCommand(ticket.id, { projectId: PROJECT });
    await harnessNextCommand({ projectId: PROJECT, json: true });

    expect(output[1]).toBe(
      `Released ${ticket.id}. The next \`deepsec harness next\` can claim it.`,
    );
    expect(JSON.parse(output[2]).id).toBe(ticket.id);
  });

  it("rejects an invalid project id before touching the disk", async () => {
    await expect(harnessStatusCommand({ projectId: "../escape" })).rejects.toThrow(
      /Invalid project id/,
    );
  });
});
