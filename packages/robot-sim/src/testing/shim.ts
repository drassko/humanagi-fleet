// The robot-side shim as a robot under test (F-41, docs/designs/F-41-robot-shim.md §11).
//
// Drives edge/shim/tests/harness/robot.py, which runs a fake nav stack, the
// Edge Comms Agent's real code and the shim as subprocesses. A BlackholeProxy
// sits between the shim and the TestLinkServer, as it does for SimRobot.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { BlackholeProxy } from "../proxy.js";
import type { RobotSetup } from "../robot.js";
import type { RobotUnderTest } from "../scenario.js";

const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
export const SHIM_HARNESS = resolve(REPO_ROOT, "edge/shim/tests/harness/robot.py");
const READY_TIMEOUT_MS = 30_000;
const ANSWER_TIMEOUT_MS = 30_000;

interface Answer {
  ok?: boolean;
  error?: string;
  event?: string;
}

export interface ShimRobotOptions {
  /** The shim's Python (its uv environment), for example edge/shim/.venv/bin/python. */
  python: string;
  /** The development robot CA's output folder (robot-sim's .certs). */
  certs: string;
  /** Where the harness writes its logs; a new temporary folder by default. */
  workDir?: string;
}

/** One harness process; its stdout carries answers and "ready" events, one JSON object per line. */
class Harness {
  private readonly answers: Answer[] = [];
  private readyCount = 0;
  private readonly waiters = new Set<() => void>();

  constructor(private readonly child: ChildProcessByStdio<Writable, Readable, null>) {
    createInterface({ input: child.stdout }).on("line", (line) => {
      const msg = JSON.parse(line) as Answer;
      if (msg.event === "ready") this.readyCount += 1;
      else this.answers.push(msg);
      for (const wake of this.waiters) wake();
    });
  }

  private async waitFor(test: () => boolean, ms: number, what: string): Promise<void> {
    const deadline = Date.now() + ms;
    while (!test()) {
      if (Date.now() > deadline) throw new Error(`the shim harness: no ${what} within ${ms} ms`);
      await new Promise<void>((wake) => {
        const done = (): void => {
          this.waiters.delete(done);
          wake();
        };
        this.waiters.add(done);
        setTimeout(done, 100);
      });
    }
  }

  get ready(): number {
    return this.readyCount;
  }

  async waitReady(after: number): Promise<void> {
    await this.waitFor(() => this.readyCount > after, READY_TIMEOUT_MS, "ready event");
  }

  async op(message: Record<string, unknown>): Promise<void> {
    const count = this.answers.length;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
    await this.waitFor(() => this.answers.length > count, ANSWER_TIMEOUT_MS, "answer");
    const answer = this.answers[count];
    if (!answer?.ok)
      throw new Error(`the shim harness refused ${String(message.op)}: ${answer?.error}`);
  }

  async exit(): Promise<void> {
    if (this.child.exitCode !== null) return;
    await new Promise<void>((done) => this.child.once("exit", () => done()));
  }
}

/** Starts the shim harness against a TestLinkServer on `port`; resolves when its link is up. */
export async function startShimRobot(
  port: number,
  setup: RobotSetup,
  options: ShimRobotOptions,
): Promise<RobotUnderTest> {
  const proxy = new BlackholeProxy("127.0.0.1", port);
  const proxyPort = await proxy.listen();
  const work = options.workDir ?? mkdtempSync(join(tmpdir(), "shim-robot-"));
  const child = spawn(options.python, [SHIM_HARNESS, work], { stdio: ["pipe", "pipe", "inherit"] });
  const harness = new Harness(child);
  const missions = Object.fromEntries((setup.inventory ?? []).map((m) => [m.name, m.content]));
  const before = harness.ready;
  await harness.op({ op: "start", link_port: proxyPort, certs: options.certs, missions });
  await harness.waitReady(before);

  return {
    async stop() {
      await harness.op({ op: "stop" }).catch(() => undefined);
      await harness.exit();
      await proxy.close();
    },
    async restart() {
      await harness.op({ op: "restart" });
    },
    async close() {
      await harness.op({ op: "close" });
    },
    blackhole(ms: number) {
      proxy.blackhole(ms);
      return Promise.resolve();
    },
    editMission(name: string, content: string) {
      void harness.op({ op: "edit", name, content });
    },
    async withholdHello() {
      await harness.op({ op: "withhold_hello" });
    },
    async openSecondStream() {
      await harness.op({ op: "second_stream" });
    },
  };
}
