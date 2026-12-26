import { describe, expect, it } from "vitest";

import { defaultCreateEncryption } from "../src/vault-manager";

describe("新建仓库默认加密", () => {
	it("服务端支持路径加密时默认开启", () => {
		expect(defaultCreateEncryption(2)).toBe(true);
		expect(defaultCreateEncryption(3)).toBe(true);
	});

	it("旧服务端不支持路径加密时默认关闭", () => {
		expect(defaultCreateEncryption(0)).toBe(false);
		expect(defaultCreateEncryption(1)).toBe(false);
	});
});
