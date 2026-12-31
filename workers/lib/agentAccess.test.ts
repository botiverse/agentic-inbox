import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { resolve } from "node:path";

// The real `routeAgentRequest` in the Workers runtime, with stand-in Durable
// Objects that answer "reached". The caller is always `me`.
const WORKER = `
	import { DurableObject } from "cloudflare:workers";
	import { routeAgentRequest } from "agents";
	import { agentAccess } from "./workers/lib/agentAccess";
	class Reached extends DurableObject {
		async fetch(request) {
			if (request.headers.get("Upgrade") !== "websocket") return new Response("reached");
			const pair = new WebSocketPair();
			pair[1].accept();
			return new Response(null, { status: 101, webSocket: pair[0] });
		}
	}
	export class Agent extends Reached {}
	export class Mailbox extends Reached {}
	export class Owner extends Reached {}
	const OWNERS = { "mine-box@mail.build": "me", "other-box@mail.build": "other", "nobody-box@mail.build": undefined };
	const BUCKET = {
		async get(key) {
			const name = key.slice("mailboxes/".length, -".json".length);
			if (name === "broken-box@mail.build") throw new Error("read failed");
			return name in OWNERS ? { json: async () => ({ owner: OWNERS[name] }) } : null;
		},
	};
	export default {
		async fetch(request, env) {
			const caller = request.headers.get("x-signed-out") ? {} : { owner: "me", scope: "account" };
			const response = await routeAgentRequest(request, env, agentAccess({ BUCKET }, caller));
			return response ?? new Response("not found", { status: 404 });
		},
	};
`;

let mf: Miniflare;
beforeAll(async () => {
	const bundle = await build({
		stdin: { contents: WORKER, resolveDir: resolve("."), loader: "ts" },
		bundle: true,
		write: false,
		format: "esm",
		platform: "browser",
		conditions: ["workerd", "worker", "browser"],
		external: ["cloudflare:*", "node:*"],
		// A CommonJS dependency of `agents` requires "path".
		alias: { path: "node:path" },
		banner: { js: 'import { createRequire } from "node:module"; const require = createRequire("/");' },
	});
	mf = new Miniflare(convertV4MiniflareOptions({
		name: "agent-access",
		modules: true,
		script: bundle.outputFiles[0].text,
		compatibilityDate: "2025-11-28",
		compatibilityFlags: ["nodejs_compat"],
		durableObjects: {
			EMAIL_AGENT: { className: "Agent", useSQLite: true },
			MAILBOX: { className: "Mailbox", useSQLite: true },
			OWNER: { className: "Owner", useSQLite: true },
		},
	}));
}, 60_000);
afterAll(() => mf?.dispose());

/** The status over HTTP and over WebSocket. */
async function statuses(path: string, headers: Record<string, string> = {}): Promise<number[]> {
	const http = await mf.dispatchFetch(`https://test/agents/${path}`, { headers });
	await http.text();
	const ws = await mf.dispatchFetch(`https://test/agents/${path}`, { headers: { ...headers, Upgrade: "websocket" } });
	if (ws.webSocket) {
		ws.webSocket.accept();
		ws.webSocket.close();
	} else await ws.text();
	return [http.status, ws.status];
}

describe("agent mailbox ownership", () => {
	it("allows the mailbox owner", async () => {
		expect(await statuses("email-agent/mine-box@mail.build")).toEqual([200, 101]);
		expect(await statuses("email-agent/mine-box@mail.build/get-messages")).toEqual([200, 101]);
	});

	it.each([
		["another owner", "email-agent/other-box@mail.build"],
		["another owner, sub-path", "email-agent/other-box@mail.build/get-messages"],
		["no owner", "email-agent/nobody-box@mail.build"],
		["no mailbox", "email-agent/missing-box@mail.build"],
		["a failed read", "email-agent/broken-box@mail.build"],
		["a name that is not canonical", "email-agent/Mine-Box@mail.build"],
		["a tagged name", "email-agent/mine-box+tag@mail.build"],
		["an encoded name", "email-agent/mine-box%40mail.build"],
		["the mailbox binding", "mailbox/mine-box@mail.build"],
		["the owner binding", "owner/me"],
	])("refuses %s", async (_case, path) => {
		expect(await statuses(path)).toEqual([403, 403]);
	});

	it("refuses a caller without a session", async () => {
		expect(await statuses("email-agent/mine-box@mail.build", { "x-signed-out": "1" })).toEqual([403, 403]);
	});
});
