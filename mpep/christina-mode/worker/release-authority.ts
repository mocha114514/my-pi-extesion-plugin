import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import type { ReleaseIdentity } from "./release-guard.ts";

/** Only the public verification key crosses the writer's process boundary. */
export const RELEASE_PUBLIC_KEY_ENV = "MPEP_CHRISTINA_RELEASE_PUBLIC_KEY";

type Admission = { sequence: number; signature: string };
type SignAdmission = (nonce: string, identity: ReleaseIdentity) => Admission;

function signedFields(sequence: number, nonce: string, identity: ReleaseIdentity): Buffer {
	return Buffer.from(JSON.stringify([
		"mpep-christina:idle-release:1", sequence, nonce, identity.sessionId, identity.sessionFile, identity.empty,
	]));
}

/** A different writer gets a different keypair, even when it reopens the same archive. */
export function newReleaseAuthority(): { publicKey: string; authorize: SignAdmission } {
	const pair = generateKeyPairSync("ed25519");
	let sequence = 0;
	return {
		publicKey: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
		authorize(nonce, identity) {
			if (!Number.isSafeInteger(++sequence)) throw new Error("Idle-release admission sequence exhausted.");
			return { sequence, signature: sign(null, signedFields(sequence, nonce, identity), pair.privateKey).toString("base64url") };
		},
	};
}

// A handled but refused request must not become valid again after extension reload.
// Pi workers live in their own process; this is one bounded record per process, not per request.
const stateKey = Symbol.for("mpep.christina.release.admission.v1");
const carrier = process as NodeJS.Process & { [stateKey]?: { publicKey: string; sequence: number } };

export function workerReleaseVerifier() {
	const publicKey = process.env[RELEASE_PUBLIC_KEY_ENV];
	if (!publicKey || !/^[A-Za-z0-9_-]{59}$/.test(publicKey)) return undefined;
	try {
		const key = createPublicKey({ key: Buffer.from(publicKey, "base64url"), format: "der", type: "spki" });
		if (key.asymmetricKeyType !== "ed25519") return undefined;
		const state = carrier[stateKey] ??= { publicKey, sequence: 0 };
		if (state.publicKey !== publicKey) return undefined;
		return (nonce: string, identity: ReleaseIdentity, admission: Partial<Admission>): boolean => {
			const { sequence, signature } = admission;
			if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= state.sequence ||
				typeof signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
			if (!verify(null, signedFields(sequence, nonce, identity), key, Buffer.from(signature, "base64url"))) return false;
			state.sequence = sequence;
			return true;
		};
	} catch { return undefined; }
}

export type ReleaseAdmission = Admission;
