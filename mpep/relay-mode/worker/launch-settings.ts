import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RelayConfig } from "../config.ts";
import { THINKING_SUFFIXES, type LaunchModelIdentity, type ModelDescriptor } from "./types.ts";

/** Immutable slot defaults, not the worker's last observed settings. */
export interface LaunchDefaults {
	/** Raw reference kept for slots predating structured model identities. */
	model?: string;
	provider?: string;
	modelId?: string;
	thinking?: string;
}

function nonempty(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function createLaunchDefaults(model?: string, provider?: string, modelId?: string, thinking?: string): LaunchDefaults {
	return provider && modelId ? { provider, modelId, thinking } : { model, thinking };
}

export function readLaunchDefaults(raw: unknown, fallback: LaunchDefaults): LaunchDefaults {
	if (!raw || typeof raw !== "object") return { ...fallback };
	const saved = raw as Record<string, unknown>;
	const model = nonempty(saved.model);
	const provider = nonempty(saved.provider);
	const modelId = nonempty(saved.modelId);
	const thinking = nonempty(saved.thinking);
	// A saved record with an empty selection must not adopt today's foreground
	// selection on wake. Only missing legacy records use the fallback.
	return createLaunchDefaults(model, provider, modelId, thinking);
}

export function splitThinkingSuffix(spec: string): { base: string; suffix?: string } {
	const idx = spec.lastIndexOf(":");
	if (idx === -1) return { base: spec.trim() };
	const suffix = spec.slice(idx + 1).trim();
	const base = spec.slice(0, idx).trim();
	return base && THINKING_SUFFIXES.has(suffix) ? { base, suffix } : { base: spec.trim() };
}

export type LaunchModelTarget =
	| { kind: "raw"; model: string }
	| { kind: "structured"; model: string; provider: string; modelId: string };

function exactModels(reference: string, catalog: readonly ModelDescriptor[]): ModelDescriptor[] {
	const lower = reference.toLowerCase();
	return catalog.filter(({ provider, id }) => id.toLowerCase() === lower || `${provider}/${id}`.toLowerCase() === lower);
}

function canTreatAsLiteralModel(reference: string, exact: readonly ModelDescriptor[], catalog: readonly ModelDescriptor[]): boolean {
	if (exact.length === 0) return false;
	const lower = reference.toLowerCase();
	const slash = lower.indexOf("/");
	if (slash === -1) return true;

	// A gateway's slash-bearing bare ID can lose to Pi's provider-first parse,
	// even when the named provider is known only to the child. For qualified
	// IDs, respect a known first-segment provider before considering longer ones.
	const prefix = lower.slice(0, slash);
	const hasInferredProvider = catalog.some(({ provider }) => provider.toLowerCase() === prefix);
	return exact.some(({ provider, id }) =>
		(!hasInferredProvider || provider.toLowerCase() === prefix) && `${provider}/${id}`.toLowerCase() === lower,
	);
}

export function selectWorkerLaunchSettings(
	config: Pick<RelayConfig, "model" | "thinking">,
	defaults: LaunchDefaults,
	catalog: readonly ModelDescriptor[] = [],
) {
	const override = nonempty(config.model);
	const raw = override ?? (defaults.provider && defaults.modelId ? undefined : nonempty(defaults.model));
	let target: LaunchModelTarget | undefined;
	let catalogMatch: ModelDescriptor | undefined;
	let suffix: string | undefined;
	if (raw) {
		// A raw reference belongs to the child's Pi resolver. The foreground
		// catalog is not authoritative for provider choice or credential scope.
		target = { kind: "raw", model: raw };
		const exact = exactModels(raw, catalog);
		const parsed = splitThinkingSuffix(raw);
		if (parsed.suffix && !canTreatAsLiteralModel(raw, exact, catalog)) suffix = parsed.suffix;
		const matches = suffix ? exactModels(parsed.base, catalog) : exact;
		catalogMatch = matches.length === 1 ? matches[0] : undefined;
	} else if (defaults.provider && defaults.modelId) {
		target = {
			kind: "structured",
			model: `${defaults.provider}/${defaults.modelId}`,
			provider: defaults.provider,
			modelId: defaults.modelId,
		};
	}
	return {
		target,
		catalogMatch,
		thinking: config.thinking ?? suffix ?? defaults.thinking,
		// When the raw reference may carry a suffix, let Pi interpret it. An
		// implicit --thinking would override it and can change custom ID parsing.
		thinkingArg: config.thinking ?? (suffix === undefined ? defaults.thinking : undefined),
	};
}

/** Descriptive settings only; a raw catalog match is never a launch binding. */
export function resolveLaunchSettings(
	config: Pick<RelayConfig, "model" | "thinking">,
	defaults: LaunchDefaults,
	catalog: readonly ModelDescriptor[] = [],
) {
	const { target, catalogMatch, thinking } = selectWorkerLaunchSettings(config, defaults, catalog);
	return {
		model: target?.model,
		provider: target?.kind === "structured" ? target.provider : catalogMatch?.provider,
		modelId: target?.kind === "structured" ? target.modelId : catalogMatch?.id,
		thinking,
	};
}

/** Called at creation, not when the foreground session first enabled relay. */
export function sampleForegroundLaunch(ctx: ExtensionContext, pi: ExtensionAPI) {
	const model: LaunchModelIdentity | undefined = ctx.model;
	const registry = ctx.modelRegistry;
	const catalog: ModelDescriptor[] = (registry?.getAll?.() ?? []).map((entry) => ({
		provider: entry.provider,
		id: entry.id,
		authenticated: registry?.hasConfiguredAuth?.(entry) ?? true,
	}));
	return {
		model: model ? `${model.provider}/${model.id}` : undefined,
		provider: model?.provider,
		modelId: model?.id,
		thinking: pi.getThinkingLevel?.() ?? "off",
		catalog,
	};
}

/** A runtime credential source alone is not proof that it contains this CLI key. */
export async function verifyForegroundApiKey(
	registry: Pick<ExtensionContext["modelRegistry"], "getProviderAuthStatus" | "getApiKeyForProvider"> | undefined,
	provider: string,
	apiKey: string,
): Promise<boolean> {
	try {
		if (registry?.getProviderAuthStatus?.(provider)?.source !== "runtime") return false;
		const current = await registry.getApiKeyForProvider?.(provider);
		return current === apiKey && registry.getProviderAuthStatus?.(provider)?.source === "runtime";
	} catch {
		return false;
	}
}
