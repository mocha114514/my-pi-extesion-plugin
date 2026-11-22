import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import * as fs from "node:fs";

export interface PosixLeaseIdentity {
	kind: "linux-v1" | "darwin-v1";
	boot?: string;
	machine?: string;
	// Linux namespace identities are comparable only within the same kernel lifetime.
	namespace?: string;
}

const procMagic = 0x9fa0;
const sysfsMagic = 0x62656572;
const nsfsMagic = 0x6e736673;
// Initial namespace inodes reserved by Linux (include/linux/proc_ns.h).
const initialPid = 0xeffffffcn;
const initialUser = 0xeffffffdn;
const initialUts = 0xeffffffen;
const linuxBoot = "/proc/sys/kernel/random/boot_id";
const linuxFirmware = "/sys/class/dmi/id/product_uuid";
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digestPattern = /^[0-9a-f]{64}$/;

function digest(label: string, ...values: string[]): string {
	return createHmac("sha256", `mpep/posix-lease/${label}/v1`).update(values.join("\0")).digest("hex");
}

function uuid(value: string): string | undefined {
	const id = value.trim().toLowerCase();
	if (!uuidPattern.test(id)) return;
	// Reject placeholders with only the UUID version/variant bits populated.
	const hex = id.replaceAll("-", "");
	const payload = hex.slice(0, 12) + hex.slice(13, 16) + hex.slice(17);
	if (!/^([0-9a-f])\1+$/.test(payload)) return id;
}

function bootUuid(value: string): string | undefined {
	const id = uuid(value);
	return id?.[14] === "4" ? id : undefined;
}

function namespace(path: string): { dev: bigint; ino: bigint } {
	if (fs.statfsSync(path).type !== nsfsMagic) throw new Error("Not a Linux namespace file");
	return fs.statSync(path, { bigint: true });
}

function sameInode(a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }): boolean {
	return a.dev === b.dev && a.ino === b.ino;
}

function readLinuxBoot(): string | undefined {
	if (fs.statfsSync(linuxBoot).type !== procMagic) return;
	const boot = bootUuid(fs.readFileSync(linuxBoot, "utf8"));
	// A misbound /proc/sys/kernel/random/uuid changes on every read.
	if (boot && boot === bootUuid(fs.readFileSync(linuxBoot, "utf8"))) return digest("linux-boot", boot);
}

/** Clock domain of /proc/PID/stat start ticks, which use the reader's time namespace. */
export function readLinuxStartClock(): string | undefined {
	try {
		const time = namespace("/proc/self/ns/time");
		const offsets = "/proc/self/timens_offsets";
		// The offset file describes time_for_children, not necessarily the reader.
		if (!sameInode(time, namespace("/proc/self/ns/time_for_children")) || fs.statfsSync(offsets).type !== procMagic) return;
		const boottime = [...fs.readFileSync(offsets, "utf8").matchAll(/^boottime[ \t]+(-?\d+)[ \t]+(\d{1,9})[ \t]*$/gm)];
		if (boottime.length !== 1) return;
		const boot = readLinuxBoot();
		// Namespace inodes can be recycled; also bind the actual clock offset.
		if (boot) return digest("linux-start-clock", boot, `${time.dev}:${time.ino}`, boottime[0]![1]!, boottime[0]![2]!);
	} catch { /* Missing clock evidence cannot prove PID reuse. */ }
}

