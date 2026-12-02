import { describe, expect, it } from "vitest";
import { buildOpaqueWorkspaceKey, sanitizePixiSandboxUrl } from "./wenyou-helpers";

describe("sanitizePixiSandboxUrl", () => {
	it("preserves built-in wenyou-sandbox://app URL and rejects non-app hosts", () => {
		expect(sanitizePixiSandboxUrl("wenyou-sandbox://app")).toBe("wenyou-sandbox://app");
		expect(sanitizePixiSandboxUrl("wenyou-sandbox://app/index.html")).toBe("wenyou-sandbox://app/index.html");
		expect(sanitizePixiSandboxUrl("wenyou-sandbox://other/index.html")).toBeNull();
	});

	it("allows loopback and RFC1918 / link-local / .local http/https sandbox URLs", () => {
		expect(sanitizePixiSandboxUrl("http://127.0.0.1:4173/")).toBe("http://127.0.0.1:4173/");
		expect(sanitizePixiSandboxUrl("http://localhost:5173/")).toBe("http://localhost:5173/");
		expect(sanitizePixiSandboxUrl("http://[::1]:5174/")).toBe("http://[::1]:5174/");
		expect(sanitizePixiSandboxUrl("http://10.0.0.8:4173/")).toBe("http://10.0.0.8:4173/");
		expect(sanitizePixiSandboxUrl("http://172.16.0.5:4173/")).toBe("http://172.16.0.5:4173/");
		expect(sanitizePixiSandboxUrl("http://172.31.255.9:4173/")).toBe("http://172.31.255.9:4173/");
		expect(sanitizePixiSandboxUrl("http://192.168.1.25:4173/campaign")).toBe("http://192.168.1.25:4173/campaign");
		expect(sanitizePixiSandboxUrl("http://169.254.10.20:4173/")).toBe("http://169.254.10.20:4173/");
		expect(sanitizePixiSandboxUrl("https://sandbox.example.local/map")).toBe(
			"https://sandbox.example.local/map",
		);
	});

	it("rejects public domains, public IPs, credentials, unsafe schemes, or empty inputs", () => {
		expect(sanitizePixiSandboxUrl("https://evil.example/map")).toBeNull();
		expect(sanitizePixiSandboxUrl("https://sandbox.internal.example/map")).toBeNull();
		expect(sanitizePixiSandboxUrl("http://8.8.8.8:4173/")).toBeNull();
		expect(sanitizePixiSandboxUrl("http://172.15.0.1:4173/")).toBeNull();
		expect(sanitizePixiSandboxUrl("http://172.32.0.1:4173/")).toBeNull();
		expect(sanitizePixiSandboxUrl("http://evil.local.example:4173/")).toBeNull();
		expect(sanitizePixiSandboxUrl("http://user:pass@127.0.0.1:4173/")).toBeNull();
		expect(sanitizePixiSandboxUrl("javascript:alert(1)")).toBeNull();
		expect(sanitizePixiSandboxUrl("file:///etc/passwd")).toBeNull();
		expect(sanitizePixiSandboxUrl("ftp://192.168.1.25/map")).toBeNull();
		expect(sanitizePixiSandboxUrl("   ")).toBeNull();
		expect(sanitizePixiSandboxUrl(null)).toBeNull();
	});
});

describe("buildOpaqueWorkspaceKey", () => {
	it("produces deterministic opaque hashes without exposing local directory paths", () => {
		const keyA1 = buildOpaqueWorkspaceKey("D:\\worlds\\campaign-alpha");
		const keyA2 = buildOpaqueWorkspaceKey("d:/worlds/campaign-alpha/");
		const keyB = buildOpaqueWorkspaceKey("D:\\worlds\\campaign-beta");
		expect(keyA1).toMatch(/^ws-[0-9a-f]{8}$/);
		expect(keyA1).toBe(keyA2);
		expect(keyA1).not.toBe(keyB);
		expect(keyA1).not.toContain("worlds");
		expect(keyA1).not.toContain("campaign");
	});
});
