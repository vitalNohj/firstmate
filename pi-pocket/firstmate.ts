/**
 * Firstmate: runs a Firstmate primary's main chat inside Pi Pocket. In a session whose folder is a Firstmate home it
 * marks every bash call with the session's Pi Pocket identity, keeps the watcher running as a durable background task
 * once the session holds the home's lock, delivers each watcher wake as a follow-up, guards turn ends and tool calls
 * the way Firstmate's Pi extensions do, and offers the fm_watch_arm_pocket repair tool. Once the session holds the
 * lock it also starts the supervision branch: one linked Pi Pocket session per home, titled "Firstmate supervision",
 * that takes eligible wakes and records their outcomes in the durable store. Away and quiet postures reuse that
 * session; away captain outcomes wait for the human return (docs/pi-supervision-branch.md "Pi Pocket"). An opted-in
 * runner primary gets a separate monitor and bounded main-only wake handling, not a native watcher or branch.
 * Install it with Firstmate's bin/fm-pi-pocket-install.sh, then turn it on in Menu → Extensions.
 * Where Pi Pocket can present an extension's own inputs, /firstmate-calm toggles folding for all Firstmate inputs on
 * this server. The model still reads each one in full, and the supervision session's own prompts stay ordinary messages.
 *
 * @pocketExtraPaths
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import {
    AgentDoc,
    defineExtension,
    defineTask,
    defineTool,
    GenerationTask,
    LiveDoc,
    hook,
    section,
    ToolTask,
    wrapSection,
    wrapTool,
} from "@earendil-works/pi-durable";
import { awaitWithContext, type Context, withAbortSignal } from "@earendil-works/chord/context";
import type { ConversationHandle, ConversationId, GenerationHooks, HookApi, SubmissionDraft, SubmissionId, ToolExecutionApi, ToolRegistration, TaskRuntime, Tx } from "@earendil-works/pi-durable";
import type { ExecutionEnv, FileError, Result } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createBashTool } from "@earendil-works/pi-durable/tools";
import type { Host, Web } from "./_pocket.d.ts";

// Tools return `output`: version 2 of Pi Pocket's extension API.
export const pocketApi = 2;
// Home admission and all local-only supervision paths below check the session's environment.
export const remoteSessions = true;

/** The Pi Pocket server process: the lock anchor of every session it serves (part 1's marker contract). */
const SERVER_PID = String(process.pid);
/** One server process: a watcher task created under another one was re-driven by a restart. */
const BOOT = `${process.pid}-${Math.round(performance.timeOrigin)}`;
/**
 * This server process's worker-bridge secret: only the marked commands of a Firstmate home's own sessions get it, never
 * a worker's, and it is never written to disk, so a bridge request carrying it came from one of those commands even
 * where another process's environment cannot be read. It survives module reloads: an in-flight command can still
 * carry the secret from the previous module instance.
 */
const BRIDGE_TOKEN = ((globalThis as Record<symbol, unknown>)[Symbol.for("firstmate.pi-pocket.bridge-token")] ??= randomUUID()) as string;
/** The supervision session's restricted secret, retained across drop-in reloads in this server process, never on disk. */
const BRANCH_BRIDGE_TOKEN = ((globalThis as Record<symbol, unknown>)[Symbol.for("firstmate.pi-pocket.branch-bridge-token")] ??= randomUUID()) as string;
const WATCH_KIND = "x.firstmate.watch";
const REPAIR_TOOL = "fm_watch_arm_pocket";
const SESSION_PREFIX = "pi-pocket:";
const OPERATIONAL_PREFIX = "\u2063FIRSTMATE_OP: v1 ";
const COMPACTED = "The conversation history before this point was compacted into the following summary:";
const DIGEST_LIMIT = 512 * 1024;
const DIGEST_TRUNCATED =
    "\n\nPI POCKET SESSION-START DELIVERY TRUNCATED - the digest exceeded 512 KiB. Treat omitted context as unread and inspect the named files directly before acting on it.";
const MANUAL_START = "Run `bin/fm-session-start.sh` now, exactly once, before executing any other instructions.";
/** The entry a fresh conversation's session-start digest is placed as, ahead of the model's first answer. */
const START_KIND = "x.firstmate.session-start";
/** Main-conversation submits, when Pi Pocket can present an extension's own inputs. Stored kinds are forever. */
const OPERATIONAL_KIND = "x.firstmate.operational";
const PRESENTATION_LABEL = "Firstmate";
/** The shell model, stated because models trained on a persistent shell otherwise prefix a defensive cd. */
const SHELL_MODEL = "Every bash call starts a new shell in this conversation's working directory; a cd never carries over to the next call.";
const GUARD_HEADER =
    "TURN WOULD END BLIND - supervision is off. The watcher cycle is missing, failed, or unhealthy. Follow the harness recovery instruction below before ending the turn.\n\n";

/** Pi Pocket's own tools that start or steer work outside the fleet (protocol step 8: delegate only via bin/fm-spawn.sh). */
const POCKET_DELEGATION = new Set([
    "subagent",
    "team",
    "schedule",
    "session_start",
    "session_send",
    "session_schedule",
    "session_watch_pr",
    "watch_pr",
    "repo_watch",
]);
/** Coding tools the delegation script never matches: no script run for them. */
const CODING_TOOLS = new Set(["read", "write", "edit", "bash"]);

/** The supervision branch: its title in Pi Pocket's session list, its tools, and the tools main uses for its outcomes. */
const BRANCH_TITLE = "Firstmate supervision";
const REPORT_TOOL = "fm_branch_report";
const OUTCOMES_TOOL = "fm_branch_outcomes";
const PROCESSED_TOOL = "fm_branch_processed";
const POSTURE_TOOL = "fm_posture_pocket";
/** Supervisor-only tools: never offered to a task worker, and refused even when a call arrives anyway. */
const SUPERVISOR_TOOLS = new Set([REPAIR_TOOL, REPORT_TOOL, OUTCOMES_TOOL, PROCESSED_TOOL, POSTURE_TOOL]);
/**
 * Context tools from the billion-context Pi Pocket extension. They only manage this session's own context and never
 * touch fleet state, so the branch may use them; every other tool stays blocked.
 */
const CONTEXT_TOOLS = ["compress", "decompress", "search_context", "acp_status", "acp_cache"] as const;
const BRANCH_TOOLS = new Set(["read", "bash", REPORT_TOOL, ...CONTEXT_TOOLS]);
/** The branch's first message, before any wake: it only has to wait, and it may manage its own context. */
const BRANCH_INTRO =
    "This is the Firstmate supervision session for this home. The Firstmate drop-in sends it each routine fleet wake the main Firstmate session hands over. Nothing to do until the first wake: reply only with \"ready\". You may use read, bash, fm_branch_report, and the context tools compress, decompress, search_context, acp_status, and acp_cache, which only manage this session's own context.";
/** State files the drop-in owns, under the home's state directory (operational-home-layout). */
const HANDOFF_RECEIPT = ".pocket-handoff";
const LOCAL_HANDOFF = ".pocket-handoff.json";
const handoffLane = (home: string) => join(stateOf(home), LOCAL_HANDOFF);
const BRANCH_RECORD = ".pocket-branch";
const BRANCH_TURN = ".pocket-branch-turn";
const BRANCH_PROCESSING = ".pocket-branch-processing";
const MIRROR_CURSOR = ".pocket-branch-mirror";
const MIRROR_FEED = ".pocket-branch-mirror-feed";
/** Last main input examined for a human return, so a tool round or a resumed run cannot return on the same input. */
const POSTURE_INPUT = ".pocket-posture-input";
/** The dialog mirror's bounds: per entry, per wake, and for a branch that has seen nothing of this main session yet. */
const MIRROR_ENTRY_CHARS = 4000;
const MIRROR_ITEMS = 40;
const MIRROR_FRESH_ITEMS = 12;
/** Consecutive branch failures that latch it off, and the cooling-off period, which doubles up to its maximum. */
const LATCH_THRESHOLD = 2;
const LATCH_BASE_MS = 5 * 60 * 1000;
const LATCH_MAX_MS = 60 * 60 * 1000;
/** Pi thinking levels, used when the host does not list them. The branch extension owns the same vocabulary. */
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
/**
 * No listed model can be used. The notice names the fix: Pi Pocket's list for subagents and linked sessions.
 */
const MODEL_LIST_NOTICE =
    "Firstmate could not start its supervision session, so wakes go to this session until it can: add a model to Pi Pocket's list for subagents and linked sessions.";
// The Pi branch's processing request, word for word (.pi/extensions/fm-branch-supervision.ts), so main processes
// a Pi Pocket branch's outcomes under the same contract.
const PROCESSING_INSTRUCTION =
    "This is a supervision processing request delivered automatically by the supervision branch. " +
    "It was not typed by the captain. " +
    "The outcomes below are stored durably, and each was recorded earlier, possibly before a restart or a switch of primary, so the captain may already have seen it and it may already have been handled; each fleet event is already handled, so do not re-drain, re-run, or acknowledge the wake. " +
    "Each outcome says what was true when it was recorded and how long ago, so check the task's current state first. " +
    "An abbreviated line is incomplete: read the full outcome before acting on, relaying, or acknowledging it, using that line's lookup --seqs command. " +
    "First sort the outcomes by that current state into still open and already settled, such as a decision since answered, a PR since merged, or a task since finished. " +
    "Your reply to the captain covers only the still-open outcomes: give the captain a visible response where one is due, answer or escalate a decision, or act on a blocker or failure. " +
    "Write that reply as if the settled outcomes had never been listed: leave them out entirely, without naming them, summarizing them, or saying they are settled, because checking them is all the processing they need. " +
    "When every outcome below is processed, call fm_branch_processed with through={N} exactly once. " +
    "Until that call the outcomes stay open and are presented again; an answer that does not make that call never counts as processing.";

function positive(name: string, fallback: number): number {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
}

const RETRY_BASE_MS = positive("FM_WATCH_REARM_RETRY_BASE_MS", 250);
const RETRY_MAX_MS = positive("FM_WATCH_REARM_RETRY_MAX_MS", 4000);
const RETRY_LIMIT = positive("FM_WATCH_REARM_RETRY_LIMIT", 5);
const READY_TIMEOUT_MS = positive("FM_WATCH_ARM_READY_TIMEOUT_MS", 12000);
const RETIRE_TIMEOUT_MS = 1000;
/** How long a held-back delivery waits before it asks again, when no limit change wakes it first. */
const HELD_RECHECK_MS = positive("FM_POCKET_HELD_RECHECK_MS", 30000);
/** How long one branch turn may run before its wake goes to main instead. */
const BRANCH_TURN_TIMEOUT_MS = positive("FM_POCKET_BRANCH_TURN_TIMEOUT_MS", 20 * 60 * 1000);

// ---------------------------------------------------------------------------------------------------------------
// Processes

type Ran = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

/** Run a command to its end without blocking the server; a failure to start is code null. */
function run(
    command: string,
    args: readonly string[],
    options: { cwd: string; env?: Record<string, string>; input?: string; limit?: number },
): Promise<Ran> {
    const limit = options.limit ?? 1024 * 1024;

    return new Promise((resolve) => {
        let stdout = "";
        let stderr = "";
        const child = spawn(command, args, {
            cwd: options.cwd,
            env: { ...process.env, ...options.env },
            stdio: ["pipe", "pipe", "pipe"],
        });
        child.stdout.on("data", (chunk: Buffer) => {
            if (stdout.length <= limit) stdout += chunk.toString();
        });
        child.stderr.on("data", (chunk: Buffer) => {
            if (stderr.length <= limit) stderr += chunk.toString();
        });
        child.on("error", (error) => resolve({ code: null, signal: null, stdout, stderr: `${stderr}${error.message}` }));
        child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
        child.stdin.on("error", () => {});
        child.stdin.end(options.input ?? "");
    });
}

/** The marker of part 1: this conversation, served by this server, so bin/fm-lock.sh can bind the lock to it. */
function markerEnv(home: string, conversationId: ConversationId): Record<string, string> {
    return { FM_HOME: home, FM_PI_POCKET_CONVERSATION: String(conversationId), FM_PI_POCKET_SERVER_PID: SERVER_PID, FM_PI_POCKET_BRIDGE_TOKEN: BRIDGE_TOKEN };
}

function signalsOf(...signals: (AbortSignal | undefined)[]): AbortSignal {
    return AbortSignal.any(signals.filter((signal): signal is AbortSignal => signal !== undefined));
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();

    return new Promise((resolve, reject) => {
        const stop = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", stop);
            resolve();
        }, ms);
        signal.addEventListener("abort", stop, { once: true });
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Firstmate homes and the session lock

const HOME_OPT_IN = "config/pi-pocket-home-id";
const HOME_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HOME_PROBE_MS = 5000;
const HOME_RETRY_MS = 5000;
const HOME_COMMAND_MS = 12000;
const HOME_COMMAND_CHARS = 64 * 1024;
const RUNNER_OWNER_VERSION = "pi-pocket-runner-v1";
const RUNNER_OWNER_HELPER = "pi-pocket/runner-owner.sh";
const RUNNER_MONITOR_HELPER = "pi-pocket/runner-monitor.sh";
const RUNNER_UPDATE_REQUIRED = { kind: "paused", detail: "Firstmate on this computer is out of date. Update it to turn monitoring on." } as const;
const RUNNER_DIGEST_BYTES = 49152;
const RUNNER_TOOL = "fm_runner";
const RUNNER_KIND = "x.firstmate.runner-monitor";
const RUNNER_POLL_MS = positive("FM_POCKET_RUNNER_POLL_MS", 15_000);
const RUNNER_RETRY_MS = positive("FM_POCKET_RUNNER_RETRY_MS", 90_000);
const RUNNER_WORKER_WAIT_MS = 15_000;
const RUNNER_WORKER_TIMEOUT = `Timed out after ${RUNNER_WORKER_WAIT_MS / 1000}s waiting for runner-worker-command; this operation did not start.`;
const RUNNER_NO_SUPERVISION = "Runner supervision is not enabled for this conversation.";
const RUNNER_PROMPT = [
    "This is a Firstmate home on a linked computer.",
    "The add-on runs the startup preview when the home is claimed. The server-only watcher, session-start digest machinery, turn-end guard, and posture commands are not available here.",
    "Delegate project work on this computer instead of doing it directly. Keep design decisions and review their work in the main conversation.",
    SHELL_MODEL,
].join(" ");
const RUNNER_WORKER_PROMPT = "For managed workers use fm_runner with action worker, operation spawn, send, control, or teardown, a task ID, and args as separate strings after the task ID. These call fm-spawn, fm-send, fm-control, or fm-teardown on this computer. Spawn requires config/backend to name pi-pocket and uses only the pi harness. Do not use raw bash for these lifecycle operations. For /afk or /quiet use fm_posture_pocket when managed sessions are enabled.";
const RUNNER_PREVIEW_PROMPT = "Until the home is claimed, managed workers are unavailable. Use Pi Pocket subagents or linked sessions on the same computer to delegate project work.";
// FileSystem.id is a namespace, not a runner ID. Only the documented Node namespace admits legacy server I/O.
const SERVER_FILES = new NodeExecutionEnv({ cwd: "/" }).id;

type EnvSource = {
    readonly env?: ExecutionEnv | TaskRuntime<unknown, { phase: string }, unknown, object>["env"];
    readonly signal?: AbortSignal;
};

type Placement = "server" | "nonlocal" | "unknown";
type HomeCheck =
    | { kind: "local"; placement: "server"; home: string; ops: HomeOps }
    | { kind: "preview"; placement: "nonlocal"; home: string; homeId: string; ops: HomeOps }
    | { kind: "not-home"; placement: Placement; optInMissing?: true }
    | { kind: "unavailable"; placement: Placement };

/** One invocation's filesystem and shell. A missing file is not a failed transport or cancelled observation. */
class HomeOps {
    readonly env: ExecutionEnv;

    constructor(env: ExecutionEnv) {
        this.env = env;
    }

    private async file<T>(read: () => Promise<Result<T, FileError>>, context: Context): Promise<T | undefined> {
        context.abortSignal?.throwIfAborted();
        const result = await awaitWithContext(read(), context);
        context.abortSignal?.throwIfAborted();
        if (result.ok) return result.value;
        if (result.error.code === "not_found" || result.error.code === "not_directory") return undefined;
        throw result.error;
    }

    canonicalPath(path: string, context: Context) {
        return this.file(() => this.env.canonicalPath(path, context), context);
    }

    joinPath(parts: string[], context: Context) {
        return this.file(() => this.env.joinPath(parts, context), context);
    }

    async info(path: string, context: Context, follow = true) {
        const info = await this.file(() => this.env.fileInfo(path, context), context);
        if (!follow || info?.kind !== "symlink") return info;
        const target = await this.canonicalPath(path, context);
        return target === undefined ? undefined : this.file(() => this.env.fileInfo(target, context), context);
    }

    /** Read at most one byte over the limit, from a regular file without following a final symlink. */
    async read(path: string, limit: number, context: Context): Promise<string | undefined> {
        const file = await this.file(() => this.env.openBinaryReader(path, { noFollow: true }, context), context);
        if (file === undefined) return undefined;
        try {
            const bytes = await this.file(() => file.read(0, limit + 1, context), context);
            return bytes === undefined || bytes.byteLength > limit ? undefined : new TextDecoder().decode(bytes);
        } finally {
            await awaitWithContext(file.close(context), context);
        }
    }

    /** Finite argv checks, without using a shell or spilling output into the session's files. */
    async exec(argv: readonly [string, ...string[]], env: Record<string, string>, context: Context, limitMs = HOME_COMMAND_MS) {
        const invocation = withAbortSignal(AbortSignal.timeout(limitMs), context);
        let stdout = "";
        let stderr = "";
        invocation.abortSignal?.throwIfAborted();
        const result = await awaitWithContext(this.env.exec(argv, {
            env,
            timeout: limitMs / 1000,
            onOutput: (text, _context, { stream }) => {
                if (stream === "stdout") stdout += text.slice(0, HOME_COMMAND_CHARS - stdout.length);
                else stderr += text.slice(0, HOME_COMMAND_CHARS - stderr.length);
            },
        }, invocation), invocation);
        invocation.abortSignal?.throwIfAborted();
        if (!result.ok) throw result.error;
        return { code: result.value.exitCode, stdout, stderr };
    }
}

/**
 * Hooks from Durable receive a runtime (env function); codemode hooks and tools receive api.env directly.
 * Neither an agent snapshot nor a server path can substitute for an unavailable environment.
 */
async function executionEnv(source: EnvSource, context: Context): Promise<ExecutionEnv | undefined> {
    context.abortSignal?.throwIfAborted();
    return typeof source.env === "function" ? await awaitWithContext(source.env(context), context) : source.env;
}

async function checkHome(source: EnvSource, context: Context): Promise<HomeCheck> {
    const probe = withAbortSignal(signalsOf(source.signal, AbortSignal.timeout(HOME_PROBE_MS)), context);
    let placement: Placement = "unknown";
    try {
        const env = await executionEnv(source, probe);
        if (env === undefined || env.cwd === "") return { kind: "unavailable", placement };
        placement = env.id === SERVER_FILES ? "server" : "nonlocal";
        const ops = new HomeOps(env);
        const home = await ops.canonicalPath(".", probe);
        if (home === undefined) return { kind: "not-home", placement };
        const [agents, start, git] = await Promise.all([
            ops.info("AGENTS.md", probe), ops.info("bin/fm-session-start.sh", probe), ops.info(".git", probe),
        ]);
        if (agents?.kind !== "file" || start?.kind !== "file" ||
            (git?.kind !== "directory" && (await ops.info(".fm-secondmate-home", probe))?.kind !== "file")) {
            return { kind: "not-home", placement };
        }
        // Preserve the local path used by existing locks, watcher tasks and branch records.
        if (placement === "server") return { kind: "local", placement, home: env.cwd, ops };
        const optIn = await ops.info(HOME_OPT_IN, probe, false);
        if (optIn?.kind === "file" && optIn.size <= 64) {
            const expected = await ops.joinPath([home, HOME_OPT_IN], probe);
            if (expected !== undefined && (await ops.canonicalPath(HOME_OPT_IN, probe)) === expected) {
                const homeId = (await ops.read(HOME_OPT_IN, 64, probe))?.trim().toLowerCase() ?? "";
                if (HOME_ID.test(homeId)) return { kind: "preview", placement, home, homeId, ops };
            }
        }
        return { kind: "not-home", placement, optInMissing: true };
    } catch {
        return { kind: "unavailable", placement };
    }
}

function homeNotice(check: HomeCheck): string | undefined {
    if (check.kind === "preview") return `Firstmate home found at ${JSON.stringify(check.home)} on the session's computer. ${RUNNER_NO_SUPERVISION}`;
    if (check.kind === "unavailable") return "Firstmate home check unavailable. No Firstmate supervision actions ran for this check.";
    if (check.kind === "not-home" && check.optInMissing) return `Not a Firstmate home: no valid ${HOME_OPT_IN} on the session's computer. To opt in, set up the UUID file manually on that computer.`;
    return undefined;
}

type Replacement = { from: number; to: number; by: string };
type OwnerInput = { person: string; text: string };
type ArchiveAdoption = { key: string; children: Adoptable[] };
type Handoff = { from: number; to: number; person: string; adoption?: ArchiveAdoption };
type RunnerHandoff = Handoff & {
    preparing?: "archive" | "undo";
    cancelling?: true;
    destinationArchive?: { value: true; observer: string };
    // Undo's commit point, decided under the owner index lock that also records Pocket's archive events.
    committed?: true;
};
const pocketId = (id: number) => id as unknown as ConversationId;
const validPocketId = (id: number) => Number.isSafeInteger(id) && id > 0;

/** What the drop-in saw of owner-made roots and archives, in Pocket's data folder, so a restart keeps it. */
const HANDOFF_OBSERVATIONS = "firstmate-handoff-observations.json";
type Observations = { order: number; roots: Record<string, { person: string; order: number }>; archives: Record<string, number> };

function loadObservations(path: string | undefined): Observations {
    const empty: Observations = { order: 0, roots: {}, archives: {} };
    if (path === undefined) return empty;
    let parsed: unknown;
    try {
        parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
        return empty;
    }
    const object = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value);
    if (!object(parsed)) return empty;
    const saved = parsed as Partial<Observations>;
    if (!object(saved.roots ?? {}) || !object(saved.archives ?? {})) return empty;
    const order = Number.isSafeInteger(saved.order) && saved.order! > 0 ? saved.order! : 0;
    const valid = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= order;
    const roots: Observations["roots"] = {};
    const archives: Observations["archives"] = {};
    for (const [id, root] of Object.entries(saved.roots ?? {})) {
        if (validPocketId(Number(id)) && typeof root?.person === "string" && valid(root.order)) roots[id] = { person: root.person, order: root.order };
    }
    for (const [id, at] of Object.entries(saved.archives ?? {})) {
        if (validPocketId(Number(id)) && valid(at)) archives[id] = at;
    }
    return { order, roots, archives };
}

/** A map that reports each change, including a claim that consumes a root, so the change is saved. */
class SavedMap<K, V> extends Map<K, V> {
    #changed: (() => void) | undefined;
    constructor(entries: [K, V][], changed: () => void) {
        // Map's constructor adds through set, before this class's fields exist.
        super();
        for (const [key, value] of entries) super.set(key, value);
        this.#changed = changed;
    }
    override set(key: K, value: V): this {
        super.set(key, value);
        this.#changed?.();
        return this;
    }
    override delete(key: K): boolean {
        const had = super.delete(key);
        if (had) this.#changed?.();
        return had;
    }
}

