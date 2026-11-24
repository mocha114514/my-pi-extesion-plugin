import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { AgentSession, getPackageDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type Prompt = (...args: unknown[]) => Promise<unknown>;
interface LiveSession { sessionManager: unknown; prompt: Prompt }
interface Observer { enter(): void; leave(): void }

const GATES_SLOT = Symbol.for("mpep.relay-mode.legacy-prompt-gates.v1");
const globals = globalThis as unknown as Record<symbol, unknown>;
const gates = (globals[GATES_SLOT] ??= new WeakMap<LiveSession, PromptGate>()) as WeakMap<LiveSession, PromptGate>;

type PreflightCallback = (...result: unknown[]) => void;
type PromptOptions = { preflightResult?: PreflightCallback };

function observePreflight(options: PromptOptions | undefined, settle: () => void): PromptOptions {
	const callback = options?.preflightResult;
	let observed: PromptOptions | undefined;
	const preflightResult: PreflightCallback = function (this: unknown, ...result) {
		settle();
		if (callback) Reflect.apply(callback, this === observed ? options : this, result);
	};
	if (!options) return { preflightResult };

	// A shadow object lets us override even a frozen callback without mutating
	// the caller's options. Other reads retain their original receiver, which
	// matters for inherited getters (including ones that use private fields).
	const descriptors = Object.getOwnPropertyDescriptors(options);
	const shadow = Object.create(Object.getPrototypeOf(options), {
		...descriptors,
		preflightResult: {
			value: preflightResult, writable: true, configurable: true,
			enumerable: descriptors.preflightResult?.enumerable ?? true,
		},
	}) as PromptOptions;
	observed = new Proxy(shadow, {
		get(target, key) {
			return Reflect.get(key === "preflightResult" ? target : options, key);
		},
	});
	return observed;
}

class PromptGate {
	private readonly observers = new Set<Observer>();
	private pending = 0;
	private pins = 0;
	private readonly original: Prompt;
	private readonly own?: PropertyDescriptor;
	private readonly session: LiveSession;

	constructor(session: LiveSession) {
		this.session = session;
		this.original = session.prompt;
		this.own = Object.getOwnPropertyDescriptor(session, "prompt");
		Object.defineProperty(session, "prompt", { configurable: true, writable: true, value: this.observed });
	}

	private readonly observed: Prompt = (() => {
		const gate = this;
		return async function (this: LiveSession, ...args: unknown[]) {
			if (this !== gate.session) return gate.original.apply(this, args);
			if (gate.pending++ === 0) for (const observer of gate.observers) gate.notify(observer, "enter");
			let settled = false;
			const settle = () => {
				if (settled) return;
				settled = true;
				if (--gate.pending === 0) for (const observer of gate.observers) gate.notify(observer, "leave");
				gate.restoreIfIdle();
			};
			try {
				// Where supported Pi invokes this per-prompt callback before the
				// agent run. Older hosts ignore it: the actual promise is the fallback.
				const options = args[1] as PromptOptions | undefined;
				if (options === undefined || (options !== null && typeof options === "object")) {
					args[1] = observePreflight(options, settle);
				}
				return await gate.original.apply(this, args);
			} finally { settle(); }
		};
	})();

	private notify(observer: Observer, event: keyof Observer): void {
		try { observer[event](); }
		catch { /* Relay observation cannot prevent or change the host's prompt. */ }
	}

	static isInstalled(gate: PromptGate, session: LiveSession): boolean {
		return session.prompt === gate.observed;
	}

	observe(observer: Observer): (reload?: boolean) => (() => void) | undefined {
		this.observers.add(observer);
		if (this.pending) this.notify(observer, "enter");
		return (reload = false) => {
			if (!this.observers.delete(observer)) return;
			if (!reload) {
				this.restoreIfIdle();
				return;
			}
			// Keep counting prompts between the departing and arriving runners.
			this.pins++;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				this.pins--;
				this.restoreIfIdle();
			};
		};
	}

	private restoreIfIdle(): void {
		if (this.pending || this.pins || this.observers.size) return;
		if (gates.get(this.session) === this) gates.delete(this.session);
		if (this.session.prompt !== this.observed) return;
		if (this.own) Object.defineProperty(this.session, "prompt", this.own);
		else Reflect.deleteProperty(this.session, "prompt");
	}
}

/** The temporary getter probe never yields and captures only the actual
 * AgentSession driving this context's SessionManager. */
export function observeLegacyPrompt(
	ctx: ExtensionContext, enter: () => void, leave: () => void,
): ReturnType<PromptGate["observe"]> | undefined {
	const prototypes: object[] = [AgentSession.prototype];
	try {
		if (dirname(process.argv[1] ?? "").endsWith("bundle")) {
			const root = getPackageDir();
			const bundled = createRequire(join(root, "package.json"))(join(root, "dist", "bundle", "index.js"));
			if (bundled.AgentSession?.prototype) prototypes.push(bundled.AgentSession.prototype);
		}
	} catch { /* Unsupported host: event-based passive fallback remains available. */ }
	const manager = ctx.sessionManager;
	for (const proto of new Set(prototypes)) {
		const descriptor = Object.getOwnPropertyDescriptor(proto, "isIdle");
		if (!descriptor?.configurable || !descriptor.get) continue;
		const get = descriptor.get;
		const capture: { live?: LiveSession } = {};
		try {
			Object.defineProperty(proto, "isIdle", { ...descriptor, get(this: LiveSession) {
				if (this.sessionManager === manager) capture.live = this;
				return get.call(this);
			} });
			try { ctx.isIdle(); } finally { Object.defineProperty(proto, "isIdle", descriptor); }
			const session = capture.live;
			if (!session || typeof session.prompt !== "function") continue;
			let gate = gates.get(session);
			if (!gate || !PromptGate.isInstalled(gate, session)) {
				gate = new PromptGate(session);
				gates.set(session, gate);
			}
			return gate.observe({ enter, leave });
		} catch { /* Do not compromise a third-party or frozen session object. */ }
	}
	return undefined;
}
