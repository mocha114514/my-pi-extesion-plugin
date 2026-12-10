import type { Model, Provider, StreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";

export type ResponsesOptionsOverlay = <Options extends StreamOptions>(
    model: Model<string>, options: Options | undefined,
) => Options | undefined;

type Feature = "ws" | "search";
interface Overlay {
    provider: Provider;
    features: Map<Feature, ResponsesOptionsOverlay>;
}

type Installation =
    | { status: "installed"; isCurrent(): boolean; dispose(): void }
    | { status: "conflict" | "no-model" };

// Pi can import this module separately for each extension. Only wrappers created by
// MPEP may share these slots, and each registry has independent registrations.
const key = Symbol.for("mpep.responses.provider-overlays.v1");
const shared = globalThis as typeof globalThis & { [key]?: WeakMap<ModelRegistry, Map<string, Overlay>> };
const overlays = shared[key] ??= new WeakMap();

function wrapProvider(base: Provider, features: Overlay["features"]): Provider {
    const optionsFor = <Options extends StreamOptions>(model: Model<string>, options: Options | undefined) => {
        for (const transform of features.values()) options = transform(model, options);
        return options;
    };
    return {
        ...base,
        id: base.id,
        name: base.name,
        baseUrl: base.baseUrl,
        headers: base.headers,
        auth: base.auth,
        refreshModelsAuth: base.refreshModelsAuth,
        // Keep the original live catalog and method receivers, not a snapshot of its models.
        getModels: base.getModels.bind(base),
        getAllModels: base.getAllModels?.bind(base),
        refreshModels: base.refreshModels?.bind(base),
        filterModels: base.filterModels?.bind(base),
        filterAllModels: base.filterAllModels?.bind(base),
        fetchDeferred: base.fetchDeferred?.bind(base),
        cancelDeferred: base.cancelDeferred?.bind(base),
        generateImages: base.generateImages?.bind(base),
        classify: base.classify?.bind(base),
        stream: (model, context, options) => base.stream(model, context, optionsFor(model, options)),
        streamSimple: (model, context, options) => base.streamSimple(model, context, optionsFor(model, options)),
    };
}

/** Share a native provider wrapper without replacing or modifying external registrations. */
export function installResponsesOverlay(
    pi: ExtensionAPI,
    registry: ModelRegistry,
    providerId: string,
    feature: Feature,
    matches: (model: Model<string>) => boolean,
    transform: ResponsesOptionsOverlay,
): Installation {
    let entries = overlays.get(registry);
    if (!entries) overlays.set(registry, entries = new Map());
    let entry = entries.get(providerId);
    const native = registry.getRegisteredNativeProvider(providerId);
    if (entry && entry.provider !== native) {
        entries.delete(providerId);
        entry = undefined;
    }
    if (registry.getRegisteredProviderConfig(providerId) || (native && !entry) || entry?.features.has(feature)) {
        return { status: "conflict" };
    }
    const current = registry.getProvider(providerId);
    if (!current?.getModels().some(matches)) return { status: "no-model" };

    if (!entry) {
        const features: Overlay["features"] = new Map();
        const provider = wrapProvider(current, features);
        try {
            pi.registerProvider(provider);
            if (registry.getRegisteredNativeProvider(providerId) !== provider) {
                throw new Error("Responses provider wrapper was not registered");
            }
        } catch (error) {
            if (registry.getRegisteredNativeProvider(providerId) === provider) pi.unregisterProvider(providerId);
            throw error;
        }
        entry = { provider, features };
        entries.set(providerId, entry);
    }
    const { provider, features } = entry;
    features.set(feature, transform);
    const isCurrent = () => registry.getRegisteredNativeProvider(providerId) === provider;
    return {
        status: "installed",
        isCurrent,
        dispose() {
            if (features.get(feature) !== transform) return;
            features.delete(feature);
            if (features.size > 0) return;
            if (entries.get(providerId)?.provider === provider) entries.delete(providerId);
            if (isCurrent()) pi.unregisterProvider(providerId);
        },
    };
}