/** Pocket events, not a title, a copied prompt, or the proximity of a fork and an archive, authorize a handoff. */
function observeHandoffs(host: Partial<Host>, web?: PocketSurface) {
    // The events arrive once. An archive before a restart must still let the next owner root claim after it.
    const path = typeof host.dataDir === "string" ? join(host.dataDir, HANDOFF_OBSERVATIONS) : undefined;
    const saved = loadObservations(path);
    // Save before the event handler returns: Pocket does not send an event again after a restart.
    // An archive stays while Pocket keeps that session archived. A root stays until a handoff or runner admission
    // uses it. Both leave when Pocket removes the session, so Pocket's own sessions bound the record.
    const save = () => {
        if (path === undefined) return;
        const snapshot: Observations = { order, roots: Object.fromEntries(roots), archives: Object.fromEntries(archives) };
        const staged = `${path}.tmp-${SERVER_PID}-${randomUUID()}`;
        try {
            writeFileSync(staged, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
            renameSync(staged, path);
        } catch (error) {
            try { rmSync(staged, { force: true }); } catch { /* The warning below matters more than a stray staged file. */ }
            host.notice?.("warning", `Firstmate could not save what it saw of a session archive, so a restart may lose it: ${(error as Error).message}`);
        }
    };
    const roots = new SavedMap(Object.entries(saved.roots).map(([id, root]) => [Number(id), root]), save);
    const archives = new SavedMap(Object.entries(saved.archives).map(([id, at]) => [Number(id), at]), save);
    const replacements = new Map<number, Replacement>();
    const inputs = new Map<string, OwnerInput>();
    const inputWaiters = new Map<number, () => void>();
    const onArchive = new Set<(id: number) => void>();
    const onReplace = new Set<(event: Replacement) => Promise<void>>();
    let order = saved.order;
    let supportsUndo = false;
    if (typeof host.on === "function") {
        const stops = [
            host.on("session.created", ({ conversationId, createdBy, forkedFrom, linkedFrom }) => {
                if (createdBy !== undefined && forkedFrom === undefined && linkedFrom === undefined && host.roleOf?.(createdBy) === "owner") {
                    roots.set(conversationId, { person: createdBy, order: ++order });
                }
            }),
            host.on("session.archived", ({ conversationId, archived }) => {
                if (archived) {
                    archives.set(conversationId, ++order);
                    for (const listener of onArchive) listener(conversationId);
                } else {
                    archives.delete(conversationId);
                }
            }),
            host.on("message.sent", ({ conversationId, by, submissionId, text, via }) => {
                if (via !== undefined || host.roleOf?.(by) !== "owner") return;
                inputs.set(`${conversationId}:${submissionId}`, { person: by, text });
                if (inputs.size > 256) inputs.delete(inputs.keys().next().value!);
                inputWaiters.get(conversationId)?.();
            }),
        ];
        try {
            // A removed session's id is never shown again. Pocket before 0.30.0 has no such event.
            stops.push(host.on("session.removed", ({ conversationId }) => {
                roots.delete(conversationId);
                archives.delete(conversationId);
            }));
        } catch {
            // Without the event, a removed archived session keeps its small entry.
        }
        try {
            // Pocket rejects unknown events. Stay compatible with declarations and servers from before Undo handoff.
            const subscribe = host.on as unknown as (name: "session.replaced", listener: (event: Replacement) => unknown) => () => void;
            stops.push(subscribe("session.replaced", ({ from, to, by }) => {
                if (validPocketId(from) && validPocketId(to) && from !== to && host.roleOf?.(by) === "owner") {
                    const event = { from, to, by };
                    replacements.set(from, event);
                    return Promise.all([...onReplace].map((listener) => listener(event)));
                }
            }));
            supportsUndo = true;
        } catch {
            // Older Pocket: the existing lock and runner handoff rules still apply.
        }
        for (const stop of stops) web?.onDispose?.(stop);
    }

    const ownerInput = async (api: Pick<HookApi, "conversationId" | "snapshot">, context: Context): Promise<OwnerInput | undefined> => {
        const id = Number(api.conversationId);
        const requester = host.requesterOf?.(api.conversationId);
        if (requester === undefined || host.roleOf?.(requester) !== "owner") return undefined;
        const run = (await api.snapshot(LiveDoc, api.conversationId, context))?.run;
        if (run === undefined || run.inputs.length === 0) return undefined;
        const find = () => {
            const input = inputs.get(`${id}:${run.inputs.at(-1)}`);
            return input?.person === requester ? input : undefined;
        };
        if (find() !== undefined) return find();
        // Pocket emits message.sent after it commits the submission. Let it catch up, but never infer authorship.
        await new Promise<void>((resolve) => {
            inputWaiters.set(id, () => { if (find() !== undefined) resolve(); });
            setTimeout(resolve, 500).unref();
        });
        inputWaiters.delete(id);
        return find();
    };
    const replacement = (from: number, to: number) => {
        const event = replacements.get(from);
        const requester = host.requesterOf?.(pocketId(to));
        return event?.to === to && !archives.has(to) && host.roleOf?.(event.by) === "owner" &&
            (requester === undefined || requester === event.by) ? event : undefined;
    };
    const archiveClaim = (from: number, to: number, person: string) => {
        const archived = archives.get(from);
        const root = roots.get(to);
        return archived !== undefined && !replacements.has(from) && !archives.has(to) && root?.person === person &&
            root.order > archived && host.roleOf?.(person) === "owner" && host.requesterOf?.(pocketId(to)) === person;
    };
    return { supportsUndo, roots, archives, replacements, onArchive, onReplace, ownerInput, replacement, archiveClaim, adopt: adoptArchived(host) };
}

type SessionHandoffs = ReturnType<typeof observeHandoffs>;

type RunnerBinding = {
    person: string;
    home: string;
    homeId: string;
    generation: string;
    archived?: { value: boolean; observer: string };
    retiring?: boolean;
    handoff?: RunnerHandoff;
    branch?: RunnerBranch;
};
type RunnerBranch = {
    key: string;
    model?: string;
    thinking?: string;
    session?: number;
    address?: string;
    closed?: boolean;
    startedAt?: number;
    mirror?: number;
    processing?: { through: number; next: number };
    turn?: { token: string; rows: string[]; tasks: string[]; unscoped: boolean; start: number; reported: boolean };
};
type RunnerIndex = { installation: string; sessions: Record<string, RunnerBinding> };
type RunnerClaim = Pick<RunnerBinding, "person" | "home" | "homeId" | "generation"> & { installation: string };
type RunnerPreview = { notice: string; digest?: string; claim?: RunnerClaim };
type RunnerDelivery = { token: string; attempt: number; requestId: string; retryAt: number };
type RunnerPhase = ({ phase: "poll" } | { phase: "deliver" }) & {
    cursor: string;
    lastGood: number;
    misses: number;
    delivery?: RunnerDelivery;
};
type RunnerRuntime = TaskRuntime<RunnerClaim, RunnerPhase, null, object>;
type RunnerCommandRun = { kind: "ran" } & Awaited<ReturnType<HomeOps["exec"]>>;
const runnerOperationUnsupported = ({ code, stdout, stderr }: Omit<RunnerCommandRun, "kind">) => code === 2 && stdout === "" && stderr === "";
type RunnerCommandResult = RunnerCommandRun | { kind: "paused"; detail: string } | { kind: "offline" };
type RunnerHealth = { state: "healthy" | "offline" | "paused"; lastGood: number; detail?: string };
type RunnerCommit = { readonly conversationId: ConversationId; commit(change: (tx: Tx) => Promise<undefined>, context: Context): Promise<unknown> };
const sameClaim = (a: RunnerClaim | undefined, b: RunnerClaim) => a !== undefined && a.person === b.person &&
    a.home === b.home && a.homeId === b.homeId && a.generation === b.generation && a.installation === b.installation;

type TransactionAdmission = (tx: Tx, draft: SubmissionDraft) => Promise<SubmissionId>;

/** Pi 1.7 names transactional admission separately; submit(draft, context) is unchanged. */
function admitInTask(
    conversation: { admit: TransactionAdmission } | { submit: TransactionAdmission },
    tx: Tx,
    draft: SubmissionDraft,
): Promise<SubmissionId> {
    return "admit" in conversation ? conversation.admit(tx, draft) : conversation.submit(tx, draft);
}

async function runnerHelper(checked: Extract<HomeCheck, { kind: "preview" }>, context: Context) {
    const { ops, home } = checked;
    const probe = withAbortSignal(AbortSignal.timeout(HOME_PROBE_MS), context);
    const path = await ops.joinPath([home, RUNNER_OWNER_HELPER], probe);
    if ((await ops.info(".git", probe, false))?.kind !== "directory" ||
        (await ops.info(".fm-secondmate-home", probe, false)) !== undefined ||
        path === undefined || (await ops.info(RUNNER_OWNER_HELPER, probe, false))?.kind !== "file" ||
        (await ops.canonicalPath(RUNNER_OWNER_HELPER, probe)) !== path) return undefined;
    return path;
}

function runnerOwner(installation: string, conversation: string, binding: RunnerBinding) {
    return [RUNNER_OWNER_VERSION, installation, binding.homeId, conversation, binding.generation].join("\t");
}

// An unsupported helper cannot check for a fence left by a newer invocation.
// Try the same runner claim mutex without reclaiming locks. Contention keeps the journal.
const RUNNER_UNPREPARED_PROBE = `
set -eu
umask 077
home=$1
state="$home/state"
[ "$(pwd -P)" = "$home" ]
for dir in "$home/bin" "$state"; do [ -d "$dir" ] && [ ! -L "$dir" ] || exit 1; done
for lib in fm-wake-lib.sh fm-session-lock-lib.sh; do
    [ -f "$home/bin/$lib" ] && [ ! -L "$home/bin/$lib" ] || exit 1
done
unset FM_LOCK_OWNER_SCOPE
export FM_HOME="$home" FM_ROOT_OVERRIDE="$home" FM_STATE_OVERRIDE="$state"
. "$home/bin/fm-wake-lib.sh"
. "$home/bin/fm-session-lock-lib.sh"
mutex="$state/.lock.acquire"
deadline=$((SECONDS + 2))
while [ -e "$mutex" ] || [ -L "$mutex" ] || ! fm_lock_try_create "$mutex"; do
    [ "$SECONDS" -lt "$deadline" ] || exit 1
    sleep 0.1
done
trap 'fm_lock_release "$mutex"' EXIT
trap 'exit 1' HUP INT TERM
[ "$(fm_pocket_runner_lock_record "$state")" = "$2" ] && [ -x "$state/.lock" ] || exit 1
fence="$state/.lock/runner-handoff"
[ ! -e "$fence" ] && [ ! -L "$fence" ] || exit 1
printf 'unprepared\\n'
`;

/** A direct owner input can claim or hand off a home. Later turns can only resume the exact settled claim. */
function registerRunnerPreview(host: Partial<Host>, presented: boolean, supervision: ReturnType<typeof createSupervision>, workers: Workers, handoffs: SessionHandoffs, web?: PocketSurface) {
    const path = typeof host.dataDir === "string" ? join(host.dataDir, "firstmate-runner-owners.json") : undefined;
    if (path === undefined || host.on === undefined) return undefined;
    const observer = randomUUID();
    const archive = new Map<number, boolean>();
    const attended = new Map<number, RunnerClaim>();
    const retiring = new Set<number>();
    const boundIds = new Set<number>();
    const health = new Map<number, RunnerHealth>();
    const resumeUpdateNotice = new Set<number>();
    const branches = new Map<number, number>();
    const requestFor = requests(host);
    const branchNotices = new Map<number, string>();
    const { adopt } = handoffs;

    const load = async (): Promise<RunnerIndex> => {
        const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return undefined;
        });
        if (file === undefined) return { installation: randomUUID(), sessions: {} };
        const index = file.isFile() ? await readJson<RunnerIndex>(path) : undefined;
        if (index == null || !HOME_ID.test(index.installation) || index.sessions == null ||
            typeof index.sessions !== "object" || Array.isArray(index.sessions)) throw new Error("invalid runner owner index");
        return index;
    };
    web?.onDispose?.(host.on("session.archived", ({ conversationId, archived }) => {
        archive.set(conversationId, archived);
        if (archived) attended.delete(conversationId);
        return changeRecord(path, async () => {
            const index = await load();
            const binding = index.sessions[conversationId];
            if (binding !== undefined) binding.archived = { value: archived, observer };
            // The destination of a pending Undo has no binding of its own yet.
            const pending = Object.values(index.sessions).find((entry) => entry.handoff?.to === conversationId)?.handoff;
            if (pending !== undefined) pending.destinationArchive = archived ? { value: true, observer } : undefined;
            if (binding !== undefined || pending !== undefined) await writeJson(path, index);
        });
    }));

    const lookup = async (id: ConversationId): Promise<RunnerClaim | undefined> => {
        const index = await load();
        const binding = index.sessions[Number(id)];
        if (binding === undefined) return undefined;
        boundIds.add(Number(id));
        if (binding.retiring === true) retiring.add(Number(id));
        if (binding.archived?.value === true && !archive.has(Number(id))) archive.set(Number(id), true);
        if (binding.handoff !== undefined) return undefined;
        const { home, homeId, generation, person } = binding;
        if (typeof home !== "string" || typeof person !== "string" || !HOME_ID.test(homeId) || !HOME_ID.test(generation)) {
            throw new Error("invalid runner binding");
        }
        return { home, homeId, generation, person, installation: index.installation };
    };
    const isBound = async (id: ConversationId) => boundIds.has(Number(id)) || (await lookup(id).catch(() => undefined)) !== undefined;
    const branchOfRunner = async (id: ConversationId) => {
        const child = Number(id);
        const index = await load();
        for (const [main, binding] of Object.entries(index.sessions)) {
            if (binding.branch?.session === child) branches.set(child, Number(main));
        }
        const main = branches.get(child);
        const branch = main === undefined ? undefined : index.sessions[main]?.branch;
        return main === undefined ? undefined : { main: main as unknown as ConversationId, branch: branch?.session === child ? branch : undefined };
    };
    const changeBranch = (main: ConversationId, claim: RunnerClaim, update: (previous: RunnerBranch | undefined) => RunnerBranch | undefined) => changeRecord(path, async () => {
        const index = await load();
        const binding = index.sessions[Number(main)];
        if (binding?.generation !== claim.generation || binding.retiring === true || binding.handoff !== undefined || index.installation !== claim.installation) throw new Error("runner branch binding changed");
        const next = update(binding.branch);
        if (next === undefined) delete binding.branch;
        else binding.branch = next;
        await writeJson(path, index);
        if (next?.session !== undefined) branches.set(next.session, Number(main));
        return next;
    });
    const ownerEligible = (id: ConversationId, claim: RunnerClaim) => {
        if (retiring.has(Number(id)) || archive.get(Number(id)) === true || host.roleOf?.(claim.person) !== "owner" ||
            typeof host.requesterOf !== "function") return false;
        // Pocket's requester is attribution, not a session ID. An automatic input need not have one.
        // A different identified person must not gain access to the bound owner's tools.
        const requester = host.requesterOf(id);
        return requester === undefined || requester === claim.person;
    };
    const active = (id: ConversationId, claim: RunnerClaim) => sameClaim(attended.get(Number(id)), claim) && ownerEligible(id, claim);
    const branchActor = async (id: ConversationId) => {
        const assigned = await branchOfRunner(id);
        if (assigned?.branch === undefined || assigned.branch.closed === true || archive.get(Number(id)) === true) return undefined;
        const claim = await lookup(assigned.main);
        return claim !== undefined && active(assigned.main, claim) && host.requesterOf?.(id) === claim.person ? { ...assigned, claim } : undefined;
    };
    const canUseTool = async (id: ConversationId) => {
        if (!attended.has(Number(id))) return (await branchActor(id).catch(() => undefined))?.branch?.turn !== undefined;
        const claim = await lookup(id).catch(() => undefined);
        return claim !== undefined && active(id, claim);
    };
    const noteHealth = (id: ConversationId, next: RunnerHealth) => {
        const previous = health.get(Number(id));
        health.set(Number(id), next);
        if (previous?.state === next.state) return;
        host.notice?.(next.state === "healthy" ? "info" : "warning", `Firstmate runner monitoring ${next.state}${next.detail === undefined ? "." : `: ${next.detail}`}`, id);
    };
    type WorkerAdmission = { deadline: number; grantCurrent?: () => Promise<boolean> };
    const command = async (id: ConversationId, claim: RunnerClaim, source: EnvSource, op: string, args: string[], context: Context,
        timeout = HOME_COMMAND_MS, worker?: WorkerAdmission): Promise<RunnerCommandResult> => {
        const authorized = async () => (worker?.grantCurrent === undefined || await worker.grantCurrent()) &&
            sameClaim(await lookup(id), claim) && active(id, claim);
        if (!(await authorized())) return { kind: "paused" as const, detail: "return to this conversation as its owner to check the binding." };
        const checked = await checkHome(source, context);
        if (checked.kind === "unavailable") return { kind: "offline" as const };
        if (checked.kind !== "preview" || checked.home !== claim.home || checked.homeId !== claim.homeId) {
            return { kind: "paused" as const, detail: "the bound runner home or its opt-in could not be verified." };
        }
        const helper = await runnerHelper(checked, context);
        if (helper === undefined || !(await authorized())) return { kind: "paused" as const, detail: "the runner helper or its authority could not be verified." };
        if (worker !== undefined && Date.now() >= worker.deadline) return { kind: "paused" as const, detail: RUNNER_WORKER_TIMEOUT };
        const argv = ["bash", helper, RUNNER_OWNER_VERSION, op, claim.home, claim.installation,
            claim.homeId, String(id), claim.generation, ...args] as const;
        let result = await checked.ops.exec(argv, {}, context, timeout);
        if (op.startsWith("branch-") && result.code === 0 && result.stdout === "busy\n" && result.stderr === "" && await authorized()) {
            // A busy receipt means the helper did not start the operation. Do not retry a lost reply.
            result = await checked.ops.exec(argv, {}, context, timeout);
        }
        if (!(await authorized())) return { kind: "paused" as const, detail: "the conversation's authority changed." };
        if (result.code === 0 && result.stdout === "unavailable\n") {
            // The owner helper checks the claim before reporting the monitor unavailable.
            // Only a missing file, not a link or other unsafe path, merits an update notice.
            const probe = withAbortSignal(AbortSignal.timeout(HOME_PROBE_MS), context);
            if (await checked.ops.info(RUNNER_MONITOR_HELPER, probe, false) === undefined) return RUNNER_UPDATE_REQUIRED;
        }
        return { kind: "ran" as const, ...result };
    };
    const observe = async (id: ConversationId, claim: RunnerClaim, source: EnvSource, op: "poll" | "verify", args: string[], context: Context) => {
        try {
            const result = await command(id, claim, source, op, args, context);
            if (result.kind !== "ran") return result;
            if (result.code === 0 && result.stdout === "changed\n") return { kind: "changed" as const };
            const [, cursor, token, partial] = /^ready ([A-Za-z0-9._-]+) (\S+) (true|false)\n$/.exec(result.stdout) ?? [];
            if (result.code === 0 && cursor !== undefined && token !== undefined && (token === "-" || HOME_ID.test(token))) {
                return { kind: "ready" as const, cursor: cursor === "-" ? "" : cursor, token, partial: partial === "true" };
            }
            // Older helpers can reject the known monitor invocation or return a different ready format.
            // Do not use such a response to present or acknowledge pending work.
            if (runnerOperationUnsupported(result) ||
                (result.code === 0 && result.stdout.startsWith("ready "))) return RUNNER_UPDATE_REQUIRED;
            const flag = /^paused (\.[a-z0-9.-]+)\n$/.exec(result.stdout)?.[1];
            const detail = flag === undefined ? "the runner could not complete a bounded observation; work remains pending." : `existing local state (${flag}) prevents automatic handling.`;
            return { kind: "paused" as const, detail };
        } catch {
            context.abortSignal?.throwIfAborted();
            return { kind: "offline" as const };
        }
    };

    type BranchRuntime = WorkerRuntime & EnvSource;
    const branchCommands = new Map<number, { runtime: BranchRuntime; context: Context; token: string }>();
    const resultOk = (ran: Awaited<ReturnType<typeof command>>) => ran.kind === "ran" && ran.code === 0 && !/^(changed|incomplete|busy|invalid-home|unavailable)\n$/.test(ran.stdout);
    const workerPort = (main: ConversationId, claim: RunnerClaim, source: EnvSource, context: Context): RunnerWorkerPort => ({
        claim,
        async call(op, args = []) {
            const result = await command(main, claim, source, op, args, context);
            if (result.kind !== "ran" || !resultOk(result)) throw new Error(result.kind === "ran" ? result.stderr.trim() || result.stdout.trim() || "no runner receipt" : "runner worker home is unavailable");
            return result.stdout;
        },
    });
    const workerCommand = async (runtime: BranchRuntime, claim: RunnerClaim, operation: string, task: string, args: string[], context: Context,
        grant?: { token: string; current: () => Promise<boolean> }) => {
        const request = JSON.stringify({ operation, task, args });
        if (Buffer.byteLength(request) > 24_000) return say("Runner worker arguments are too large.", true);
        const token = randomUUID();
        const admission = { deadline: Date.now() + RUNNER_WORKER_WAIT_MS, grantCurrent: grant?.current };
        const stop = new AbortController();
        const live = withAbortSignal(stop.signal, context);
        const port = workerPort(runtime.conversationId, claim, runtime, live);
        const serving = workers.serveRunner(runtime, live, port, token);
        try {
            while (true) {
                // Never use the legacy worker-run operation: an older helper can hold it open and start later.
                const result = await command(runtime.conversationId, claim, runtime, "try-worker-run", [token, request, ...(grant === undefined ? [] : [grant.token])], context, 180_000, admission);
                if (result.kind === "paused" && result.detail === RUNNER_WORKER_TIMEOUT) return say(RUNNER_WORKER_TIMEOUT, true);
                if (result.kind !== "ran") return say("Runner worker operation could not verify the home. Check the local task before retrying.", true);
                if (runnerOperationUnsupported(result)) return say("Firstmate on this computer is out of date. Update it before running worker commands.", true);
                // Retry only an explicit unstarted receipt. The next attempt rechecks Pocket authority.
                if (result.code === 0 && result.stdout === "busy\n" && result.stderr === "") {
                    const left = admission.deadline - Date.now();
                    if (left <= 0) return say(RUNNER_WORKER_TIMEOUT, true);
                    await pause(Math.min(left, 250), live.abortSignal ?? stop.signal);
                    continue;
                }
                const details = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
                return resultOk(result) ? say(details || "Runner worker operation complete.") : say(`Runner worker operation refused${details === "" ? "." : `: ${details}`}`, true);
            }
        } finally {
            stop.abort();
            await serving.catch(() => undefined);
        }
    };
    const branchWorkerCommand = async (api: ToolExecutionApi, actor: NonNullable<Awaited<ReturnType<typeof branchActor>>>, operation: string, task: string, args: string[], context: Context) => {
        const turn = actor.branch?.turn;
        const port = branchCommands.get(Number(api.conversationId));
        if (turn === undefined || port?.token !== turn.token || port.runtime.conversationId !== actor.main || !turn.tasks.includes(task) ||
            !(operation === "send" || operation === "teardown" || (operation === "control" && ["interrupt", "exit"].includes(args[0] ?? "")))) {
            return say("Runner supervision can steer, interrupt, exit, or clean up only a worker named in its active grant.", true);
        }
        const scoped = context.abortSignal === undefined ? port.context : withAbortSignal(context.abortSignal, port.context);
        return workerCommand(port.runtime, actor.claim, operation, task, args, scoped, {
            token: turn.token,
            current: async () => branchCommands.get(Number(api.conversationId)) === port &&
                (await branchActor(api.conversationId))?.branch?.turn?.token === turn.token,
        });
    };
    const enterPosture = async (api: ToolExecutionApi & EnvSource, claim: RunnerClaim, args: string[], context: Context) => {
        const input = await handoffs.ownerInput(api, context);
        if (input === undefined || automaticInput(input.text)) return say("Posture unchanged: use an owner message in this conversation.", true);
        const key = "x.firstmate.runner-posture-enter";
        const entered = await api.memo<RunnerCommandRun>(key, context) ?? await (async () => {
            const result = await command(api.conversationId, claim, api, "branch-posture-enter", args, context);
            return result.kind === "ran" ? await api.memo(key, result, context) : undefined;
        })();
        if (entered === undefined || !resultOk(entered)) return say(entered?.stderr.trim() || "Posture unchanged: the runner could not verify entry.", true);
        if (args[0] === "away") await changeBranch(api.conversationId, claim, (old) => old && { ...old, processing: undefined });
        return say(`${entered.stdout.trim()}\nNo terminal daemon was started.`);
    };
    const returnPosture = async (api: Pick<HookApi, "conversationId"> & EnvSource, claim: RunnerClaim, mode: "begin" | "check", context: Context) => {
        const result = await command(api.conversationId, claim, api, "branch-posture-return", [mode, randomUUID()], context);
        const clear = result.kind === "ran" && resultOk(result);
        const receipt = result.kind === "ran" ? `${result.stdout}\n${result.stderr}`.trim() : "The runner is unavailable.";
        return { clear, text: `FIRSTMATE RETURN BRIEF\n${clear ? "Return catch-up is clear." : "Return catch-up is not clear. Handle the listed blockers and use fm_runner with action return-check before ordinary fleet work."}\n\n${receipt}` };
    };
    const postureRequest = async (api: HookApi & EnvSource, claim: RunnerClaim, context: Context) => {
        const key = "x.firstmate.runner-return";
        const previous = await api.memo<{ clear: boolean; text: string }>(key, context);
        if (previous !== undefined) return { brief: previous.text };
        const result = await command(api.conversationId, claim, api, "branch-posture", [], context);
        if (result.kind !== "ran" || !resultOk(result)) return undefined;
        const mode = result.stdout.trim();
        if (mode === "attended" || mode === "foreign") return undefined;
        const input = await handoffs.ownerInput(api, context);
        const body = input === undefined || automaticInput(input.text) ? undefined : inputBody(input.text);
        if (body !== undefined && (mode === "catchup" || (mode === "away" && !/^\/afk(?:\s|$)/.test(body)) || (mode === "quiet" && /^\/quiet\s+off\s*$/.test(body)))) {
            const returned = await returnPosture(api, claim, "begin", context);
            await api.memo(key, returned, context);
            return { brief: returned.text };
        }
        return { mode };
    };
    const runnerBranchPrompt = async (actor: NonNullable<Awaited<ReturnType<typeof branchActor>>>, env: EnvSource, context: Context) => {
        const ran = await command(actor.main, actor.claim, env, "branch-prompt", [], context);
        return ran.kind === "ran" && resultOk(ran) ? ran.stdout : "This runner supervision session cannot verify its Firstmate home. Do not handle work.";
    };
    const runBranchWake = async (runtime: RunnerRuntime, claim: RunnerClaim, token: string, context: Context) => {
        const main = runtime.conversationId;
        const run = (op: string, ...args: string[]) => command(main, claim, runtime, op, args, context);
        const ok = resultOk;
        let branch = (await load()).sessions[Number(main)]?.branch;
        const warn = (message: string) => {
            if (branchNotices.get(Number(main)) !== message) host.notice?.("warning", message, main);
            branchNotices.set(Number(main), message);
        };
        try {
            if (branch?.turn?.token === token && ok(await run("branch-acked", token))) {
                if (!ok(await run("branch-release", token))) return "wait";
                await changeBranch(main, claim, (old) => old && { ...old, turn: undefined });
                return "handled";
            }
            if (branch?.turn !== undefined && branch.turn.token !== token) return "wait";
            const offered = branch?.turn === undefined ? await run("branch-offer", token) : undefined;
            if (offered !== undefined && (!ok(offered) || offered.kind !== "ran")) return "main";
            const linked = host.linkedSessions;
            if (typeof linked?.start !== "function" || typeof linked.stop !== "function" || typeof linked.archive !== "function" || typeof linked.list !== "function") return "main";
            if (branch?.session === undefined || branch.closed === true) {
                const configured = await run("branch-config");
                if (!ok(configured) || configured.kind !== "ran") return "main";
                const pins = fields(configured.stdout);
                const chosen = await supervision.supervisionStart(claim.home, async (name) => pins.get(name));
                if (!chosen.ok || host.heldBack?.(main) !== undefined) return "main";
                branch = await changeBranch(main, claim, (old) => old !== undefined && old.closed !== true ? old : {
                    key: `firstmate-runner-supervision-${claim.generation}-${randomUUID()}`,
                    model: chosen.model, thinking: chosen.thinking,
                });
                if (branch === undefined || !active(main, claim)) return "main";
                const { key, model, thinking } = branch;
                // Suppress reports for this child on the runner fork; upstream 0.31.1 does not have linked runners.
                const request: Parameters<typeof linked.start>[1] & { report: "none" } = {
                    title: BRANCH_TITLE, cwd: claim.home, message: "This is the Firstmate supervision session. No work is pending. Reply only with ready.",
                    report: "none", ...(model === undefined ? {} : { model }), ...(thinking === undefined ? {} : { thinking }),
                };
                const start = () => linked.start(main, request, key);
                const started = await start().catch(() => {
                    if (!active(main, claim)) throw new Error("owner authority changed during the supervision start");
                    return start();
                }).catch((error: unknown) => { throw new Error(`Pi Pocket refused to confirm the supervision start: ${(error as Error).message}`); });
                branch = await changeBranch(main, claim, (old) => old?.key === key ? { ...old, session: Number(started.session), address: started.address, startedAt: Date.now() } : old);
            }
            if (branch?.session === undefined || branch.address === undefined || branch.closed === true) return "main";
            const row = (await linked.list(main)).find((candidate) => candidate.address === branch?.address);
            if (row?.archived === true || row === undefined) {
                const closed = await stopAndArchiveLinked(linked, main, branch.address, branch.key, randomUUID(), "runner supervision session", true);
                if (!closed?.ok) {
                    warn(closed !== undefined && !closed.ok ? closed.error : "The runner supervision session could not be reconciled.");
                    return branch.turn === undefined ? "main" : "wait";
                }
                if (branch.turn !== undefined && !ok(await run("branch-release", token))) return "wait";
                await changeBranch(main, claim, (old) => old && ({ ...old, closed: true, turn: undefined }));
                return "main";
            }
            if (row.busy !== false && branch.turn === undefined) return Date.now() - (branch.startedAt ?? 0) < 10_000 ? "wait" : "main";
            const branchId = branch.session as unknown as ConversationId;
            const offer = fields(offered?.kind === "ran" ? offered.stdout : "");
            const current = branch.turn ?? { token, rows: words(offer.get("rows")), tasks: words(offer.get("tasks")),
                unscoped: offer.get("unscoped") === "1", start: Date.now(), reported: false };
            if (current.rows.length === 0 || current.rows.length > 16) return "main";
            await changeBranch(main, claim, (old) => old && ({ ...old, turn: current }));
            if (!ok(await run("branch-grant", token, current.rows.join(" ")))) {
                if (!ok(await run("branch-release", token))) return "wait";
                await changeBranch(main, claim, (old) => old && ({ ...old, turn: undefined }));
                return "main";
            }
            const view = await runtime.context(main, context);
            let newest = branch.mirror ?? 0;
            const items: string[] = [];
            view.entries.forEach((entry, index) => {
                const id = Number(entry.id);
                newest = Math.max(newest, id);
                if (id <= (branch?.mirror ?? 0)) return;
                for (const message of view.contributions[index] ?? []) {
                    const item = mirrorItem(message as never);
                    if (item !== undefined) items.push(item);
                }
            });
            const ready = await run("branch-render", token, items.slice(-MIRROR_ITEMS).join("\n").slice(-16000));
            if (ok(ready) && ready.kind === "ran" && active(main, claim) && host.heldBack?.(main) === undefined && host.heldBack?.(branchId) === undefined) {
                const child = await runtime.conversation(branchId, context);
                if (child !== undefined) {
                    const requestId = requestFor(branchId, `fm-runner-branch-${claim.generation}-${token}`);
                    const deadline = withAbortSignal(AbortSignal.timeout(Math.max(1, current.start + BRANCH_TURN_TIMEOUT_MS - Date.now())), context);
                    const commandPort = { runtime, context: deadline, token };
                    branchCommands.set(Number(branchId), commandPort);
                    try {
                        const submission = await child.submit({ type: "input", content: ready.stdout, whenBusy: "followUp", requestId }, deadline);
                        await awaitWithContext(submission.wait(deadline), deadline);
                    } catch (error) {
                        context.abortSignal?.throwIfAborted();
                        const address = branch.address;
                        await linked.stop(main, { to: address }, `${branch.key}-turn-stop-${token}-${randomUUID()}`);
                        const stopped = (await linked.list(main)).find((candidate) => candidate.address === address);
                        if (stopped?.busy !== false) throw error;
                        warn(`Runner supervision did not complete its turn: ${(error as Error).message}`);
                        // The child is confirmed idle. If it did not acknowledge the batch, release it to main.
                    } finally {
                        if (branchCommands.get(Number(branchId)) === commandPort) branchCommands.delete(Number(branchId));
                    }
                }
            }
            const acked = ok(await run("branch-acked", token));
            if (!ok(await run("branch-release", token))) return "wait";
            await changeBranch(main, claim, (old) => old && ({ ...old, turn: undefined, ...(acked ? { mirror: newest } : {}) }));
            if (acked) branchNotices.delete(Number(main));
            return acked ? "handled" : "main";
        } catch (error) {
            context.abortSignal?.throwIfAborted();
            warn(`Runner supervision did not complete: ${(error as Error).message}`);
            return (await load()).sessions[Number(main)]?.branch?.turn === undefined ? "main" : "wait";
        }
    };

    const presentBranchOutcomes = async (runtime: RunnerRuntime, claim: RunnerClaim, context: Context) => {
        const main = runtime.conversationId;
        const branch = (await load()).sessions[Number(main)]?.branch;
        if (branch === undefined || (branch.processing?.next ?? 0) > Date.now() || host.heldBack?.(main) !== undefined) return;
        const result = await command(main, claim, runtime, "branch-outcomes", [], context);
        if (result.kind !== "ran" || !resultOk(result) || result.stdout.trim() === "") return;
        const rows = result.stdout.trimEnd().split("\n").map((line) => JSON.parse(line) as { seq: number; task: string; summary: string; recordedAgo: string });
        if (!rows.every(({ seq, task, summary }) => Number.isSafeInteger(seq) && validTask(task) && typeof summary === "string")) return;
        const through = rows.at(-1)!.seq;
        const text = `${PROCESSING_INSTRUCTION.replace("{N}", String(through))}\n\n${rows.map((row) => `[seq ${row.seq}] ${row.task}: ${row.summary}`).join("\n")}`;
        const now = Date.now();
        const latest = await changeBranch(main, claim, (old) => old === undefined || (old.processing?.next ?? 0) > now ? old : { ...old, processing: { through, next: now + RUNNER_RETRY_MS } });
        if (latest?.processing?.next !== now + RUNNER_RETRY_MS || !active(main, claim) || host.heldBack?.(main) !== undefined) return;
        const conversation = await runtime.conversation(main, context);
        if (active(main, claim)) await conversation?.submit({ type: "input", whenBusy: "followUp", requestId: requestFor(main, `fm-runner-outcomes-${claim.generation}-${through}-${now}`),
            content: `FIRSTMATE RUNNER OUTCOMES:\n${text}`, ...mainEntry(presented, "branch-outcome") }, context);
    };

    const monitor = defineTask<RunnerClaim, RunnerPhase, null>({
        name: RUNNER_KIND,
        version: 1,
        initial: () => ({ phase: "poll", cursor: "", lastGood: 0, misses: 0 }),
        phases: {
            poll: async (task, runtime, context) => {
                const id = runtime.conversationId;
                const old = task.state.checkpoint;
                const next = await observe(id, task.input, runtime, "poll", [randomUUID(), old.cursor], context);
                if (next.kind === "changed") {
                    await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
                    noteHealth(id, { state: "paused", lastGood: old.lastGood, detail: "this conversation no longer owns the runner home." });
                    return;
                }
                if (next.kind !== "ready") {
                    const misses = Math.min(old.misses + 1, 3);
                    await runtime.sleepUntil(runtime.now() + RUNNER_POLL_MS * 2 ** misses, { ...old, misses }, context);
                    noteHealth(id, { state: next.kind, lastGood: old.lastGood, ...(next.kind === "paused" ? { detail: next.detail } : {}) });
                    return;
                }
                const now = runtime.now();
                await presentBranchOutcomes(runtime, task.input, context).catch(() => context.abortSignal?.throwIfAborted());
                await workers.reconcileRunner(runtime, context, workerPort(id, task.input, runtime, context)).catch(() => context.abortSignal?.throwIfAborted());
                let delivery = old.delivery?.token === next.token ? old.delivery : undefined;
                if (delivery === undefined && next.token !== "-") {
                    delivery = { token: next.token, attempt: 0, requestId: runnerRequest(task.input, next.token, 0), retryAt: 0 };
                }
                const checkpoint: RunnerPhase = { phase: "poll", cursor: next.cursor, lastGood: next.partial ? old.lastGood : now,
                    misses: 0, ...(delivery === undefined ? {} : { delivery }) };
                if (delivery === undefined || now < delivery.retryAt || host.heldBack?.(id) !== undefined) {
                    await runtime.sleepUntil(now + RUNNER_POLL_MS, checkpoint, context);
                } else {
                    await runtime.commit(() => ({ status: "running", checkpoint: { ...checkpoint, phase: "deliver" } }), context);
                }
                noteHealth(id, next.partial ? { state: "paused", lastGood: checkpoint.lastGood, detail: "some local records could not be checked; queued work stays available." }
                    : { state: "healthy", lastGood: checkpoint.lastGood });
            },
            deliver: async (task, runtime, context) => {
                const id = runtime.conversationId;
                const { input, state: { checkpoint } } = task;
                const pending = checkpoint.delivery;
                const now = runtime.now();
                const sleep = (delivery: RunnerDelivery | undefined) => ({ status: "sleeping" as const, until: now + RUNNER_POLL_MS,
                    checkpoint: { phase: "poll" as const, cursor: checkpoint.cursor, lastGood: checkpoint.lastGood,
                        misses: checkpoint.misses, ...(delivery === undefined ? {} : { delivery }) } });
                if (pending === undefined || host.heldBack?.(id) !== undefined) {
                    await runtime.commit(() => sleep(pending), context);
                    return;
                }
                // Verify again after committing the intent. An offline cycle does not submit a cached doorbell.
                const verified = await observe(id, input, runtime, "verify", [], context);
                if (verified.kind !== "ready" || verified.token !== pending.token) {
                    await runtime.commit(() => sleep(pending), context);
                    if (verified.kind === "offline") noteHealth(id, { state: "offline", lastGood: checkpoint.lastGood });
                    return;
                }
                // Do not offer a batch to the branch after main has been told to handle it.
                if (pending.attempt === 0 && pending.retryAt === 0) {
                    const routed = await runBranchWake(runtime, input, pending.token, context);
                    if (routed !== "main") {
                        await runtime.commit(() => sleep(routed === "handled" ? undefined : pending), context);
                        return;
                    }
                }
                const bounded = withAbortSignal(AbortSignal.timeout(HOME_PROBE_MS), context);
                try {
                    const conversation = await runtime.conversation(id, bounded);
                    await runtime.commit(async (tx) => {
                        if (!active(id, input) || conversation === undefined || host.heldBack?.(id) !== undefined) return sleep(pending);
                        const receipt = await tx.submissionByRequest(id, pending.requestId);
                        if (!active(id, input) || host.heldBack?.(id) !== undefined) return sleep(pending);
                        if (receipt?.status === "queued" || receipt?.status === "placed") return sleep(pending);
                        const attempt = receipt === undefined ? pending.attempt : pending.attempt + 1;
                        const requestId = runnerRequest(input, pending.token, attempt);
                        if (receipt !== undefined) {
                            // Persist the new intent before submit as well. An answer is not an ack.
                            return { status: "running", checkpoint: { ...checkpoint, delivery: { ...pending, attempt, requestId, retryAt: 0 } } };
                        }
                        bounded.abortSignal?.throwIfAborted();
                        await admitInTask(conversation, tx, {
                            type: "input", whenBusy: "followUp", requestId,
                            content: `FIRSTMATE RUNNER WAKE: drain the current batch with ${RUNNER_TOOL}. This is an automatic notification, not a human message. Handle the shown records before acknowledging the exact receipt.`,
                            ...mainEntry(presented, "runner wake"),
                        });
                        return sleep({ ...pending, retryAt: now + RUNNER_RETRY_MS });
                    }, bounded);
                } catch {
                    context.abortSignal?.throwIfAborted();
                    // Preserve the intent. A replay consults the durable receipt, not the failed call's return value.
                    await runtime.commit(() => sleep(pending), context);
                }
            },
        },
        abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    });
    const ensure = async (api: RunnerCommit, claim: RunnerClaim, context: Context) => {
        await api.commit(async (tx) => {
            let cursor: Awaited<ReturnType<Tx["scanTasks"]>>["next"];
            do {
                const page = await tx.scanTasks({ conversationId: api.conversationId, kind: RUNNER_KIND, order: "descending" }, 30, cursor);
                if (page.items.some((task) => task.state.status !== "terminal" && !task.abortRequested && sameClaim(task.input as RunnerClaim, claim))) return undefined;
                cursor = page.next;
            } while (cursor !== undefined);
            await tx.createTask(monitor, claim, { conversationId: api.conversationId, ownership: { kind: "conversation" }, background: true, abandonOnRestart: false });
            return undefined;
        }, context);
    };

    // The runner lock is still the predecessor's here. Use only its exact recorded children and keep its generation fenced on refusal.
    const closeBranchForHandoff = async (prior: string, record: string, installation: string, authorized: () => boolean,
        ops: HomeOps, helper: string, context: Context): Promise<string | undefined> => {
        const old = await changeRecord(path, async () => {
            const index = await load();
            const binding = index.sessions[prior];
            if (!authorized() || binding === undefined || index.installation !== installation ||
                runnerOwner(installation, prior, binding) !== record || binding.branch === undefined || binding.branch.closed === true) return undefined;
            if (binding.branch.session === undefined || binding.branch.address === undefined) return binding;
            binding.retiring = true;
            retiring.add(Number(prior));
            await writeJson(path, index);
            return binding;
        });
        const branch = old?.branch;
        if (old === undefined || branch === undefined) return undefined;
        if (branch.address === undefined || branch.session === undefined) return "The previous supervision start is unconfirmed. No handoff occurred.";
        if (!authorized()) return "Owner authority changed. No handoff occurred.";
        const safe = await ops.exec(["bash", helper, RUNNER_OWNER_VERSION, "handoff-check", old.home, installation,
            old.homeId, prior, old.generation], {}, context);
        if (safe.code !== 0 || safe.stdout !== "") return "A worker or lifecycle command still holds the runner home. No handoff occurred.";
        if (!authorized()) return "Owner authority changed. No handoff occurred.";
        const oldSource = Number(prior) as unknown as ConversationId;
        const closed = await stopAndArchiveLinked(host.linkedSessions, oldSource, branch.address, branch.key, randomUUID(), "the previous runner supervision session", true);
        if (!closed?.ok) return closed !== undefined && !closed.ok ? closed.error : "This Pi Pocket cannot verify linked-session cleanup.";
        if (!authorized()) return "Owner authority changed. No handoff occurred.";
        if (branch.turn !== undefined) {
            const released = await ops.exec(["bash", helper, RUNNER_OWNER_VERSION, "branch-release", old.home, installation,
                old.homeId, prior, old.generation, branch.turn.token], {}, context);
            if (released.code !== 0 || released.stdout !== "") return "The previous supervision grant was not released. No handoff occurred.";
        }
        await changeRecord(path, async () => {
            const index = await load();
            const binding = index.sessions[prior];
            if (binding?.branch?.key !== branch.key || runnerOwner(installation, prior, binding) !== record) throw new Error("runner predecessor changed");
            binding.branch = { ...branch, closed: true, turn: undefined };
            await writeJson(path, index);
        });
        return undefined;
    };

    const rebind = async (from: number, id: number, checked: Extract<HomeCheck, { kind: "preview" }>, helper: string,
        person: string, authorized: () => boolean, mode: "undo" | "archive" | "resume", context: Context): Promise<RunnerPreview | undefined> => {
        const { home, homeId, ops } = checked;
        return changeRecord(`${path}:handoff:${from}`, async () => {
            const { installation, sessions } = await load();
            const old = sessions[from];
            if (old?.person !== person || old.home !== home || old.homeId !== homeId || !HOME_ID.test(old.generation) ||
                host.roleOf?.(person) !== "owner") return undefined;
            const other = sessions[id];
            if (other !== undefined && (other.person !== person || other.home !== home || other.homeId !== homeId || other.branch !== undefined)) return undefined;
            const previous = runnerOwner(installation, String(from), old);
            const call = (op: string) => ops.exec(["bash", helper, RUNNER_OWNER_VERSION, op, home, installation, homeId,
                String(id), old.generation, previous], {}, context);
            const refused = (why: string): RunnerPreview => ({ notice: `Firstmate runner handoff did not complete: ${why}` });
            const scope = { from, to: id, person };
            const matches = (pending: RunnerHandoff) => pending.from === from && pending.to === id && pending.person === person;
            const update = <T>(change: (index: RunnerIndex, current: RunnerBinding) => Promise<T>) => changeRecord(path, async () => {
                const index = await load();
                const current = index.sessions[from];
                if (current === undefined || runnerOwner(index.installation, String(from), current) !== previous ||
                    (current.handoff !== undefined && !matches(current.handoff))) throw new Error("runner predecessor changed");
                return change(index, current);
            });
            const finish = (addresses?: ReadonlyMap<number, string>) => update(async (index, current) => {
                if (current.handoff === undefined) throw new Error("runner handoff disappeared");
                const observed = archive.get(id);
                const archived = observed === undefined ? current.handoff.destinationArchive : observed ? { value: true, observer } : undefined;
                delete current.handoff;
                if (addresses !== undefined) {
                    const { archived: _archive, retiring: _retiring, ...binding } = current;
                    if (archived !== undefined && !archive.has(id)) archive.set(id, true);
                    const branchAddress = binding.branch?.session === undefined ? undefined : addresses.get(binding.branch.session);
                    if (binding.branch !== undefined && branchAddress !== undefined) binding.branch = { ...binding.branch, address: branchAddress };
                    index.sessions[id] = { ...binding, archived };
                    delete index.sessions[from];
                }
                await writeJson(path, index);
            });
            const noRunnerFence = async () => {
                const result = await ops.exec(["bash", "-c", RUNNER_UNPREPARED_PROBE, "firstmate-runner-fence-check", home, previous],
                    { BASH_ENV: "" }, context);
                return result.code === 0 && result.stdout === "unprepared\n" && result.stderr === "";
            };
            const releaseRunnerFence = async () => {
                const result = await call("rebind-cancel");
                return (result.code === 0 && result.stdout === "cancelled\n") ||
                    (runnerOperationUnsupported(result) && await noRunnerFence());
            };
            const cancel = async (reason: string) => {
                // Never allow a retry to submit the old batch after the runner releases its fence.
                await update(async (index, current) => {
                    if (current.handoff?.cancelling === true) return;
                    current.handoff = { ...scope, cancelling: true };
                    await writeJson(path, index);
                });
                if (!(await releaseRunnerFence())) return refused("the runner could not release the pending preparation.");
                await finish();
                return refused(reason);
            };
            const pending = old.handoff ?? await update(async (index, current) => {
                if (mode === "resume" || !authorized() || (mode === "archive" && adopt === undefined)) return undefined;
                if (current.handoff !== undefined) throw new Error("runner handoff changed");
                current.handoff = { ...scope, preparing: mode };
                await writeJson(path, index);
                return current.handoff;
            });
            if (pending === undefined) return undefined;
            if (!matches(pending)) return refused("a different handoff is pending.");
            attended.delete(from);
            if (pending.cancelling === true) return cancel("the pending handoff was cancelled. Send a new owner message to try again.");
            if (pending.preparing === "archive" && !authorized()) return cancel("the archive no longer authorizes this handoff.");
            const undo = pending.preparing !== "archive" && pending.adoption === undefined;
            const undoArchived = (handoff: RunnerHandoff) => archive.get(id) ?? handoff.destinationArchive?.value;
            // Under the record lock, the saved archive state is ordered with the commit; a cached archive still defers.
            const undoEligible = (handoff: RunnerHandoff, saved = false) => {
                const requester = host.requesterOf?.(pocketId(id));
                const archived = saved ? archive.get(id) === true || handoff.destinationArchive?.value === true : undoArchived(handoff) === true;
                return !archived && host.roleOf?.(person) === "owner" && (requester === undefined || requester === person);
            };
            // Undo already moved the Pocket links. Keep that proof, but release the uncommitted runner fence.
            const deferUndo = async (handoff: RunnerHandoff) => {
                const released = await call("rebind-cancel");
                if ((released.code === 0 && released.stdout === "cancelled\n") || (runnerOperationUnsupported(released) && await noRunnerFence())) {
                    return refused(undoArchived(handoff) === true ? "Unarchive the Undo replacement to continue." : "The Undo replacement is not available to its owner.");
                }
                // The runner commits only after this index did, and the runner may have published before a lost reply.
                // Either way the move is committed: finish it.
                if (released.code === 0 && released.stdout === "committed\n") return undefined;
                if ((await readOwner(ops, context)).body === `${runnerOwner(installation, String(id), old)}\n`) return undefined;
                return refused("the runner could not release the pending Undo preparation.");
            };
            if (undo && pending.committed !== true && !undoEligible(pending)) {
                const deferred = await deferUndo(pending);
                if (deferred !== undefined) return deferred;
            }
            // Freeze the runner before reading its worker set, even on replay: older journals may predate the fence.
            // An Undo fence publishes only after its commit, so a helper without that protocol refuses here, uncommitted.
            const check = await call(undo ? "rebind-prepare-undo" : "rebind-prepare");
            if (runnerOperationUnsupported(check)) {
                // Keep Undo proof across a server restart, and keep any batch that might have a Pocket receipt.
                if (pending.preparing === "archive" && await noRunnerFence()) await finish();
                return refused(RUNNER_UPDATE_REQUIRED.detail);
            }
            const snapshot: unknown = JSON.parse(check.code === 0 && check.stdout.startsWith("[") ? check.stdout : "null");
            if (!Array.isArray(snapshot) || !snapshot.every(adoptable)) {
                const reason = check.stdout.trim() || "runner lock or worker records did not verify.";
                return pending.preparing === "archive" ? cancel(reason) : refused(reason);
            }
            const ready = await update(async (index, current) => {
                const archive = pending.preparing === "archive" || pending.adoption !== undefined;
                if (pending.preparing === "archive" && !authorized()) return undefined;
                const children: Adoptable[] = snapshot;
                const branch = current.branch;
                if (archive && branch !== undefined && !branch.closed) {
                    if (branch.session === undefined) return undefined;
                    children.push({ session: branch.session, address: branch.address });
                }
                if (pending.adoption !== undefined) {
                    const expected = pending.adoption.children;
                    const observed = new Map(children.map(({ session, address }) => [session, address]));
                    return observed.size === children.length && children.length === expected.length && expected.every(({ session, address }) =>
                        observed.has(session) && (address === undefined || observed.get(session) === address)) ? pending : undefined;
                }
                if (pending.preparing !== "archive") return current.handoff;
                current.handoff = { ...scope, adoption: newAdoption(children) };
                await writeJson(path, index);
                return current.handoff;
            });
            if (ready === undefined) {
                if (pending.adoption !== undefined && (adopt === undefined || await adopt.move(pending, () => false) !== undefined)) {
                    return refused("the runner worker set does not match the saved adoption. Keep the handoff pending.");
                }
                return cancel("the archive or the saved worker set did not verify.");
            }
            // A committed Pocket adoption is the authority even if the reply, archive event, or server process is lost.
            const addresses = ready.adoption === undefined ? new Map<number, string>() : await adopt?.move(ready, authorized);
            if (addresses === undefined && adopt === undefined) return refused("Pi Pocket cannot verify the pending adoption.");
            if (addresses === undefined) return cancel("Pocket did not authorize the adoption.");
            if (undo) {
                // The commit decision and the archive listener's record update share this lock. An archive seen
                // first keeps the predecessor; an archive seen later cannot undo the committed move.
                const decided = await update(async (index, current) => {
                    const handoff = current.handoff;
                    if (handoff === undefined) throw new Error("runner handoff disappeared");
                    if (handoff.committed === true) return undefined;
                    if (!undoEligible(handoff, true)) return handoff;
                    current.handoff = { ...handoff, committed: true };
                    await writeJson(path, index);
                    return undefined;
                });
                if (decided !== undefined) {
                    const deferred = await deferUndo(decided);
                    if (deferred !== undefined) return deferred;
                }
            }
            if (undo) {
                // The runner publishes an Undo fence only once committed, and never releases a committed one.
                // A Pocket adoption receipt is already the archive handoff's commit.
                const committed = await call("rebind-commit");
                if (committed.code !== 0 || committed.stdout !== "committed\n") {
                    return refused(runnerOperationUnsupported(committed) ? RUNNER_UPDATE_REQUIRED.detail : committed.stdout.trim() || "runner lock did not verify.");
                }
            }
            const ran = await call("rebind");
            if (ran.code !== 0 || ran.stdout !== "rebound\n") return refused(ran.stdout.trim() || "runner lock did not verify.");
            await workers.moveRunnerProjection(from, id, home, old.generation);
            await finish(addresses);
            const claim = { installation, home, homeId, generation: old.generation, person };
            if (archive.get(id) !== true && ownerEligible(pocketId(id), claim)) attended.set(id, claim);
            boundIds.add(id);
            handoffs.roots.delete(id);
            return { claim, notice: `This conversation now supervises the Firstmate runner home at ${JSON.stringify(home)} and its existing workers.` };
        });
    };

    const admit = async (checked: Extract<HomeCheck, { kind: "preview" }>, api: HookApi, context: Context): Promise<RunnerPreview | undefined> => {
        const { home, homeId, ops } = checked;
        const id = Number(api.conversationId);
        const reply = (text: string): RunnerPreview => ({ notice: `Firstmate home at ${JSON.stringify(home)}. ${text} ${RUNNER_NO_SUPERVISION}` });
        try {
            const pending = Object.values((await load()).sessions).find((binding) => binding.home === home && binding.homeId === homeId && binding.handoff !== undefined)?.handoff;
            if (pending !== undefined) {
                if (id !== pending.to && id !== pending.from) return reply(`Complete the pending handoff in conversation ${pending.to}.`);
                const requester = host.requesterOf?.(api.conversationId);
                if (requester !== undefined && requester !== pending.person) return undefined;
                const helper = await runnerHelper(checked, context);
                if (helper === undefined) return undefined;
                // Pocket's requester persists across automatic turns. Only a direct owner input can start adoption.
                const canClaim = () => id === pending.to && handoffs.archiveClaim(pending.from, pending.to, pending.person);
                const input = (pending.adoption !== undefined || pending.preparing === "archive") && canClaim() ?
                    await handoffs.ownerInput(api, context) : undefined;
                const moved = await rebind(pending.from, pending.to, checked, helper, pending.person,
                    () => input?.person === pending.person && canClaim(), "resume", context);
                return id === pending.to ? moved : undefined;
            }
            if (archive.get(id) === true) return undefined;
            for (const event of handoffs.replacements.values()) {
                if (event.to !== id || handoffs.replacement(event.from, id) === undefined) continue;
                const helper = await runnerHelper(checked, context);
                if (helper === undefined) return undefined;
                const moved = await rebind(event.from, id, checked, helper, event.by,
                    () => handoffs.replacement(event.from, id) !== undefined, "undo", context);
                if (moved !== undefined) return moved;
            }
            const input = await handoffs.ownerInput(api, context);
            if (input === undefined || archive.get(id) === true) return undefined;
            const takeover = /^take over ([0-9a-f-]{36})$/i.exec(input.text.trim())?.[1]?.toLowerCase();
            if (takeover === undefined && attended.has(id)) return undefined;
            const helperPath = await runnerHelper(checked, context);
            if (helperPath === undefined) return undefined;
            const bound = await changeRecord(path, async () => {
                const { installation, sessions } = await load();
                let binding = sessions[id];
                if (binding === undefined) {
                    if (handoffs.roots.get(id)?.person !== input.person || archive.get(id) === true) return undefined;
                    binding = { person: input.person, home, homeId, generation: randomUUID() };
                    sessions[id] = binding;
                    await writeJson(path, { installation, sessions });
                    boundIds.add(id);
                }
                return binding.person === input.person && binding.home === home && binding.homeId === homeId &&
                    HOME_ID.test(binding.generation) ? { installation, binding } : undefined;
            });
            if (bound === undefined) return undefined;
            const { installation, binding } = bound;
            const invoke = async (old?: string) => {
                const ran = await ops.exec(["bash", helperPath, RUNNER_OWNER_VERSION, "claim", home, installation, homeId,
                    String(id), binding.generation, ...(old === undefined ? [] : [old])], {}, context, 100_000);
                if (ran.code !== 0) throw new Error("runner startup helper failed");
                const newline = ran.stdout.indexOf("\n");
                if (newline < 0) throw new Error("runner startup helper sent no status");
                return { status: ran.stdout.slice(0, newline), body: ran.stdout.slice(newline + 1) };
            };
            // A takeover message must never become an ordinary claim against a
            // free slot or a different owner. First read the current record in
            // the helper, then send only the exact authorized predecessor.
            const result = takeover === undefined ? await invoke() : await readOwner(ops, context);
            let outcome = result;
            if (result.status === "held") {
                const record = result.body.trimEnd();
                const [version, install, ownerHome, ownerId, generation] = record.split("\t");
                if (version !== RUNNER_OWNER_VERSION || install !== installation || ownerHome !== homeId ||
                    ownerId === undefined || generation === undefined || !/^[1-9][0-9]*$/.test(ownerId) || !HOME_ID.test(generation)) {
                    return reply("The lock has a different owner. It was not changed.");
                }
                if (archive.get(id) === true) return undefined;
                if (ownerId === String(id)) {
                    if (record !== runnerOwner(installation, ownerId, binding)) return reply("This conversation's current lock could not be verified.");
                    // A replay after handoff may read its own receipt, but must
                    // not claim if this exact record disappears before exec.
                    outcome = await invoke(record);
                } else {
                    const old = await changeRecord(path, async () => (await load()).sessions[ownerId]);
                    const sameBinding = old !== undefined && old.home === home && old.homeId === homeId &&
                        runnerOwner(installation, ownerId, old) === record;
                    const archived = sameBinding && old.archived?.observer === observer && old.archived.value && archive.get(Number(ownerId)) === true;
                    const authorized = () => archive.get(id) !== true && host.roleOf?.(input.person) === "owner" &&
                        host.requesterOf?.(api.conversationId) === input.person && (takeover === undefined ? archived && archive.get(Number(ownerId)) === true : takeover === generation);
                    if (!authorized()) return reply(`This runner home belongs to conversation ${ownerId}. Archive it or send exactly: take over ${generation}`);
                    const canMove = () => authorized() && (adopt === undefined || handoffs.archiveClaim(Number(ownerId), id, input.person));
                    if (takeover === undefined && !canMove()) return reply("Open a new top-level conversation and send a message there to claim the archived lock.");
                    if (takeover === undefined && await adopt?.supports(Number(ownerId), id)) {
                        return await rebind(Number(ownerId), id, checked, helperPath, input.person, canMove, "archive", context);
                    }
                    const mayRelease = takeover === undefined ? canMove : authorized;
                    const switched = await changeRecord(`${path}:handoff:${ownerId}`, async () => {
                        let started = false;
                        try {
                            const refused = await closeBranchForHandoff(ownerId, record, installation, mayRelease, ops, helperPath, context);
                            if (refused !== undefined) return { refused };
                            if (!mayRelease()) return { refused: "Owner authority changed. No handoff occurred." };
                            const result = await invoke(record);
                            started = result.status === "started";
                            return { result };
                        } finally {
                            // A refused takeover must leave the old main able to finish cleanup.
                            // If the remote claim landed despite a lost reply, the local lock still fences it.
                            if (!started) await changeRecord(path, async () => {
                                const index = await load();
                                const prior = index.sessions[ownerId];
                                if (prior?.retiring !== true || runnerOwner(index.installation, ownerId, prior) !== record) return;
                                delete prior.retiring;
                                await writeJson(path, index);
                                retiring.delete(Number(ownerId));
                            });
                        }
                    });
                    if (switched.refused !== undefined) return reply(switched.refused);
                    outcome = switched.result;
                }
            }
            if (outcome.status === "started") {
                const digest = outcome.body + (Buffer.byteLength(outcome.body, "utf8") >= RUNNER_DIGEST_BYTES - 3 ? "\n[Runner startup digest reached its 48 KiB output limit.]" : "");
                if (archive.get(id) === true || host.roleOf?.(input.person) !== "owner") return undefined;
                const claim = { installation, home, homeId, generation: binding.generation, person: binding.person };
                attended.set(id, claim);
                handoffs.roots.delete(id);
                const showDigest = takeover !== undefined || !health.has(id);
                const backup = /^Saved dead legacy lock: (\.lock\.legacy-dead-[0-9]{8}T[0-9]{6}Z\.[a-f0-9-]{36})\n/.exec(digest)?.[1];
                return { notice: `Firstmate home at ${JSON.stringify(home)}. This conversation owns the runner lock. Startup preview complete.${backup === undefined ? "" : ` Saved dead legacy lock as ${backup}.`}`,
                    claim, ...(showDigest ? { digest } : {}) };
            }
            if (outcome.status === "incomplete") return reply("Startup is incomplete. The runner lock remains held. Check the runner before recovery.");
            if (outcome.status === "foreign") return reply("The lock has a native or unrecognized owner. It was not changed.");
            if (outcome.status === "busy") return reply("The session lock is busy. No takeover occurred. Try another turn after startup finishes.");
            if (outcome.status === "retired") return reply("This conversation's runner claim was retired. Start a new main conversation to claim the home.");
            if (outcome.status === "workers-pending") return reply("The previous conversation still has a worker without a verified cleanup receipt. Its worktree lease and the runner lock stay held.");
            return reply("Runner ownership could not be verified. No startup is reported.");
        } catch {
            return reply("Runner ownership or startup is unavailable. No startup is reported.");
        }
    };
    const resume = async (checked: Extract<HomeCheck, { kind: "preview" }>, id: ConversationId, context: Context) => {
        const claim = await lookup(id);
        if (claim === undefined || claim.home !== checked.home || claim.homeId !== checked.homeId || !ownerEligible(id, claim)) return undefined;
        if (active(id, claim)) return claim;
        const helper = await runnerHelper(checked, context);
        if (helper === undefined || !ownerEligible(id, claim)) return undefined;
        const ran = await checked.ops.exec(["bash", helper, RUNNER_OWNER_VERSION, "verify-owner", claim.home, claim.installation,
            claim.homeId, String(id), claim.generation], {}, context);
        if (!sameClaim(await lookup(id), claim) || !ownerEligible(id, claim)) return undefined;
        if (runnerOperationUnsupported(ran) && !resumeUpdateNotice.has(Number(id))) {
            host.notice?.("warning", `Firstmate runner monitoring paused: ${RUNNER_UPDATE_REQUIRED.detail}`, id);
            resumeUpdateNotice.add(Number(id));
        }
        if (ran.code !== 0 || ran.stdout !== "verified\n") return undefined;
        resumeUpdateNotice.delete(Number(id));
        attended.set(Number(id), claim);
        return claim;
    };
    return { admit, resume, isBound, lookup, canUseTool, command, observe, ensure, monitor, health, branchOfRunner, branchActor, changeBranch, runnerBranchPrompt, resultOk, workerCommand, branchWorkerCommand, enterPosture, returnPosture, postureRequest, load };
}

