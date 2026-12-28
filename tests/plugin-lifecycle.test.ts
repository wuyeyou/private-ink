import { Poller, type PollerDeps } from "../src/sync/poller";
import { expect, it, vi } from "vitest";
import PrivateInkPlugin from "../src/index";

it("never registers vault events or starts polling after shutdown during layout", async () => {
	let release!: (value: string) => void;
	const gate = new Promise<string>(resolve => { release = resolve; });
	const register = vi.fn(), start = vi.fn(), requestRun = vi.fn();
	const plugin = Object.assign(Object.create(PrivateInkPlugin.prototype) as {
		onLayoutReady(): Promise<void>;
		shutdown(): Promise<void>;
	}, {
		lifetime: new AbortController(), writes: new Set(),
		settings: { autoSync: true, vaultId: "1" },
		baseStore: { load: () => gate, flush: vi.fn() },
		pendingStore: { load: vi.fn(), getPending: () => null },
		session: { drain: vi.fn(), loadLocalChanges: vi.fn(), dispose: vi.fn(), requestRun },
		localHint: { register, unload: vi.fn() },
		poller: { start, dispose: vi.fn() },
	});
	const task = plugin.onLayoutReady();
	await plugin.shutdown();
	release("ok");
	await task;
	expect(register).not.toHaveBeenCalled();
	expect(start).not.toHaveBeenCalled();
	expect(requestRun).not.toHaveBeenCalled();
});

it("carries the original writer through a second reload before startup", async () => {
	const vault = {};
	let release!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const make = () => {
		const plugin = Object.create(PrivateInkPlugin.prototype) as PrivateInkPlugin;
		Object.assign(plugin, {
			app: { vault }, lifetime: new AbortController(), writes: new Set(),
			loadData: vi.fn(), session: { dispose: vi.fn(), drain: () => gate },
		});
		return plugin;
	};
	make().onunload();
	const second = make();
	second.onload();
	second.onunload();
	const last = make();
	last.onload();
	await Promise.resolve();
	expect(last.loadData).not.toHaveBeenCalled();
	last.onunload();
	release();
	await Promise.all(Object.getOwnPropertySymbols(vault).map(k => Reflect.get(vault, k) as Promise<void>));
	expect(Object.getOwnPropertySymbols(vault)).toHaveLength(0);
	expect(second.loadData).not.toHaveBeenCalled();
	expect(last.loadData).not.toHaveBeenCalled();
});

it("removes both timers and the listener, ignoring stale polls after restart", async () => {
	vi.useFakeTimers();
	const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
	const add = vi.spyOn(doc, "addEventListener");
	const remove = vi.spyOn(doc, "removeEventListener");
	vi.stubGlobal("document", doc);
	try {
		let release!: (head: object) => void;
		const response = new Promise<object>(resolve => { release = resolve; });
		const requestRun = vi.fn();
		const poller = new Poller({
			session: { requestRun, isRunning: () => false },
			remote: { pollHead: vi.fn().mockReturnValueOnce(response).mockResolvedValue({ unchanged: true }) },
			getKnownHead: () => null, canPoll: () => true, needsRecovery: () => true,
		} as unknown as PollerDeps);
		poller.start();
		poller.start();
		const old = poller.pollNow();
		poller.stop();
		poller.start();
		release({ unchanged: false });
		await old;
		expect(requestRun).not.toHaveBeenCalled();
		await poller.pollNow();
		expect(requestRun).toHaveBeenCalledOnce();
		poller.dispose();
		poller.start();
		poller.stop();
		expect(add).toHaveBeenCalledTimes(2);
		expect(remove.mock.calls).toEqual(add.mock.calls);
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	}
});
