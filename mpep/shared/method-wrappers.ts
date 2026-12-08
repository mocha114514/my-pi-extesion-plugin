// Shared by the TUI and Markdown hooks so extensions can unload independently.
// Keep the protocol on the dispatcher itself: a hot-reloaded module can still
// join the existing chain, without maintaining a separate global registry.
const chainKey = Symbol.for("mpep.method-wrappers.v1");

type Next<Args extends unknown[], Result> = (...args: Args) => Result;
type Around<Receiver, Args extends unknown[], Result> = (
	this: Receiver,
	next: Next<Args, Result>,
	...args: Args
) => Result;

type Layer<Receiver, Args extends unknown[], Result> = { around?: Around<Receiver, Args, Result> };

interface Chain<Receiver, Args extends unknown[], Result> {
	target: object;
	key: PropertyKey;
	layers: readonly Layer<Receiver, Args, Result>[];
	restore(): void;
}

/** Install an outer method layer; its disposer can remove it from anywhere in the chain. */
export function wrapMethod<Receiver, Args extends unknown[], Result>(
	target: object,
	key: PropertyKey,
	around: Around<Receiver, Args, Result>,
): () => void {
	type Method = ((this: Receiver, ...args: Args) => Result) & { [chainKey]?: Chain<Receiver, Args, Result> };
	const original = Reflect.get(target, key) as Method;
	if (typeof original !== "function") throw new TypeError(`Cannot wrap non-method ${String(key)}`);

	let chain = original[chainKey];
	if (chain?.target !== target || chain.key !== key) {
		const own = Object.getOwnPropertyDescriptor(target, key);
		const installed: Chain<Receiver, Args, Result> = {
			target,
			key,
			layers: [],
			restore() {
				// Do not clobber a foreign replacement. An old dispatcher with no
				// layers forwards to its original method and holds no plugin handlers.
				if (Reflect.get(target, key) !== dispatch) return;
				if (own) Object.defineProperty(target, key, own);
				else Reflect.deleteProperty(target, key);
			},
		};
		function dispatch(this: Receiver, ...args: Args): Result {
			const receiver = this;
			const layers = installed.layers;
			const invoke = (index: number, params: Args): Result => {
				for (; index >= 0; index--) {
					const wrapper = layers[index]?.around;
					if (wrapper) return wrapper.call(receiver, (...nextArgs) => invoke(index - 1, nextArgs), ...params);
				}
				return original.apply(receiver, params);
			};
			return invoke(layers.length - 1, args);
		}
		Object.defineProperty(dispatch, chainKey, { value: installed });
		Object.defineProperty(target, key, {
			configurable: own?.configurable ?? true,
			enumerable: own?.enumerable ?? false,
			writable: own?.writable ?? true,
			value: dispatch,
		});
		chain = installed;
	}

	const layer: Layer<Receiver, Args, Result> = { around };
	chain.layers = [...chain.layers, layer];
	return () => {
		if (!layer.around) return;
		// Release the handler even if a dispatch is currently holding the old list.
		layer.around = undefined;
		chain.layers = chain.layers.filter((entry) => entry !== layer);
		if (chain.layers.length === 0) chain.restore();
	};
}
