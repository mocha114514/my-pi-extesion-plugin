import { join } from "node:path";
import {
    getAgentDir,
    type ExtensionAPI,
    type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { getLocale, t } from "../shared/i18n/index.ts";
import { CitationCollector, type MpepWebSearchTextContent } from "./citations.ts";
import {
    emptySearchRules,
    loadSearchRules,
    type SearchRules,
} from "./config.ts";
import { injectWebSearch, shouldUseOfficialSearch } from "./payload.ts";
import { installSearchRouting } from "./request-routing.ts";

export default function responsesOfficialSearchExtension(pi: ExtensionAPI): void {
    if (!isPluginEnabled("responses-OpenAI-offical-search")) return;

    let rules: SearchRules = emptySearchRules();
    let sessionId: string | undefined;
    let generation = 0;
    const collectors = new Map<string, CitationCollector>();
    type Installed = Extract<ReturnType<typeof installSearchRouting>, { status: "installed" }>;
    const routing = new Map<string, Installed>();
    const warned = new Set<string>();
    const inactiveRules = emptySearchRules();

    const clearCitations = () => {
        for (const collector of collectors.values()) collector.clear();
        collectors.clear();
    };

    const reset = () => {
        generation++;
        rules = inactiveRules;
        sessionId = undefined;
        clearCitations();
        for (const installation of routing.values()) installation.dispose();
        routing.clear();
        warned.clear();
    };

    const syncSession = (ctx: ExtensionContext) => {
        const currentId = ctx.sessionManager.getSessionId();
        if (sessionId === currentId) return;
        clearCitations();
        sessionId = currentId;
    };

    const collectorKey = (provider: string, model: string) =>
        JSON.stringify([provider, model]);

    pi.on("session_start", async (_event, ctx) => {
        reset();
        const startupGeneration = generation;
        try {
            const loaded = await loadSearchRules(join(getAgentDir(), "models.json"));
            // A newer startup or shutdown can supersede the asynchronous read.
            if (startupGeneration !== generation) return;
            rules = loaded;
            sessionId = ctx.sessionManager.getSessionId();
        } catch (error) {
            if (startupGeneration !== generation) return;
            ctx.ui.notify(t("responsesSearch.configFailed", {
                error: error instanceof Error ? error.message : "Invalid search configuration",
            }), "error");
        }
    });

    pi.on("before_agent_start", (_event, ctx) => {
        // After other extensions register providers, but before Pi resolves a virtual route.
        const installedGeneration = generation;
        for (const providerId of rules.providers) {
            const previous = routing.get(providerId);
            if (previous?.isCurrent()) continue;
            previous?.dispose();
            routing.delete(providerId);
            try {
                const result = installSearchRouting(pi, ctx.modelRegistry, providerId,
                    () => generation === installedGeneration ? rules : inactiveRules);
                if (result.status === "installed") routing.set(providerId, result);
                else if (result.status === "conflict" && !warned.has(providerId)) {
                    warned.add(providerId);
                    ctx.ui.notify(getLocale() === "zh-CN"
                        ? `Responses 网页搜索已跳过 ${providerId}：该提供商由其他扩展注册，未修改其注册。`
                        : `Responses web search skipped ${providerId}: another extension owns this provider. Its registration was left unchanged.`, "warning");
                }
            } catch {
                ctx.ui.notify(getLocale() === "zh-CN"
                    ? `无法为 ${providerId} 启用 Responses 网页搜索。`
                    : `Could not enable Responses web search for ${providerId}.`, "error");
            }
        }
    });

    pi.on("context", (event) => {
        let changed = false;
        const messages = event.messages.map((message) => {
            if (message.role !== "assistant") return message;
            let restored = false;
            const content = message.content.map((block) => {
                if (block.type !== "text") return block;
                const { mpepWebSearch, ...text } = block as MpepWebSearchTextContent;
                if (typeof mpepWebSearch?.sourceText !== "string") return block;
                restored = true;
                return { ...text, text: mpepWebSearch.sourceText };
            });
            if (!restored) return message;
            changed = true;
            // Keep textSignature paired with the original provider text. Only the request
            // transcript changes; displayed and persisted citations stay intact.
            return { ...message, content };
        });
        return changed ? { messages } : undefined;
    });

    pi.on("provider_stream_event", (event, ctx) => {
        syncSession(ctx);
        if (!routing.get(event.provider)?.isCurrent() || !shouldUseOfficialSearch({
            api: event.api,
            provider: event.provider,
            id: event.model,
        }, rules)) return;

        // Raw event ownership stays with the adapter. Capture only citation data;
        // never rewrite the event, the native parser, or the response stream.
        const key = collectorKey(event.provider, event.model);
        let collector = collectors.get(key);
        if (!collector) {
            collector = new CitationCollector(t("responsesSearch.sources"));
            collectors.set(key, collector);
        }
        collector.observe(event.data);
    });

    pi.on("message_end", (event, ctx) => {
        syncSession(ctx);
        const message = event.message;
        if (message.role !== "assistant" || !shouldUseOfficialSearch({
            api: message.api,
            provider: message.provider,
            id: message.model,
        }, rules)) return;

        const collector = collectors.get(collectorKey(message.provider, message.model));
        const patched = collector?.apply(message);
        return patched ? { message: patched } : undefined;
    });

    // Request-local records must not survive an ended/aborted run or reload.
    pi.on("agent_end", clearCitations);
    pi.on("session_shutdown", reset);
}