function runnerHealthText(health: RunnerHealth | undefined) {
    const last = health?.lastGood ? new Date(health.lastGood).toISOString() : "none";
    return `Runner monitoring: ${health?.state ?? "not yet verified"}. Last successful check: ${last}.${health?.detail === undefined ? "" : ` ${health.detail}`}`;
}

function runnerRequest(input: RunnerClaim, token: string, attempt: number) {
    // The batch UUID already belongs to only one owner generation, and keeps the key within Pocket's 64-character client part.
    return `p:${input.person}:fm-runner-${token}-${attempt}`;
}

/** An explicit takeover never creates a claim unless it has an exact old record to compare. */
async function readOwner(ops: HomeOps, context: Context) {
    const probe = withAbortSignal(AbortSignal.timeout(HOME_PROBE_MS), context);
    if ((await ops.info("state", probe, false))?.kind !== "directory" ||
        (await ops.info("state/.lock", probe, false))?.kind !== "directory" ||
        (await ops.info("state/.lock/owner", probe, false))?.kind !== "file") return { status: "changed", body: "" };
    const record = await ops.read("state/.lock/owner", 512, probe);
    return record === undefined ? { status: "changed", body: "" } : { status: "held", body: record };
}

/** Constant paths in the already-admitted, local supervision code. */
async function isFile(path: string): Promise<boolean> {
    return (await stat(path).catch(() => undefined))?.isFile() === true;
}

type Ownership = "owned" | "other" | "missing" | "handoff";

function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
    }
}

async function firstLine(path: string): Promise<string> {
    return ((await readFile(path, "utf8").catch(() => "")).split("\n")[0] ?? "").trim();
}

/** The same state directory bin/fm-lock.sh binds, which the scripts the drop-in runs inherit from the server. */
function stateOf(home: string): string {
    return process.env.FM_STATE_OVERRIDE || join(home, "state");
}

/** Owned when the lock names this server and its sidecar this conversation, as fm_session_lock_owned_by_self decides. */
async function ownership(home: string, conversationId: ConversationId): Promise<Ownership> {
    const state = stateOf(home);
    if (await localHandoffPending(home)) return "handoff";
    const pid = Number(await firstLine(join(state, ".lock")));
    if (!Number.isInteger(pid) || pid <= 1 || !alive(pid)) return "missing";
    const session = await firstLine(join(state, ".lock-session"));

    return String(pid) === SERVER_PID && session === `${SESSION_PREFIX}${String(conversationId)}` ? "owned" : "other";
}

async function localPocketLock(home: string): Promise<{ pid: string; id: number } | undefined> {
    const state = stateOf(home);
    const pidPath = join(state, ".lock");
    const sessionPath = join(state, ".lock-session");
    const regular = (path: string) => lstat(path).then((info) => info.isFile(), () => false);
    if (!(await regular(pidPath)) || !(await regular(sessionPath))) return undefined;
    const [pid, key] = await Promise.all([firstLine(pidPath), firstLine(sessionPath)]);
    const id = Number(key.slice(SESSION_PREFIX.length));
    return /^[1-9][0-9]*$/.test(pid) && Number(pid) > 1 && validPocketId(id) && key === `${SESSION_PREFIX}${id}` ? { pid, id } : undefined;
}

const localHandoffPending = (home: string) => lstat(handoffLane(home)).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT");

// ---------------------------------------------------------------------------------------------------------------
// Firstmate text

/** The wire form of an operational input, by its one owner bin/fm-operational-input.sh; plain text if that fails. */
async function encode(home: string, kind: string, body: string): Promise<string> {
    const ran = await run(join(home, "bin", "fm-operational-input.sh"), ["encode", kind], {
        cwd: home,
        env: { FM_HOME: home },
        input: body,
    });

    return ran.code === 0 && ran.stdout !== "" ? ran.stdout : body;
}

function wakeText(message: string): string {
    return `FIRSTMATE WATCHER WAKE: ${message}\n\nRun bin/fm-wake-drain.sh first and handle the queued wake. Watcher continuity is owned by the Firstmate Pi Pocket drop-in.`;
}

/** Run the session start for `source` as this conversation, and shape its digest as a session-start input. */
async function sessionStart(home: string, conversationId: ConversationId, source: "startup" | "compact"): Promise<string> {
    const ran = await run(join(home, "bin", "fm-sessionstart-run.sh"), ["--source", source], {
        cwd: home,
        env: markerEnv(home, conversationId),
        limit: DIGEST_LIMIT + 1,
    });
    let digest = ran.code === 0 ? ran.stdout : "";
    if (digest.trim() === "") return encode(home, "session-start", MANUAL_START);
    if (digest.length > DIGEST_LIMIT) digest = `${digest.slice(0, DIGEST_LIMIT)}${DIGEST_TRUNCATED}`;

    return digest.startsWith(OPERATIONAL_PREFIX) ? digest : encode(home, "session-start", digest);
}

/**
 * The submit entry for a main-conversation operational input. Absent when this Pi Pocket cannot present one: passing
 * `entry` there stores a kind the transcript drops, which would hide the wake.
 */
function mainEntry(presented: boolean, summary: string): { entry?: { kind: string; data: { summary: string } } } {
    if (!presented) return {};

    return { entry: { kind: OPERATIONAL_KIND, data: { summary } } };
}

function pendingSummary(pending: Pending): string {
    if (pending.kind === "digest") return "session-start";
    if (pending.kind === "outcomes") return "branch-outcome";

    return "watcher";
}

/** The chip's summary for a watcher failure: the failure line's first words, not the envelope. */
function failureSummary(failure: string): string {
    const line = failure.split("\n")[0]?.replace(/\s+/g, " ").trim() ?? "";

    return line === "" ? "watcher" : line;
}

/** A PreToolUse seatbelt's deny reason: the Claude-shaped JSON's systemMessage, else its stderr. */
function denyReason(stderr: string, fallback: string): string {
    const text = stderr.trim();
    for (const line of text.split("\n")) {
        try {
            const parsed = JSON.parse(line) as { systemMessage?: unknown };
            if (typeof parsed.systemMessage === "string" && parsed.systemMessage !== "") return parsed.systemMessage;
        } catch {
            // Not JSON: the raw text below.
        }
    }

    return text === "" ? fallback : text;
}

async function seatbelt({ home, ops }: Extract<HomeCheck, { kind: "local" }>, script: string, args: string[], fallback: string, context: Context): Promise<string | undefined> {
    const path = join(home, "bin", script);
    try {
        // An older local home may not ship every seatbelt yet.
        if ((await ops.info(path, context))?.kind !== "file") return undefined;
        const ran = await ops.exec([path, ...args], { FM_HOME: home }, context);
        return ran.code === 2 ? denyReason(ran.stderr, fallback) : undefined;
    } catch {
        return "Firstmate's tool check is unavailable; no tool ran.";
    }
}

function inputBody(text: string): string {
    return text.trimStart().replace(/^\[from: [^\]\n]+\]\s*/, "");
}

/** Pocket's carriers are automatic input, even though their model role is user. Never parse their report bodies. */
function automaticInput(text: string): boolean {
    const body = inputBody(text);

    return /^(?:\[via linked session(?:\s|\])|\[via PiP\]|\[scheduled\]|\[background\]|\u2063?(?:FIRSTMATE_OP:|FM_INJECT_MARK))/.test(body) ||
        body.startsWith("\u2063") || body.startsWith(COMPACTED) || body.startsWith(GUARD_HEADER);
}

/** The record owns posture; the legacy flag uses fm_afk_mode's exact-first-line quiet rule. Damage retains away holds. */
async function postureMode(home: string): Promise<"away" | "quiet" | undefined> {
    const state = stateOf(home);
    if (await isFile(join(state, ".afk-contract"))) {
        const mode = await script(home, "fm-afk-contract.sh", ["mode"]);

        return mode.code === 0 && mode.stdout.trim() === "quiet" ? "quiet" : "away";
    }
    const flag = await readFile(join(state, ".afk"), "utf8").catch(() => undefined);

    if (flag !== undefined) return flag.split("\n")[0] === "quiet" ? "quiet" : "away";

    return (await lstat(join(state, ".afk")).catch(() => undefined)) === undefined ? undefined : "away";
}

function userText(message: { role: string; content: unknown } | undefined): string {
    if (message?.role !== "user") return "";
    if (typeof message.content === "string") return message.content;
    if (!Array.isArray(message.content)) return "";

    return (message.content as { type?: string; text?: string }[])
        .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
        .join("");
}

// ---------------------------------------------------------------------------------------------------------------
// Durable records

async function readJson<T>(path: string): Promise<T | undefined> {
    try {
        return JSON.parse(await readFile(path, "utf8")) as T;
    } catch {
        return undefined;
    }
}

/** Replace `path` whole, owner-only: a write that fails or is interrupted leaves the old record. */
async function writeRecord(path: string, text: string): Promise<void> {
    const staged = `${path}.tmp-${SERVER_PID}-${randomUUID()}`;
    await writeFile(staged, text, { mode: 0o600 });
    await rename(staged, path);
}

const writeJson = (path: string, value: unknown) => writeRecord(path, `${JSON.stringify(value)}\n`);

/** Serialize read-modify-write operations on one record, including across a drop-in reload. */
const recordChanges = ((globalThis as Record<symbol, unknown>)[Symbol.for("firstmate.pi-pocket.record-changes")] ??= new Map<string, Promise<void>>()) as Map<string, Promise<void>>;
function changeRecord<T>(path: string, change: () => Promise<T>): Promise<T> {
    const next = (recordChanges.get(path) ?? Promise.resolve()).then(change);
    const settled = next.then(() => {}, () => {});
    recordChanges.set(path, settled);
    void settled.then(() => {
        if (recordChanges.get(path) === settled) recordChanges.delete(path);
    });

    return next;
}

function jsonLines(text: string): Record<string, unknown>[] | undefined {
    const rows: Record<string, unknown>[] = [];
    for (const line of text.split("\n")) {
        if (line.trim() === "") continue;
        try {
            const row = JSON.parse(line) as unknown;
            if (row === null || typeof row !== "object") return undefined;
            rows.push(row as Record<string, unknown>);
        } catch {
            return undefined;
        }
    }

    return rows;
}

