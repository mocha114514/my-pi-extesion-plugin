import { join } from "node:path";
import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import {
    getAgentDir,
    type ExtensionAPI,
    type ModelRegistry,
    type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { t } from "../shared/i18n/index.ts";
import { loadWsRules, type WsRules } from "./config.ts";
import { createWsFetch } from "./fetch-adapter.ts";
import { ResponsesWsPool } from "./ws-client.ts";

const RESPONSES_API = "openai-responses";

/** A model's private transport flag never changes its native API identity. */
export function shouldUseWs(model: Model<Api>, rules: WsRules): boolean {
    return model.api === RESPONSES_API && rules.enabled(model.provider, model.id);
}

/** Register a stream-only overlay; Pi keeps ownership of the underlying provider and catalog. */
export default function responsesWsExtension(pi: ExtensionAPI): void {
    if (!isPluginEnabled("responses-ws")) return;

    let pool: ResponsesWsPool | undefined;
    let registry: ModelRegistry | undefined;
    const installed = new Map<string, NonNullable<ReturnType<ModelRegistry["getRegisteredProviderConfig"]>>>();
    let generation = 0;

    const dispose = () => {
        generation++;
        pool?.dispose();
        pool = undefined;
        if (registry) {
            for (const [providerId, registered] of installed) {
                // Pi replaces the config object even when another extension merges
                // new fields into it. Do not unregister that other extension's work.
                if (registry.getRegisteredProviderConfig(providerId) === registered) {
                    pi.unregisterProvider(providerId);
                }
            }
        }
        installed.clear();
        registry = undefined;
    };

    pi.on("session_start", async (_event, ctx) => {
        dispose();
        const startupGeneration = generation;
        let rules: WsRules;
        try {
            // Only read transport flags. Pi remains responsible for resolving
            // credentials, endpoints, model metadata, and effective headers.
            rules = await loadWsRules(join(getAgentDir(), "models.json"));
        } catch (error) {
            if (startupGeneration !== generation) return;
            ctx.ui.notify(t("responsesWs.configFailed", {
                error: error instanceof Error ? error.message : "Invalid transport configuration",
            }), "error");
            return;
        }
        // A shutdown or newer startup can supersede the asynchronous file
        // read. Never install a late wrapper into a closed/stale context.
        if (startupGeneration !== generation || rules.providers.size === 0) return;
        registry = ctx.modelRegistry;

        const transport = new ResponsesWsPool();
        pool = transport;

        for (const providerId of rules.providers) {
            if (registry.getRegisteredProviderConfig(providerId) ||
                registry.getRegisteredNativeProvider(providerId)) {
                ctx.ui.notify(t("responsesWs.conflict", { provider: providerId }), "error");
                continue;
            }

            const original = registry.getProvider(providerId);
            if (!original?.getModels().some((model) => shouldUseWs(model, rules))) {
                ctx.ui.notify(t("responsesWs.noModel", { provider: providerId }), "warning");
                continue;
            }

            const sessionManager = ctx.sessionManager;
            const streamSimple = original.streamSimple.bind(original);
            const withTransport = (
                model: Model<Api>,
                options: SimpleStreamOptions | undefined,
            ): SimpleStreamOptions | undefined => {
                if (pool !== transport || options?.transport === "sse" || !shouldUseWs(model, rules)) {
                    return options;
                }
                const hookAbort = new AbortController();
                const transportSignal = options?.signal
                    ? AbortSignal.any([options.signal, hookAbort.signal])
                    : hookAbort.signal;
                const originalOnResponse = options?.onResponse;
                return {
                    ...options,
                    // Pi has not consumed the body during this hook. Release the
                    // unread lease on failure without turning the hook error into
                    // a caller abort in Pi's stream handling.
                    onResponse: originalOnResponse && (async (response, requestedModel) => {
                        try {
                            await originalOnResponse(response, requestedModel);
                        } catch (error) {
                            hookAbort.abort();
                            throw error;
                        }
                    }),
                    fetch: createWsFetch(transport, {
                        provider: model.provider,
                        // Prompt-cache policy does not govern transport reuse.
                        sessionId: options?.sessionId ?? sessionManager.getSessionId(),
                        env: options?.env,
                        signal: transportSignal,
                        timeoutMs: options?.timeoutMs,
                        websocketConnectTimeoutMs: options?.websocketConnectTimeoutMs,
                    }, options?.fetch),
                };
            };

            // Keep only the existing streaming implementation (including provider-
            // specific wrappers). Register no catalog/auth data, so a later refresh
            // can rebuild models.json over Pi's original base, not a stale snapshot.
            const overlay = {
                api: RESPONSES_API,
                streamSimple: (model, context, options) => streamSimple(model, context, withTransport(model, options)),
            } satisfies ProviderConfig;
            try {
                pi.registerProvider(providerId, overlay);
                const registered = registry.getRegisteredProviderConfig(providerId);
                if (!registered || registered.streamSimple !== overlay.streamSimple || !registry.getProvider(providerId)) {
                    throw new Error("Responses WS stream overlay could not be installed.");
                }
                installed.set(providerId, registered);
            } catch {
                const registered = registry.getRegisteredProviderConfig(providerId);
                if (registered?.streamSimple === overlay.streamSimple) pi.unregisterProvider(providerId);
                ctx.ui.notify(t("responsesWs.installFailed", { provider: providerId }), "error");
            }
        }
    });

    // Pi emits shutdown before invalidating the old extension context on reload.
    // Dispose here, not in a process-wide exit handler or global fetch patch.
    pi.on("session_shutdown", dispose);
}
