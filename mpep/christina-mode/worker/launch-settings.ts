import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChristinaConfig } from "../config.ts";
import { THINKING_SUFFIXES, type LaunchModelIdentity, type ModelDescriptor } from "./types.ts";

/** Explicit per-worker launch overrides selected when creating a worker. */
export interface WorkerLaunchOverrides {
	model?: string;
	thinking?: string;
}

/** Immutable slot defaults, not the worker's last observed settings. */
export interface LaunchDefaults {
	/** Raw reference kept for slots predating structured model identities. */
	model?: string;
	provider?: string;
	modelId?: string;
	thinking?: string;
	/** Per-worker model override pinned at creation; takes precedence over config.model. */
	modelOverride?: string;
	/** Per-worker thinking override pinned at creation; takes precedence over config.thinking. */
	thinkingOverride?: string;
}

function nonempty(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function createLaunchDefaults(
	model?: string,
	provider?: string,
	modelId?: string,
	thinking?: string,
	overrides?: WorkerLaunchOverrides,
): LaunchDefaults {
	const modelOverride = nonempty(overrides?.model);
	const thinkingOverride = nonempty(overrides?.thinking);
	const base: LaunchDefaults = provider && modelId ? { provider, modelId, thinking } : { model, thinking };
	if (modelOverride) base.modelOverride = modelOverride;
	if (thinkingOverride) base.thinkingOverride = thinkingOverride;
	return base;
}

export function readLaunchDefaults(raw: unknown, fallback: LaunchDefaults): LaunchDefaults {
	if (!raw || typeof raw !== "object") return { ...fallback };
	const saved = raw as Record<string, unknown>;
	const model = nonempty(saved.model);
	const provider = nonempty(saved.provider);
	const modelId = nonempty(saved.modelId);
	const thinking = nonempty(saved.thinking);
	const modelOverride = nonempty(saved.modelOverride);
	const thinkingOverride = nonempty(saved.thinkingOverride);
	// A saved record with an empty selection must not adopt today's foreground
	// selection on wake. Only missing legacy records use the fallback.
	return createLaunchDefaults(model, provider, modelId, thinking, {
		model: modelOverride,
		thinking: thinkingOverride,
	});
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

export function selectWorkerLaunchSettings(
	config: Pick<ChristinaConfig, "model" | "thinking">,
	defaults: LaunchDefaults,
	catalog: readonly ModelDescriptor[] = [],
) {
	// Per-worker creation overrides stay pinned for the lifetime of the slot;
	// otherwise fall back to the default config entry (first configured item), then foreground defaults.
	const override = nonempty(defaults.modelOverride) ?? nonempty(config.model);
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
		suffix = parsed.suffix;
		// The child may know a longer provider prefix or a literal ID that is
		// absent here. Use the catalog only for a best-effort description.
		const matches = exact.length > 0 || !suffix ? exact : exactModels(parsed.base, catalog);
		catalogMatch = matches.length === 1 ? matches[0] : undefined;
	} else if (defaults.provider && defaults.modelId) {
		target = {
			kind: "structured",
			model: `${defaults.provider}/${defaults.modelId}`,
			provider: defaults.provider,
			modelId: defaults.modelId,
		};
	}
	const explicitThinking = nonempty(defaults.thinkingOverride) ?? nonempty(config.thinking);
	return {
		target,
		catalogMatch,
		thinking: explicitThinking ?? suffix ?? defaults.thinking,
		// When the raw reference may carry a suffix, let Pi interpret it. An
		// implicit --thinking would override it and can change custom ID parsing.
		thinkingArg: explicitThinking ?? (suffix === undefined ? defaults.thinking : undefined),
	};
}

/** Descriptive settings only; a raw catalog match is never a launch binding. */
export function resolveLaunchSettings(
	config: Pick<ChristinaConfig, "model" | "thinking">,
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

/** Called at creation, not when the foreground session first enabled christina. */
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
