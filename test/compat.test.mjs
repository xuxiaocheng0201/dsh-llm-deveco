import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

/**
 * Minimal SemVer comparison: enough for the `>=x <y` ranges this manifest uses.
 * Prerelease identifiers follow the SemVer 2.0.0 ordering rules.
 */
function parseVersion(version) {
	const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version);
	if (match === null) throw new Error(`not a semver version: ${version}`);
	return {
		core: [Number(match[1]), Number(match[2]), Number(match[3])],
		prerelease: match[4] === undefined ? [] : match[4].split(".")
	};
}

function compareIdentifiers(left, right) {
	const leftNumeric = /^\d+$/.test(left);
	const rightNumeric = /^\d+$/.test(right);
	if (leftNumeric && rightNumeric) return Number(left) - Number(right);
	if (leftNumeric) return -1;
	if (rightNumeric) return 1;
	return left < right ? -1 : left > right ? 1 : 0;
}

function compareVersions(left, right) {
	for (let index = 0; index < 3; index += 1) {
		if (left.core[index] !== right.core[index]) return left.core[index] - right.core[index];
	}
	if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
	if (left.prerelease.length === 0) return 1;
	if (right.prerelease.length === 0) return -1;
	for (let index = 0; ; index += 1) {
		const a = left.prerelease[index];
		const b = right.prerelease[index];
		if (a === undefined) return b === undefined ? 0 : -1;
		if (b === undefined) return 1;
		const compared = compareIdentifiers(a, b);
		if (compared !== 0) return compared;
	}
}

/**
 * DSH evaluates `engines.dsh` with semver's `includePrerelease: true`
 * (`@deepseek-ai/dsh-app-boot` `plugin-compatibility.ts`), so a prerelease is ordered by its
 * identifiers instead of being excluded by semver's default prerelease rule.
 */
function satisfies(version, range) {
	const parsed = parseVersion(version);
	return range.split("||").some((alternative) =>
		alternative
			.trim()
			.split(/\s+/)
			.every((comparator) => {
				const match = /^(>=|<=|>|<|=)?(.+)$/.exec(comparator);
				if (match === null) throw new Error(`unsupported comparator: ${comparator}`);
				const compared = compareVersions(parsed, parseVersion(match[2]));
				switch (match[1] ?? "=") {
					case ">=":
						return compared >= 0;
					case "<=":
						return compared <= 0;
					case ">":
						return compared > 0;
					case "<":
						return compared < 0;
					default:
						return compared === 0;
				}
			})
	);
}

const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

test("engines.dsh accepts the 0.4.0 release line and still accepts the 0.1.7-0.3.x line", () => {
	const range = manifest.engines.dsh;
	assert.equal(range, ">=0.1.7-rc.1 <0.5.0-0");
	for (const version of ["0.1.7-rc.1", "0.2.3-alpha.4", "0.3.0-rc.4", "0.3.0-rc.5", "0.4.0-alpha.1", "0.4.0"]) {
		assert.equal(satisfies(version, range), true, `engines.dsh rejects ${version}`);
	}
	for (const version of ["0.1.7-rc.0", "0.5.0-0", "0.5.0", "1.0.0"]) {
		assert.equal(satisfies(version, range), false, `engines.dsh accepts ${version}`);
	}
});

test("every DSH peer range accepts a 0.4.0 host", () => {
	for (const name of ["@deepseek-ai/dsh-llm", "@deepseek-ai/dsh-llm-pi-ai"]) {
		const range = manifest.peerDependencies[name];
		assert.equal(satisfies("0.4.0-alpha.1", range), true, `${name} rejects 0.4.0-alpha.1`);
		assert.equal(satisfies("0.4.0", range), true, `${name} rejects 0.4.0`);
	}
	assert.equal(satisfies("1.11.0", manifest.peerDependencies["@earendil-works/pi-ai"]), true);
	assert.equal(satisfies("4.2.2-alpha.3", manifest.peerDependencies["@deepseek-ai/cordis"]), true);
});
