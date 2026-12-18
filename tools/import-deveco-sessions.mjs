#!/usr/bin/env node
/**
 * Import DevEco Code sessions into DeepSeek Harness.
 *
 * DevEco (the Huawei CLI) keeps its transcript in an opencode-style SQLite file
 * (~/.local/share/deveco/deveco-stable.db: session / message / part). DeepSeek
 * Harness keeps a session as an append-only event log
 * (~/.dsh/sessions/<workspace-key>/session-<uuid>/session.v4.jsonl.zstd).
 *
 * This script converts the former into the latter: one DSH session per DevEco
 * session, one DSH turn per DevEco user message, one DSH step per DevEco
 * assistant message. DevEco tool calls and their output are flattened into text
 * so the import needs no tool registry; reasoning blocks are dropped by default
 * because they carry no replay state.
 *
 * Usage:
 *   node tools/import-deveco-sessions.mjs --list
 *   node tools/import-deveco-sessions.mjs --session ses_xxx --dry-run
 *   node tools/import-deveco-sessions.mjs
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
const args = parseArgs(process.argv.slice(2));
const dbPath = args.db ?? join(homedir(), ".local/share/deveco/deveco-stable.db");
const sessionsRoot = args["sessions-root"] ?? join(homedir(), ".dsh/sessions");
const manifestPath = args.manifest ?? join(homedir(), ".dsh/deveco-session-import.json");
const toolChars = positiveInt(args["tool-output-chars"], 1200);
const PATCH_FILE_PREVIEW = 8;
const dryRun = Boolean(args["dry-run"]);
const force = Boolean(args.force);
const keepReasoning = Boolean(args["keep-reasoning"]);
const onlyIds =
	typeof args.session === "string" ? args.session.split(",").map((s) => s.trim()).filter(Boolean) : [];

function parseArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i];
		if (!token.startsWith("--")) continue;
		const eq = token.indexOf("=");
		if (eq !== -1) {
			out[token.slice(2, eq)] = token.slice(eq + 1);
			continue;
		}
		const key = token.slice(2);
		const next = argv[i + 1];
		if (next !== undefined && !next.startsWith("--")) {
			out[key] = next;
			i += 1;
		} else {
			out[key] = true;
		}
	}
	return out;
}

function positiveInt(value, fallback) {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** UUID-shaped id derived from DevEco ids, so re-reading the same database yields the same message ids. */
function stableId(seed) {
	const hex = createHash("sha256").update(seed).digest("hex");
	return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}

/** DevEco keeps one directory per project; DSH names the session dir after the cwd. */
function workspaceKey(cwd) {
	const trimmed = String(cwd).replace(/\/+$/, "");
	return "--" + trimmed.replaceAll("/", "-").slice(1) + "--";
}

function asJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return {};
	}
}

function fence(body) {
	return "```\n" + body + "\n```";
}

function clip(text, limit) {
	if (text.length <= limit) return text;
	return text.slice(0, limit) + "\n… (truncated, " + text.length + " chars total)";
}
/** One DevEco tool part rendered as plain text: no tool registry needed on replay. */
function toolBlock(part) {
	const state = part.state ?? {};
	const input = state.input ?? {};
	const title =
		typeof state.title === "string" ? state.title : typeof input.description === "string" ? input.description : "";
	const status = state.status && state.status !== "completed" ? " _(" + state.status + ")_" : "";
	const chunks = ["🔧 **" + (part.tool ?? "tool") + "**" + (title ? " — " + title : "") + status];
	if (typeof input.command === "string" && input.command !== "") {
		chunks.push(fence(clip(input.command, toolChars)));
	} else if (Object.keys(input).length > 0) {
		chunks.push(fence(clip(JSON.stringify(input, null, 2), toolChars)));
	}
	if (typeof state.output === "string" && state.output !== "") chunks.push(fence(clip(state.output, toolChars)));
	return chunks.join("\n\n");
}

