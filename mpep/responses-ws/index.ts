import { join } from "node:path";
import { registerSessionResourceCleanup, type Api, type Model, type StreamOptions } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { t } from "../shared/i18n/index.ts";
import { loadWsRules, type WsRules } from "./config.ts";
import { createWsFetch } from "./fetch-adapter.ts";
import { installResponsesOverlay } from "./provider-overlay.ts";
import { ResponsesWsPool } from "./ws-client.ts";

const RESPONSES_API = "openai-responses";

/** A model's private transport flag never changes its native API identity. */
export function shouldUseWs(model: Model<Api>, rules: WsRules): boolean {
    return model.api === RESPONSES_API && rules.enabled(model.provider, model.id);
}

export default function responsesWsExtension(pi: ExtensionAPI): void {
    if (!isPluginEnabled("responses-ws")) return;

    let disposeSession: (() => void) | undefined;
    pi.on("session_start", async (_event, ctx) => {
        disposeSession?.();
        const sessionId = ctx.sessionManager.getSessionId();
        const pool = new ResponsesWsPool();
        const overlays: (() => void)[] = [];
        let active = true;
        const closePool = () => {
            if (!active) return;
            active = false;
            unregisterCleanup();
            pool.dispose();
        };
        const unregisterCleanup = registerSessionResourceCleanup((ownerId) => {
            // SDK dispose invalidates the extension API before closing session resources.
            if (ownerId === undefined || ownerId === sessionId) closePool();
        });
        disposeSession = () => {
            closePool();
            for (const dispose of overlays) dispose();
        };

        let rules: WsRules;
        try {
            // Only read transport flags; Pi still resolves endpoints, credentials and headers.
            rules = await loadWsRules(join(getAgentDir(), "models.json"));
        } catch (error) {
            if (!active) return;
            ctx.ui.notify(t("responsesWs.configFailed", {
                error: error instanceof Error ? error.message : "Invalid transport configuration",
            }), "error");
            return;
        }
        if (!active) return;
        const matches = (model: Model<Api>) => shouldUseWs(model, rules);
        const withTransport = <Options extends StreamOptions>(model: Model<Api>, options: Options | undefined) => {
            if (!active || options?.transport === "sse" || !matches(model)) return options;

            const hookAbort = new AbortController();
            const transportSignal = options?.signal
                ? AbortSignal.any([options.signal, hookAbort.signal])
                : hookAbort.signal;
            const onResponse = options?.onResponse;
            return {
                ...options,
                // Release an unread lease on hook failure without treating it as a caller abort.
                onResponse: onResponse && (async (...args: Parameters<typeof onResponse>) => {
                    try {
                        await onResponse(...args);
                    } catch (error) {
                        hookAbort.abort();
                        throw error;
                    }
                }),
                fetch: createWsFetch(pool, {
                    provider: model.provider,
                    // Prompt-cache policy does not govern transport reuse.
                    sessionId: options?.sessionId ?? sessionId,
                    env: options?.env,
                    signal: transportSignal,
                    timeoutMs: options?.timeoutMs,
                    websocketConnectTimeoutMs: options?.websocketConnectTimeoutMs,
                }, options?.fetch),
            } as Options;
        };

        for (const providerId of rules.providers) {
            try {
                const result = installResponsesOverlay(pi, ctx.modelRegistry, providerId, "ws", matches, withTransport);
                if (result.status === "installed") overlays.push(result.dispose);
                else if (result.status === "conflict") ctx.ui.notify(t("responsesWs.conflict", { provider: providerId }), "warning");
                else ctx.ui.notify(t("responsesWs.noModel", { provider: providerId }), "warning");
            } catch {
                ctx.ui.notify(t("responsesWs.installFailed", { provider: providerId }), "error");
            }
        }
    });

    // Reload emits shutdown while unregisterProvider is still safe to use.
    pi.on("session_shutdown", () => {
        disposeSession?.();
        disposeSession = undefined;
    });
}
