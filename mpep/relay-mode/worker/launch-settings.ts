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

/** Match the entire reference against known identities; neither side of `/` is necessarily a single segment. */
function exactModel(reference: string, catalog: readonly ModelDescriptor[]): ModelDescriptor | undefined {
	const text = reference.toLowerCase();
	const qualified = catalog.filter((entry) => `${entry.provider}/${entry.id}`.toLowerCase() === text);
	const raw = catalog.filter((entry) => entry.id.toLowerCase() === text);
	const named = qualified.sort((a, b) => b.provider.length - a.provider.length)[0];
	if (named && named.authenticated !== false) return named;
	const authenticated = raw.filter((entry) => entry.authenticated === true);
	return (authenticated.length === 1 ? authenticated[0] : undefined) ?? named ?? (raw.length === 1 ? raw[0] : undefined);
}

function resolveRawModel(model: string, catalog: readonly ModelDescriptor[]) {
	// A catalog model ending in `:high` (etc.) is a literal ID, not a suffix.
	// Only raw, non-exact references participate in suffix parsing.
	const literal = exactModel(model, catalog);
	const lower = model.toLowerCase();
	const hasLiteral = literal || catalog.some(({ provider, id }) =>
		id.toLowerCase() === lower || `${provider}/${id}`.toLowerCase() === lower,
	);
	const { base, suffix } = hasLiteral ? { base: model, suffix: undefined } : splitThinkingSuffix(model);
	const exact = base === model ? literal : exactModel(base, catalog);
	return {
		model: exact ? `${exact.provider}/${exact.id}` : base,
		provider: exact?.provider,
		modelId: exact?.id,
		suffix,
	};
}

export function resolveLaunchSettings(
	config: Pick<RelayConfig, "model" | "thinking">,
	defaults: LaunchDefaults,
	catalog: readonly ModelDescriptor[] = [],
) {
	const raw = config.model?.trim();
	const selection = raw
		? resolveRawModel(raw, catalog)
		: defaults.provider && defaults.modelId
			? { model: `${defaults.provider}/${defaults.modelId}`, provider: defaults.provider, modelId: defaults.modelId, suffix: undefined }
			: defaults.model ? resolveRawModel(defaults.model, catalog) : undefined;
	return {
		model: selection?.model,
		provider: selection?.provider,
		modelId: selection?.modelId,
		thinking: config.thinking ?? selection?.suffix ?? defaults.thinking,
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