/** Turn a DevEco message parts list into DSH content blocks. */
function contentBlocks(parts) {
	const blocks = [];
	for (const part of parts) {
		if (part.type === "text") {
			if (typeof part.text === "string" && part.text !== "") blocks.push({ type: "text", text: part.text });
			continue;
		}
		if (part.type === "reasoning") {
			if (keepReasoning && typeof part.text === "string" && part.text !== "") {
				blocks.push({ type: "reasoning", text: part.text });
			}
			continue;
		}
		if (part.type === "tool") {
			blocks.push({ type: "text", text: toolBlock(part) });
			continue;
		}
		if (part.type === "patch") {
			// A patch can sweep thousands of paths (build output, .venv); listing them all buries the transcript.
			const files = Array.isArray(part.files) ? part.files.map(String) : [];
			const preview = files.slice(0, PATCH_FILE_PREVIEW).join(", ");
			const rest = files.length - PATCH_FILE_PREVIEW;
			const suffix = rest > 0 ? " 等 " + files.length + " 个文件" : "";
			blocks.push({ type: "text", text: "📄 **patch** — " + (preview === "" ? "files changed" : preview + suffix) });
		}
	}
	return blocks;
}

function userText(content) {
	return content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n")
		.trim();
}

/** Decode a stored session log: one zstd frame per event, so the whole file decompresses to newline-delimited JSON. */
function decodeEvents(file) {
	const text = zstdDecompressSync(readFileSync(file)).toString("utf8");
	const events = text
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line));
	const maxSeq = events.reduce((max, event) => (typeof event.seq === "number" && event.seq > max ? event.seq : max), -1);
	return { events, maxSeq };
}

function readManifest() {
	if (!existsSync(manifestPath)) return { version: 1, entries: {} };
	try {
		const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
		if (parsed && typeof parsed === "object" && parsed.entries) return parsed;
	} catch {
		// fall through to a fresh manifest
	}
	return { version: 1, entries: {} };
}

