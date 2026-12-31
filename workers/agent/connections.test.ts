import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { resolve } from "node:path";

// The real EmailAgent in the Workers runtime. `?unmarked` opens a connection
// the way it was opened before connections were marked.
const WORKER = `
	import { EmailAgent } from "./workers/agent";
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
	}
	export default {
		fetch(request, env) {
			const box = new URL(request.url).searchParams.get("box") + "@mail.build";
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
	return { outcome, call: () => socket.send(JSON.stringify({ type: "rpc", id: "1", method: "missing", args: [] })) };
}
const wake = async (box: string) => (await mf.dispatchFetch(`https://test/wake?box=${box}`)).text();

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
