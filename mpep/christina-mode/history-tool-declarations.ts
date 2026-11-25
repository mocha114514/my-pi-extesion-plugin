const secretField = /^(?:authorization|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|credentials?|secrets?|(?:access[_-]?|refresh[_-]?|auth[_-]?|bearer[_-]?|session[_-]?)token)$/iu;
const sampleField = /^(?:default|const|enum|example|examples)$/u;

/** Redact obvious embedded payloads and credentials before pagination. Keep the
 * schema of a named secret parameter, but not its configured values or examples. */
function redactDeclarationValue(value: unknown, sensitive = false): unknown {
	if (typeof value === "string") {
		return value
			.replace(/data:[^\s;,]{0,128}(?:;[^\s;,]{0,128})*;base64,[a-z0-9+/=_-]+/giu, "[Base64 data omitted]")
			.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu, "[Private key omitted]")
			.replace(/\bauthorization\s*[:=]\s*(?:bearer|basic)\s+[a-z0-9+._~/-]+={0,2}/giu, "Authorization: [Value omitted]");
	}
	if (Array.isArray(value)) return value.map((item) => redactDeclarationValue(item, sensitive));
	if (!value || typeof value !== "object") return value;
	const record = value as Record<string, unknown>;
	if (record.type === "image") return "[Image omitted]";
	if (record.type === "audio" || record.type === "video" || record.type === "file" || record.type === "document") return "[Non-text content omitted]";
	if (record.encoding === "base64") return "[Base64 data omitted]";
	const sensitiveSchema = sensitive || record.writeOnly === true || record.format === "password";
	const encodedSchema = record.contentEncoding === "base64";
	return Object.fromEntries(Object.entries(record).map(([key, item]) => {
		if (key === "properties" && item && typeof item === "object" && !Array.isArray(item)) {
			return [key, Object.fromEntries(Object.entries(item).map(([name, schema]) => [
				name, redactDeclarationValue(schema, sensitiveSchema || secretField.test(name)),
			]))];
		}
		if (secretField.test(key) || (sensitiveSchema && sampleField.test(key))) return [key, "[Sensitive value omitted]"];
		if ((encodedSchema && sampleField.test(key)) || (/base64$/iu.test(key) && typeof item === "string")) {
			return [key, "[Base64 data omitted]"];
		}
		return [key, redactDeclarationValue(item, sensitiveSchema)];
	}));
}

/** Pi persists only these model-facing fields for additions, and name references
 * for removals. Never serialize extension internals from malformed/legacy rows. */
export function formatHistoricalToolDeclaration(tool: { name: string } & Record<string, unknown>): string {
	const { name, description, parameters, constrainedSampling } = tool;
	return JSON.stringify({
		name,
		...(typeof description === "string" ? { description: redactDeclarationValue(description) } : {}),
		...(parameters !== undefined ? { parameters: redactDeclarationValue(parameters) } : {}),
		...(constrainedSampling !== undefined ? { constrainedSampling: redactDeclarationValue(constrainedSampling) } : {}),
	}, null, 2);
}
