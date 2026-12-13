// The Firstmate Pi Pocket drop-in (pi-pocket/firstmate.ts) inside a real Pi Pocket app, driven by
// tests/fm-pi-pocket-dropin.test.sh. That wrapper copies this file and the drop-in into a directory whose
// node_modules links to the Pi Pocket checkout's, and passes:
//   FM_PI_POCKET_CHECKOUT  the Pi Pocket checkout whose test/helpers.ts opens apps on temporary data directories
//   FM_PI_POCKET_BIN       a copy of Firstmate's bin/ that every fixture home starts from
//   FM_PI_POCKET_DROPIN    the drop-in file under test
//   FM_PI_POCKET_RUNNER_OWNER  the helper from the same checkout, run in fixture homes
// Run with `--child <dataDir> <home>`, the file is instead the server that experiment (b) kills mid-delivery.
import assert from "node:assert/strict";
import childProcess, { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import {
    appendFileSync,
    chmodSync,
    copyFileSync,
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    rmdirSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { after, mock, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { LiveDoc } from "@earendil-works/pi-durable";

const checkout = process.env.FM_PI_POCKET_CHECKOUT!;
const bin = process.env.FM_PI_POCKET_BIN!;
const dropIn = process.env.FM_PI_POCKET_DROPIN!;
/** This checkout can present an extension's own inputs. The running app the captain uses cannot, yet. */
const presents = existsSync(join(checkout, "src/server/entry-presentation.ts"));
const helpers = await import(join(checkout, "test", "helpers.ts"));
const { context, fakeTab, lastText, newSession, openApp, owner, recordCost, root, say, scriptedModel, until, work } = helpers;

type App = Awaited<ReturnType<typeof openApp>>;

const WAKE = "FIRSTMATE WATCHER WAKE: ";
const BRANCH_WAKE = "FIRSTMATE SUPERVISION WAKE: ";
const RUNNER_WAKE = "FIRSTMATE RUNNER WAKE: ";
const PROCESSING = "supervision processing request";
const AUTO_REPORT_BODY = "RAW_LINKED_REPORT_MUST_NOT_REACH_THE_MODEL";
let rawReportBodies = 0;
const LONG = 30_000;
const SUPERVISOR_TOOLS = ["fm_watch_arm_pocket", "fm_branch_report", "fm_branch_outcomes", "fm_branch_processed", "fm_posture_pocket"];

// ---------------------------------------------------------------------------------------------------------------
// Fixtures

const STUBS: Record<string, string> = {
    // Session start takes the real lock as the marked conversation; its digest is a stub.
    "fm-session-start.sh": `#!/usr/bin/env bash
"$(dirname "$0")/fm-lock.sh" >/dev/null 2>&1 || { echo "STUB SESSION START: lock refused"; exit 0; }
echo "STUB SESSION START conversation=$FM_PI_POCKET_CONVERSATION"
`,
    "fm-sessionstart-run.sh": `#!/usr/bin/env bash
echo "$2" >> "$FM_HOME/stub/starts.log"
"$(dirname "$0")/fm-lock.sh" >/dev/null 2>&1 || { echo "STUB DIGEST $2: lock refused"; exit 0; }
echo "STUB DIGEST $2 conversation=$FM_PI_POCKET_CONVERSATION"
[ ! -e "$FM_HOME/stub/digest-tail" ] || cat "$FM_HOME/stub/digest-tail"
`,
    // One arm: report a started watcher, then end with the first wake reason a test drops into stub/fire.*.
    // It leaves when its server dies, as a real arm's watcher would be orphaned and reaped.
    "fm-watch-arm.sh": `#!/usr/bin/env bash
stub="$FM_HOME/stub"
if [ "\${1:-}" = --handling-delivered ]; then echo "$2 $4" >> "$stub/handled.log"; exit 0; fi
server=$PPID
printf '%s %s\\n' "$$" "\${FM_WATCH_PREDECESSOR_ARM_PID:-none}" >> "$stub/arms.log"
trap 'exit 143' TERM
echo "watcher: started pid=$$ (beacon fresh)"
if [ -e "$stub/fail-always" ]; then echo "watcher: FAILED - stub arm broke after reporting ready"; exit 0; fi
while kill -0 "$server" 2>/dev/null; do
  for fire in "$stub"/fire.*; do
    [ -e "$fire" ] || continue
    if mv "$fire" "$stub/taken.$$" 2>/dev/null; then cat "$stub/taken.$$"; exit 0; fi
  done
  sleep 0.1
done
exit 1
`,
    "fm-afk-launch.sh": `#!/usr/bin/env bash
echo "terminal launcher was called: $*" >> "$FM_HOME/stub/afk-launch.log"
exit 61
`,
    "fm-turnend-guard.sh": `#!/usr/bin/env bash
cat >/dev/null
echo x >> "$FM_HOME/stub/guards.log"
if [ "$(cat "$FM_HOME/stub/guard-code" 2>/dev/null)" = 2 ]; then echo "STUB GUARD: call the repair tool" >&2; exit 2; fi
exit 0
`,
};

let homes = 0;

/**
 * A Firstmate primary home: a plain Git repository (not a linked worktree, so Firstmate's scripts see a primary
 * checkout) with AGENTS.md, a copy of bin/ with stubs, and state/.
 */
async function home({ runner = false } = {}): Promise<string> {
    homes += 1;
    const home = join(root, `fm-home-${homes}`);
    await new Promise<void>((resolve, reject) => {
        const git = spawn("git", ["init", "-q", home], { stdio: "ignore" });
        git.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`git init exited ${String(code)}`))));
    });
    cpSync(bin, join(home, "bin"), { recursive: true });
    // The branch's prompt and wake dispatch read these tracked files beside bin/, as in a real home.
    cpSync(join(bin, "..", ".agents", "skills"), join(home, ".agents", "skills"), { recursive: true });
    cpSync(join(bin, "..", ".pi", "extensions", "lib"), join(home, ".pi", "extensions", "lib"), { recursive: true });
    for (const [name, body] of Object.entries(STUBS)) {
        writeFileSync(join(home, "bin", name), body);
        chmodSync(join(home, "bin", name), 0o755);
    }
    writeFileSync(join(home, "AGENTS.md"), "# Firstmate fixture\n");
    mkdirSync(join(home, "state"));
    mkdirSync(join(home, "stub"));
    if (runner) {
        for (const name of ["fm-session-start.sh", "fm-bootstrap.sh"]) copyFileSync(join(bin, name), join(home, "bin", name));
        const helper = process.env.FM_PI_POCKET_RUNNER_OWNER!;
        mkdirSync(join(home, "pi-pocket"));
        if (existsSync(helper)) copyFileSync(helper, join(home, "pi-pocket", "runner-owner.sh"));
        const monitor = process.env.FM_PI_POCKET_RUNNER_MONITOR!;
        if (existsSync(monitor)) copyFileSync(monitor, join(home, "pi-pocket", "runner-monitor.sh"));
        const posture = join(bin, "..", "pi-pocket", "runner-posture-lib.sh");
        if (existsSync(posture)) copyFileSync(posture, join(home, "pi-pocket", "runner-posture-lib.sh"));
        mkdirSync(join(home, "config"));
        mkdirSync(join(home, "data"));
        writeFileSync(join(home, "config", "backlog-backend"), "manual\n");
        writeFileSync(join(home, "data", "captain.md"), "RUNNER HOME ONLY\n");
        writeFileSync(join(home, "state", ".wake-queue"), "fixture wake must stay unread\n");
        for (const name of ["fm-startup-network.sh", "fm-branch-outcome.sh", "fm-herdr-stale-lock.sh", "fm-contributions.sh"]) {
            const forbidden = join(home, "bin", name);
            writeFileSync(forbidden, "#!/usr/bin/env bash\nprintf '%s\\n' \"$0\" >> \"$FM_HOME/stub/unexpected\"\nexit 91\n", { mode: 0o755 });
        }
    }

    return home;
}

function fixtureSkill(home: string, name: string): void {
    const dir = join(home, ".pi", "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Exercise the prompt in the fixture home.\n---\nFixture skill.\n`);
}

function lines(path: string): string[] {
    return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((line) => line !== "") : [];
}

let fires = 0;

/** Hand the live stub arm a wake reason, whole: it only sees renamed files. */
function fire(home: string, reason: string): void {
    fires += 1;
    const staged = join(home, "stub", `.staged-${fires}`);
    writeFileSync(staged, `${reason}\n`);
    renameSync(staged, join(home, "stub", `fire.${fires}`));
}

/** The text of every user-role message the model sees in the session. */
async function userTexts(app: App, id: unknown): Promise<string[]> {
    const view = await (await app.harness.conversation(id, context))!.context(context);

    return view.messages
        .filter((message: { role: string }) => message.role === "user")
        .map((message: { role: string; content: unknown }) => lastText({ messages: [message] }).text);
}

const count = (texts: string[], needle: string) => texts.filter((text) => text.includes(needle)).length;

type StoredEntry = { kind: string; summary?: string; text: string };

function entryText(model: { role: string; content: unknown }[] | undefined): string {
    const message = model?.find((item) => item.role === "user");

    return message === undefined ? "" : lastText({ messages: [message] }).text;
}

function entrySummary(data: unknown): string | undefined {
    if (typeof data !== "object" || data === null || !("summary" in data)) return undefined;
    const summary = (data as { summary?: unknown }).summary;

    return typeof summary === "string" ? summary : undefined;
}

/** Stored transcript entries, not only the text the model sees. */
async function storedEntries(app: App, id: unknown): Promise<StoredEntry[]> {
    const page = await app.harness.commit(
        async (tx: {
            scanEntries: (query: object, limit: number) => Promise<{ items: { kind: string; data?: unknown; model?: { role: string; content: unknown }[] }[] }>;
        }) => tx.scanEntries({ conversationId: id }, 200),
        context,
    );

    return page.items.map((entry) => ({ kind: entry.kind, summary: entrySummary(entry.data), text: entryText(entry.model) }));
}

const entryFor = (entries: StoredEntry[], needle: string) => entries.find((entry) => entry.text.includes(needle));

/** A main-conversation submit is a presented operational entry only when this Pi Pocket can show one. */
function assertOperational(entry: StoredEntry | undefined, summary: string, what: string): void {
    assert.ok(entry !== undefined, what);
    if (presents) {
        assert.equal(entry.kind, "x.firstmate.operational", what);
        assert.equal(entry.summary, summary, what);
    } else {
        assert.equal(entry.kind, "pi.user", `${what} stays an ordinary message without the presentation API`);
    }
}

/** A queued wake row for a task the branch may take: its metadata names a project, as a dispatched task's does. */
function queueTaskWake(home: string, task: string): string {
    const state = join(home, "state");
    const seq = Number(existsSync(join(state, ".wake-queue.seq")) ? readFileSync(join(state, ".wake-queue.seq"), "utf8") : "0") + 1;
    writeFileSync(join(state, `${task}.meta`), `project=fixture\nwindow=${task}-window\n`);
    writeFileSync(join(state, `${task}.status`), "working: started\ndone: finished\n");
    writeFileSync(join(state, ".wake-queue"), `${String(Math.floor(Date.now() / 1000))}\t${String(seq)}\tsignal\t${task}.status\tdone: finished\n`, { flag: "a" });
    writeFileSync(join(state, ".wake-queue.seq"), `${String(seq)}\n`);

    return `signal: ${task}.status`;
}

type BranchRecord = { main: number; branch: number; address?: string; start: number; starting?: boolean };

function branchRecord(home: string): BranchRecord | undefined {
    const path = join(home, "state", ".pocket-branch");

    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as BranchRecord) : undefined;
}

/** The supervision sessions Pi Pocket lists, each linked under the session that started it. */
function supervisionSessions(app: App): { id: number; title?: string; cwd?: string; linkedFrom?: { id: number } }[] {
    return app.sessions().filter((session: { title?: string }) => session.title === "Firstmate supervision");
}

async function branchStarted(app: App, fmHome: string): Promise<number> {
    await until(() => {
        const record = branchRecord(fmHome);
        return record !== undefined && record.starting !== true && record.branch > 0;
    }, "the supervision session", LONG);
    const branch = branchRecord(fmHome)!.branch;
    await (await app.harness.conversation(branch, context))!.waitForIdle(context);

    return branch;
}

function outcomeRows(home: string): { seq: number; task: string; verdict: string; summary: string }[] {
    return lines(join(home, "state", "branch-outcomes.jsonl")).map((line) => JSON.parse(line));
}

/** Tool result texts the model saw, as echoed back by the route. */
async function toolSaid(app: App, id: unknown): Promise<string[]> {
    const view = await (await app.harness.conversation(id, context))!.context(context);

    return view.messages
        .filter((message: { role: string }) => message.role === "toolResult")
        .map((message: { role: string; content: unknown }) => lastText({ messages: [message] }).text);
}

// The model: user words name a tool call; tool results and everything else get a short answer.
const call = (name: string, args: Record<string, unknown>) =>
    fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

/** Every system prompt the model was sent, its sections joined: Pi Durable sends them as system messages. */
const systemPrompts: string[] = [];
let failNextRunnerWake = false;
let drainRunnerReportWake = false;
const route = (request: unknown) => {
    const sections = (request as { messages: { role: string; sections?: Record<string, string> }[] }).messages
        .filter((message) => message.role === "system")
        .flatMap((message) => Object.values(message.sections ?? {}));
    systemPrompts.push(sections.join("\n"));
    // A fresh conversation's digest follows the captain's opening input; the route answers that input.
    const all = (request as { messages: { role: string; content: unknown }[] }).messages;
    const postured = sections.some((text) => /^(?:QUIET POSTURE|AUTOMATIC INPUT WHILE AWAY):/.test(text));
    if (postured && all.some((message) => message.role === "user" && JSON.stringify(message.content).includes(AUTO_REPORT_BODY))) rawReportBodies += 1;
    // A linked-session report can land beside the human input in the same real app run. It is not that input.
    const tail = all.findLastIndex((message) => {
        if (message.role === "system") return false;
        if (message.role !== "user") return true;
        const text = lastText({ messages: [message] }).text;

        return !text.startsWith("\u2063FIRSTMATE_OP: v1 session-start: ") && (text.includes("runner report fixture status") ||
            !/^(?:\[from: [^\]\n]+\]\s*)?\[via linked session(?:\s|\])/.test(text));
    });
    // A new linked session can have no input except its linked-message carrier.
    const { role, text } = tail < 0 ? { role: "user", text: "" } : lastText({ messages: all.slice(0, tail + 1) });
    // A branch turn that reports and then hangs past its deadline.
    const whole = (request as { messages: { role: string; content: unknown }[] }).messages;
    if (role === "toolResult" && text.startsWith("recorded seq") && whole.some((message) => JSON.stringify(message.content).includes("task-report-stall"))) {
        return call("bash", { command: "sleep 60" });
    }
    if (role === "toolResult" && text.startsWith("recorded seq") && whole.some((message) => JSON.stringify(message.content).includes("task-report-concurrent"))) {
        return call("read", { path: "state/.pocket-branch-turn" });
    }
    const branchWake = all.findLast((message) => message.role === "user" && lastText({ messages: [message] }).text.includes(BRANCH_WAKE));
    const branchInput = branchWake === undefined ? "" : lastText({ messages: [branchWake] }).text;
    const workerBranch = /^FIRSTMATE SUPERVISION WAKE: signal: runner-worker\.(status|turn-ended)$/m.test(branchInput);
    const lateRowBranch = /^FIRSTMATE SUPERVISION WAKE: signal: task-late-row\.(status|turn-ended)$/m.test(branchInput);
    if (role === "toolResult" && workerBranch && text.includes("only a worker named in its active grant")) {
        return call("fm_runner", { action: "worker", operation: "send", task: "runner-worker", args: ["Steered from the granted runner turn."] });
    }
    if (role === "toolResult" && workerBranch && !text.startsWith("Runner worker operation refused")) {
        const caller = all.slice(0, tail).findLast((message) => message.role === "assistant");
        if (JSON.stringify(caller?.content)?.includes("Steered from the granted runner turn.")) return call("fm_runner", { action: "drain" });
    }
    if (role === "toolResult" && (lateRowBranch || workerBranch || branchInput.includes("RUNNER BRANCH HANDLING FIXTURE"))) {
        const receipt = /^RUNNER_RECEIPT: (\S+)$/m.exec(text)?.[1];
        if (receipt !== undefined) return call("fm_branch_report", lateRowBranch ? { task: "task-late-row", verdict: "routine", summary: "Handled the granted row." } :
            workerBranch ? { task: "runner-worker", verdict: "routine", summary: "Handled the runner worker update." } :
            { task: "task-report", verdict: "captain", summary: "Runner work requires a decision." });
        if (text.startsWith("Recorded runner outcome")) {
            const prior = whole.map((message) => JSON.stringify(message.content)).join("\n");
            const token = [...prior.matchAll(/RUNNER_RECEIPT: ([0-9a-f-]{36})/g)].at(-1)?.[1];
            return call("fm_runner", { action: "ack", receipt: token });
        }
    }
    if (role === "toolResult" && drainRunnerReportWake && text.includes("runner-report-pending.turn-ended")) {
        const receipt = runnerReceipt(text);
        if (receipt !== undefined) return call("fm_runner", { action: "ack", receipt });
    }
    if (role === "toolResult") return fauxAssistantMessage([fauxText("noted the tool result")]);
    if (text.startsWith("/afk")) return call("fm_posture_pocket", { mode: "away", words: text.slice(4).trim() });
    if (text === "/quiet") return call("fm_posture_pocket", { mode: "quiet" });
    if (text.includes("FIRSTMATE RETURN BRIEF") && !text.includes(PROCESSING)) return fauxAssistantMessage([fauxText(text)]);
    if (text.startsWith("run fixture command:\n")) {
        return call("bash", { command: `${text.slice("run fixture command:\n".length)}\nrc=$?\nprintf '\\nfixture-exit=%s\\n' "$rc"` });
    }
    if (text.startsWith("runner fixture tool: ")) return call("fm_runner", JSON.parse(text.slice("runner fixture tool: ".length)));
    if (text.includes("[via linked session ") && text.includes("runner report fixture status")) return call("fm_runner", { action: "status" });
    if (text.startsWith("runner ordinary tool: ")) {
        const { name, args } = JSON.parse(text.slice("runner ordinary tool: ".length));
        return call(name, args);
    }
    if (text.startsWith(RUNNER_WAKE) && drainRunnerReportWake) return call("fm_runner", { action: "drain" });
    if (text.startsWith(RUNNER_WAKE) && failNextRunnerWake) {
        failNextRunnerWake = false;
        return fauxAssistantMessage([], { stopReason: "error", errorMessage: "fixture runner wake turn failed" });
    }
    if (text.endsWith("list the offered tools")) {
        return fauxAssistantMessage([fauxText(`offered tools: ${getCurrentTools(all as never).map((tool) => tool.name).join(", ")}`)]);
    }
    const forced = /force supervisor tool (fm_[a-z_]+)$/.exec(text);
    if (forced) {
        const args = forced[1] === "fm_branch_report" ? { task: "task-w", verdict: "routine", summary: "worker reporting" } : forced[1] === "fm_branch_processed" ? { through: 1 } : forced[1] === "fm_posture_pocket" ? { mode: "away" } : {};
        return call(forced[1]!, args);
    }
    if (text.endsWith("list the sandbox tools")) {
        return call("codemode", { code: `text("sandbox tools: " + JSON.stringify({ listed: ALL_TOOLS.map(({ name, description }) => ({ name, description })), bindings: Object.keys(tools) }));` });
    }
    if (text.endsWith("process outcomes from a script")) {
        return call("codemode", { code: `return await tools.fm_branch_processed({ through: 1 });` });
    }
    if (text.endsWith("start firstmate")) return call("bash", { command: "bin/fm-session-start.sh" });
    if (text.endsWith("go elsewhere")) return call("bash", { command: "cd /tmp && ls" });
    if (text.endsWith("background the watcher")) return call("bash", { command: "bin/fm-watch-arm.sh --restart &" });
    // subagent is offered from the start; Pi Pocket offers schedule and watch_pr only after a tool search.
    if (text.endsWith("ask a subagent")) return call("subagent", { action: "status" });
    if (text.endsWith("read from a script")) {
        return call("codemode", { code: `try { return "read: " + (await tools.bash({ command: "echo script-ran" })); } catch (error) { return "failed: " + error.message; }` });
    }
    if (text.endsWith("schedule from a script")) {
        return call("codemode", { code: `try { return "ran: " + (await tools.schedule({ action: "list" })); } catch (error) { return "failed: " + error.message; }` });
    }
    if (text.endsWith("show the marker")) {
        return call("bash", { command: `printf 'marker=%s server=%s' "\${FM_PI_POCKET_CONVERSATION:-none}" "\${FM_PI_POCKET_SERVER_PID:-none}"` });
    }
    if (text.endsWith("repair the watcher")) return call("fm_watch_arm_pocket", {});
    if (text.endsWith("compress the context")) return call("compress", { content: "fold the consumed range" });
    if (text.endsWith("start a subagent")) return call("subagent", { action: "spawn", name: "helper", message: "look around" });
    if (text.endsWith("run a script")) return call("codemode", { code: `return await tools.read({ path: "AGENTS.md" });` });
    if (text.endsWith("show the actor")) {
        return call("bash", {
            command: `printf 'marker=%s actor=%s holder=%s primary=%s ' "$FM_PI_POCKET_CONVERSATION" "$FM_SUPERVISION_ACTOR" "$FM_LEASE_HOLDER_PID" "$FM_SUPERVISION_PRIMARY_HARNESS"; (FM_SUPERVISION_ACTOR=main) 2>/dev/null && echo reassign=allowed || echo reassign=refused`,
        });
    }
    if (text.endsWith("what happened in the fleet")) return call("fm_branch_outcomes", {});
    // A Pocket worker: its task environment, and a run long enough for a restart to cut.
    if (text.endsWith("show the task env")) {
        return call("bash", { command: `printf 'task=%s inbox=%s home=%s marker=%s server=%s token=%s' "$FM_TASK_ID" "$FM_TASK_INBOX" "\${FM_HOME:-none}" "\${FM_PI_POCKET_CONVERSATION:-none}" "\${FM_PI_POCKET_SERVER_PID:-none}" "\${FM_PI_POCKET_BRIDGE_TOKEN:-none}"` });
    }
    if (text.endsWith("work for a long time") || (text.includes("Firstmate instruction waiting:") && text.includes("'runner-worker.inbox'"))) {
        return call("bash", { command: "sleep 20" });
    }
    if (text.endsWith("show the bridge token")) return call("bash", { command: `printf 'token=%s' "\${FM_PI_POCKET_BRIDGE_TOKEN:-none}"` });
    if (text.endsWith("check the worker bridge")) return call("bash", { command: `node bin/fm-pi-pocket-bridge.mjs status --state "$FM_HOME/state"` });
    if (text.endsWith("report from main")) return call("fm_branch_report", { task: "task-a", verdict: "routine", summary: "main reporting" });
    // The supervision session: a wake for a task it reports on, and one it leaves without an outcome.
    if (text === branchInput && workerBranch) {
        if (text.includes(`${BRANCH_WAKE}signal: runner-worker.status`) && text.includes("RUNNER BRANCH WORKER GO")) {
            return call("fm_runner", { action: "worker", operation: "send", task: "not-in-the-grant", args: ["Do not deliver."] });
        }
        return call("fm_runner", { action: "drain" });
    }
    if (text === branchInput && lateRowBranch) return call("fm_runner", { action: "drain" });
    if (text.includes(`${BRANCH_WAKE}signal: task-report.status`) && text.includes("RUNNER BRANCH HANDLING FIXTURE")) return call("fm_runner", { action: "drain" });
    if (text.includes(`${BRANCH_WAKE}signal: task-report-concurrent.status`)) {
        return fauxAssistantMessage([
            fauxToolCall("fm_branch_report", { task: "task-report-concurrent", verdict: "routine", summary: "First report." }),
            fauxToolCall("fm_branch_report", { task: "task-report-concurrent", verdict: "routine", summary: "Second report." }),
        ], { stopReason: "toolUse" });
    }
    if (text.includes("FIRSTMATE SUPERVISION WAKE: signal: task-routine.status")) {
        return call("fm_branch_report", { task: "task-routine", verdict: "routine", summary: "Routine work continued." });
    }
    if (text.includes("FIRSTMATE SUPERVISION WAKE: check: away-decision")) {
        return call("fm_branch_report", { task: "fleet", verdict: "captain", summary: "A design decision waits for your return." });
    }
    const reported = /FIRSTMATE SUPERVISION WAKE: signal: (task-report[a-z0-9-]*)\.status/.exec(text);
    if (reported) {
        return call("fm_branch_report", { task: reported[1]!, verdict: "captain", summary: `${reported[1]!} needs the captain's merge call`, wake: `signal: ${reported[1]!}.status` });
    }
    if (text.includes("FIRSTMATE SUPERVISION WAKE: signal: task-off-scope.status")) {
        return call("fm_branch_report", { task: "some-other-task", verdict: "routine", summary: "off scope" });
    }
    if (text.includes("supervision processing request")) {
        const through = /through=([0-9]+)/.exec(text);
        if (through) return call("fm_branch_processed", { through: Number(through[1]) });
    }

    return fauxAssistantMessage([fauxText("noted")]);
};

type FixtureReplacement = { from: number; to: number; by: string };
type FixtureAdoption = { from: number; workers: { session: number }[]; replayOnly?: boolean };
type FixtureReceipt = { session: number; address: string }[] | null;
type HandoffFixture = {
    replace: Set<(event: FixtureReplacement) => unknown>;
    adopt(to: number, request: FixtureAdoption, key: string): Promise<FixtureReceipt>;
    probeAdoption?: () => Promise<FixtureReceipt>;
    aroundAdoption?: (next: () => Promise<FixtureReceipt>, to: number, request: FixtureAdoption, key: string) => Promise<FixtureReceipt>;
};
const fakeHandoffs = new Map<string, HandoffFixture>();
(globalThis as Record<symbol, unknown>)[Symbol.for("firstmate.tests.handoffs")] = fakeHandoffs;

async function open(dataDir: string, enable: boolean, fakeHandoff = false): Promise<App> {
    const extensions = join(dataDir, "extensions");
    mkdirSync(extensions, { recursive: true });
    if (fakeHandoff) {
        // Supply the new host surface while still running real generation, tasks and bridge operations.
        mkdirSync(join(extensions, "fixture"), { recursive: true });
        copyFileSync(dropIn, join(extensions, "fixture", "firstmate.ts"));
        writeFileSync(join(extensions, "firstmate.ts"), `/** @pocketExtraPaths */
import create, { pocketApi, remoteSessions } from "./fixture/firstmate.ts";
export { pocketApi, remoteSessions };
export default function (host, web) {
    const fixture = globalThis[Symbol.for("firstmate.tests.handoffs")].get(host.dataDir);
    const linked = host.linkedSessions;
    const real = typeof linked?.adopt === "function";
    return create({ ...host,
        on(name, listener) {
            if (real || name !== "session.replaced") return host.on(name, listener);
            fixture.replace.add(listener);
            return () => fixture.replace.delete(listener);
        },
        linkedSessions: { ...linked, adopt(to, request, key) {
            if (request.replayOnly === true && request.workers === undefined) {
                return fixture.probeAdoption?.() ?? (real ? linked.adopt(to, request, key) : null);
            }
            const call = () => real ? linked.adopt(to, request, key) : fixture.adopt(to, request, key);
            return fixture.aroundAdoption === undefined ? call() : fixture.aroundAdoption(call, to, request, key);
        } },
    }, web);
}
`);
    } else copyFileSync(dropIn, join(extensions, "firstmate.ts"));
    copyFileSync(join(dirname(dropIn), "firstmate.js"), join(extensions, "firstmate.js"));
    const app = await openApp(scriptedModel(route), dataDir);
    // Newer Pocket defers subagent until tool search; offer it so the scripted calls still exercise our guard.
    if (typeof helpers.offerSubagents === "function") helpers.offerSubagents(app);
    if (enable) await app.setExtensionEnabled(owner(app), "firstmate.ts", true);

    return app;
}

/** The session's newest task record of this kind, live or ended. */
async function lastTask(app: App, id: unknown, kind: string) {
    return app.harness.commit(async (tx: { scanTasks: (query: object, limit: number) => Promise<{ items: any[] }> }) => {
        const page = await tx.scanTasks({ conversationId: id, kind, order: "descending" }, 1);

        return page.items[0];
    }, context);
}

const watchTask = (app: App, id: unknown) => lastTask(app, id, "x.firstmate.watch");
const bridgeTask = (app: App, id: unknown) => lastTask(app, id, "x.firstmate.pocket-bridge");
const monitorTask = (app: App, id: unknown) => lastTask(app, id, "x.firstmate.runner-monitor");
const clientKey = (key: string) => key.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);

// ---------------------------------------------------------------------------------------------------------------
// Pocket workers: Firstmate's side of the worker bridge is bin/fm-pi-pocket-bridge.mjs, run as a command of main

type Called = { code: number; out: string; err: string };

/** The bridge secret main's marked bash commands carry, read once from one of them (see "show the bridge token"). */
let bridgeToken = "";

async function readBridgeToken(app: App, main: unknown): Promise<void> {
    await say(app, main as never, "show the bridge token");
    const said = (await toolSaid(app, main)).findLast((text) => text.includes("token="))!;
    bridgeToken = /token=(\S+)/.exec(said)![1]!;
}

/** One bridge call, as a command of main's session: a child of this server carrying main's Pi Pocket identity. */
function bridgeCall(fmHome: string, main: unknown, args: string[], token = bridgeToken): Promise<Called> {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [join(fmHome, "bin", "fm-pi-pocket-bridge.mjs"), ...args, "--state", join(fmHome, "state")], {
            env: { ...process.env, FM_PI_POCKET_CONVERSATION: String(main), FM_PI_POCKET_SERVER_PID: String(process.pid), FM_PI_POCKET_BRIDGE_TOKEN: token },
            stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString()));
        child.stderr!.on("data", (chunk: Buffer) => (err += chunk.toString()));
        child.on("close", (code) => resolve({ code: code ?? -1, out, err }));
    });
}

async function bridgeUp(fmHome: string, main: unknown): Promise<void> {
    await until(() => {
        const beat = readJsonFile(join(fmHome, "state", "pocket-bridge", "heartbeat.json"));
        return beat?.server === String(process.pid) && beat?.conversation === String(main);
    }, "the worker bridge", LONG);
}

function readJsonFile(path: string): any {
    try {
        return JSON.parse(readFileSync(path, "utf8"));
    } catch {
        return undefined;
    }
}

const workerRecord = (fmHome: string, task: string) => readJsonFile(join(fmHome, "state", "pocket-bridge", "workers", `${task}.json`));

/** Arm the task's busy contract, as fm-spawn does before a Pocket worker starts. */
function armBusy(fmHome: string, task: string): void {
    execFileSync(join(fmHome, "bin", "fm-busy-event.sh"), ["arm", join(fmHome, "state"), task, "--state", "idle", "--source", "fm-spawn", "--event", "pocket-start"], { stdio: "ignore" });
}

/** The busy record's seq, state, and event. */
function busyRecord(fmHome: string, task: string): { seq: number; state: string; event: string } | undefined {
    const path = join(fmHome, "state", `${task}.busy-state`);
    if (!existsSync(path)) return undefined;
    const text = readFileSync(path, "utf8");
    const field = (name: string) => new RegExp(`(?:^| )${name}=(\\S+)`).exec(text)?.[1] ?? "";

    return { seq: Number(field("seq")), state: field("state"), event: field("event") };
}

async function spawnWorker(fmHome: string, main: unknown, task: string, cwd: string, extra: string[] = []): Promise<number> {
    const prompt = join(cwd, "..", `${task}.prompt`);
    const env = join(cwd, "..", `${task}.env`);
    writeFileSync(prompt, "You are a task worker launched by Firstmate (fixture channel statement).");
    writeFileSync(env, JSON.stringify({ FM_TASK_ID: task, FM_TASK_INBOX: `/fixture/${task}.inbox`, FM_PI_POCKET_CONVERSATION: "forged" }));
    const started = await bridgeCall(fmHome, main, ["spawn", "--task", task, "--cwd", cwd, "--prompt-file", prompt, "--env-file", env, ...extra]);
    assert.equal(started.code, 0, started.err);

    return Number(JSON.parse(started.out).session);
}

function worktree(name: string): string {
    const dir = join(root, `${name}-${String(Date.now())}`, "wt");
    mkdirSync(dir, { recursive: true });

    return dir;
}

const settle = (ms = 400) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------------------------
// Experiment (b)'s server: bind, hold one wake back, report, and wait to be killed.

if (process.argv.includes("--branch-child")) {
    // The restart experiment's first server: supervise, start the branch, and wait to be killed.
    const [dataDir, fmHome] = process.argv.slice(process.argv.indexOf("--branch-child") + 1) as [string, string];
    const app = await open(dataDir, true);
    const id = await newSession(app, fmHome);
    await say(app, id, "start firstmate");
    const branch = await branchStarted(app, fmHome);
    if (process.env.FM_POCKET_TEST_POSTURE) {
        await say(app, id, process.env.FM_POCKET_TEST_POSTURE === "quiet" ? "/quiet" : "/afk Keep working within the existing authority.");
        assert.ok(existsSync(join(fmHome, "state", ".afk-contract")), "the child entered its posture");
    }
    process.stdout.write(`branch ${String(id)} ${String(branch)}\n`);
    await new Promise(() => {});
}

if (process.argv.includes("--stall-child")) {
    // A server whose branch deadline is short (the parent sets it): a turn that reported, then ran past it.
    const [dataDir, fmHome] = process.argv.slice(process.argv.indexOf("--stall-child") + 1) as [string, string];
    const app = await open(dataDir, true);
    const id = await newSession(app, fmHome);
    await say(app, id, "start firstmate");
    await branchStarted(app, fmHome);
    await until(() => lines(join(fmHome, "stub", "arms.log")).length === 1, "the first arm", LONG);
    const reason = queueTaskWake(fmHome, "task-report-stall");
    fire(fmHome, reason);
    await until(async () => count(await userTexts(app, id), `${WAKE}${reason}`) === 1, "the late wake back on main", LONG);
    const wake = (await userTexts(app, id)).find((text) => text.includes(`${WAKE}${reason}`))!;
    assert.match(wake, /did not handle this wake \(its turn ran past its deadline\)/);
    assert.equal(outcomeRows(fmHome).length, 1, "the outcome recorded before the deadline stays in the store");
    assert.equal(existsSync(join(fmHome, "state", ".pocket-branch-mirror")), false, "a late turn does not advance the mirror");
    assert.equal(existsSync(join(fmHome, "state", ".branch-eligible-rows")), false, "the grant is released for main's drain");
    process.stdout.write("stall ok\n");
    await app.close();
    process.exit(0);
}

