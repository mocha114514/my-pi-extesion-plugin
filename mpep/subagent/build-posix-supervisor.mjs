import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Maintainer-only: Clang + LLD 22 reproduce the four installed images.
// Runtime installation does not run this script or require build tools or an SDK.
const here = fileURLToPath(new URL(".", import.meta.url));
const out = process.argv[2] ? resolve(process.argv[2]) : join(here, "posix-bin");
const source = join(here, "posix-supervisor.c");
const darwinSystem = join(here, "posix-bin", "libSystem-stub.tbd");
const clang = process.env.CLANG || "clang";
mkdirSync(out, { recursive: true });

for (const [arch, linux, darwin] of [
	["x64", "x86_64", "x86_64"],
	["arm64", "aarch64", "arm64"],
]) {
	for (const [os, target, flags, libraries] of [
		["linux", `${linux}-linux-gnu`, ["-static", "-Wl,--strip-all"], []],
		["darwin", `${darwin}-apple-macos11`, ["-DMPEP_CROSS_DARWIN", "-Wl,-adhoc_codesign,-no_uuid,-S"], [darwinSystem]],
	]) {
		const image = `${os}-${arch}`;
		// Mach-O ad hoc signatures record the output filename. Link by basename.
		execFileSync(clang, [
			`--target=${target}`, "-fuse-ld=lld", "-nostdlib", "-ffreestanding", "-fno-stack-protector",
			"-Os", "-Wall", "-Wextra", "-Werror", ...flags, "-o", image, source, ...libraries,
		], { cwd: out, stdio: "inherit" });
		chmodSync(join(out, image), 0o755);
	}
}