const say = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], ...(isError ? { isError } : {}) });

// ---------------------------------------------------------------------------------------------------------------
// The supervision branch

/**
 * The pairing of this home's main session with its supervision branch, in state/.pocket-branch. `start` numbers the
 * branch starts for this main session, which keys Pi Pocket's idempotent start: a retried start returns the same
 * session, and a branch the captain deleted is replaced by a new one.
 */
type BranchRecord = {
    main: number;
    branch: number;
    address?: string;
    start: number;
    /**
     * Set while a start is under way, before Pi Pocket names the new session: every session in the home but main is
     * then treated as the branch, so the new session's first turn never runs under main's supervisor contract.
     */
    starting?: boolean;
};

/** The branch turn handling one wake, in state/.pocket-branch-turn, so a restart resumes it instead of starting another. */
type BranchTurn = {
    /** The wake's own request id, which names the turn. */
    wake: string;
    branch: number;
    /** The branch input's request id: a resumed turn finds the submission it made. */
    request: string;
    /** The queue rows granted to the branch, and the tasks it may report on unless the claim is unscoped. */
    rows: string[];
    tasks: string[];
    unscoped: boolean;
    prompt: string;
    /** Where main's dialog mirror stands once this turn records an outcome. */
    mirror: MirrorCursor;
    started: number;
    /** The outcome sequences fm_branch_report recorded for this turn. */
    reports: number[];
};

/** The newest main-session transcript entry the branch has been shown, in state/.pocket-branch-mirror. */
type MirrorCursor = { main: number; entry: number };

/** The captain outcomes main was last asked to process, in state/.pocket-branch-processing. */
type Processing = { main: number; through: number };

async function branchRecord(home: string): Promise<BranchRecord | undefined> {
    const record = await readJson<BranchRecord>(join(stateOf(home), BRANCH_RECORD));

    return Number.isSafeInteger(record?.main) && Number.isSafeInteger(record?.branch) ? record : undefined;
}

const branchPrompts = new Map<string, Promise<string>>();

/** The branch's system prompt, byte-stable per Firstmate version, from its one owner bin/fm-branch-prompt.sh. */
function branchPrompt(home: string): Promise<string> {
    let prompt = branchPrompts.get(home);
    if (prompt === undefined) {
        prompt = run("bash", [join(home, "bin", "fm-branch-prompt.sh")], { cwd: home, env: { FM_HOME: home }, limit: 4 * 1024 * 1024 }).then((ran) => {
            if (ran.code === 0 && ran.stdout.length >= 1024) return ran.stdout;
            branchPrompts.delete(home);

            return "FIRSTMATE SUPERVISION SESSION: bin/fm-branch-prompt.sh could not produce the supervision prompt, so take no fleet action and run no command: answer each wake only with one line saying it could not be handled here, and the wake goes back to the main Firstmate session.";
        });
        branchPrompts.set(home, prompt);
    }

    return prompt;
}

/** The branch's bash identity: main's Pi Pocket marker, as the Pi branch shares main's process, and the branch actor. */
function branchEnv(home: string, main: ConversationId): Record<string, string> {
    return {
        ...markerEnv(home, main),
        // The branch can supervise existing Pocket workers; only main can start them.
        FM_PI_POCKET_BRIDGE_TOKEN: BRANCH_BRIDGE_TOKEN,
        FM_SUPERVISION_ACTOR: "branch",
        FM_LEASE_HOLDER_PID: SERVER_PID,
        FM_SUPERVISION_PRIMARY_HARNESS: "pi-pocket",
    };
}

const TYPE_FLAGS = process.execArgv.filter((arg) => /^--(?:experimental-)?(?:strip|transform)-types$/.test(arg));

/** bin/fm-branch-dispatch.mjs, the one command-line owner of which rows the branch may claim and of its wake text. */
function dispatch(home: string, args: string[], input: string): Promise<Ran> {
    return run(process.execPath, [...TYPE_FLAGS, join(home, "bin", "fm-branch-dispatch.mjs"), ...args], { cwd: home, env: { FM_HOME: home }, input });
}

function script(home: string, name: string, args: string[], env: Record<string, string> = {}): Promise<Ran> {
    return run(join(home, "bin", name), args, { cwd: home, env: { FM_HOME: home, ...env } });
}

function fields(text: string): Map<string, string> {
    const map = new Map<string, string>();
    for (const line of text.split("\n")) {
        const at = line.indexOf("=");
        if (at > 0) map.set(line.slice(0, at), line.slice(at + 1).trim());
    }

    return map;
}

const words = (text: string | undefined) => (text ?? "").split(/\s+/).filter((word) => word !== "");

function capped(text: string): string {
    if (text.length <= MIRROR_ENTRY_CHARS) return text;
    const keep = Math.floor((MIRROR_ENTRY_CHARS - 80) / 2);

    return `${text.slice(0, keep)}\n[... ${String(text.length - 2 * keep)} characters omitted ...]\n${text.slice(-keep)}`;
}

/** One mirrored line of main's dialog: what the captain typed or main answered, never tool traffic or Firstmate's inputs. */
function mirrorItem(message: { role: string; content: unknown }): string | undefined {
    if (message.role === "user") {
        const text = userText(message).trim();
        if (text === "" || automaticInput(text)) return undefined;

        return `[captain] ${capped(text)}`;
    }
    if (message.role === "assistant" && Array.isArray(message.content)) {
        const text = (message.content as { type?: string; text?: string }[])
            .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
            .join("")
            .trim();

        return text === "" ? undefined : `[main] ${capped(text)}`;
    }

    return undefined;
}

/** A request id for unrequested work, paid by whoever asked last in the session, as Pi Pocket's schedules do. */
function requests(host: Partial<Host>) {
    return (conversationId: ConversationId, key: string) => {
        const requester = typeof host.requesterOf === "function" ? host.requesterOf(conversationId) : undefined;

        return requester === undefined ? `fm-${clientKey(key)}` : `p:${requester}:${clientKey(key)}`;
    };
}

/** How one wake was routed: the branch handled it (with main's next processing request, if any), or main takes it. */
type Routed = { handled: true; follow?: Pending } | { handled: false; text: string };

/**
 * The supervision branch's main-side half, run by the main session's watcher task: it starts or reattaches the
 * branch, offers it each wake, runs the turn that handles one, and turns the outcome store into processing requests.
 */
function createSupervision(host: Partial<Host>) {
    const requestFor = requests(host);
    const heldBack = (id: ConversationId) => (typeof host.heldBack === "function" ? host.heldBack(id) : undefined);
    const grantGeneration = `pocket-${BOOT}`;
    /** Homes whose wake grant names this server, and whose outcome store this server validated. */
    const activated = new Set<string>();
    const initialized = new Set<string>();
    /** Consecutive failed branch turns per home, and when the latched-off branch may be tried again. */
    const latches = new Map<string, { failures: number; until: number; cooldown: number }>();
    const told = new Set<string>();

    const tell = (conversationId: ConversationId, message: string) => {
        if (told.has(message)) return;
        told.add(message);
        host.notice?.("warning", message, conversationId);
    };

    /** One more failed start or turn. At the threshold the branch stays off until its cooling-off period ends. */
    function bumpLatch(home: string): void {
        const latch = latches.get(home) ?? { failures: 0, until: 0, cooldown: LATCH_BASE_MS };
        latch.failures += 1;
        if (latch.failures >= LATCH_THRESHOLD) {
            latch.until = Date.now() + latch.cooldown;
            latch.cooldown = Math.min(LATCH_MAX_MS, latch.cooldown * 2);
        }
        latches.set(home, latch);
    }

    function cooledOff(home: string): boolean {
        const latch = latches.get(home);

        return latch !== undefined && latch.failures >= LATCH_THRESHOLD && Date.now() < latch.until;
    }

    /** The home's config directory: FM_CONFIG_OVERRIDE for a test, otherwise the home's own config/. */
    function configDir(home: string): string {
        return process.env.FM_CONFIG_OVERRIDE || join(home, "config");
    }

    /** The first line of a pin file, or undefined when it is absent, empty, or unreadable. */
    async function pinLine(home: string, name: string): Promise<string | undefined> {
        const text = await readFile(join(configDir(home), name), "utf8").catch(() => "");
        const line = (text.split("\n")[0] ?? "").trim();

        return line === "" ? undefined : line;
    }

    /**
     * The model and thinking level to pass to linkedSessions.start.
     * `ok: false` means the owner's list has models and none of them can be used, so the start must not be attempted.
     * An empty list, or a host that does not list models, is `ok` with no model: Pi Pocket then uses the main
     * session's model, which is today's behavior when the owner has not restricted the list.
     */
    async function supervisionStart(home: string, pin = (name: string) => pinLine(home, name)): Promise<{ ok: true; model?: string; thinking?: string } | { ok: false }> {
        const allowed = typeof host.subagentModels === "function" ? host.subagentModels() : [];
        const levels = host.thinkingLevels ?? THINKING_LEVELS;
        const effort = await pin("supervision-branch-effort");
        const effortLevel = effort !== undefined && (levels as readonly string[]).includes(effort) ? effort : undefined;
        // Omit an effort the chosen model does not support. Passing it makes Pi Pocket refuse the start, which
        // latches the branch off over a level rather than over the model.
        const thinkingFor = (model?: string): string | undefined => {
            // No model means an empty allow-list: leave thinking unset too, so Pi Pocket keeps the main session's own
            // level instead of refusing the start over an effort that session's model does not support.
            if (effortLevel === undefined || model === undefined) return undefined;
            if (typeof host.modelInfo !== "function") return effortLevel;
            try {
                const info = host.modelInfo(model);
                if (info === undefined) return undefined;

                return info.thinkingLevels.some((level) => level === effortLevel) ? effortLevel : undefined;
            } catch {
                return undefined;
            }
        };
        const chosen = (model?: string) => {
            const thinking = thinkingFor(model);

            return { ok: true as const, ...(model === undefined ? {} : { model }), ...(thinking === undefined ? {} : { thinking }) };
        };
        if (allowed.length === 0) return chosen();
        const stored = await pin("supervision-branch-model");
        const slash = stored?.indexOf("/") ?? -1;
        const pinned = stored !== undefined && slash > 0 && slash < stored.length - 1 ? stored : undefined;
        const usable = async (spec: string): Promise<boolean> => {
            if (typeof host.resolveModel !== "function") return false;
            try {
                const ref = host.resolveModel(spec);
                if (typeof host.modelProblem !== "function") return true;

                return (await host.modelProblem(ref)) === undefined;
            } catch {
                return false;
            }
        };
        // The pin wins only when the owner listed it and Pi Pocket can use it. A pin that is absent, unlisted, or
        // unusable falls through to the first listed model that resolves and has no model problem.
        if (pinned !== undefined && allowed.includes(pinned) && (await usable(pinned))) return chosen(pinned);
        for (const candidate of allowed) {
            if (await usable(candidate)) return chosen(candidate);
        }

        return { ok: false };
    }

    /** This home's branch for the main session, started once and reattached after a restart; undefined without one. */
    async function ensure(runtime: WatchRuntime, context: Context, home: string): Promise<ConversationId | undefined> {
        const main = runtime.conversationId;
        const record = await branchRecord(home);
        if (record?.main === Number(main) && (await runtime.conversation(record.branch as unknown as ConversationId, context)) !== undefined) {
            return record.branch as unknown as ConversationId;
        }
        // A refused start uses the same cooling-off as a turn that does not finish, so the next wake does not retry it.
        if (cooledOff(home)) return undefined;
        const linked = host.linkedSessions;
        if (typeof linked?.start !== "function") {
            tell(main, "Firstmate's supervision session needs Pi Pocket's linked sessions, which this Pi Pocket does not offer, so every wake goes to this session.");
            return undefined;
        }
        const choice = await supervisionStart(home);
        if (!choice.ok) {
            tell(main, MODEL_LIST_NOTICE);
            bumpLatch(home);
            return undefined;
        }
        // A start that was under way when the server stopped is retried under the same key, so it is the same session.
        const start = record?.main !== Number(main) ? 0 : record.starting === true ? record.start : record.start + 1;
        const path = join(stateOf(home), BRANCH_RECORD);
        await writeJson(path, { main: Number(main), branch: 0, start, starting: true } satisfies BranchRecord);
        try {
            const { session, address } = await linked.start(
                main,
                {
                    title: BRANCH_TITLE,
                    message: BRANCH_INTRO,
                    cwd: home,
                    ...(choice.model === undefined ? {} : { model: choice.model }),
                    ...(choice.thinking === undefined ? {} : { thinking: choice.thinking }),
                },
                `firstmate-supervision-${hash(home)}-${String(start)}`,
            );
            await writeJson(path, { main: Number(main), branch: Number(session), address, start } satisfies BranchRecord);
            latches.delete(home);

            return session;
        } catch (error) {
            await rm(path, { force: true });
            tell(main, `Firstmate could not start its supervision session, so wakes go to this session until it can: ${(error as Error).message}`);
            bumpLatch(home);
            return undefined;
        }
    }

    async function activate(home: string): Promise<boolean> {
        if (activated.has(home)) return true;
        if ((await script(home, "fm-wake-grant.sh", ["activate", SERVER_PID, grantGeneration])).code !== 0) return false;
        activated.add(home);

        return true;
    }

    /** End the recorded turn: free its rows for main, drop the branch's leases, and forget it. */
    async function finish(home: string): Promise<void> {
        if (await activate(home)) await script(home, "fm-wake-grant.sh", ["release", grantGeneration]);
        await script(home, "fm-lease.sh", ["release-actor", "--actor", "branch"], { FM_SUPERVISION_ACTOR: "branch", FM_LEASE_HOLDER_PID: SERVER_PID });
        await rm(join(stateOf(home), BRANCH_TURN), { force: true });
    }

    /** What the captain and main said since the branch's last wake; a branch new to this main session gets the newest few. */
    async function mirror(runtime: WatchRuntime, context: Context, home: string): Promise<{ feed: string; cursor: MirrorCursor }> {
        const main = Number(runtime.conversationId);
        const view = await runtime.context(runtime.conversationId, context);
        const cursor = await readJson<MirrorCursor>(join(stateOf(home), MIRROR_CURSOR));
        const after = cursor?.main === main && Number.isSafeInteger(cursor.entry) ? cursor.entry : undefined;
        const items: string[] = [];
        let newest = after ?? 0;
        view.entries.forEach((entry, index) => {
            const id = Number(entry.id);
            newest = Math.max(newest, id);
            if (after !== undefined && id <= after) return;
            for (const message of view.contributions[index] ?? []) {
                const item = mirrorItem(message as never);
                if (item !== undefined) items.push(item);
            }
        });

        return { feed: items.slice(-(after === undefined ? MIRROR_FRESH_ITEMS : MIRROR_ITEMS)).join("\n"), cursor: { main, entry: newest } };
    }

    function failed(home: string, pending: Pending, why: string): Routed {
        bumpLatch(home);

        return { handled: false, text: `${pending.text}\n\nThe supervision session did not handle this wake (${why}), so it is yours to handle.` };
    }

    /** Wait for the branch's turn to settle, until its deadline; a halted wait leaves the turn running for the next cycle. */
    function settle(wait: Promise<unknown>, remaining: number, stop: AbortSignal): Promise<"settled" | "late"> {
        stop.throwIfAborted();

        return new Promise((resolve, reject) => {
            const halt = () => {
                clearTimeout(timer);
                reject(stop.reason);
            };
            const timer = setTimeout(() => {
                stop.removeEventListener("abort", halt);
                resolve("late");
            }, Math.max(0, remaining));
            stop.addEventListener("abort", halt, { once: true });
            wait.then(
                () => {
                    clearTimeout(timer);
                    stop.removeEventListener("abort", halt);
                    resolve("settled");
                },
                (error: unknown) => {
                    clearTimeout(timer);
                    stop.removeEventListener("abort", halt);
                    reject(error);
                },
            );
        });
    }

    /** Offer one wake to the branch and run the turn that handles it; anything the branch cannot take goes to main. */
    async function route(runtime: WatchRuntime, context: Context, home: string, pending: Pending, stop: AbortSignal): Promise<Routed> {
        try {
            return await turn(runtime, context, home, pending, stop);
        } catch (error) {
            if (stop.aborted || runtime.signal.aborted || context.abortSignal?.aborted) throw error;
            await finish(home).catch(() => {});

            return failed(home, pending, (error as Error).message);
        }
    }

    async function turn(runtime: WatchRuntime, context: Context, home: string, pending: Pending, stop: AbortSignal): Promise<Routed> {
        const main = runtime.conversationId;
        const state = stateOf(home);
        const turnPath = join(state, BRANCH_TURN);
        const toMain: Routed = { handled: false, text: pending.text };
        let current = await readJson<BranchTurn>(turnPath);
        if (current !== undefined && current.wake !== pending.requestId) {
            // A turn for a wake that is no longer waiting: it was settled before its record went away.
            await finish(home);
            current = undefined;
        }
        if (current === undefined) {
            if (cooledOff(home)) return toMain;
            const branch = await ensure(runtime, context, home);
            if (branch === undefined || heldBack(main) !== undefined) return toMain;
            if (!(await activate(home))) return failed(home, pending, "its wake grant could not be activated");
            const away = (await postureMode(home)) === "away";
            const offer = fields((await dispatch(home, ["offer", ...(away ? ["--afk"] : [])], `${pending.text.split("\n")[0] ?? ""}\n`)).stdout);
            const rows = words(offer.get("rows"));
            if (offer.get("eligible") !== "1" || offer.get("corrupted") !== "0" || rows.length === 0) return toMain;
            const { feed, cursor } = await mirror(runtime, context, home);
            const feedPath = join(state, MIRROR_FEED);
            await writeFile(feedPath, feed, { mode: 0o600 });
            const readbackPath = `${feedPath}-readback`;
            let prompted: Ran;
            try {
                if (away) {
                    const readback = await script(home, "fm-afk-contract.sh", ["readback"]);
                    if (readback.code !== 0) return failed(home, pending, "its away record could not be read");
                    await writeFile(readbackPath, readback.stdout, { mode: 0o600 });
                }
                prompted = await dispatch(home, ["wake-prompt", "--report", REPORT_TOOL, "--mirror-file", feedPath, ...(away ? ["--away", "--readback-file", readbackPath] : [])], pending.text);
            } finally {
                await rm(feedPath, { force: true });
                await rm(readbackPath, { force: true });
            }
            if (prompted.code !== 0 || prompted.stdout.trim() === "") return failed(home, pending, "its wake prompt could not be built");
            current = {
                wake: pending.requestId,
                branch: Number(branch),
                request: requestFor(branch, `fm-branch-${hash(pending.requestId)}`),
                rows,
                tasks: words(offer.get("tasks")),
                unscoped: offer.get("unscoped") === "1",
                prompt: prompted.stdout.replace(/\n+$/, ""),
                mirror: cursor,
                started: Date.now(),
                reports: [],
            };
            await writeJson(turnPath, current);
            if ((await script(home, "fm-wake-grant.sh", ["publish", grantGeneration, ...rows])).code !== 0) {
                await finish(home);
                return toMain;
            }
        } else {
            // Resumed: consumed rows or a failed activation cannot authorize another branch prompt.
            if (!(await activate(home)) || (await script(home, "fm-wake-grant.sh", ["publish", grantGeneration, ...current.rows])).code !== 0) {
                await finish(home);
                return toMain;
            }
        }

        const branch = current.branch as unknown as ConversationId;
        const conversation: ConversationHandle | undefined = await runtime.conversation(branch, context);
        if (conversation === undefined) {
            await finish(home);
            return failed(home, pending, "the supervision session is gone");
        }
        const submission = await conversation.submit({ type: "input", content: current.prompt, whenBusy: "followUp", requestId: current.request }, context);
        const outcome = await settle(submission.wait(context), current.started + BRANCH_TURN_TIMEOUT_MS - Date.now(), signalsOf(stop, runtime.signal, context.abortSignal));
        if (outcome === "late") {
            await submission.abort(context).catch(() => undefined);
            await conversation.abort(context).catch(() => undefined);
        }
        const reports = (await readJson<BranchTurn>(turnPath))?.reports ?? [];
        await finish(home);
        // A late turn may have stopped partway through its rows: what it recorded stays in the store, and main
        // takes the wake, with no success counted and the mirror left where it was.
        if (outcome === "late") return failed(home, pending, "its turn ran past its deadline");
        if (reports.length === 0) return failed(home, pending, "its turn ended without recording an outcome");
        latches.delete(home);
        await writeJson(join(state, MIRROR_CURSOR), current.mirror);
        const follow = await present(home, main);

        return follow === undefined ? { handled: true } : { handled: true, follow };
    }

    function outcomes(home: string, args: string[]): Promise<Ran> {
        return script(home, "fm-branch-outcome.sh", args);
    }

    /**
     * Mark the stored outcomes read and, when captain outcomes wait for main, the processing request that lists them,
     * as the Pi branch presents them. Routine outcomes stay in the store and the supervision session's own transcript.
     */
    async function present(home: string, main: ConversationId): Promise<Pending | undefined> {
        // Hold-for-return: keep captain rows durable and unprocessed, including a request prepared before entry.
        if ((await postureMode(home)) === "away") {
            await rm(join(stateOf(home), BRANCH_PROCESSING), { force: true });
            return undefined;
        }
        if (!initialized.has(home)) {
            const ran = await outcomes(home, ["processed-init"]);
            if (ran.code !== 0) {
                tell(main, `Firstmate's supervision outcomes could not be read: ${ran.stderr.trim() || "the outcome store failed validation"}`);
                return undefined;
            }
            initialized.add(home);
        }
        // Every stored row is read once presented here: captain rows through the processing request below, routine
        // rows in the supervision session's own transcript. Only the newest row is read, so a large backlog never
        // has to fit one read; mark-read never moves the cursor backwards.
        const last = await outcomes(home, ["list", "--recent", "1"]);
        const newest = Number((last.code === 0 ? jsonLines(last.stdout) : undefined)?.[0]?.seq);
        if (Number.isSafeInteger(newest) && newest > 0) await outcomes(home, ["mark-read", "--through", String(newest)]);
        const listed = await outcomes(home, ["unprocessed"]);
        const rows = listed.code === 0 ? jsonLines(listed.stdout) : undefined;
        const valid = rows?.every(
            (row) => Number.isSafeInteger(row.seq) && typeof row.task === "string" && typeof row.summary === "string" && /^[0-9]+[mhd]$/.test(String(row.recordedAgo)),
        );
        if (rows === undefined || valid !== true) {
            tell(main, "Firstmate's supervision outcomes could not be presented: the outcome store listed a row that breaks its contract. Nothing was marked processed.");
            return undefined;
        }
        const processingPath = join(stateOf(home), BRANCH_PROCESSING);
        if (rows.length === 0) {
            await rm(processingPath, { force: true });
            return undefined;
        }
        const through = Number(rows[rows.length - 1]!.seq);
        await writeJson(processingPath, { main: Number(main), through } satisfies Processing);
        const listedRows = rows.map((row) => `[seq ${String(row.seq)}, recorded ${String(row.recordedAgo)} ago] ${String(row.task)}: ${String(row.summary)}`).join("\n");
        const body = `${PROCESSING_INSTRUCTION.replace("{N}", String(through))}\n\n${listedRows}`;

        return { kind: "outcomes", text: await encode(home, "branch-outcome", body), requestId: requestFor(main, `fm-outcomes-${BOOT}-${String(through)}`) };
    }

    /** End a recorded turn whose wake no longer waits in `pending`, so its rows return to main's drain. */
    async function reconcile(home: string, pending: readonly Pending[]): Promise<void> {
        const current = await readJson<BranchTurn>(join(stateOf(home), BRANCH_TURN));
        if (current !== undefined && !pending.some((item) => item.requestId === current.wake && item.kind === "wake" && item.main !== true)) {
            await finish(home);
        }
    }

    return { ensure, route, present, reconcile, supervisionStart };
}

type Supervision = ReturnType<typeof createSupervision>;

// ---------------------------------------------------------------------------------------------------------------
// The watcher task

/**
 * One delivery the model has not had yet: a watcher wake (`main` when it must not go to the branch), a restart's
 * session-start digest, or a processing request for the branch's captain outcomes.
 */
type Pending = { kind: "wake" | "digest" | "outcomes"; text: string; requestId: string; main?: boolean };
type WatchInput = { home: string; boot: string; pending?: Pending[] };
type WatchState = {
    phase: "arm";
    /** The server process this checkpoint ran under; another one means a restart re-drove the task. */
    boot: string;
    /** Wakes read so far, which keys the next one. */
    seq: number;
    /** Consecutive failed arm cycles. */
    failures: number;
    /** The arm that just closed, handed to its successor. */
    predecessor?: string;
    /**
     * Deliveries read but not made yet, oldest first: kept here, so a restart delivers each once. The watcher keeps
     * cycling while they wait, so a spend limit holds the model's turns back, never the fleet's monitoring.
     */
    pending?: Pending[];
};
type WatchRuntime = TaskRuntime<WatchInput, WatchState, null, object>;

type Arm = {
    pid: string;
    /** True once the arm reported a started or attached watcher, false when it closed first or never did in time. */
    ready: Promise<boolean>;
    /** The recovery generation a successor reported, for the handling handoff. */
    recovery: () => { generation: string; watcherPid: string } | undefined;
    closed: Promise<Ran>;
    retire: () => Promise<boolean>;
};

function startArm(home: string, conversationId: ConversationId, predecessor: string | undefined): Arm {
    const script = join(home, "bin", "fm-watch-arm.sh");
    const child = spawn(
        "bash",
        [
            "-lc",
            'config_dir="${FM_CONFIG_OVERRIDE:-$FM_HOME/config}"; [ -f "$config_dir/x-mode.env" ] && . "$config_dir/x-mode.env"; exec "$FM_WATCH_ARM_SCRIPT" --restart',
        ],
        {
            cwd: home,
            env: {
                ...process.env,
                ...markerEnv(home, conversationId),
                FM_WATCH_ARM_SCRIPT: script,
                ...(predecessor === undefined ? {} : { FM_WATCH_PREDECESSOR_ARM_PID: predecessor }),
            },
            stdio: ["ignore", "pipe", "pipe"],
        },
    );
    let stdout = "";
    let stderr = "";
    let recovery: { generation: string; watcherPid: string } | undefined;
    let markReady: (ready: boolean) => void = () => {};
    const ready = new Promise<boolean>((resolve) => {
        markReady = resolve;
    });
    const closed = new Promise<Ran>((resolve) => {
        child.on("error", (error) => {
            markReady(false);
            resolve({ code: null, signal: null, stdout, stderr: `${stderr}${error.message}` });
        });
        child.on("close", (code, signal) => {
            markReady(false);
            resolve({ code, signal, stdout, stderr });
        });
    });
    child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        for (const line of stdout.split(/\r?\n/)) {
            const started = /^watcher: started pid=([0-9]+).* recovery-generation=([A-Za-z0-9._-]+)$/.exec(line);
            if (started) recovery = { watcherPid: started[1]!, generation: started[2]! };
            if (/^watcher: (?:started|attached)\b/.test(line)) markReady(true);
        }
    });
    child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
    });
    setTimeout(() => markReady(false), READY_TIMEOUT_MS).unref();

    return {
        pid: String(child.pid ?? ""),
        ready,
        recovery: () => recovery,
        closed,
        retire: async () => {
            child.kill("SIGTERM");
            return Promise.race([closed.then(() => true), pause(RETIRE_TIMEOUT_MS, new AbortController().signal).then(() => false)]);
        },
    };
}

/** What a closed arm cycle means, as the Pi extension classifies it. */
function classify(ran: Ran): { actionable: boolean; message: string } {
    const combined = `${ran.stdout}\n${ran.stderr}`.trim();
    const lines = combined.split(/\r?\n/);
    const reason = lines.find((line) => /^(signal:|stale:|check:|heartbeat($|:))/.test(line));
    if (reason) return { actionable: true, message: reason };
    const healthy = lines.find((line) => /^watcher: healthy\b/.test(line));
    if (healthy) {
        return {
            actionable: false,
            message: `watcher: FAILED - Pi Pocket drop-in arm child found an external healthy watcher instead of owning wake delivery\n${healthy}`,
        };
    }
    const failed = lines.find((line) => /^watcher: FAILED/.test(line));
    if (failed) return { actionable: false, message: failed };
    const detail = combined === "" ? "" : `\n${combined}`;
    if (ran.signal) return { actionable: false, message: `watcher: FAILED - Pi Pocket drop-in arm child ended from ${ran.signal}${detail}` };
    if (ran.code !== 0) return { actionable: false, message: `watcher: FAILED - fm-watch-arm.sh exited ${String(ran.code)}${detail}` };

    return { actionable: false, message: "watcher: FAILED - Pi Pocket drop-in arm cycle ended without an actionable reason" };
}

/** Confirm the handling handoff a successor reported, retried once; a superseded generation counts as confirmed. */
async function confirmHandling(home: string, recovery: { generation: string; watcherPid: string }): Promise<string> {
    let detail = "";
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const ran = await run(
            join(home, "bin", "fm-watch-arm.sh"),
            ["--handling-delivered", recovery.generation, "--watcher-pid", recovery.watcherPid],
            { cwd: home, env: { FM_HOME: home } },
        );
        if (ran.code === 0 || ran.code === 3) return "";
        detail = `watcher: FAILED - handling delivery confirmation was rejected (status=${String(ran.code)} generation=${recovery.generation} watcherPid=${recovery.watcherPid})${ran.stderr.trim() === "" ? "" : `\n${ran.stderr.trim()}`}`;
    }

    return detail;
}

function retryDelay(failures: number): number {
    return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, failures - 1));
}

const clientKey = (key: string) => key.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);

/** A short stable name for a text: FNV-1a. */
function hash(text: string): string {
    let value = 0x811c9dc5;
    for (let index = 0; index < text.length; index += 1) {
        value ^= text.charCodeAt(index);
        value = Math.imul(value, 0x01000193) >>> 0;
    }

    return value.toString(16).padStart(8, "0");
}