if (process.argv.includes("--worker-child")) {
    // The worker restart experiment's first server: start a worker, put it in a long tool call, and wait to be killed.
    const [dataDir, fmHome, wt] = process.argv.slice(process.argv.indexOf("--worker-child") + 1) as [string, string, string];
    const app = await open(dataDir, true);
    await app.setSubagentModels(owner(app), ["faux/faux-1"]);
    const id = await newSession(app, fmHome);
    await say(app, id, "start firstmate");
    await bridgeUp(fmHome, id);
    await readBridgeToken(app, id);
    armBusy(fmHome, "task-cut");
    const session = await spawnWorker(fmHome, id, "task-cut", wt);
    const sent = await bridgeCall(fmHome, id, ["send", "--session", String(session), "--text", "work for a long time"]);
    assert.equal(sent.code, 0, sent.err);
    await until(() => workerRecord(fmHome, "task-cut")?.busy === true, "the worker's long run", LONG);
    process.stdout.write(`worker ${String(id)} ${String(session)}\n`);
    await new Promise(() => {});
}

if (process.argv.includes("--child")) {
    const [dataDir, fmHome] = process.argv.slice(process.argv.indexOf("--child") + 1) as [string, string];
    const app = await open(dataDir, true);
    const id = await newSession(app, fmHome);
    await say(app, id, "start firstmate");
    await until(() => lines(join(fmHome, "stub", "arms.log")).length === 1, "the first arm", LONG);
    await recordCost(app, id, 2);
    await app.spend.setSessionBudget(owner(app), id, 1);
    fire(fmHome, "signal: crash wake");
    await until(async () => {
        const task = await watchTask(app, id);
        return task?.state.checkpoint?.pending?.length === 1 && lines(join(fmHome, "stub", "arms.log")).length >= 2;
    }, "the held-back wake", LONG);
    process.stdout.write(`held ${String(id)}\n`);
    await new Promise(() => {});
}

// ---------------------------------------------------------------------------------------------------------------
// Tests

const apps: App[] = [];

after(async () => {
    for (const app of apps) await app.close().catch(() => {});
});

async function started(dataDir = join(root, `data-${homes + 1}`)) {
    const fmHome = await home();
    const app = await open(dataDir, true);
    apps.push(app);
    const id = await newSession(app, fmHome);

    return { app, id, fmHome };
}

test("a session start binds the lock to the session, starts the watcher, and delivers each wake once", async () => {
    const { app, id, fmHome } = await started();

    await say(app, id, "start firstmate");
    assert.equal(readFileSync(join(fmHome, "state", ".lock"), "utf8").split("\n")[0], String(process.pid));
    assert.equal(readFileSync(join(fmHome, "state", ".lock-session"), "utf8").split("\n")[0], `pi-pocket:${String(id)}`);
    await until(() => lines(join(fmHome, "stub", "arms.log")).length === 1, "the first arm", LONG);

    fire(fmHome, "signal: first wake");
    await until(async () => count(await userTexts(app, id), `${WAKE}signal: first wake`) === 1, "the first wake", LONG);
    // The successor was armed, handed the predecessor, before the wake reached the model.
    const arms = lines(join(fmHome, "stub", "arms.log"));
    assert.equal(arms.length, 2);
    assert.equal(arms[1]!.split(" ")[1], arms[0]!.split(" ")[0]);
    const wake = (await userTexts(app, id)).find((text) => text.includes(WAKE))!;
    assert.match(wake, /^\u2063FIRSTMATE_OP: v1 watcher: /);
    assert.match(wake, /Run bin\/fm-wake-drain\.sh first/);
    assertOperational(entryFor(await storedEntries(app, id), `${WAKE}signal: first wake`), "watcher", "the watcher wake");

    fire(fmHome, "check: second wake");
    await until(async () => count(await userTexts(app, id), `${WAKE}check: second wake`) === 1, "the second wake", LONG);
    assert.equal(count(await userTexts(app, id), WAKE), 2);

    // The repair tool leaves a live watcher alone.
    await say(app, id, "repair the watcher");
    assert.ok((await toolSaid(app, id)).some((text) => text.startsWith("watcher: unchanged")));
    assert.equal(lines(join(fmHome, "stub", "arms.log")).length, 3);
});

test("the server watcher and bridge resume after a transient home check failure", { timeout: 90_000 }, async (t) => {
    const dataDir = join(root, "home-probe-restart");
    const { app, id, fmHome } = await started(dataDir);
    await say(app, id, "start firstmate");
    const arms = join(fmHome, "stub", "arms.log");
    const beat = join(fmHome, "state", "pocket-bridge", "heartbeat.json");
    const tasks = (app: App) => Promise.all([watchTask(app, id), bridgeTask(app, id)]);
    await until(() => lines(arms).length === 1, "the first arm", LONG);
    await bridgeUp(fmHome, id);
    fire(fmHome, "signal: before the unavailable check");
    await until(async () => {
        const checkpoint = (await watchTask(app, id))?.state.checkpoint;
        return checkpoint?.seq === 1 && checkpoint.pending === undefined;
    }, "a non-initial watcher checkpoint", LONG);
    const before = await tasks(app);
    await app.close();
    const lastBeat = readJsonFile(beat).at;
    const oldArms = lines(arms);
    const marker = join(fmHome, "bin", "fm-session-start.sh");

    // Only the fixture's home marker fails. Reopen the same app data without making a new request or repairing a task.
    let failures = 0;
    const lstat = fs.lstat;
    const failProbe = t.mock.method(fs, "lstat", async (...args: Parameters<typeof lstat>) => {
        if (args[0] === marker) {
            failures += 1;
            throw Object.assign(new Error("temporary home I/O error"), { code: "EIO" });
        }
        return lstat(...args);
    });
    syncBuiltinESMExports();
    let restarted: App;
    try {
        restarted = await open(dataDir, false);
        apps.push(restarted);
        await until(async () => failures >= 2 && (await tasks(restarted)).every((task) =>
            task?.state.status === "sleeping" || task?.state.status === "terminal"
        ), "both durable tasks to handle the probe failure", LONG);
        const waiting = await tasks(restarted);
        assert.deepEqual(waiting.map((task) => task.state.status), ["sleeping", "sleeping"]);
        assert.deepEqual(waiting.map((task) => task.state.checkpoint), before.map((task) => task.state.checkpoint));
        assert.deepEqual(lines(arms), oldArms, "no new watcher arm while the home is unavailable");
        assert.equal(readJsonFile(beat).at, lastBeat, "no bridge heartbeat while the home is unavailable");
    } finally {
        failProbe.mock.restore();
        syncBuiltinESMExports();
    }

    await until(() => lines(arms).length > oldArms.length && readJsonFile(beat)?.at > lastBeat, "watcher and bridge to resume", LONG);
    const resumed = await tasks(restarted);
    assert.deepEqual(resumed.map((task) => task.id), before.map((task) => task.id));
    assert.deepEqual(resumed.map((task) => task.state.status), ["running", "running"]);
    fire(fmHome, "signal: after the unavailable check");
    await until(async () => count(await userTexts(restarted, id), `${WAKE}signal: after the unavailable check`) === 1, "a wake after recovery", LONG);
});

test("a fresh conversation's first request runs the session start and gives the model the whole digest, once", async () => {
    const { app, id, fmHome } = await started();
    const elsewhere = await newSession(app, work);
    // A digest well past Pi Pocket's 50 KiB bash output cap, which kept only a model-run digest's tail.
    const big = "x".repeat(120 * 1024);
    writeFileSync(join(fmHome, "stub", "digest-tail"), `${big}\nDIGEST END\n`);

    await say(app, id, "hello");
    await say(app, elsewhere, "hello");
    assert.deepEqual(lines(join(fmHome, "stub", "starts.log")), ["startup"], "one session start, by the drop-in");
    assert.equal(readFileSync(join(fmHome, "state", ".lock-session"), "utf8").split("\n")[0], `pi-pocket:${String(id)}`);
    const texts = await userTexts(app, id);
    assert.equal(texts[0], "hello", "the captain's input stays first");
    const digest = texts.find((text) => text.includes("STUB DIGEST startup"));
    assert.ok(digest !== undefined, texts.join("\n---\n"));
    assert.match(digest, /^\u2063FIRSTMATE_OP: v1 session-start: /);
    assert.ok(digest.includes(big) && digest.includes("DIGEST END"), "the whole digest, not its tail");
    const digestEntry = entryFor(await storedEntries(app, id), "STUB DIGEST startup");
    assert.equal(digestEntry?.kind, "x.firstmate.session-start");
    assert.equal(digestEntry?.summary, "session-start");
    assert.equal(entryFor(await storedEntries(app, id), "hello")?.kind, "pi.user", "a person's own message stays theirs");
    // The session start that bound the lock also started the watcher.
    await until(() => lines(join(fmHome, "stub", "arms.log")).length === 1, "the first arm", LONG);

    // Later requests and turns see the placed digest and run nothing again.
    await say(app, id, "show the marker");
    assert.equal(lines(join(fmHome, "stub", "starts.log")).length, 1);
    assert.equal(count(await userTexts(app, id), "STUB DIGEST startup"), 1);
    assert.equal(count(await userTexts(app, elsewhere), "STUB DIGEST"), 0, "no digest outside a Firstmate home");
    // The prompt states the shell model and no longer asks the model to run the session start.
    const prompt = systemPrompts.findLast((text) => text.includes("Firstmate Pi Pocket drop-in is active"))!;
    assert.ok(prompt.includes("Every bash call starts a new shell in this conversation's working directory; a cd never carries over to the next call."));
    assert.ok(!prompt.includes("run `bin/fm-session-start.sh` once"), prompt);
});

test("bash carries the Pi Pocket marker only in a Firstmate home", async () => {
    const { app, id } = await started();
    const elsewhere = await newSession(app, work);

    await say(app, id, "show the marker");
    await say(app, elsewhere, "show the marker");
    assert.ok((await toolSaid(app, id)).some((text) => text.includes(`marker=${String(id)} server=${String(process.pid)}`)));
    assert.ok((await toolSaid(app, elsewhere)).some((text) => text.includes("marker=none server=none")));
});

test("seatbelts block a persistent cd, a backgrounded watcher, and Pi Pocket's delegation tools only in a Firstmate home", async () => {
    const { app, id } = await started();
    const elsewhere = await newSession(app, work);

    await say(app, id, "go elsewhere");
    await say(app, id, "background the watcher");
    await say(app, id, "ask a subagent");
    const said = await toolSaid(app, id);
    assert.ok(said.some((text) => text.includes("Tool call blocked: [persistent-cd]")), said.join("\n"));
    assert.ok(said.some((text) => text.includes("Tool call blocked: [watcher-background]")), said.join("\n"));
    assert.ok(said.some((text) => text.includes("Tool call blocked: [subagent-dispatch]") && text.includes("bin/fm-spawn.sh")), said.join("\n"));

    await say(app, elsewhere, "go elsewhere");
    await say(app, elsewhere, "ask a subagent");
    const free = await toolSaid(app, elsewhere);
    assert.ok(free.every((text) => !text.includes("Tool call blocked")), free.join("\n"));
});

test("a codemode script's tool calls pass the same seatbelts: allowed ones run, delegation stays blocked", async () => {
    const { app, id } = await started();

    await say(app, id, "read from a script");
    await say(app, id, "schedule from a script");
    const said = await toolSaid(app, id);
    assert.ok(said.some((text) => text.includes("script-ran")), said.join("\n"));
    assert.ok(said.every((text) => !text.includes("is not a function")), said.join("\n"));
    assert.ok(said.some((text) => text.includes("failed: Tool call blocked: [subagent-dispatch]")), said.join("\n"));
});

test("wakes wait while the session is held back by a spend limit, the watcher keeps cycling, and each wake arrives once", async () => {
    const { app, id, fmHome } = await started();

    await say(app, id, "start firstmate");
    await until(() => lines(join(fmHome, "stub", "arms.log")).length === 1, "the first arm", LONG);
    await recordCost(app, id, 2);
    await app.spend.setSessionBudget(owner(app), id, 1);
    assert.notEqual(app.spend.heldBack(id), undefined);

    fire(fmHome, "signal: held wake");
    await until(async () => (await watchTask(app, id))?.state.checkpoint?.pending !== undefined, "the pending wake", LONG);
    await until(() => lines(join(fmHome, "stub", "arms.log")).length === 2, "the successor arm", LONG);
    // A second wake while the first still waits: the successor's close is read and a third arm starts anyway.
    fire(fmHome, "check: second held wake");
    await until(() => lines(join(fmHome, "stub", "arms.log")).length === 3, "the arm after the second held wake", LONG);
    await until(async () => (await watchTask(app, id))?.state.checkpoint?.pending?.length === 2, "two pending wakes", LONG);
    const arms = lines(join(fmHome, "stub", "arms.log"));
    assert.equal(arms[2]!.split(" ")[1], arms[1]!.split(" ")[0], "the third arm succeeds the second");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(count(await userTexts(app, id), WAKE), 0, "no wake while held back");

    await app.spend.setSessionBudget(owner(app), id, null);
    await until(async () => count(await userTexts(app, id), `${WAKE}check: second held wake`) === 1, "the released wakes", LONG);
    const texts = await userTexts(app, id);
    assert.equal(count(texts, `${WAKE}signal: held wake`), 1);
    assert.equal(count(texts, WAKE), 2);
    assert.ok(
        texts.findIndex((text) => text.includes(`${WAKE}signal: held wake`)) < texts.findIndex((text) => text.includes(`${WAKE}check: second held wake`)),
        "the wakes arrive in the order they were read",
    );
    await until(async () => (await watchTask(app, id))?.state.checkpoint?.pending === undefined, "an empty queue", LONG);
    assert.equal(lines(join(fmHome, "stub", "arms.log")).length, 3, "delivery started no extra arm");
});

for (const afterClose of [false, true]) {
    test(`a delivery error ${afterClose ? "after" : "before"} the arm closes retains and retries the wake with its original request id`, { timeout: 60_000 }, async (t) => {
        const { app, id, fmHome } = await started();
        await say(app, id, "start firstmate");
        await until(() => lines(join(fmHome, "stub", "arms.log")).length === 1, "the first arm", LONG);
        // Inject at Durable's admission seam: invocation-bound task handles do not use the public handle prototype.
        const { Submissions } = await import(join(checkout, "node_modules/@earendil-works/pi-durable/dist/harness/submissions.js"));
        const original = Submissions.prototype.submit;
        const attempts: string[] = [];
        t.after(() => {
            if (attempts.length === 1) fire(fmHome, "heartbeat: release the failed test's arm");
        });
        t.mock.method(Submissions.prototype, "submit", async function (target: unknown, draft: any, ctx: any) {
            if (target === id && typeof draft.content === "string" && draft.content.includes(`${WAKE}signal: delivery-error`)) {
                attempts.push(draft.requestId);
                if (attempts.length === 1) {
                    if (afterClose) {
                        fire(fmHome, "check: concurrent close");
                        await settle(400);
                    }
                    throw new Error("fixture delivery failed");
                }
            }
            return original.call(this, target, draft, ctx);
        });
        fire(fmHome, "signal: delivery-error");
        await until(async () => count(await userTexts(app, id), `${WAKE}signal: delivery-error`) === 1, "the retried delivery", LONG);
        assert.equal(attempts.length, 2, "one failure and one successful retry");
        assert.equal(attempts[0], attempts[1], "the retry has the same durable submission identity");
        if (afterClose) await until(async () => count(await userTexts(app, id), `${WAKE}check: concurrent close`) === 1, "the second wake", LONG);
        await until(async () => (await watchTask(app, id))?.state.checkpoint?.pending === undefined, "the queue to empty after delivery", LONG);
    });
}

test("a resumed branch turn with an unpublished grant goes to main without prompting the branch", { timeout: 60_000 }, async () => {
    const { app, id, fmHome } = await workerMain();
    const branch = await branchStarted(app, fmHome);
    await recordCost(app, id, 2);
    await app.spend.setSessionBudget(owner(app), id, 1);
    fire(fmHome, queueTaskWake(fmHome, "task-resumed"));
    await until(async () => (await watchTask(app, id))?.state.checkpoint?.pending?.length === 1, "the held wake", LONG);
    const pending = (await watchTask(app, id)).state.checkpoint.pending[0];
    const prompt = "RESUMED TURN WITHOUT A GRANT MUST NOT RUN";
    writeFileSync(join(fmHome, "state", ".pocket-branch-turn"), JSON.stringify({
        wake: pending.requestId, branch, request: "fixture-resumed", rows: ["999999"], tasks: ["task-resumed"],
        unscoped: false, prompt, mirror: { main: Number(id), entry: 0 }, started: Date.now(), reports: [],
    }));
    await app.spend.setSessionBudget(owner(app), id, null);
    await until(async () => count(await userTexts(app, id), `${WAKE}signal: task-resumed.status`) === 1, "the wake on main", LONG);
    assert.equal(count(await userTexts(app, branch), prompt), 0, "no branch prompt without a grant");
    assert.equal(existsSync(join(fmHome, "state", ".pocket-branch-turn")), false);
    assert.equal(existsSync(join(fmHome, "state", ".branch-eligible-rows")), false);
});

test("parallel reports in one branch turn retain both outcome sequences", { timeout: 60_000 }, async () => {
    const { app, id, fmHome } = await workerMain();
    const branch = await branchStarted(app, fmHome);
    fire(fmHome, queueTaskWake(fmHome, "task-report-concurrent"));
    await until(async () => (await toolSaid(app, branch)).some((text) => text.includes('"reports":')), "the branch's turn readback", LONG);
    const readback = (await toolSaid(app, branch)).findLast((text) => text.includes('"reports":'))!;
    const reports = /"reports":(\[[^\]]*\])/.exec(readback)!;
    assert.deepEqual(JSON.parse(reports[1]!).sort((a: number, b: number) => a - b), outcomeRows(fmHome).map((row) => row.seq), "every stored outcome belongs to the handled turn");
    assert.equal(outcomeRows(fmHome).length, 2);
});

test("an arm that keeps reporting ready and then failing still exhausts the retry limit and ends visibly", async () => {
    const { app, id, fmHome } = await started();

    await say(app, id, "start firstmate");
    await until(() => lines(join(fmHome, "stub", "arms.log")).length === 1, "the first arm", LONG);
    writeFileSync(join(fmHome, "stub", "fail-always"), "");
    fire(fmHome, "signal: last good wake");
    await until(async () => (await watchTask(app, id))?.state.status === "terminal", "the watcher task to give up", 4 * LONG);
    // The failure is a follow-up: it reaches the session once the wake's turn answers.
    await until(async () => count(await userTexts(app, id), "could not restore watcher continuity") > 0, "the failure", LONG);
    const texts = await userTexts(app, id);
    assert.equal(count(texts, `${WAKE}signal: last good wake`), 1);
    assert.equal(count(texts, "could not restore watcher continuity after 5 retries"), 1, texts.join("\n---\n"));
    const failure = entryFor(await storedEntries(app, id), "could not restore watcher continuity");
    if (presents) {
        assert.equal(failure?.kind, "x.firstmate.operational");
        assert.equal(failure?.summary, "watcher: FAILED - stub arm broke after reporting ready");
    } else {
        assert.equal(failure?.kind, "pi.user");
    }
    // The arm that read the good wake, then the first failing one and its five retries.
    assert.equal(lines(join(fmHome, "stub", "arms.log")).length, 7);
});

test("the turn-end guard continues a turn that would end blind exactly once", async () => {
    const { app, id, fmHome } = await started();

    // The branch's startup report is its own run; finish it before testing one guarded human turn.
    await say(app, id, "start firstmate");
    await branchStarted(app, fmHome);
    await until(async () => (await userTexts(app, id)).some((text) => text.startsWith("[via linked session")), "the branch startup report", LONG);
    await idle(app, id);
    writeFileSync(join(fmHome, "stub", "guard-code"), "2");
    await say(app, id, "hello");
    await until(async () => (await userTexts(app, id)).some((text) => text.includes("STUB GUARD")), "the guard continuation", LONG);
    await (await app.harness.conversation(id, context))!.waitForIdle(context);
    const texts = await userTexts(app, id);
    assert.equal(count(texts, "TURN WOULD END BLIND"), 1, texts.join("\n---\n"));
    assert.match(texts.find((text) => text.includes("STUB GUARD"))!, /^\u2063FIRSTMATE_OP: v1 turn-end-guard: /);
    assert.equal(entryFor(await storedEntries(app, id), "STUB GUARD")?.kind, "pi.user", "the turn-end guard is presented by its prefix, not a new stored kind");
});

test("experiment (b): a server killed while a wake waits redelivers the digest and the wake exactly once after restart", async () => {
    const fmHome = await home();
    const dataDir = mkdtempSync(join(root, "crash-"));
    const child = spawn(process.execPath, [process.argv[1]!, "--child", dataDir, fmHome], {
        env: { ...process.env, TMPDIR: mkdtempSync(join(tmpdir(), "fm-child-")) },
        stdio: ["ignore", "pipe", "inherit"],
    });
    const id = await new Promise<string>((resolve, reject) => {
        let out = "";
        child.stdout!.on("data", (chunk: Buffer) => {
            out += chunk.toString();
            const held = /^held (\S+)$/m.exec(out);
            if (held) resolve(held[1]!);
        });
        child.on("close", (code) => reject(new Error(`the child server ended first (${String(code)}): ${out}`)));
    });
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("close", resolve));
    assert.deepEqual(lines(join(fmHome, "stub", "starts.log")), ["startup"], "only the first request's session start");

    const app = await open(dataDir, false);
    apps.push(app);
    await until(() => lines(join(fmHome, "stub", "starts.log")).length === 2, "the restart's session start", LONG);
    await app.spend.setSessionBudget(owner(app), id, null);
    await until(async () => count(await userTexts(app, id), `${WAKE}signal: crash wake`) === 1, "the redelivered wake", LONG);
    const texts = await userTexts(app, id);
    assert.equal(count(texts, "STUB DIGEST startup"), 2, "the first request's digest and one restart digest");
    assert.equal(count(texts, WAKE), 1, "one wake");
    const digests = (await storedEntries(app, id)).filter((entry) => entry.text.includes("STUB DIGEST startup"));
    assert.ok(digests.some((entry) => entry.kind === "x.firstmate.session-start" && entry.summary === "session-start"));
    assertOperational(
        digests.find((entry) => entry.kind !== "x.firstmate.session-start"),
        "session-start",
        "the restart digest",
    );
    assert.equal(readFileSync(join(fmHome, "state", ".lock"), "utf8").split("\n")[0], String(process.pid));

    // A duplicate submission of the wake's request id, through the durable handle, is the same submission.
    const task = await watchTask(app, id);
    assert.notEqual(task, undefined, "the watcher task");
    assert.notEqual(task.state.status, "terminal", `the watcher task still runs: ${JSON.stringify(task.state)}`);
    const requestId = `p:${owner(app).id}:${clientKey(`fm-wake-${String(task.id)}-1`)}`;
    const existing = await app.harness.commit((tx: { submissionByRequest: (c: unknown, r: string) => Promise<unknown> }) => tx.submissionByRequest(id, requestId), context);
    assert.notEqual(existing, undefined, `a submission for ${requestId}`);
    const conversation = (await app.harness.conversation(id, context))!;
    await conversation.submit({ type: "input", content: "duplicate", requestId }, context);
    await conversation.waitForIdle(context);
    assert.equal(count(await userTexts(app, id), "duplicate"), 0);
    assert.equal(count(await userTexts(app, id), WAKE), 1);
});

// ---------------------------------------------------------------------------------------------------------------
// The supervision branch

test("the supervision session starts once as a visible linked session, takes a task wake, and its captain outcome reaches main through the store", async () => {
    const { app, id, fmHome } = await started();
    const skill = "server-home-prompt-fixture";
    fixtureSkill(fmHome, skill);
    const from = systemPrompts.length;

    await say(app, id, "start firstmate");
    const branch = await branchStarted(app, fmHome);
    await until(() => lines(join(fmHome, "stub", "arms.log")).length === 1, "the first arm", LONG);
    // One linked session, in the home, titled for the captain, listed under main.
    const listed = supervisionSessions(app);
    assert.equal(listed.length, 1, JSON.stringify(app.sessions()));
    assert.equal(listed[0]!.id, branch);
    assert.equal(listed[0]!.cwd, fmHome);
    assert.equal(listed[0]!.linkedFrom?.id, Number(id));

    // Only main sees the home's supervisor contract and skill list.
    const prompts = systemPrompts.slice(from);
    const branchPrompts = prompts.filter((prompt) => prompt.includes("You are the SUPERVISION BRANCH of firstmate"));
    assert.ok(branchPrompts.length > 0, "the linked session receives the branch prompt");
    assert.ok(branchPrompts.every((prompt) => !prompt.includes("# Firstmate fixture") && !prompt.includes("<skills>")), "the branch omits both sections");
    const mainPrompt = prompts.find((prompt) => prompt.includes("The Firstmate Pi Pocket drop-in is active in this session"));
    assert.ok(mainPrompt?.includes("# Firstmate fixture"), "server main receives its AGENTS.md");
    assert.ok(mainPrompt.includes("<skills>") && mainPrompt.includes(skill), "server main receives its skills");

    fire(fmHome, queueTaskWake(fmHome, "task-report"));
    await until(() => outcomeRows(fmHome).length === 1, "the branch's outcome", LONG);
    const [row] = outcomeRows(fmHome);
    assert.equal(row!.task, "task-report");
    assert.equal(row!.verdict, "captain");
    // The wake ran in the supervision session, never in main, with main's dialog mirrored at its head.
    const branchTexts = await userTexts(app, branch);
    assert.equal(count(branchTexts, `${BRANCH_WAKE}signal: task-report.status`), 1, branchTexts.join("\n---\n"));
    const branchWake = branchTexts.find((text) => text.includes(BRANCH_WAKE))!;
    assert.match(branchWake, /^MAIN DIALOG MIRROR \(read-only context/);
    assert.ok(branchWake.includes("[captain] start firstmate"), branchWake);
    assert.ok(!branchWake.includes("STUB DIGEST") && !branchWake.includes("FIRSTMATE_OP"), "Firstmate's own inputs are not dialog");
    assert.ok(branchWake.includes("finish with fm_branch_report"));
    // Main gets the processing request, processes it once, and the store records it processed.
    await until(async () => count(await userTexts(app, id), PROCESSING) === 1, "the processing request", LONG);
    await until(() => existsSync(join(fmHome, "state", ".branch-outcomes-processed")) && readFileSync(join(fmHome, "state", ".branch-outcomes-processed"), "utf8").trim() === String(row!.seq), "the acknowledgement", LONG);
    const mainTexts = await userTexts(app, id);
    assert.equal(count(mainTexts, `${WAKE}signal: task-report.status`), 0, "the handled wake never reached main");
    assert.ok(mainTexts.find((text) => text.includes(PROCESSING))!.includes(`task-report: task-report needs the captain's merge call`));
    assertOperational(entryFor(await storedEntries(app, id), PROCESSING), "branch-outcome", "the processing request");
    assert.equal(entryFor(await storedEntries(app, branch), BRANCH_WAKE)?.kind, "pi.user", "the supervision session's wake stays an ordinary message");
    await until(async () => (await toolSaid(app, id)).some((text) => text.startsWith(`processed through seq ${String(row!.seq)}`)), "the acknowledgement's result", LONG);
    // Main reads the store through fm_branch_outcomes, and the branch's grant and turn are gone.
    await say(app, id, "what happened in the fleet");
    assert.ok((await toolSaid(app, id)).some((text) => text.includes("task-report needs the captain's merge call")));
    assert.equal(existsSync(join(fmHome, "state", ".pocket-branch-turn")), false);
    assert.equal(existsSync(join(fmHome, "state", ".branch-eligible-rows")), false);

    // A wake the branch may not take (no task row queued) still goes to main, and no second session starts.
    fire(fmHome, "check: a merged PR");
    await until(async () => count(await userTexts(app, id), `${WAKE}check: a merged PR`) === 1, "the main-owned wake", LONG);
    assert.equal(supervisionSessions(app).length, 1);
    // Main may not report, and the branch may not use main's tools.
    await say(app, id, "report from main");
    assert.ok((await toolSaid(app, id)).some((text) => text.includes("[supervision-branch] only the Firstmate supervision session records outcomes")));
    await say(app, branch, "repair the watcher");
    assert.ok((await toolSaid(app, branch)).some((text) => text.includes("[supervision-branch] the Firstmate supervision session uses only read, bash, fm_branch_report, and the context tools compress, decompress, search_context, acp_status, acp_cache; fm_watch_arm_pocket belongs to the main Firstmate session.")));
    // Context tools manage only this session's context, so the branch may use them; spawn and steer tools stay blocked.
    await say(app, branch, "compress the context");
    const branchSaid = await toolSaid(app, branch);
    assert.ok(branchSaid.some((text) => text.includes("Tool compress is not available") && !text.includes("[supervision-branch]")), branchSaid.join("\n"));
    await say(app, branch, "start a subagent");
    await say(app, branch, "run a script"); // codemode would reach main's tools from a script, so the branch must not have it
    const blocked = await toolSaid(app, branch);
    assert.ok(blocked.some((text) => text.includes("[supervision-branch]") && text.includes("subagent belongs to the main Firstmate session")), blocked.join("\n"));
    assert.ok(blocked.some((text) => text.includes("[supervision-branch]") && text.includes("codemode belongs to the main Firstmate session")), blocked.join("\n"));
    // The branch's bash runs as the branch actor under main's Pi Pocket identity, with the actor read-only.
    await say(app, branch, "show the actor");
    assert.ok(
        (await toolSaid(app, branch)).some((text) => text.includes(`marker=${String(id)} actor=branch holder=${String(process.pid)} primary=pi-pocket reassign=refused`)),
        (await toolSaid(app, branch)).join("\n"),
    );
    // A branch never gets a second one, and main's next cycles keep the same one.
    assert.equal(supervisionSessions(app).length, 1);
    assert.equal(branchRecord(fmHome)!.branch, branch);
});

test("a branch turn that records nothing, or reports outside its wake, hands the wake to main", async () => {
    const { app, id, fmHome } = await started();

    await say(app, id, "start firstmate");
    await branchStarted(app, fmHome);
    await until(() => lines(join(fmHome, "stub", "arms.log")).length === 1, "the first arm", LONG);

    const reason = queueTaskWake(fmHome, "task-off-scope");
    fire(fmHome, reason);
    await until(async () => count(await userTexts(app, id), `${WAKE}${reason}`) === 1, "the wake back on main", LONG);
    const branch = branchRecord(fmHome)!.branch;
    assert.ok((await toolSaid(app, branch)).some((text) => text.includes("report refused: the wake being handled") && text.includes("not some-other-task")));
    assert.match((await userTexts(app, id)).find((text) => text.includes(`${WAKE}${reason}`))!, /did not handle this wake \(its turn ended without recording an outcome\)/);
    assert.equal(outcomeRows(fmHome).length, 0);
    assert.equal(existsSync(join(fmHome, "state", ".branch-eligible-rows")), false, "the grant is released for main's drain");
});

test("Pocket away mode parks main, keeps automatic inputs away, and a real human return gets the return brief", { timeout: 90_000 }, async () => {
    const { app, id, fmHome } = await started();
    await say(app, id, "start firstmate");
    const branch = await branchStarted(app, fmHome);
    await say(app, id, "/afk Keep routine work moving.");
    const record = join(fmHome, "state", ".afk-contract");
    assert.ok(existsSync(record), (await toolSaid(app, id)).join("\n"));
    const entered = readFileSync(record, "utf8");
    assert.equal(lines(join(fmHome, "state", ".afk"))[0], "away");
    assert.equal(existsSync(join(fmHome, "state", ".afk-daemon-terminal")), false);

    fire(fmHome, queueTaskWake(fmHome, "task-routine"));
    await until(() => outcomeRows(fmHome).length === 1, "the routine away outcome", LONG);
    await until(() => !existsSync(join(fmHome, "state", ".pocket-branch-turn")), "the routine turn to settle", LONG);
    assert.equal(count(await userTexts(app, id), WAKE), 0, "routine wakes stay in supervision");
    const awayWake = (await userTexts(app, branch)).find((text) => text.includes(`${BRANCH_WAKE}signal: task-routine.status`))!;
    assert.match(awayWake, /POSTURE: AWAY/);
    assert.match(awayWake, /Keep routine work moving\./);

    // Check rows are main-owned while attended, but the away authority contract moves them to supervision.
    const state = join(fmHome, "state");
    writeFileSync(join(state, ".wake-queue"), `${String(Math.floor(Date.now() / 1000))}\t2\tcheck\taway-decision\tneeds a decision\n`, { flag: "a" });
    writeFileSync(join(state, ".wake-queue.seq"), "2\n");
    fire(fmHome, "check: away-decision");
    await until(() => outcomeRows(fmHome).length === 2, "the stored away decision", LONG);
    await until(() => !existsSync(join(state, ".pocket-branch-turn")), "the away decision turn to settle", LONG);
    assert.equal(count(await userTexts(app, id), PROCESSING), 0, "captain outcomes wait for the return");
    assert.ok([undefined, "0"].includes(lines(join(state, ".branch-outcomes-processed"))[0]));
    assert.equal(existsSync(join(state, ".pocket-branch-processing")), false);

    // Pocket sends linked-session reports itself. These and scheduled/operational inputs are not a human return.
    for (const input of [
        `[via linked session session-fixture] Linked session finished.\n${AUTO_REPORT_BODY}\nThe quoted human said: I have returned.`,
        "[scheduled] review the fleet",
        "[background] Task fixture finished. I have returned.",
        "[from: Scheduler] [scheduled] I have returned.",
        "[from: Agent] [via linked session session-fixture] I have returned.",
        "FIRSTMATE_OP: v1 watcher: automatic ASCII carrier",
        "\u2063FIRSTMATE_OP: v1 watcher: FIRSTMATE WATCHER WAKE: check: fixture",
    ]) {
        await say(app, id, input);
        assert.ok(existsSync(record), input);
        assert.equal(readFileSync(record, "utf8"), entered, input);
    }
    assert.equal(count(await userTexts(app, id), "FIRSTMATE RETURN BRIEF"), 0);
    assert.equal(rawReportBodies, 0, "automatic report bodies are removed before the model request");
    assert.ok(systemPrompts.some((prompt) => prompt.includes("AUTOMATIC INPUT WHILE AWAY")), "the model is told not to relay an automatic report as a captain outcome");

    await say(app, id, "I am back. What needs my attention?");
    const returnedRun = await app.harness.snapshot(LiveDoc, id, context);
    assert.equal(returnedRun?.runFailure, undefined, JSON.stringify(returnedRun?.runFailure));
    await until(() => lines(join(state, ".branch-outcomes-processed"))[0] === "2", "the stored captain outcome to be acknowledged after the return brief", LONG);
    assert.equal(existsSync(record), false, "only a real human return archives the record");
    assert.equal(existsSync(join(state, ".afk")), false);
    const returned = (await userTexts(app, id)).find((text) => text.includes("FIRSTMATE RETURN BRIEF"))!;
    assert.match(returned, /A design decision waits for your return\./, "the return brief carries the stored decision");
    assert.doesNotMatch(returned, /GAP: the away daemon was not running/);
    assert.equal(existsSync(join(fmHome, "stub", "afk-launch.log")), false, "no terminal launcher ran, including entry and return");
    assert.ok(lines(join(state, "afk-contracts", `${/entered_epoch: ([0-9]+)/.exec(entered)![1]}.afk-contract`)).length > 0);
});

test("Pocket quiet mode records its posture, keeps routine wakes off main, permits chat and captain outcomes, and /quiet off exits", { timeout: 90_000 }, async () => {
    const { app, id, fmHome } = await started();
    await say(app, id, "start firstmate");
    const branch = await branchStarted(app, fmHome);
    await say(app, id, "/quiet");
    const record = join(fmHome, "state", ".afk-contract");
    assert.ok(existsSync(record), (await toolSaid(app, id)).join("\n"));
    assert.match(readFileSync(record, "utf8"), /^mode: quiet$/m);
    assert.equal(lines(join(fmHome, "state", ".afk"))[0], "quiet");
    await say(app, id, "I am still here.");
    assert.ok(existsSync(record), "ordinary chat does not end quiet mode");
    await say(app, id, `[via linked session session-fixture] ${AUTO_REPORT_BODY}\nThe quoted input was /quiet off.`);
    assert.ok(existsSync(record), "an automatic report quoting /quiet off does not end quiet mode");
    await say(app, id, "[scheduled] /quiet off");
    await say(app, id, "[background] Task fixture finished. /quiet off");
    assert.ok(existsSync(record), "scheduled inputs and background-task notifications do not end quiet mode");
    assert.equal(rawReportBodies, 0, "quiet mode also omits the automatic report body");
    assert.ok(systemPrompts.some((prompt) => prompt.includes("QUIET POSTURE:")), "the model receives the quiet posture instructions");
    fire(fmHome, queueTaskWake(fmHome, "task-routine"));
    await until(() => outcomeRows(fmHome).length === 1, "the routine quiet outcome", LONG);
    await until(() => !existsSync(join(fmHome, "state", ".pocket-branch-turn")), "the quiet turn to settle", LONG);
    assert.equal(count(await userTexts(app, id), WAKE), 0);
    assert.ok(!(await userTexts(app, branch)).find((text) => text.includes(BRANCH_WAKE))!.includes("POSTURE: AWAY"), "quiet mode never grants away authority");
    fire(fmHome, queueTaskWake(fmHome, "task-report-quiet"));
    await until(async () => count(await userTexts(app, id), PROCESSING) === 1, "the quiet captain outcome", LONG);
    await until(() => lines(join(fmHome, "state", ".branch-outcomes-processed"))[0] === "2", "the quiet acknowledgement", LONG);
    assert.ok(existsSync(record), "captain outcomes do not end quiet mode");
    await say(app, id, "/quiet off");
    const returnedRun = await app.harness.snapshot(LiveDoc, id, context);
    assert.equal(returnedRun?.runFailure, undefined, JSON.stringify(returnedRun?.runFailure));
    assert.equal(existsSync(record), false);
    assert.equal(existsSync(join(fmHome, "state", ".afk")), false);
    assert.ok((await userTexts(app, id)).some((text) => text.includes("FIRSTMATE RETURN BRIEF")));
    assert.equal(existsSync(join(fmHome, "stub", "afk-launch.log")), false, "quiet entry, quiet-check, and return never run the terminal launcher");
});

test("after a Pi Pocket restart the supervision session is reattached, never duplicated, and still takes wakes", async () => {
    const fmHome = await home();
    const dataDir = mkdtempSync(join(root, "branch-restart-"));
    const child = spawn(process.execPath, [process.argv[1]!, "--branch-child", dataDir, fmHome], {
        env: { ...process.env, TMPDIR: mkdtempSync(join(tmpdir(), "fm-child-")) },
        stdio: ["ignore", "pipe", "inherit"],
    });
    const [id, branch] = await new Promise<[number, number]>((resolve, reject) => {
        let out = "";
        child.stdout!.on("data", (chunk: Buffer) => {
            out += chunk.toString();
            const started = /^branch (\S+) (\S+)$/m.exec(out);
            if (started) resolve([Number(started[1]), Number(started[2])]);
        });
        child.on("close", (code) => reject(new Error(`the child server ended first (${String(code)}): ${out}`)));
    });
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("close", resolve));

    const app = await open(dataDir, false);
    apps.push(app);
    await until(() => lines(join(fmHome, "stub", "starts.log")).length === 2, "the restart's session start", LONG);
    await until(() => lines(join(fmHome, "stub", "arms.log")).length === 2, "the re-arm", LONG);
    assert.deepEqual(branchRecord(fmHome), { main: id, branch, start: 0 });
    assert.equal(supervisionSessions(app).length, 1, JSON.stringify(app.sessions()));

    fire(fmHome, queueTaskWake(fmHome, "task-report-after"));
    await until(() => outcomeRows(fmHome).length === 1, "the outcome after the restart", LONG);
    assert.equal(count(await userTexts(app, branch), `${BRANCH_WAKE}signal: task-report-after.status`), 1);
    assert.equal(count(await userTexts(app, id), `${WAKE}signal: task-report-after.status`), 0);
    assert.equal(supervisionSessions(app).length, 1);
});

