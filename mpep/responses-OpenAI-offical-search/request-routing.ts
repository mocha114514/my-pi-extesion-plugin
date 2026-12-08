import type { ExtensionAPI, ModelRegistry, ProviderConfig } from "@earendil-works/pi-coding-agent";
import type { SearchRules } from "./config.ts";
import { injectWebSearch, shouldUseOfficialSearch } from "./payload.ts";

const RESPONSES_API = "openai-responses";
type StreamSimple = NonNullable<ProviderConfig["streamSimple"]>;
type StreamSlot = { streamSimple?: StreamSimple };

/** Decorate the request callback that receives the routed model, not the session selection. */
function withSearch(delegate: StreamSimple, getRules: () => SearchRules): StreamSimple {
    return (model, context, options) => {
        const originalOnPayload = options?.onPayload;
        // Pi's agent requests supply this hook. Leave auxiliary SDK calls that
        // omit it (such as compaction summaries) on their existing path.
        if (!originalOnPayload || !shouldUseOfficialSearch(model, getRules())) {
            return delegate(model, context, options);
        }
        return delegate(model, context, {
            ...options,
            onPayload: async (payload, requestedModel) => {
                const replacement = await originalOnPayload(payload, requestedModel);
                const finalized = replacement === undefined ? payload : replacement;
                return shouldUseOfficialSearch(requestedModel, getRules()) ? injectWebSearch(finalized) : finalized;
            },
        });
    };
}

/** Install request handling without changing the provider catalog or auth. */
export function installSearchRouting(
    pi: ExtensionAPI,
    registry: ModelRegistry,
    providerId: string,
    getRules: () => SearchRules,
): (() => void) | undefined {
    const config = registry.getRegisteredProviderConfig(providerId);
    const native = registry.getRegisteredNativeProvider(providerId);
    const slot: StreamSlot | undefined = config?.api === RESPONSES_API ? config : native;
    if (slot?.streamSimple) {
        // Pi 1.8.0's composer reads this callback at dispatch time. Keep the
        // registration object intact so an existing owner (notably Responses
        // WS) can still identify and dispose its own registration on reload.
        const previous = slot.streamSimple;
        const wrapped = withSearch(previous.bind(slot), getRules);
        if (!Reflect.set(slot, "streamSimple", wrapped)) return undefined;
        return () => {
            if (slot.streamSimple === wrapped) Reflect.set(slot, "streamSimple", previous);
        };
    }
    // Pi exposes one config stream slot, keyed to one API. Do not replace an
    // unrelated extension's configuration just to get a model-aware callback.
    if (config || native) return undefined;

    const provider = registry.getProvider(providerId);
    if (!provider?.getModels().some((model) => shouldUseOfficialSearch(model, getRules()))) return undefined;
    const wrapped = withSearch(provider.streamSimple.bind(provider), getRules);
    pi.registerProvider(providerId, { api: RESPONSES_API, streamSimple: wrapped });
    const owned = registry.getRegisteredProviderConfig(providerId);
    if (!owned || owned.streamSimple !== wrapped) return undefined;
    return () => {
        if (registry.getRegisteredProviderConfig(providerId) === owned) pi.unregisterProvider(providerId);
    };
}
