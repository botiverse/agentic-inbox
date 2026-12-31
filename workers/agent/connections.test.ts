import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { resolve } from "node:path";

// The real EmailAgent in the Workers runtime. `?unmarked` opens a connection
// the way it was opened before connections were marked.
const WORKER = `
	import { EmailAgent } from "./workers/agent";
	import { startAssistantOver } from "./workers/lib/mailboxRef";
	export class Agent extends EmailAgent {
		onConnect(connection, ctx) {
			if (!new URL(ctx.request.url).searchParams.has("unmarked")) super.onConnect(connection);
		}
		async onRequest(request) {
			// A wake runs onStart; the runtime gives a test no way to force one.
			// Answers with the number of connections left.
			if (new URL(request.url).pathname === "/wake") {
				await this.onStart();
				return new Response(String([...this.getConnections()].length));
			}
			return super.onRequest(request);
		}
		async say(text) {
			await this.persistMessages([...this.messages, { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] }]);
		}
		async archived() {
			const { sql } = this.ctx.storage;
			const tables = [...sql.exec("SELECT name FROM sqlite_master WHERE name LIKE 'previous_cf_ai_chat_agent_messages%'")];
			return tables.reduce((sum, { name }) => sum + [...sql.exec(\`SELECT * FROM "\${name}"\`)].length, 0);
		}
		async addColumn() {
			this.ctx.storage.sql.exec("ALTER TABLE cf_ai_chat_agent_messages ADD COLUMN extra TEXT");
		}
	}
	export default {
		async fetch(request, env) {
			const box = new URL(request.url).searchParams.get("box") + "@mail.build";
			const stub = () => env.EMAIL_AGENT.get(env.EMAIL_AGENT.idFromName(box));
			switch (new URL(request.url).pathname) {
				case "/say": await stub().setName(box); await stub().say("hello"); return new Response("ok");
				case "/archived": return new Response(String(await stub().archived()));
				case "/add-column": await stub().addColumn(); return new Response("ok");
				case "/start-over": await startAssistantOver(env, box); return new Response("ok");
			}
			const headers = new Headers(request.headers);
			headers.set("x-partykit-room", box);
			return env.EMAIL_AGENT.get(env.EMAIL_AGENT.idFromName(box)).fetch(new Request(request, { headers }));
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
		name: "agent-connections",
		modules: true,
		script: bundle.outputFiles[0].text,
		compatibilityDate: "2025-11-28",
		compatibilityFlags: ["nodejs_compat"],
		durableObjects: { EMAIL_AGENT: { className: "Agent", useSQLite: true } },
	}));
}, 60_000);
afterAll(() => mf?.dispose());

/** Opens a connection; `outcome` is the reply to an RPC call or "closed <code>". */
async function connect(query: string) {
	const response = await mf.dispatchFetch(`https://test/?${query}`, { headers: { Upgrade: "websocket" } });
	const socket = response.webSocket!;
	const outcome = new Promise<string>((done) => {
		socket.addEventListener("close", (event) => done(`closed ${event.code}`));
		socket.addEventListener("message", (event) => {
			if (JSON.parse(String(event.data)).type === "rpc") done("answered");
		});
	});
	socket.accept();
	return { socket, outcome, call: () => socket.send(JSON.stringify({ type: "rpc", id: "1", method: "missing", args: [] })) };
}
const wake = async (box: string) => (await mf.dispatchFetch(`https://test/wake?box=${box}`)).text();

const ask = async (path: string, box: string) => (await mf.dispatchFetch(`https://test/${path}?box=${box}`)).text();
const chat = async (box: string) => JSON.parse(await ask("get-messages", box)) as unknown[];

describe("assistant start over", () => {
	it("keeps earlier chat out of the new chat without deleting it", async () => {
		await ask("say", "chat-box");
		await ask("say", "chat-box");
		expect(await chat("chat-box")).toHaveLength(2);
		expect(await ask("start-over", "chat-box")).toBe("ok");
		expect(await chat("chat-box")).toEqual([]);
		expect(await ask("archived", "chat-box")).toBe("2");
		await ask("say", "chat-box");
		expect(await chat("chat-box")).toHaveLength(1);
		expect(await ask("start-over", "chat-box")).toBe("ok");
		expect(await ask("archived", "chat-box")).toBe("3");
	});

	it("works after the chat table gained a column", async () => {
		await ask("say", "column-box");
		expect(await ask("start-over", "column-box")).toBe("ok");
		await ask("say", "column-box");
		expect(await ask("add-column", "column-box")).toBe("ok");
		expect(await ask("start-over", "column-box")).toBe("ok");
		expect(await chat("column-box")).toEqual([]);
		expect(await ask("archived", "column-box")).toBe("2");
	});

	it("ends open connections, which can write nothing back", async () => {
		await ask("say", "open-box");
		const { socket, outcome } = await connect("box=open-box");
		expect(await ask("start-over", "open-box")).toBe("ok");
		try {
			socket.send(JSON.stringify({ type: "cf_agent_chat_messages", messages: [{ id: "old", role: "user", parts: [{ type: "text", text: "old" }] }] }));
		} catch { /* already closed */ }
		expect(await outcome).toMatch(/^closed/);
		expect(await wake("open-box")).toBe("0");
		expect(await chat("open-box")).toEqual([]);
	});

	it("works for an address that never had an assistant", async () => {
		expect(await ask("start-over", "new-box")).toBe("ok");
		expect(await chat("new-box")).toEqual([]);
	});
});

describe("assistant connections", () => {
	it("keeps a marked connection", async () => {
		const { call, outcome } = await connect("box=marked-box");
		expect(await wake("marked-box")).toBe("1");
		call();
		expect(await outcome).toBe("answered");
	});

	it("closes an unmarked connection that sends a message", async () => {
		const { call, outcome } = await connect("box=sending-box&unmarked");
		call();
		expect(await outcome).toBe("closed 1012");
	});

	it("drops an unmarked connection on wake", async () => {
		await connect("box=idle-box&unmarked");
		expect(await wake("idle-box")).toBe("0");
	});
});
