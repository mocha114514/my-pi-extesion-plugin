import { spawn } from "node:child_process";

/** Launch the default browser for a local file. Resolve when the launcher starts or fails to spawn. */
export function openInBrowser(filePath: string): Promise<boolean> {
	const [command, args] = process.platform === "win32"
		// Avoid cmd.exe: it would parse path metacharacters as shell syntax.
		? ["rundll32", ["url.dll,FileProtocolHandler", filePath]]
		: [process.platform === "darwin" ? "open" : "xdg-open", [filePath]];

	return new Promise((resolve) => {
		try {
			const child = spawn(command, args, {
				cwd: "/",
				detached: true,
				stdio: "ignore",
				windowsHide: true,
			});
			child.once("spawn", () => {
				child.unref();
				resolve(true);
			});
			child.once("error", () => resolve(false));
		} catch {
			resolve(false);
		}
	});
}