function createWatchTask(host: Partial<Host>, supervision: Supervision, presented: boolean, handoffs: SessionHandoffs,
    handOver: (runtime: WatchRuntime, home: string, context: Context) => Promise<void>) {
    const heldBack = (id: ConversationId) =>
        typeof host.heldBack === "function" ? host.heldBack(id) : undefined;
    const whenLimitsChange = (listener: () => void) =>
        typeof host.onLimitsChanged === "function" ? host.onLimitsChanged(listener) : () => {};
    const requestFor = requests(host);

    /**
     * Deliver `content` as one follow-up keyed on `requestId`: a re-driven delivery finds the submission it already
     * made. While the session is past a spend limit it waits rather than start a turn nobody may pay for.
     */
    const deliver = async (runtime: WatchRuntime, context: Context, content: string, requestId: string, summary: string, stop?: AbortSignal, outcomeHome?: string) => {
        const signal = signalsOf(runtime.signal, context.abortSignal, stop);
        let told = false;
        for (;;) {
            if (outcomeHome !== undefined && (await postureMode(outcomeHome)) === "away") return;
            const reason = heldBack(runtime.conversationId);
            if (reason === undefined) break;
            if (!told) {
                told = true;
                host.notice?.("info", `Firstmate's watcher wake waits: ${reason}`, runtime.conversationId);
            }
            const changed = new AbortController();
            const stop = whenLimitsChange(() => changed.abort());
            try {
                await pause(HELD_RECHECK_MS, signalsOf(signal, changed.signal));
            } catch (error) {
                if (signal.aborted) throw error;
            } finally {
                stop();
            }
        }
        signal.throwIfAborted();
        const conversation = await runtime.conversation(runtime.conversationId, context);
        if (conversation === undefined) throw new Error("the Firstmate session is gone");
        await conversation.submit({ type: "input", content, whenBusy: "followUp", requestId, ...mainEntry(presented, summary) }, context);
    };

    const contentOf = async (home: string, pending: Pending) =>
        pending.kind === "wake" ? encode(home, "watcher", wakeText(pending.text)) : pending.text;

    /** Deliver whatever is still pending, then the failure, and end the task: the model repairs with the tool. */
    const fail = async (task: { state: { checkpoint: WatchState }; input: WatchInput }, runtime: WatchRuntime, context: Context, failure: string) => {
        const { home } = task.input;
        const checkpoint = task.state.checkpoint;
        // Every wake goes to main from here on: no branch turn may keep rows from main's drain.
        await supervision.reconcile(home, []).catch(() => {});
        for (const pending of checkpoint.pending ?? []) {
            if (pending.kind === "outcomes" && (await postureMode(home)) === "away") continue;
            await deliver(runtime, context, await contentOf(home, pending), pending.requestId, pendingSummary(pending), undefined, pending.kind === "outcomes" ? home : undefined);
        }
        const requestId = requestFor(runtime.conversationId, `fm-watch-failed-${String(runtime.taskId)}-${checkpoint.seq}`);
        await deliver(runtime, context, await encode(home, "watcher", wakeText(failure)), requestId, failureSummary(failure));
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
    };

    return defineTask<WatchInput, WatchState, null>({
        name: WATCH_KIND,
        version: 1,
        initial: (input) => ({ phase: "arm", boot: input.boot, seq: 0, failures: 0, pending: input.pending }),
        phases: {
            arm: async (task, runtime, context) => {
                const { home } = task.input;
                const id = runtime.conversationId;
                const checkpoint = task.state.checkpoint;
                const signal = signalsOf(runtime.signal, context.abortSignal);
                const checked = await checkHome(runtime, context);
                signal.throwIfAborted();
                if (checked.kind === "unavailable") {
                    // A failed observation is not home loss. Keep pending wakes and the arm's retry state.
                    await runtime.sleepUntil(runtime.now() + HOME_RETRY_MS, checkpoint, context);
                    return;
                }
                if (checked.kind !== "local" || checked.home !== home) {
                    host.notice?.("warning", homeNotice(checked) ?? "Firstmate's watcher stopped: this session no longer has its verified server home.", id);
                    await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
                    return;
                }

                const archived = () => handoffs.supportsUndo && handoffs.archives.has(Number(id));
                let owner = await ownership(home, id);
                if (archived() || owner === "handoff") {
                    await handOver(runtime, home, context);
                    owner = await ownership(home, id);
                    // After a restart the archived main's lock names a stopped server. Wait as a live archive does until
                    // a successor takes the lock, so an unarchive before that still resumes this watcher.
                    const waiting = owner === "owned" || (owner === "missing" && (await localPocketLock(home))?.id === Number(id));
                    if (owner === "handoff" || (archived() && waiting)) {
                        await runtime.sleepUntil(runtime.now() + HOME_RETRY_MS, checkpoint, context);
                        return;
                    }
                    if (archived() || owner === "other") {
                        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
                        return;
                    }
                }
                if (checkpoint.boot !== BOOT) {
                    // A completed handoff still names its successor when the server PID is stale.
                    // Do not let the predecessor's recovered watcher take the lock back.
                    const recorded = await localPocketLock(home);
                    if (recorded !== undefined && recorded.id !== Number(id)) {
                        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
                        return;
                    }
                    // A server restart re-drove the task: take the lock again as this conversation and give the model
                    // the digest, once per server process, before the watcher runs again.
                    // The digest queues ahead of any wake that was waiting, and is delivered like one, so a spend
                    // limit does not keep the watcher from running again.
                    const digest =
                        (await runtime.memo<string>(`x.firstmate.start-${BOOT}`, context)) ??
                        (await runtime.memo<string>(`x.firstmate.start-${BOOT}`, await sessionStart(home, id, "startup"), context));
                    const start: Pending = { kind: "digest", text: digest, requestId: requestFor(id, `fm-start-${String(runtime.taskId)}-${BOOT}`) };
                    // Captain outcomes the branch stored before the restart that main has not processed follow it.
                    const outcomes = (await ownership(home, id)) === "owned" ? await supervision.present(home, id) : undefined;
                    const waiting = (checkpoint.pending ?? []).filter((item) => item.kind !== "outcomes");
                    const queued = [start, ...(outcomes === undefined ? [] : [outcomes]), ...waiting];
                    await runtime.commit(() => ({ status: "running", checkpoint: { ...checkpoint, boot: BOOT, pending: queued } }), context);
                    return;
                }

                if (owner === "other") {
                    await fail(task, runtime, context, "watcher: FAILED - Pi Pocket drop-in cannot keep the watcher because another firstmate session holds this home's lock; this conversation is read-only");
                    return;
                }
                if (owner === "missing") {
                    await fail(task, runtime, context, `watcher: FAILED - no live session holds the lock; run bin/fm-session-start.sh to reclaim it, then call ${REPAIR_TOOL} to re-arm`);
                    return;
                }
                // The supervision session exists while this session supervises: started once, reattached after a
                // restart, and replaced only when the captain removed it.
                // Neither may stop the watcher: without a branch every wake simply goes to main.
                await changeRecord(handoffLane(home), async () => {
                    if (!archived() && await ownership(home, id) === "owned") await supervision.ensure(runtime, context, home);
                }).catch(() => undefined);
                await supervision.reconcile(home, checkpoint.pending ?? []).catch(() => undefined);
                if (archived()) {
                    await runtime.sleepUntil(runtime.now() + HOME_RETRY_MS, checkpoint, context);
                    return;
                }

                const arm = startArm(home, id, checkpoint.predecessor);
                const halt = new AbortController();
                const stop = () => void arm.retire();
                let parked = false;
                const onArchive = (session: number) => {
                    if (!handoffs.supportsUndo || session !== Number(id)) return;
                    parked = true;
                    halt.abort();
                    stop();
                };
                handoffs.onArchive.add(onArchive);
                signal.addEventListener("abort", stop, { once: true });
                try {
                    const ready = await arm.ready;
                    signal.throwIfAborted();
                    if (parked) {
                        await arm.closed;
                        await runtime.sleepUntil(runtime.now() + HOME_RETRY_MS, checkpoint, context);
                        return;
                    }
                    if (!ready) {
                        const retired = await arm.retire();
                        const output = retired ? `\n${classify(await arm.closed).message}` : "";
                        const failure = `watcher: FAILED - Pi Pocket drop-in could not verify a ready watcher${output}`;
                        await retry(task, runtime, context, retired ? failure : `${failure}\nwatcher: FAILED - the unready arm did not retire`, arm.pid, !retired);
                        return;
                    }

                    // A ready arm does not end a failure streak: only an actionable close does, so an arm that keeps
                    // reporting ready and then failing still reaches the retry limit.
                    let next: WatchState = { ...checkpoint };
                    delete next.predecessor;
                    // Successor first, then the wakes: the fleet is watched again before the model handles them.
                    const recovery = arm.recovery();
                    const waiting = next.pending ?? [];
                    const newest = waiting.findLastIndex((pending) => pending.kind === "wake");
                    if (recovery !== undefined && newest >= 0) {
                        const detail = await confirmHandling(home, recovery);
                        if (detail !== "") {
                            // A wake whose handling handoff failed stays with main, which owns that repair.
                            const pending = waiting.map((item, index) => (index === newest ? { ...item, text: `${item.text}\n\n${detail}`, main: true } : item));
                            next = { ...next, pending };
                            const confirmed = next;
                            await runtime.commit(() => ({ status: "running", checkpoint: confirmed }), context);
                        }
                    }

                    // Deliver the pending queue one by one while this arm keeps watching. A delivery waiting out a
                    // spend limit never holds the watcher: when the arm closes, the delivery stops where it is and
                    // the next cycle, with its successor running, takes the queue up again under the same request ids.
                    // A wake goes to the supervision session first: one it handled is done, with main's processing
                    // request for any captain outcome in its place; one it cannot take goes to main the same way.
                    type Done = { delivered: string; then?: Pending };
                    let delivering: Promise<Done | { stopped: true }> | undefined;
                    const handle = async (first: Pending): Promise<Done> => {
                        if (first.kind === "wake" && first.main !== true) {
                            const routed = await supervision.route(runtime, context, home, first, halt.signal);
                            if (routed.handled) return { delivered: first.requestId, ...(routed.follow === undefined ? {} : { then: routed.follow }) };
                            return { delivered: first.requestId, then: { ...first, text: routed.text, main: true } };
                        }
                        if (first.kind !== "outcomes" || (await postureMode(home)) !== "away") {
                            await deliver(runtime, context, await contentOf(home, first), first.requestId, pendingSummary(first), halt.signal, first.kind === "outcomes" ? home : undefined);
                        }

                        return { delivered: first.requestId };
                    };
                    const settleDone = (done: Done) => {
                        const rest = (next.pending ?? []).filter((item) => item.requestId !== done.delivered && item.requestId !== done.then?.requestId);
                        const pending = done.then === undefined ? rest : [done.then, ...rest];
                        next = { ...next, pending };
                        if (pending.length === 0) delete next.pending;
                    };
                    const deliverNext = () => {
                        const first = next.pending?.[0];
                        delivering =
                            first === undefined
                                ? undefined
                                : handle(first).catch((error: unknown) => {
                                      if (halt.signal.aborted || signal.aborted) return { stopped: true as const };
                                      throw error;
                                  });
                    };
                    deliverNext();
                    let ran: Ran | undefined;
                    let deliveryFailure: string | undefined;
                    try {
                        while (ran === undefined) {
                            const event = await Promise.race([
                                arm.closed.then((closed) => ({ closed })),
                                ...(delivering === undefined ? [] : [delivering]),
                            ]);
                            if ("closed" in event) {
                                ran = event.closed;
                            } else if ("delivered" in event) {
                                settleDone(event);
                                const delivered = next;
                                await runtime.commit(() => ({ status: "running", checkpoint: delivered }), context);
                                deliverNext();
                            } else {
                                // Stopped by an abort: wait for the arm, which the abort retires, to close.
                                delivering = undefined;
                            }
                        }
                    } catch (error) {
                        signal.throwIfAborted();
                        deliveryFailure = `watcher: FAILED - wake delivery failed: ${(error as Error).message}`;
                        // Keep next.pending intact and retire this arm before retrying under a successor.
                        // Otherwise a failed submit ends the durable task while its arm keeps running.
                        if (!(await arm.retire())) {
                            await retry({ ...task, state: { ...task.state, checkpoint: next } }, runtime, context, deliveryFailure, arm.pid, true);
                            return;
                        }
                        ran = await arm.closed;
                    } finally {
                        halt.abort();
                        const settled = await delivering?.catch(() => undefined);
                        if (settled !== undefined && "delivered" in settled) settleDone(settled);
                    }

                    const closed = classify(ran);
                    signal.throwIfAborted();
                    if (parked && !closed.actionable) {
                        await runtime.sleepUntil(runtime.now() + HOME_RETRY_MS, next, context);
                        return;
                    }
                    if (closed.actionable) {
                        const seq = next.seq + 1;
                        const wake: Pending = { kind: "wake", text: closed.message, requestId: requestFor(id, `fm-wake-${String(runtime.taskId)}-${seq}`) };
                        const read: WatchState = { ...next, seq, failures: 0, predecessor: arm.pid, pending: [...(next.pending ?? []), wake] };
                        await runtime.commit(() => ({ status: "running", checkpoint: read }), context);
                        return;
                    }
                    await retry({ ...task, state: { ...task.state, checkpoint: next } }, runtime, context, deliveryFailure ?? closed.message, arm.pid, false);
                } finally {
                    handoffs.onArchive.delete(onArchive);
                    signal.removeEventListener("abort", stop);
                }
            },
        },
        abort: (_task, runtime, context) =>
            runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    });

    /** Arm again after a bounded, growing delay, while the lock is still this conversation's; then give up visibly. */
    async function retry(
        task: { state: { checkpoint: WatchState }; input: WatchInput },
        runtime: WatchRuntime,
        context: Context,
        message: string,
        predecessor: string,
        now: boolean,
    ) {
        const checkpoint = task.state.checkpoint;
        const failures = checkpoint.failures + 1;
        if ((await ownership(task.input.home, runtime.conversationId)) !== "owned") {
            await fail(task, runtime, context, `watcher: FAILED - Pi Pocket drop-in cannot restore continuity because this conversation no longer owns the lock\n${message}`);
            return;
        }
        if (now || failures > RETRY_LIMIT) {
            await fail(task, runtime, context, `${message}\nwatcher: FAILED - Pi Pocket drop-in could not restore watcher continuity after ${String(checkpoint.failures)} retries`);
            return;
        }
        // The durable wait is sleepUntil: it stores this checkpoint and resumes the arm phase when the delay is up.
        // A running commit here would replace that sleep and retry with no backoff.
        await runtime.sleepUntil(runtime.now() + retryDelay(failures), { ...checkpoint, failures, predecessor }, context);
    }
}

type WatchTask = ReturnType<typeof createWatchTask>;

/**
 * Start the conversation's watcher task unless one is live. True when this call started it. The commit returns
 * nothing, so a hook's task runtime, whose commit reads a returned value as its own next state, can call it too.
 */
async function ensureWatch(
    api: { readonly conversationId: ConversationId; commit(change: (tx: Tx) => Promise<undefined>, context: Context): Promise<unknown> },
    watch: WatchTask,
    home: string,
    context: Context,
    from?: number,
): Promise<boolean> {
    let started = false;
    await api.commit(async (tx) => {
        const page = await tx.scanTasks({ conversationId: api.conversationId, kind: WATCH_KIND, order: "descending" }, 50);
        if (page.items.some((task) => task.state.status !== "terminal" && !task.abortRequested)) return undefined;
        const previous = from === undefined ? undefined : (await tx.scanTasks({ conversationId: pocketId(from), kind: WATCH_KIND, order: "descending" }, 1)).items[0];
        const pending = (previous?.state.checkpoint as WatchState | undefined)?.pending?.filter((item) => item.kind === "wake");
        await tx.createTask(watch, { home, boot: BOOT, pending }, {
            ownership: { kind: "conversation" },
            background: true,
            abandonOnRestart: false,
            conversationId: api.conversationId,
        });
        started = true;

        return undefined;
    }, context);

    return started;
}

// ---------------------------------------------------------------------------------------------------------------
// Pocket workers: ship and scout workers as linked sessions (docs/pi-pocket-backend.md)

const BRIDGE_KIND = "x.firstmate.pocket-bridge";
const BRIDGE_DIR = "pocket-bridge";
const BRIDGE_POLL_MS = positive("FM_POCKET_BRIDGE_POLL_MS", 250);
const BRIDGE_HEARTBEAT_MS = 1000;
const BRIDGE_RECONCILE_MS = positive("FM_POCKET_BRIDGE_RECONCILE_MS", 15000);
const BRIDGE_REQUEST_LIMIT = 1024 * 1024;
/** The branch never starts a worker, including a relaunch; new bridge verbs must opt in to branch access. */
const BRANCH_BRIDGE_VERBS = new Set(["status", "preflight", "state", "capture", "send", "interrupt", "configure", "kill"]);
/** The first message of a worker session: linkedSessions.start fences it, so it carries no task; the brief follows unfenced. */
const WORKER_FIRST_MESSAGE =
    "Firstmate is starting a task worker in this session. Its task instructions follow as the next message; do nothing until they arrive.";
/** The one short doorbell after a server restart cut a worker's run. */
const WORKER_NUDGE =
    "Firstmate: the Pi Pocket server restarted while you were working, which interrupted your last tool call. Check where your task stands and continue it.";
const WORKER_ENV_KEY = /^[A-Z_][A-Z0-9_]*$/;
const WORKERS_INDEX = "firstmate-pocket-workers.json";
const RUNNER_WORKERS_INDEX = "firstmate-runner-workers.json";

/** One worker, in state/pocket-bridge/workers/<task>.json: the durable registry a restarted server re-attaches from. */
type WorkerRecord = {
    task: string;
    home: string;
    /** Present only for a managed runner worker, with authoritative state in its runner home. */
    runnerGeneration?: string;
    /** The main conversation that started it, and the linked session it is. */
    main: number;
    session: number;
    address: string;
    cwd: string;
    model: string;
    thinking?: string;
    /** The task environment commandEnv gives every command the worker runs. */
    env: Record<string, string>;
    /** config/crew-exclude-tools at spawn time. */
    excludeTools: string[];
    /** The worker channel statement, rendered as its system-prompt section. */
    prompt: string;
    /** linkedSessions.start's idempotency key. */
    key: string;
    busy: boolean;
    /** The server process that recorded busy: a run.ended from another one ended a run a restart cut. */
    busyBoot?: string;
    /** The server process whose run a restart cut, and the one already nudged for it. */
    cut?: string;
    nudgedFor?: string;
    /** Why its last run failed, from the run-failed signal; cleared by a later run. */
    failed?: string;
    /** Torn down without linkedSessions.stop/archive: Firstmate never sends to it again. */
    retired?: boolean;
    archived?: boolean;
};

type BridgeRequest = {
    v: 1;
    id: string;
    verb: "spawn" | "preflight" | "configure" | "send" | "interrupt" | "capture" | "state" | "kill" | "status";
    server: string;
    conversation: string;
    pid: number;
    task?: string;
    session?: number;
    [key: string]: unknown;
};

type BridgeResult = { ok: true; [key: string]: unknown } | { ok: false; code: string; error: string };

type WorkerRuntime = Pick<RunnerRuntime, "conversationId" | "conversation" | "snapshot"> & Partial<Pick<RunnerRuntime, "context">>;
type RunnerWorkerPort = { claim: RunnerClaim; call(op: string, args?: string[]): Promise<string> };
type WorkerPathGrant = { path: string; access: "read" | "read-write" };
type RunnerWorkerAccess = { extraFolders: readonly WorkerPathGrant[]; extraFiles: readonly WorkerPathGrant[] };
type RunnerBridgeRequest = { request: BridgeRequest; task: string; current: WorkerRecord | null; lease?: string; error?: string };
type RunnerBridge = RunnerBridgeRequest & { port: RunnerWorkerPort };

const refuse = (code: string, error: string): BridgeResult => ({ ok: false, code, error });

type LinkedSessions = Host["linkedSessions"];
type LinkedRow = Awaited<ReturnType<LinkedSessions["list"]>>[number];
type LinkedApi = Pick<LinkedSessions, "start" | "list"> & Partial<Pick<LinkedSessions, "stop" | "archive">> & {
    readonly extraFoldersVersion?: 1;
    readonly extraFilesVersion?: 1;
};

/** Stop and archive a linked child, not its independent background jobs. Keep this as the Pocket cleanup boundary. */
async function stopAndArchiveLinked(
    api: LinkedApi | undefined, source: ConversationId, address: string, key: string, attempt: string, label: string, requireReadback: boolean,
): Promise<BridgeResult | undefined> {
    if (typeof api?.stop !== "function" || typeof api.archive !== "function") return undefined;
    try {
        await api.stop(source, { to: address }, `${key}-stop-${attempt}`);
        const archived = await api.archive(source, { to: address, archived: true }, `${key}-archive-${attempt}`);
        if ((archived.repeating ?? 0) > 0) {
            return refuse("unconfirmed", `${label} still has ${String(archived.repeating)} repeating schedule(s); cancel them in Pi Pocket before retrying exit or relaunch`);
        }
        if (typeof api.list !== "function") throw new Error("this Pi Pocket does not list linked sessions");
        const row = (await api.list(source)).find((each) => each.address === address);
        if (row !== undefined && row.archived !== true) return refuse("unconfirmed", `${label} did not read back archived`);
        if (row?.busy === true) return refuse("unconfirmed", `${label} still reads busy after its stop`);
        if (requireReadback && (archived.archived !== true || row?.archived !== true || row.busy !== false || archived.repeating !== 0)) {
            return refuse("unconfirmed", `${label} did not read back archived and idle with zero repeating schedules`);
        }
        return { ok: true, archived: true };
    } catch (error) {
        return refuse("kill", `Pi Pocket could not stop and archive ${label}: ${(error as Error).message}`);
    }
}

function bridgeDir(home: string): string {
    return join(stateOf(home), BRIDGE_DIR);
}

/** The task environment a worker's commands get: plain names, string values, and never a Pi Pocket identity. */
function workerEnv(value: unknown, home: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [name, item] of Object.entries((value ?? {}) as Record<string, unknown>)) {
        if (WORKER_ENV_KEY.test(name) && typeof item === "string" && !name.startsWith("FM_PI_POCKET_")) env[name] = item;
    }

    return { ...env, FM_HOME: home };
}

const validTask = (task: unknown): task is string => typeof task === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(task);

/** An owner-only directory this process made, refused when it is a link, foreign, or open to others. */
async function privateDir(path: string): Promise<boolean> {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const info = await lstat(path).catch(() => undefined);

    return info !== undefined && info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0;
}

type WriterProcLink = { pid: number; parent: number; startTime: string };
const WRITER_ANCESTRY_TTL_MS = 10_000;
const WRITER_ANCESTRY_LIMIT = 256;
const writerAncestry = new Map<number, { writer: WriterProcLink; ancestors: WriterProcLink[]; expiresAt: number }>();

async function readWriterStat(pid: number): Promise<WriterProcLink | undefined> {
    const stat = await readFile(`/proc/${String(pid)}/stat`, "latin1").catch(() => undefined);
    if (stat === undefined) return undefined;
    // comm can contain spaces and ')'. After its last ')' the fields start at field 3 (state).
    const end = stat.lastIndexOf(")");
    if (end < 0) return undefined;
    const fields = stat.slice(end + 1).trim().split(/\s+/, 20);
    const parent = Number(fields[1]);
    const startTime = fields[19]; // Field 22, kept as text so the identity comparison cannot round it.
    if (!Number.isSafeInteger(parent) || startTime === undefined || !/^\d+$/.test(startTime)) return undefined;

    return { pid, parent, startTime };
}

function sameWriterLink(before: WriterProcLink, after: WriterProcLink | undefined): boolean {
    return after?.startTime === before.startTime && after.parent === before.parent;
}

/**
 * The writer of a request is a process this server started for the conversation that holds the lock: it is alive, its
 * parent chain reaches this server, and, where /proc shows it, its environment carries that conversation's Pi Pocket
 * marker (the trust gate of fm_pi_pocket_trusted_server_pid in bin/fm-session-lock-lib.sh). A worker's commands carry
 * no marker, so a worker cannot drive the bridge.
 */
async function trustedWriter(pid: number, conversation: string, token: unknown): Promise<boolean> {
    if (token !== BRIDGE_TOKEN && token !== BRANCH_BRIDGE_TOKEN) return false;
    if (!Number.isSafeInteger(pid) || pid <= 1 || !alive(pid)) return false;
    const environ = await readFile(`/proc/${String(pid)}/environ`, "latin1").catch(() => undefined);
    if (environ !== undefined) {
        const vars = new Set(environ.split("\0"));
        if (!vars.has(`FM_PI_POCKET_CONVERSATION=${conversation}`) || !vars.has(`FM_PI_POCKET_SERVER_PID=${SERVER_PID}`)) return false;
        if (token === BRANCH_BRIDGE_TOKEN && !vars.has("FM_SUPERVISION_ACTOR=branch")) return false;
    }
    if (String(pid) === SERVER_PID) return true;
    const writer = await readWriterStat(pid);
    const memo = writerAncestry.get(pid);
    if (memo !== undefined) {
        if (performance.now() < memo.expiresAt && sameWriterLink(memo.writer, writer)) {
            // The same writer can be orphaned, even if its own PPID did not change. The memo lets us verify the
            // known links in parallel instead of discovering each PID in turn. Losing any link requires a fresh walk.
            const matches = await Promise.all(memo.ancestors.map(async (link) => sameWriterLink(link, await readWriterStat(link.pid))));
            if (matches.every(Boolean) && performance.now() < memo.expiresAt) return true;
        }
        writerAncestry.delete(pid);
    }

    let ancestors: WriterProcLink[] | undefined = [];
    let current = pid;
    for (let hop = 0; hop < 32; hop += 1) {
        if (String(current) === SERVER_PID) {
            if (writer !== undefined && ancestors !== undefined) {
                if (writerAncestry.size >= WRITER_ANCESTRY_LIMIT) writerAncestry.delete(writerAncestry.keys().next().value!);
                writerAncestry.set(pid, { writer, ancestors, expiresAt: performance.now() + WRITER_ANCESTRY_TTL_MS });
            }
            return true;
        }
        const link = hop === 0 ? writer : await readWriterStat(current);
        let parent: number;
        if (link !== undefined) {
            parent = link.parent;
            if (hop !== 0) ancestors?.push(link);
        } else {
            // No proc identity for this link. Keep the old ps check, but do not retain the result.
            ancestors = undefined;
            const ran = await run("ps", ["-o", "ppid=", "-p", String(current)], { cwd: "/" });
            if (ran.code !== 0) return false;
            parent = Number(ran.stdout.trim());
        }
        if (!Number.isSafeInteger(parent) || parent <= 1) return false;
        current = parent;
    }

    return false;
}

function transcriptText(messages: readonly { role: string; content: unknown }[], lines: number): string {
    const out: string[] = [];
    for (const message of messages) {
        if (message.role === "system") continue;
        const parts = typeof message.content === "string" ? [{ type: "text", text: message.content }] : Array.isArray(message.content) ? (message.content as { type?: string; text?: string; name?: string; arguments?: unknown }[]) : [];
        for (const part of parts) {
            if (part.type === "text" && (part.text ?? "").trim() !== "") out.push(`${message.role}: ${part.text ?? ""}`);
            else if (part.type === "toolCall") out.push(`${message.role}: [tool ${part.name ?? "?"}] ${JSON.stringify(part.arguments ?? {}).slice(0, 400)}`);
        }
    }

    return out.join("\n").split("\n").slice(-Math.max(1, lines)).join("\n");
}

/**
 * The Pocket worker registry and the bridge that serves Firstmate's backend adapter (bin/backends/pi-pocket.sh): one
 * per server process, shared by every home this server's main sessions supervise.
 */