function writeManifest(manifest) {
	writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
}
/** Build the DSH v4 event log for one DevEco session. */
function buildEvents({ deveco, messages, partsByMessage }) {
	const events = [];
	const turnSlices = [];
	let seq = 0;
	let now = deveco.time_created;
	const push = (type, data, extra) => {
		events.push({ type, seq: seq, time: now, data, ...(extra ?? {}) });
		seq += 1;
	};

	// One turn per user message; each assistant message becomes a step inside it.
	const turns = [];
	for (const message of messages) {
		const data = asJson(message.data);
		const role = data.role === "assistant" ? "assistant" : "user";
		const content = contentBlocks(partsByMessage.get(message.id) ?? []);
		if (role === "user") {
			const text = userText(content);
			if (text === "") continue;
			turns.push({
				user: {
					text,
					id: stableId(deveco.id + ":user:" + message.id),
					rpcId: stableId(deveco.id + ":rpc:" + message.id),
					time: message.time_created
				},
				steps: []
			});
			continue;
		}
		if (content.length === 0) continue;
		if (turns.length === 0) turns.push({ user: null, steps: [] });
		const model = typeof data.modelID === "string" && data.modelID !== "" ? data.modelID : "DeepSeek-V4.1-Flash-1017";
		turns[turns.length - 1].steps.push({
			id: stableId(deveco.id + ":step:" + message.id),
			content,
			time: message.time_created,
			model
		});
	}

	for (let t = 0; t < turns.length; t += 1) {
		const turn = turns[t];
		const turnNo = t + 1;
		now = turn.user ? turn.user.time : turn.steps.length > 0 ? turn.steps[0].time : now;
		if (turn.user) {
			const userMessage = {
				content: [{ type: "text", text: turn.user.text }],
				source: { kind: "user", rpcId: turn.user.rpcId },
				role: "user",
				id: turn.user.id
			};
			push("agent/inbox/spliced", { target: "next-turn", start: 0, inserted: [userMessage] });
		}
		const turnFrom = events.length;
		push("turn/start", { turn: turnNo });
		if (turn.steps.length === 0) {
			// A prompt without a recorded reply still has to surface its user text.
			push("step/start", { turn: turnNo, step: 1 });
			push(
				"user/message",
				{
					content: [{ type: "text", text: turn.user.text }],
					source: { kind: "user", rpcId: turn.user.rpcId },
					role: "user",
					id: turn.user.id
				},
				{ surfaceOp: "append" }
			);
			push("step/end", { turn: turnNo, step: 1 });
			push("turn/end", { turn: turnNo, reason: { kind: "completed" } });
			turnSlices.push({ turnNo, from: turnFrom, to: events.length });
			continue;
		}
		for (let s = 0; s < turn.steps.length; s += 1) {
			const step = turn.steps[s];
			const stepNo = s + 1;
			now = step.time;
			push("step/start", { turn: turnNo, step: stepNo });
			if (s === 0 && turn.user) {
				push(
					"user/message",
					{
						content: [{ type: "text", text: turn.user.text }],
						source: { kind: "user", rpcId: turn.user.rpcId },
						role: "user",
						id: turn.user.id
					},
					{ surfaceOp: "append" }
				);
			}
			push(
				"assistant/message",
				{
					turn: turnNo,
					step: stepNo,
					message: {
						role: "assistant",
						id: step.id,
						content: step.content,
						source: { kind: "model", provider: "deveco-code", model: step.model }
					},
					stream: []
				},
				{ surfaceOp: "append" }
			);
			push("step/end", { turn: turnNo, step: stepNo });
		}
		push("turn/end", { turn: turnNo, reason: { kind: "completed" } });
		turnSlices.push({ turnNo, from: turnFrom, to: events.length });
	}

	const lead = [
		{
			type: "session",
			version: 4,
			id: deveco.dshId,
			createdAt: deveco.time_created,
			cwd: deveco.directory,
			isSeeded: false,
			delegationDepth: 0,
			agentPreset: "standard"
		},
		{ type: "permission/preset", seq: 0, time: deveco.time_created, data: { preset: "workspace-write" } },
		{ type: "sandbox/mode", seq: 1, time: deveco.time_created, data: { mode: "workspace-write" } },
		{ type: "approval/policy", seq: 2, time: deveco.time_created, data: { policy: "ask" } }
	];
	const body = events.map((event) => ({ ...event, seq: event.seq + lead.length - 1 }));
	const firstUser = body.find((event) => event.type === "user/message");
	const title = {
		type: "session/title",
		seq: lead.length - 1 + body.length,
		time: deveco.time_created + 1,
		data: {
			title: deveco.title + " (DevEco)",
			messageSeqs: firstUser ? [firstUser.seq] : [],
			source: { kind: "fallback" }
		}
	};
	return { lead, body, title, turnSlices };
}
function main() {
	if (!existsSync(dbPath)) {
		console.error("deveco database not found: " + dbPath);
		process.exitCode = 1;
		return;
	}
	const db = new DatabaseSync(dbPath, { readOnly: true });
	const rows = db
		.prepare("SELECT id, title, directory, time_created, time_updated FROM session ORDER BY time_updated DESC")
		.all()
		.filter((row) => onlyIds.length === 0 || onlyIds.includes(row.id));

	if (rows.length === 0) {
		console.error(onlyIds.length === 0 ? "no DevEco sessions found" : "no DevEco session matched: " + onlyIds.join(", "));
		process.exitCode = 1;
		return;
	}

	const manifest = readManifest();
	const messageStmt = db.prepare(
		"SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created, id"
	);
	const partStmt = db.prepare(
		"SELECT id, message_id, data, time_created FROM part WHERE session_id = ? ORDER BY time_created, id"
	);

	for (const row of rows) {
		const messages = messageStmt.all(row.id);
		const partsByMessage = new Map();
		for (const part of partStmt.all(row.id)) {
			const list = partsByMessage.get(part.message_id) ?? [];
			list.push(asJson(part.data));
			partsByMessage.set(part.message_id, list);
		}

		if (args.list) {
			const imported = manifest.entries[row.id];
			console.log(
				[
					row.id,
					new Date(row.time_updated).toISOString(),
					messages.length + " msgs",
					row.directory,
					row.title,
					imported ? "imported as " + imported.dshSessionId : ""
				].join("  ")
			);
			continue;
		}

		const previous = manifest.entries[row.id];
		// A re-run keeps the session already recorded for this DevEco id: history that grew becomes an
		// append, and --force rewrites the whole log under that same id instead of piling up copies.
		const dshId = previous ? previous.dshSessionId : "session-" + randomUUID();
		const built = buildEvents({
			deveco: {
				id: row.id,
				dshId,
				title: typeof row.title === "string" ? row.title : "(untitled)",
				directory: row.directory,
				time_created: row.time_created
			},
			messages,
			partsByMessage
		});
		const turns = built.turnSlices.length;
		const steps = built.body.filter((event) => event.type === "step/start").length;
		const dir = join(sessionsRoot, workspaceKey(row.directory), dshId);
		const file = join(dir, "session.v4.jsonl.zstd");

		let mode = "create";
		if (previous) {
			if (!existsSync(file)) mode = "create";
			else if (force) mode = "rewrite";
			else if (turns > (previous.turns ?? 0) || steps > (previous.steps ?? 0)) mode = "append";
			else {
				console.log("up to date: " + row.id + " -> " + dshId);
				continue;
			}
		}

		// Appending can only add whole new turns: anything already written lives in a closed turn.
		const firstNew = built.turnSlices.find((slice) => slice.turnNo > (previous?.turns ?? 0));
		const appended = mode === "append" && firstNew ? built.body.slice(firstNew.from) : [];
		if (mode === "append" && steps - (previous.steps ?? 0) !== appended.filter((event) => event.type === "step/start").length) {
			console.error(
				"session " + row.id + " grew inside an already written turn; close it in DSH and rerun with --force to rewrite it"
			);
			process.exitCode = 1;
			continue;
		}

		let events;
		if (mode === "append") {
			let seq = decodeEvents(file).maxSeq + 1;
			const renumbered = appended.map((event) => ({ ...event, seq: seq++ }));
			const firstUser = renumbered.find((event) => event.type === "user/message");
			events = [
				...renumbered,
				{
					...built.title,
					seq: seq++,
					data: { ...built.title.data, messageSeqs: firstUser ? [firstUser.seq] : built.title.data.messageSeqs }
				}
			];
		} else {
			events = [...built.lead, ...built.body, built.title];
		}

		// DSH stores one zstd frame per append: the first frame must be exactly the header line.
		const lines = events.map((event) => JSON.stringify(event));
		const rawLength = lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);

		if (dryRun) {
			console.log(
				"would " + mode + " " + row.id + " -> " + file + " (" + turns + " turns, " + steps + " steps, " +
					events.length + " events, " + rawLength + " bytes raw)"
			);
			continue;
		}

		const frames = lines.map((line) => zstdCompressSync(Buffer.from(line + "\n", "utf8")));
		if (mode === "append") {
			appendFileSync(file, Buffer.concat(frames));
		} else {
			mkdirSync(dir, { recursive: true });
			writeFileSync(file, Buffer.concat(frames));
		}
		manifest.entries[row.id] = {
			dshSessionId: dshId,
			file,
			cwd: row.directory,
			importedAt: new Date().toISOString(),
			lastMode: mode,
			turns,
			steps
		};
		writeManifest(manifest);
		console.log("imported " + row.id + " -> " + dshId + " (" + turns + " turns, " + steps + " steps)");
		console.log("  " + file);
	}
}

main();