function readLinuxIdentity(): PosixLeaseIdentity {
	const identity: PosixLeaseIdentity = { kind: "linux-v1" };
	try {
		// NSpid's first entry is relative to the procfs mount. Require the
		// mount's PID view to match ours, not just a coincidentally equal PID.
		const status = "/proc/self/status";
		if (fs.statfsSync(status).type !== procMagic) return identity;
		const nspid = /^NSpid:[ \t]*(\d+)[ \t]*$/m.exec(fs.readFileSync(status, "utf8"));
		if (nspid?.[1] !== String(process.pid)) return identity;
		const boot = readLinuxBoot();
		if (!boot) return identity;
		const pid = namespace("/proc/self/ns/pid");
		const mnt = namespace("/proc/self/ns/mnt");
		const uts = namespace("/proc/self/ns/uts");
		const user = namespace("/proc/self/ns/user");
		identity.boot = boot;
		identity.namespace = digest("linux-namespaces", ...[pid, mnt, uts, user].map(({ dev, ino }) => `${dev}:${ino}`));

		// Never compare a container or chroot across boots, even if it
		// can see the host boot UUID or has a copy of the host machine-id.
		if (pid.ino !== initialPid || user.ino !== initialUser || uts.ino !== initialUts ||
			!sameInode(mnt, namespace("/proc/1/ns/mnt")) ||
			!sameInode(fs.statSync("/", { bigint: true }), fs.statSync("/proc/1/root", { bigint: true })) ||
			fs.statfsSync(linuxFirmware).type !== sysfsMagic) return identity;

		// A copied installation ID is not a machine witness without firmware
		// identity. Missing/permission-denied firmware means no cross-boot proof.
		const firmware = uuid(fs.readFileSync(linuxFirmware, "utf8"));
		const machine = fs.readFileSync("/etc/machine-id", "utf8").trim();
		if (firmware && /^[0-9a-f]{32}$/.test(machine) && !/^([0-9a-f])\1+$/.test(machine)) {
			identity.machine = digest("linux-machine", machine, firmware);
		}
	} catch { /* Unavailable evidence does not authorize recovery. */ }
	return identity;
}

const darwinOptions = {
	encoding: "utf8",
	timeout: 500,
	maxBuffer: 64 * 1024,
	stdio: "pipe",
	env: { LC_ALL: "C" },
} as const;
let darwinBoot: string | undefined;
let darwinMachine: string | undefined;

function readDarwinIdentity(): PosixLeaseIdentity {
	try {
		if (!darwinBoot) {
			const boot = bootUuid(execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], darwinOptions));
			if (boot) darwinBoot = digest("darwin-boot", boot);
		}
		if (darwinBoot && !darwinMachine) {
			const registry = execFileSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice", "-k", "IOPlatformUUID"], darwinOptions);
			const matches = [...registry.matchAll(/^[ \t|]*"IOPlatformUUID"[ \t]*=[ \t]*"([^"\r\n]+)"[ \t]*$/gm)];
			const machine = matches.length === 1 ? uuid(matches[0]![1]!) : undefined;
			if (machine) darwinMachine = digest("darwin-machine", machine);
		}
	} catch { /* No fallback to boot time, hostname, or a model identifier. */ }
	return { kind: "darwin-v1", boot: darwinBoot, machine: darwinMachine };
}

export function getPosixLeaseIdentity(): PosixLeaseIdentity | undefined {
	if (process.platform === "linux") return readLinuxIdentity();
	if (process.platform === "darwin") return readDarwinIdentity();
	return undefined;
}

/** Only the prior-boot result waives PID and writer-receipt checks. */
export function comparePosixLeaseIdentity(previous: unknown, current: PosixLeaseIdentity | undefined): "prior-boot" | "same-boot" | "unknown" {
	if (!previous || typeof previous !== "object" || !current?.boot) return "unknown";
	const old = previous as Partial<Record<keyof PosixLeaseIdentity, unknown>>;
	if (old.kind !== current.kind || typeof old.boot !== "string" || !digestPattern.test(old.boot)) return "unknown";
	if (old.machine !== undefined && old.machine !== current.machine) return "unknown";
	if (current.kind === "linux-v1" && (!current.namespace || typeof old.namespace !== "string" || !digestPattern.test(old.namespace))) return "unknown";
	if (old.boot === current.boot) {
		return old.namespace === current.namespace ? "same-boot" : "unknown";
	}
	return current.machine && old.machine === current.machine ? "prior-boot" : "unknown";
}