function createWorkers(host: Partial<Host>, web: PocketSurface | undefined, handoffs: SessionHandoffs) {
    const disposed = new AbortController();
    web?.onDispose?.(() => disposed.abort());
    const requestFor = requests(host);
    const heldBack = (id: ConversationId) => (typeof host.heldBack === "function" ? host.heldBack(id) : undefined);
    const linked = (): LinkedApi | undefined => host.linkedSessions;
    /** Every known worker by its session id, loaded from the homes this server has served, so hooks work after a restart. */
    const bySession = new Map<number, WorkerRecord>();
    const homes = new Set<string>();
    const lanes = new Map<number, Promise<unknown>>();
    const indexPath = typeof host.dataDir === "string" ? join(host.dataDir, WORKERS_INDEX) : undefined;
    const runnerIndexPath = typeof host.dataDir === "string" ? join(host.dataDir, RUNNER_WORKERS_INDEX) : undefined;
    const runnerRunEvents = new Map<number, boolean>();

    /** One change to one worker at a time, in arrival order. */
    function lane<T>(session: number, change: () => Promise<T>): Promise<T> {
        const next = (lanes.get(session) ?? Promise.resolve()).then(change, change);
        lanes.set(session, next.catch(() => undefined));

        return next;
    }

    const recordPath = (home: string, task: string) => join(bridgeDir(home), "workers", `${task}.json`);

    async function save(record: WorkerRecord): Promise<void> {
        await privateDir(join(bridgeDir(record.home), "workers"));
        await writeJson(recordPath(record.home, record.task), record);
        bySession.set(record.session, record);
    }

    async function localRecords(home: string, main?: number): Promise<WorkerRecord[]> {
        const dir = join(bridgeDir(home), "workers");
        const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return [] as string[];
        });
        const records: WorkerRecord[] = [];
        for (const name of names) {
            if (!name.endsWith(".json") || !validTask(name.slice(0, -5))) continue;
            const record = await readJson<WorkerRecord>(join(dir, name));
            if (record?.home === home && (main === undefined || record.main === main) && record.task === name.slice(0, -5) &&
                record.runnerGeneration === undefined && validPocketId(record.session)) records.push(record);
        }
        return records;
    }

    async function moveLocal(records: WorkerRecord[], main: number, addresses?: ReadonlyMap<number, string>): Promise<void> {
        for (const record of records) await lane(record.session, async () => {
            const current = await byTask(record.home, record.task);
            if (current?.session === record.session && current.main === record.main) {
                await save({ ...current, main, address: addresses?.get(record.session) ?? current.address });
            }
        });
    }

    async function moveRunnerProjection(from: number, to: number, home: string, generation: string) {
        if (runnerIndexPath === undefined) return;
        await ready;
        await changeRecord(runnerIndexPath, async () => {
            const index = await readJson<Record<string, WorkerRecord>>(runnerIndexPath) ?? {};
            const moved = Object.values(index).filter((record) => record.main === from && record.home === home && record.runnerGeneration === generation);
            if (moved.length === 0) return;
            for (const record of moved) index[record.session] = { ...record, main: to };
            await writeJson(runnerIndexPath, index);
            for (const record of moved) {
                const current = bySession.get(record.session);
                bySession.set(record.session, { ...(current ?? record), main: to });
            }
        });
    }

    /** Keep the hook projection available before the runner reconnects. Fleet records stay on the runner. */
    async function saveRunner(record: WorkerRecord, port: RunnerWorkerPort): Promise<void> {
        if (runnerIndexPath === undefined) throw new Error("this Pi Pocket has no durable Firstmate data directory");
        await port.call("worker-save", [JSON.stringify(record)]);
        await changeRecord(runnerIndexPath, async () => {
            const index = await readJson<Record<string, WorkerRecord>>(runnerIndexPath) ?? {};
            index[record.session] = { ...record, busy: false };
            await writeJson(runnerIndexPath, index);
            bySession.set(record.session, record);
        });
    }

    /** Load a home's registry, once per home and again on request; remember the home for the next server process. */
    async function load(home: string): Promise<void> {
        const dir = join(bridgeDir(home), "workers");
        for (const name of await readdir(dir).catch(() => [] as string[])) {
            if (!name.endsWith(".json")) continue;
            const record = await readJson<WorkerRecord>(join(dir, name));
            if (record !== undefined && record.runnerGeneration === undefined && Number.isSafeInteger(record.session) && record.home === home) bySession.set(record.session, record);
        }
        if (homes.has(home)) return;
        if (indexPath !== undefined) {
            await changeRecord(indexPath, async () => {
                const index = await readJson<{ homes?: unknown }>(indexPath);
                const stored = Array.isArray(index?.homes) ? index.homes.filter((item): item is string => typeof item === "string") : [];
                await writeJson(indexPath, { homes: [...new Set([...stored, ...homes, home])] });
            });
        }
        homes.add(home);
    }

    // A restarted server knows its workers before any bridge task runs: their hooks, prompt, and env must hold at once.
    const ready = (async () => {
        if (runnerIndexPath !== undefined) {
            for (const record of Object.values(await readJson<Record<string, WorkerRecord>>(runnerIndexPath) ?? {})) {
                if (record.runnerGeneration !== undefined && HOME_ID.test(record.runnerGeneration) && validTask(record.task) && Number.isSafeInteger(record.session)) bySession.set(record.session, record);
            }
        }
        if (indexPath === undefined) return;
        const index = await readJson<{ homes?: unknown }>(indexPath);
        for (const home of Array.isArray(index?.homes) ? index.homes : []) if (typeof home === "string") await load(home).catch(() => undefined);
    })();

    /** The worker a session is, or undefined for every other session. */
    const worker = async (id: ConversationId | number | undefined) => {
        if (id === undefined) return undefined;
        await ready;

        return bySession.get(Number(id));
    };

    async function byTask(home: string, task: string): Promise<WorkerRecord | undefined> {
        const record = await readJson<WorkerRecord>(recordPath(home, task));
        if (record?.runnerGeneration !== undefined) return undefined;
        if (record !== undefined) bySession.set(record.session, record);

        return record;
    }

    async function bySessionIn(home: string, session: unknown): Promise<WorkerRecord | undefined> {
        const id = Number(session);
        if (!Number.isSafeInteger(id) || id <= 0) return undefined;
        // A relaunch replaces a task's record with its new session, so an old session id resolves to nothing rather
        // than to the replacement worker.
        const known = bySession.get(id);
        if (known?.home === home && known.runnerGeneration === undefined) {
            const latest = (await byTask(home, known.task)) ?? known;
            return latest.session === id ? latest : undefined;
        }
        await load(home);
        const found = bySession.get(id);

        return found?.home === home && found.session === id && found.runnerGeneration === undefined ? found : undefined;
    }

    /** fm-busy-event.sh: the one writer of the busy record and the turn-ended notification. */
    async function busyEvent(record: WorkerRecord, state: "busy" | "idle", event: string): Promise<void> {
        const args = ["apply", stateOf(record.home), record.task, state, "--current-gen", "--source", "pi-pocket", "--event", event];
        if (state === "idle") args.push("--turn-ended");
        await script(record.home, "fm-busy-event.sh", args);
    }

    /** A run began or ended in a worker. A doubled or missed event is harmless: only a change of busy acts. */
    async function runEvent(session: number, busy: boolean, outcome?: { outcome?: string; failure?: string }, event = busy ? "run-started" : "run-ended") {
        await ready;
        const knownWorker = bySession.get(session);
        if (knownWorker === undefined) return;
        if (knownWorker.runnerGeneration !== undefined) {
            if (knownWorker.archived !== true) runnerRunEvents.set(session, busy);
            return;
        }

        return lane(session, async () => {
            const known = bySession.get(session);
            if (known === undefined) return;
            const record = (await byTask(known.home, known.task)) ?? known;
            if (record.session !== session) return;
            const next: WorkerRecord = { ...record };
            if (busy) {
                delete next.failed;
            } else if (outcome?.outcome === "failed") {
                next.failed = outcome.failure?.trim() || "the run failed";
            } else if (outcome?.outcome !== undefined) {
                delete next.failed;
            }
            if (record.busy === busy) {
                if (next.failed !== record.failed) await save(next);
                return;
            }
            next.busy = busy;
            if (busy) {
                next.busyBoot = BOOT;
            } else {
                if (record.busyBoot !== undefined && record.busyBoot !== BOOT) next.cut = record.busyBoot;
                delete next.busyBoot;
            }
            await save(next);
            await busyEvent(next, busy ? "busy" : "idle", event);
        });
    }

    /** Refuse a submit Pi Pocket would not check: an unlisted model, or a spend hold on main or the worker. */
    async function gate(runtime: { snapshot?: unknown }, context: Context, record: WorkerRecord): Promise<BridgeResult | undefined> {
        const allowed = typeof host.subagentModels === "function" ? host.subagentModels() : [];
        let model = record.model;
        try {
            const agent = (await (runtime as Pick<TaskRuntime<unknown, { phase: string }, unknown, object>, "snapshot">).snapshot(AgentDoc, record.session as unknown as ConversationId, context)) as { model?: { provider: string; modelId: string } } | undefined;
            if (agent?.model !== undefined) model = `${agent.model.provider}/${agent.model.modelId}`;
        } catch {
            // The recorded model stands.
        }
        if (!allowed.includes(model)) {
            return refuse("model", `the worker's model ${model} is not on the owner's subagent model list in Pi Pocket; add it there, or relaunch the worker on a listed model`);
        }
        const held = heldBack(record.main as unknown as ConversationId) ?? heldBack(record.session as unknown as ConversationId);
        if (held !== undefined) return refuse("held", `Pi Pocket holds this work back: ${held}`);

        return undefined;
    }

    /** The model and effort a new worker starts on: a listed model the owner can use, and an effort it supports. */
    async function selection(model: unknown, thinking: unknown): Promise<{ model: string; thinking?: string } | BridgeResult> {
        const allowed = typeof host.subagentModels === "function" ? host.subagentModels() : [];
        if (allowed.length === 0) {
            return refuse("model", "the owner's subagent model list in Pi Pocket is empty, so no worker model is allowed; add the dispatch model there");
        }
        const usable = async (spec: string) => {
            if (typeof host.resolveModel !== "function") return true;
            try {
                const ref = host.resolveModel(spec);
                return typeof host.modelProblem !== "function" || (await host.modelProblem(ref)) === undefined;
            } catch {
                return false;
            }
        };
        const named = typeof model === "string" && model.trim() !== "" && model !== "default" ? model.trim() : undefined;
        let chosen: string | undefined;
        if (named !== undefined) {
            if (!allowed.includes(named)) return refuse("model", `the model ${named} is not on the owner's subagent model list in Pi Pocket (${allowed.join(", ")})`);
            if (!(await usable(named))) return refuse("model", `Pi Pocket cannot use the model ${named} now (not signed in, or the sign-in expired)`);
            chosen = named;
        } else {
            for (const candidate of allowed) {
                if (await usable(candidate)) {
                    chosen = candidate;
                    break;
                }
            }
            if (chosen === undefined) return refuse("model", "Pi Pocket can use none of the models on the owner's subagent model list now");
        }
        const effort = typeof thinking === "string" && thinking !== "" && thinking !== "default" ? thinking : undefined;
        if (effort === undefined) return { model: chosen };
        const info = typeof host.modelInfo === "function" ? host.modelInfo(chosen) : undefined;
        if (info !== undefined && !info.thinkingLevels.some((level) => level === effort)) {
            return refuse("effort", `the model ${chosen} does not support the effort ${effort} (${info.thinkingLevels.join(", ")})`);
        }

        return { model: chosen, thinking: effort };
    }

    type Runtime = TaskRuntime<{ home: string }, { phase: "serve" }, null, object>;

    async function submit(runtime: WorkerRuntime, context: Context, record: WorkerRecord, content: string, key: string, whenBusy: "followUp" | "steer"): Promise<BridgeResult> {
        if (record.retired === true || record.archived === true) {
            return refuse("retired", `the worker for ${record.task} was torn down; Firstmate sends nothing more to it`);
        }
        const refused = await gate(runtime, context, record);
        if (refused !== undefined) return refused;
        const conversation = await runtime.conversation(record.session as unknown as ConversationId, context);
        if (conversation === undefined) return refuse("missing", `the worker session ${String(record.session)} is gone`);
        const submission = await conversation.submit({ type: "input", content, whenBusy, requestId: requestFor(record.session as unknown as ConversationId, key) }, context);

        return { ok: true, submission: String(submission.id) };
    }

    async function rowOf(record: WorkerRecord): Promise<LinkedRow | undefined> {
        const api = linked();
        if (typeof api?.list !== "function") throw new Error("this Pi Pocket does not list linked sessions");

        return (await api.list(record.main as unknown as ConversationId)).find((row) => row.address === record.address);
    }

    /** Read-only admission checks shared by preflight and the actual start. */
    function startApi(main: ConversationId, onRunner: boolean): LinkedApi | BridgeResult {
        const api = linked();
        if (typeof api?.start !== "function") return refuse("unsupported", "this Pi Pocket has no linked sessions, which Pocket workers need");
        if (onRunner && (api.extraFoldersVersion !== 1 || api.extraFilesVersion !== 1)) {
            return refuse("unsupported", "runner workers need Pi Pocket Extra folders and exact-file grants; update the Pi Pocket server and runner");
        }
        const held = heldBack(main);
        if (held !== undefined) return refuse("held", `Pi Pocket holds this session back: ${held}`);

        return api;
    }

    async function preflight(main: ConversationId, request: BridgeRequest, onRunner: boolean): Promise<BridgeResult> {
        const api = startApi(main, onRunner);
        if ("ok" in api) return api;
        const chosen = await selection(request.model, request.thinking);

        return "ok" in chosen ? chosen : { ok: true, ...chosen };
    }

    async function spawnWorker(home: string, main: ConversationId, request: BridgeRequest, runner?: RunnerBridge): Promise<BridgeResult> {
        const api = startApi(main, runner !== undefined);
        if ("ok" in api) return api;
        const task = request.task;
        if (!validTask(task) || (runner !== undefined && task !== runner.task)) return refuse("invalid", "spawn needs a valid task id");
        const cwd = typeof request.cwd === "string" ? request.cwd : "";
        if (!cwd.startsWith("/") || (runner === undefined ? !(await stat(cwd).catch(() => undefined))?.isDirectory() : runner.lease === undefined)) return refuse("invalid", `the worker folder ${cwd} is not a verified worktree`);
        const env = workerEnv(request.env, home);
        const excludeTools = Array.isArray(request.excludeTools) ? request.excludeTools.filter((name): name is string => typeof name === "string" && name !== "") : [];
        const existing = runner === undefined ? await byTask(home, task) : runner.current ?? undefined;
        if (existing !== undefined && existing.retired !== true && existing.archived !== true) {
            // The same spawn again (a lost reply): the session it already started.
            return { ok: true, session: existing.session, address: existing.address, model: existing.model, reused: true };
        }
        const chosen = await selection(request.model, request.thinking);
        if ("ok" in chosen) return chosen;
        const attempt = typeof request.attempt === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(request.attempt) ? request.attempt : request.id;
        const key = runner === undefined ? `firstmate-worker-${hash(home)}-${task}-${attempt}` :
            `fm-runner-worker-${hash(JSON.stringify([runner.port.claim.generation, task, runner.lease, existing?.key ?? "first"]))}`;
        let access: RunnerWorkerAccess | undefined;
        if (runner !== undefined) {
            // The verified runner helper prepares the grants and saves the key before the first start call.
            const intent = JSON.stringify({ task, lease: runner.lease, key });
            try {
                const prepared = await runner.port.call("worker-intent", [intent]);
                const grants = prepared === "" ? undefined : JSON.parse(prepared) as RunnerWorkerAccess;
                if (!Array.isArray(grants?.extraFolders) || !Array.isArray(grants.extraFiles)) {
                    return refuse("unconfirmed-start", "Firstmate on the runner cannot confirm the worker's file grants; update its checkout");
                }
                access = { extraFolders: grants.extraFolders, extraFiles: grants.extraFiles };
            } catch (error) {
                return refuse("unconfirmed-start", (error as Error).message);
            }
        }
        const start = () => api.start(main, {
            title: typeof request.title === "string" && request.title !== "" ? request.title : `fm-${task}`,
            message: WORKER_FIRST_MESSAGE, cwd, model: chosen.model,
            ...(chosen.thinking === undefined ? {} : { thinking: chosen.thinking }),
            ...access,
        }, key);
        let started: { session: ConversationId; address: string };
        try {
            started = await (runner === undefined ? start() : start().catch(start));
        } catch (error) {
            return refuse(runner === undefined ? "start" : "unconfirmed-start", `Pi Pocket refused to start the worker session: ${(error as Error).message}`);
        }
        const record: WorkerRecord = {
            task,
            home,
            ...(runner === undefined ? {} : { runnerGeneration: runner.port.claim.generation }),
            main: Number(main),
            session: Number(started.session),
            address: started.address,
            cwd,
            model: chosen.model,
            ...(chosen.thinking === undefined ? {} : { thinking: chosen.thinking }),
            env,
            excludeTools,
            prompt: typeof request.prompt === "string" ? request.prompt : "",
            key,
            busy: false,
        };
        if (runner === undefined) await save(record);
        else {
            try { await saveRunner(record, runner.port); }
            catch { return refuse("unconfirmed-start", "the runner did not confirm the worker binding; keep the worktree lease"); }
        }

        return { ok: true, session: record.session, address: record.address, model: record.model, ...(record.thinking === undefined ? {} : { thinking: record.thinking }) };
    }

    async function killWorker(record: WorkerRecord, runtime: WorkerRuntime, context: Context, attempt: string, runner?: RunnerBridge): Promise<BridgeResult> {
        const api = linked();
        if (runner === undefined && record.retired === true) return { ok: true, archived: record.archived === true, retired: true };
        const closed = await stopAndArchiveLinked(api, record.main as unknown as ConversationId,
            record.address, record.key, attempt, `the worker session ${String(record.session)}`, runner !== undefined);
        if (closed !== undefined) {
            if (closed.ok) await lane(record.session, () => runner === undefined ? save({ ...record, archived: true, busy: false }) :
                saveRunner({ ...record, archived: true, busy: false }, runner.port));
            return closed;
        }
        if (runner !== undefined) return refuse("unsupported", "Pi Pocket cannot stop and archive this runner worker with readback");
        // No stop or archive in this Pi Pocket: abort its run and retire it, so Firstmate never sends to it again.
        const conversation = await runtime.conversation(record.session as unknown as ConversationId, context);
        await conversation?.abort(context);
        await lane(record.session, () => save({ ...record, retired: true, busy: false }));

        return { ok: true, archived: false, retired: true };
    }

    async function handle(home: string, runtime: WorkerRuntime, context: Context, request: BridgeRequest, runner?: RunnerBridge): Promise<BridgeResult> {
        const main = runtime.conversationId;
        if (request.verb === "status") {
            const api = linked();
            const stoppable = typeof api?.stop === "function" && typeof api.archive === "function";
            if (runner !== undefined && (!stoppable || typeof api.list !== "function" || typeof api.start !== "function" || typeof host.commandEnv !== "function")) {
                return refuse("unsupported", "runner workers need public linked start, list, stop, archive, and commandEnv");
            }
            return { ok: true, pocketVersion: host.pocketVersion ?? "", stop: stoppable };
        }
        if (request.verb === "preflight") return preflight(main, request, runner !== undefined);
        if (request.verb === "spawn") return spawnWorker(home, main, request, runner);
        const record = runner === undefined ? await bySessionIn(home, request.session) : runner.current ?? undefined;
        if (record === undefined) {
            if (runner !== undefined) return refuse("missing", "no matching runner worker is recorded; its cleanup is unconfirmed");
            return request.verb === "state" ? { ok: true, state: "missing", busy: "unknown" } : request.verb === "kill" ? { ok: true, archived: false, absent: true } : refuse("missing", `no Pocket worker is recorded for session ${String(request.session)}`);
        }
        if (record.main !== Number(main)) return refuse("foreign", `the worker session ${String(record.session)} belongs to another main session`);
        switch (request.verb) {
            case "configure": {
                if (record.retired === true || record.archived === true) return refuse("retired", `the worker for ${record.task} was torn down`);
                const env = workerEnv(request.env, record.home);
                await lane(record.session, async () => {
                    const latest = runner === undefined ? (await byTask(home, record.task)) ?? record : record;
                    const updated = { ...latest, env: { ...latest.env, ...env } };
                    if (runner === undefined) await save(updated);
                    else await saveRunner(updated, runner.port);
                });
                return { ok: true };
            }
            case "send": {
                const text = typeof request.text === "string" ? request.text : "";
                if (text === "") return refuse("invalid", "send needs text");
                const key = typeof request.requestId === "string" && request.requestId !== "" ? request.requestId : request.id;
                return submit(runtime, context, record, text, `fm-worker-${hash(key)}-${clientKey(key)}`, request.whenBusy === "steer" ? "steer" : "followUp");
            }
            case "interrupt": {
                if (record.retired === true || record.archived === true) return refuse("retired", `the worker for ${record.task} was torn down`);
                const conversation = await runtime.conversation(record.session as unknown as ConversationId, context);
                if (conversation === undefined) return refuse("missing", `the worker session ${String(record.session)} is gone`);
                const wasBusy = record.busy;
                await conversation.abort(context);
                return { ok: true, cancel: wasBusy ? "confirmed" : "not-running" };
            }
            case "capture": {
                const lines = Number.isSafeInteger(request.lines) && (request.lines as number) > 0 ? (request.lines as number) : 40;
                const view = await runtime.context?.(record.session as unknown as ConversationId, context);
                if (view === undefined) return refuse("unsupported", "Pi Durable did not provide access to the worker's context");
                return { ok: true, text: transcriptText(view.messages as never, lines) };
            }
            case "state": {
                if (record.retired === true || record.archived === true) return { ok: true, state: "missing", busy: "unknown" };
                let row: LinkedRow | undefined;
                try {
                    row = await rowOf(record);
                } catch (error) {
                    return refuse("unreadable", (error as Error).message);
                }
                if (row === undefined || row.archived === true) return { ok: true, state: "missing", busy: "unknown" };
                const failed = typeof row.failed === "string" ? row.failed : row.busy === true ? undefined : record.failed;
                if (failed !== undefined) return { ok: true, state: "dead", busy: "unknown", failed };
                return { ok: true, state: "alive", busy: row.busy === true ? "busy" : "idle" };
            }
            case "kill":
                return killWorker(record, runtime, context, request.id, runner);
        }

        return refuse("invalid", `unknown verb ${String(request.verb)}`);
    }

    async function serveRunner(runtime: WorkerRuntime, context: Context, port: RunnerWorkerPort, token: string): Promise<void> {
        const signal = context.abortSignal!;
        while (!signal.aborted) {
            try {
                const raw = await port.call("worker-next", [token]);
                if (raw !== "") {
                    const next = JSON.parse(raw) as RunnerBridgeRequest;
                    const result = next.error === undefined ? await handle(port.claim.home, runtime, context, next.request, { ...next, port }) : refuse("scope", next.error);
                    await port.call("worker-answer", [token, next.request.id, JSON.stringify(result)]);
                    continue;
                }
            } catch (error) {
                if (signal.aborted) return;
            }
            await pause(BRIDGE_POLL_MS, signal);
        }
    }

    async function reconcileRunner(runtime: WorkerRuntime, context: Context, port: RunnerWorkerPort): Promise<void> {
        await ready;
        const api = linked();
        const mine = [...bySession.values()].filter((record) => record.runnerGeneration === port.claim.generation &&
            record.main === Number(runtime.conversationId) && record.archived !== true);
        if (mine.length === 0 || typeof api?.list !== "function") return;
        const rows = await api.list(runtime.conversationId);
        for (const known of mine) {
            const row = rows.find(({ address }) => address === known.address);
            if (row === undefined || row.archived === true || typeof row.busy !== "boolean") continue;
            const event = runnerRunEvents.get(known.session);
            if (known.busy === row.busy && event === undefined) continue;
            try {
                await lane(known.session, async () => {
                    await port.call("worker-busy", [known.task, String(known.session), row.busy ? "busy" : "idle"]);
                    const latest = bySession.get(known.session);
                    if (latest?.archived !== true && latest !== undefined) bySession.set(known.session, { ...latest, busy: row.busy === true });
                });
            } catch {
                context.abortSignal?.throwIfAborted();
                // Keep this event pending without blocking other workers' notifications.
                continue;
            }
            if (event === runnerRunEvents.get(known.session)) runnerRunEvents.delete(known.session);
        }
    }

    /** Read, check, and answer every waiting request once. A request that fails the trust check is answered and dropped. */
    async function serve(home: string, runtime: Runtime, context: Context): Promise<void> {
        const dir = bridgeDir(home);
        const inbox = join(dir, "requests");
        const outbox = join(dir, "results");
        if (!(await privateDir(inbox)) || !(await privateDir(outbox))) return;
        for (const name of (await readdir(inbox).catch(() => [] as string[])).sort()) {
            disposed.signal.throwIfAborted();
            if (!/^[A-Za-z0-9._-]{1,128}\.json$/.test(name)) continue;
            const path = join(inbox, name);
            const info = await lstat(path).catch(() => undefined);
            const id = name.slice(0, -".json".length);
            let result: BridgeResult;
            if (info === undefined || !info.isFile() || info.uid !== process.getuid?.() || info.size > BRIDGE_REQUEST_LIMIT) {
                result = refuse("untrusted", "the request is not a private regular file of this user");
            } else {
                const request = await readJson<BridgeRequest>(path);
                if (request === undefined || request.v !== 1 || request.id !== id || typeof request.verb !== "string") {
                    result = refuse("invalid", "the request is not a valid bridge request");
                } else if (request.server !== SERVER_PID || (await ownership(home, request.conversation as unknown as ConversationId)) !== "owned" || request.conversation !== String(runtime.conversationId)) {
                    result = refuse("untrusted", "the request does not come from the Pi Pocket conversation that holds this home's lock on this server");
                } else if (!(await trustedWriter(request.pid, request.conversation, request.token))) {
                    result = refuse("untrusted", "the request's writer is not a command of the conversation that holds this home's lock");
                } else if (request.token === BRANCH_BRIDGE_TOKEN && !BRANCH_BRIDGE_VERBS.has(request.verb)) {
                    result = refuse("main-only", "only the main Firstmate session starts Pocket workers");
                } else {
                    try {
                        result = await handle(home, runtime, context, request);
                    } catch (error) {
                        if (runtime.signal.aborted || context.abortSignal?.aborted) throw error;
                        result = refuse("error", (error as Error).message);
                    }
                }
            }
            await writeJson(join(outbox, name), result);
            await rm(path, { force: true });
        }
    }

    /** Busy from Pi Pocket's own list, for the run events a restart or reload lost or doubled; then the restart nudges. */
    async function reconcile(home: string, runtime: Runtime, context: Context): Promise<void> {
        await load(home);
        const mine = [...bySession.values()].filter((record) => record.runnerGeneration === undefined && record.home === home && record.main === Number(runtime.conversationId) && record.retired !== true && record.archived !== true);
        if (mine.length === 0) return;
        const api = linked();
        const rows = typeof api?.list === "function" ? await api.list(runtime.conversationId).catch(() => undefined) : undefined;
        for (const known of mine) {
            const row = rows?.find((item) => item.address === known.address);
            if (row !== undefined && typeof row.busy === "boolean" && row.busy !== known.busy) {
                await runEvent(known.session, row.busy, undefined, "reconcile");
            } else if (known.busy && known.busyBoot !== BOOT && row?.busy !== true) {
                await runEvent(known.session, false, undefined, "reconcile");
            }
            const record = bySession.get(known.session) ?? known;
            const cut = record.cut ?? (record.busy && record.busyBoot !== BOOT ? record.busyBoot : undefined);
            if (cut === undefined || record.nudgedFor === cut) continue;
            const sent = await submit(runtime, context, record, WORKER_NUDGE, `fm-nudge-${record.task}-${hash(cut)}`, "followUp").catch((error: unknown) => refuse("error", (error as Error).message));
            if (sent.ok) {
                await lane(record.session, async () => {
                    const latest = (await byTask(home, record.task)) ?? record;
                    await save({ ...latest, nudgedFor: cut });
                });
            } else if (sent.code !== "retired") {
                host.notice?.("warning", `Firstmate could not nudge the Pocket worker for ${record.task} after the restart: ${sent.error}`, runtime.conversationId);
            }
        }
    }

    /** Heartbeat independently of request duration, but only while this invocation owns the home. */
    async function heartbeat(home: string, main: ConversationId, signal: AbortSignal): Promise<void> {
        for (;;) {
            signal.throwIfAborted();
            const owner = await ownership(home, main);
            if (owner === "other") return;
            const dir = bridgeDir(home);
            if (owner === "owned" && await privateDir(dir)) {
                const api = linked();
                await writeJson(join(dir, "heartbeat.json"), {
                    server: SERVER_PID,
                    boot: BOOT,
                    conversation: String(main),
                    at: Date.now(),
                    pocketVersion: host.pocketVersion ?? "",
                    stop: typeof api?.stop === "function" && typeof api.archive === "function",
                });
            }
            await pause(BRIDGE_HEARTBEAT_MS, signal);
        }
    }

    const bridge = defineTask<{ home: string }, { phase: "serve" }, null>({
        name: BRIDGE_KIND,
        version: 1,
        initial: () => ({ phase: "serve" }),
        phases: {
            serve: async (task, runtime, context) => {
                const { home } = task.input;
                const checked = await checkHome(runtime, context);
                runtime.signal.throwIfAborted();
                context.abortSignal?.throwIfAborted();
                if (checked.kind === "unavailable") {
                    await runtime.sleepUntil(runtime.now() + HOME_RETRY_MS, task.state.checkpoint, context);
                    return;
                }
                if (checked.kind !== "local" || checked.home !== home) {
                    host.notice?.("warning", homeNotice(checked) ?? "Firstmate's bridge stopped: this session no longer has its verified server home.", runtime.conversationId);
                    await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
                    return;
                }
                const pulseStop = new AbortController();
                const signal = signalsOf(runtime.signal, context.abortSignal, disposed.signal, pulseStop.signal);
                let pulse: Promise<void> | undefined;
                try {
                    signal.throwIfAborted();
                    await load(home);
                    pulse = heartbeat(home, runtime.conversationId, signal);
                    void pulse.catch((error: unknown) => pulseStop.abort(error));
                    let reconciled = 0;
                    for (;;) {
                        signal.throwIfAborted();
                        const owner = await ownership(home, runtime.conversationId);
                        if (owner === "other") break;
                        if (owner === "owned") {
                            const dir = bridgeDir(home);
                            if (await privateDir(dir)) await changeRecord(handoffLane(home), async () => {
                                if ((handoffs.supportsUndo && handoffs.archives.has(Number(runtime.conversationId))) ||
                                    await ownership(home, runtime.conversationId) !== "owned") return;
                                await serve(home, runtime, context);
                                if (Date.now() - reconciled >= BRIDGE_RECONCILE_MS) {
                                    reconciled = Date.now();
                                    await reconcile(home, runtime, context).catch(() => undefined);
                                }
                            });
                        }
                        await pause(BRIDGE_POLL_MS, signal);
                    }
                } catch (error) {
                    if (!disposed.signal.aborted || error !== disposed.signal.reason) throw error;
                    // Release the old invocation, not its durable task. Reload or re-enable resumes with the new code.
                    await runtime.sleepUntil(runtime.now() + BRIDGE_POLL_MS, { phase: "serve" }, context);
                    return;
                } finally {
                    pulseStop.abort();
                    await pulse?.catch(() => undefined);
                }
                await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
            },
        },
        abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    });

    return { bridge, worker, runEvent, load, localRecords, moveLocal, moveRunnerProjection, serveRunner, reconcileRunner };
}

type Workers = ReturnType<typeof createWorkers>;

/** A worker's system-prompt section: the channel statement fm-spawn gives every task worker, and its Pocket limits. */
function workerPrompt(record: WorkerRecord): string {
    const blocked = [...POCKET_DELEGATION, ...record.excludeTools].filter((name) => !SUPERVISOR_TOOLS.has(name)).sort().join(", ");

    return `${record.prompt.trim() === "" ? "You are a task worker launched by Firstmate." : record.prompt.trim()}\n\nThis Pi Pocket session is the Firstmate task worker for ${record.task}. Firstmate starts and steers it; work in ${record.cwd}. Do not supervise the fleet or start or message other sessions or subagents: these tools are blocked here: ${blocked}.`;
}

/** Why a worker may not call a tool, or undefined: supervisor tools, Pocket delegation, and config/crew-exclude-tools. */
function workerBlock(record: WorkerRecord, name: string): string | undefined {
    if (SUPERVISOR_TOOLS.has(name)) {
        return `[pocket-worker] ${name} is a Firstmate supervisor tool, not a task-worker tool. Report what you need through your task status file instead.`;
    }
    if (POCKET_DELEGATION.has(name) || name.startsWith("session_")) {
        return `[pocket-worker] a Firstmate task worker does not start or steer other sessions; Pi Pocket's ${name} tool is blocked here. Report what you need through your task status file instead.`;
    }
    if (record.excludeTools.includes(name)) return `[pocket-worker] ${name} is excluded for Firstmate task workers by this home's config/crew-exclude-tools.`;

    return undefined;
}

/** Start the home's bridge task in the conversation that holds its lock, unless one is live there. */
async function ensureBridge(
    api: { readonly conversationId: ConversationId; commit(change: (tx: Tx) => Promise<undefined>, context: Context): Promise<unknown> },
    workers: Workers,
    home: string,
    context: Context,
): Promise<void> {
    await api.commit(async (tx) => {
        const page = await tx.scanTasks({ conversationId: api.conversationId, kind: BRIDGE_KIND, order: "descending" }, 50);
        if (page.items.some((task) => task.state.status !== "terminal" && !task.abortRequested)) return undefined;
        await tx.createTask(workers.bridge, { home }, {
            ownership: { kind: "conversation" },
            background: true,
            abandonOnRestart: false,
            conversationId: api.conversationId,
        });

        return undefined;
    }, context);
}

/** Run events into the worker registry, and the task environment into every command a worker runs. */
function registerWorkerEvents(host: Partial<Host>, web: PocketSurface | undefined, workers: Workers): void {
    const stops: (() => unknown)[] = [];
    if (typeof host.on === "function") {
        stops.push(host.on("run.started", (event) => workers.runEvent(Number(event.session ?? event.conversationId), true).catch(() => undefined)));
        stops.push(
            host.on("run.ended", (event) => {
                const ended = event as typeof event & { outcome?: string; failure?: string };
                return workers.runEvent(Number(ended.session ?? ended.conversationId), false, { outcome: ended.outcome, failure: ended.failure }).catch(() => undefined);
            }),
        );
    }
    if (typeof host.commandEnv === "function") {
        stops.push(
            host.commandEnv(async (command) => {
                const record = await workers.worker(command.conversationId);
                if (record === undefined) return undefined;
                // A worker's commands never carry a supervisor identity: the bridge and the lock trust none of them.
                if (record.runnerGeneration !== undefined && (record.archived === true || command.cwd !== record.cwd)) return undefined;
                return { ...record.env, FM_HOME: record.home, FM_PI_POCKET_CONVERSATION: "", FM_PI_POCKET_SERVER_PID: "", FM_PI_POCKET_BRIDGE_TOKEN: "", FM_PI_POCKET_RUNNER_BRIDGE: "" };
            }),
        );
    }
    for (const stop of stops) web?.onDispose?.(stop);
}

// ---------------------------------------------------------------------------------------------------------------
// The extension

/** The supervision branch a session is, with the main session it serves, or undefined for any other session. */
async function branchOf(home: string | undefined, conversationId: ConversationId): Promise<ConversationId | undefined> {
    if (home === undefined) return undefined;
    const record = await branchRecord(home);
    if (record === undefined) return undefined;
    const id = Number(conversationId);
    const branch = record.branch === id || (record.starting === true && record.main !== id);

    return branch ? (record.main as unknown as ConversationId) : undefined;
}

type Adoptable = { session: number; address?: string };
type AdoptedChild = { session: ConversationId; address: string };
type AdoptionTarget = { session: ConversationId; address?: never } | { address: string; session?: never };
type AdoptionRequest = { from: ConversationId } & ({ workers: AdoptionTarget[]; replayOnly?: true } | { workers?: never; replayOnly: true });

function adoptable(value: unknown): value is Adoptable {
    if (value === null || typeof value !== "object") return false;
    const child = value as Partial<Adoptable>;
    return typeof child.session === "number" && validPocketId(child.session) &&
        (child.address === undefined || (typeof child.address === "string" && child.address.length > 0));
}

function newAdoption(children: Adoptable[]): ArchiveAdoption {
    if (!children.every(adoptable) || new Set(children.map(({ session }) => session)).size !== children.length) {
        throw new Error("a worker or supervision record has an invalid or duplicate session or address.");
    }
    return { key: `firstmate-adopt-${randomUUID()}`, children };
}

/** Pocket commits the whole family or none. Recovery can look up the exact receipt without starting a move. */
function adoptArchived(host: Partial<Host>) {
    const linked = host.linkedSessions as (Omit<LinkedSessions, "adopt"> & {
        adopt?: (source: ConversationId, request: AdoptionRequest, key: string) => Promise<AdoptedChild[] | null>;
    }) | undefined;
    if (typeof linked?.adopt !== "function") return undefined;
    const call = linked.adopt.bind(linked);
    let batchVerified = false;
    const supports = async (from: number, to: number): Promise<boolean> => {
        if (batchVerified) return true;
        // Batch hosts support a read-only receipt lookup without worker selectors. The single-child API requires one.
        try {
            const receipt = await call(pocketId(to), { from: pocketId(from), replayOnly: true }, `firstmate-adopt-probe-${randomUUID()}`);
            if (receipt !== null) throw new Error("Pocket returned an unexpected receipt for a new adoption key.");
        } catch (error) {
            // Only the single-child API's missing-selector response identifies that old surface.
            // Other 400s are validation failures and must not trigger runner retirement.
            const refusal = error as { status?: unknown; message?: unknown } | null;
            if (refusal?.status === 400 && refusal.message === "Name the archived lead and give exactly one worker address or session id.") return false;
            throw error;
        }
        batchVerified = true;
        return true;
    };
    const move = async ({ from, to, adoption }: Handoff, authorize: () => boolean, refused?: (error: unknown) => void) => {
        if (adoption === undefined) throw new Error("no adoption is pending");
        if (!await supports(from, to)) throw new Error("Pi Pocket cannot verify the pending batch adoption.");
        const authorized = authorize();
        const { children, key } = adoption;
        const request = { from: pocketId(from), workers: children.map(({ session }) => ({ session: pocketId(session) })) };
        const replay = () => call(pocketId(to), { ...request, replayOnly: true }, key);
        let receipt: AdoptedChild[] | null;
        try {
            receipt = authorized ? await call(pocketId(to), request, key) : await replay();
        } catch (error) {
            // A definite Pocket refusal can clear an uncommitted intent. Keep it on an ambiguous
            // failure so the same destination can recover the receipt after a lost reply.
            const status = (error as { status?: unknown } | null)?.status;
            if (!authorized || typeof status !== "number" || status < 400 || status >= 500) throw error;
            refused?.(error);
            receipt = await replay();
        }
        if (receipt === null) return undefined;
        const addresses = new Map(receipt.map(({ session, address }) => [Number(session), address] as const));
        if (receipt.length !== children.length || addresses.size !== children.length || children.some(({ session, address }) => {
            const adopted = addresses.get(session);
            return typeof adopted !== "string" || adopted.length === 0 || (address !== undefined && adopted !== address);
        })) throw new Error("Pocket's adoption receipt named a different set of sessions or addresses.");
        return addresses;
    };
    return { supports, move };
}