for (const posture of ["away", "quiet"]) {
    test(`Pocket ${posture} posture survives a server restart without a daemon`, { timeout: 90_000 }, async (t) => {
        const fmHome = await home();
        const dataDir = mkdtempSync(join(root, `posture-${posture}-restart-`));
        const child = spawn(process.execPath, [process.argv[1]!, "--branch-child", dataDir, fmHome], {
            env: { ...process.env, TMPDIR: mkdtempSync(join(tmpdir(), "fm-child-")), FM_POCKET_TEST_POSTURE: posture },
            stdio: ["ignore", "pipe", "inherit"],
        });
        t.after(() => child.kill("SIGKILL"));
        const [id, branch] = await new Promise<[number, number]>((resolve, reject) => {
            let out = "";
            child.stdout!.on("data", (chunk: Buffer) => {
                out += chunk.toString();
                const ready = /^branch (\S+) (\S+)$/m.exec(out);
                if (ready) resolve([Number(ready[1]), Number(ready[2])]);
            });
            child.on("close", (code) => reject(new Error(`the posture server ended first (${String(code)}): ${out}`)));
        });
        const record = join(fmHome, "state", ".afk-contract");
        const entered = readFileSync(record, "utf8");
        child.kill("SIGKILL");
        await new Promise((resolve) => child.once("close", resolve));
        const app = await open(dataDir, false);
        apps.push(app);
        await until(() => lines(join(fmHome, "stub", "starts.log")).length === 2, "the posture restart's session start", LONG);
        await until(() => lines(join(fmHome, "stub", "arms.log")).length === 2, "the posture restart's arm", LONG);
        fire(fmHome, queueTaskWake(fmHome, "task-report-restart"));
        await until(() => outcomeRows(fmHome).length === 1, "the restart's posture outcome", LONG);
        await until(() => !existsSync(join(fmHome, "state", ".pocket-branch-turn")), "the restart's posture turn to settle", LONG);
        assert.equal(readFileSync(record, "utf8"), entered, "automatic restart/report inputs never archive the posture");
        assert.equal(lines(join(fmHome, "state", ".afk"))[0], posture);
        assert.equal(existsSync(join(fmHome, "state", ".afk-daemon-terminal")), false);
        assert.equal(existsSync(join(fmHome, "stub", "afk-launch.log")), false);
        assert.deepEqual(branchRecord(fmHome), { main: id, branch, start: 0 });
        assert.equal(count(await userTexts(app, id), WAKE), 0);
        if (posture === "away") {
            assert.equal(count(await userTexts(app, id), PROCESSING), 0);
            assert.match((await userTexts(app, branch)).find((text) => text.includes(BRANCH_WAKE))!, /POSTURE: AWAY/);
        } else {
            await until(async () => count(await userTexts(app, id), PROCESSING) === 1, "the restarted quiet captain outcome", LONG);
        }
        await say(app, id, posture === "quiet" ? "/quiet off" : "I have returned.");
        const returnedRun = await app.harness.snapshot(LiveDoc, id, context);
        assert.equal(returnedRun?.runFailure, undefined, JSON.stringify(returnedRun?.runFailure));
        assert.equal(existsSync(record), false);
        assert.ok((await userTexts(app, id)).some((text) => text.includes("FIRSTMATE RETURN BRIEF")));
    });
}

test("a branch turn that runs past its deadline hands its wake to main even after it recorded an outcome", async () => {
    const fmHome = await home();
    const dataDir = mkdtempSync(join(root, "branch-stall-"));
    const child = spawn(process.execPath, [process.argv[1]!, "--stall-child", dataDir, fmHome], {
        env: { ...process.env, TMPDIR: mkdtempSync(join(tmpdir(), "fm-child-")), FM_POCKET_BRANCH_TURN_TIMEOUT_MS: "3000" },
        stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => (out += chunk.toString()));
    const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
    assert.equal(code, 0, out);
    assert.match(out, /^stall ok$/m);
});

function pin(fmHome: string, name: string, value: string): void {
    mkdirSync(join(fmHome, "config"), { recursive: true });
    writeFileSync(join(fmHome, "config", name), `${value}\n`);
}

async function sessionModel(app: App, session: unknown): Promise<string | undefined> {
    return (await app.agentState(session))?.model?.modelId;
}

test("a supervision start without an allowed model is refused, and the drop-in names one from the owner's list", async () => {
    const { app, id, fmHome } = await started();
    await app.setSubagentModels(owner(app), ["faux/faux-2"]);
    // The pin is not on the list, so the first usable listed model is the one that must be named.
    pin(fmHome, "supervision-branch-model", "faux/faux-1");
    pin(fmHome, "supervision-branch-effort", "off");
    const linked = app.linkedSessions;
    const real = linked.start.bind(linked);
    const calls: { model?: string; thinking?: string }[] = [];
    linked.start = async (source: unknown, request: { model?: string; thinking?: string }, key: string) => {
        calls.push({ model: request.model, thinking: request.thinking });
        if (request.model !== "faux/faux-2") {
            throw new Error("A model is required: this session's model is not on the owner's list for subagents and linked sessions. Choose one that suits the work: faux/faux-2.");
        }
        return real(source, request, key);
    };
    // The stand-in refuses the same way Pi Pocket does when the owner's list is set and no allowed model is named.
    await assert.rejects(linked.start(id, { message: "probe", title: "probe" }, "probe-without-model"), /A model is required[^]*faux\/faux-2/);
    await say(app, id, "start firstmate");
    const branch = await branchStarted(app, fmHome);
    assert.deepEqual(calls[1], { model: "faux/faux-2", thinking: "off" }, JSON.stringify(calls));
    assert.equal(await sessionModel(app, branch), "faux-2");
    assert.equal(supervisionSessions(app).length, 1);
});

test("the supervision model pin wins when it is listed, and an effort the model does not support is left out", async () => {
    const { app, id, fmHome } = await started();
    await app.setSubagentModels(owner(app), ["faux/faux-2", "faux/faux-1"]);
    pin(fmHome, "supervision-branch-model", "faux/faux-1");
    pin(fmHome, "supervision-branch-effort", "xhigh");
    const linked = app.linkedSessions;
    const real = linked.start.bind(linked);
    const calls: { model?: string; thinking?: string }[] = [];
    linked.start = async (source: unknown, request: { model?: string; thinking?: string }, key: string) => {
        calls.push({ model: request.model, thinking: request.thinking });
        return real(source, request, key);
    };
    await say(app, id, "start firstmate");
    const branch = await branchStarted(app, fmHome);
    assert.equal(calls[0]?.model, "faux/faux-1", JSON.stringify(calls));
    assert.equal(calls[0]?.thinking, undefined, JSON.stringify(calls));
    assert.equal(await sessionModel(app, branch), "faux-1");
});

test("when no listed model can be used, wakes stay on main and the start is not attempted again", async () => {
    const { app, id, fmHome } = await started();
    await app.setSubagentModels(owner(app), ["faux/faux-2"]);
    mock.method(app.providers, "problem", async (ref: { provider: string; modelId: string }) =>
        `${ref.provider}/${ref.modelId}` === "faux/faux-2" ? "its sign-in expired" : undefined);
    const linked = app.linkedSessions;
    const real = linked.start.bind(linked);
    let starts = 0;
    linked.start = async (source: unknown, request: unknown, key: string) => {
        starts += 1;
        return real(source, request, key);
    };
    const tab = fakeTab(id, owner(app));
    app.attach(tab.client);
    await say(app, id, "start firstmate");
    await until(
        () => tab.events.some((event) => event.event === "notice" && String(event.data.message).includes("add a model to Pi Pocket's list for subagents and linked sessions")),
        "the model-list notice",
        LONG,
    );
    assert.equal(starts, 0);
    assert.equal(supervisionSessions(app).length, 0);
    await until(() => lines(join(fmHome, "stub", "arms.log")).length === 1, "the first arm", LONG);
    fire(fmHome, "signal: listed models unusable");
    await until(async () => count(await userTexts(app, id), `${WAKE}signal: listed models unusable`) === 1, "the wake on main", LONG);
    assert.equal(starts, 0);
});

test("a refused supervision start cools off instead of being retried on every wake", async () => {
    const { app, id, fmHome } = await started();
    await app.setSubagentModels(owner(app), ["faux/faux-2"]);
    const linked = app.linkedSessions;
    let starts = 0;
    linked.start = async (_source: unknown, request: { model?: string }) => {
        starts += 1;
        if (request.model !== "faux/faux-2") {
            throw new Error("A model is required: this session's model is not on the owner's list for subagents and linked sessions. Choose one that suits the work: faux/faux-2.");
        }
        throw new Error("linked session refused");
    };
    await say(app, id, "start firstmate");
    await until(() => starts === 1, "the first refused start", LONG);
    await until(() => lines(join(fmHome, "stub", "arms.log")).length >= 1, "the first arm", LONG);
    fire(fmHome, "signal: first refused");
    await until(async () => starts === 2 && count(await userTexts(app, id), `${WAKE}signal: first refused`) === 1, "the second refusal and its wake on main", LONG);
    fire(fmHome, "signal: cooled off");
    await until(async () => count(await userTexts(app, id), `${WAKE}signal: cooled off`) === 1, "the cooled-off wake on main", LONG);
    assert.equal(starts, 2);
});

test("a compaction re-emits the session start for the model", { timeout: 60_000 }, async () => {
    const { app, id, fmHome } = await started();
    app.settings.getCompactionSettings = () => ({ enabled: true, reserveTokens: 16384, keepRecentTokens: 0 }) as never;
    await say(app, id, "hello");
    const conversation = (await app.harness.conversation(id, context))!;
    assert.equal(typeof conversation.compact, "function");
    const task = await conversation.compact(undefined, context);
    await app.harness.waitForTask(task, context);
    await say(app, id, "after the compaction");
    await until(() => lines(join(fmHome, "stub", "starts.log")).includes("compact"), "the compact re-emit", LONG);
    const digest = entryFor(await storedEntries(app, id), "STUB DIGEST compact");
    assertOperational(digest, "session-start", "the compaction digest");
    assert.match(digest!.text, /^\u2063FIRSTMATE_OP: v1 session-start: /);
});

const HOME_ID_FILE = "config/pi-pocket-home-id";

function optIn(fmHome: string, homeId = crypto.randomUUID()): string {
    mkdirSync(join(fmHome, "config"), { recursive: true });
    writeFileSync(join(fmHome, HOME_ID_FILE), `${homeId}\n`, { mode: 0o600 });
    return homeId;
}

/** A loopback-only app listener; pass the runner upgrade path as in Pi Pocket's runner tests. */
async function serveFixture(app: App) {
    const { createHandler } = await import(join(checkout, "src/server/http.ts"));
    const server: Server = createServer(createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }));
    server.on("upgrade", (request, socket, head) => {
        if (!app.runners?.upgrade(request, socket, head)) socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
        base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        close: () => new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
        }),
    };
}

async function toggleCalm(app: App, id: unknown, args = "") {
    const commandId = app.webs.commands().find((command: { name?: string }) => command.name === "firstmate-calm")?.id;
    assert.equal(typeof commandId, "string");
    return app.extensionCommands.run(id, owner(app), { commandId, args, requestId: crypto.randomUUID() }) as Promise<{
        type?: string;
        level?: string;
        message?: string;
        status?: string;
    }>;
}

async function readCalm(app: App, base: string) {
    const response = await fetch(`${base}/api/x/firstmate/calm`, {
        headers: { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" },
    });
    assert.equal(response.status, 200);
    return response.json();
}

// Use the runner from this checkout, whether it lives in its own workspace or in the app's source tree.
const runnerSource = ["packages/runner/src", "src/runner"].map((path) => join(checkout, path)).find((path) =>
    existsSync(join(path, "runner.ts")) && existsSync(join(path, "secure-link.ts")));
const runnerCapable = runnerSource !== undefined;

async function runnerFixture(app: App, runnerHome: string, pathPrefix?: string) {
    assert.ok(runnerSource, "the checkout must provide the runner sources");
    const server = await serveFixture(app);
    const { linkInProcess } = await import(join(runnerSource, "secure-link.ts"));
    const link = linkInProcess((request: unknown) => app.runners.redeem(request), app.runners.makeCode("Fixture laptop", owner(app).id).code);
    const runnerData = mkdtempSync(join(root, "runner-data-"));
    const source = `
        import { Runner } from ${JSON.stringify(pathToFileURL(join(runnerSource, "runner.ts")).href)};
        const runner = new Runner({ link: JSON.parse(process.env.FIXTURE_LINK), cwd: process.cwd(), version: "test" });
        process.stdin.resume();
        process.stdin.once("end", () => void runner.stop());
        process.on("SIGTERM", () => void runner.stop());
        runner.start();
        await runner.finished;
        process.exit(0);
    `;
    let listener: typeof server | undefined = server;
    let running: { stop: () => Promise<void> } | undefined;
    const connect = async (next: App = app) => {
        listener ??= await serveFixture(next);
        const runner = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", source], {
            cwd: runnerHome,
            env: { PATH: pathPrefix === undefined ? process.env.PATH : `${pathPrefix}:${process.env.PATH ?? ""}`, HOME: runnerData, TMPDIR: runnerData, PI_POCKET_DIR: runnerData,
                FIXTURE_LINK: JSON.stringify({ server: listener.base, ...link }) },
            stdio: ["pipe", "ignore", "inherit"],
        });
        runner.stdin.on("error", () => {});
        const exited = new Promise((resolve) => runner.once("close", resolve));
        running = { stop: async () => { runner.stdin.end(); await exited; } };
        await until(() => next.runners.link(link.id).online, "the fixture runner", LONG);
    };
    const disconnect = async () => { await running?.stop(); running = undefined; };
    const close = async () => { await disconnect(); await listener?.close(); listener = undefined; };
    return { connect, disconnect, close, runnerData, link, base: server.base };
}

async function runnerToolCall(app: App, id: unknown, action: string, args = {}) {
    await say(app, id, `runner fixture tool: ${JSON.stringify({ action, ...args })}`);
    return (await toolSaid(app, id)).at(-1)!;
}

async function runnerOrdinaryTool(app: App, id: unknown, name: string, args: Record<string, unknown>) {
    await say(app, id, `runner ordinary tool: ${JSON.stringify({ name, args })}`);
    return (await toolSaid(app, id)).at(-1)!;
}

const runnerReceipt = (text: string) => /^RUNNER_RECEIPT: (\S+)$/m.exec(text)?.[1];

function enableRunnerWorkerGrants(app: App): boolean {
    if (app.linkedSessions.extraFoldersVersion !== 1 || app.linkedSessions.extraFilesVersion !== 1) return false;
    app.setExtensionExtraFolders(owner(app), "firstmate.ts", true);
    return true;
}

function loseFirstLinkedStartReply(app: App, prefix: string, t: { after: (fn: () => void) => void }) {
    const linked = app.linkedSessions;
    const keys: string[] = [];
    const loseReply = (start: typeof linked.start) => async (...args: Parameters<typeof start>) => {
        const reply = await start(...args);
        if (args[2].startsWith(prefix) && keys.push(args[2]) === 1) throw new Error("fixture lost the first linked start reply");
        return reply;
    };
    const forExtension = linked.forExtension?.bind(linked);
    const probe = forExtension === undefined ? mock.method(linked, "start", loseReply(linked.start.bind(linked))) :
        mock.method(linked, "forExtension", (...args: Parameters<typeof forExtension>) => {
            const api = forExtension(...args);
            return { ...api, start: loseReply(api.start) };
        });
    t.after(() => probe.mock.restore());
    return keys;
}

function runnerNotices(app: App, id: number, t: { after: (fn: () => void) => void }) {
    const tab = fakeTab(id, owner(app));
    app.attach(tab.client);
    t.after(() => app.detach(tab.client));
    return () => tab.events.filter((item: { event: string }) => item.event === "notice")
        .map((item: { data: { message: string } }) => item.data.message) as string[];
}

