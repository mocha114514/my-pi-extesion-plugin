import type { Model, StreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { installResponsesOverlay } from "../responses-ws/provider-overlay.ts";
import type { SearchRules } from "./config.ts";
import { injectWebSearch, shouldUseOfficialSearch } from "./payload.ts";

/** Decorate both stream paths using the physical model that Pi routed this request to. */
export function installSearchRouting(
    pi: ExtensionAPI,
    registry: ModelRegistry,
    providerId: string,
    getRules: () => SearchRules,
) {
    const matches = (model: Model<string>) => shouldUseOfficialSearch(model, getRules());
    return installResponsesOverlay(pi, registry, providerId, "search", matches,
        <Options extends StreamOptions>(model: Model<string>, options: Options | undefined) => {
            const onPayload = options?.onPayload;
            // The agent supplies this hook; leave auxiliary calls such as summaries alone.
            if (!onPayload || !matches(model)) return options;
            return {
                ...options,
                onPayload: async (...args: Parameters<typeof onPayload>) => {
                    const [payload, requestedModel] = args;
                    const replacement = await onPayload(...args);
                    const finalized = replacement === undefined ? payload : replacement;
                    return matches(requestedModel) ? injectWebSearch(finalized) : finalized;
                },
            } as Options;
        },
    );
}