/** Pocket's batch adoption refusal while the previous lead is not archived. */
const POCKET_NOT_ARCHIVED = "Archive the previous lead before adopting its workers.";

/** Hold the regular claim mutex before asking Pocket to authorize an archive handoff. */
async function moveLocalLock(home: string, prior: { pid: string; id: number }, to: number, authorize: () => Promise<boolean>): Promise<boolean> {
    const receipt = join(stateOf(home), HANDOFF_RECEIPT);
    const child = spawn(join(home, "bin", "fm-lock.sh"), ["pocket-handoff", String(prior.id), prior.pid], {
        cwd: home, env: { ...process.env, ...markerEnv(home, pocketId(to)) }, stdio: ["pipe", "pipe", "ignore"],
    });
    let ready: (value: boolean) => void;
    const waiting = new Promise<boolean>((resolve) => { ready = resolve; });
    const exited = new Promise<boolean>((resolve) => {
        child.on("error", () => { ready(false); resolve(false); });
        child.on("close", (code) => { ready(false); resolve(code === 0); });
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
        if (output.length > 64 || output.includes("\n")) return;
        output += chunk.toString();
        if (output.includes("\n")) ready(output.startsWith("ready\n"));
    });
    child.stdin.on("error", () => {});
    let committing = false;
    try {
        if (!(await waiting) || !(await authorize())) return false;
        await writeRecord(receipt, `${SERVER_PID}\t${prior.id}\t${to}\n`);
        committing = true;
        child.stdin.end("commit\n");
        return await exited;
    } finally {
        if (!child.stdin.writableEnded) child.stdin.end();
        await exited;
        if (committing) await rm(receipt, { force: true });
    }
}

/** The sidecar moves before the child records; a durable intent fences both owners until the writes agree. */
function localHandoffs(host: Partial<Host>, handoffs: SessionHandoffs, workers: Workers, web?: PocketSurface) {
    const homes = new Map<number, string>();
    const { adopt } = handoffs;
    type LocalHandoff = Handoff & { dataDir: string; recordsReady?: true };

    /**
     * The newest archived main whose supervision branch or workers this home still records, when `to` may claim it.
     * The ordinary session start can take a stale lock after a restart before any handoff ran, so the lock alone
     * does not say whose workers wait to move.
     */
    const archivedPredecessor = async (home: string, to: number, person: string | undefined) => {
        if (adopt === undefined || person === undefined || !handoffs.roots.has(to) || handoffs.archives.size === 0) return undefined;
        return (await recordedMains(home, to)).filter((main) => handoffs.archiveClaim(main, to, person))
            .sort((a, b) => handoffs.archives.get(b)! - handoffs.archives.get(a)!)[0];
    };
    const recordedMains = async (home: string, to: number) => {
        const mains = new Set((await workers.localRecords(home)).filter((worker) => worker.retired !== true && worker.archived !== true)
            .map((worker) => worker.main));
        const record = await branchRecord(home);
        if (record !== undefined) mains.add(record.main);
        mains.delete(to);
        return [...mains];
    };

    /**
     * The drop-in can miss the events that make a saved archive claim: an older drop-in was loaded when the owner
     * archived the old main, or created the conversation that now holds the lock. Then Pocket decides. Its batch
     * adoption refuses unless the owner asks, the old main is archived, the destination is an active lead, and the owner
     * started both. Firstmate only asks for the conversation that already holds the lock on this server, when it is a
     * top-level conversation with its own history (no fork or Undo copy) and no Firstmate worker or supervision session.
     */
    const refusedMissed = new Set<string>();
    // Lock holders with no other recorded main, so a busy lead does not read every worker record on each request.
    // Only a lock move records another main, and every move here follows an archive, an Undo, or a handoff commit.
    const settledMissed = new Set<string>();
    // Each of those events can change an answer still in flight, which then must not be cached.
    let missedEpoch = 0;
    const invalidateMissed = () => {
        missedEpoch += 1;
        settledMissed.clear();
    };
    const onMissedArchive = (id: number) => {
        for (const key of refusedMissed) if (key.startsWith(`${String(id)}:`)) refusedMissed.delete(key);
        invalidateMissed();
    };
    handoffs.onArchive.add(onMissedArchive);
    web?.onDispose?.(() => { handoffs.onArchive.delete(onMissedArchive); });
    // When the drop-in saw both the archive and the root, the saved claim's order rule stands.
    const missed = (from: number, to: number) => !handoffs.replacements.has(from) && !handoffs.archives.has(to) &&
        (!handoffs.archives.has(from) || !handoffs.roots.has(to));
    const missedPredecessor = async (home: string, to: number, skip?: ReadonlySet<number>) => {
        const settled = `${home}\0${String(to)}`;
        if (adopt === undefined || handoffs.archives.has(to) || settledMissed.has(settled)) return undefined;
        const epoch = missedEpoch;
        // A main that Pocket refused waits for its next archive event. The newest saved archive goes first.
        const from = (await recordedMains(home, to)).filter((main) => missed(main, to) && !skip?.has(main) && !refusedMissed.has(`${String(main)}:${String(to)}`))
            .sort((a, b) => (handoffs.archives.get(b) ?? 0) - (handoffs.archives.get(a) ?? 0) || b - a)[0];
        if (from === undefined && skip === undefined && !await localHandoffPending(home) && epoch === missedEpoch) settledMissed.add(settled);
        return from;
    };
    /** A top-level lead of its own: not a Firstmate worker or supervision session, and its history starts in it. */
    const ownLead = async (home: string, api: HookApi, context: Context): Promise<boolean> => {
        const id = api.conversationId;
        if (typeof api.entries !== "function" || await workers.worker(id) !== undefined || await branchOf(home, id) !== undefined) return false;
        // A fork reads its source's history first, and those entries keep their own conversation.
        const [first] = (await api.entries({ order: "ascending" }, 1, undefined, context)).items;
        return first !== undefined && first.conversationId === id;
    };

    /** `skip` asks Pocket about a recorded main the drop-in did not see archived, and collects the mains it refuses. */
    const transfer = (home: string, requested: number, input?: OwnerInput, skip?: Set<number>) => changeRecord(handoffLane(home), async () => {
        const lead = skip !== undefined;
        const { dataDir } = host;
        if (typeof dataDir !== "string") return;
        const prior = await localPocketLock(home);
        if (prior === undefined || (prior.pid !== SERVER_PID && alive(Number(prior.pid)))) return;
        const journal = handoffLane(home);
        let pending = await readJson<LocalHandoff>(journal);
        if (pending === undefined && await localHandoffPending(home)) throw new Error("invalid local handoff record");
        if (pending !== undefined && pending.dataDir !== dataDir) throw new Error("the saved handoff belongs to a different Pocket server");
        const held = pending === undefined && prior.id === requested && prior.pid === SERVER_PID;
        const from = pending?.from ?? (held ? await archivedPredecessor(home, requested, input?.person) ??
            (lead && input !== undefined ? await missedPredecessor(home, requested, skip) : undefined) : undefined) ?? prior.id;
        const to = pending?.to ?? requested;
        if (from === to || (prior.id !== from && prior.id !== to) || (requested !== from && requested !== to)) return;
        const savedClaim = () => adopt !== undefined && requested === to && input !== undefined && handoffs.archiveClaim(from, to, input.person);
        // Only Pocket's adoption, which checks the archive itself, can move the links on this claim.
        const missedClaim = () => adopt !== undefined && lead && requested === to && input !== undefined && prior.id === to &&
            prior.pid === SERVER_PID && missed(from, to) &&
            host.roleOf?.(input.person) === "owner" && host.requesterOf?.(pocketId(to)) === input.person;
        const archiveAuthorized = () => savedClaim() || missedClaim();
        const undo = () => handoffs.replacement(from, to);
        // An archive claim also takes a lock whose server stopped: the archive was saved, so a restart keeps it.
        if (pending === undefined && !archiveAuthorized() && (prior.pid !== SERVER_PID || undo() === undefined)) return;
        const person = pending?.person ?? undo()?.by ?? input?.person;
        if (person === undefined || host.roleOf?.(person) !== "owner") return;
        const record = pending?.recordsReady ? undefined : await branchRecord(home);
        if (record?.main === from && record.starting === true) return;
        const candidates = pending?.recordsReady ? [] : await workers.localRecords(home, from);
        let addresses: ReadonlyMap<number, string> | undefined;
        const authorize = async () => {
            if (pending === undefined) {
                if (undo() === undefined && (!archiveAuthorized() || !await adopt?.supports(from, to) || !archiveAuthorized())) return false;
                const children: Adoptable[] = candidates.filter((worker) => worker.retired !== true && worker.archived !== true)
                    .map(({ session, address }) => ({ session, address }));
                if (record?.main === from && validPocketId(record.branch)) children.push({ session: record.branch, address: record.address });
                pending = { from, to, person, dataDir, ...(undo() === undefined ? { adoption: newAdoption(children) } : {}) };
                await writeJson(journal, pending);
            }
            if (pending.recordsReady || pending.adoption === undefined) return true;
            if (adopt === undefined) throw new Error("Pi Pocket cannot verify the pending adoption");
            // Only Pocket's answer that the old main is still active waits for its archive. Another refusal can clear.
            let refused = false;
            let active = false;
            const epoch = missedEpoch;
            addresses = await adopt.move(pending, () => input?.person === person && archiveAuthorized(), (error) => {
                refused = true;
                active = (error as { status?: unknown; message?: unknown } | null)?.status === 409 &&
                    (error as { message?: unknown }).message === POCKET_NOT_ARCHIVED;
            });
            if (addresses !== undefined) return true;
            await rm(journal);
            pending = undefined;
            // A refusal counts only once its intent is gone. Until then the journal keeps this main for recovery.
            if (refused && !savedClaim()) {
                skip?.add(from);
                if (active && epoch === missedEpoch) refusedMissed.add(`${String(from)}:${String(to)}`);
            }
            return false;
        };
        const committed = prior.id === to && prior.pid === SERVER_PID ? await authorize() : await moveLocalLock(home, prior, to, authorize);
        if (!committed || pending === undefined) {
            if (pending !== undefined) throw new Error("the session lock did not verify; the pending handoff can retry");
            return;
        }
        if (!pending.recordsReady) {
            await workers.moveLocal(candidates, to, addresses);
            if (record?.main === from) await writeJson(join(stateOf(home), BRANCH_RECORD), { ...record, main: to, address: addresses?.get(record.branch) ?? record.address });
            pending.recordsReady = true;
            await writeJson(journal, pending);
            invalidateMissed();
        }
        return pending;
    });

    const report = (error: unknown, to: number) => host.notice?.("warning", `Firstmate handoff did not complete: ${(error as Error).message}`, pocketId(to));
    const replaced = async ({ from, to }: Replacement) => {
        invalidateMissed();
        // Undo keeps the original placement. Do not infer a server home from a runner's cwd string.
        const home = homes.get(from);
        if (home !== undefined && host.cwdOf?.(pocketId(to)) === home) await transfer(home, to).catch((error) => report(error, to));
    };
    handoffs.onReplace.add(replaced);
    web?.onDispose?.(() => { handoffs.onReplace.delete(replaced); });
    return {
        async beforeRequest(home: string, api: HookApi, context: Context) {
            const to = Number(api.conversationId);
            if (!handoffs.supportsUndo && adopt === undefined) return undefined;
            const prior = await localPocketLock(home);
            if (prior?.id === to && prior.pid === SERVER_PID) homes.set(to, home);
            const held = prior?.id === to && prior.pid === SERVER_PID;
            const saved = adopt !== undefined && handoffs.roots.has(to) && prior !== undefined && (handoffs.archives.has(prior.id) ||
                (held && await archivedPredecessor(home, to, host.requesterOf?.(api.conversationId))
                    .catch((error) => { report(error, to); }) !== undefined));
            // Read the history only while a recorded main still waits for a Pocket answer.
            const waiting = !saved && held && await missedPredecessor(home, to).catch((error) => { report(error, to); }) !== undefined;
            const lead = waiting && await ownLead(home, api, context).catch((error) => { report(error, to); return false; });
            const input = saved || lead ? await handoffs.ownerInput(api, context) : undefined;
            // Each refusal rules out one recorded main for this request, so a few stale ones cannot hide the archived one.
            const skip = lead && input !== undefined ? new Set<number>() : undefined;
            for (let attempt = 0; ; attempt += 1) {
                const refused = skip?.size;
                const ready = await transfer(home, to, input, skip).catch((error) => { report(error, to); });
                if (ready !== undefined || skip === undefined || skip.size === refused || attempt >= 3) {
                    return ready?.to === to ? ready.from : undefined;
                }
            }
        },
        remember(home: string, id: ConversationId) { if (handoffs.supportsUndo) homes.set(Number(id), home); },
        async successor(home: string, from: ConversationId) {
            const id = Number(from);
            const event = handoffs.replacements.get(id);
            const ready = await transfer(home, event?.to ?? id).catch((error) => { report(error, event?.to ?? id); });
            return ready?.from === id ? pocketId(ready.to) : undefined;
        },
        async finish(home: string, to: ConversationId, from: number, start: () => Promise<void>) {
            const id = Number(to);
            await changeRecord(handoffLane(home), async () => {
                const pending = await readJson<LocalHandoff>(handoffLane(home));
                if (pending?.recordsReady !== true || pending.dataDir !== host.dataDir || pending.to !== id || pending.from !== from) return;
                const lock = await localPocketLock(home);
                if (lock?.id !== id || lock.pid !== SERVER_PID) return;
                // The durable tasks and the local records must both exist before either session can proceed.
                // A restart between their commits leaves the intent for the predecessor's watcher to retry.
                await start();
                await rm(handoffLane(home));
                homes.set(id, home);
                host.notice?.("info", "This conversation now supervises the Firstmate home and its existing workers.", to);
            }).catch((error) => report(error, id));
        },
    };
}

/** The slice of Pi Pocket's `web` this drop-in uses. Older apps omit `presentEntry`. */
type PocketSurface = Partial<Pick<Web, "presentEntry" | "client" | "command" | "route" | "send" | "onDispose">>;

/**
 * Register the two stored kinds and the operational prefix. False when this Pi Pocket has no presentation API, or the
 * operational kind could not be registered: submits then stay ordinary messages so a wake is never hidden.
 */
function registerPresentations(web: PocketSurface | undefined): boolean {
    if (typeof web?.presentEntry !== "function") return false;
    try {
        web.presentEntry({ kind: START_KIND, label: PRESENTATION_LABEL });
    } catch {
        // The fresh digest keeps today's custom kind. Operational submits still try below.
    }
    try {
        web.presentEntry({ kind: OPERATIONAL_KIND, label: PRESENTATION_LABEL, userPrefix: OPERATIONAL_PREFIX });
        return true;
    } catch {
        return false;
    }
}

/** Pocket Calm is one server setting. Neither the command nor the route needs any session's filesystem. */
function registerCalm(host: Partial<Host>, web: PocketSurface | undefined): void {
    const path = typeof host.dataDir === "string" ? join(host.dataDir, "firstmate-calm.json") : undefined;
    const calmOn = async () => path === undefined || (await readJson<{ calm?: boolean }>(path))?.calm !== false;
    try {
        web?.command?.("firstmate-calm", {
            description: "Toggle Calm for all Firstmate sessions on this Pi Pocket server.",
            scope: "global",
            handler: async (_args, { signal }) => {
                if (path !== undefined) {
                    return changeRecord(path, async () => {
                        const next = !(await calmOn());
                        signal?.throwIfAborted();
                        try {
                            await writeJson(path, { calm: next });
                        } catch {
                            return { type: "toast", level: "warning", message: "Calm is unchanged: the preference could not be saved" };
                        }
                        web.send?.("calm", { calm: next });

                        return { type: "toast", level: "info", message: next ? "Calm on" : "Calm off" };
                    });
                }
                return { type: "toast", level: "warning", message: "Calm is unchanged: Pi Pocket did not provide a data directory" };
            },
        });
    } catch {
        // Older apps may omit commands; the route can still give the presentation default.
    }
    const read = async () => ({ calm: await calmOn() });
    if (typeof web?.route !== "function") return;
    try {
        web.route("GET", "calm", read, { access: "view" });
    } catch {
        try {
            web.route("GET", "calm", read);
        } catch {
            // The command still toggles the file. A reloaded tab keeps the app's own presentation default.
        }
    }
}

/** The browser module applies the server preference. A missing file must not keep the drop-in from loading. */
function registerClient(web: PocketSurface | undefined): void {
    if (typeof web?.client !== "function") return;
    try {
        web.client("firstmate.js", { access: "view" });
    } catch {
        try {
            web.client("firstmate.js");
        } catch {
            // Wakes still deliver. Presentation stays the app's default until the file is installed beside the drop-in.
        }
    }
}

