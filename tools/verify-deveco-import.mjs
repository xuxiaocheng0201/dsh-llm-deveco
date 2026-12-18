#!/usr/bin/env node
/**
 * Verify a DevEco -> DeepSeek Harness import loses nothing.
 *
 * `deveco export <sessionID>` is the CLI's own session export (JSON: info + messages + parts)
 * and therefore an independent reference for what the transcript contains. This script reads
 * the exported JSON, maps every DevEco assistant message to the DSH step it produced, and
 * checks that each text block, reasoning block and tool output appears verbatim in the DSH log.
 *
 * Usage:
 *   node tools/verify-deveco-import.mjs
 *   node tools/verify-deveco-import.mjs --session ses_xxx
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";

const args = parseArgs(process.argv.slice(2));
const manifestPath = args.manifest ?? join(homedir(), ".dsh/deveco-session-import.json");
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

/** Mirrors the importer: the DSH step id is a UUID-shaped hash of the DevEco message id. */
function stableId(seed) {
	const hex = createHash("sha256").update(seed).digest("hex");
	return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}

function exportSession(devecoId, cwd) {
	// Large transcripts get cut off when stdout is a pipe; redirect it to a file the CLI can flush into.
	const file = join(tmpdir(), "deveco-export-" + devecoId + ".json");
	const fd = openSync(file, "w");
	try {
		const result = spawnSync("deveco", ["export", devecoId], { cwd, stdio: ["ignore", fd, "pipe"] });
		if (result.status !== 0) {
			throw new Error("deveco export failed for " + devecoId + ": " + String(result.stderr ?? "").trim().split("\n").pop());
		}
	} finally {
		closeSync(fd);
	}
	const raw = readFileSync(file, "utf8");
	try {
		return JSON.parse(raw);
	} catch (error) {
		throw new Error("deveco export for " + devecoId + " is not valid JSON: " + (error instanceof Error ? error.message : String(error)));
	}
}

function stepTexts(file) {
	const events = zstdDecompressSync(readFileSync(file))
		.toString("utf8")
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line));
	const byStep = new Map();
	for (const event of events) {
		if (event.type !== "assistant/message") continue;
		const blocks = event.data.message.content ?? [];
		byStep.set(event.data.message.id, blocks.map((block) => block.text ?? "").join("\n"));
	}
	return byStep;
}

function verifyEntry(devecoId, entry) {
	if (!existsSync(entry.file)) return { devecoId, error: "session file missing: " + entry.file };
	const exported = exportSession(devecoId, entry.cwd ?? process.cwd());
	const byStep = stepTexts(entry.file);
	const stats = { text: 0, reasoning: 0, toolOutput: 0 };
	const missing = { text: 0, reasoning: 0, toolOutput: 0 };
	let steps = 0;
	let emptyAssistant = 0;
	for (const message of exported.messages ?? []) {
		if (message.info?.role !== "assistant") continue;
		const blocks = message.parts ?? [];
		const hasPayload = blocks.some(
			(part) =>
				(part.type === "text" || part.type === "reasoning") && typeof part.text === "string" && part.text !== "" ||
				part.type === "tool" && typeof part.state?.output === "string" && part.state.output !== ""
		);
		if (!hasPayload) {
			emptyAssistant += 1;
			continue;
		}
		const joined = byStep.get(stableId(devecoId + ":step:" + message.info.id));
		if (joined === undefined) return { devecoId, error: "step for message " + message.info.id + " missing from the DSH log" };
		steps += 1;
		for (const part of blocks) {
			if (part.type === "text" && typeof part.text === "string" && part.text !== "") {
				stats.text += 1;
				if (!joined.includes(part.text)) missing.text += 1;
				continue;
			}
			if (part.type === "reasoning" && typeof part.text === "string" && part.text !== "") {
				stats.reasoning += 1;
				if (!joined.includes(part.text)) missing.reasoning += 1;
				continue;
			}
			if (part.type === "tool" && typeof part.state?.output === "string" && part.state.output !== "") {
				stats.toolOutput += 1;
				if (!joined.includes(part.state.output)) missing.toolOutput += 1;
			}
		}
	}
	return { devecoId, steps, emptyAssistant, stats, missing, dshSessionId: entry.dshSessionId };
}

function main() {
	if (!existsSync(manifestPath)) {
		console.error("import manifest not found: " + manifestPath + " (run tools/import-deveco-sessions.mjs first)");
		process.exitCode = 1;
		return;
	}
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	const entries = Object.entries(manifest.entries ?? {}).filter(
		([id]) => onlyIds.length === 0 || onlyIds.includes(id)
	);
	if (entries.length === 0) {
		console.error(onlyIds.length === 0 ? "nothing to verify" : "no manifest entry matched: " + onlyIds.join(", "));
		process.exitCode = 1;
		return;
	}
	let failed = 0;
	for (const [devecoId, entry] of entries) {
		let report;
		try {
			report = verifyEntry(devecoId, entry);
		} catch (error) {
			report = { devecoId, error: error instanceof Error ? error.message : String(error) };
		}
		if (report.error) {
			failed += 1;
			console.log("FAIL " + devecoId + "  " + report.error);
			continue;
		}
		const lost = report.missing.text + report.missing.reasoning + report.missing.toolOutput;
		if (lost > 0) failed += 1;
		console.log(
			(lost === 0 ? "OK   " : "FAIL ") +
				devecoId +
				"  " +
				report.dshSessionId +
				"  steps=" +
				report.steps +
				"  text=" +
				report.stats.text +
				"  reasoning=" +
				report.stats.reasoning +
				"  toolOutput=" +
				report.stats.toolOutput +
				"  missing=" +
				lost +
				(report.emptyAssistant > 0 ? "  (skipped " + report.emptyAssistant + " empty assistant message)" : "")
		);
	}
	if (failed > 0) process.exitCode = 1;
}

main();
