import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getPiInvocation, hostRpcArguments } from "../../mpep/subagent/pi-invocation.ts";

test("an asset override and an absent application script do not change the selected SDK executable", t => {
	const assets = fs.mkdtempSync(path.join(tmpdir(), "mpep-sdk-assets-"));
	const argv = process.argv;
	const previous = process.env.PI_PACKAGE_DIR;
	t.after(() => {
		process.argv = argv;
		if (previous === undefined) delete process.env.PI_PACKAGE_DIR;
		else process.env.PI_PACKAGE_DIR = previous;
		fs.rmSync(assets, { recursive: true, force: true });
	});
	process.argv = [process.execPath];
	process.env.PI_PACKAGE_DIR = assets;
	const invocation = getPiInvocation(["--no-session"]);
	assert.equal(invocation.command, process.execPath);
	assert.ok(invocation.args.includes(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"))));
	assert.equal(process.env.PI_PACKAGE_DIR, assets);
});

test("a source SDK without dist uses its own workspace resolver and RPC entry", t => {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-sdk-source-#-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const source = path.join(root, "src", "rpc-entry.ts");
	const hook = path.join(root, "src", "experimental", "source-resolver.ts");
	fs.mkdirSync(path.dirname(hook), { recursive: true });
	fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent" }));
	fs.writeFileSync(source, "");
	fs.writeFileSync(hook, "");
	assert.deepEqual(hostRpcArguments(root, false), ["--import", pathToFileURL(hook).href, source]);
	assert.deepEqual(hostRpcArguments(root, true), [source]);
	fs.mkdirSync(path.join(root, "dist"));
	fs.writeFileSync(path.join(root, "dist", "rpc-entry.js"), "");
	assert.deepEqual(hostRpcArguments(root, false, true), ["--import", pathToFileURL(hook).href, source]);
});