test("a runner supervision branch handles a granted runner wake without using the server home", { skip: !runnerCapable, timeout: 90_000 }, async (t) => {
    const fmHome = await home({ runner: true });
    optIn(fmHome);
    rmSync(join(fmHome, "state", ".wake-queue"));
    copyFileSync(join(bin, "fm-branch-outcome.sh"), join(fmHome, "bin", "fm-branch-outcome.sh"));
    const helper = join(bin, "..", "pi-pocket", "runner-supervision.sh");
    const trace = existsSync(helper) ? traceRunnerBranch(fmHome) : () => [];
    writeFileSync(join(fmHome, "config", "backend"), "pi-pocket\n");
    const app = await open(mkdtempSync(join(root, "runner-supervision-")), false);
    t.after(() => app.close());
    const startKeys = loseFirstLinkedStartReply(app, "firstmate-runner-supervision-", t);
    await app.setExtensionEnabled(owner(app), "firstmate.ts", true);
    const remote = await runnerFixture(app, fmHome);
    t.after(remote.close);
    await remote.connect();
    const main = (await app.commands.createSession(owner(app), { cwd: fmHome, runner: remote.link.id })).id;
    await app.setSubagentModels(owner(app), ["faux/faux-1"]);
    await app.commands.configure(main, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
    const notices = runnerNotices(app, Number(main), t);
    await say(app, main, "start the runner home: RUNNER BRANCH HANDLING FIXTURE");
    writeFileSync(join(fmHome, "state", "task-report.meta"), "project=fixture\nkind=ship\n");
    writeFileSync(join(fmHome, "state", "task-report.status"), "ready: RUNNER BRANCH ONLY\n");
    const linkedBranch = () => app.sessions().find((row: { title?: string }) => row.title === "Firstmate supervision")?.id;
    await until(() => linkedBranch() !== undefined, "the linked runner supervision branch", LONG);
    const branch = linkedBranch();
    await until(async () => (await userTexts(app, branch)).some((line) => line.includes(BRANCH_WAKE)), "the branch wake on the runner", LONG).catch(async (error) => {
        assert.fail([String(error), ...notices(), ...trace(), ...await userTexts(app, branch), ...lines(join(fmHome, "state", ".wake-queue"))].join("\n"));
    });
    await until(async () => (await toolSaid(app, main)).some((line) => line.includes("Processed runner outcomes through seq 1")), "only main acknowledges the runner outcome", LONG).catch(async (error) => {
        assert.fail([String(error), ...notices(), ...trace(), ...await toolSaid(app, branch), ...await toolSaid(app, main)].join("\n"));
    });
    assert.equal(startKeys.length, 2, "the branch start got a lost reply and a replay");
    assert.equal(startKeys[0], startKeys[1]);
    assert.equal((await app.linkedSessions.list(main)).length, 1, "replay did not start a second branch");
    assert.ok(!(await userTexts(app, main)).some((line) => line.includes(BRANCH_WAKE)), "the main session must not receive branch work");
    assert.ok(!(await userTexts(app, main)).some((line) => line.includes(RUNNER_WAKE)), "main does not receive an acknowledged branch batch");
    assert.equal(lines(join(fmHome, "state", ".wake-queue")).length, 0, "the runner queue is acknowledged");
    await say(app, branch, "runner ordinary tool: {\"name\":\"bash\",\"args\":{\"command\":\"echo unexpected\"}}");
    assert.ok((await toolSaid(app, branch)).some((line) => line.includes("does not allow bash")), "runner branch cannot execute arbitrary commands");
});

/** Trace the real helper's verdict without changing the helper's exit code or result. */
function traceRunnerBranch(home: string) {
    const helper = join(home, "pi-pocket", "runner-supervision.sh");
    const trace = join(home, "stub", "runner-branch-trace");
    copyFileSync(join(bin, "..", "pi-pocket", "runner-supervision.sh"), `${helper}.real`);
    writeFileSync(helper, String.raw`#!/usr/bin/env bash
real="$FM_HOME/pi-pocket/runner-supervision.sh.real"
case "$1" in
  branch-offer|branch-grant|branch-ack|branch-drain|branch-render|branch-record|branch-release|branch-posture|branch-posture-return) ;;
  *) exec bash "$real" "$@" ;;
esac
state="$FM_HOME/state"
cutoff=- queued=
if [ -f "$state/.lock/runner-window" ]; then
    IFS=$'\t' read -r receipt cutoff < "$state/.lock/runner-window"
fi
if [ -f "$state/.wake-queue" ]; then
    queued=$(awk -F '\t' '{ print $2 ":" $4 }' "$state/.wake-queue" | paste -sd ' ' -)
fi
if [ "$1" = branch-posture-return ]; then
    printf '%s cutoff=%s start\n' "$1" "$cutoff" >> "$FM_HOME/stub/runner-branch-trace"
fi
out=$(bash "$real" "$@")
rc=$?
verdict=
case "$1" in
  branch-offer|branch-grant|branch-ack|branch-posture)
    verdict=$(printf '%s' "$out" | tr '\n' ',') ;;
esac
if [ "$rc" -ne 0 ] && { [ "$1" = branch-offer ] || [ "$1" = branch-grant ]; }; then
    reason=$(awk -F '\t' 'NR == 1 { print $3 ": " $4 }' "$state/.wake-queue")
    verdict="refused; live scan: $(printf '%s\n' "$reason" | node "$FM_HOME/bin/fm-branch-dispatch.mjs" offer | tr '\n' ',')"
fi
printf '%s cutoff=%s queue=[%s] exit=%s verdict=[%s]\n' "$1" "$cutoff" "$queued" "$rc" "$verdict" >> "$FM_HOME/stub/runner-branch-trace"
if [ -n "$out" ]; then printf '%s\n' "$out"; fi
exit "$rc"
`);
    return () => lines(trace);
}

test("a runner routes a status wake followed by a later turn-ended row without expanding the grant", { skip: !runnerCapable, timeout: 120_000 }, async (t) => {
    const fmHome = await home({ runner: true });
    optIn(fmHome);
    const state = join(fmHome, "state");
    const queue = join(state, ".wake-queue");
    rmSync(queue);
    copyFileSync(join(bin, "fm-branch-outcome.sh"), join(fmHome, "bin", "fm-branch-outcome.sh"));
    const trace = traceRunnerBranch(fmHome);
    writeFileSync(join(fmHome, "config", "backend"), "pi-pocket\n");
    const app = await open(mkdtempSync(join(root, "runner-late-row-")), true);
    t.after(() => app.close());
    const remote = await runnerFixture(app, fmHome);
    t.after(remote.close);
    await remote.connect();
    const main = (await app.commands.createSession(owner(app), { cwd: fmHome, runner: remote.link.id })).id;
    const notices = runnerNotices(app, Number(main), t);
    await app.setSubagentModels(owner(app), ["faux/faux-1"]);
    await app.commands.configure(main, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
    const start = app.linkedSessions.start.bind(app.linkedSessions);
    let branch: Awaited<ReturnType<typeof start>>["session"] | undefined;
    const advance = mock.method(app.linkedSessions, "start", async (...args: Parameters<typeof start>) => {
        const started = await start(...args);
        if (branch === undefined && args[1].title === "Firstmate supervision") {
            // Let the neutral first turn finish, so the monitor proceeds straight to grant instead of re-offering.
            await until(async () => (await app.linkedSessions.list(main)).some((row) => row.address === started.address && row.busy === false), "the new branch to become idle", LONG);
            // Publish after the first offer, before grant. The monitor cannot widen this receipt to include the append.
            const env = { PATH: process.env.PATH, HOME: remote.runnerData, FM_HOME: fmHome, FM_STATE_OVERRIDE: state };
            execFileSync("bash", ["-c", '. "$FM_HOME/bin/fm-wake-lib.sh"; fm_wake_append signal task-late-row.turn-ended "signal: task-late-row.turn-ended"'], { cwd: fmHome, env, timeout: 5000 });
            branch = started.session;
        }
        return started;
    });
    t.after(() => advance.mock.restore());
    let passed = false;
    try {
        await say(app, main, "start the runner home for the late-row test");
        writeFileSync(join(state, "task-late-row.meta"), "project=fixture\nkind=ship\n");
        writeFileSync(join(state, "task-late-row.status"), "ready: First runner status row\n");
        // Each receipt crosses the runner for grant, render, drain, report, and acknowledgement.
        await until(() => trace().filter((line) => /^branch-ack .*exit=0/.test(line)).length >= 2, "two separate runner wake acknowledgements", 2 * LONG);
        assert.notEqual(branch, undefined);
        assert.ok(trace().some((line) => /^branch-offer cutoff=1 queue=\[1:task-late-row.status\] exit=0/.test(line)), "the first offer sees only the status row");
        assert.ok(trace().some((line) => /^branch-grant cutoff=1 queue=\[1:task-late-row.status 2:task-late-row.turn-ended\] exit=0/.test(line)), "the late row is queued while grant still uses the first cutoff");
        assert.ok(trace().some((line) => /^branch-grant cutoff=2 queue=\[2:task-late-row.turn-ended\] exit=0/.test(line)), "only the first row was acknowledged with the first grant");
        assert.deepEqual((await userTexts(app, branch)).flatMap((text) => text.split("\n").filter((line) => line.startsWith(BRANCH_WAKE))), [
            `${BRANCH_WAKE}signal: task-late-row.status`, `${BRANCH_WAKE}signal: task-late-row.turn-ended`,
        ]);
        assert.deepEqual(lines(queue), []);
        assert.ok(!(await userTexts(app, main)).some((text) => text.startsWith(RUNNER_WAKE)), "both valid windows reached the branch");
        passed = true;
    } finally {
        const fallback = (await userTexts(app, main)).filter((text) => text.startsWith(RUNNER_WAKE));
        t.diagnostic([...trace(), `main fallback deliveries: ${fallback.length}`, ...fallback, ...notices(),
            ...(passed || branch === undefined ? [] : await toolSaid(app, branch))].join("\n"));
    }
});

test("runner quiet and away use the runner posture record and only authenticated return input clears it", { skip: !runnerCapable, timeout: 120_000 }, async (t) => {
    const fmHome = await home({ runner: true });
    optIn(fmHome);
    rmSync(join(fmHome, "state", ".wake-queue"));
    const state = join(fmHome, "state");
    writeFileSync(join(fmHome, "config", "backend"), "pi-pocket\n");
    const trace = traceRunnerBranch(fmHome);
    copyFileSync(join(bin, "fm-branch-outcome.sh"), join(fmHome, "bin", "fm-branch-outcome.sh"));
    const app = await open(mkdtempSync(join(root, "runner-posture-")), true);
    t.after(() => app.close());
    const remote = await runnerFixture(app, fmHome);
    t.after(remote.close);
    await remote.connect();
    const main = (await app.commands.createSession(owner(app), { cwd: fmHome, runner: remote.link.id })).id;
    await app.setSubagentModels(owner(app), ["faux/faux-1"]);
    await app.commands.configure(main, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
    await say(app, main, "/quiet");
    assert.equal(lines(join(state, ".afk"))[0], "quiet", (await toolSaid(app, main)).at(-1));
    await say(app, main, "A regular message while quiet.");
    assert.equal(lines(join(state, ".afk"))[0], "quiet");
    await say(app, main, "/quiet off");
    assert.ok(!existsSync(join(state, ".afk")) && !existsSync(join(state, ".afk-return-catchup")),
        `explicit return clears a quiet record:\n${[...trace(), ...await toolSaid(app, main), ...await userTexts(app, main)].join("\n")}`);
    await say(app, main, "/afk Store the result for my return.");
    assert.equal(lines(join(state, ".afk"))[0], "away");
    await (await app.harness.conversation(main, context))!.submit({ type: "input", content: "[scheduled] check", whenBusy: "followUp", requestId: "fixture-runner-away-auto" }, context).then((turn) => turn.wait(context));
    assert.equal(lines(join(state, ".afk"))[0], "away", "an automatic input does not exit away");
    await say(app, main, "I have returned.");
    assert.ok(!existsSync(join(state, ".afk")) && !existsSync(join(state, ".afk-return-catchup")), "authenticated human input runs the return procedure");
    assert.ok(systemPrompts.some((text) => text.includes("AUTOMATIC INPUT WHILE AWAY")), "the main prompt distinguishes away mode");
});

test("a runner scout completes through task file grants, or refuses before launch without them", { skip: !runnerCapable, timeout: 240_000 }, async (t) => {
    const fmHome = await home({ runner: true });
    optIn(fmHome);
    rmSync(join(fmHome, "state", ".wake-queue"));
    copyFileSync(join(bin, "..", "pi-pocket", "runner-worker.mjs"), join(fmHome, "pi-pocket", "runner-worker.mjs"));
    const trace = traceRunnerBranch(fmHome);
    for (const name of ["fm-branch-outcome.sh", "fm-arm-pretool-check.sh"]) copyFileSync(join(bin, name), join(fmHome, "bin", name));
    writeFileSync(join(fmHome, "config", "backend"), "pi-pocket\n");
    const app = await open(mkdtempSync(join(root, "runner-workers-")), false);
    const linked = app.linkedSessions;
    let hasRepeatingSchedule = false;
    const archive = linked.archive.bind(linked);
    t.mock.method(linked, "archive", async (...args: Parameters<typeof archive>) => {
        const result = await archive(...args);
        return hasRepeatingSchedule ? { ...result, repeating: 1 } : result;
    });
    const startKeys = loseFirstLinkedStartReply(app, "fm-runner-worker-", t);
    const fileGrants = enableRunnerWorkerGrants(app);
    await app.setExtensionEnabled(owner(app), "firstmate.ts", true);
    const commands = mkdtempSync(join(root, "runner-commands-"));
    writeFileSync(join(commands, "lsof"), `#!/usr/bin/env bash\nif [ "$*" = '-a -d cwd -Fpn' ]; then touch "$HOME/fixture-process-scan"; exit 1; fi\nexport PATH="\${PATH#*:}"\nexec lsof "$@"\n`, { mode: 0o700 });
    const remote = await runnerFixture(app, fmHome, commands);
    t.after(async () => {
        // Disconnect the runner before shutting down the app that serves its link.
        await remote.close();
        await app.close();
    });
    await remote.connect();
    const main = (await app.commands.createSession(owner(app), { cwd: fmHome, runner: remote.link.id })).id;
    const notices = runnerNotices(app, Number(main), t);
    await app.setSubagentModels(owner(app), ["faux/faux-1"]);
    await app.commands.configure(main, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
    const project = join(fmHome, "projects", "fixture-worker-project");
    mkdirSync(project, { recursive: true });
    assert.equal(spawnSync("git", ["init", "-q", "-b", "main", project]).status, 0);
    assert.equal(spawnSync("git", ["-C", project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"]).status, 0);
    const task = "runner-worker";
    mkdirSync(join(fmHome, "data", task), { recursive: true });
    writeFileSync(join(fmHome, "data", task, "brief.md"), "# Task\n\nInspect this worktree only.\n");
    await say(app, main, "start the runner home before workers: RUNNER BRANCH WORKER FIXTURE");
    // Sequence the branch test after main's lifecycle calls. They share one runner command slot.
    const monitoringHold = join(fmHome, "state", ".watch.lock");
    mkdirSync(monitoringHold);
    const run = (operation: string, args: string[]) => runnerToolCall(app, main, "worker", { operation, task, args });
    const state = join(fmHome, "state");
    const status = join(state, `${task}.status`);
    const inbox = join(state, `${task}.inbox`);
    const launched = await run("spawn", [project, "--scout", "--model", "faux/faux-1"]);
    if (!fileGrants) {
        assert.match(launched, /runner workers need Pi Pocket Extra folders and exact-file grants/);
        assert.equal((await linked.list(main)).filter((row) => row.title === `fm-${task}`).length, 0);
        assert.ok(!existsSync(status) && !existsSync(inbox) && !existsSync(join(state, `${task}.meta`)), "unsupported runner launch changes no task state");
        t.diagnostic("Verified refusal on a checkout without both file-grant APIs.");
        return;
    }
    const record = workerRecord(fmHome, task);
    assert.ok(record?.session > 0, `the runner has the worker receipt: ${launched}`);
    assert.equal(startKeys.length, 2, "a lost reply exercised the worker start replay");
    assert.equal(startKeys[0], startKeys[1]);
    assert.equal((await app.linkedSessions.list(main)).filter((row) => row.title === `fm-${task}`).length, 1);
    assert.ok(record.cwd !== project && record.cwd.startsWith(remote.runnerData), "the worker starts in a runner-local Treehouse lease");
    await until(async () => (await userTexts(app, record.session)).some((line) => line.includes("Inspect this worktree only.")), "the real scout brief in its linked child");
    await say(app, record.session, "show the task env");
    const result = (await toolSaid(app, record.session)).join("\n");
    assert.ok(result.includes(`task=${task} inbox=${join(fmHome, "state", `${task}.inbox`)} home=${fmHome} marker=none server=none token=none`), result);
    await say(app, record.session, "start a subagent");
    assert.ok((await toolSaid(app, record.session)).some((line) => line.includes("[pocket-worker]")), "runner workers cannot launch children");
    const steered = await run("send", ["work for a long time"]);
    assert.doesNotMatch(steered, /doorbell did not reach|error:/);
    assert.ok(lines(join(fmHome, "state", `${task}.inbox`, "001.msg")).some((line) => line.includes("work for a long time")), steered);
    const workerStatus = async () => (await linked.list(main)).find((row: { address: string }) => row.address === record.address);
    await until(async () => (await workerStatus())?.busy === true, "the worker's steer starts its turn");
    const interrupted = await run("control", ["interrupt"]);
    assert.equal((await workerStatus())?.busy, false, interrupted);
    // The scout, not the fixture process, reads and writes through its real runner file tools.
    const fileTool = (name: string, args: Record<string, unknown>) => runnerOrdinaryTool(app, record.session, name, args);
    assert.match(await fileTool("read", { path: join(inbox, "001.msg") }), /work for a long time/);
    const skill = join(fmHome, ".agents", "skills", "captain-hold-lifecycle", "SKILL.md");
    const skillText = readFileSync(skill, "utf8");
    assert.match(await fileTool("read", { path: skill }), /name: captain-hold-lifecycle/);
    const report = join(fmHome, "data", task, "report.md");
    await fileTool("write", { path: report, content: "Isolated scout report.\n" });
    assert.equal(readFileSync(report, "utf8"), "Isolated scout report.\n");
    const outside = join(state, "another-task.status");
    writeFileSync(outside, "outside\n");
    for (const [path, original] of [[outside, "outside\n"], [skill, skillText]]) {
        const refused = await fileTool("write", { path, content: "not permitted\n" });
        assert.match(refused, /not allowed|outside|denied|read.only/i);
        assert.equal(readFileSync(path, "utf8"), original);
    }
    const working = `working [at=${Math.floor(Date.now() / 1000)}]: fixture worker started`;
    await fileTool("write", { path: status, content: `${working}\n` });
    // This is the existing no-open-decisions attestation, not a shell fallback for file access.
    await say(app, record.session, 'run fixture command:\nFM_HOME="$FM_HOME" bash "$FM_HOME/bin/fm-captain-hold.sh" complete "$FM_TASK_ID" --none');
    assert.match((await toolSaid(app, record.session)).at(-1)!, /fixture-exit=0/);
    await say(app, main, "RUNNER BRANCH WORKER FIXTURE: RUNNER BRANCH WORKER GO");
    const done = `done [at=${Math.floor(Date.now() / 1000)}]: fixture worker work is ready`;
    await fileTool("edit", { path: status, edits: [{ oldText: working, newText: `${working}\n${done}` }] });
    assert.equal(readFileSync(status, "utf8"), `${working}\n${done}\n`);
    rmdirSync(monitoringHold);
    const branchNote = join(fmHome, "state", `${task}.inbox`, "002.msg");
    await until(() => existsSync(branchNote), "the granted branch steers only the named worker", LONG).catch(async (error) => {
        const branch = app.sessions().find((row: { title?: string }) => row.title === "Firstmate supervision")?.id;
        const fallback = (await userTexts(app, main)).filter((text) => text.startsWith(RUNNER_WAKE));
        assert.fail([String(error), ...trace(), `main fallback deliveries: ${fallback.length}`, ...fallback, ...notices(),
            ...(branch === undefined ? ["No supervision session"] : (await userTexts(app, branch)).concat(await toolSaid(app, branch))),
            ...lines(join(fmHome, "state", ".wake-queue"))].join("\n"));
    });
    assert.ok(lines(branchNote).includes("Steered from the granted runner turn."));
    assert.ok(!existsSync(join(fmHome, "state", "not-in-the-grant.inbox")));
    // Let the steered turn and its notifications settle before asking main to clean up.
    // An inbox write alone does not acknowledge either the status or turn-ended row.
    const lock = join(state, ".lock");
    const ended = () => fs.stat(join(state, `${task}.turn-ended`));
    await until(async () => {
        const acknowledgements = trace().filter((line) => /^branch-ack .*exit=0/.test(line)).join("\n");
        if (!acknowledgements.includes(`${task}.status`) || !acknowledgements.includes(`${task}.turn-ended`)) return false;
        if (lines(join(state, ".wake-queue")).length !== 0 || existsSync(join(lock, "runner-branch-grant")) || existsSync(join(lock, "runner-worker-command"))) return false;
        if ((await workerStatus())?.busy !== false) return false;
        const delivered = (await userTexts(app, record.session)).filter((line) => line.includes("Firstmate instruction waiting:") && line.includes(`'${task}.inbox'`));
        if (delivered.length < 2) return false;
        return (await fs.stat(join(state, `.seen-${task}_turn-ended`))).mtimeMs >= (await ended()).mtimeMs;
    }, "the worker status and turn-ended wakes are acknowledged and the branch releases its grant", 65_000).catch((error) => {
        assert.fail([String(error), ...trace(), ...notices(), ...lines(join(state, ".wake-queue"))].join("\n"));
    });
    mkdirSync(monitoringHold);
    function leasedToTask() {
        const pool = spawnSync("treehouse", ["status", "--json"], {
            cwd: project, env: { HOME: remote.runnerData, PATH: process.env.PATH }, encoding: "utf8", timeout: 5000,
        });
        assert.equal(pool.status, 0, pool.stderr);
        return (JSON.parse(pool.stdout) as Array<{ path: string; status: string; lease_holder: string }>).some(
            (row) => row.path === record.cwd && row.status === "leased" && row.lease_holder === task);
    }
    hasRepeatingSchedule = true;
    const refused = await run("teardown", []);
    assert.match(refused, /repeating schedule/);
    assert.ok(leasedToTask() && existsSync(join(state, `${task}.meta`)), "unclean archive keeps the lease and task");
    assert.notEqual(workerRecord(fmHome, task)?.archived, true, "unclean archive is not a cleanup receipt");
    hasRepeatingSchedule = false;
    const closed = await run("teardown", []);
    assert.ok(!existsSync(join(fmHome, "state", `${task}.meta`)), `the runner task retired after verified archive: ${closed}`);
    assert.equal(workerRecord(fmHome, task)?.archived, true);
    assert.ok(!leasedToTask(), "confirmed archive releases the lease");
    assert.ok(!existsSync(join(remote.runnerData, "fixture-process-scan")), "runner cleanup does not scan the process table");
});

test("a runner ship worker uses its task file grants and retries failed lifecycle notifications", { skip: !runnerCapable, timeout: 120_000 }, async (t) => {
    const fmHome = await home({ runner: true });
    optIn(fmHome);
    const state = join(fmHome, "state");
    rmSync(join(state, ".wake-queue"));
    copyFileSync(join(bin, "..", "pi-pocket", "runner-worker.mjs"), join(fmHome, "pi-pocket", "runner-worker.mjs"));
    writeFileSync(join(fmHome, "config", "backend"), "pi-pocket\n");
    const task = "runner-notify";
    const writer = join(fmHome, "bin", "fm-busy-event.sh");
    renameSync(writer, join(fmHome, "bin", "fm-busy-event-real.sh"));
    // Record each real write result, including the failure before the marker is touched.
    writeFileSync(writer, `#!/usr/bin/env bash
real="$(dirname "$0")/fm-busy-event-real.sh"
if [ "$1:$3:$4" != 'apply:${task}:idle' ]; then exec bash "$real" "$@"; fi
phase=ready
if [ ! -f "$2/$3.busy-gen" ]; then phase=unarmed
elif [ -L "$2/$3.turn-ended" ]; then phase=unwritable; fi
bash "$real" "$@"
rc=$?
printf '%s %s\\n' "$phase" "$rc" >> "$2/../stub/idle-write-status"
exit "$rc"
`, { mode: 0o700 });
    const app = await open(mkdtempSync(join(root, "runner-notifications-")), true);
    if (!enableRunnerWorkerGrants(app)) {
        await app.close();
        t.skip("this Pocket checkout cannot grant both folders and files to runner workers");
        return;
    }
    const remote = await runnerFixture(app, fmHome);
    t.after(async () => { await remote.close(); await app.close(); });
    await remote.connect();
    const main = (await app.commands.createSession(owner(app), { cwd: fmHome, runner: remote.link.id })).id;
    await app.setSubagentModels(owner(app), ["faux/faux-1"]);
    await app.commands.configure(main, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
    const project = join(fmHome, "projects", "fixture-notification-project");
    mkdirSync(project, { recursive: true });
    assert.equal(spawnSync("git", ["init", "-q", "-b", "main", project]).status, 0);
    assert.equal(spawnSync("git", ["-C", project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"]).status, 0);
    mkdirSync(join(fmHome, "data", task), { recursive: true });
    writeFileSync(join(fmHome, "data", task, "brief.md"), "# Task\n\nCheck the fixture.\n\nDelivery contract: mode=local-only\n");
    await say(app, main, "start the runner home for a lifecycle notification test");
    const launched = await runnerToolCall(app, main, "worker", { operation: "spawn", task, args: [project, "--mode", "local-only", "--yolo", "off", "--model", "faux/faux-1"] });
    const record = workerRecord(fmHome, task);
    assert.ok(record?.session > 0, launched);
    const ended = join(state, `${task}.turn-ended`);
    await until(() => workerRecord(fmHome, task)?.busy === false && existsSync(ended), "the initial worker turn to settle", LONG);
    const note = "Check the ship worker's inbox.";
    const sent = await runnerToolCall(app, main, "worker", { operation: "send", task, args: [note] });
    assert.doesNotMatch(sent, /doorbell did not reach|error:/);
    const inbox = join(state, `${task}.inbox`);
    assert.ok((await runnerOrdinaryTool(app, record.session, "read", { path: join(inbox, "001.msg") })).includes(note));
    const status = join(state, `${task}.status`);
    const opening = `working [at=${Math.floor(Date.now() / 1000)}]: ship worker checked in`;
    await runnerOrdinaryTool(app, record.session, "write", { path: status, content: `${opening}\n` });
    const appended = `working [at=${Math.floor(Date.now() / 1000)}]: ship worker read its inbox`;
    await runnerOrdinaryTool(app, record.session, "edit", { path: status, edits: [{ oldText: opening, newText: `${opening}\n${appended}` }] });
    assert.equal(readFileSync(status, "utf8"), `${opening}\n${appended}\n`);
    await app.commands.submit(record.session, owner(app), { text: "work for a long time", requestId: crypto.randomUUID() });
    await until(() => workerRecord(fmHome, task)?.busy === true && busyRecord(fmHome, task)?.state === "busy", "the runner to record the busy worker", LONG);

    const gen = join(state, `${task}.busy-gen`);
    const heldGen = join(fmHome, "stub", "held-gen");
    renameSync(gen, heldGen);
    rmSync(ended);
    symlinkSync(join(fmHome, "stub", "missing-parent", "turn-ended"), ended);
    const attempts = () => lines(join(fmHome, "stub", "idle-write-status"));
    const previous = attempts().length;
    const stopped = await app.linkedSessions.stop(main, { to: record.address }, crypto.randomUUID());
    assert.equal(stopped.busy, true);
    await until(() => attempts().slice(previous).includes("unarmed 1"), "the real idle writer to fail with no armed generation", LONG);
    assert.equal(workerRecord(fmHome, task)?.busy, true, "a failed writer must not confirm idle");
    renameSync(heldGen, gen);
    await until(() => attempts().slice(previous).some((line) => line.startsWith("unwritable ")), "the monitor to retry the failed idle write", LONG).catch((error) => {
        assert.fail(`${String(error)}; writer results: ${attempts().slice(previous).join(", ")}`);
    });
    assert.equal(attempts().slice(previous).find((line) => line.startsWith("unwritable ")), "unwritable 1", "a failed notification must also refuse the write");
    assert.equal(workerRecord(fmHome, task)?.busy, true, "idle is not confirmed without the notification");
    rmSync(ended);
    await until(() => workerRecord(fmHome, task)?.busy === false && existsSync(ended), "the same worker to settle and notify after both failures clear", LONG);
    assert.equal(busyRecord(fmHome, task)?.state, "idle");
    assert.equal(attempts().slice(previous).filter((line) => line === "ready 0").length, 1, "one successful retry without starting another run");
});

test("a real runner owner and preview receive the home rules and skills", { skip: !runnerCapable, timeout: 60_000 }, async (t) => {
    const fmHome = await home({ runner: true });
    const rule = "# Runner home supervisor contract";
    const skill = "runner-home-prompt-fixture";
    writeFileSync(join(fmHome, "AGENTS.md"), `${rule}\n`);
    fixtureSkill(fmHome, skill);
    optIn(fmHome);
    rmSync(join(fmHome, "state", ".wake-queue"));
    const app = await open(mkdtempSync(join(root, "runner-prompt-")), true);
    apps.push(app);
    const runner = await runnerFixture(app, fmHome);
    t.after(runner.close);
    await runner.connect();
    const id = (await app.commands.createSession(owner(app), { cwd: fmHome, runner: runner.link.id })).id;
    await app.commands.configure(id, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
    // Fork before the source sends any prompt, so a preview must render its own context.
    const preview = (await app.commands.fork(id, owner(app), { place: { runner: runner.link.id, cwd: fmHome } })).id;

    for (const [label, session] of [["bound owner", id], ["preview", preview]] as const) {
        await t.test(label, async () => {
            const from = systemPrompts.length;
            await say(app, session, "check the runner home prompt");
            assert.match(fixtureOwner(fmHome), new RegExp(`\\t${id}\\t`), "the main conversation owns the lock");
            const prompt = systemPrompts.slice(from).find((text) => text.includes("Firstmate home"));
            assert.ok(prompt?.includes(rule), `${label} must receive the runner home's AGENTS.md`);
            assert.ok(prompt.includes("<skills>") && prompt.includes(skill), `${label} must receive the runner home's skills`);
            assert.ok(prompt.includes("a Firstmate home on a linked computer"));
            assert.ok(prompt.includes("The server-only watcher, session-start digest machinery, turn-end guard, and posture commands are not available here."));
            assert.equal(prompt.includes("For managed workers use fm_runner"), session === id);
            assert.equal(prompt.includes("Use Pi Pocket subagents or linked sessions on the same computer"), session !== id);
            assert.ok(prompt.includes("design decisions") && prompt.includes("review their work"));
            assert.ok(prompt.includes("Every bash call starts a new shell"), "ordinary shell guidance still applies");
            assert.ok(!prompt.includes("No native Firstmate startup, watcher, lifecycle, or posture commands apply here."));
            assert.ok(!prompt.includes("The Firstmate Pi Pocket drop-in is active in this session"), "the server supervision section stays out");
            assert.equal(prompt.includes("For runner wakes, call fm_runner"), session === id, "only the owner gets monitoring instructions");
        });
    }
});

test("a real runner owner and preview keep their ordinary tools", { skip: !runnerCapable, timeout: 60_000 }, async (t) => {
    const fmHome = await home({ runner: true });
    optIn(fmHome);
    rmSync(join(fmHome, "state", ".wake-queue"));
    const app = await open(mkdtempSync(join(root, "runner-ordinary-tools-")), true);
    apps.push(app);
    const runner = await runnerFixture(app, fmHome);
    t.after(runner.close);
    await runner.connect();
    const id = (await app.commands.createSession(owner(app), { cwd: fmHome, runner: runner.link.id })).id;
    await app.commands.configure(id, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
    await say(app, id, "claim the runner home");
    const record = fixtureOwner(fmHome);
    assert.ok(record.includes(`\t${id}\t`));
    const preview = (await app.commands.fork(id, owner(app), { place: { runner: runner.link.id, cwd: fmHome } })).id;
    for (const session of [id, preview]) {
        const run = async (name: string, args: object) => {
            await say(app, session, `runner ordinary tool: ${JSON.stringify({ name, args })}`);
            return (await toolSaid(app, session)).at(-1)!;
        };
        const path = `ordinary-${session}.txt`;
        const written = await run("write", { path, content: "first version\n" });
        assert.ok(existsSync(join(fmHome, path)), `write must run on the runner: ${written}`);
        assert.match(await run("read", { path }), /first version/);
        await run("edit", { path, edits: [{ oldText: "first version", newText: "edited on the runner" }] });
        assert.equal(readFileSync(join(fmHome, path), "utf8"), "edited on the runner\n");
        assert.match(await run("bash", { command: `printf 'marker=%s\\n' "\${FM_PI_POCKET_CONVERSATION:-none}"; cat ${path}` }), /marker=none\nedited on the runner/);
        assert.match(await run("codemode", { code: `return await tools.read({ path: ${JSON.stringify(path)} });` }), /edited on the runner/);
        const offered = await offeredTools(app, session);
        for (const tool of ["bash", "read", "edit", "write", "codemode"]) assert.ok(offered.includes(tool), tool);
        assert.equal(offered.includes("fm_runner"), session === id, "only the bound owner is offered fm_runner");
        const { listed, bindings } = await sandboxTools(app, session);
        assert.equal(listed.some(({ name }) => name === "fm_runner"), session === id, "the sandbox lists fm_runner only for the bound owner");
        assert.equal(bindings.includes("fm_runner"), session === id, "the sandbox uses the same owner check");
        assert.equal(fixtureOwner(fmHome), record);
    }
    assert.match(await runnerToolCall(app, preview, "status"), /denied|no bound|not found/i);
});

test("a real runner reports missing or incompatible monitoring helpers once", { skip: !runnerCapable, timeout: 60_000 }, async (t) => {
    for (const [label, body] of [
        ["missing", undefined],
        ["incompatible response", "printf 'ready - -\\n'\n"],
        ["unsupported invocation", "exit 2\n"],
    ] as const) await t.test(label, async (t) => {
        const fmHome = await home({ runner: true });
        optIn(fmHome);
        rmSync(join(fmHome, "state", ".wake-queue"));
        const helper = join(fmHome, "pi-pocket", "runner-monitor.sh");
        if (body === undefined) rmSync(helper);
        else writeFileSync(helper, `#!/usr/bin/env bash\n${body}`);
        const app = await open(mkdtempSync(join(root, "runner-helper-update-")), true);
        apps.push(app);
        const runner = await runnerFixture(app, fmHome);
        t.after(runner.close);
        await runner.connect();
        const id = (await app.commands.createSession(owner(app), { cwd: fmHome, runner: runner.link.id })).id;
        const notices = runnerNotices(app, id, t);
        await app.commands.configure(id, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
        await say(app, id, "claim with the old runner checkout");
        const pauses = () => notices().filter((notice) => notice.startsWith("Firstmate runner monitoring paused:"));
        await until(() => pauses().length !== 0, "monitor notice for the old runner", LONG);
        const old = /Firstmate on this computer is out of date.*update it/i;
        assert.match(pauses()[0]!, old);
        assert.match(await runnerToolCall(app, id, "status"), old);
        await say(app, id, "ask another question with the old runner checkout");
        assert.equal(notices().filter((notice) => old.test(notice)).length, 1);
        copyFileSync(process.env.FM_PI_POCKET_RUNNER_MONITOR!, helper);
        await until(() => notices().includes("Firstmate runner monitoring healthy."), "monitor resumes after the runner update", LONG);
        assert.equal(pauses().length, 1);
    });
});

test("a real runner owns and monitors its opted-in home without server path fallback", { skip: !runnerCapable, timeout: 90_000 }, async (t) => {
    const { app, id: local, fmHome: serverHome } = await started();
    const runnerHome = await home({ runner: true });
    const runnerId = crypto.randomUUID();
    rmSync(join(runnerHome, "state", ".wake-queue"));
    const localId = optIn(serverHome);
    writeFileSync(join(serverHome, "stub", "digest-tail"), "SERVER HOME ONLY\n");
    await app.setSubagentModels(owner(app), ["faux/faux-1"]);
    await say(app, local, "check the server home");
    assert.ok((await userTexts(app, local)).some((text) => text.includes("SERVER HOME ONLY")));
    assert.equal(readFileSync(join(serverHome, "state", ".lock-session"), "utf8").trim(), `pi-pocket:${String(local)}`);
    await bridgeUp(serverHome, local);
    await branchStarted(app, serverHome);
    writeFileSync(join(serverHome, "config", "calm"), "legacy server preference\n");
    writeFileSync(join(runnerHome, "config", "calm"), "legacy runner preference\n");

    const runner = await runnerFixture(app, runnerHome);
    t.after(runner.close);
    await runner.connect();
    const { link } = runner;
    const remote = (await app.commands.createSession(owner(app), { cwd: runnerHome, runner: link.id })).id;
    const notices = runnerNotices(app, remote, t);

    // Simulate an identical pathname on two computers. Only server filesystem calls are redirected; the actual runner
    // and its pi-env daemon have their own processes and still see the runner's separate fixture home.
    const hostChecks: string[] = [];
    for (const op of ["stat", "lstat", "realpath", "readFile", "open"] as const) {
        const actual = fs[op] as (...args: any[]) => Promise<unknown>;
        t.mock.method(fs, op, (...args: any[]) => {
            const [path] = args;
            if (typeof path === "string" && (path === runnerHome || path.startsWith(`${runnerHome}/`))) {
                hostChecks.push(path);
                args[0] = `${serverHome}${path.slice(runnerHome.length)}`;
            }
            return actual(...args);
        });
    }
    syncBuiltinESMExports();
    t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
    });
    const marker = join(runnerHome, HOME_ID_FILE);
    const remoteEnv = app.envFor(remote); // Test fixture only: compare contents across the two filesystems.
    assert.equal(await fs.readFile(marker, "utf8"), `${localId}\n`);
    hostChecks.length = 0;
    await say(app, remote, "ok");
    assert.equal(existsSync(marker), false);
    assert.ok(notices().some((notice: string) => /UUID file manually/.test(notice)));
    writeFileSync(marker, "not-a-uuid\n");
    await say(app, remote, "check invalid opt-in");
    assert.equal(existsSync(fixtureLock(runnerHome)), false);
    rmSync(marker);
    const markerTarget = join(runnerHome, "config", "elsewhere");
    writeFileSync(markerTarget, `${runnerId}\n`);
    symlinkSync(markerTarget, marker);
    await say(app, remote, "check the symlink opt-in");
    assert.equal(existsSync(fixtureLock(runnerHome)), false);
    assert.equal(await monitorTask(app, remote), undefined);
    rmSync(marker);
    optIn(runnerHome, runnerId);
    assert.deepEqual(await remoteEnv.readTextFile(marker, context), { ok: true, value: `${runnerId}\n` });
    await say(app, remote, "check the runner home");
    const lock = join(runnerHome, "state", ".lock");
    assert.ok(existsSync(lock) && statSync(lock).isDirectory(), "the opted-in runner did not take the actual home lock");
    const runnerRecord = readFileSync(join(lock, "owner"), "utf8");
    assert.match(runnerRecord, new RegExp(`\\t${remote}\\t`));
    assert.ok(existsSync(join(runnerHome, "config", "startup-memory-budget")), "real bootstrap materialized its home-local default");
    assert.match(readFileSync(join(lock, "digest"), "utf8"), /RUNNER HOME ONLY/);
    assert.doesNotMatch(readFileSync(join(lock, "digest"), "utf8"), /SERVER HOME ONLY/);
    const monitor = await monitorTask(app, remote);
    assert.ok(monitor, "startup must install the generation's durable monitor");
    await until(() => notices().some((notice: string) => /runner monitoring healthy/i.test(notice)), "runner monitoring online");
    assert.deepEqual(await readCalm(app, runner.base), { calm: true });
    assert.equal((await toggleCalm(app, remote)).message, "Calm off");
    assert.deepEqual(await readCalm(app, runner.base), { calm: false }, "the runner changes the same preference as the server");
    assert.equal((await toggleCalm(app, local)).message, "Calm on");
    assert.equal(readFileSync(join(serverHome, "config", "calm"), "utf8"), "legacy server preference\n");
    assert.equal(readFileSync(join(runnerHome, "config", "calm"), "utf8"), "legacy runner preference\n");

    await say(app, remote, "force supervisor tool fm_watch_arm_pocket");
    assert.match((await toolSaid(app, remote)).at(-1)!, /runner.*(?:denied|not allowed|not available)|Runner supervision is not enabled/i);

    const remoteState = join(runnerHome, "state");
    const localState = join(serverHome, "state");
    const queue = join(remoteState, ".wake-queue");
    const status = "same-task.status";
    const pauseFlag = join(remoteState, ".afk-return-catchup");
    writeFileSync(pauseFlag, "fixture catch-up state\n");
    await until(() => notices().some((notice: string) => notice.includes(".afk-return-catchup")), "existing catch-up pauses monitoring");
    for (const question of ["check while handling is paused", "another turn while paused"]) await say(app, remote, question);
    assert.equal(count(notices(), "Turn ended without a recent runner monitoring check"), 0);
    assert.equal(count(notices(), "Firstmate runner monitoring paused:"), 1);
    await recordCost(app, remote, 2);
    await app.spend.setSessionBudget(owner(app), remote, 1);
    assert.notEqual(app.spend.heldBack(remote), undefined);
    writeFileSync(join(localState, status), "needs-decision: SERVER STATUS SENTINEL\n");
    writeFileSync(join(remoteState, status), "needs-decision [key=runner-test]: RUNNER STATUS SENTINEL\nworking: still at work\n");
    writeFileSync(join(remoteState, "same-task.turn-ended"), "fixture turn ended\n");
    const inbox = join(runnerHome, "bin", "fm-inbox.sh");
    const inboxEnv = { HOME: runner.runnerData, PATH: process.env.PATH, FM_HOME: runnerHome };
    const note = JSON.parse(execFileSync("bash", [inbox, "note", "--json", "RUNNER NOTE SENTINEL"], { env: inboxEnv, encoding: "utf8" })).id;
    const noteFile = join(remoteState, "inbox", `${note}.note`);
    assert.equal(readFileSync(pauseFlag, "utf8"), "fixture catch-up state\n", "the monitor does not change posture or catch-up records");
    assert.equal(existsSync(join(remoteState, ".seen-same-task_status")), false);
    rmSync(pauseFlag);
    await until(() => lines(queue).some((row) => row.includes(`\t${status}\tneeds-decision:`)), "decision-owned status wake");
    await until(async () => (await monitorTask(app, remote))?.state.checkpoint?.delivery !== undefined, "pending wake while held back");
    assert.equal(count(await userTexts(app, remote), RUNNER_WAKE), 0);
    await runner.disconnect();
    await until(() => notices().some((notice: string) => /runner monitoring offline/i.test(notice)), "runner offline after enqueue");
    await app.spend.setSessionBudget(owner(app), remote, null);
    const offlineRows = lines(queue);
    writeFileSync(join(remoteState, "late.turn-ended"), "unobserved while offline\n");
    await settle(750);
    assert.deepEqual(lines(queue), offlineRows);
    assert.equal(count(await userTexts(app, remote), RUNNER_WAKE), 0, "an offline monitor does not submit its saved wake");

    const { Submissions } = await import(join(checkout, "node_modules/@earendil-works/pi-durable/dist/harness/submissions.js"));
    const originalAdmit = Submissions.prototype.admit;
    const attempts: string[] = [];
    t.mock.method(Submissions.prototype, "admit", async function (tx: unknown, target: unknown, draft: any) {
        const result = await originalAdmit.call(this, tx, target, draft);
        if (target === remote && typeof draft.content === "string" && draft.content.startsWith(RUNNER_WAKE)) {
            attempts.push(draft.requestId);
            if (attempts.length === 1) throw new Error("fixture delivery commit failed");
        }
        return result;
    });
    await runner.connect();
    await until(async () => count(await userTexts(app, remote), RUNNER_WAKE) === 1, "runner-only wake after reconnect and submit error");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0], attempts[1], "a failed submit retries its committed intent");
    assert.ok(lines(queue).some((row) => row.includes("\tsame-task.turn-ended\t")));
    assert.ok(existsSync(noteFile), "a submission is not an inbox acknowledgement");
    assert.ok(existsSync(join(remoteState, ".seen-same-task_status")));
    assert.equal(existsSync(join(localState, ".seen-same-task_status")), false);
    assert.equal(count(await userTexts(app, local), RUNNER_WAKE), 0);

    const run = (action: string, args = {}) => runnerToolCall(app, remote, action, args);
    const underlying = app.runners.env(link.id, runnerHome, app.runnerScope(remote));
    const exec = underlying.exec.bind(underlying);
    let loseReply = "drain";
    t.mock.method(underlying, "exec", async (...args: Parameters<typeof exec>) => {
        const result = await exec(...args);
        if (args[0][3] === loseReply && result.ok && result.value.exitCode === 0) {
            loseReply = "";
            throw new Error("fixture lost the runner reply");
        }
        return result;
    });
    assert.match(await run("drain"), /interrupted/i);
    assert.equal(loseReply, "", "the first drain completed remotely before its reply failed");
    const drained = await run("drain");
    const receipt = runnerReceipt(drained);
    assert.ok(receipt, drained);
    assert.match(drained, /WAKE_ACK_REQUIRED/);
    assert.match(drained, /RUNNER STATUS SENTINEL/);
    assert.doesNotMatch(drained, /SERVER STATUS SENTINEL/);
    assert.equal(await run("drain"), drained, "a second drain reads the same completed presentation");
    assert.match(await run("ack", { receipt: crypto.randomUUID() }), /refused/i);
    assert.match(await run("inbox-read", { receipt, note }), /RUNNER NOTE SENTINEL/);
    assert.match(await run("inbox-reply", { receipt, note, text: "Recorded reply" }), /replied/);
    assert.match(await run("inbox-reply", { receipt, note, text: "Must not overwrite" }), /already recorded|refused/i);
    const late = lines(queue).find((row) => row.includes("\tlate.turn-ended\t"));
    assert.ok(late, "reconnect also scans new records");
    assert.doesNotMatch(drained, /late\.turn-ended/, "new rows cannot extend the committed presentation");
    loseReply = "ack";
    assert.match(await run("ack", { receipt }), /interrupted/i);
    assert.equal(loseReply, "");
    assert.match(await run("ack", { receipt }), /already acknowledged/);
    assert.deepEqual(lines(queue), [late], "the ack removes only the presented prefix");
    assert.ok(existsSync(noteFile), "wake acknowledgement does not consume a note");
    assert.match(await run("inbox-ack", { receipt, note }), /acked/);
    assert.equal(existsSync(noteFile), false);
    const readiness = JSON.parse(execFileSync("bash", [inbox, "ready"], { env: { ...inboxEnv, FM_SUPERVISION_MODEL: "persistent" }, encoding: "utf8" }));
    assert.equal(readiness.can_receive, "unknown");
    assert.match(readiness.wake_consumer.reason, /pocket/i);

    assert.match(await run("repair"), /task is present/);
    assert.equal((await monitorTask(app, remote))?.id, monitor.id, "repair does not create a second healthy monitor");
    await until(async () => {
        const active = (await monitorTask(app, remote))?.state.checkpoint?.delivery;
        return active !== undefined && active.token !== receipt;
    }, "next batch after bounded ack");
    const pending = runnerReceipt(await run("drain"));
    assert.ok(pending);
    const priorOfflineNotices = count(notices(), "monitoring offline");
    await runner.disconnect();
    await until(() => count(notices(), "monitoring offline") > priorOfflineNotices, "runner offline after submit and before ack", LONG);
    assert.deepEqual(lines(queue), [late]);
    const digest = readFileSync(join(lock, "digest"), "utf8");
    assert.equal(fixtureOwner(runnerHome), runnerRecord, "disconnect does not release the owner");
    await runner.connect();
    assert.equal((await monitorTask(app, remote))?.id, monitor.id);
    assert.equal(readFileSync(join(lock, "digest"), "utf8"), digest, "startup did not run again");

    // The server still has a marker at this path. It is not a backup runner opt-in.
    rmSync(marker);
    await say(app, remote, "ok");
    assert.equal(existsSync(marker), false);
    assert.match(await run("ack", { receipt: pending }), /refused|not available/i);
    assert.deepEqual(lines(queue), [late], "opt-out leaves work pending");
    await say(app, remote, "show the marker");
    assert.match((await toolSaid(app, remote)).at(-1)!, /marker=none server=none/);
    assert.deepEqual(hostChecks, [], "runner admission, tools, monitor and Calm never consult host files at the matching path");
    assert.equal(fixtureOwner(runnerHome), runnerRecord);
    for (const name of [".lock-session", ".pocket-branch", ".last-watcher-beat", ".watch.lock", ".session-start-complete", ".session-start-agents-baseline", ".startup-network.lock"]) {
        assert.equal(existsSync(join(runnerHome, "state", name)), false, `no runner ${name}`);
    }
    assert.deepEqual(readdirSync(join(runnerHome, "stub")), [], "no terminal or supervision command ran");
    assert.equal(await watchTask(app, remote), undefined);
    assert.equal(await bridgeTask(app, remote), undefined);
    assert.equal(supervisionSessions(app).length, 1, "only the server launched a supervision session");
    assert.equal(readFileSync(join(serverHome, "state", ".lock-session"), "utf8").trim(), `pi-pocket:${String(local)}`);
});

const fixtureLock = (home: string) => join(home, "state", ".lock");
const fixtureOwner = (home: string) => readFileSync(join(fixtureLock(home), "owner"), "utf8");
const fixtureGeneration = (record: string) => record.trimEnd().split("\t").at(-1)!;
const retiredOwner = (home: string, record: string) => join(home, "state", `.lock.runner-retired-${fixtureGeneration(record)}`, "owner");

function nativeLock(home: string, ...args: string[]) {
    return spawnSync("bash", [join(home, "bin", "fm-lock.sh"), ...args], {
        cwd: home, encoding: "utf8", timeout: 5000,
        env: { HOME: home, PATH: process.env.PATH, FM_HOME: home,
            FM_PI_POCKET_SERVER_PID: String(process.pid), FM_PI_POCKET_CONVERSATION: "native-fixture" },
    });
}

function callRunnerOwner(home: string, operation: string, fields: string[], extra?: string | string[], env = {}) {
    const args = extra === undefined ? [] : typeof extra === "string" ? [extra.trimEnd()] : extra;
    return spawnSync("bash", [join(home, "pi-pocket", "runner-owner.sh"), "pi-pocket-runner-v1", operation, home, ...fields, ...args], {
        cwd: home, encoding: "utf8", timeout: 12000, env: { HOME: home, PATH: process.env.PATH, ...env },
    });
}

// Submit through Durable, as an automatic input with no current human attribution. The normal Pocket
// linked-session path can keep owner attribution; the same report in this form must not need it.
async function unattributedRunnerReport(app: App, id: number) {
    const conversation = (await app.harness.conversation(id, context))!;
    const before = (await toolSaid(app, id)).length;
    const report = await conversation.submit({ type: "input", whenBusy: "followUp", requestId: crypto.randomUUID(),
        content: "[via linked session session-fixture] <linked-session-message>runner report fixture status</linked-session-message>" }, context);
    await report.wait(context);
    assert.equal(app.attribution.requesterOf(id), undefined, "the automatic input did not inherit the captain's requester ID");
    const results = await toolSaid(app, id);
    assert.equal(results.length, before + 1, "the report itself exercised fm_runner");
    return results.at(-1);
}

for (const compact of [false, true]) {
    test(`a runner report without a requester keeps owner authority${compact ? " after compaction" : ""}`, { skip: !runnerCapable, timeout: 60_000 }, async (t) => {
        const fmHome = await home({ runner: true });
        optIn(fmHome);
        rmSync(join(fmHome, "state", ".wake-queue"));
        const app = await open(mkdtempSync(join(root, "runner-report-owner-")), true);
        const runner = await runnerFixture(app, fmHome);
        t.after(async () => { await runner.close(); await app.close(); });
        await runner.connect();
        const main = async () => {
            const id = (await app.commands.createSession(owner(app), { cwd: fmHome, runner: runner.link.id })).id;
            await app.commands.configure(id, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
            return id;
        };
        const id = await main();
        assert.match(await runnerToolCall(app, id, "status"), /^Runner monitoring:/);
        const original = fixtureOwner(fmHome);
        if (compact) {
            app.settings.getCompactionSettings = () => ({ enabled: true, reserveTokens: 16384, keepRecentTokens: 0 }) as never;
            const conversation = (await app.harness.conversation(id, context))!;
            const task = await conversation.compact(undefined, context);
            const completed = await app.harness.waitForTask(task, context);
            assert.ok(completed.state.outcome.result.submissionId, "the compaction placed a summary");
        }
        assert.match(await unattributedRunnerReport(app, id) ?? "", /^Runner monitoring:/);
        const foreign = await main();
        assert.match(await unattributedRunnerReport(app, foreign) ?? "", /only the bound Firstmate runner owner/);
        assert.equal(fixtureOwner(fmHome), original, "an automatic turn in another session cannot claim or take over the home");
        if (!compact) {
            const state = join(fmHome, "state");
            drainRunnerReportWake = true;
            t.after(() => { drainRunnerReportWake = false; });
            writeFileSync(join(state, "runner-report-pending.turn-ended"), "work pending after the report\n");
            await until(async () => (await toolSaid(app, id)).some((text) => /acknowledged runner wake/i.test(text)), "the monitor to wake main and main to drain and acknowledge", LONG);
            assert.deepEqual(lines(join(state, ".wake-queue")), []);
            assert.equal(await watchTask(app, id), undefined, "runner supervision never starts a native watcher");
        }
    });
}

test("runner ownership survives app restart, refuses a concurrent main, and hands off only on archive or explicit owner input", { skip: !runnerCapable, timeout: 150_000 }, async (t) => {
    const fmHome = await home({ runner: true });
    optIn(fmHome);
    rmSync(join(fmHome, "state", ".wake-queue"));
    rmdirSync(join(fmHome, "state"));
    const data = mkdtempSync(join(root, "runner-ownership-"));
    let app = await open(data, true);
    apps.push(app);
    const runner = await runnerFixture(app, fmHome);
    t.after(runner.close);
    await runner.connect();
    const main = async (cwd = fmHome) => {
        const id = (await app.commands.createSession(owner(app), { cwd, runner: runner.link.id })).id;
        await app.commands.configure(id, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
        return id;
    };
    const alias = join(runner.runnerData, "same-home");
    symlinkSync(fmHome, alias);
    const both = [await main(), await main(alias)];
    await Promise.all(both.map((id) => say(app, id, "start in the runner home")));
    const first = fixtureOwner(fmHome);
    const ownerId = both.find((id) => first.includes(`\t${id}\t`));
    const rival = both.find((id) => id !== ownerId)!;
    assert.ok(ownerId !== undefined, "exactly one eligible main claimed this physical home");
    const originalDigest = readFileSync(join(fixtureLock(fmHome), "digest"), "utf8");
    assert.match(originalDigest, /RUNNER HOME ONLY/);
    assert.match(nativeLock(fmHome, "status").stdout, /held by Pi Pocket runner conversation/);
    const native = nativeLock(fmHome);
    assert.equal(native.status, 1, native.stderr);
    assert.match(native.stderr, /belongs to a Pi Pocket runner conversation/);
    await say(app, rival, "try again after startup");
    assert.equal(fixtureOwner(fmHome), first, "a second main cannot clear an active owner");
    const fork = (await app.commands.fork(ownerId, owner(app), { place: { runner: runner.link.id, cwd: fmHome } })).id;
    await say(app, fork, `take over ${fixtureGeneration(first)}`);
    assert.equal(fixtureOwner(fmHome), first, "a fork does not qualify as a new main");
    assert.equal(readdirSync(join(fmHome, "state")).filter((name) => name.startsWith(".lock.runner-retired-")).length, 0);

    await runner.close();
    await app.close();
    app = await open(data, true);
    apps.push(app);
    assert.equal(fixtureOwner(fmHome), first, "restart while offline does not release");
    await runner.connect(app);
    const state = join(fmHome, "state");
    assert.ok(await monitorTask(app, ownerId));
    const seen = join(state, ".seen-startup-gap_turn-ended");
    writeFileSync(join(state, "startup-gap.turn-ended"), "finished across server restart\n");
    await until(async () => (await monitorTask(app, ownerId))?.state.checkpoint?.misses > 0, "restart pauses the monitor until the owner returns");
    assert.equal(existsSync(seen), false);
    assert.equal(count(await userTexts(app, ownerId), RUNNER_WAKE), 0);
    writeFileSync(join(fmHome, "data", "captain.md"), "SECOND START SENTINEL\n");
    const helper = join(fmHome, "pi-pocket", "runner-owner.sh");
    const currentHelper = readFileSync(helper, "utf8");
    // Simulate the server add-on updating before the runner checkout, as when the two run on different computers.
    writeFileSync(helper, currentHelper.replace("  verify-owner) [", "  verify-owner) exit 2 ;;\n  verify-owner) ["));
    const notices = runnerNotices(app, ownerId, t);
    assert.match(await unattributedRunnerReport(app, ownerId) ?? "", /only the bound Firstmate runner owner/);
    assert.ok(notices().some((notice) => /Firstmate on this computer is out of date/.test(notice)), "an unsupported ownership check tells the owner to update the runner");
    assert.equal(existsSync(seen), false, "an unsupported check does not resume monitoring or grant authority");
    writeFileSync(helper, currentHelper);
    await unattributedRunnerReport(app, ownerId);
    await until(() => existsSync(seen), "a report turn in the owner conversation resumes the same monitor");
    await until(async () => count(await userTexts(app, ownerId), RUNNER_WAKE) === 1, "the retained work wakes the verified owner");
    const presented = await runnerToolCall(app, ownerId, "drain");
    const priorReceipt = runnerReceipt(presented);
    assert.ok(priorReceipt, presented);
    await say(app, rival, "do not steal on reconnect");
    assert.equal(fixtureOwner(fmHome), first);
    assert.equal(readFileSync(join(fixtureLock(fmHome), "digest"), "utf8"), originalDigest, "the same owner got the receipt, not a second startup");
    assert.ok(systemPrompts.some((prompt) => prompt.includes("Startup preview complete.") && prompt.includes("RUNNER HOME ONLY")));

    await app.commands.updateSession(ownerId, owner(app), { archived: true });
    await app.commands.updateSession(ownerId, owner(app), { archived: false });
    await say(app, rival, "the owning session is active again");
    assert.equal(fixtureOwner(fmHome), first, "unarchive cancels automatic handoff");
    await runner.disconnect();
    await app.commands.updateSession(ownerId, owner(app), { archived: true });
    assert.equal(fixtureOwner(fmHome), first, "the archive event does not run a remote release");
    await runner.connect(app);
    assert.equal(fixtureOwner(fmHome), first, "reconnect alone does not run a release");
    await say(app, rival, "start now that the previous owner was archived");
    let successor = rival;
    if (typeof app.linkedSessions.adopt === "function") {
        assert.equal(fixtureOwner(fmHome), first, "a pre-existing rival cannot use automatic adoption");
        successor = await main();
        await say(app, successor, `take over ${fixtureGeneration(first)}`);
    }
    const second = fixtureOwner(fmHome);
    assert.match(second, new RegExp(`\\t${successor}\\t`));
    assert.equal(readFileSync(retiredOwner(fmHome, first), "utf8"), first);
    assert.match(readFileSync(join(fixtureLock(fmHome), "digest"), "utf8"), /SECOND START SENTINEL/);
    assert.match(await runnerToolCall(app, successor, "ack", { receipt: priorReceipt }), /refused/i, "a successor cannot replay the retired generation's receipt");
    assert.ok(lines(join(state, ".wake-queue")).some((row) => row.includes("startup-gap.turn-ended")));
    const oldArgs = first.trimEnd().split("\t").slice(1);
    await until(() => {
        const result = callRunnerOwner(fmHome, "ack", oldArgs, priorReceipt);
        if (result.stdout === "busy\n") return false;
        assert.equal(result.stdout, "changed\n", "a late tool on the retired owner cannot advance the queue");
        return true;
    }, "the retired owner check to acquire the claim mutex");

    const next = await main();
    await say(app, next, `take over ${fixtureGeneration(first)}`);
    assert.equal(fixtureOwner(fmHome), second, "stale takeover cannot release the successor");
    const automatic = await app.commands.submit(next, owner(app), { text: `take over ${fixtureGeneration(second)}`, requestId: crypto.randomUUID() }, "schedule");
    await (await app.harness.submission(automatic.submissionId, context))!.wait(context);
    assert.equal(fixtureOwner(fmHome), second, "an automatic message cannot take over even with the owner's attribution");
    const takeover = `take over ${fixtureGeneration(second)}`;
    await say(app, next, takeover);
    const third = fixtureOwner(fmHome);
    assert.match(third, new RegExp(`\\t${next}\\t`));
    assert.equal(readFileSync(retiredOwner(fmHome, second), "utf8"), second);
    const promptsBeforeReplay = systemPrompts.length;
    await say(app, next, takeover);
    assert.equal(fixtureOwner(fmHome), third, "a repeated input does not create a new claim");
    assert.ok(systemPrompts.slice(promptsBeforeReplay).some((prompt) => prompt.includes("Startup preview complete.")), "a repeated takeover input reads the current owner's receipt");
    assert.equal(await watchTask(app, next), undefined);
    assert.equal(supervisionSessions(app).length, 0);
});

test("a failed runner wake turn leaves the batch pending for a bounded retry", { skip: !runnerCapable, timeout: 60_000 }, async (t) => {
    const fmHome = await home({ runner: true });
    optIn(fmHome);
    const data = mkdtempSync(join(root, "runner-failed-wake-"));
    const retry = process.env.FM_POCKET_RUNNER_RETRY_MS;
    process.env.FM_POCKET_RUNNER_RETRY_MS = "4000";
    const app = await open(data, true).finally(() => {
        if (retry === undefined) delete process.env.FM_POCKET_RUNNER_RETRY_MS;
        else process.env.FM_POCKET_RUNNER_RETRY_MS = retry;
    });
    apps.push(app);
    const runner = await runnerFixture(app, fmHome);
    t.after(runner.close);
    await runner.connect();
    const id = (await app.commands.createSession(owner(app), { cwd: fmHome, runner: runner.link.id })).id;
    await app.commands.configure(id, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
    await say(app, id, "claim the runner home");
    failNextRunnerWake = true;
    t.after(() => { failNextRunnerWake = false; });
    writeFileSync(join(fmHome, "state", "failed-wake.turn-ended"), "fixture work\n");
    const delivered = async () => count(await userTexts(app, id), RUNNER_WAKE);
    await until(async () => !failNextRunnerWake && await delivered() === 1, "failed runner wake turn", LONG);
    const active = (await monitorTask(app, id))?.state.checkpoint?.delivery;
    assert.ok(active, "a failed turn did not discard the pending delivery");
    assert.ok(lines(join(fmHome, "state", ".wake-queue")).some((row) => row.includes("failed-wake.turn-ended")));
    await settle(350);
    assert.equal(await delivered(), 1, "a failed turn is not retried on every poll");
    await until(async () => await delivered() === 2, "retry of the unacknowledged runner wake", LONG);
    const next = (await monitorTask(app, id))?.state.checkpoint?.delivery;
    assert.equal(next?.token, active.token);
    assert.notEqual(next?.requestId, active.requestId);
});

test("a real runner can finish a wake batch with no valid rows", { skip: !runnerCapable, timeout: 60_000 }, async (t) => {
    const fmHome = await home({ runner: true });
    optIn(fmHome);
    const state = join(fmHome, "state");
    const queue = join(state, ".wake-queue");
    const marker = join(state, ".watcher-down");
    rmSync(queue);
    const app = await open(mkdtempSync(join(root, "runner-empty-wake-")), true);
    apps.push(app);
    const runner = await runnerFixture(app, fmHome);
    t.after(runner.close);
    await runner.connect();
    const id = (await app.commands.createSession(owner(app), { cwd: fmHome, runner: runner.link.id })).id;
    await app.commands.configure(id, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
    await say(app, id, "claim the runner home");
    const run = (action: string, args = {}) => runnerToolCall(app, id, action, args);
    const waitForWake = (n: number) => until(async () => count(await userTexts(app, id), RUNNER_WAKE) === n, `runner wake ${n}`, LONG);
    const malformed = "legacy wake without a sequence";
    const presentInvalid = async (n: number) => {
        writeFileSync(queue, `${malformed}\n`);
        await waitForWake(n);
        assert.deepEqual(lines(queue), [malformed], "poll does not retire rows");
        const drained = await run("drain");
        const receipt = runnerReceipt(drained);
        assert.ok(receipt, drained);
        assert.match(drained, /retired 1 unusable queue row/);
        assert.ok(drained.includes(malformed), "the existing repair still reports the row");
        assert.deepEqual(lines(queue), []);
        assert.equal(await run("drain", { receipt }), drained, "the completed presentation replays with its diagnostic");
        return receipt;
    };
    assert.equal(existsSync(marker), false);
    const first = await presentInvalid(1);
    assert.match(await run("ack", { receipt: first }), /acknowledged runner wake/);
    await until(async () => (await monitorTask(app, id))?.state.checkpoint?.delivery === undefined, "empty batch fully handled", LONG);
    assert.match(readFileSync(marker, "utf8"), /^acked:handling:/);

    const second = await presentInvalid(2);
    assert.notEqual(second, first);
    writeFileSync(join(state, "after-empty.turn-ended"), "valid wake after the empty presentation\n");
    await until(() => lines(queue).some((row) => row.includes("\tafter-empty.turn-ended\t")), "later wake queued", LONG);
    const later = lines(queue);
    assert.match(await run("ack", { receipt: second }), /acknowledged runner wake/);
    assert.deepEqual(lines(queue), later, "acknowledging cutoff 0 leaves the later row untouched");
    await waitForWake(3);
    const drained = await run("drain");
    const receipt = runnerReceipt(drained);
    assert.ok(receipt, drained);
    assert.notEqual(receipt, second);
    assert.match(drained, /after-empty\.turn-ended/);
    assert.match(await run("ack", { receipt }), /acknowledged runner wake/);
    assert.deepEqual(lines(queue), []);
});

test("runner helper pages records and refuses an incomplete or oversized drain", { skip: !runnerCapable, timeout: 60_000 }, async () => {
    const fmHome = await home({ runner: true });
    const fields = [crypto.randomUUID(), optIn(fmHome), "51", crypto.randomUUID()];
    const run = (op: string, ...args: string[]) => callRunnerOwner(fmHome, op, fields, args);
    const state = join(fmHome, "state");
    const queue = join(state, ".wake-queue");
    rmSync(queue);
    assert.match(run("claim").stdout, /^started\n/);
    for (let i = 0; i < 18; i++) writeFileSync(join(state, `a-${String(i).padStart(2, "0")}.turn-ended`), `${i}\n`);
    symlinkSync(join(fmHome, "data", "captain.md"), join(state, "z-bad.status"));
    const status = join(state, "z-rotate.status");
    writeFileSync(status, "working: before rotation\n");
    const batch = crypto.randomUUID();
    const obs = run("poll", batch, "");
    assert.equal(obs.stdout, `ready a-15.turn-ended ${batch} false\n`, obs.stderr);
    assert.equal(lines(queue).length, 16);
    assert.equal(run("poll", crypto.randomUUID(), "a-15.turn-ended").stdout, `ready - ${batch} true\n`);
    assert.equal(lines(queue).length, 18, "a bad record cannot hide later records in a page");
    assert.ok(existsSync(join(state, ".seen-z-rotate_status")));
    assert.equal(existsSync(join(state, ".seen-z-bad_status")), false);
    const replaced = join(state, "replacement");
    writeFileSync(replaced, "needs-decision: after status rotation\n");
    renameSync(replaced, status);
    assert.equal(run("poll", crypto.randomUUID(), "a-15.turn-ended").stdout, `ready - ${batch} true\n`);
    assert.equal(lines(queue).filter((row) => row.includes("\tz-rotate.status\tneeds-decision:")).length, 1);
    rmSync(join(state, "z-bad.status"));
    assert.notEqual(run("ack", batch).status, 0, "a window is not a completed presentation");
    const first = run("drain");
    assert.equal(runnerReceipt(first.stdout), batch, first.stderr);
    assert.match(first.stdout, /a-15\.turn-ended/);
    assert.doesNotMatch(first.stdout, /a-16\.turn-ended/);
    assert.match(run("ack", batch).stdout, /acknowledged/);
    assert.equal(lines(queue).length, 3);
    const tail = crypto.randomUUID();
    assert.match(run("poll", tail, "a-15.turn-ended").stdout, new RegExp(tail));
    assert.match(run("drain").stdout, /after status rotation/);
    assert.match(run("ack", tail).stdout, /acknowledged/);
    assert.deepEqual(lines(queue), []);

    // An interrupted or over-limit render must leave its rows undelivered.
    const row = `1795316400\t20\tcheck\tlong-fixture\t${"x".repeat(34 * 1024)}\n`;
    writeFileSync(queue, row);
    const overflow = crypto.randomUUID();
    assert.match(run("poll", overflow, "a-15.turn-ended").stdout, new RegExp(overflow));
    const large = run("drain");
    assert.notEqual(large.status, 0);
    assert.match(large.stderr, /incomplete|exceeds 32 KiB/);
    assert.equal(runnerReceipt(large.stdout), undefined);
    assert.notEqual(run("ack", overflow).status, 0);
    assert.equal(readFileSync(queue, "utf8"), row);
});

test("parallel runner worker sends wait without holding the claim mutex and recheck Pocket authority", { skip: !runnerCapable, timeout: 75_000 }, async (t) => {
    const fmHome = await home({ runner: true });
    optIn(fmHome);
    const state = join(fmHome, "state");
    const lock = fixtureLock(fmHome);
    const slot = join(lock, "runner-worker-command");
    rmSync(join(state, ".wake-queue"));
    copyFileSync(join(bin, "..", "pi-pocket", "runner-worker.mjs"), join(fmHome, "pi-pocket", "runner-worker.mjs"));
    const app = await open(mkdtempSync(join(root, "runner-wait-worker-")), true);
    const runner = await runnerFixture(app, fmHome);
    t.after(async () => { await runner.close(); await app.close(); });
    await runner.connect();
    const id = (await app.commands.createSession(owner(app), { cwd: fmHome, runner: runner.link.id })).id;
    await app.commands.configure(id, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
    assert.match(await runnerToolCall(app, id, "status"), /^Runner monitoring:/);
    const fields = fixtureOwner(fmHome).trimEnd().split("\t").slice(1);
    const release = join(fmHome, "stub", "release-send");
    const log = join(fmHome, "stub", "send-log");
    const waitingLog = join(fmHome, "stub", "waiting-send");
    const legacyOp = join(fmHome, "stub", "legacy-worker-operation");
    const helper = join(fmHome, "pi-pocket", "runner-owner.sh");
    renameSync(helper, `${helper}.real`);
    writeFileSync(helper, `#!/usr/bin/env bash
if [ "$2" = try-worker-run ]; then
    [ ! -f ${JSON.stringify(legacyOp)} ] || exit 2
    if [ -d ${JSON.stringify(slot)} ]; then printf 'attempt\n' >> ${JSON.stringify(waitingLog)}; fi
fi
exec bash ${JSON.stringify(`${helper}.real`)} "$@"
`);
    writeFileSync(join(fmHome, "bin", "fm-send.sh"), `#!/usr/bin/env bash
if [ "$2" = first ]; then
    printf 'first started\\n' >> ${JSON.stringify(log)}
    for ((i=0; i<200; i++)); do
        [ ! -f ${JSON.stringify(release)} ] || break
        sleep 0.05
    done
    [ -f ${JSON.stringify(release)} ] || exit 1
fi
printf '%s finished\\n' "$2" >> ${JSON.stringify(log)}
`, { mode: 0o700 });
    const registry = join(state, "pocket-bridge", "workers");
    mkdirSync(registry, { recursive: true, mode: 0o700 });
    for (const [task, session] of [["task-first", 100], ["task-second", 101]] as const) {
        writeFileSync(join(state, `${task}.meta`), `backend=pi-pocket\nproject=${fmHome}\nworktree=${fmHome}\npocket_session=${session}\n`);
        writeFileSync(join(registry, `${task}.json`), JSON.stringify({ task, session, cwd: fmHome, home: fmHome, main: Number(id), runnerGeneration: fields[3] }));
    }
    const first = new Promise<void>((resolve, reject) => {
        execFile("bash", [helper, "pi-pocket-runner-v1", "worker-run", fmHome, ...fields,
            crypto.randomUUID(), JSON.stringify({ operation: "send", task: "task-first", args: ["first"] })],
        { cwd: fmHome, env: { HOME: fmHome, PATH: process.env.PATH }, timeout: 25_000 },
        (error, stdout) => error || stdout !== "" ? reject(error ?? new Error(stdout)) : resolve());
    });
    await until(() => lines(log).includes("first started"), "the first send to hold the worker slot", LONG);
    const send = (message: string) => runnerToolCall(app, id, "worker", { operation: "send", task: "task-second", args: [message] });
    const second = send("second");
    try {
        await until(() => lines(waitingLog).length >= 2, "Pocket to retry a contended send", LONG);
        assert.match(callRunnerOwner(fmHome, "verify", fields).stdout, /^ready /, "the monitor can acquire the claim mutex while both sends are pending");
        assert.deepEqual(lines(log), ["first started"]);
    } finally {
        writeFileSync(release, "");
        await Promise.all([first, second]);
    }
    assert.match(await second, /Runner worker operation complete/);
    const expected = ["first started", "first finished", "second finished"];
    assert.deepEqual(lines(log), expected);
    assert.equal(existsSync(slot), false);

    writeFileSync(legacyOp, "");
    assert.match(await send("legacy helper"), /out of date.*Update it before running worker commands/);
    assert.deepEqual(lines(log), expected, "the add-on does not fall back to the old operation");
    rmSync(legacyOp);

    mkdirSync(slot, { mode: 0o700 });
    assert.match(await send("too late"), /Timed out after 15s waiting for runner-worker-command; this operation did not start\./);
    assert.deepEqual(lines(log), expected);
    assert.ok(existsSync(slot));

    const attempts = lines(waitingLog).length;
    const queued = send("revoked");
    await until(() => lines(waitingLog).length > attempts, "the send to wait for the slot before revoking authority", LONG);
    const person = owner(app).id;
    const userById = app.config.userById.bind(app.config);
    const role = t.mock.method(app.config, "userById", (key: string) => {
        const user = userById(key);
        return user?.id === person ? { ...user, role: "member" } : user;
    });
    try {
        assert.match(await queued, /could not verify the home/);
        rmdirSync(slot);
        assert.deepEqual(lines(log), expected, "revoked authority stops the wait without starting the command");
    } finally {
        role.mock.restore();
    }
});

test("runner helper fences legacy, unsafe and interrupted owners", { skip: !runnerCapable, timeout: 30_000 }, async () => {
    const fmHome = await home({ runner: true });
    const homeId = optIn(fmHome);
    const install = crypto.randomUUID();
    const first = [install, homeId, "41", crypto.randomUUID()];
    const next = [install, homeId, "42", crypto.randomUUID()];
    const lock = fixtureLock(fmHome);
    const owner = join(lock, "owner");
    const start = join(fmHome, "bin", "fm-session-start.sh");
    const originalStart = readFileSync(start, "utf8");
    writeFileSync(start, "#!/usr/bin/env bash\nprintf 'old read-only digest\\n'\n");
    assert.equal(callRunnerOwner(fmHome, "claim", first).stdout, "invalid-home\n", "never claim with an old startup script");
    assert.equal(existsSync(lock), false);
    writeFileSync(start, originalStart);
    const foreign = `${process.pid}\n`;
    writeFileSync(lock, foreign);
    assert.equal(callRunnerOwner(fmHome, "claim", first).stdout, "foreign\n");
    assert.equal(readFileSync(lock, "utf8"), foreign, "a live PID, including a reused PID, is not retired");
    const probe = join(fmHome, "probe.cjs");
    writeFileSync(probe, "process.kill = () => { throw Object.assign(new Error('permission denied'), {code: 'EPERM'}); };\n");
    const exited = spawnSync("bash", ["-c", "exit 0"]);
    assert.equal(exited.status, 0);
    const legacy = `${exited.pid}\n`;
    writeFileSync(lock, legacy);
    assert.equal(callRunnerOwner(fmHome, "claim", first, undefined, { NODE_OPTIONS: `--require=${probe}` }).stdout, "foreign\n");
    assert.equal(readFileSync(lock, "utf8"), legacy);
    assert.equal(callRunnerOwner(fmHome, "claim", first, ["pi-pocket-runner-v1", ...next].join("\t")).stdout, "foreign\n", "an explicit handoff is not authority to retire a legacy lock");
    writeFileSync(lock, `${exited.pid}\nforeign\n`);
    assert.equal(callRunnerOwner(fmHome, "claim", first).stdout, "foreign\n");
    writeFileSync(lock, legacy);
    const claimed = callRunnerOwner(fmHome, "claim", first);
    assert.match(claimed.stdout, /^started\n/);
    const saved = readdirSync(join(fmHome, "state")).filter((name) => name.startsWith(".lock.legacy-dead-"));
    assert.equal(saved.length, 1);
    assert.match(saved[0], /^\.lock\.legacy-dead-[0-9]{8}T[0-9]{6}Z\./);
    assert.equal(readFileSync(join(fmHome, "state", saved[0]), "utf8"), legacy);
    assert.match(claimed.stdout, new RegExp(saved[0].replaceAll(".", "\\.")));
    const library = join(fmHome, "bin", "fm-session-lock-lib.sh");
    const currentLibrary = readFileSync(library, "utf8");
    writeFileSync(library, `${currentLibrary}\nunset -f fm_pocket_runner_start_settled fm_pocket_runner_start_complete\n`);
    assert.equal(callRunnerOwner(fmHome, "recover", first).stdout, "invalid-home\n", "partial updates cannot retire a settled lock");
    assert.equal(fixtureOwner(fmHome), ["pi-pocket-runner-v1", ...first].join("\t") + "\n");
    writeFileSync(library, currentLibrary);
    renameSync(lock, join(fmHome, "state", "initial-lock"));
    mkdirSync(lock);
    writeFileSync(owner, "unrecognized lock\n");
    assert.equal(callRunnerOwner(fmHome, "claim", first).stdout, "foreign\n");
    const version = "pi-pocket-runner-v1";
    const interrupted = [version, ...first].join("\t") + "\n";
    writeFileSync(owner, interrupted.replace("\t41\t", "\t4\0" + "1\t"));
    assert.equal(callRunnerOwner(fmHome, "claim", first).stdout, "foreign\n", "malformed owner data cannot authorize a replay");
    writeFileSync(owner, interrupted);
    assert.equal(callRunnerOwner(fmHome, "claim", first).stdout, "incomplete\n", "no blind retry after an interruption");
    assert.equal(callRunnerOwner(fmHome, "claim", next, interrupted).stdout, "incomplete\n", "no automatic release without proof of quiescence");
    assert.equal(fixtureOwner(fmHome), interrupted);
    assert.equal(callRunnerOwner(fmHome, "recover", next).status, 1, "local recovery cannot name the wrong generation");
    assert.equal(callRunnerOwner(fmHome, "recover", first).stdout, "recovered\n");
    assert.equal(readFileSync(retiredOwner(fmHome, interrupted), "utf8"), interrupted);
    assert.equal(callRunnerOwner(fmHome, "claim", first).stdout, "retired\n", "a delayed claim cannot reacquire after release");

    // A synchronous bootstrap refusal is incomplete, but records that all
    // foreground startup work stopped. Only the exact predecessor can retire it.
    const unsafe = join(fmHome, "state", "unsafe.meta");
    symlinkSync(join(fmHome, "data", "captain.md"), unsafe);
    assert.equal(callRunnerOwner(fmHome, "claim", next).stdout, "incomplete\n");
    assert.equal(existsSync(join(lock, "digest")), false);
    assert.equal(readFileSync(join(lock, "settled"), "utf8"), `${next.at(-1)}\n`);
    const stopped = fixtureOwner(fmHome);
    rmSync(unsafe);
    const replacement = [install, homeId, "43", crypto.randomUUID()];
    assert.match(callRunnerOwner(fmHome, "claim", replacement, stopped).stdout, /^started\n/);
    assert.equal(readFileSync(retiredOwner(fmHome, stopped), "utf8"), stopped);
    renameSync(lock, join(fmHome, "state", "completed-fixture"));
    symlinkSync(join(fmHome, "stub"), lock);
    assert.equal(callRunnerOwner(fmHome, "claim", next).stdout, "foreign\n", "a symlink is never a runner lock");
    rmSync(lock);
    writeFileSync(join(fmHome, ".fm-secondmate-home"), "secondmate\n");
    assert.equal(callRunnerOwner(fmHome, "claim", next).stdout, "invalid-home\n");
    assert.equal(existsSync(lock), false);

    // Exercise both acquisition paths against the same legacy lock and mutex.
    const shared = await home({ runner: true });
    const sharedId = optIn(shared);
    const legacyPid = spawnSync("bash", ["-c", "exit 0"]).pid;
    writeFileSync(fixtureLock(shared), `${legacyPid}\n`);
    const racer = [install, sharedId, "44", crypto.randomUUID()];
    const compete = (script: string, args: string[], env = {}) => new Promise<{ code: number; out: string }>((resolve) => {
        execFile("bash", [join(shared, script), ...args], { cwd: shared, timeout: 12000,
            env: { HOME: shared, PATH: process.env.PATH, FM_HOME: shared, ...env } },
            (error, out) => resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : -1, out }));
    });
    const [runner, native] = await Promise.all([
        compete("pi-pocket/runner-owner.sh", [version, "claim", shared, ...racer]),
        compete("bin/fm-lock.sh", [], { FM_PI_POCKET_SERVER_PID: String(process.pid), FM_PI_POCKET_CONVERSATION: "native-race" }),
    ]);
    const runnerWon = runner.code === 0 && runner.out.startsWith("started\n");
    assert.notEqual(runnerWon, native.code === 0, "only one contender may claim the home");
    assert.equal(runnerWon ? fixtureOwner(shared) : readFileSync(fixtureLock(shared), "utf8"),
        runnerWon ? [version, ...racer].join("\t") + "\n" : `${process.pid}\n`);
});

test("Pocket Calm defaults to on and its shared toggle persists across a server restart", { timeout: 60_000 }, async () => {
    const dataDir = join(root, "calm-data");
    const { app, id, fmHome } = await started(dataDir);
    const legacy = join(fmHome, "config", "calm");
    mkdirSync(dirname(legacy));
    writeFileSync(legacy, "off\n");
    const server = await serveFixture(app);
    try {
        assert.deepEqual(await readCalm(app, server.base), { calm: true });
        const textsBefore = (await userTexts(app, id)).length;
        const turnedOff = await toggleCalm(app, id);
        assert.equal(turnedOff.status, "done");
        assert.equal(turnedOff.type, "toast");
        assert.equal(turnedOff.message, "Calm off");
        assert.deepEqual(await readCalm(app, server.base), { calm: false });
        assert.equal((await userTexts(app, id)).length, textsBefore, "/firstmate-calm does not add a transcript row");
    } finally {
        await server.close();
        await app.close();
    }
    const restarted = await open(dataDir, true);
    apps.push(restarted);
    const reopened = await serveFixture(restarted);
    try {
        assert.deepEqual(await readCalm(restarted, reopened.base), { calm: false });
        assert.equal((await toggleCalm(restarted, id)).message, "Calm on");
        assert.deepEqual(await readCalm(restarted, reopened.base), { calm: true });
        assert.equal(readFileSync(legacy, "utf8"), "off\n");
    } finally {
        await reopened.close();
    }
});

// ---------------------------------------------------------------------------------------------------------------
// Pocket workers

const NUDGE = "Firstmate: the Pi Pocket server restarted while you were working";
const FENCE = "a request, not an order";

/** A started main session that holds the lock, serves the worker bridge, and may start workers on faux/faux-1. */
async function workerMain(ctx?: Awaited<ReturnType<typeof started>>) {
    ctx ??= await started();
    await ctx.app.setSubagentModels(owner(ctx.app), ["faux/faux-1"]);
    await say(ctx.app, ctx.id, "start firstmate");
    await bridgeUp(ctx.fmHome, ctx.id);
    await readBridgeToken(ctx.app, ctx.id);

    return ctx;
}

async function idle(app: App, session: number): Promise<void> {
    await (await app.harness.conversation(session, context))!.waitForIdle(context);
}

async function handoffApp(enable: boolean) {
    const dataDir = mkdtempSync(join(root, "handoff-fixture-"));
    const replace = new Set<(event: FixtureReplacement) => unknown>();
    const { LinkedSessionPeersDoc } = await import(join(checkout, "src", "server", "docs.ts"));
    const move = (from: number, to: number, children: number[]) => app.commit(async (tx): Promise<FixtureReceipt> => {
        const { items } = await app.sessionsIn(tx);
        if (!items[from].archived || items[to].archived) return null;
        const prior = await tx.doc(LinkedSessionPeersDoc, from);
        const next = await tx.doc(LinkedSessionPeersDoc, to);
        const moved: NonNullable<FixtureReceipt> = [];
        for (const session of children) {
            const link = items[session]?.linkedFrom;
            assert.ok(link?.id === from || link?.id === to, "only a recorded child can move");
            items[session].linkedFrom = { ...link, id: to };
            const address = Object.keys(prior.peers).findLast((key) => prior.peers[key] === session)!;
            assert.ok(address);
            next.peers[address] = session;
            moved.push({ session, address });
        }
        return moved;
    }, context);
    const receipts = new Map<string, NonNullable<FixtureReceipt>>();
    const fixture: HandoffFixture = {
        replace,
        async adopt(to, { from, workers, replayOnly }, key) {
            const previous = receipts.get(key);
            if (previous !== undefined || replayOnly) return previous ?? null;
            const receipt = await move(from, to, workers.map(({ session }) => session));
            if (receipt !== null) receipts.set(key, receipt);
            return receipt;
        },
    };
    fakeHandoffs.set(dataDir, fixture);
    const app = await open(dataDir, enable, true);
    const replaced = async (from: number, to: number, children: number[]) => {
        if (replace.size === 0) return;
        await move(from, to, children);
        for (const emit of replace) await emit({ from, to, by: owner(app).id });
    };
    return { app, dataDir, replace, replaced, fixture };
}

async function handoffMain() {
    const fmHome = await home();
    const fixture = await handoffApp(true);
    const { app } = fixture;
    apps.push(app);
    const id = await newSession(app, fmHome);
    await workerMain({ app, fmHome, id });
    const record = join(fmHome, "state", ".pocket-branch");
    await until(() => readJsonFile(record)?.branch > 0, "the original supervision branch", LONG);
    return { ...fixture, fmHome, id, branch: readJsonFile(record).branch };
}

const localPocketLock = (home: string) => readFileSync(join(home, "state", ".lock-session"), "utf8").trim();

async function undoLast(app: App, from: number) {
    const page = await app.commit((tx) => tx.scanEntries({ conversationId: from }, 200), context);
    const last = page.items.find((entry) => entry.kind === "pi.user");
    assert.ok(last, "Undo needs an actual stored user message");
    return (await app.commands.undo(from, owner(app), { entryId: Number(last.id) })).id;
}

test("Undo hands the lock, branch and live worker over to the proven replacement", { timeout: 75_000 }, async () => {
    const { app, fmHome, id, replaced, branch } = await handoffMain();
    const wt = worktree("handoff-undo-worker");
    const worker = await spawnWorker(fmHome, id, "undo-worker", wt);
    await idle(app, worker);
    await say(app, id, "the newest message for Undo");
    await idle(app, id);
    const ordinaryFork = (await app.commands.fork(id, owner(app), {})).id;
    const successor = await undoLast(app, id);
    await replaced(id, successor, [branch, worker]);
    await until(() => localPocketLock(fmHome) === `pi-pocket:${successor}` && !existsSync(join(fmHome, "state", ".pocket-handoff.json")),
        "handoff to finish without sending the draft", LONG);
    assert.equal(workerRecord(fmHome, "undo-worker").main, successor);
    assert.equal(readJsonFile(join(fmHome, "state", ".pocket-branch")).main, successor);
    await bridgeUp(fmHome, successor);
    assert.ok(await watchTask(app, successor), "the replacement gets a watcher without sending the draft");
    await say(app, ordinaryFork, "an ordinary fork cannot take over");
    assert.equal(localPocketLock(fmHome), `pi-pocket:${successor}`);
    await say(app, successor, "continue supervision here");
    for (const args of [["send", "--text", "work for a long time"], ["interrupt"], ["kill"]]) {
        const result = await bridgeCall(fmHome, successor, [...args, "--session", String(worker)]);
        assert.equal(result.code, 0, `${args[0]}: ${result.out}${result.err}`);
    }
    assert.equal(app.sessionMeta(worker)?.archived, true);
    assert.notEqual(await spawnWorker(fmHome, successor, "undo-worker", wt), worker);
});

test("local Undo recovers its background tasks after the owner records move", { timeout: 75_000 }, async (t) => {
    const { app, dataDir, fmHome, id, branch, replaced } = await handoffMain();
    const worker = await spawnWorker(fmHome, id, "undo-resume", worktree("undo-resume"));
    await idle(app, worker);
    await say(app, id, "message to Undo before restarting Pocket");
    await idle(app, id);
    const transaction = await app.harness.commit((tx) => Object.getPrototypeOf(tx), context);
    const createTask = transaction.createTask;
    const fault = t.mock.method(transaction, "createTask", function (task, ...args) {
        if (task.definition.name === "x.firstmate.pocket-bridge") throw new Error("fixture stopped before saving the successor's bridge task");
        return createTask.call(this, task, ...args);
    });
    const to = await undoLast(app, id);
    await replaced(id, to, [branch, worker]);
    await until(() => fault.mock.calls.some(({ error }) => error?.message === "fixture stopped before saving the successor's bridge task"),
        "the successor's bridge task commit to refuse", LONG);
    const pending = join(fmHome, "state", ".pocket-handoff.json");
    assert.equal(readJsonFile(pending)?.recordsReady, true, "handoff is not complete until both background tasks exist");
    assert.equal(localPocketLock(fmHome), `pi-pocket:${to}`);
    assert.equal(workerRecord(fmHome, "undo-resume").main, to);
    assert.ok(await watchTask(app, to));
    assert.equal(await bridgeTask(app, to), undefined);
    await app.close();
    fault.mock.restore();
    const restarted = await open(dataDir, true, true);
    apps.push(restarted);
    await bridgeUp(fmHome, to);
    assert.equal(localPocketLock(fmHome), `pi-pocket:${to}`, "the predecessor does not reclaim the lock on restart");
    assert.ok(!existsSync(pending), "recovery completed without an owner message or a replacement event replay");
    const delivered = await bridgeCall(fmHome, to, ["send", "--session", String(worker), "--text", "continue after restart"]);
    assert.equal(delivered.code, 0, `${delivered.out}${delivered.err}`);
});

test("plain archive admits only a new owner session and moves the recorded workers and branch", { timeout: 75_000 }, async () => {
    const { app, fmHome, id, replace } = await handoffMain();
    const branchPath = join(fmHome, "state", ".pocket-branch");
    const { address, ...legacy } = readJsonFile(branchPath) as BranchRecord;
    assert.ok(address, "a new branch records Pocket's link address");
    writeFileSync(branchPath, JSON.stringify(legacy));
    const worker = await spawnWorker(fmHome, id, "archive-worker", worktree("handoff-archive-worker"));
    await idle(app, worker);
    const sibling = await newSession(app, fmHome);
    // A replacement event attributed to anyone but the owner gives the sibling no authority.
    for (const emit of replace) await emit({ from: id, to: sibling, by: "not-an-owner" });
    await app.commands.updateSession(id, owner(app), { archived: true });
    await say(app, sibling, "existing sibling cannot claim an archived home");
    assert.equal(localPocketLock(fmHome), `pi-pocket:${id}`);
    const eligibleButTooLate = await newSession(app, fmHome);
    await app.commands.updateSession(id, owner(app), { archived: false });
    await say(app, eligibleButTooLate, "unarchive restores the original");
    assert.equal(localPocketLock(fmHome), `pi-pocket:${id}`);
    assert.equal(workerRecord(fmHome, "archive-worker").main, id);
    await app.commands.updateSession(id, owner(app), { archived: true });
    const ordinaryFork = (await app.commands.fork(sibling, owner(app), {})).id;
    await say(app, ordinaryFork, "a regular fork cannot claim");
    assert.equal(localPocketLock(fmHome), `pi-pocket:${id}`);
    const successor = await newSession(app, fmHome);
    await say(app, successor, "claim archived firstmate");
    assert.equal(localPocketLock(fmHome), `pi-pocket:${successor}`);
    assert.deepEqual(readJsonFile(branchPath), { ...legacy, main: successor, address }, "the existing supervision session moves by ID and saves its verified address");
    assert.ok((await app.linkedSessions.list(successor)).some((row) => row.address === address));
    assert.equal(workerRecord(fmHome, "archive-worker").main, successor);
    await bridgeUp(fmHome, successor);
    const killed = await bridgeCall(fmHome, successor, ["kill", "--session", String(worker)]);
    assert.equal(killed.code, 0, `${killed.out}${killed.err}`);
});

/** Archive main, then restart Pocket as a new server process: the lock still names the old, now dead, server. */
async function archiveAndRestart() {
    const main = await handoffMain();
    const { app, dataDir, fmHome, id } = main;
    const worker = await spawnWorker(fmHome, id, "restart-archive", worktree("restart-archive"));
    await idle(app, worker);
    await app.commands.updateSession(id, owner(app), { archived: true });
    await app.close();
    writeFileSync(join(fmHome, "state", ".lock"), `${String(spawnSync("bash", ["-c", "exit 0"]).pid)}\n`);
    const restarted = await open(dataDir, true, true);
    apps.push(restarted);
    return { ...main, app: restarted, worker };
}

async function assertAdopted(app: App, fmHome: string, from: number, to: number, branch: number, worker: number) {
    const state = join(fmHome, "state");
    await until(() => !existsSync(join(state, ".pocket-handoff.json")), "the handoff to finish", LONG);
    assert.equal(localPocketLock(fmHome), `pi-pocket:${to}`);
    assert.equal(readFileSync(join(state, ".lock"), "utf8").trim(), String(process.pid));
    assert.equal(workerRecord(fmHome, "restart-archive").main, to);
    assert.equal(readJsonFile(join(state, ".pocket-branch")).main, to);
    assert.equal(app.sessionMeta(worker)?.linkedFrom?.id, to);
    assert.equal(app.sessionMeta(branch)?.linkedFrom?.id, to);
    assert.ok(await watchTask(app, to), "the new main runs the watcher");
    await bridgeUp(fmHome, to);
    const delivered = await bridgeCall(fmHome, to, ["send", "--session", String(worker), "--text", "continue under the new main"]);
    assert.equal(delivered.code, 0, `${delivered.out}${delivered.err}`);
    const refused = await bridgeCall(fmHome, from, ["send", "--session", String(worker), "--text", "the archived main"]);
    assert.notEqual(refused.code, 0, "the archived main no longer directs the worker");
}

test("an archive before a Pocket restart still hands the workers and branch to the next owner session", { timeout: 90_000 }, async () => {
    const { app, fmHome, id, branch, worker } = await archiveAndRestart();
    const successor = await newSession(app, fmHome);
    await say(app, successor, "supervise the archived home");
    await assertAdopted(app, fmHome, id, successor, branch, worker);
});

test("a new owner session that already reclaimed the stale lock still adopts the archived main's workers", { timeout: 90_000 }, async () => {
    const { app, fmHome, id, branch, worker } = await archiveAndRestart();
    const successor = await newSession(app, fmHome);
    // The session start reclaims a dead server's lock by itself, before any handoff moved the workers.
    const reclaimed = spawnSync("bash", [join(fmHome, "bin", "fm-lock.sh")], {
        cwd: fmHome, encoding: "utf8", timeout: 5000,
        env: { HOME: fmHome, PATH: process.env.PATH, FM_HOME: fmHome,
            FM_PI_POCKET_SERVER_PID: String(process.pid), FM_PI_POCKET_CONVERSATION: String(successor) },
    });
    assert.equal(reclaimed.status, 0, reclaimed.stderr);
    assert.equal(localPocketLock(fmHome), `pi-pocket:${successor}`);
    assert.equal(workerRecord(fmHome, "restart-archive").main, id);
    // An unrelated owner session after the archive is not the lock holder, so it cannot take the workers.
    const sibling = await newSession(app, fmHome);
    await say(app, sibling, "a sibling cannot take over");
    assert.equal(localPocketLock(fmHome), `pi-pocket:${successor}`);
    assert.equal(workerRecord(fmHome, "restart-archive").main, id);
    await say(app, successor, "supervise the archived home");
    await assertAdopted(app, fmHome, id, successor, branch, worker);
});

/** The session start reclaims a dead server's lock by itself, before any handoff moved the workers. */
function reclaimLock(fmHome: string, id: number) {
    writeFileSync(join(fmHome, "state", ".lock"), `${String(spawnSync("bash", ["-c", "exit 0"]).pid)}\n`);
    const reclaimed = spawnSync("bash", [join(fmHome, "bin", "fm-lock.sh")], {
        cwd: fmHome, encoding: "utf8", timeout: 5000,
        env: { HOME: fmHome, PATH: process.env.PATH, FM_HOME: fmHome,
            FM_PI_POCKET_SERVER_PID: String(process.pid), FM_PI_POCKET_CONVERSATION: String(id) },
    });
    assert.equal(reclaimed.status, 0, reclaimed.stderr);
    assert.equal(localPocketLock(fmHome), `pi-pocket:${id}`);
}

/**
 * An older drop-in was loaded when the owner made the new session and archived the old main, then Pocket restarted:
 * the saved observations name neither. The new session's start already reclaimed the dead server's lock.
 */
async function missedArchive(archive: boolean) {
    const main = await handoffMain();
    const { app, dataDir, fmHome, id } = main;
    const worker = await spawnWorker(fmHome, id, "restart-archive", worktree("missed-archive"));
    await idle(app, worker);
    const successor = await newSession(app, fmHome);
    await idle(app, id);
    const fork = (await app.commands.fork(id, owner(app), {})).id;
    if (archive) await app.commands.updateSession(id, owner(app), { archived: true });
    await app.close();
    writeFileSync(join(dataDir, "firstmate-handoff-observations.json"), `${JSON.stringify({ roots: {}, archives: {} })}\n`);
    writeFileSync(join(fmHome, "state", ".lock"), `${String(spawnSync("bash", ["-c", "exit 0"]).pid)}\n`);
    const restarted = await open(dataDir, true, true);
    apps.push(restarted);
    return { ...main, app: restarted, worker, successor, fork };
}

const unmoved = (app: App, fmHome: string, id: number, holder: number, branch: number, worker: number) => {
    assert.equal(localPocketLock(fmHome), `pi-pocket:${holder}`);
    assert.equal(workerRecord(fmHome, "restart-archive").main, id);
    assert.equal(app.sessionMeta(worker)?.linkedFrom?.id, id);
    assert.equal(app.sessionMeta(branch)?.linkedFrom?.id, id);
    assert.ok(!existsSync(join(fmHome, "state", ".pocket-handoff.json")));
};

test("the lock holder adopts an archived main's workers when the drop-in missed the archive and its own creation", { timeout: 90_000 }, async () => {
    const { app, fmHome, id, branch, worker, successor, fixture } = await missedArchive(true);
    reclaimLock(fmHome, successor);
    // A stale record names a newer main, so it goes first. Pocket refuses it for a reason other than its archive.
    const stale = Number(await newSession(app, fmHome));
    const workers = join(fmHome, "state", "pocket-bridge", "workers");
    writeFileSync(join(workers, "stale-main.json"), JSON.stringify({ ...workerRecord(fmHome, "restart-archive"), task: "stale-main", main: stale, session: 999_999 }));
    const asked: number[] = [];
    fixture.aroundAdoption = async (call, _to, request) => {
        if (request.replayOnly === true) return call();
        asked.push(request.from);
        if (request.from === stale) throw Object.assign(new Error("The owner must have started both leads."), { status: 403 });
        return call();
    };
    await say(app, successor, "supervise the archived home");
    await assertAdopted(app, fmHome, id, successor, branch, worker);
    assert.deepEqual(asked, [stale, id], "the refused stale main does not hide the archived one in the same message");
});

test("a missed-archive takeover waits until Pocket says the old main is archived", { timeout: 90_000 }, async () => {
    const { app, fmHome, id, branch, worker, successor, fixture } = await missedArchive(false);
    reclaimLock(fmHome, successor);
    let refused = 0;
    fixture.aroundAdoption = async (call) => {
        try {
            return await call();
        } catch (error) {
            refused += 1;
            throw error;
        }
    };
    await say(app, successor, "the old main is still active");
    await say(app, successor, "still active");
    unmoved(app, fmHome, id, successor, branch, worker);
    assert.equal(refused, 1, "a refused main is not asked again until it is archived");
    delete fixture.aroundAdoption;
    // Meanwhile the lock holder started its own supervision session, so only the workers wait to move.
    const own = readJsonFile(join(fmHome, "state", ".pocket-branch"));
    assert.equal(own.main, successor);
    await app.commands.updateSession(id, owner(app), { archived: true });
    await say(app, successor, "now take over");
    await until(() => workerRecord(fmHome, "restart-archive").main === successor, "the worker to move", LONG);
    assert.equal(app.sessionMeta(worker)?.linkedFrom?.id, successor);
    assert.deepEqual(readJsonFile(join(fmHome, "state", ".pocket-branch")), own, "the holder keeps its own supervision session");
    await until(() => !existsSync(join(fmHome, "state", ".pocket-handoff.json")), "the handoff to finish", LONG);
    await bridgeUp(fmHome, successor);
    const delivered = await bridgeCall(fmHome, successor, ["send", "--session", String(worker), "--text", "continue under the new main"]);
    assert.equal(delivered.code, 0, `${delivered.out}${delivered.err}`);
});

test("a fork or a linked session that holds the lock cannot adopt a missed archive", { timeout: 90_000 }, async () => {
    const { app, fmHome, id, branch, worker, fork } = await missedArchive(true);
    reclaimLock(fmHome, fork);
    await say(app, fork, "a fork cannot take over");
    unmoved(app, fmHome, id, fork, branch, worker);
    reclaimLock(fmHome, worker);
    await say(app, worker, "a linked worker cannot take over");
    unmoved(app, fmHome, id, worker, branch, worker);
});

test("an archived main's watcher waits after a restart until a successor takes the lock", { timeout: 90_000 }, async () => {
    const { app, fmHome, id } = await archiveAndRestart();
    await until(async () => (await watchTask(app, id))?.state.checkpoint !== undefined, "the recovered watcher", LONG);
    // The lock still names the archived main under a stopped server. Only a successor's claim ends its watcher, so an
    // unarchive first can resume it. This reopen keeps the process, so the restart's lock re-take cannot run here.
    await new Promise((resolve) => setTimeout(resolve, 7000));
    assert.notEqual((await watchTask(app, id))?.state.status, "terminal", "no successor took the lock, so the watcher waits");
    assert.equal(localPocketLock(fmHome), `pi-pocket:${id}`);
});

test("a restart keeps an unarchived main and an earlier session out of the archive handoff", { timeout: 90_000 }, async () => {
    const { app, dataDir, fmHome, id } = await handoffMain();
    const worker = await spawnWorker(fmHome, id, "restart-unarchived", worktree("restart-unarchived"));
    await idle(app, worker);
    const earlier = await newSession(app, fmHome);
    await app.commands.updateSession(id, owner(app), { archived: true });
    await app.close();
    const restarted = await open(dataDir, true, true);
    apps.push(restarted);
    await say(restarted, earlier, "a session from before the archive cannot claim");
    assert.equal(localPocketLock(fmHome), `pi-pocket:${id}`);
    assert.equal(workerRecord(fmHome, "restart-unarchived").main, id);
    await restarted.commands.updateSession(id, owner(restarted), { archived: false });
    await restarted.close();
    const again = await open(dataDir, true, true);
    apps.push(again);
    const later = await newSession(again, fmHome);
    await say(again, later, "the old main is back");
    assert.equal(localPocketLock(fmHome), `pi-pocket:${id}`);
    assert.equal(workerRecord(fmHome, "restart-unarchived").main, id);
});

test("a single-child Pocket host is not sent a batch from a server-local home", { timeout: 75_000 }, async () => {
    const { app, fmHome, id, fixture } = await handoffMain();
    let probes = 0;
    let batches = 0;
    fixture.probeAdoption = async () => {
        probes += 1;
        throw Object.assign(new Error("Name the archived lead and give exactly one worker address or session id."), { status: 400 });
    };
    fixture.aroundAdoption = async () => {
        batches += 1;
        throw Object.assign(new Error("Name the archived lead and give exactly one worker address or session id."), { status: 400 });
    };
    await app.commands.updateSession(id, owner(app), { archived: true });
    const to = await newSession(app, fmHome);
    await say(app, to, "try to claim the archived home on an older host");
    assert.equal(batches, 0, "a single-worker API must never get a batch request");
    assert.equal(probes, 1);
    assert.equal(localPocketLock(fmHome), `pi-pocket:${id}`);
    assert.ok(!existsSync(join(fmHome, "state", ".pocket-handoff.json")));
});

test("local handoff preserves the owner when the mutex refuses or unarchive wins", { timeout: 90_000 }, async () => {
    const { app, fmHome, id, branch, fixture } = await handoffMain();
    const state = join(fmHome, "state");
    const worker = await spawnWorker(fmHome, id, "archive-race", worktree("archive-race"));
    await idle(app, worker);
    const lock = join(fmHome, "bin", "fm-lock.sh");
    renameSync(lock, join(fmHome, "bin", "fixture-real-lock.sh"));
    const entering = join(fmHome, "stub", "handoff-entered");
    writeFileSync(lock, `#!/usr/bin/env bash
if [ "\${1:-}" = pocket-handoff ]; then printf 'entered\\n' >> "$FM_HOME/stub/handoff-entered"; fi
exec "$FM_HOME/bin/fixture-real-lock.sh" "$@"
`, { mode: 0o755 });
    const hold = spawn("bash", ["-c", `. "$1/bin/fm-wake-lib.sh"
mutex="$1/state/.lock.acquire"
fm_lock_try_acquire "$mutex" || exit 1
trap 'fm_lock_release "$mutex"' EXIT
printf 'held\\n'
read -r -t 25 unused || true`, "fixture-lock", fmHome], { stdio: ["pipe", "pipe", "inherit"] });
    hold.stdin.on("error", () => {});
    const released = new Promise((resolve) => hold.once("close", resolve));
    const unchanged = () => {
        assert.equal(localPocketLock(fmHome), `pi-pocket:${id}`);
        assert.equal(workerRecord(fmHome, "archive-race").main, id);
        assert.equal(readJsonFile(join(state, ".pocket-branch")).main, id);
        assert.equal(app.sessionMeta(worker)?.linkedFrom?.id, id);
        assert.equal(app.sessionMeta(branch)?.linkedFrom?.id, id);
        assert.ok(!existsSync(join(state, ".pocket-handoff.json")));
    };
    try {
        assert.equal(await Promise.race([new Promise((resolve) => hold.stdout.once("data", (chunk) => resolve(String(chunk)))), released]), "held\n");
        await app.commands.updateSession(id, owner(app), { archived: true });
        const next = await newSession(app, fmHome);
        await say(app, next, "claim while the mutex is held too long");
        assert.equal(lines(entering).length, 1, "the handoff helper actually encountered the mutex");
        unchanged();
        const waiting = say(app, next, "claim again while waiting for the mutex");
        try {
            await until(() => lines(entering).length === 2, "the second handoff attempt to reach the held mutex", LONG);
            await app.commands.updateSession(id, owner(app), { archived: false });
        } finally {
            hold.stdin.end();
            await waiting;
        }
        unchanged();
    } finally {
        hold.stdin.end();
        await released;
    }

    // Pause at the Pocket call itself: the direct human authority was checked in Firstmate,
    // but Pocket must serialize archive revocation with the whole batch, not with each child.
    await app.commands.updateSession(id, owner(app), { archived: true });
    const next = await newSession(app, fmHome);
    let entered!: () => void;
    let finish!: () => void;
    const enteringBatch = new Promise<void>((resolve) => { entered = resolve; });
    const finishBatch = new Promise<void>((resolve) => { finish = resolve; });
    fixture.aroundAdoption = async (call, to, request) => {
        assert.equal(to, next);
        assert.deepEqual(request.workers.map(({ session }) => session).sort(), [branch, worker].sort());
        entered();
        await finishBatch;
        return call();
    };
    const claiming = say(app, next, "claim before an unarchive at the batch boundary");
    try {
        assert.equal(await Promise.race([enteringBatch.then(() => "batch entered"), claiming.then(() => "turn ended")]), "batch entered");
        await app.commands.updateSession(id, owner(app), { archived: false });
    } finally {
        finish();
        await claiming;
        delete fixture.aroundAdoption;
    }
    unchanged();
    await bridgeUp(fmHome, id);

    // Now let Pocket commit, then drop its reply. An unarchive after that commit
    // does not revoke it. The predecessor's watcher can recover using the saved key.
    await app.commands.updateSession(id, owner(app), { archived: true });
    const destination = await newSession(app, fmHome);
    let lostReply = false;
    let replayed = false;
    fixture.aroundAdoption = async (call, to, request) => {
        assert.equal(to, destination);
        const receipt = await call();
        assert.equal(receipt?.length, 2);
        if (!lostReply) {
            lostReply = true;
            await app.commands.updateSession(id, owner(app), { archived: false });
            throw new Error("fixture lost the successful batch adoption reply");
        }
        assert.equal(request.replayOnly, true);
        replayed = true;
        return receipt;
    };
    try {
        await say(app, destination, "claim before the batch reply is lost");
        await bridgeUp(fmHome, destination);
        assert.ok(lostReply && replayed, "the exact batch receipt was recovered after unarchive");
        assert.equal(localPocketLock(fmHome), `pi-pocket:${destination}`);
        assert.equal(workerRecord(fmHome, "archive-race").main, destination);
        assert.equal(readJsonFile(join(state, ".pocket-branch")).main, destination);
        assert.ok(!existsSync(join(state, ".pocket-handoff.json")));
    } finally {
        delete fixture.aroundAdoption;
    }
});

for (const scenario of ["archived", "unarchived", "preparing"] as const) {
    const title = scenario === "preparing" ? "a legacy runner keeps the journal during a live preparation" :
        `a legacy runner clears an interrupted preparation ${scenario === "unarchived" ? "after unarchive" : "while archived"}`;
    test(title,
        { skip: !runnerCapable, timeout: 75_000 }, async (t) => {
            const fmHome = await home({ runner: true });
            optIn(fmHome);
            rmSync(join(fmHome, "state", ".wake-queue"));
            const helper = join(fmHome, "pi-pocket", "runner-owner.sh");
            const current = join(dirname(helper), "runner-owner-current.sh");
            const trace = join(fmHome, "stub", "legacy-rebind");
            copyFileSync(helper, current);
            writeFileSync(helper, `#!/usr/bin/env bash
case "$2" in
  rebind|rebind-*) printf '%s\\n' "$2" >> ${JSON.stringify(trace)}; exit 2 ;;
esac
exec bash ${JSON.stringify(current)} "$@"
`);
            const { app, dataDir, fixture } = await handoffApp(true);
            const remote = await runnerFixture(app, fmHome);
            t.after(async () => { await remote.close(); await app.close(); });
            await remote.connect();
            const create = async () => {
                const { id } = await app.commands.createSession(owner(app), { cwd: fmHome, runner: remote.link.id });
                await app.commands.configure(id, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
                return id;
            };
            const from = await create();
            assert.match(await runnerToolCall(app, from, "status"), /^Runner monitoring:/);
            const original = fixtureOwner(fmHome);
            await app.commands.updateSession(from, owner(app), { archived: true });
            const to = await create();
            const index = join(dataDir, "firstmate-runner-owners.json");
            await until(() => readJsonFile(index)?.sessions[from]?.archived?.value === true, "the archive to be recorded");
            // Simulate the server losing the call after it saved the preparation, before the old helper replied.
            const saved = readJsonFile(index);
            saved.sessions[from].handoff = { from, to, person: owner(app).id, preparing: "archive" };
            writeFileSync(index, JSON.stringify(saved));
            let adoptions = 0;
            fixture.aroundAdoption = (call) => { adoptions += 1; return call(); };
            if (scenario === "preparing") {
                const fence = join(fixtureLock(fmHome), "runner-handoff");
                const entered = join(fmHome, "stub", "prepare-entered");
                const release = join(fmHome, "stub", "prepare-release");
                writeFileSync(join(fmHome, "pi-pocket", "runner-worker.mjs"), `
import { existsSync, writeFileSync } from "node:fs";
if (process.argv[2] !== "worker-rebind-check") process.exit(2);
writeFileSync(${JSON.stringify(entered)}, "");
while (!existsSync(${JSON.stringify(release)})) await new Promise((resolve) => setTimeout(resolve, 20));
process.stdout.write("[]\\n");
`);
                const [version, installation, homeId, , generation] = original.trimEnd().split("\t");
                // The newer helper is already running, as if the server lost its reply before an on-disk downgrade.
                const prepare = new Promise<{ error: Error | null; stdout: string }>((resolve) => {
                    execFile("bash", [current, version, "rebind-prepare", fmHome, installation, homeId, String(to), generation, original.trimEnd()],
                        { cwd: fmHome, timeout: 15_000, env: { HOME: fmHome, PATH: process.env.PATH } }, (error, stdout) => resolve({ error, stdout }));
                });
                try {
                    await until(() => existsSync(entered), "the current helper to enter preparation under the mutex");
                    assert.ok(existsSync(join(fmHome, "state", ".lock.acquire", "pid")) && !existsSync(fence));
                    await say(app, to, "retry preparation on the older helper before the earlier call finishes");
                    assert.deepEqual(readJsonFile(index).sessions[from].handoff, saved.sessions[from].handoff,
                        "a missing fence is not proof while a prepare still holds the claim mutex");
                } finally {
                    writeFileSync(release, "");
                    await prepare;
                }
                const result = await prepare;
                assert.ifError(result.error);
                assert.equal(result.stdout, "[]\n");
                assert.ok(existsSync(fence), "the outstanding prepare published its fence");
                copyFileSync(current, helper);
                await app.commands.updateSession(from, owner(app), { archived: false });
                assert.match(await runnerToolCall(app, from, "status"), /^Runner monitoring:/);
                assert.ok(!existsSync(fence), "the restored helper reconciled the journal and fence");
            } else if (scenario === "unarchived") {
                await app.commands.updateSession(from, owner(app), { archived: false });
                assert.match(await runnerToolCall(app, from, "status"), /^Runner monitoring:/,
                    "cancelling an unsupported preparation makes the old owner visible on the same turn");
            } else {
                const notices = runnerNotices(app, to, t);
                await say(app, to, "resume the interrupted preparation");
                assert.ok(notices().some((notice) => notice.includes("Firstmate on this computer is out of date")));
                assert.equal(readJsonFile(index).sessions[from].handoff, undefined, "the unsupported prepare leaves no pending handoff");
                await app.commands.updateSession(from, owner(app), { archived: false });
                assert.match(await runnerToolCall(app, from, "status"), /^Runner monitoring:/,
                    "the old owner still works after unarchive");
            }
            assert.deepEqual(lines(trace), [scenario === "unarchived" ? "rebind-cancel" : "rebind-prepare"]);
            assert.equal(adoptions, 0, "the old helper did not prepare any adoption");
            assert.equal(readJsonFile(index).sessions[from].handoff, undefined);
            assert.equal(fixtureOwner(fmHome), original, "clearing the handoff preserves the settled runner owner");
        });
}

test("runner archive handoff falls back only for a single-child Pocket host", { skip: !runnerCapable, timeout: 75_000 }, async (t) => {
    const fmHome = await home({ runner: true });
    optIn(fmHome);
    rmSync(join(fmHome, "state", ".wake-queue"));
    const { app, dataDir, fixture } = await handoffApp(true);
    const remote = await runnerFixture(app, fmHome);
    t.after(async () => { await remote.close(); await app.close(); });
    await remote.connect();
    const create = async () => {
        const { id } = await app.commands.createSession(owner(app), { cwd: fmHome, runner: remote.link.id });
        await app.commands.configure(id, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
        return id;
    };
    let batches = 0;
    const legacy = "Name the archived lead and give exactly one worker address or session id.";
    fixture.probeAdoption = async () => { throw Object.assign(new Error("Give exactly one address or session id for each worker."), { status: 400 }); };
    fixture.aroundAdoption = async () => {
        batches += 1;
        throw Object.assign(new Error(legacy), { status: 400 });
    };
    const from = await create();
    assert.match(await runnerToolCall(app, from, "status"), /^Runner monitoring:/);
    const old = fixtureOwner(fmHome);
    await app.commands.updateSession(from, owner(app), { archived: true });
    const refused = await create();
    const notices = runnerNotices(app, refused, t);
    await say(app, refused, "try a claim when Pocket cannot validate its receipt probe");
    assert.equal(fixtureOwner(fmHome), old, "an unrelated HTTP 400 cannot authorize legacy owner retirement");
    assert.ok(!existsSync(retiredOwner(fmHome, old)));
    assert.ok(notices().some((notice) => notice.includes("Runner ownership or startup is unavailable.")));
    fixture.probeAdoption = async () => { throw Object.assign(new Error(legacy), { status: 400 }); };
    const to = await create();
    await say(app, to, "claim the archived runner home on an older host");
    assert.equal(batches, 0, "legacy handoff must not submit a batch");
    assert.match(fixtureOwner(fmHome), new RegExp(`\\t${to}\\t`));
    assert.notEqual(fixtureGeneration(fixtureOwner(fmHome)), fixtureGeneration(old), "legacy handoff starts a new generation");
    assert.equal(readFileSync(retiredOwner(fmHome, old), "utf8"), old);
    assert.equal(readJsonFile(join(dataDir, "firstmate-runner-owners.json")).sessions[from]?.handoff, undefined);
});

test("a legacy runner preserves Undo across Pocket restart and runner upgrade without rebinding to an archived fork", { skip: !runnerCapable, timeout: 90_000 }, async (t) => {
    const fmHome = await home({ runner: true });
    optIn(fmHome);
    rmSync(join(fmHome, "state", ".wake-queue"));
    copyFileSync(join(bin, "..", "pi-pocket", "runner-worker.mjs"), join(fmHome, "pi-pocket", "runner-worker.mjs"));
    const { app: initial, dataDir, replace, replaced } = await handoffApp(true);
    let app = initial;
    const remote = await runnerFixture(app, fmHome);
    t.after(async () => { await remote.close(); await app.close(); });
    await remote.connect();
    const { id: from } = await app.commands.createSession(owner(app), { cwd: fmHome, runner: remote.link.id });
    await app.commands.configure(from, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
    await say(app, from, "the last runner message before Undo");
    await idle(app, from);
    const old = fixtureOwner(fmHome);
    const helper = join(fmHome, "pi-pocket", "runner-owner.sh");
    const current = join(dirname(helper), "runner-owner-current.sh");
    copyFileSync(helper, current);
    writeFileSync(helper, `#!/usr/bin/env bash
case "$2" in rebind|rebind-*) exit 2 ;; esac
exec bash ${JSON.stringify(current)} "$@"
`);
    const to = replace.size === 0 ? await undoLast(app, from) :
        (await app.commands.fork(from, owner(app), { place: { runner: remote.link.id, cwd: fmHome } })).id;
    if (replace.size > 0) await app.commands.updateSession(from, owner(app), { archived: true });
    await replaced(from, to, []);
    const notices = runnerNotices(app, to, t);
    await say(app, to, "try to finish Undo before the runner update");
    assert.ok(notices().some((notice) => notice.includes("Firstmate on this computer is out of date")));
    const index = join(dataDir, "firstmate-runner-owners.json");
    assert.deepEqual(readJsonFile(index).sessions[from].handoff, { from, to, person: owner(app).id, preparing: "undo" },
        "the proved replacement must survive without a runner fence");
    assert.equal(fixtureOwner(fmHome), old);
    const fence = join(fixtureLock(fmHome), "runner-handoff");
    assert.ok(!existsSync(fence));

    copyFileSync(current, helper);
    const [, installation, homeId, , generation] = old.trimEnd().split("\t");
    const prepared = callRunnerOwner(fmHome, "rebind-prepare", [installation, homeId, String(to), generation], old);
    assert.equal(prepared.stdout, "[]\n", prepared.stderr);
    assert.ok(existsSync(fence), "simulate an upgrade interrupted after the runner fenced the old generation");
    await app.commands.updateSession(to, owner(app), { archived: true });
    await remote.close();
    await app.close();
    app = await open(dataDir, true, true);
    await remote.connect(app);
    const parked = (await app.harness.conversation(from, context))!;
    await (await parked.submit({ type: "input", whenBusy: "followUp", requestId: crypto.randomUUID(),
        content: "[scheduled] check the runner handoff" }, context)).wait(context);
    assert.equal(fixtureOwner(fmHome), old, "an automatic predecessor turn cannot publish the lock to the archived fork");
    assert.ok(!existsSync(fence), "an archived fork does not keep an uncommitted runner fence");
    assert.equal(readJsonFile(index).sessions[from]?.handoff?.to, to, "the original Undo proof stays available");
    assert.equal(readJsonFile(index).sessions[to], undefined);
    await app.commands.updateSession(to, owner(app), { archived: false });
    assert.match(await runnerToolCall(app, to, "status"), /^Runner monitoring:/);
    const { sessions } = readJsonFile(index);
    assert.equal(sessions[from], undefined);
    assert.equal(sessions[to].generation, fixtureGeneration(old));
    assert.equal(fixtureOwner(fmHome), old.replace(`\t${from}\t`, `\t${to}\t`));
    assert.ok(await monitorTask(app, to));
});

test("an archive before the Undo commit keeps the runner, and a committed Undo finishes after a later archive", { skip: !runnerCapable, timeout: 120_000 }, async (t) => {
    const fmHome = await home({ runner: true });
    optIn(fmHome);
    rmSync(join(fmHome, "state", ".wake-queue"));
    copyFileSync(join(bin, "..", "pi-pocket", "runner-worker.mjs"), join(fmHome, "pi-pocket", "runner-worker.mjs"));
    const { app, dataDir, replace, replaced } = await handoffApp(true);
    const remote = await runnerFixture(app, fmHome);
    t.after(async () => { await remote.close(); await app.close(); });
    await remote.connect();
    const { id: from } = await app.commands.createSession(owner(app), { cwd: fmHome, runner: remote.link.id });
    await app.commands.configure(from, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
    await say(app, from, "the last runner message before Undo");
    await idle(app, from);
    const old = fixtureOwner(fmHome);
    const [, installation, homeId, , generation] = old.trimEnd().split("\t");
    const moved = old.replace(`\t${from}\t`, "\tTO\t");
    const stub = join(fmHome, "stub");
    mkdirSync(stub, { recursive: true });
    const helper = join(fmHome, "pi-pocket", "runner-owner.sh");
    const current = join(dirname(helper), "runner-owner-current.sh");
    copyFileSync(helper, current);
    // Hold the server's helper call open, as a slow runner link or a busy claim mutex would.
    writeFileSync(helper, `#!/usr/bin/env bash
stub=${JSON.stringify(stub)}
gate() {
    : > "$stub/$1-entered"
    while [ ! -e "$stub/$1-release" ]; do sleep 0.05; done
    rm -f -- "$stub/$1-release" "$stub/$1-entered"
}
case "$2" in
  rebind-prepare-undo)
    if [ -e "$stub/hold-prepare" ]; then
      rm -f -- "$stub/hold-prepare"
      out=$(bash ${JSON.stringify(current)} "$@") && code=0 || code=$?
      gate prepare
      printf '%s\\n' "$out"
      exit "$code"
    fi ;;
  rebind)
    if [ -e "$stub/hold-rebind" ]; then
      rm -f -- "$stub/hold-rebind"
      gate rebind
      exit 1
    fi ;;
esac
exec bash ${JSON.stringify(current)} "$@"
`);
    const to = replace.size === 0 ? await undoLast(app, from) :
        (await app.commands.fork(from, owner(app), { place: { runner: remote.link.id, cwd: fmHome } })).id;
    if (replace.size > 0) await app.commands.updateSession(from, owner(app), { archived: true });
    await replaced(from, to, []);
    const index = join(dataDir, "firstmate-runner-owners.json");
    const fence = join(fixtureLock(fmHome), "runner-handoff");
    const successor = moved.replace("\tTO\t", `\t${to}\t`);
    const archiveDuring = async (gate: string) => {
        await until(() => existsSync(join(stub, `${gate}-entered`)), `the ${gate} call to be in flight`, LONG);
        await app.commands.updateSession(to, owner(app), { archived: true });
        await until(() => readJsonFile(index)?.sessions[from]?.handoff?.destinationArchive?.value === true,
            "Firstmate to record the archive of the Undo replacement", LONG);
    };

    // Archive wins: Firstmate records the archive before any Undo commit decision.
    writeFileSync(join(stub, "hold-prepare"), "");
    const archiveFirst = say(app, to, "finish Undo while the owner archives it");
    try {
        await archiveDuring("prepare");
        assert.ok(existsSync(fence), "the runner fenced the predecessor for this Undo");
        // An in-flight rebind from an earlier eligibility check reaches the runner now.
        const late = callRunnerOwner(fmHome, "rebind", [installation, homeId, String(to), generation], old);
        assert.equal(late.stdout, "uncommitted\n", late.stderr);
        assert.equal(fixtureOwner(fmHome), old, "an in-flight rebind cannot publish an uncommitted Undo");
    } finally {
        writeFileSync(join(stub, "prepare-release"), "");
        await archiveFirst;
    }
    await idle(app, to);
    assert.equal(fixtureOwner(fmHome), old, "the predecessor keeps the runner");
    assert.ok(!existsSync(fence), "the uncommitted runner fence is released");
    const proof = readJsonFile(index).sessions[from]?.handoff;
    assert.equal(proof?.to, to, "the Undo proof stays available");
    assert.equal(proof?.committed, undefined);
    assert.equal(readJsonFile(index).sessions[to], undefined);

    // Commit wins: a later archive and a lost runner reply cannot revoke it.
    await app.commands.updateSession(to, owner(app), { archived: false });
    writeFileSync(join(stub, "hold-rebind"), "");
    const commitFirst = say(app, to, "finish Undo after unarchive");
    try {
        await until(() => existsSync(join(stub, "rebind-entered")), "the rebind call to be in flight", LONG);
        assert.equal(readJsonFile(index).sessions[from]?.handoff?.committed, true, "Firstmate commits before the runner may publish");
        assert.equal(readFileSync(fence, "utf8"), `${old}${successor}committed\n`, "the runner holds the commit decision");
        await archiveDuring("rebind");
    } finally {
        writeFileSync(join(stub, "rebind-release"), "");
        await commitFirst;
    }
    await idle(app, to);
    assert.equal(fixtureOwner(fmHome), old, "the lost runner reply published nothing");
    assert.equal(callRunnerOwner(fmHome, "rebind-cancel", [installation, homeId, String(to), generation], old).stdout, "committed\n",
        "the runner refuses to release a committed Undo");
    const parked = (await app.harness.conversation(from, context))!;
    await (await parked.submit({ type: "input", whenBusy: "followUp", requestId: crypto.randomUUID(),
        content: "[scheduled] check the runner handoff" }, context)).wait(context);
    assert.equal(fixtureOwner(fmHome), successor, "a retry finishes the committed move");
    assert.ok(!existsSync(fence));
    const { sessions } = readJsonFile(index);
    assert.equal(sessions[from], undefined);
    assert.equal(sessions[to].generation, fixtureGeneration(old));
    assert.equal(sessions[to].archived?.value, true, "the committed successor keeps its later archive");
    await app.commands.updateSession(to, owner(app), { archived: false });
    assert.match(await runnerToolCall(app, to, "status"), /^Runner monitoring:/);
    assert.ok(await monitorTask(app, to));

    // A drop-in older than the Undo commit prepares a plain fence, and its rebind still publishes.
    const later = String(to + 1000);
    assert.equal(callRunnerOwner(fmHome, "rebind-prepare", [installation, homeId, later, generation], successor).stdout, "[]\n");
    assert.equal(callRunnerOwner(fmHome, "rebind", [installation, homeId, later, generation], successor).stdout, "rebound\n");
    assert.equal(fixtureOwner(fmHome), moved.replace("\tTO\t", `\t${later}\t`));
});

test("a runner keeps its generation, worker and owner index across Undo and archive handoffs", { skip: !runnerCapable, timeout: 150_000 }, async (t) => {
    const fmHome = await home({ runner: true });
    optIn(fmHome);
    rmSync(join(fmHome, "state", ".wake-queue"));
    copyFileSync(join(bin, "..", "pi-pocket", "runner-worker.mjs"), join(fmHome, "pi-pocket", "runner-worker.mjs"));
    writeFileSync(join(fmHome, "config", "backend"), "pi-pocket\n");
    const { app: initial, dataDir, replace, replaced, fixture } = await handoffApp(false);
    let app = initial;
    const grants = enableRunnerWorkerGrants(app);
    await app.setExtensionEnabled(owner(app), "firstmate.ts", true);
    const commands = mkdtempSync(join(root, "runner-handoff-commands-"));
    const index = join(dataDir, "firstmate-runner-owners.json");
    const saved = `${index}.fixture-interrupted`;
    const fault = join(fmHome, "stub", "runner-handoff-fault");
    const cancelFault = join(fmHome, "stub", "runner-handoff-cancel-fault");
    const fence = join(fixtureLock(fmHome), "runner-handoff");
    const commandPath = (name: string) => spawnSync("bash", ["-c", 'command -v "$1"', "fixture", name], { encoding: "utf8" }).stdout.trim();
    const mv = commandPath("mv");
    const rm = commandPath("rm");
    assert.ok(mv && rm);
    writeFileSync(join(commands, "rm"), `#!/usr/bin/env bash
set -eu
if [[ \${3:-} = ${JSON.stringify(fence)} ]] && [ -f ${JSON.stringify(cancelFault)} ]; then
    ${JSON.stringify(rm)} "$@" ${JSON.stringify(cancelFault)}
    exit 81
fi
exec ${JSON.stringify(rm)} "$@"
`, { mode: 0o755 });
    writeFileSync(join(commands, "mv"), `#!/usr/bin/env bash
set -eu
if [[ \${2:-} = ${JSON.stringify(join(fmHome, "state", ".lock", "owner.pending."))}* ]] && [ -f ${JSON.stringify(fault)} ]; then
    fault=$(cat ${JSON.stringify(fault)})
    rm ${JSON.stringify(fault)}
    [ "$fault" != refuse ] || exit 81
    ${JSON.stringify(mv)} "$@"
    ${JSON.stringify(mv)} ${JSON.stringify(index)} ${JSON.stringify(saved)}
    mkdir ${JSON.stringify(index)}
    exit 0
fi
exec ${JSON.stringify(mv)} "$@"
`, { mode: 0o755 });
    const remote = await runnerFixture(app, fmHome, commands);
    t.after(async () => { await remote.close(); await app.close(); });
    await remote.connect();
    const create = async () => {
        const { id } = await app.commands.createSession(owner(app), { cwd: fmHome, runner: remote.link.id });
        await app.commands.configure(id, owner(app), { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" });
        return id;
    };
    const id = await create();
    await app.setSubagentModels(owner(app), ["faux/faux-1"]);
    await say(app, id, "start the runner home");
    mkdirSync(join(fmHome, "state", ".watch.lock"));
    const original = fixtureOwner(fmHome);
    const formerSibling = await create();
    const task = "runner-handoff-worker";
    if (grants) {
        const project = join(fmHome, "projects", "fixture-handoff");
        mkdirSync(project, { recursive: true });
        assert.equal(spawnSync("git", ["init", "-q", "-b", "main", project]).status, 0);
        assert.equal(spawnSync("git", ["-C", project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"]).status, 0);
        mkdirSync(join(fmHome, "data", task), { recursive: true });
        writeFileSync(join(fmHome, "data", task, "brief.md"), "# Task\n\nInspect this worktree only.\n");
        const result = await runnerToolCall(app, id, "worker", { operation: "spawn", task, args: [project, "--scout", "--model", "faux/faux-1"] });
        assert.ok(workerRecord(fmHome, task), result);
    } else t.diagnostic("This checkout lacks linked worker grants; tested the runner lock and owner index without a worker.");
    const children = grants ? [workerRecord(fmHome, task).session] : [];
    const checkOwner = async (from: number, to: number) => {
        assert.equal(fixtureOwner(fmHome), original.replace(`\t${id}\t`, `\t${to}\t`), "the exact runner generation stays settled");
        const { sessions } = readJsonFile(index);
        assert.equal(sessions[from], undefined);
        assert.equal(sessions[to].generation, fixtureGeneration(original));
        assert.ok(await monitorTask(app, to), "the new owner receives the durable runner monitor");
        if (grants) {
            assert.equal(workerRecord(fmHome, task).main, to);
            assert.equal(readJsonFile(join(dataDir, "firstmate-runner-workers.json"))[children[0]].main, to);
            assert.ok((await app.linkedSessions.list(to)).some((row) => row.address === workerRecord(fmHome, task).address));
        }
    };
    await say(app, id, "the newest runner message for Undo");
    // The compatibility fixture supplies the replacement event on older Pocket builds without runner Undo.
    const from = replace.size === 0 ? await undoLast(app, id) :
        (await app.commands.fork(id, owner(app), { place: { runner: remote.link.id, cwd: fmHome } })).id;
    if (replace.size > 0) await app.commands.updateSession(id, owner(app), { archived: true });
    await replaced(id, from, children);
    await say(app, from, "continue on the runner after Undo");
    await checkOwner(id, from);
    await app.commands.updateSession(from, owner(app), { archived: true });
    await say(app, formerSibling, "do not claim from a sibling");
    assert.equal(fixtureOwner(fmHome), original.replace(`\t${id}\t`, `\t${from}\t`));
    const next = await create();
    const slot = join(fixtureLock(fmHome), "runner-worker-command");
    mkdirSync(slot, { mode: 0o700 });
    await say(app, next, "do not claim while a lifecycle command holds its slot");
    rmdirSync(slot);
    assert.equal(readJsonFile(index).sessions[from].handoff, undefined, "a busy runner leaves no pending adoption");
    if (grants) assert.equal(app.sessionMeta(children[0])?.linkedFrom?.id, from);

    // Prepare a batch that Pocket never accepted. An automatic turn can check for a receipt, but cannot start adoption.
    const adoptionCalls: { key: string; replayOnly: boolean }[] = [];
    let receipt: FixtureReceipt | undefined;
    fixture.aroundAdoption = async (call, _to, request, key) => {
        adoptionCalls.push({ key, replayOnly: request.replayOnly === true });
        if (!request.replayOnly) throw new Error("fixture: Pocket did not receive the adoption request");
        receipt = await call();
        return receipt;
    };
    let cancelledKey: string;
    try {
        await say(app, next, "prepare a handoff that Pocket does not receive");
        cancelledKey = readJsonFile(index).sessions[from].handoff.adoption.key;
        assert.ok(existsSync(fence), "the original batch has a runner fence");
        writeFileSync(cancelFault, "");
        // A Pocket schedule carries the owner's authority for a receipt read, but no direct owner message event.
        const scheduled = "check pending cancellation";
        await app.commands.schedule(next, owner(app), { text: scheduled, next: app.now() + 1000 });
        await until(async () => (await userTexts(app, next)).some((text) => text.includes(`[scheduled] ${scheduled}`)), "the scheduled cancellation check");
        await idle(app, next);
        const receiptCheck = [{ key: cancelledKey, replayOnly: false }, { key: cancelledKey, replayOnly: true }];
        assert.deepEqual(adoptionCalls, receiptCheck, "the automatic turn can read a receipt, not start adoption");
        assert.equal(receipt, null, "Pocket has no receipt for the interrupted request");
        assert.ok(!existsSync(cancelFault) && !existsSync(fence), "the runner released the fence but did not acknowledge cancellation");
        assert.equal(readJsonFile(index).sessions[from].handoff.cancelling, true, "cancellation was stored before releasing the fence");
        await say(app, next, "finish the interrupted cancellation");
        assert.deepEqual(adoptionCalls, receiptCheck, "an owner turn must not submit the old batch after cancellation starts");
        assert.equal(readJsonFile(index).sessions[from].handoff, undefined);
        assert.equal(fixtureOwner(fmHome), original.replace(`\t${id}\t`, `\t${from}\t`));
        if (grants) assert.equal(app.sessionMeta(children[0])?.linkedFrom?.id, from);
    } finally {
        delete fixture.aroundAdoption;
    }

    let fenced = false;
    fixture.aroundAdoption = async (call, to, request, key) => {
        assert.notEqual(key, cancelledKey, "only a new owner turn can prepare a new batch");
        assert.equal(to, next);
        assert.deepEqual(request.workers.map(({ session }) => session).sort(), [...children].sort());
        const old = fixtureOwner(fmHome).trimEnd().split("\t").slice(1);
        const late = callRunnerOwner(fmHome, "try-worker-run", old, [crypto.randomUUID(), JSON.stringify({ operation: "spawn", task, args: [] })]);
        assert.equal(late.stdout, "changed\n", "even a command that already reached the runner cannot start after the snapshot");
        assert.ok(!existsSync(slot));
        fenced = true;
        return call();
    };
    writeFileSync(fault, "refuse\n");
    try {
        await say(app, next, "try the handoff while owner publication refuses");
    } finally {
        delete fixture.aroundAdoption;
    }
    assert.ok(fenced, "the lifecycle command was tried between snapshot and adoption");
    assert.ok(!existsSync(fault), "the fault occurred at runner owner publication");
    assert.equal(fixtureOwner(fmHome), original.replace(`\t${id}\t`, `\t${from}\t`));
    if (grants) assert.equal(workerRecord(fmHome, task).main, from, "worker records do not change if the runner owner refuses publication");
    const pending = readJsonFile(index).sessions[from].handoff;
    assert.equal(pending.to, next);
    // Before the fence was introduced, a runner could have this saved batch and a committed receipt but no fence.
    rmSync(fence);
    // A later unarchive cannot revoke the committed receipt, and an unavailable server index must not lose it.
    await app.commands.updateSession(from, owner(app), { archived: false });
    let replayed = false;
    fixture.aroundAdoption = async (call, to, request, key) => {
        assert.ok(existsSync(fence), "a saved pre-fence handoff checks and freezes the runner before Pocket recovery");
        assert.equal(to, next);
        assert.equal(request.replayOnly, true);
        assert.equal(key, pending.adoption.key, "recovery must keep the original adoption key");
        assert.deepEqual(request.workers.map(({ session }) => session), pending.adoption.children.map(({ session }: { session: number }) => session));
        replayed = true;
        return call();
    };
    writeFileSync(fault, "interrupt\n");
    try {
        await say(app, next, "retry with runner publication but no writable server index");
    } finally {
        delete fixture.aroundAdoption;
    }
    assert.ok(replayed, "the saved adoption receipt was checked again");
    assert.ok(existsSync(saved), "the exact predecessor index was saved immediately after rebind");
    assert.equal(fixtureOwner(fmHome), original.replace(`\t${id}\t`, `\t${next}\t`));
    assert.equal(readJsonFile(saved).sessions[from].handoff.to, next);
    rmdirSync(index);
    renameSync(saved, index);
    await remote.close();
    await app.close();
    app = await open(dataDir, true, true);
    await remote.connect(app);
    await say(app, next, "finish the exact runner handoff after restarting Pocket");
    await checkOwner(from, next);
    if (grants) {
        const sent = await runnerToolCall(app, next, "worker", { operation: "send", task, args: ["Verify runner handoff worked."] });
        assert.doesNotMatch(sent, /refused|could not verify|failed|doorbell did not reach/i);
        await until(async () => (await userTexts(app, children[0])).some((text) => text.includes("Firstmate instruction waiting:") && text.includes(`'${task}.inbox'`)),
            "the adopted runner worker to receive the doorbell", LONG);
    }
});

test("the Pocket bridge uses proc stat, revalidates memoized ancestry, and falls back to ps", { timeout: 90_000 }, async (t) => {
    const { id, fmHome } = await workerMain();
    // Keep one writer alive for multiple requests. Model PID reuse and ancestor exit in the proc reader so the
    // fixture does not depend on forcing a real PID to recycle or timing a real process tree change.
    const writer = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
    const exited = new Promise<void>((resolve) => writer.once("close", () => resolve()));
    const pid = writer.pid!;
    const parent = 10_000_001;
    const grandparent = parent + 1;
    const identity = `FM_PI_POCKET_CONVERSATION=${String(id)}\0FM_PI_POCKET_SERVER_PID=${String(process.pid)}\0`;
    let environ = identity;
    const stats = new Map([
        [pid, { parent, startTime: "101" }],
        [parent, { parent: grandparent, startTime: "102" }],
        [grandparent, { parent: process.pid, startTime: "103" }],
    ]);
    const dir = join(fmHome, "state", "pocket-bridge");
    let sequence = 0;
    let activeReads = 0;
    let peakReads = 0;
    const request = async (token = bridgeToken) => {
        peakReads = 0;
        const idForRequest = `ancestry-${++sequence}`;
        const name = `${idForRequest}.json`;
        const staged = join(dir, "requests", `.${name}.tmp`);
        const result = join(dir, "results", name);
        writeFileSync(staged, JSON.stringify({ v: 1, id: idForRequest, verb: "status", server: String(process.pid), conversation: String(id), pid, token }), { mode: 0o600 });
        renameSync(staged, join(dir, "requests", name));
        await until(() => existsSync(result), "the ancestry request's answer", LONG);
        const answer = readJsonFile(result);
        return answer?.ok === true ? "ok" : answer?.code;
    };

    let procUnavailable = false;
    const readFile = fs.readFile;
    const procProbe = t.mock.method(fs, "readFile", async (...args: Parameters<typeof readFile>) => {
        const file = args[0];
        if (file === `/proc/${pid}/environ`) return environ;
        const readPid = Number(/^\/proc\/(\d+)\/stat$/.exec(String(file))?.[1]);
        const entry = stats.get(readPid);
        if (entry === undefined) return readFile(...args);
        if (procUnavailable) throw Object.assign(new Error("proc stat unavailable"), { code: "ENOENT" });
        activeReads += 1;
        peakReads = Math.max(peakReads, activeReads);
        await Promise.resolve(); // Make concurrent stat reads observable, without a wall-time assertion.
        activeReads -= 1;
        // State is field 3, parent is field 4, and the 17 intervening fields precede starttime (field 22).
        return `${readPid} (name ) with space) S ${entry.parent} ${"0 ".repeat(17)}${entry.startTime} 0\n`;
    });
    let psSpawns = 0;
    const spawnProcess = childProcess.spawn;
    const spawnProbe = t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawnProcess>) => {
        if (args[0] === "ps" && args[1]?.[0] === "-o" && args[1]?.[1] === "ppid=" && args[1]?.[2] === "-p" && stats.has(Number(args[1][3]))) psSpawns += 1;
        return spawnProcess(...args);
    });
    syncBuiltinESMExports();
    try {
        assert.equal(await request(), "ok", "read the parent after the last closing parenthesis");
        for (let repeat = 0; repeat < 3; repeat += 1) assert.equal(await request(), "ok");
        assert.equal(psSpawns, 0, "the Linux stat path spawns no ps on one cold and three repeated requests");
        assert.equal(peakReads, 2, "the same writer's memo lets the bridge verify both ancestor links in parallel");
        environ = "";
        assert.equal(await request(), "untrusted", "a memo does not replace the environment marker");
        environ = identity.replace(`=${String(id)}\0`, "=wrong\0");
        assert.equal(await request(), "untrusted", "a wrong marker is refused on a memo hit");
        environ = identity;
        assert.equal(await request("wrong-token"), "untrusted");
        assert.equal(peakReads, 0, "a wrong token is refused before stat reads");

        stats.get(pid)!.startTime = "201";
        stats.get(parent)!.parent = 1;
        assert.equal(await request(), "untrusted", "the reused PID has no path back to the server");
        assert.equal(peakReads, 1, "the new start time requires a fresh walk even with the same immediate parent PID");
        stats.get(parent)!.parent = grandparent;
        assert.equal(await request(), "ok", "a refusal does not cache the negative result");
        stats.get(grandparent)!.parent = 1;
        assert.equal(await request(), "untrusted", "a higher ancestor can be reparented without changing the writer's PID or start time");

        const chain = [pid, ...Array.from({ length: 31 }, (_, i) => parent + i)];
        for (const [i, member] of chain.entries()) stats.set(member, { parent: chain[i + 1] ?? process.pid, startTime: String(300 + i) });
        assert.equal(await request(), "untrusted", "the original walk does not accept the server at hop 32");
        stats.get(chain[30]!)!.parent = process.pid;
        assert.equal(await request(), "ok", "the server at hop 31 is within the original bound");
        assert.equal(psSpawns, 0, "stat-based refusals do not spawn ps either");
        t.diagnostic(`Linux stat path: ${psSpawns} ps spawns before simulating unavailable proc stat`);

        procUnavailable = true;
        assert.equal(await request(), "ok", "unreadable proc stat falls back to the real ps parent lookup");
        assert.equal(await request(), "ok");
        assert.equal(psSpawns, 2, "each request without a readable stat needs a new ps lookup");
        writer.stdin.end();
        await exited;
        assert.equal(await request(), "untrusted", "the writer must still be alive");
        assert.equal(psSpawns, 2, "the liveness check runs before the fallback");
    } finally {
        procProbe.mock.restore();
        spawnProbe.mock.restore();
        syncBuiltinESMExports();
        if (!writer.stdin.writableEnded) writer.stdin.end();
        await exited;
    }
});

test("hot reload keeps the worker bridge trusted for marked main commands", { timeout: 90_000 }, async () => {
    const { app, id, fmHome } = await workerMain();
    const token = bridgeToken;
    await say(app, id, "check the worker bridge");
    assert.equal(JSON.parse((await toolSaid(app, id)).at(-1)!).ok, true, "main's marked command is trusted before reload");

    // The loader cache-busts the import and replaces the extension in this same server process, as on a file edit.
    await app.loader.reload("firstmate.ts");
    await say(app, id, "check the worker bridge");
    const after = (await toolSaid(app, id)).at(-1)!;
    const prepared = await bridgeCall(fmHome, id, ["status"], token);
    assert.equal(prepared.code, 0, prepared.err || "a command prepared before reload stays trusted");
    assert.match(after, /^\{"ok":true,/, after);
    await readBridgeToken(app, id);
    assert.equal(bridgeToken, token, "the per-process secret survives module evaluation");
    const forged = await bridgeCall(fmHome, id, ["status"], "forged");
    assert.equal(forged.code, 3, forged.out + forged.err);
    assert.match(forged.err, /untrusted/, "reload does not weaken the secret check");
});

test("hot reload hands bridge serving to the replacement and disabling stops all old loops", { timeout: 90_000 }, async () => {
    const { app, id, fmHome } = await workerMain();
    await app.loader.reload("firstmate.ts");
    await app.loader.reload("firstmate.ts");
    await app.setExtensionEnabled(owner(app), "firstmate.ts", false);
    const heartbeat = join(fmHome, "state", "pocket-bridge", "heartbeat.json");
    // Let a request already in flight finish, then wait past more than one bridge poll interval.
    await settle(1000);
    const stopped = readJsonFile(heartbeat).at;
    await settle(1000);
    assert.equal(readJsonFile(heartbeat).at, stopped, "no disposed version keeps serving the home");

    await app.setExtensionEnabled(owner(app), "firstmate.ts", true);
    await until(() => readJsonFile(heartbeat).at > stopped, "the replacement bridge invocation", LONG);
    await readBridgeToken(app, id);
    const resumed = await bridgeCall(fmHome, id, ["status"]);
    assert.equal(resumed.code, 0, resumed.err);
});

test("a Pocket worker is a linked session in its worktree whose brief arrives unfenced, with its task env, prompt, and blocked tools", { timeout: 90_000 }, async () => {
    const { app, id, fmHome } = await workerMain();
    const wt = worktree("worker-basic");
    armBusy(fmHome, "task-w");
    const session = await spawnWorker(fmHome, id, "task-w", wt, ["--exclude-tools", "web_fetch"]);
    assert.equal(workerRecord(fmHome, "task-w")?.env.FM_HOME, fmHome, "spawn records the worker's Firstmate home without an env-file entry");
    const envFile = join(wt, "..", "configure.env");
    writeFileSync(envFile, JSON.stringify({ FM_HOME: "/forged/home", FM_PI_POCKET_CONVERSATION: "forged", FM_PI_POCKET_SERVER_PID: "123", FM_PI_POCKET_BRIDGE_TOKEN: "forged" }));
    const configured = await bridgeCall(fmHome, id, ["configure", "--session", String(session), "--env-file", envFile]);
    assert.equal(configured.code, 0, configured.err);
    assert.equal(workerRecord(fmHome, "task-w")?.env.FM_HOME, fmHome, "configure cannot replace the recorded home");
    // Listed under main, in the worktree, on the listed model.
    const listed = app.sessions().find((row: { id: number }) => row.id === session);
    assert.equal(listed?.cwd, wt);
    assert.equal(listed?.linkedFrom?.id, Number(id));
    assert.equal(await sessionModel(app, session), "faux-1");
    // A repeated spawn of the same task is the session it already started.
    const again = await spawnWorker(fmHome, id, "task-w", wt);
    assert.equal(again, session);
    await idle(app, session);

    const sent = await bridgeCall(fmHome, id, ["send", "--session", String(session), "--text", "show the task env", "--request-id", "brief-1"]);
    assert.equal(sent.code, 0, sent.err);
    await until(async () => (await toolSaid(app, session)).some((text) => text.includes("task=task-w")), "the worker's env command", LONG);
    await idle(app, session);
    const said = await toolSaid(app, session);
    assert.ok(said.some((text) => text.includes(`task=task-w inbox=/fixture/task-w.inbox home=${fmHome} marker=none server=none token=none`)), said.join("\n"));
    const texts = await userTexts(app, session);
    const brief = texts.find((text) => text.includes("show the task env"))!;
    assert.ok(!brief.includes(FENCE), "a submit is not fenced like a linked-session message");
    assert.ok(texts[0]!.includes("Firstmate is starting a task worker"), "the first, fenced message is the neutral one");
    // The same request id again is the same submission.
    assert.equal((await bridgeCall(fmHome, id, ["send", "--session", String(session), "--text", "show the task env", "--request-id", "brief-1"])).code, 0);
    await settle();
    assert.equal(count(await userTexts(app, session), "show the task env"), 1);
    // The worker's prompt section, and its seatbelts.
    assert.ok(systemPrompts.some((prompt) => prompt.includes("fixture channel statement") && prompt.includes("Firstmate task worker for task-w")));
    await say(app, session, "ask a subagent");
    assert.ok((await toolSaid(app, session)).some((text) => text.includes("[pocket-worker]") && text.includes("subagent")));
    // Run events reached the busy record: the last run ended idle with its turn-ended notification.
    await until(() => busyRecord(fmHome, "task-w")?.state === "idle" && existsSync(join(fmHome, "state", "task-w.turn-ended")), "the idle record", LONG);
    const state = await bridgeCall(fmHome, id, ["state", "--session", String(session)]);
    assert.deepEqual(JSON.parse(state.out), { ok: true, state: "alive", busy: "idle" });
    const captured = await bridgeCall(fmHome, id, ["capture", "--session", String(session), "--lines", "20"]);
    assert.ok(captured.out.includes("show the task env"), captured.out);
    // A worker cannot drive the bridge: a request that claims main but comes from a process without main's Pi Pocket
    // identity (as every worker command is) is refused.
    const other = await bridgeCall(fmHome, session, ["state", "--session", String(session)]);
    assert.equal(other.code, 5, other.out + other.err);
    const writer = spawn("sleep", ["30"], { env: { PATH: process.env.PATH ?? "" }, stdio: "ignore" });
    try {
        const name = `forged-${String(writer.pid)}.json`;
        const dir = join(fmHome, "state", "pocket-bridge");
        writeFileSync(join(dir, "requests", `.${name}.tmp`), JSON.stringify({ v: 1, id: name.slice(0, -5), verb: "state", server: String(process.pid), conversation: String(id), pid: writer.pid, session }), { mode: 0o600 });
        renameSync(join(dir, "requests", `.${name}.tmp`), join(dir, "requests", name));
        await until(() => existsSync(join(dir, "results", name)), "the forged request's answer", LONG);
        assert.equal(readJsonFile(join(dir, "results", name))?.code, "untrusted");
        // Main's identity without the bridge secret, as a worker that copied main's marker has it, is refused too,
        // even where the writer's environment cannot be read.
        const tokenless = await bridgeCall(fmHome, id, ["state", "--session", String(session)], "forged");
        assert.equal(tokenless.code, 3, tokenless.out + tokenless.err);
        assert.match(tokenless.err, /untrusted/);
    } finally {
        writer.kill();
    }
});

/** Run a real bash tool call in this session, including the drop-in's role-specific environment. */
async function sessionCommand(app: App, session: unknown, command: string): Promise<Called> {
    await say(app, session as never, `run fixture command:\n${command}`);
    const out = (await toolSaid(app, session)).at(-1)!;
    const match = /\nfixture-exit=([0-9]+)/.exec(out);
    assert.ok(match !== null, out);

    return { code: Number(match[1]), out: out.slice(0, match.index), err: "" };
}

test("the supervision session can inspect, steer, interrupt, and kill Pocket workers but cannot spawn them", { timeout: 90_000 }, async () => {
    const { app, id, fmHome } = await workerMain();
    const branch = await branchStarted(app, fmHome);
    const wt = worktree("worker-supervision");
    const session = await spawnWorker(fmHome, id, "task-supervised", wt);
    await idle(app, session);
    const client = `node bin/fm-pi-pocket-bridge.mjs`;
    const target = `--state state --session ${String(session)}`;
    const branchCall = (verb: string, extra = "") => sessionCommand(app, branch, `${client} ${verb} ${target} ${extra}`);
    const status = await branchCall("status");
    assert.equal(status.code, 0, status.out);
    assert.equal(JSON.parse(status.out).ok, true);
    const preflight = await sessionCommand(app, branch, `${client} preflight --state state --model faux/faux-1`);
    assert.equal(preflight.code, 0, preflight.out);
    assert.equal(JSON.parse(preflight.out).model, "faux/faux-1");
    const state = await branchCall("state");
    assert.equal(state.code, 0, state.out);
    assert.deepEqual(JSON.parse(state.out), { ok: true, state: "alive", busy: "idle" });

    const envFile = join(wt, "..", "branch.env");
    writeFileSync(envFile, JSON.stringify({ BRANCH_CONFIGURED: "yes" }));
    const configured = await branchCall("configure", `--env-file ${JSON.stringify(envFile)}`);
    assert.equal(configured.code, 0, configured.out);
    assert.equal(workerRecord(fmHome, "task-supervised")?.env.BRANCH_CONFIGURED, "yes");
    const sent = await branchCall("send", `--text "show the task env"`);
    assert.equal(sent.code, 0, sent.out);
    await until(async () => (await toolSaid(app, session)).some((text) => text.includes("task=task-supervised")), "the branch's steer", LONG);
    await idle(app, session);
    const captured = await branchCall("capture");
    assert.equal(captured.code, 0, captured.out);
    assert.match(captured.out, /task=task-supervised/);

    // A worker's real command has none of the bridge credentials, even with the main home named explicitly.
    const workerCall = await sessionCommand(app, session, `node ${JSON.stringify(join(fmHome, "bin", "fm-pi-pocket-bridge.mjs"))} state --state ${JSON.stringify(join(fmHome, "state"))} --session ${String(session)}`);
    assert.equal(workerCall.code, 5, workerCall.out);
    assert.match(workerCall.out, /carries no Pi Pocket identity/);

    // The restricted secret works only for a branch actor where the writer's environment can be read.
    await say(app, branch, "show the bridge token");
    const token = /token=(\S+)/.exec((await toolSaid(app, branch)).at(-1)!)![1]!;
    assert.notEqual(token, "none");
    assert.notEqual(token, bridgeToken, "the branch never receives main's unrestricted secret");
    await app.loader.reload("firstmate.ts");
    await say(app, branch, "show the bridge token");
    assert.equal((await toolSaid(app, branch)).at(-1), `token=${token}`, "the restricted secret survives hot reload");
    const reloaded = await branchCall("state");
    assert.equal(reloaded.code, 0, reloaded.out);
    assert.equal(JSON.parse(reloaded.out).state, "alive", "the reloaded bridge accepts the branch secret");
    if (existsSync(`/proc/${String(process.pid)}/environ`)) {
        const forged = await bridgeCall(fmHome, id, ["state", "--session", String(session)], token);
        assert.equal(forged.code, 3, forged.out + forged.err);
        assert.match(forged.err, /untrusted/);
    }
    const spawned = await branchCall("spawn", `--task branch-forbidden --cwd ${JSON.stringify(wt)}`);
    assert.equal(spawned.code, 3, spawned.out);
    assert.match(spawned.out, /only the main Firstmate session starts Pocket workers/);
    assert.equal(workerRecord(fmHome, "branch-forbidden"), undefined);
    assert.equal((await bridgeCall(fmHome, id, ["state", "--session", String(session)])).code, 0, "branch refusals leave the bridge serving main");

    assert.equal((await branchCall("send", `--text "work for a long time"`)).code, 0);
    await until(() => workerRecord(fmHome, "task-supervised")?.busy === true, "the worker's long run", LONG);
    const interrupted = await branchCall("interrupt");
    assert.equal(interrupted.code, 0, interrupted.out);
    assert.equal(JSON.parse(interrupted.out).cancel, "confirmed");
    await idle(app, session);
    const killed = await branchCall("kill");
    assert.equal(killed.code, 0, killed.out);
    const missing = await branchCall("state");
    assert.equal(missing.code, 0, missing.out);
    assert.deepEqual(JSON.parse(missing.out), { ok: true, state: "missing", busy: "unknown" });
});

/** The actual tool declarations the model saw, not the conversation's stored tool configuration. */
async function offeredTools(app: App, session: number): Promise<string[]> {
    await say(app, session, "list the offered tools");
    const view = await (await app.harness.conversation(session, context))!.context(context);
    const answer = view.messages
        .filter((message: { role: string }) => message.role === "assistant")
        .map((message: { role: string; content: unknown }) => lastText({ messages: [message] }).text)
        .findLast((text: string) => text.startsWith("offered tools: "));
    assert.ok(answer !== undefined, "the model received and listed its offered tool declarations");

    return answer.slice("offered tools: ".length).split(", ");
}

/** The inventory inside the real codemode sandbox, including descriptions and callable bindings. */
async function sandboxTools(app: App, session: number): Promise<{ listed: { name: string; description: string }[]; bindings: string[] }> {
    await say(app, session, "list the sandbox tools");
    const said = (await toolSaid(app, session)).findLast((text) => text.includes("sandbox tools: "));
    assert.ok(said?.startsWith("Script completed"), said);

    return JSON.parse(/sandbox tools: (.+)/.exec(said)![1]!);
}

test("Pocket workers hide all Firstmate supervisor tools and refuse forced calls while main and supervision keep their tools", { timeout: 90_000 }, async () => {
    const { app, id, fmHome } = await workerMain();
    const session = await spawnWorker(fmHome, id, "task-w", worktree("worker-supervisor-tools"));
    await idle(app, session);
    const offered = await offeredTools(app, session);
    assert.ok(offered.includes("bash"), "ordinary worker tools remain offered");
    for (const name of SUPERVISOR_TOOLS) assert.ok(!offered.includes(name), `${name} must not be offered to a worker`);
    for (const name of SUPERVISOR_TOOLS) {
        await say(app, session, `force supervisor tool ${name}`);
        assert.ok((await toolSaid(app, session)).some((text) => text.includes("[pocket-worker]") && text.includes(name)), `${name} must be refused by the worker guard`);
    }
    await say(app, session, "process outcomes from a script");
    assert.ok((await toolSaid(app, session)).some((text) => text.includes("tools.fm_branch_processed does not exist")), "supervisor tools have no nested-call binding");
    assert.equal(outcomeRows(fmHome).length, 0, "a forced worker report records no outcome");
    assert.equal(existsSync(join(fmHome, "state", ".branch-outcomes-processed")), false, "a worker never acknowledges an outcome");
    const workerSystem = systemPrompts.findLast((prompt) => prompt.includes("Firstmate task worker for task-w"));
    assert.ok(workerSystem !== undefined);
    for (const name of SUPERVISOR_TOOLS) assert.ok(!workerSystem.includes(name), `${name} must not appear in the worker's instructions`);
    const mainTools = await offeredTools(app, Number(id));
    const branch = await branchStarted(app, fmHome);
    const branchTools = await offeredTools(app, branch);
    for (const name of SUPERVISOR_TOOLS) {
        assert.ok(mainTools.includes(name), `${name} remains offered to main`);
        assert.ok(branchTools.includes(name), `${name} has unchanged visibility in supervision`);
    }
});

test("Pocket workers hide supervisor tools from codemode-only catalogs without hiding ordinary worker tools or main's catalog", { timeout: 90_000 }, async () => {
    const { app, id, fmHome } = await workerMain();
    await app.setExtensionSettings(owner(app), "codemode", { mode: "only" });
    const session = await spawnWorker(fmHome, id, "task-only", worktree("worker-codemode-only"));
    await idle(app, session);
    await offeredTools(app, session);
    const workerSystem = systemPrompts.findLast((prompt) => prompt.includes("Firstmate task worker for task-only"))!;
    const catalog = [...workerSystem.matchAll(/<codemode>\n([\s\S]*?)\n<\/codemode>/g)].at(-1)?.[1];
    assert.ok(catalog !== undefined && catalog.includes("bash"), "codemode-only lists ordinary worker tools");
    for (const name of SUPERVISOR_TOOLS) assert.ok(!catalog.includes(name), `${name} must not appear in the worker's codemode catalog`);
    await say(app, session, "process outcomes from a script");
    assert.ok((await toolSaid(app, session)).some((text) => text.includes("tools.fm_branch_processed does not exist")));
    await offeredTools(app, Number(id));
    const mainSystem = systemPrompts.findLast((prompt) => prompt.includes("The Firstmate Pi Pocket drop-in is active in this session"))!;
    const mainCatalog = [...mainSystem.matchAll(/<codemode>\n([\s\S]*?)\n<\/codemode>/g)].at(-1)?.[1];
    assert.ok(mainCatalog !== undefined && mainCatalog.includes("bash"));
    for (const name of SUPERVISOR_TOOLS) assert.ok(mainCatalog.includes(name), `${name} remains in main's codemode catalog`);
});

for (const mode of ["on", "only"]) {
    test(`Pocket worker codemode sandbox hides supervisor tools while main keeps them (mode=${mode})`, { timeout: 90_000 }, async () => {
        const { app, id, fmHome } = await workerMain();
        await app.setExtensionSettings(owner(app), "codemode", { mode });
        const session = await spawnWorker(fmHome, id, "task-sandbox", worktree(`worker-sandbox-${mode}`), ["--exclude-tools", "fm_branch_report,edit"]);
        await idle(app, session);
        const worker = await sandboxTools(app, session);
        const instructions = systemPrompts.findLast((prompt) => prompt.includes("Firstmate task worker for task-sandbox"))!;
        for (const name of SUPERVISOR_TOOLS) assert.ok(!instructions.includes(name), `${name} stays out of worker instructions even when explicitly excluded`);
        assert.ok(worker.listed.some((tool) => tool.name === "bash"), "ordinary worker tools remain in ALL_TOOLS");
        assert.ok(worker.bindings.includes("bash"), "ordinary worker tools remain callable from scripts");
        for (const name of [...SUPERVISOR_TOOLS, "subagent", "team", "schedule", "session_start", "session_send", "session_schedule", "session_watch_pr", "watch_pr", "repo_watch", "edit"]) {
            assert.ok(!worker.listed.some((tool) => tool.name === name), `${name} must not appear in worker ALL_TOOLS`);
            assert.ok(!worker.bindings.includes(name), `${name} must not have a worker sandbox binding`);
        }
        // Replay an older installation's catalogs followed by their current replacements, as positional system patches.
        const currentSections = Object.fromEntries(["firstmate", "codemode"].map((key) => [
            key,
            [...instructions.matchAll(new RegExp(`<${key}>\\n[\\s\\S]*?\\n</${key}>`, "g"))].at(-1)![0],
        ]));
        await app.harness.commit(async (tx: { appendEntry: (id: number, entry: object) => Promise<unknown> }) => tx.appendEntry(session, {
            kind: "x.firstmate-test.old-catalogs",
            model: [
                { role: "system", content: "", sections: { firstmate: SUPERVISOR_TOOLS.join(", "), codemode: SUPERVISOR_TOOLS.join(", ") }, timestamp: Date.now() },
                { role: "system", content: "", sections: currentSections, timestamp: Date.now() },
            ],
        }), context);
        await say(app, session, "read from a script");
        assert.ok((await toolSaid(app, session)).some((text) => text.includes("read: script-ran")), "ordinary worker tools still execute from scripts");
        const replayed = systemPrompts.findLast((prompt) => prompt.includes("Firstmate task worker for task-sandbox"))!;
        for (const name of SUPERVISOR_TOOLS) assert.ok(!replayed.includes(name), `${name} must not survive in an older system patch`);
        const main = await sandboxTools(app, Number(id));
        for (const name of SUPERVISOR_TOOLS) {
            const tool = main.listed.find((tool) => tool.name === name);
            assert.ok(tool !== undefined && tool.description.length > 0, `${name} and its description remain in main ALL_TOOLS`);
            assert.ok(main.bindings.includes(name), `${name} remains callable from main's scripts`);
            assert.ok(!JSON.stringify(worker.listed).includes(tool.description), `${name}'s description must not reach a worker`);
        }
    });
}

test("Pocket worker relaunch preflight refuses before stopping or archiving the original session", { timeout: 90_000 }, async () => {
    const { app, id, fmHome } = await workerMain();
    const task = "task-safe-relaunch";
    const wt = worktree("worker-safe-relaunch");
    const session = await spawnWorker(fmHome, id, task, wt);
    await idle(app, session);
    const meta = join(fmHome, "state", `${task}.meta`);
    const brief = join(fmHome, "data", task, "brief.md");
    mkdirSync(dirname(brief), { recursive: true });
    writeFileSync(brief, "# Task\nPreserve this running worker.\n");
    writeFileSync(meta, `project=fixture\nkind=scout\nwindow=fm-${task}\nendpoint_task_id=${task}\nbackend=pi-pocket\npocket_session=${String(session)}\nharness=pi\nmodel=faux/faux-1\neffort=default\nworktree=${wt}\n`);
    const beforeMeta = readFileSync(meta, "utf8");
    const beforeBrief = readFileSync(brief, "utf8");
    assert.equal((await bridgeCall(fmHome, id, ["send", "--session", String(session), "--text", "run fixture command:\nsleep 60"])).code, 0);
    await until(() => workerRecord(fmHome, task)?.busy === true, "the original worker's long run", LONG);
    const cases = [
        { name: "harness", args: ["--harness", "codex"], reason: /runs only Pi Pocket's own agent/ },
        { name: "model", args: ["--model", "faux/faux-2"], reason: /not on the owner's subagent model list/ },
        { name: "effort", args: ["--effort", "xhigh"], reason: /does not support the effort xhigh/ },
        { name: "account", args: [], reason: /cannot apply the pi worker account pin/ },
        { name: "launch-env", args: [], reason: /cannot apply config\/launch-env-allowlist/ },
        { name: "bridge", args: [], reason: /worker bridge is not running/ },
    ];
    for (const scenario of cases) {
        if (scenario.name === "account") pin(fmHome, "pi-account", "not a valid pin");
        if (scenario.name === "launch-env") pin(fmHome, "launch-env-allowlist", "");
        const result = await new Promise<Called>((resolve) => {
            execFile("bash", [join(fmHome, "bin", "fm-control.sh"), task, "relaunch", "--note", "must not be recorded", ...scenario.args], {
                env: {
                    ...process.env,
                    FM_HOME: fmHome,
                    FM_ROOT_OVERRIDE: fmHome,
                    FM_STATE_OVERRIDE: join(fmHome, "state"),
                    FM_DATA_OVERRIDE: join(fmHome, "data"),
                    FM_CONFIG_OVERRIDE: join(fmHome, "config"),
                    FM_PI_POCKET_CONVERSATION: String(id),
                    FM_PI_POCKET_SERVER_PID: String(process.pid),
                    FM_PI_POCKET_BRIDGE_TOKEN: bridgeToken,
                    ...(scenario.name === "bridge" ? { FM_POCKET_BRIDGE_HEARTBEAT_MAX_MS: "0" } : {}),
                },
            }, (error, out, err) => resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : -1, out, err }));
        });
        assert.notEqual(result.code, 0, `${scenario.name}: ${result.out}${result.err}`);
        assert.match(result.err, scenario.reason, scenario.name);
        assert.equal(workerRecord(fmHome, task)?.busy, true, `${scenario.name} leaves the original worker running`);
        assert.notEqual(workerRecord(fmHome, task)?.archived, true, `${scenario.name} never archives the original worker`);
        assert.notEqual(workerRecord(fmHome, task)?.retired, true, `${scenario.name} never retires the original worker`);
        assert.notEqual(app.sessions().find((row: { id: unknown }) => row.id === session)?.archived, true, `${scenario.name} leaves the actual Pocket session unarchived`);
        assert.equal(readFileSync(meta, "utf8"), beforeMeta, `${scenario.name} preserves the task binding`);
        assert.equal(readFileSync(brief, "utf8"), beforeBrief, `${scenario.name} preserves the original instructions`);
        rmSync(join(fmHome, "config", "pi-account"), { force: true });
        rmSync(join(fmHome, "config", "launch-env-allowlist"), { force: true });
    }
});

test("Pocket worker preflight is read-only and shares model, availability, and effort refusals with start", { timeout: 90_000 }, async () => {
    const { app, id, fmHome } = await workerMain();
    const wt = worktree("worker-preflight");
    const session = await spawnWorker(fmHome, id, "task-preflight", wt);
    await idle(app, session);
    assert.equal((await bridgeCall(fmHome, id, ["send", "--session", String(session), "--text", "work for a long time"])).code, 0);
    await until(() => workerRecord(fmHome, "task-preflight")?.busy === true, "the original worker's run", LONG);
    const before = readFileSync(join(fmHome, "state", "pocket-bridge", "workers", "task-preflight.json"), "utf8");
    const sessions = app.sessions().length;
    const valid = await bridgeCall(fmHome, id, ["preflight", "--model", "faux/faux-1"]);
    assert.equal(valid.code, 0, valid.err);
    assert.deepEqual(JSON.parse(valid.out), { ok: true, model: "faux/faux-1" });
    const inherited = await bridgeCall(fmHome, id, ["preflight"]);
    assert.equal(inherited.code, 0, inherited.err);
    assert.equal(JSON.parse(inherited.out).model, "faux/faux-1");

    const unlisted = await bridgeCall(fmHome, id, ["preflight", "--model", "faux/faux-2"]);
    assert.equal(unlisted.code, 3, unlisted.err);
    assert.match(unlisted.err, /model: the model faux\/faux-2 is not on the owner's subagent model list/);
    const effort = await bridgeCall(fmHome, id, ["preflight", "--model", "faux/faux-1", "--thinking", "xhigh"]);
    assert.equal(effort.code, 3, effort.err);
    assert.match(effort.err, /effort: the model faux\/faux-1 does not support the effort xhigh/);
    const startEffort = await bridgeCall(fmHome, id, ["spawn", "--task", "task-effort", "--cwd", wt, "--model", "faux/faux-1", "--thinking", "xhigh"]);
    assert.equal(startEffort.code, 3, startEffort.err);
    assert.equal(startEffort.err, effort.err, "start rechecks the same effort rule");

    assert.equal(readFileSync(join(fmHome, "state", "pocket-bridge", "workers", "task-preflight.json"), "utf8"), before, "preflight never rewrites the original worker record");
    assert.equal(workerRecord(fmHome, "task-preflight")?.busy, true, "the original run stays active");
    const unavailable = mock.method(app.providers, "problem", async () => "its sign-in expired");
    const unusable = await bridgeCall(fmHome, id, ["preflight", "--model", "faux/faux-1"]);
    assert.equal(unusable.code, 3, unusable.err);
    assert.match(unusable.err, /model: Pi Pocket cannot use the model faux\/faux-1 now/);
    unavailable.mock.restore();
    await app.setSubagentModels(owner(app), []);
    const empty = await bridgeCall(fmHome, id, ["preflight"]);
    assert.equal(empty.code, 3, empty.err);
    assert.match(empty.err, /subagent model list in Pi Pocket is empty/);
    await app.setSubagentModels(owner(app), ["faux/faux-1"]);
    await recordCost(app, id, 2);
    await app.spend.setSessionBudget(owner(app), id, 1);
    const held = await bridgeCall(fmHome, id, ["preflight"]);
    assert.equal(held.code, 3, held.err);
    assert.match(held.err, /held: Pi Pocket holds this session back:/);

    assert.equal(app.sessions().length, sessions, "preflight and refused starts create no sessions");
    const original = app.sessions().find((row: { id: unknown }) => row.id === session)!;
    assert.notEqual(original.archived, true, "the original worker stays unarchived");
});

test("Pocket worker submits refuse a model off the owner's list and a spend hold, and a spawn refuses an unlisted model, a hold, and plan mode", { timeout: 90_000 }, async () => {
    const { app, id, fmHome } = await workerMain();
    const wt = worktree("worker-gates");
    const refused = await bridgeCall(fmHome, id, ["spawn", "--task", "task-unlisted", "--cwd", wt, "--model", "faux/faux-2"]);
    assert.equal(refused.code, 3);
    assert.match(refused.err, /model: the model faux\/faux-2 is not on the owner's subagent model list/);
    const session = await spawnWorker(fmHome, id, "task-g", wt);
    await idle(app, session);
    const before = (await userTexts(app, session)).length;

    await app.setSubagentModels(owner(app), ["faux/faux-2"]);
    const offList = await bridgeCall(fmHome, id, ["send", "--session", String(session), "--text", "steer one"]);
    assert.equal(offList.code, 3);
    assert.match(offList.err, /model: the worker's model faux\/faux-1 is not on the owner's subagent model list/);

    await app.setSubagentModels(owner(app), ["faux/faux-1"]);
    await recordCost(app, id, 2);
    await app.spend.setSessionBudget(owner(app), id, 1);
    const held = await bridgeCall(fmHome, id, ["send", "--session", String(session), "--text", "steer two"]);
    assert.equal(held.code, 3);
    assert.match(held.err, /held: Pi Pocket holds this work back/);
    const heldSpawn = await bridgeCall(fmHome, id, ["spawn", "--task", "task-held", "--cwd", wt]);
    assert.equal(heldSpawn.code, 3);
    assert.match(heldSpawn.err, /held: /);
    await settle();
    assert.equal((await userTexts(app, session)).length, before, "a refused submit sends nothing");

    // Main in plan mode: Pi Pocket refuses the start, and the drop-in reports that refusal.
    await app.spend.setSessionBudget(owner(app), id, null);
    const { PlanDoc } = await import(join(checkout, "src/server/docs.ts"));
    await app.harness.commit(async (tx: { doc: (doc: unknown, id: unknown) => Promise<{ on: boolean }> }) => {
        (await tx.doc(PlanDoc, id)).on = true;
        return undefined;
    }, context);
    const planned = await bridgeCall(fmHome, id, ["spawn", "--task", "task-plan", "--cwd", wt]);
    assert.equal(planned.code, 3, planned.out);
    assert.match(planned.err, /start: Pi Pocket refused to start the worker session: This session is in plan mode/);
    assert.equal(workerRecord(fmHome, "task-plan"), undefined, "a refused start records no worker");
});

test("doubled and missed run events change a worker's busy state once, and the list reconcile corrects a lost run.ended", { timeout: 90_000 }, async () => {
    const { app, id, fmHome } = await workerMain();
    const wt = worktree("worker-events");
    armBusy(fmHome, "task-e");
    const session = await spawnWorker(fmHome, id, "task-e", wt);
    // The neutral first turn can end before the registry records the worker, so its events may be missed; the
    // record was armed idle either way.
    await idle(app, session);
    await settle(1000);
    assert.equal(busyRecord(fmHome, "task-e")?.state, "idle");
    const seq = busyRecord(fmHome, "task-e")!.seq;
    const emit = (name: "run.started" | "run.ended", extra: object = {}) => app.events.emit(name, { conversationId: session, session, ...extra } as never);
    // A reload doubles the end of a run that is already over: nothing changes.
    emit("run.ended");
    emit("run.ended");
    await settle();
    assert.equal(busyRecord(fmHome, "task-e")!.seq, seq);
    // A run.started whose run.ended a hard close lost: the reconcile reads Pi Pocket's list and ends it.
    emit("run.started");
    await until(() => busyRecord(fmHome, "task-e")!.seq >= seq + 1, "the started run", LONG);
    await until(() => busyRecord(fmHome, "task-e")?.state === "idle" && busyRecord(fmHome, "task-e")?.event === "reconcile", "the reconciled idle", LONG);
    assert.equal(busyRecord(fmHome, "task-e")!.seq, seq + 2);
    // The run-failed signal, where Pi Pocket has it: a failed run reads dead until a later run starts.
    emit("run.started");
    emit("run.ended", { outcome: "failed", failure: "the provider refused" });
    await until(() => workerRecord(fmHome, "task-e")?.failed === "the provider refused", "the failed run", LONG);
    const dead = await bridgeCall(fmHome, id, ["state", "--session", String(session)]);
    assert.deepEqual(JSON.parse(dead.out), { ok: true, state: "dead", busy: "unknown", failed: "the provider refused" });
    emit("run.started");
    await until(() => workerRecord(fmHome, "task-e")?.failed === undefined, "the next run", LONG);
});

test("a Pocket worker interrupt aborts its run, a kill without linked-session stop retires it and refuses later sends, and a relaunched task's old session id reaches nothing", { timeout: 90_000 }, async () => {
    const { app, id, fmHome } = await workerMain();
    // Exercise the older capability path even when the installed Pocket can stop and archive linked sessions.
    const linked = app.linkedSessions as any;
    linked.stop = undefined;
    linked.archive = undefined;
    const wt = worktree("worker-kill");
    armBusy(fmHome, "task-k");
    const session = await spawnWorker(fmHome, id, "task-k", wt);
    await idle(app, session);
    assert.equal((await bridgeCall(fmHome, id, ["send", "--session", String(session), "--text", "work for a long time"])).code, 0);
    await until(() => workerRecord(fmHome, "task-k")?.busy === true, "the long run", LONG);
    const interrupted = await bridgeCall(fmHome, id, ["interrupt", "--session", String(session)]);
    assert.equal(interrupted.code, 0, interrupted.err);
    assert.equal(JSON.parse(interrupted.out).cancel, "confirmed");
    await until(() => workerRecord(fmHome, "task-k")?.busy === false, "the aborted run", 10_000);

    const killed = await bridgeCall(fmHome, id, ["kill", "--session", String(session)]);
    assert.equal(killed.code, 0, killed.err);
    assert.deepEqual(JSON.parse(killed.out), { ok: true, archived: false, retired: true });
    const after = await bridgeCall(fmHome, id, ["send", "--session", String(session), "--text", "are you there"]);
    assert.equal(after.code, 3);
    assert.match(after.err, /retired: the worker for task-k was torn down/);
    assert.deepEqual(JSON.parse((await bridgeCall(fmHome, id, ["state", "--session", String(session)])).out), { ok: true, state: "missing", busy: "unknown" });
    assert.equal(count(await userTexts(app, session), "are you there"), 0);

    // A relaunch's replacement session takes the task's record; the old session id never reaches the replacement.
    const replacement = await spawnWorker(fmHome, id, "task-k", wt);
    assert.notEqual(replacement, session);
    await idle(app, replacement);
    const stale = await bridgeCall(fmHome, id, ["send", "--session", String(session), "--text", "stale steer"]);
    assert.equal(stale.code, 3);
    assert.match(stale.err, /missing: no Pocket worker is recorded for session/);
    assert.deepEqual(JSON.parse((await bridgeCall(fmHome, id, ["kill", "--session", String(session)])).out), { ok: true, archived: false, absent: true });
    assert.equal(workerRecord(fmHome, "task-k")?.session, replacement);
    assert.equal(workerRecord(fmHome, "task-k")?.retired, undefined, "a stale kill leaves the replacement running");
    assert.equal(count(await userTexts(app, replacement), "stale steer"), 0);
});

test("a slow bridge request keeps the heartbeat live for other clients", { timeout: 60_000 }, async () => {
    const { app, id, fmHome } = await workerMain();
    const start = app.linkedSessions.start.bind(app.linkedSessions);
    let entered = false;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const slow = mock.method(app.linkedSessions, "start", async (...args: any[]) => {
        entered = true;
        await waiting;
        return start(...args);
    });
    const spawning = spawnWorker(fmHome, id, "task-slow", worktree("worker-slow"));
    try {
        await until(() => entered, "the slow start", LONG);
        await settle(10_500);
        const status = bridgeCall(fmHome, id, ["status"]);
        await settle(200);
        release();
        const checked = await status;
        assert.equal(checked.code, 0, checked.err);
        await spawning;
    } finally {
        release();
        slow.mock.restore();
        await spawning.catch(() => {});
    }
});

test("a worker kill refuses surviving repeating schedules, then can recheck after their cancellation", { timeout: 60_000 }, async () => {
    const { app, id, fmHome } = await workerMain();
    const session = await spawnWorker(fmHome, id, "task-scheduled", worktree("worker-scheduled"));
    let repeating = 1;
    const stop = mock.method(app.linkedSessions, "stop", async () => ({ busy: false }));
    const archive = mock.method(app.linkedSessions, "archive", async () => ({ archived: true, repeating }));
    const list = mock.method(app.linkedSessions, "list", async () => [{ address: workerRecord(fmHome, "task-scheduled").address, archived: true, busy: false }]);
    try {
        const refused = await bridgeCall(fmHome, id, ["kill", "--session", String(session)]);
        assert.equal(refused.code, 3, refused.err);
        assert.match(refused.err, /repeating schedule/);
        assert.notEqual(workerRecord(fmHome, "task-scheduled").archived, true, "a refused stop does not authorize replacement");
        const firstKey = archive.mock.calls[0]!.arguments[2];
        repeating = 0;
        const killed = await bridgeCall(fmHome, id, ["kill", "--session", String(session)]);
        assert.equal(killed.code, 0, killed.err);
        assert.equal(workerRecord(fmHome, "task-scheduled").archived, true);
        assert.notEqual(archive.mock.calls[1]!.arguments[2], firstKey, "a later kill must not reuse a stale archive result");
    } finally {
        stop.mock.restore();
        archive.mock.restore();
        list.mock.restore();
    }
});

test("concurrent home discovery preserves every worker home across reload", { timeout: 60_000 }, async () => {
    const fmHome = await home();
    const otherHome = await home();
    const dataDir = mkdtempSync(join(root, "worker-homes-"));
    const app = await open(dataDir, true);
    apps.push(app);
    const first = await newSession(app, fmHome);
    const second = await newSession(app, otherHome);
    const original = fs.writeFile;
    let writes = 0;
    const delayed = mock.method(fs, "writeFile", async (...args: any[]) => {
        if (String(args[0]).includes("firstmate-pocket-workers.json.tmp")) {
            writes += 1;
            if (writes === 1) await settle(400);
        }
        return original(...args);
    });
    syncBuiltinESMExports();
    try {
        await Promise.all([say(app, first, "hello"), say(app, second, "hello")]);
        await Promise.all([bridgeUp(fmHome, first), bridgeUp(otherHome, second)]);
        await until(() => readJsonFile(join(dataDir, "firstmate-pocket-workers.json"))?.homes?.length === 2, "both homes in the durable index", 3000);
        await app.loader.reload("firstmate.ts");
        assert.deepEqual(readJsonFile(join(dataDir, "firstmate-pocket-workers.json")).homes.sort(), [fmHome, otherHome].sort());
    } finally {
        delayed.mock.restore();
        syncBuiltinESMExports();
    }
});

test("a Pocket worker kill stops and archives it, reading the archive back, when Pi Pocket has linked-session stop and archive", { timeout: 90_000 }, async () => {
    const { app, id, fmHome } = await workerMain();
    const linked = app.linkedSessions as any;
    const archived = new Set<string>();
    const stops: string[] = [];
    linked.stop = async (_source: unknown, request: { to: string }) => {
        stops.push(request.to);
        return { busy: false };
    };
    linked.archive = async (_source: unknown, request: { to: string }) => {
        archived.add(request.to);
        return { archived: true };
    };
    const realList = linked.list.bind(linked);
    linked.list = async (source: unknown) => (await realList(source)).map((row: { address: string }) => (archived.has(row.address) ? { ...row, archived: true } : row));
    assert.equal(JSON.parse((await bridgeCall(fmHome, id, ["status"])).out).stop, true);
    const session = await spawnWorker(fmHome, id, "task-a", worktree("worker-archive"));
    await idle(app, session);
    const killed = await bridgeCall(fmHome, id, ["kill", "--session", String(session)]);
    assert.equal(killed.code, 0, killed.err);
    assert.deepEqual(JSON.parse(killed.out), { ok: true, archived: true });
    assert.equal(stops.length, 1);
    assert.equal(workerRecord(fmHome, "task-a")?.archived, true);
    assert.equal((await bridgeCall(fmHome, id, ["send", "--session", String(session), "--text", "x"])).code, 3);
});

test("after a Pi Pocket restart cut a worker's run, it gets one short nudge, recorded so it is sent once", { timeout: 120_000 }, async () => {
    const fmHome = await home();
    const dataDir = mkdtempSync(join(root, "worker-restart-"));
    const wt = worktree("worker-restart");
    const child = spawn(process.execPath, [process.argv[1]!, "--worker-child", dataDir, fmHome, wt], {
        env: { ...process.env, TMPDIR: mkdtempSync(join(tmpdir(), "fm-child-")) },
        stdio: ["ignore", "pipe", "inherit"],
    });
    const [id, session] = await new Promise<[number, number]>((resolve, reject) => {
        let out = "";
        child.stdout!.on("data", (chunk: Buffer) => {
            out += chunk.toString();
            const started = /^worker (\S+) (\S+)$/m.exec(out);
            if (started) resolve([Number(started[1]), Number(started[2])]);
        });
        child.on("close", (code) => reject(new Error(`the child server ended first (${String(code)}): ${out}`)));
    });
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("close", resolve));
    assert.equal(workerRecord(fmHome, "task-cut")?.busy, true, "the record says the cut run was going");
    // A registry written before FM_HOME was supplied still gets the right command environment on restart.
    const legacy = workerRecord(fmHome, "task-cut")!;
    delete legacy.env.FM_HOME;
    writeFileSync(join(fmHome, "state", "pocket-bridge", "workers", "task-cut.json"), JSON.stringify(legacy));

    const app = await open(dataDir, false);
    apps.push(app);
    await app.setSubagentModels(owner(app), ["faux/faux-1"]);
    await bridgeUp(fmHome, id);
    await until(async () => count(await userTexts(app, session), NUDGE) === 1, "the restart nudge", LONG);
    await until(() => workerRecord(fmHome, "task-cut")?.nudgedFor !== undefined, "the recorded nudge", LONG);
    await idle(app, session);
    // Later reconciles and a reload's doubled run.ended send no second nudge.
    app.events.emit("run.ended", { conversationId: session, session } as never);
    await settle(2500);
    assert.equal(count(await userTexts(app, session), NUDGE), 1);
    assert.equal(workerRecord(fmHome, "task-cut")?.busy, false);
    assert.equal(busyRecord(fmHome, "task-cut")?.state, "idle");
    await say(app, session, "show the task env");
    assert.ok((await toolSaid(app, session)).some((text) => text.includes(`home=${fmHome} marker=none server=none token=none`)));
    const offered = await offeredTools(app, session);
    for (const name of SUPERVISOR_TOOLS) assert.ok(!offered.includes(name), `${name} stays hidden after restart`);
    const sandbox = await sandboxTools(app, session);
    for (const name of SUPERVISOR_TOOLS) {
        assert.ok(!sandbox.listed.some((tool) => tool.name === name), `${name} stays out of ALL_TOOLS after restart`);
        assert.ok(!sandbox.bindings.includes(name), `${name} has no sandbox binding after restart`);
    }
    await say(app, session, "force supervisor tool fm_branch_processed");
    assert.ok((await toolSaid(app, session)).some((text) => text.includes("[pocket-worker]") && text.includes("fm_branch_processed")));
});
