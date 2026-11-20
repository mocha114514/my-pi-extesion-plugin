/**
 * Structured-output schema support.
 *
 * Agent .md files may declare an `output:` frontmatter field using a compact
 * YAML schema (same shape as oh-my-pi's agent definitions):
 *
 *   output:
 *     properties:                       # required fields
 *       summary: { type: string }
 *     optionalProperties:               # optional fields
 *       findings:
 *         elements:                     # array item type
 *           properties: { ... }
 *       confidence: { type: number }
 *     # field metadata: { metadata: { description: "..." } }
 *     # constrained values: { enum: [correct, incorrect] }
 *
 * The child translates the validated node tree to TypeBox for both the
 * submit_result tool declaration and its own runtime argument validation.
 */

import { Type, type TSchema } from "typebox";

type OutputLiteral = string | number | boolean | null;

export interface OutputSchemaNode {
	type?: string;
	enum?: OutputLiteral[];
	elements?: OutputSchemaNode;
	properties?: Record<string, OutputSchemaNode>;
	optionalProperties?: Record<string, OutputSchemaNode>;
	metadata?: { description?: string };
}

/** A tool parameter schema must have a top-level object with required fields. */
export function isOutputSchema(value: unknown): value is OutputSchemaNode {
	return isValidNode(value) && value.properties !== undefined && Object.keys(value.properties).length > 0;
}

const SCALAR_TYPES = new Set(["string", "number", "integer", "boolean"]);
const NODE_KEYS = new Set(["type", "enum", "elements", "properties", "optionalProperties", "metadata"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object") return false;
	const prototype: unknown = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function isLiteral(value: unknown): value is OutputLiteral {
	return value === null || typeof value === "string" || typeof value === "boolean" ||
		(typeof value === "number" && Number.isFinite(value));
}

/** Reject ambiguous or unsupported declarations rather than silently choosing one shape. */
function isValidNode(node: unknown, depth = 0): node is OutputSchemaNode {
	if (depth > 8 || !isRecord(node) || Object.keys(node).some(key => !NODE_KEYS.has(key))) return false;
	const { type, metadata, properties, optionalProperties, elements, enum: literals } = node;
	if (metadata !== undefined && (!isRecord(metadata) ||
		(metadata.description !== undefined && typeof metadata.description !== "string"))) return false;

	if (literals !== undefined) {
		if (properties !== undefined || optionalProperties !== undefined || elements !== undefined ||
			!Array.isArray(literals) || literals.length === 0) return false;
		for (const literal of literals) {
			if (!isLiteral(literal)) return false;
			if (type !== undefined && (type === "integer" ? !Number.isInteger(literal) :
				literal === null || type !== typeof literal)) return false;
		}
		return true;
	}
	if (elements !== undefined) {
		return properties === undefined && optionalProperties === undefined &&
			(type === undefined || type === "array") && isValidNode(elements, depth + 1);
	}
	if (properties !== undefined || optionalProperties !== undefined) {
		if (type !== undefined && type !== "object") return false;
		if (properties !== undefined && (!isRecord(properties) ||
			!Object.values(properties).every(child => isValidNode(child, depth + 1)))) return false;
		if (optionalProperties !== undefined && (!isRecord(optionalProperties) ||
			!Object.entries(optionalProperties).every(([key, child]) =>
				!(properties && Object.hasOwn(properties, key)) && isValidNode(child, depth + 1)))) return false;
		return true;
	}
	return typeof type === "string" && SCALAR_TYPES.has(type);
}

export function toTypeBox(node: OutputSchemaNode): TSchema {
	const options = node.metadata?.description ? { description: node.metadata.description } : {};

	if (node.enum) {
		const literalSchema = (value: OutputLiteral, literalOptions = {}) =>
			value === null ? Type.Null(literalOptions) : Type.Literal(value, literalOptions);
		return node.enum.length === 1
			? literalSchema(node.enum[0], options)
			: Type.Union(node.enum.map(value => literalSchema(value)), options);
	}
	if (node.properties || node.optionalProperties) {
		const shape = Object.fromEntries([
			...Object.entries(node.properties ?? {}).map(([key, child]) => [key, toTypeBox(child)] as const),
			...Object.entries(node.optionalProperties ?? {}).map(([key, child]) => [key, Type.Optional(toTypeBox(child))] as const),
		]);
		return Type.Object(shape, options);
	}
	if (node.elements) return Type.Array(toTypeBox(node.elements), options);

	switch (node.type) {
		case "integer":
			return Type.Integer(options);
		case "number":
			return Type.Number(options);
		case "boolean":
			return Type.Boolean(options);
		case "string":
			return Type.String(options);
		default:
			throw new Error("Unsupported structured output schema node.");
	}
}

/** Human-readable field listing, injected into the child's system prompt. */
export function describeSchema(node: OutputSchemaNode, indent = ""): string {
	const lines: string[] = [];
	const render = (name: string, child: OutputSchemaNode, required: boolean) => {
		const type = child.enum
			? `one of [${child.enum.map(value => JSON.stringify(value)).join(", ")}]`
			: child.elements
				? "array"
				: child.properties || child.optionalProperties
					? "object"
					: (child.type ?? "string");
		const desc = child.metadata?.description ? ` — ${child.metadata.description}` : "";
		lines.push(`${indent}- ${name} (${type}${required ? ", required" : ", optional"})${desc}`);
		if (child.properties || child.optionalProperties) lines.push(describeSchema(child, `${indent}  `));
		if (child.elements) lines.push(describeSchema({ properties: { item: child.elements } }, `${indent}  `));
	};
	for (const [key, child] of Object.entries(node.properties ?? {})) render(key, child, true);
	for (const [key, child] of Object.entries(node.optionalProperties ?? {})) render(key, child, false);
	return lines.join("\n");
}
