import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { app as routes } from "./index";
import type { MailboxContext } from "./lib/mailbox";

const ADDRESS = "colleague@mail.build";
const SUFFIXED = "test-agent@mail.build";
const keyOf = (address: string) => `mailboxes/${address}.json`;
const ME = "raft:server-a:agent:one";
const OTHER_ACCOUNT = "raft:server-b:agent:two";
const ADMIN = "raft:server-a:human:admin";

/** Stored state shared by every caller. */
function mail(state: { address?: string; owner?: string | null; emails?: number; registered?: Record<string, string[]>; released?: string; assistantStuck?: boolean; recordFails?: boolean } = {}) {
	const address = state.address ?? ADDRESS;
	const KEY = keyOf(address);
	const bucket = new Map<string, string>();
	const RELEASED = `released/${address}.json`;
	if (state.released) bucket.set(RELEASED, JSON.stringify({ owner: state.released }));
	const writes: string[] = [];
	const steps: string[] = [];
	if (state.owner !== undefined) bucket.set(KEY, JSON.stringify({ owner: state.owner ?? undefined, fromName: "Before" }));
	const registry = new Map(Object.entries(state.registered ?? {}).map(([owner, held]) => [owner, new Set(held)]));
	const held = (owner: string) => registry.get(owner) ?? registry.set(owner, new Set()).get(owner)!;
	const index = new Set([...registry].flatMap(([owner, set]) => [...set].map((email) => `mbox:${owner}:${email}`)));
	const env = {
		AGENTIC_INBOX_KEYS: {
			put: async (key: string) => { index.add(key); },
			delete: async (key: string) => { index.delete(key); },
		},
		DOMAINS: "mail.build",
		EMAIL_ADDRESSES: [],
		BUCKET: {
			get: async (key: string) => bucket.has(key) ? { json: async () => JSON.parse(bucket.get(key)!) } : null,
			head: async (key: string) => bucket.has(key) ? {} : null,
			put: async (key: string, value: string) => {
				if (state.recordFails && key === RELEASED) throw new Error("write failed");
				writes.push(key); steps.push(key === KEY ? "owner" : "release record"); bucket.set(key, value);
			},
			delete: async (key: string) => { steps.push("delete"); bucket.delete(key); },
		},
		OWNER: {
			idFromName: (owner: string) => owner,
			get: (owner: string) => ({
				list: async () => [...held(owner)].map((email) => ({ email, name: email })),
				reserve: async (_: string, email: string) => { held(owner).add(email); return { ok: true, owned: held(owner).size }; },
				release: async (_: string, email: string) => { held(owner).delete(email); return { owned: held(owner).size }; },
			}),
		},
		EMAIL_AGENT: {
			idFromName: (name: string) => name,
			// The restart ends the call with an error, as in the Workers runtime.
			get: () => ({ startOver: async () => { steps.push("assistant"); throw new Error("restarted"); }, isFresh: async () => !state.assistantStuck }),
		},
		MAILBOX: {
			idFromName: (name: string) => name,
			get: (name: string) => ({ getFolders: async () => [], countEmails: async () => name === address ? state.emails ?? 0 : 0 }),
		},
	};
	const request = (owner: string, path: string, method: string, body?: unknown, handle = "colleague", scope = "account") => {
		const api = new Hono<MailboxContext>();
		api.use("*", async (c, next) => {
			c.set("authOwner", owner);
			c.set("authScope", scope);
			c.set("authHandle", handle);
			c.set("authPlan", "pro");
			await next();
		});
		api.route("/", routes);
		return api.request(path, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }, env as never);
	};
	return {
		stored: () => bucket.get(KEY),
		writes,
		steps,
		held,
		indexed: () => [...index],
		claim: (owner: string, email = address, handle?: string) => request(owner, "/api/v1/mailboxes", "POST", { email, name: "Claim" }, handle),
		open: (owner: string) => request(owner, `/api/v1/mailboxes/${address}`, "GET"),
		release: (owner: string, scope?: string) => request(owner, `/api/v1/mailboxes/${address}`, "DELETE", undefined, undefined, scope),
		released: () => bucket.get(RELEASED),
	};
}

async function expectTaken(response: Response) {
	expect(response.status).toBe(409);
	expect(((await response.json()) as { code: string }).code).toBe("MAILBOX_TAKEN");
}