export default function createFirstmate(host: Partial<Host> = {}, web?: PocketSurface) {
    const presented = registerPresentations(web);
    registerCalm(host, web);
    registerClient(web);
    const handoffs = observeHandoffs(host, web);
    const supervision = createSupervision(host);
    const workers = createWorkers(host, web, handoffs);
    const runner = registerRunnerPreview(host, presented, supervision, workers, handoffs, web);
    const local = localHandoffs(host, handoffs, workers, web);
    const startSuccessor = (api: RunnerCommit, from: number, home: string, context: Context): Promise<void> =>
        local.finish(home, api.conversationId, from, async () => {
            await ensureWatch(api, watch, home, context, from);
            await ensureBridge(api, workers, home, context);
        });
    const watch = createWatchTask(host, supervision, presented, handoffs, async (runtime, home, context) => {
        // The old watcher can re-arm the Undo fork even while its returned message is still a draft.
        const successor = await local.successor(home, runtime.conversationId);
        if (successor !== undefined) await startSuccessor({ conversationId: successor, commit: runtime.commit.bind(runtime) },
            Number(runtime.conversationId), home, context);
    });
    registerWorkerEvents(host, web, workers);
    const lastHomeNotice = new Map<ConversationId, string>();
    const runnerBranchTools = new Set(["read", RUNNER_TOOL, REPORT_TOOL, ...CONTEXT_TOOLS]);

    const runnerTool = defineTool({
        name: RUNNER_TOOL,
        description: "Check the bound Firstmate runner monitor, handle its wake batch, or manage a local Pocket worker. Drain before handling a wake and ack only the exact receipt afterward. Inbox acknowledgement is separate. For worker: provide operation, task, and args as the script arguments after the task ID.",
        parameters: Type.Object({
            action: Type.Union([Type.Literal("status"), Type.Literal("repair"), Type.Literal("read"), Type.Literal("drain"), Type.Literal("ack"),
                Type.Literal("inbox-read"), Type.Literal("inbox-reply"), Type.Literal("inbox-ack"), Type.Literal("worker"), Type.Literal("return-check")]),
            operation: Type.Optional(Type.Union([Type.Literal("spawn"), Type.Literal("send"), Type.Literal("control"), Type.Literal("teardown")])),
            task: Type.Optional(Type.String({ maxLength: 128 })),
            args: Type.Optional(Type.Array(Type.String({ maxLength: 8192 }), { maxItems: 48 })),
            receipt: Type.Optional(Type.String({ pattern: "^[0-9a-f-]{36}$" })),
            path: Type.Optional(Type.String({ maxLength: 140, description: "For read: state/<task>.status on this runner" })),
            note: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" })),
            text: Type.Optional(Type.String({ maxLength: 8192 })),
        }, { additionalProperties: false }),
        execute: async ({ action, receipt, path, note, text, operation, task, args: workerArgs }, api, context) => {
            const id = api.conversationId;
            try {
                const actor = await runner?.branchActor(id);
                if (runner !== undefined && actor !== undefined) {
                    if (action === "worker" && operation !== undefined && validTask(task) && workerArgs !== undefined) {
                        return runner.branchWorkerCommand(api, actor, operation, task, workerArgs, context);
                    }
                    const turn = actor.branch?.turn;
                    if (turn === undefined || !["drain", "ack"].includes(action) || (receipt !== undefined && receipt !== turn.token)
                        || (action === "ack" && (receipt !== turn.token || !turn.reported))) {
                        return say("Runner supervision may drain only its granted batch. Record its outcome before acknowledging the exact receipt.", true);
                    }
                    const ran = await runner.command(actor.main, actor.claim, api, `branch-${action}`, [turn.token], context);
                    return ran.kind === "ran" && runner.resultOk(ran) ? say(ran.stdout) : say("Runner supervision could not complete this action. The work remains pending.", true);
                }
                const claim = await runner?.lookup(id);
                if (runner === undefined || claim === undefined) return say("Runner operation refused: no bound Firstmate runner home.", true);
                if (action === "return-check") {
                    const returned = await runner.returnPosture(api, claim, "check", context);
                    return say(returned.text, !returned.clear);
                }
                if (action === "worker") {
                    if (operation === undefined || !validTask(task) || workerArgs === undefined) return say("Runner lifecycle operations need operation, task, and args.", true);
                    return runner.workerCommand(api, claim, operation, task, workerArgs, context);
                }
                if (action === "repair" || action === "status") {
                    const status = await runner.observe(id, claim, api, "verify", [], context);
                    if (status.kind !== "ready") return say(`Runner monitor not available: ${status.kind === "paused" ? status.detail : status.kind === "changed" ? "ownership changed" : "runner offline"}`, true);
                    if (action === "repair") {
                        await runner.ensure(api, claim, context);
                        return say("Runner monitor task is present. The next bounded check will confirm health.");
                    }
                    return say(runnerHealthText(runner.health.get(Number(id))));
                }
                const args = action === "read" && path !== undefined ? [path]
                    : action === "drain" ? receipt === undefined ? [] : [receipt]
                    : action === "ack" && receipt !== undefined ? [receipt]
                    : action.startsWith("inbox-") && receipt !== undefined && note !== undefined ?
                        action !== "inbox-reply" ? [receipt, note] : text === undefined ? undefined : [receipt, note, text] : undefined;
                if (args === undefined) return say("Runner operation refused: missing required fields.", true);
                const result = await runner.command(id, claim, api, action, args, context);
                if (result.kind !== "ran") return say(`Runner operation refused: ${result.kind === "paused" ? result.detail : "runner not available"}`, true);
                if (result.code !== 0) return say(`Runner operation refused: ${result.stderr.trim().slice(0, 1000) || "no completed result"}`, true);
                if (/^(changed|incomplete|busy|invalid-home|unavailable)\n$/.test(result.stdout)) return say(`Runner operation refused: ${result.stdout.trim()}.`, true);
                return say(result.stdout);
            } catch {
                return say("Runner operation not available. If an operation was interrupted, check its receipt before retrying.", true);
            }
        },
    });

    const marked = createBashTool({
        prepare: (execution, api) => {
            Object.assign(execution.env, markerEnv(execution.cwd, api.conversationId));
        },
    });
    // The branch's bash: main's marker and the branch actor, read-only inside its shell so an accidental reassignment
    // fails instead of acting as main (the Pi branch's guard, bin/fm-lease-lib.sh owns the threat model).
    const branchBash = (main: ConversationId) =>
        createBashTool({
            prepare: (execution) => {
                Object.assign(execution.env, branchEnv(execution.cwd, main));
                execution.command = `readonly FM_SUPERVISION_ACTOR FM_LEASE_HOLDER_PID\n(\n${execution.command}\n)`;
            },
        });

    const posture = defineTool({
        name: POSTURE_TOOL,
        description:
            "Enter or refresh /afk (away) or /quiet in the main Firstmate Pocket conversation, without a terminal daemon. Records the exact away words and returns the announcement and read-back. Only real human input ends away mode; /quiet off ends quiet mode through the return procedure.",
        parameters: Type.Object({
            mode: Type.Union([Type.Literal("away"), Type.Literal("quiet")]),
            words: Type.Optional(Type.String({ description: "The human's complete away words, verbatim; never infer or parse a mandate" })),
            expectedReturn: Type.Optional(Type.String({ description: "Expected return in UTC ISO 8601, when the human supplied one" })),
            spend: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum ordinary tasks, only when the human supplied a cap" })),
        }),
        replay: "safe",
        execute: async (args, api, context) => {
            const checked = await checkHome(api, context);
            const refused = "posture unchanged: only the main Firstmate conversation that owns the fleet lock enters a posture";
            const entryArgs = ["enter"];
            if (args.words !== undefined) entryArgs.push("--words", args.words);
            if (args.expectedReturn !== undefined) entryArgs.push("--expected-return", args.expectedReturn);
            if (args.spend !== undefined) entryArgs.push("--spend", String(args.spend));
            if (checked.kind === "preview" && runner !== undefined && await runner.canUseTool(api.conversationId)) {
                const claim = await runner.lookup(api.conversationId);
                if (claim !== undefined) return runner.enterPosture(api, claim, [args.mode, ...entryArgs.slice(1)], context);
            }
            if (checked.kind !== "local") return say(homeNotice(checked) ?? refused, true);
            const { home } = checked;
            if ((await branchOf(home, api.conversationId)) !== undefined || (await ownership(home, api.conversationId)) !== "owned") {
                return say(refused, true);
            }
            const state = stateOf(home);
            if (await isFile(join(state, ".afk-return-catchup"))) return say("posture unchanged: run bin/fm-afk-return.sh check and finish return catch-up before entering again", true);
            if (args.mode === "quiet" && (await postureMode(home)) === "away") return say("posture unchanged: finish the /afk return before entering quiet mode", true);
            // The record owner is the only writer of .afk-contract. The flag keeps the same mode/epoch layout as the
            // daemon's flag, but no launcher or daemon is involved in Pocket's supervision-session posture.
            const entered = await api.memo<{ code: number | null; stdout: string; stderr: string }>("x.firstmate.posture-enter", context) ??
                await api.memo("x.firstmate.posture-enter", await script(home, "fm-afk-contract.sh", entryArgs, { ...markerEnv(home, api.conversationId), FM_AFK_MODE: args.mode }), context);
            if (entered.code !== 0) return say(`posture unchanged: ${entered.stderr.trim() || entered.stdout.trim()}`, true);
            const epoch = await script(home, "fm-afk-contract.sh", ["field", "entered_epoch"]);
            if (epoch.code !== 0 || !/^[0-9]+$/.test(epoch.stdout.trim())) return say("the posture record stands, but its entry time could not be read; inspect bin/fm-afk-contract.sh readback", true);
            const flag = join(state, ".afk");
            const staged = `${flag}.${randomUUID()}.tmp`;
            try {
                await writeFile(staged, `${args.mode}\n${epoch.stdout.trim()}\n`, { mode: 0o600 });
                await rename(staged, flag);
            } finally {
                await rm(staged, { force: true });
            }
            // Cancels an outcome request prepared just before entry. It never acknowledges the stored outcomes.
            if (args.mode === "away") await rm(join(state, BRANCH_PROCESSING), { force: true });

            return say(`${entered.stdout.trim()}\nThe existing supervision session continues; no terminal daemon was started.`);
        },
    });

    const report = defineTool({
        name: REPORT_TOOL,
        description:
            "Record the outcome of one handled fleet event in the durable outcome store; the main Firstmate session is asked to process each captain outcome. Only the Firstmate supervision session reports, and only on the tasks of the wake it is handling.",
        parameters: Type.Object({
            task: Type.String({ description: "The task id the event belongs to (or 'fleet' for fleet-wide events)" }),
            verdict: Type.Union([Type.Literal("routine"), Type.Literal("captain")], {
                description: 'Use captain or routine exactly as the "Verdict: routine or captain" section of your system prompt decides; that section is the one owner of the rule.',
            }),
            summary: Type.String({ description: "One or two sentences in captain outcome language; include the full https:// PR URL when a PR is involved" }),
            wake: Type.Optional(Type.String({ description: "The wake reason line this outcome answers" })),
            silent: Type.Optional(
                Type.Boolean({ description: "True only for an eligible routine no-change outcome; captain outcomes are never silent, and actions, state changes, or new results stay rendered" }),
            ),
        }),
        execute: async (args, api, context) => {
            const actor = await runner?.branchActor(api.conversationId);
            if (runner !== undefined && actor !== undefined) {
                const task = args.task.trim();
                const summary = args.summary.trim();
                const turn = actor.branch?.turn;
                if (turn === undefined || (!turn.unscoped && !turn.tasks.includes(task))) return say("Report refused: only report on the current runner wake's tasks.", true);
                if (!validTask(task) || summary === "" || summary.length > 8192 || (args.silent === true && args.verdict !== "routine")) return say("Report refused: invalid task, summary, or verdict.", true);
                const ran = await runner.command(actor.main, actor.claim, api, "branch-record", [turn.token, args.verdict, `${task}\t${summary.replace(/[\t\r\n]/g, " ")}`], context);
                if (!(ran.kind === "ran" && runner.resultOk(ran) && /^[1-9][0-9]*$/.test(ran.stdout.trim()))) return say("Report refused: the runner outcome store did not confirm the result.", true);
                await runner.changeBranch(actor.main, actor.claim, (old) => old?.turn?.token === turn.token ? { ...old, turn: { ...old.turn, reported: true } } : old);
                return say(`Recorded runner outcome ${ran.stdout.trim()}. Acknowledge the runner batch after all handling is complete.`);
            }
            const checked = await checkHome(api, context);
            const refused = "report refused: only the Firstmate supervision session records outcomes";
            if (checked.kind !== "local") return say(homeNotice(checked) ?? refused, true);
            const { home } = checked;
            if ((await branchOf(home, api.conversationId)) === undefined) {
                return say(refused, true);
            }
            const task = args.task.trim();
            const summary = args.summary.trim();
            if (task === "" || summary === "") return say("invalid report: task, verdict (routine|captain), and summary are required", true);
            if (args.silent === true && args.verdict !== "routine") return say("invalid report: --silent true requires the routine verdict", true);
            const turnPath = join(stateOf(home), BRANCH_TURN);
            return changeRecord(turnPath, async () => {
                const current = await readJson<BranchTurn>(turnPath);
                if (current?.branch !== Number(api.conversationId)) return say("report refused: no wake is being handled in this session right now", true);
                if (!current.unscoped && !current.tasks.includes(task)) {
                    return say(
                        `report refused: the wake being handled (row ${current.rows.join(", ")}) names ${[...current.tasks].sort().join(", ")}, not ${task}; report only that task, never fleet or a task from memory`,
                        true,
                    );
                }
                const appendArgs = ["append", "--task", task, "--verdict", args.verdict, "--summary", summary, "--silent", String(args.silent === true)];
                const wake = args.wake?.trim() ?? "";
                if (wake !== "") appendArgs.push("--wake", wake);
                const appended = await script(home, "fm-branch-outcome.sh", appendArgs);
                const seq = Number(appended.stdout.trim());
                if (appended.code !== 0 || !Number.isSafeInteger(seq) || seq < 1) {
                    return say(`outcome store append failed: ${appended.stderr.trim() || `exit ${String(appended.code)}`}`, true);
                }
                await writeJson(turnPath, { ...current, reports: [...current.reports, seq] });

                return say(`recorded seq ${String(seq)} [${args.verdict}]; ${args.verdict === "captain" ? "the main Firstmate session is asked to process it" : "it stays in the outcome store"}`);
            });
        },
    });

    const outcomesTool = defineTool({
        name: OUTCOMES_TOOL,
        description:
            "Read the durable outcome store of the supervision branch: what fleet events it handled, each verdict, and each summary. Use when the captain asks what happened in the fleet.",
        parameters: Type.Object({
            recent: Type.Optional(Type.Number({ description: "How many most-recent outcomes to read (default 20)" })),
        }),
        replay: "safe",
        execute: async (args, api, context) => {
            const recent = typeof args.recent === "number" && args.recent >= 1 ? String(Math.floor(args.recent)) : "20";
            const claim = await runner?.lookup(api.conversationId);
            if (runner !== undefined && claim !== undefined) {
                const listed = await runner.command(api.conversationId, claim, api, "branch-list", [recent], context);
                return listed.kind === "ran" && runner.resultOk(listed) ? say(listed.stdout.trim() || "(no branch outcomes recorded)") : say("Could not read the runner outcome store.", true);
            }
            const checked = await checkHome(api, context);
            if (checked.kind !== "local") return say(homeNotice(checked) ?? "could not read the outcome store: this session does not work in a Firstmate home", true);
            const { home } = checked;
            const listed = await script(home, "fm-branch-outcome.sh", ["list", "--recent", recent]);
            if (listed.code !== 0) return say(`could not read the outcome store: ${listed.stderr.trim() || `exit ${String(listed.code)}`}`, true);

            return say(listed.stdout.trim() === "" ? "(no branch outcomes recorded)" : listed.stdout);
        },
    });

    const processed = defineTool({
        name: PROCESSED_TOOL,
        description:
            "Acknowledge that every captain-facing supervision outcome up to a sequence number has been processed by this conversation. Call it exactly once after handling a supervision processing request, with through set to the highest sequence that request listed; an outcome that is not acknowledged is presented again.",
        parameters: Type.Object({
            through: Type.Number({ description: "The highest outcome sequence number this conversation has processed" }),
        }),
        execute: async (args, api, context) => {
            const through = Number.isSafeInteger(args.through) && args.through >= 1 ? args.through : undefined;
            if (through === undefined) return say("acknowledgement refused: through must be a positive outcome sequence number", true);
            const claim = await runner?.lookup(api.conversationId);
            if (runner !== undefined && claim !== undefined) {
                const branch = (await runner.load()).sessions[Number(api.conversationId)]?.branch;
                if (branch?.processing?.through !== through) return say("Acknowledgement refused: this sequence was not presented in the current request.", true);
                const marked = await runner.command(api.conversationId, claim, api, "branch-processed", [String(through)], context);
                if (!runner.resultOk(marked)) return say("Acknowledgement refused: the runner did not confirm outcome processing.", true);
                await runner.changeBranch(api.conversationId, claim, (old) => old !== undefined && old.processing?.through === through ? { ...old, processing: undefined } : old);
                return say(`Processed runner outcomes through seq ${through}.`);
            }
            const checked = await checkHome(api, context);
            if (checked.kind !== "local") return say(homeNotice(checked) ?? "acknowledgement refused: this session does not own the fleet lock", true);
            const { home } = checked;
            if ((await ownership(home, api.conversationId)) !== "owned") {
                return say("acknowledgement refused: this session does not own the fleet lock", true);
            }
            if ((await postureMode(home)) === "away") return say("acknowledgement refused: captain outcomes wait for the human return while away", true);
            const active = await readJson<Processing>(join(stateOf(home), BRANCH_PROCESSING));
            if (active?.main !== Number(api.conversationId) || through > active.through) {
                return say(`acknowledgement refused: seq ${String(through)} was not listed in the active processing request`, true);
            }
            const marked = await script(home, "fm-branch-outcome.sh", ["mark-processed", "--through", String(through)]);
            if (marked.code !== 0) return say(`acknowledgement refused: ${marked.stderr.trim() || `exit ${String(marked.code)}`}`, true);
            // The next batch, if any, follows as its own processing request.
            const next = await supervision.present(home, api.conversationId);
            if (next !== undefined) {
                const conversation = await api.conversation(api.conversationId, context);
                await conversation?.submit(
                    { type: "input", content: next.text, whenBusy: "followUp", requestId: next.requestId, ...mainEntry(presented, "branch-outcome") },
                    context,
                );
            }

            return say(`processed through seq ${String(through)}; ${next === undefined ? "no captain outcome remains unprocessed" : "newer captain outcomes remain unprocessed and follow as the next processing request"}`);
        },
    });

    const repair = defineTool({
        name: REPAIR_TOOL,
        description:
            "Start the first Firstmate watcher cycle, or repair one only after a notification says the cycle is missing, failed, or unhealthy. Do not call after ordinary work or ordinary notifications; the Firstmate Pi Pocket drop-in re-arms automatically. Never run bin/fm-watch-arm.sh through bash.",
        parameters: Type.Object({}),
        replay: "safe",
        execute: async (_args, api, context) => {
            const say = (text: string) => ({ output: [{ type: "text" as const, text }] });
            const checked = await checkHome(api, context);
            if (checked.kind !== "local") return say(homeNotice(checked) ?? "watcher: not armed - this session does not work in a Firstmate home");
            const { home } = checked;
            const owner = await ownership(home, api.conversationId);
            if (owner === "other") return say("watcher: read-only - the session lock is held by another firstmate session");
            if (owner === "missing") {
                return say(`watcher: not armed - no live session holds the lock; run bin/fm-session-start.sh to reclaim it, then call ${REPAIR_TOOL} to re-arm`);
            }
            if (!(await ensureWatch(api, watch, home, context))) {
                return say(`watcher: unchanged - the Firstmate Pi Pocket drop-in already runs this conversation's watcher task; no manual re-arm needed; call ${REPAIR_TOOL} again only after a later notification says the cycle is missing, failed, or unhealthy`);
            }

            return say(`watcher: started the Firstmate Pi Pocket watcher task; future ordinary re-arms are automatic; call ${REPAIR_TOOL} again only after a later notification says the cycle is missing, failed, or unhealthy`);
        },
    });

    /**
     * The first request of a fresh main conversation in a Firstmate home, the one before any answer: run the session
     * start as this conversation and give the model its whole digest, as Firstmate's Pi extension does at session
     * open, instead of asking the model to run it through bash, whose output cap keeps only the digest's tail. The
     * digest is placed as an entry right after the opening input, so every later request sees it where this one
     * did, and the session start that bound the lock here also starts the watcher. A recovered request, whose view
     * predates the placed entry, finds that entry in the commit and places nothing twice.
     */
    const firstStart = async (home: string, messages: readonly { role: string }[], api: HookApi, context: Context) => {
        if (messages.some((message) => message.role === "assistant")) return undefined;
        if (messages.some((message) => userText(message as never).startsWith(`${OPERATIONAL_PREFIX}session-start:`))) return undefined;
        if ((await branchOf(home, api.conversationId)) !== undefined) return undefined;
        const runtime = api as HookApi & Partial<Pick<TaskRuntime<unknown, { phase: string }, unknown, object>, "commit" | "now">>;
        if (typeof runtime.commit !== "function") return undefined;
        const key = "x.firstmate.first-start";
        const digest = (await api.memo<string>(key, context)) ?? (await api.memo<string>(key, await sessionStart(home, api.conversationId, "startup"), context));
        const message = { role: "user" as const, content: [{ type: "text" as const, text: digest }], timestamp: runtime.now?.() ?? Date.now() };
        await runtime.commit(async (tx) => {
            const recent = await tx.scanEntries({ conversationId: api.conversationId }, 50);
            if (!recent.items.some((entry) => entry.kind === START_KIND)) {
                await tx.appendEntry(api.conversationId, { kind: START_KIND, model: [message], data: { summary: "session-start" } });
            }
            return undefined;
        }, context);
        if ((await ownership(home, api.conversationId)) === "owned") {
            local.remember(home, api.conversationId);
            await ensureWatch(runtime as never, watch, home, context);
            await ensureBridge(runtime as never, workers, home, context);
        }

        return { messages: [...messages, message] as never };
    };

    /**
     * Use this run's committed inputs, not the newest historical human message. In particular, a linked-session
     * report is a user-role input but is not a return. The cursor also prevents a tool round from returning on the
     * same human input that just entered a posture, including a natural-language /afk request.
     */
    const postureRequest = async (home: string, messages: Parameters<GenerationHooks["beforeRequest"]>[0]["messages"], api: HookApi, context: Context) => {
        if ((await branchOf(home, api.conversationId)) !== undefined || (await ownership(home, api.conversationId)) !== "owned") return undefined;
        const mode = await postureMode(home);
        const live = await api.snapshot(LiveDoc, api.conversationId, context);
        const first = live?.run?.first;
        const cursorPath = join(stateOf(home), POSTURE_INPUT);
        const cursor = await readJson<MirrorCursor>(cursorPath);
        const after = cursor?.main === Number(api.conversationId) ? cursor.entry : 0;
        let newest = after;
        let humanReturn = false;
        if (first !== undefined) {
            let page = await api.entries({ minEntryId: first }, 200, undefined, context);
            for (;;) {
                for (const entry of page.items) {
                    if (Number(entry.id) <= after || entry.kind === START_KIND || (entry.data as { summary?: string } | undefined)?.summary === "away-return") continue;
                    for (const message of entry.model ?? []) {
                        if (message.role !== "user") continue;
                        newest = Math.max(newest, Number(entry.id));
                        const text = userText(message);
                        if (automaticInput(text)) continue;
                        const body = inputBody(text);
                        if (mode === "away" && !/^\/afk(?:\s|$)/.test(body)) humanReturn = true;
                        if (mode === "quiet" && /^\/quiet\s+off\s*$/.test(body)) humanReturn = true;
                    }
                }
                if (page.next === undefined) break;
                page = await api.entries({ minEntryId: first }, 200, page.next, context);
            }
        }
        // Intent precedes the side effect: a crash after archive but before memoizing its output still re-renders
        // this same return, through the return owner's durable catch-up record rather than treating it as attended.
        const key = "x.firstmate.human-return";
        const returning = await api.memo<boolean>(key, context) ?? await api.memo(key, humanReturn, context);
        let returned: { text: string } | undefined;
        if (returning) {
            returned = await api.memo<{ text: string }>(`${key}.brief`, context);
            if (returned === undefined) {
                const ran = await script(home, "fm-afk-return.sh", [], markerEnv(home, api.conversationId));
                const body = `FIRSTMATE RETURN BRIEF\nThe human has returned. The return procedure ran before their message. Relay every section below in its emitted order, in captain outcome language. ${ran.code === 0 ? "Return catch-up is clear; then answer their message." : "Return catch-up is not clear: handle the listed blockers and run bin/fm-afk-return.sh check before ordinary fleet work."}\n\n${ran.stdout}\n${ran.stderr}`;
                const brief = await encode(home, "away-supervisor", body);
                const pending = await supervision.present(home, api.conversationId);
                returned = await api.memo(`${key}.brief`, { text: pending === undefined ? brief : `${brief}\n\n${pending.text}` }, context);
            }
            // Persist the brief exactly once as model context, as well as supplying it to this prepared request.
            const runtime = api as HookApi & Pick<WatchRuntime, "commit">;
            await runtime.commit(async (tx) => {
                const page = await tx.scanEntries({ conversationId: api.conversationId, ...(first === undefined ? {} : { minEntryId: first }) }, 200);
                if (!page.items.some((entry) => (entry.data as { returnInput?: number } | undefined)?.returnInput === newest)) {
                    await tx.appendEntry(api.conversationId, {
                        kind: presented ? OPERATIONAL_KIND : "pi.user",
                        data: { summary: "away-return", returnInput: newest },
                        model: [{ role: "user", content: [{ type: "text", text: returned!.text }], timestamp: Date.now() }],
                    });
                }
                return undefined;
            }, context);
        }
        if (newest > after) await writeJson(cursorPath, { main: Number(api.conversationId), entry: newest } satisfies MirrorCursor);
        if (returned !== undefined) {
            if (messages.some((message) => userText(message) === returned.text)) return undefined;

            return { messages: [...messages, { role: "user" as const, content: [{ type: "text" as const, text: returned.text }], timestamp: Date.now() }] };
        }
        if (mode === undefined) return undefined;
        const parkedMessages = messages.map((message) => {
            if (message.role !== "user") return message;
            const text = userText(message);
            if (/^\[via linked session(?:\s|\])/.test(inputBody(text))) {
                return { ...message, content: [{ type: "text" as const, text: "[via linked session] AUTOMATIC LINKED-SESSION REPORT: this is not human input. The durable supervision outcome store owns captain outcomes; do not relay this automatic report or end the posture." }] };
            }
            if (mode === "away" && text.startsWith(`${OPERATIONAL_PREFIX}branch-outcome:`)) {
                return { ...message, content: [{ type: "text" as const, text: "AUTOMATIC INPUT WHILE AWAY: captain outcomes remain stored for the human return. Do not acknowledge or present them now." }] };
            }
            return message;
        });

        const instruction = {
            role: "system" as const,
            content: "",
            timestamp: Date.now(),
            sections: {
                firstmate_posture: mode === "quiet" ?
                    "QUIET POSTURE: the quiet record still stands. Ordinary human chat does not end it; only a real human /quiet off does. Automatic linked-session reports, FIRSTMATE_OP inputs, scheduled inputs, and background-task notifications never exit it. Keep routine wakes in the existing supervision session and surface captain outcomes through the normal durable-outcome processing request, never by relaying an automatic linked-session report. Quiet mode grants no away authority. Never run bin/fm-afk-launch.sh or launch a terminal daemon." :
                    "AUTOMATIC INPUT WHILE AWAY: the away record still stands. A [via linked session ...] report, a FIRSTMATE_OP input, a [scheduled] input, or a [background] notification is not a human return. Do not run the return procedure or present a linked-session report as a captain outcome. Main remains parked: leave captain outcomes in the durable outcome store for the return brief. Handle a declined supervision wake or a watcher failure under the existing away authority contract; those safety fallbacks still require action. Load the afk and away-quiet-supervision skills. Do not launch a terminal daemon or run bin/fm-afk-launch.sh under Pi Pocket.",
            },
        };
        const system = parkedMessages.findIndex((message) => message.role === "system");

        return { messages: system < 0 ? [instruction, ...parkedMessages] : parkedMessages.map((message, index) =>
            index === system && message.role === "system" ? { ...message, sections: { ...message.sections, ...instruction.sections } } : message,
        ) };
    };

    return defineExtension({
        name: "firstmate",
        tools: [repair, report, outcomesTool, processed, posture, runnerTool],
        tasks: [watch, workers.bridge, ...(runner === undefined ? [] : [runner.monitor])],
        sections: [
            section("firstmate", async (input, context) => {
                const checked = await checkHome(input, context);
                const assigned = await workers.worker(input.conversationId);
                if (assigned !== undefined && (assigned.runnerGeneration !== undefined || checked.placement === "server")) return workerPrompt(assigned);
                if (checked.kind !== "local") return undefined;
                const { home } = checked;
                if ((await branchOf(home, input.conversationId)) !== undefined) return branchPrompt(home);

                return `The Firstmate Pi Pocket drop-in is active in this session. It marks every bash call with this session's Pi Pocket identity, runs the Firstmate watcher as a durable background task once this session holds the home's session lock, delivers each watcher wake as a follow-up input, and runs the session start itself, giving this session its digest, on the first request, after a server restart, and after a compaction. ${SHELL_MODEL} Repair a missing or failed watcher only with the ${REPAIR_TOOL} tool. The linked session "${BRANCH_TITLE}" is this home's supervision branch: it handles eligible wakes, and its captain outcomes reach this session as processing requests to acknowledge with ${PROCESSED_TOOL}. Away and quiet modes reuse that session through ${POSTURE_TOOL}; load their skills and never run bin/fm-afk-launch.sh under Pi Pocket.`;
            }),
        ],
        wraps: [
            // Codemode builds its sandbox and ALL_TOOLS from api.agent(), not from the rendered section.
            wrapTool({ name: "codemode" } as ToolRegistration, (codemode) => ({
                ...codemode,
                execute: async (args, api, context) => {
                    const assigned = await workers.worker(api.conversationId);
                    const runnerAllowed = await runner?.canUseTool(api.conversationId);
                    return codemode.execute(args, {
                        ...api,
                        agent: async (context) => {
                            const agent = await api.agent(context);
                            return { ...agent, callable: agent.callable.filter((tool) => (tool.name !== RUNNER_TOOL || runnerAllowed) &&
                                (assigned === undefined || workerBlock(assigned, tool.name) === undefined)) };
                        },
                    }, context);
                },
            })),
            // Codemode renders callable tools separately from the model's tool declarations.
            wrapSection("codemode", (inner) => ({
                ...inner,
                render: async (input, context) => {
                    if ((await runner?.branchOfRunner(input.conversationId).catch(() => undefined)) !== undefined) return undefined;
                    const assigned = await workers.worker(input.conversationId);
                    const runnerAllowed = await runner?.canUseTool(input.conversationId);
                    const agent = { ...input.agent, callable: input.agent.callable.filter((tool) => (tool.name !== RUNNER_TOOL || runnerAllowed) &&
                        (assigned === undefined || workerBlock(assigned, tool.name) === undefined)) };

                    return inner.render({ ...input, agent }, context);
                },
            })),
            // The supervision session's prompt is bin/fm-branch-prompt.sh alone: the home's AGENTS.md is main's
            // supervisor contract, and its skills list is main's, so neither is rendered there.
            ...["project_context", "skills"].map((key) =>
                wrapSection(key, (inner) => ({
                    ...inner,
                    render: async (input, context) => {
                        const checked = await checkHome(input, context);
                        if ((await runner?.branchOfRunner(input.conversationId).catch(() => undefined)) !== undefined ||
                            (checked.kind === "local" && (await branchOf(checked.home, input.conversationId)) !== undefined)) return undefined;
                        return inner.render(input, context);
                    },
                })),
            ),
            // In a Firstmate home every bash call carries the marker; the call that binds the home's lock to this
            // session (its session start) also starts the watcher. A watcher that later ends stays ended until the
            // repair tool, so a failing one cannot restart itself on every call. Every other session gets Pi Pocket's
            // own bash.
            wrapTool(createBashTool(), (bash) => ({
                ...bash,
                execute: async (args, api, context) => {
                    const checked = await checkHome(api, context);
                    if (checked.kind !== "local" || await runner?.isBound(api.conversationId)) return bash.execute(args, api, context);
                    const { home } = checked;
                    const main = await branchOf(home, api.conversationId);
                    if (main !== undefined) return branchBash(main).execute(args, api, context);
                    const before = await ownership(home, api.conversationId);
                    const result = await marked.execute(args, api, context);
                    if ((await ownership(home, api.conversationId)) === "owned") {
                        local.remember(home, api.conversationId);
                        if (before !== "owned") await ensureWatch(api, watch, home, context);
                        await ensureBridge(api, workers, home, context);
                    }

                    return result;
                },
            })),
        ],
        hooks: [
            hook(ToolTask, {
                beforeTool: async (call, api, context) => {
                    const managedBranch = await runner?.branchOfRunner(api.conversationId).catch(() => undefined);
                    if (managedBranch !== undefined) {
                        if (!(await runner?.branchActor(api.conversationId).catch(() => undefined))) return { block: "The runner supervision role is not active." };
                        if (runnerBranchTools.has(call.name)) return undefined;
                        return { block: `The runner supervision role does not allow ${call.name}.` };
                    }
                    if (call.name === RUNNER_TOOL) {
                        return await runner?.canUseTool(api.conversationId) ? undefined :
                            { block: "Runner tool denied: only the bound Firstmate runner owner can use it." };
                    }
                    const checked = await checkHome(api as HookApi & EnvSource, context);
                    if (checked.kind === "local" && await runner?.isBound(api.conversationId)) {
                        return SUPERVISOR_TOOLS.has(call.name) ? { block: RUNNER_NO_SUPERVISION } : undefined;
                    }
                    const assigned = await workers.worker(api.conversationId);
                    if (assigned?.runnerGeneration !== undefined) {
                        const source = await runner?.lookup(assigned.main as unknown as ConversationId).catch(() => undefined);
                        const probe = withAbortSignal(AbortSignal.timeout(HOME_PROBE_MS), context);
                        const env = await executionEnv(api as HookApi & EnvSource, probe).catch(() => undefined);
                        const why = assigned.archived === true ? "archived" : source?.generation !== assigned.runnerGeneration ? "claim" :
                            host.requesterOf?.(api.conversationId) !== source.person || host.roleOf?.(source.person) !== "owner" ? "requester" : env === undefined ? "environment" :
                            env.id === SERVER_FILES ? "server" : env.cwd !== assigned.cwd ? "worktree" : undefined;
                        if (why !== undefined) return { block: `The runner worker role cannot verify its runner and worktree (${why}).` };
                        const block = workerBlock(assigned, call.name);
                        return block === undefined ? undefined : { block };
                    }
                    if (assigned !== undefined && checked.placement === "server") {
                        const block = workerBlock(assigned, call.name);
                        return block === undefined ? undefined : { block };
                    }
                    if (checked.kind !== "local") {
                        if ((call.name === OUTCOMES_TOOL || call.name === PROCESSED_TOOL || call.name === POSTURE_TOOL) && await runner?.canUseTool(api.conversationId)) return undefined;
                        const block = SUPERVISOR_TOOLS.has(call.name) ? homeNotice(checked) : undefined;
                        return block === undefined ? undefined : { block };
                    }
                    const { home } = checked;
                    const branch = (await branchOf(home, api.conversationId)) !== undefined;
                    if (branch && !BRANCH_TOOLS.has(call.name)) {
                        return { block: `[supervision-branch] the Firstmate supervision session uses only read, bash, ${REPORT_TOOL}, and the context tools ${CONTEXT_TOOLS.join(", ")}; ${call.name} belongs to the main Firstmate session.` };
                    }
                    if (!branch && call.name === REPORT_TOOL) {
                        return { block: `[supervision-branch] only the Firstmate supervision session records outcomes with ${REPORT_TOOL}.` };
                    }
                    if (call.name === "bash") {
                        const command = (call.arguments as { command?: unknown }).command;
                        if (typeof command !== "string") return undefined;
                        const block =
                            (await seatbelt(checked, "fm-cd-pretool-check.sh", ["--command", command], "denied by the cd-guard PreToolUse seatbelt", context)) ??
                            (await seatbelt(checked, "fm-arm-pretool-check.sh", ["--command", command], "denied by the watcher-arm PreToolUse seatbelt", context));

                        return block === undefined ? undefined : { block };
                    }
                    if (POCKET_DELEGATION.has(call.name) && process.env.FM_ALLOW_SUBAGENT !== "1") {
                        return {
                            block: `[subagent-dispatch] the firstmate primary delegates fleet work only through bin/fm-spawn.sh; Pi Pocket's ${call.name} tool starts work with no fleet record and no supervision.`,
                        };
                    }
                    if (CODING_TOOLS.has(call.name) || SUPERVISOR_TOOLS.has(call.name) || call.name.startsWith("mcp__")) {
                        return undefined;
                    }
                    const block = await seatbelt(checked, "fm-subagent-pretool-check.sh", ["--tool", call.name], "denied by the subagent-dispatch PreToolUse seatbelt", context);

                    return block === undefined ? undefined : { block };
                },
            }),
            hook(GenerationTask, {
                // A fresh conversation's first request runs the session start, and after a compaction the digest is
                // gone from context: either way the hook runs it once and gives the model the whole digest.
                beforeRequest: async ({ messages: incoming }, api, context) => {
                    if (runner !== undefined && (await runner.branchOfRunner(api.conversationId).catch(() => undefined)) !== undefined) {
                        const actor = await runner.branchActor(api.conversationId).catch(() => undefined);
                        const prompt = actor === undefined ? "This runner supervision session is not active. Do not handle work." :
                            await runner.runnerBranchPrompt(actor, api as HookApi & EnvSource, context).catch(() => "The runner supervision prompt is unavailable. Do not handle work.");
                        return { messages: [{ role: "system", content: "", timestamp: Date.now(), sections: { firstmate: prompt } }, ...incoming.map((message) => {
                            if (message.role !== "system") return message;
                            const { firstmate, firstmate_runner, project_context, skills, codemode, ...sections } = message.sections ?? {};
                            return { ...message, sections, ...(message.toolsAdded === undefined ? {} : { toolsAdded: message.toolsAdded.filter(({ name }) => runnerBranchTools.has(name)) }) };
                        })] };
                    }
                    const checked = await checkHome(api as HookApi & EnvSource, context);
                    const preview = checked.kind === "preview" ? await runner?.admit(checked, api, context) : undefined;
                    const verified = preview?.claim ?? (checked.kind === "preview" ?
                        await runner?.resume(checked, api.conversationId, context).catch(() => undefined) : undefined);
                    const bound = await runner?.isBound(api.conversationId);
                    if (runner !== undefined && verified !== undefined && typeof (api as unknown as RunnerCommit).commit === "function") {
                        await runner.ensure(api as unknown as RunnerCommit, verified, context).catch(() => undefined);
                    }
                    const scoped = bound || checked.kind === "preview";
                    const runnerAllowed = bound && await runner?.canUseTool(api.conversationId);
                    const messages = runnerAllowed ? incoming : incoming.map((message) => {
                        if (message.role !== "system" || message.toolsAdded === undefined) return message;
                        const toolsAdded = message.toolsAdded.filter(({ name }) => name !== RUNNER_TOOL);
                        return toolsAdded.length === message.toolsAdded.length ? message : { ...message, toolsAdded };
                    });
                    const notice = preview?.notice ?? (bound && checked.kind === "preview" ? undefined : homeNotice(checked));
                    if (notice === undefined) lastHomeNotice.delete(api.conversationId);
                    else if (notice !== lastHomeNotice.get(api.conversationId)) {
                        lastHomeNotice.set(api.conversationId, notice);
                        host.notice?.(checked.kind === "unavailable" ? "warning" : "info", notice, api.conversationId);
                    }
                    if (scoped) {
                        const health = runner?.health.get(Number(api.conversationId));
                        const instruction = runnerAllowed ? `${notice === undefined ? "" : `${notice} `}${runnerHealthText(health)} For runner wakes, call ${RUNNER_TOOL} to drain the batch first. Handle the shown work before acknowledging the exact receipt. Use inbox-read, inbox-reply and inbox-ack for notes; wake ack does not ack a note. Use status or repair only to check this monitor.` :
                            `${notice ?? RUNNER_NO_SUPERVISION} Only the bound owner can use ${RUNNER_TOOL}.`;
                        const claim = runnerAllowed ? (preview?.claim ?? await runner?.lookup(api.conversationId)) : undefined;
                        // No need to run a remote posture probe on every ordinary model request.
                        const marker = checked.kind === "preview" && claim !== undefined && (await checked.ops.info("state/.lock/runner-posture", withAbortSignal(AbortSignal.timeout(HOME_PROBE_MS), context), false).catch(() => undefined))?.kind === "file";
                        const posture = marker && claim !== undefined ? await runner?.postureRequest(api as HookApi & EnvSource, claim, context).catch(() => undefined) : undefined;
                        const policy = posture?.mode === "away" ? "AUTOMATIC INPUT WHILE AWAY: Do not end the posture or present captain outcomes. Handle only a safety fallback under the standing away authority." :
                            posture?.mode === "quiet" ? "QUIET POSTURE: Ordinary chat does not exit it. Only an authenticated /quiet off exits. No away authority applies." :
                            posture?.mode === "catchup" ? "RETURN CATCH-UP: Do not start ordinary fleet work. Resolve the blockers and use fm_runner with action return-check." : undefined;
                        const runnerMessages = [{ role: "system" as const, content: "", timestamp: Date.now(),
                            sections: { ...(policy === undefined ? {} : { firstmate_posture: policy }), firstmate_runner: `${RUNNER_PROMPT} ${runnerAllowed ? RUNNER_WORKER_PROMPT : RUNNER_PREVIEW_PROMPT} ${instruction}${preview?.digest === undefined ? "" : `\n\n${preview.digest}`}` },
                        }, ...messages.map((message) => {
                            if (message.role !== "system" || message.sections === undefined) return message;
                            // Remove server supervision and older runner instructions, not Pi Pocket's project context or skills.
                            const { firstmate, firstmate_runner, ...sections } = message.sections;
                            return { ...message, sections };
                        })];
                        return { messages: posture?.brief === undefined ? runnerMessages : [...runnerMessages,
                            { role: "user" as const, content: [{ type: "text" as const, text: posture.brief }], timestamp: Date.now() }] };
                    }
                    const assigned = await workers.worker(api.conversationId);
                    if (assigned !== undefined && (assigned.runnerGeneration !== undefined || checked.placement === "server")) {
                        // System messages are patches. Keep only the latest worker instructions and codemode
                        // catalog, so older catalogs cannot expose supervisor tools after registration or a reload.
                        const latest = new Map(["firstmate", "codemode"].map((key) => [
                            key,
                            messages.findLastIndex((message) => message.role === "system" && Object.hasOwn(message.sections ?? {}, key)),
                        ]));

                        return {
                            messages: messages.map((message, index) => {
                                if (message.role !== "system") return message;

                                return {
                                    ...message,
                                    ...(message.sections === undefined ? {} : {
                                        sections: Object.fromEntries(Object.entries(message.sections).filter(([key]) => !latest.has(key) || latest.get(key) === index)),
                                    }),
                                    ...(message.toolsAdded === undefined ? {} : {
                                        toolsAdded: message.toolsAdded.filter((tool) => workerBlock(assigned, tool.name) === undefined),
                                    }),
                                };
                            }),
                        };
                    }
                    const hiddenRunnerTool = incoming.some((message, i) => message !== messages[i]);
                    if (checked.kind !== "local") return hiddenRunnerTool ? { messages } : undefined;
                    const { home } = checked;
                    const predecessor = await local.beforeRequest(home, api, context);
                    const handoffRuntime = api as HookApi & Partial<Pick<WatchRuntime, "commit">>;
                    if (predecessor !== undefined && typeof handoffRuntime.commit === "function") {
                        await startSuccessor(handoffRuntime as WatchRuntime, predecessor, home, context);
                    }
                    if (await ownership(home, api.conversationId) === "handoff") {
                        return { messages: [...messages, { role: "system", content: "", timestamp: Date.now(),
                            sections: { firstmate_handoff: "A supervision handoff is pending. This conversation is read-only until it finishes." } }] };
                    }
                    const summary = messages.findLastIndex((message) => userText(message as never).startsWith(COMPACTED));
                    if (summary < 0) {
                        const started = await firstStart(home, messages, api, context);

                        return await postureRequest(home, started?.messages ?? messages, api, context) ?? started ?? (hiddenRunnerTool ? { messages } : undefined);
                    }
                    const compaction = hash(userText(messages[summary] as never));
                    const after = messages.slice(summary + 1).some((message) => userText(message as never).startsWith(`${OPERATIONAL_PREFIX}session-start:`));
                    if (after) return await postureRequest(home, messages, api, context) ?? (hiddenRunnerTool ? { messages } : undefined);
                    // The supervision session never owns the lock, so it never gets the digest.
                    if ((await ownership(home, api.conversationId)) !== "owned") return hiddenRunnerTool ? { messages } : undefined;
                    const runtime = api as Partial<Pick<ToolExecutionApi, "conversation">>;
                    if (typeof runtime.conversation !== "function") return hiddenRunnerTool ? { messages } : undefined;
                    const key = `x.firstmate.reemit-${compaction}`;
                    const digest = (await api.memo<string>(key, context)) ?? (await api.memo<string>(key, await sessionStart(home, api.conversationId, "compact"), context));
                    const conversation = await runtime.conversation(api.conversationId, context);
                    await conversation?.submit(
                        {
                            type: "input",
                            content: digest,
                            whenBusy: "steer",
                            requestId: `fm-reemit-${compaction}`,
                            ...mainEntry(presented, "session-start"),
                        },
                        context,
                    );

                    return await postureRequest(home, messages, api, context) ?? (hiddenRunnerTool ? { messages } : undefined);
                },
                onYield: async (_answer, api, context) => {
                    // The runner monitor reports health changes independently of model turns.
                    if (await runner?.isBound(api.conversationId) || (await runner?.branchOfRunner(api.conversationId).catch(() => undefined)) !== undefined) return undefined;
                    const runtime = api as Partial<Pick<TaskRuntime<unknown, { phase: string }, unknown, object>, "context">>;
                    const view = await runtime.context?.(api.conversationId, context);
                    const last = view?.messages.findLast((message) => message.role === "user");
                    // The one forced continuation of this turn already ran: let it end.
                    const lastText = userText(last as never);
                    if (lastText.startsWith(`${OPERATIONAL_PREFIX}turn-end-guard:`) || lastText.startsWith(GUARD_HEADER)) {
                        return undefined;
                    }
                    const checked = await checkHome(api as HookApi & EnvSource, context);
                    if (checked.kind !== "local") return undefined;
                    const { home } = checked;
                    // The supervision session's turns end with their report; supervision continuity is main's.
                    if ((await branchOf(home, api.conversationId)) !== undefined) return undefined;
                    const key = "x.firstmate.turn-end-guard";
                    let verdict = await api.memo<{ code: number; text: string }>(key, context);
                    if (verdict === undefined) {
                        const ran = await run(join(home, "bin", "fm-turnend-guard.sh"), [], {
                            cwd: home,
                            env: markerEnv(home, api.conversationId),
                            input: '{"stop_hook_active":false}',
                        });
                        verdict = await api.memo(key, { code: ran.code ?? 0, text: ran.stderr }, context);
                    }
                    if (verdict.code !== 2) return undefined;

                    // Pi 1.6 reads `continue` and ignores `kind`; Pi 1.7 declares the tagged result.
                    return { kind: "continue" as const, continue: await encode(home, "turn-end-guard", `${GUARD_HEADER}${verdict.text}`) };
                },
            }),
        ],
    });
}