describe("mailbox claim ownership check", () => {
	it.each([ADDRESS, ADDRESS.toUpperCase()])("refuses a mailbox with mail and no owner (%s)", async (email) => {
		const m = mail({ owner: null, emails: 3 });
		const before = m.stored();
		await expectTaken(await m.claim(OTHER_ACCOUNT, email));
		expect(m.stored()).toBe(before);
		expect(m.writes).toEqual([]);
		expect(m.held(OTHER_ACCOUNT).size).toBe(0);
	});

	it("refuses an address with mail and no owner record", async () => {
		const m = mail({ emails: 1 });
		await expectTaken(await m.claim(OTHER_ACCOUNT));
		expect(m.stored()).toBeUndefined();
		expect((await m.open(OTHER_ACCOUNT)).status).toBe(404);
	});

	it("refuses a suffixed address with mail to an account whose handle is its prefix", async () => {
		const m = mail({ address: SUFFIXED, owner: ME, emails: 2, registered: { [ME]: [SUFFIXED] } });
		await expectTaken(await m.claim(OTHER_ACCOUNT, SUFFIXED, "test"));
		expect((await m.release(ME)).status).toBe(204);
		await expectTaken(await m.claim(OTHER_ACCOUNT, SUFFIXED, "test"));
		expect(m.stored()).toBeUndefined();
		expect(m.held(OTHER_ACCOUNT).size).toBe(0);
	});

	it.each([0, 2])("gives a released address back to its previous owner only (%s emails)", async (emails) => {
		const m = mail({ owner: ME, emails, registered: { [ME]: [ADDRESS] } });
		expect((await m.release(ME)).status).toBe(204);
		expect(m.steps).toEqual(["release record", "delete"]);
		await expectTaken(await m.claim(OTHER_ACCOUNT));
		expect(m.stored()).toBeUndefined();
		expect(m.held(OTHER_ACCOUNT).size).toBe(0);
		expect((await m.claim(ME)).status).toBe(201);
		expect(m.steps).not.toContain("assistant");
		expect((await m.open(ME)).status).toBe(200);
	});

	it("records the mailbox's owner and frees their slot when an admin releases it", async () => {
		const m = mail({ owner: ME, emails: 2, registered: { [ME]: [ADDRESS], [ADMIN]: [ADDRESS] } });
		expect((await m.release(ADMIN, "admin")).status).toBe(204);
		expect(JSON.parse(m.released()!)).toEqual({ owner: ME });
		expect(m.held(ME).size).toBe(0);
		expect(m.indexed()).toEqual([`mbox:${ADMIN}:${ADDRESS}`]);
		expect(m.held(ADMIN).size).toBe(1);
		await expectTaken(await m.claim(ADMIN));
		expect((await m.claim(ME)).status).toBe(201);
		expect(m.steps).not.toContain("assistant");
	});

	it("writes no release record for a mailbox without an owner", async () => {
		const m = mail({ owner: null });
		expect((await m.release(ADMIN, "admin")).status).toBe(204);
		expect(m.stored()).toBeUndefined();
		expect(m.released()).toBeUndefined();
	});

	it("gives a released short address back to its previous owner only", async () => {
		const m = mail({ address: "test@mail.build", owner: ME, registered: { [ME]: ["test@mail.build"] } });
		expect((await m.release(ME)).status).toBe(204);
		expect((await m.claim(OTHER_ACCOUNT, "test@mail.build", "test")).status).toBe(400);
		expect((await m.claim(ME, "test@mail.build", "test")).status).toBe(201);
	});

	it("keeps the mailbox when the release can't be recorded", async () => {
		const m = mail({ owner: ME, registered: { [ME]: [ADDRESS] }, recordFails: true });
		expect((await m.release(ME)).status).toBe(500);
		expect((await m.open(ME)).status).toBe(200);
		expect(m.held(ME).size).toBe(1);
	});

	it("trusts the release record over an older registration", async () => {
		const m = mail({ released: OTHER_ACCOUNT, registered: { [ME]: [ADDRESS] } });
		await expectTaken(await m.claim(ME));
	});

	it("does not affect the owner of an existing mailbox with mail", async () => {
		const m = mail({ owner: ME, emails: 3, registered: { [ME]: [ADDRESS] } });
		expect((await m.claim(ME)).status).toBe(200);
		expect((await m.open(ME)).status).toBe(200);
		await expectTaken(await m.claim(OTHER_ACCOUNT));
	});

	it("lets the registered account claim its mailbox when the owner stamp is missing", async () => {
		const m = mail({ owner: null, emails: 3, registered: { [ME]: [ADDRESS] } });
		expect((await m.claim(ME)).status).toBe(200);
		expect(JSON.parse(m.stored()!).owner).toBe(ME);
	});

	it("starts the assistant over before a new owner is stored, and only then", async () => {
		const fresh = mail({ owner: null });
		expect((await fresh.claim(ME)).status).toBe(200);
		expect(fresh.steps).toEqual(["assistant", "owner"]);
		const mine = mail({ owner: ME, registered: { [ME]: [ADDRESS] } });
		expect((await mine.claim(ME)).status).toBe(200);
		expect(mine.steps).not.toContain("assistant");
	});

	it("fails the claim and frees the slot when the assistant did not start over", async () => {
		const m = mail({ owner: null, assistantStuck: true });
		expect((await m.claim(ME)).status).toBe(500);
		expect(m.writes).toEqual([]);
		expect(m.held(ME).size).toBe(0);
	});

	it("still creates a new address and adopts an empty ownerless one", async () => {
		expect((await mail().claim(ME)).status).toBe(201);
		expect((await mail({ owner: null }).claim(ME)).status).toBe(200);
	});
});
