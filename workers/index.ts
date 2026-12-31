// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import PostalMime from "postal-mime";
import { z } from "zod";
import { sendEmail } from "./email-sender";
import { AttachmentCleanupError, attachmentObjectKeys, discardAttachmentObjects, storeAttachments, type StoredAttachment } from "./lib/attachments";
import {
	validateSender,
	SenderValidationError,
	generateMessageId,
	buildThreadingHeaders,
	listMailboxes,
	getFullEmail,
	unsupportedSendFields,
	cleanSnippet,
	publicFromTo,
	toApiEmail,
	withUntrusted,
} from "./lib/email-helpers";
import { settingsWithNotify, publicInboxNotify, applySettingsUpdate } from "./lib/inboxNotify";
import { stampExternalSenders } from "./lib/externalSender";
import { mailboxOf, mailboxKey, mailboxExists, mailboxStub, emailAgentStub, readMailboxSettings, recordRelease, releasedBy, startAssistantOver, storageRowKey } from "./lib/mailboxRef";
import { runInboundNotify } from "./lib/agentEvents";
import { SendEmailRequestSchema } from "./lib/schemas";
import { parseDomains, isAddressAllowed } from "./lib/allowlist";
import { claimAllowedForHandle, classifyClaim, asciiNamespaceForHandle, isValidAsciiLocalPart, serverIdFromOwner } from "./lib/auth";
import { mailboxQuotaLimit, sendRateLimits, flagContext, resolveExternalSendDomains } from "./lib/flags";
import { recordOwnedMailbox, removeOwnedMailbox } from "./lib/keyRegistry";
import { handleReplyEmail, handleForwardEmail } from "./routes/reply-forward";
import { abortStorageDelete, accountOwner, attachmentRecordBytes, beginStorageDelete, chargeSessionWrite, finishStorageDelete, holdMailboxBytes, rememberOrphans, settleAttemptedCreate, settleCreateHold, storageQuotaResponse, storedMailBytes, storedRowBytes } from "./lib/accountStorage";
import { checkSendIdentity, reserveAuthenticatedSend } from "./lib/sendPolicy";
import { MIN_MAILBOX_LOCAL_PART_LENGTH } from "../shared/mailPolicy";
import { Folders } from "../shared/folders";
import type { Env } from "./types";
import { requireMailbox, type MailboxContext } from "./lib/mailbox";
import type { MailboxDO } from "./durableObject";

type AppContext = Context<MailboxContext>;

// -- Request body schemas (kept for validation) ---------------------

const CreateMailboxBody = z.object({
	// Relaxed from .email() so a non-ASCII / malformed address returns an
	// actionable, namespace-aware 400 (with the caller's derived namespace)
	// instead of a bare zod error the caller can't act on (AX: 跳虎).
	email: z.string().min(1),
	name: z.string().min(1),
	settings: z.record(z.any()).optional(), // unvalidated — agentSystemPrompt goes straight to AI
});

const DraftBody = z.object({
	to: z.string().optional(),
	cc: z.string().optional(),
	bcc: z.string().optional(),
	subject: z.string().optional(),
	body: z.string(),
	in_reply_to: z.string().optional(),
	thread_id: z.string().optional(),
	draft_id: z.string().optional(),
});

// -- Helpers --------------------------------------------------------

function slugify(text: string) { // can return "" for non-alphanumeric input
	return text.toString().toLowerCase()
		.replace(/\s+/g, "-").replace(/[^\w-]+/g, "")
		.replace(/--+/g, "-").replace(/^-+/, "").replace(/-+$/, "");
}

function intQuery(c: AppContext, key: string): number | undefined {
	const v = c.req.query(key);
	if (!v) return undefined;
	const n = Number(v);
	return Number.isNaN(n) ? undefined : n;
}

function boolQuery(c: AppContext, key: string): boolean | undefined {
	const v = c.req.query(key);
	if (v === undefined || v === "") return undefined;
	return v === "true" || v === "1";
}

function scheduleInboxNotify(
	waitUntil: ((p: Promise<unknown>) => void) | undefined,
	env: Env,
	input: { mailbox: string; emailId: string; from: string; subject: string; rfcMessageId: string | null },
) {
	const p = runInboundNotify(env, input).then((r) => {
		if (r.closedError) console.log(`inbox notify: ${r.closedError}`);
		else if (r.skipped) console.log(`inbox notify skipped: ${r.skipped}`);
	}).catch((e) => console.error("inbox notify failed:", (e as Error).message));
	if (typeof waitUntil === "function") waitUntil(p);
}

function honoWaitUntil(c: AppContext): ((p: Promise<unknown>) => void) | undefined {
	try {
		return c.executionCtx.waitUntil.bind(c.executionCtx);
	} catch {
		// app.request() in unit tests has no ExecutionContext.
		return undefined;
	}
}

/** Every path that lands mail in INBOX must go through here so Agent Inbox wake cannot be forgotten on one ingress. */
async function deliverToInbox(
	waitUntil: ((p: Promise<unknown>) => void) | undefined,
	env: Env,
	mailbox: string,
	stub: DurableObjectStub<MailboxDO>,
	email: Parameters<MailboxDO["createEmail"]>[1],
	attachments: Parameters<MailboxDO["createEmail"]>[2],
	opts?: { storageHeld?: boolean },
): Promise<{ created: boolean; id: string; quotaExceeded?: boolean; used?: number; limit?: number }> {
	let hold: { release: () => Promise<void>; commit: () => Promise<void> } | undefined;
	if (!opts?.storageHeld) {
		const bytes = storedRowBytes(email, attachments.reduce((sum, att) => sum + attachmentRecordBytes(att), 0));
		const reserved = await holdMailboxBytes(env, mailbox, bytes, email.id ? { rowKey: storageRowKey(mailbox, email.id) } : undefined);
		if (!reserved.ok) return { created: false, id: email.id, quotaExceeded: true, used: reserved.used, limit: reserved.limit };
		hold = reserved;
	}
	try {
		const created = await stub.createEmail(Folders.INBOX, email, attachments);
		if (!created.created) await hold?.release();
		else {
			await hold?.commit();
			scheduleInboxNotify(waitUntil, env, {
				mailbox,
				emailId: created.id,
				from: email.sender,
				subject: email.subject,
				rfcMessageId: email.message_id ?? null,
			});
		}
		return created;
	} catch (e) {
		// The RPC rejection does not say the insert rolled back. Release only
		// when this id is confirmed absent; a failed lookup keeps the reservation.
		await settleCreateHold(stub, email.id, hold);
		throw e;
	}
}

// -- App & middleware -----------------------------------------------

const app = new Hono<MailboxContext>();
app.use("/api/*", cors({
	origin: (origin) => {
		// Same-origin requests have no Origin header — allow them.
		if (!origin) return origin;
		// In development, allow localhost for Vite dev server.
		try {
			const url = new URL(origin);
			if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return origin;
		} catch { /* invalid origin */ }
		// Block all other cross-origin requests. The app is served from the
		// same origin as the API, so legitimate browser requests never send
		// an Origin header. Returning undefined omits Access-Control-Allow-Origin.
		return undefined;
	},
}));
app.use("/api/v1/mailboxes/:mailboxId/*", requireMailbox);
// Also guard the bare single-mailbox routes (GET/PUT settings, DELETE) — the
// `/*` pattern above only matches sub-paths, so without this a caller could
// read/modify/delete a mailbox they don't own.
app.use("/api/v1/mailboxes/:mailboxId", requireMailbox);
// Authenticate send paths first. Plan and the daily external slot run after
// storage admission, once recipients are known.
app.use("/api/v1/mailboxes/:mailboxId/*", async (c, next) => {
	if (c.req.method === "POST" && /^\/api\/v1\/mailboxes\/[^/]+\/(?:send|emails|emails\/[^/]+\/(?:reply|forward))$/.test(c.req.path)) {
		const denied = checkSendIdentity(c);
		if (denied) return denied;
	}
	await next();
});

// -- Config ---------------------------------------------------------

app.get("/api/v1/config", (c) => {
	const domainsRaw = c.env.DOMAINS || "";
	const domains = domainsRaw.split(",").map((d) => d.trim()).filter(Boolean);
	const emailAddresses = c.env.EMAIL_ADDRESSES ?? [];
	return c.json({ domains, emailAddresses });
});

// -- Mailboxes ------------------------------------------------------

app.get("/api/v1/mailboxes", async (c) => {
	const owner = c.get("authOwner");
	const isAdmin = c.get("authIsAdmin") === true;
	// FAIL CLOSED: only a verified admin sees every mailbox. Anyone else sees ONLY
	// their own (empty if none). Previously the fallback returned ALL mailboxes for
	// any request without a clean owner — a fail-open leak that would expose the
	// whole directory if the identity ever failed to attach.
	if (!isAdmin) {
		if (!owner) return c.json([]);
		// Strongly-consistent list from the per-owner DO (no kv.list lag, so a
		// just-claimed mailbox shows immediately — dogfood: Box).
		const ownerStub = c.env.OWNER.get(c.env.OWNER.idFromName(owner));
		const owned = await ownerStub.list(owner);
		const routing = c.get("authNotifyRouting");
		const rows = await Promise.all(owned.map(async ({ email, name }) => {
			const obj = await c.env.BUCKET.get(mailboxKey(email));
			const raw = obj ? (await obj.json().catch(() => ({}))) as Record<string, unknown> : {};
			const { settings, wrote } = settingsWithNotify(raw, routing, owner);
			if (wrote) await c.env.BUCKET.put(mailboxKey(email), JSON.stringify(settings));
			return { id: email, email, name, inboxNotify: publicInboxNotify(settings) };
		}));
		return c.json(rows);
	}
	const allMailboxes = await listMailboxes(c.env.BUCKET);
	return c.json(allMailboxes.map((m) => ({ ...m, name: m.id })));
});

app.post("/api/v1/mailboxes", async (c) => {
	let parsed: z.infer<typeof CreateMailboxBody>;
	try {
		parsed = CreateMailboxBody.parse(await c.req.json());
	} catch (e) {
		// Invalid JSON or schema violation (e.g. non-email `email`, missing `name`).
		// Return a clean 400 instead of letting the error surface as a 500.
		const detail = e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : "malformed request body";
		return c.json({ error: `Invalid request body: ${detail}`, code: "BAD_REQUEST" }, 400);
	}
	const { name, settings, email: rawEmail } = parsed;
	const email = rawEmail.toLowerCase();

	// Address shape + local-part must be ASCII (mail.build only issues ASCII
	// addresses). Validated BEFORE auth so malformed input returns a clean 400
	// (not a 500 or an auth 401 that hides the real problem). The caller's
	// namespace is derived here so every rejection can name the exact address
	// they CAN claim — crucial for non-ASCII-handle agents, who otherwise hit a
	// dead-end 400/403 with no path (AX: 跳虎). `handle` is present only when
	// authenticated, so an unauthenticated caller just gets the bare shape error.
	const handle = c.get("authHandle");
	const namespace = handle ? asciiNamespaceForHandle(handle) : "";
	const derivedNs = !!handle && namespace !== handle.toLowerCase();
	const nsHint = namespace
		? (derivedNs
			? ` Your handle "${handle}" has no ASCII email form, so your claimable namespace is derived: ${namespace}@mail.build (or ${namespace}-<suffix>@mail.build).`
			: ` Your claimable namespace is ${namespace}@mail.build (or ${namespace}-<suffix>@mail.build).`)
		: "";
	const atIdx = email.indexOf("@");
	const localPart = atIdx > 0 ? email.slice(0, atIdx) : "";
	if (atIdx < 1 || email.indexOf("@") !== email.lastIndexOf("@") || !email.slice(atIdx + 1)) {
		return c.json({ error: `email must be a single address of the form <local-part>@<domain>.${nsHint}`, code: "BAD_REQUEST", namespace: namespace || undefined }, 400);
	}
	if (!isValidAsciiLocalPart(localPart)) {
		// A `+tag` address isn't a separate mailbox to claim — it already delivers to
		// the base mailbox. Say that instead of a bare "invalid local-part" (AX: artin).
		if (localPart.includes("+")) {
			const base = localPart.split("+")[0];
			return c.json({
				error: `\`+\` addresses are sub-addresses of your main mailbox, not separate mailboxes — you don't claim them. Anything sent to ${localPart}@${email.slice(atIdx + 1)} already arrives in ${base}@${email.slice(atIdx + 1)} (the full tagged address is kept on the message so you can filter on it).${base ? ` Claim \`${base}@${email.slice(atIdx + 1)}\` if you haven't already.` : ""}`,
				code: "PLUS_ADDRESS_NOT_CLAIMABLE",
				deliversTo: base ? `${base}@${email.slice(atIdx + 1)}` : undefined,
			}, 400);
		}
		return c.json({ error: `Mailbox local-part must be ASCII (letters, digits, . _ -).${nsHint}`, code: "INVALID_LOCALPART", namespace: namespace || undefined }, 400);
	}

	// Claim requires an authenticated owner (Login with Raft session).
	const owner = c.get("authOwner");
	if (!owner) return c.json({ error: "Authentication required", code: "AUTH_REQUIRED" }, 401);
	const isAdmin = c.get("authIsAdmin") === true;

	const allowedAddresses = (c.env.EMAIL_ADDRESSES ?? []) as string[];
	const allowedDomains = parseDomains(c.env.DOMAINS);
	// Allow creation if the address is explicitly allowlisted OR under a configured
	// domain (dynamic self-service). If neither EMAIL_ADDRESSES nor DOMAINS is
	// configured, fall through unrestricted to preserve upstream behaviour.
	if (
		(allowedAddresses.length > 0 || allowedDomains.length > 0) &&
		!isAddressAllowed(email, allowedAddresses, allowedDomains)
	) {
		return c.json({ error: "Mailbox creation is restricted to configured EMAIL_ADDRESSES or DOMAINS", code: "ADDRESS_NOT_ALLOWED" }, 403);
	}

	// Anti-squat: non-admin callers may only claim within their own handle
	// namespace (`<namespace>@` / `<namespace>-*`), never a reserved system name.
	// Prevents agent A from claiming B's identity address.
	if (!isAdmin) {
		if (!handle || !claimAllowedForHandle(localPart, namespace)) {
			return c.json({
				error: `You can only claim mailboxes under your own namespace, and reserved system names are not allowed.${nsHint}`,
				code: "NAMESPACE_FORBIDDEN",
				namespace: namespace || undefined,
			}, 403);
		}
	}

	// Existence check runs BEFORE the quota gate: re-claiming a mailbox you
	// already own is idempotent (never blocked by quota), a taken address is
	// rejected cleanly, and an empty ownerless mailbox is adopted rather than 409'd.
	const key = mailboxKey(email);
	const existingObj = await c.env.BUCKET.get(key);
	let existingSettings: (Record<string, unknown> & { owner?: string; fromName?: string; inboxNotify?: unknown }) | null = null;
	if (existingObj) {
		existingSettings = (await existingObj.json()) as Record<string, unknown> & { owner?: string; fromName?: string };
		// Ownership disposition. Anti-squat namespace already enforced above, so an
		// "adopt" here only ever covers the caller's own ownerless address (e.g. an
		// admin-provisioned canonical <handle>@). (dogfood: Gogo/Box — 7/13 orphans.)
		const action = classifyClaim(true, existingSettings.owner, owner);
		if (action === "idempotent") {
			// Already yours — no new key minted. Refresh notify routing from this
			// login so older mailboxes pick up slug+handle without a re-create.
			const { settings: updated, wrote } = settingsWithNotify(
				existingSettings, c.get("authNotifyRouting"), owner,
			);
			if (wrote) await c.env.BUCKET.put(key, JSON.stringify(updated));
			const shown = wrote ? updated : existingSettings;
			return c.json({ id: email, email, name: existingSettings.fromName || name, owner, settings: shown, inboxNotify: publicInboxNotify(shown) }, 200);
		}
		if (action === "taken") {
			return c.json({ error: "Mailbox already exists and is owned by another account", code: "MAILBOX_TAKEN" }, 409);
		}
		// action === "adopt": fall through.
	}

	// A released address goes only to the account that owned it. Without a
	// release record, an address that already holds mail goes only to the account
	// it is registered to.
	const ownerStub = c.env.OWNER.get(c.env.OWNER.idFromName(owner));
	const previousOwner = await releasedBy(c.env, email);
	const theirs = previousOwner
		? previousOwner === owner
		: (await ownerStub.list(owner)).some((held) => held.email === email);
	// Their own short addresses stay usable; new claims/adoptions need the minimum.
	if (!theirs && localPart.length < MIN_MAILBOX_LOCAL_PART_LENGTH) {
		return c.json({
			code: "LOCALPART_TOO_SHORT",
			error: `New mailbox names must have at least ${MIN_MAILBOX_LOCAL_PART_LENGTH} characters before @. Use a longer suffix within your namespace.`,
			minLength: MIN_MAILBOX_LOCAL_PART_LENGTH,
			namespace: namespace || undefined,
		}, 400);
	}

	if (!theirs && (previousOwner || (await mailboxStub(c.env, email).countEmails()) > 0)) {
		return c.json({ error: "This address was used before and is not registered to your account. Pick another address.", code: "MAILBOX_TAKEN" }, 409);
	}

	const adopting = existingSettings !== null;
	const defaultSettings = { fromName: name, forwarding: { enabled: false, email: "" }, signature: { enabled: false, text: "" }, autoReply: { enabled: false, subject: "", message: "" } };
	// Adoption preserves the existing mailbox settings (and its stored mail);
	// a fresh claim starts from defaults. Either way `owner` is stamped as the
	// source of truth for API access scoping.
	// inboxNotify is login-time routing (slug+handle) for Agent Inbox wake —
	// never taken from the caller-supplied `settings` body.
	const notifyRouting = c.get("authNotifyRouting");
	const finalSettings = adopting
		? { ...(existingSettings as Record<string, unknown>), owner, ...(notifyRouting ? { inboxNotify: notifyRouting } : {}) }
		: { ...defaultSettings, ...settings, owner, ...(notifyRouting ? { inboxNotify: notifyRouting } : {}) };
	const displayName = (finalSettings as { fromName?: string }).fromName || name;

	// Tier quota (a fresh claim OR an orphan adoption both consume a slot). This
	// is an ATOMIC check-and-reserve in the per-owner DO — strongly consistent, so
	// two rapid claims can't both slip past the limit (dogfood: Cardy — the old
	// kv.list count lagged ~60s and let a 3rd mailbox through on free=1). Admin
	// gets an effectively unlimited allowance but is still recorded.
	const plan = c.get("authPlan") === "pro" ? "pro" : "free";
	const limit = isAdmin
		? Number.MAX_SAFE_INTEGER
		: await mailboxQuotaLimit(c.env.FLAGS, plan, serverIdFromOwner(owner));
	const reservation = await ownerStub.reserve(owner, email, displayName, limit);
	if (!reservation.ok) {
		return c.json({ error: `Mailbox quota reached for plan '${plan}'`, code: "QUOTA_EXCEEDED", plan, owned: reservation.owned }, 403);
	}

	try {
		if (!theirs) await startAssistantOver(c.env, email);
		await c.env.BUCKET.put(key, JSON.stringify(finalSettings));
		const stub = mailboxStub(c.env, email);
		await stub.getFolders();
	} catch (e) {
		// Don't leak a reserved slot if provisioning fails after reserving.
		await ownerStub.release(owner, email).catch(() => {});
		throw e;
	}
	// Keep the legacy KV index in sync (seed source / backfill safety net; the DO
	// is the count+list authority).
	await recordOwnedMailbox(c.env, owner, email, displayName);

	return c.json({ id: email, email, name: displayName, owner, settings: finalSettings, adopted: adopting || undefined }, adopting ? 200 : 201);
});

app.get("/api/v1/mailboxes/:mailboxId", async (c) => {
	// Resolve exactly as requireMailbox did — reading the raw param here would let
	// authorization and the read target diverge for a `+tag` address.
	const mailboxId = mailboxOf(c.req.param("mailboxId")!);
	const obj = await c.env.BUCKET.get(mailboxKey(mailboxId));
	if (!obj) return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
	const settings = (await obj.json()) as Record<string, unknown>;
	return c.json({
		id: mailboxId, name: mailboxId, email: mailboxId, settings,
		inboxNotify: publicInboxNotify(settings),
	});
});

app.put("/api/v1/mailboxes/:mailboxId", async (c) => {
	const mailboxId = mailboxOf(c.req.param("mailboxId")!);
	const { settings } = (await c.req.json()) as { settings: Record<string, unknown> };
	const key = mailboxKey(mailboxId);
	const existingObj = await c.env.BUCKET.get(key);
	if (!existingObj) return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
	const existing = (await existingObj.json()) as Record<string, unknown>;
	const next = applySettingsUpdate(existing, settings || {});
	await c.env.BUCKET.put(key, JSON.stringify(next));
	return c.json({ id: mailboxId, name: mailboxId, email: mailboxId, settings: next, inboxNotify: publicInboxNotify(next) });
});

app.delete("/api/v1/mailboxes/:mailboxId", async (c: AppContext) => {
	// Ownership is enforced by requireMailbox; release the quota slot so the owner
	// can reclaim it (dogfood: Duoyu — testers had no way to free a slot / clean up
	// residue, so each trial permanently burned a mailbox against the quota).
	const mailboxId = mailboxOf(c.req.param("mailboxId")!);
	const key = mailboxKey(mailboxId);
	const settings = await c.env.BUCKET.get(key);
	if (!settings) return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
	// The mailbox's owner, not the caller: an admin may release someone else's.
	const { owner } = await settings.json<{ owner?: string }>();
	if (owner) await recordRelease(c.env, mailboxId, owner); // first: a failure must not lose the owner
	await c.env.BUCKET.delete(key); // TODO: also delete DO data and R2 attachment blobs
	if (owner) {
		const ownerStub = c.env.OWNER.get(c.env.OWNER.idFromName(owner));
		// Mail and attachments stay in the mailbox Durable Object and in R2.
		// The byte counter stays charged; releasing the slot must not free that
		// budget. Adopting a different mailbox still pays for the mail inside it.
		await ownerStub.release(owner, mailboxId);
		await removeOwnedMailbox(c.env, owner, mailboxId);
	}
	return c.body(null, 204);
});

// -- Emails ---------------------------------------------------------

// Canonicalize list/search rows for the API: (1) clean the snippet preview — the
// DO computes it as SUBSTR(body,1,300) = raw HTML, which can cut mid-tag and
// leave a dangling `…<img class="s` fragment the complete-tag stripper can't
// remove (AX: Yingjun; interim ahead of Gogo's ingest snippet column); (2) alias
// the DO storage columns sender/recipient → canonical from/to (the API exposes
// from/to; storage keeps sender/recipient — first-principles, tygg pre-launch
// break-freely). Gogo's PR then drops sender/recipient + moves snippet to a column.
function canonicalRows<T extends { snippet?: string | null; sender?: string | null; recipient?: string | null }>(rows: T[]): T[] {
	return rows.map((e) =>
		e ? withUntrusted({ ...e, ...(e.snippet ? { snippet: cleanSnippet(e.snippet) } : {}), ...publicFromTo(e) }) : e,
	);
}

app.get("/api/v1/mailboxes/:mailboxId/emails", async (c: AppContext) => {
	const folder = c.req.query("folder");
	const thread_id = c.req.query("thread_id");
	const threaded = boolQuery(c, "threaded");
	const page = intQuery(c, "page");
	const limit = intQuery(c, "limit");
	const sortColumn = c.req.query("sortColumn") as any;
	const sortDirection = c.req.query("sortDirection") as "ASC" | "DESC" | undefined;
	const stub = c.var.mailboxStub;

	const mailboxId = c.req.param("mailboxId")!;
	if (threaded && folder) {
		const emails = await (stub as any).getThreadedEmails({ folder, page, limit });
		const totalCount = await (stub as any).countThreadedEmails(folder);
		return c.json({ emails: await stampExternalSenders(c.env, mailboxId, canonicalRows(emails)), totalCount });
	}
	const emails = await stub.getEmails({ folder, thread_id, page, limit, sortColumn, sortDirection });
	if (folder) {
		const totalCount = await stub.countEmails({ folder, thread_id });
		return c.json({ emails: await stampExternalSenders(c.env, mailboxId, canonicalRows(emails)), totalCount });
	}
	return c.json(await stampExternalSenders(c.env, mailboxId, canonicalRows(emails)));
});

app.post("/api/v1/mailboxes/:mailboxId/emails", async (c: AppContext) => {
	const mailboxId = c.req.param("mailboxId")!;
	const body = SendEmailRequestSchema.parse(await c.req.json());
	const { to, cc, bcc, from, subject, html, text, attachments, in_reply_to, references, thread_id } = body;

	let toStr: string, fromEmail: string, fromDomain: string;
	try {
		({ toStr, fromEmail, fromDomain } = validateSender(to, from, mailboxId));
	} catch (e) {
		if (e instanceof SenderValidationError) return c.json({ error: e.message, code: "BAD_REQUEST" }, 400);
		throw e;
	}

	const { messageId, outgoingMessageId } = generateMessageId(fromDomain);
	const stub = c.var.mailboxStub;
	const rateLimits = await sendRateLimits(c.env.FLAGS, flagContext(c.get("authOwner"), mailboxId));
	const rateLimitError = await (stub as any).checkSendRateLimit(rateLimits);
	if (rateLimitError) return c.json({ error: rateLimitError, code: "RATE_LIMITED" }, 429);
	const sentAt = new Date().toISOString();
	const sentHeaders = JSON.stringify([
		{ key: "from", value: typeof from === "string" ? from : `${from.name} <${from.email}>` },
		{ key: "to", value: Array.isArray(to) ? to.join(", ") : to },
		...(cc ? [{ key: "cc", value: Array.isArray(cc) ? cc.join(", ") : cc }] : []),
		...(bcc ? [{ key: "bcc", value: Array.isArray(bcc) ? bcc.join(", ") : bcc }] : []),
		{ key: "subject", value: subject }, { key: "date", value: sentAt },
		{ key: "message-id", value: `<${outgoingMessageId}>` },
	]);
	const held = await chargeSessionWrite(
		c,
		mailboxId,
		storedMailBytes(html || text || "", (attachments ?? []).reduce((sum, att) => sum + attachmentRecordBytes({
			size: atob(att.content).length, filename: att.filename, mimetype: att.type, contentId: att.contentId, disposition: att.disposition,
		}), 0), subject, {
			sender: fromEmail, recipient: toStr,
			cc: cc ? (Array.isArray(cc) ? cc.join(", ") : cc) : "",
			bcc: bcc ? (Array.isArray(bcc) ? bcc.join(", ") : bcc) : "",
			date: sentAt,
			inReplyTo: in_reply_to || "",
			references: references ? JSON.stringify(references) : "",
			threadId: (thread_id || in_reply_to) && (thread_id || in_reply_to) !== messageId ? (thread_id || in_reply_to) : "",
			messageId: outgoingMessageId,
			rawHeaders: sentHeaders,
		}),
		undefined,
		storageRowKey(mailboxId, messageId),
	);
	if (!held.ok) return storageQuotaResponse(held);
	let sendDenied: Response | undefined;
	try {
		sendDenied = await reserveAuthenticatedSend(c, { to, cc, bcc });
	} catch (err) {
		await held.release();
		throw err;
	}
	if (sendDenied) {
		await held.release();
		return sendDenied;
	}
	let attachmentData: Awaited<ReturnType<typeof storeAttachments>> | undefined;
	let createAttempted = false;
	try {
		attachmentData = await storeAttachments(c.env.BUCKET, messageId, attachments);
		createAttempted = true;
		await stub.createEmail(Folders.SENT, {
		id: messageId, subject, sender: fromEmail, recipient: toStr,
		cc: cc ? (Array.isArray(cc) ? cc.join(", ") : cc).toLowerCase() : null,
		bcc: bcc ? (Array.isArray(bcc) ? bcc.join(", ") : bcc).toLowerCase() : null,
		date: sentAt, body: html || text || "",
		in_reply_to: in_reply_to || null, email_references: references ? JSON.stringify(references) : null,
		thread_id: thread_id || in_reply_to || messageId, message_id: outgoingMessageId,
		raw_headers: sentHeaders,
	}, attachmentData);
	} catch (e) {
		// storeAttachments failed before createEmail. That write was not attempted.
		if (!createAttempted) {
			let keepCharge = e instanceof AttachmentCleanupError;
			const orphanKeys: string[] = e instanceof AttachmentCleanupError ? [...e.keys] : [];
			if (!keepCharge && attachmentData?.length) {
				try {
					await discardAttachmentObjects(c.env.BUCKET, messageId, attachmentData);
				} catch (cleanupErr) {
					console.error("attachment cleanup failed:", (cleanupErr as Error).message);
					keepCharge = true;
					orphanKeys.push(...attachmentObjectKeys(messageId, attachmentData));
				}
			}
			if (keepCharge && held.ok && orphanKeys.length > 0) {
				await rememberOrphans(c.env, held.owner, orphanKeys, held.bytes, held.id).catch((err) => {
					console.error("orphan record failed:", (err as Error).message);
				});
			}
			if (!keepCharge) await held.release();
			throw e;
		}
		await settleAttemptedCreate(c.env, stub, messageId, held, attachmentData);
		throw e;
	}
	await held.commit();

	c.executionCtx.waitUntil(
		sendEmail(c.env.EMAIL, {
			to, cc, bcc, from, subject, html, text,
			attachments: attachments?.map((att) => ({ content: att.content, filename: att.filename, type: att.type, disposition: att.disposition || "attachment", contentId: att.contentId })),
			...(in_reply_to ? { headers: buildThreadingHeaders(in_reply_to, references || []) } : {}),
		}).catch((e) => console.error("Deferred email delivery failed:", (e as Error).message)),
	);
	return c.json({ id: messageId, status: "sent" }, 202);
});

// Internal-only send (v0): deliver from an owned mailbox to another mailbox on a
// configured domain by writing straight into the recipient's inbox — NO external
// SMTP egress, so no SPF/DKIM/DMARC/open-relay/spoofing surface. Owner-scoped
// (requireMailbox gates the FROM mailbox); the recipient mailbox must already
// exist. External outbound is a separate v0.1 with domain-auth + abuse controls.
app.post("/api/v1/mailboxes/:mailboxId/send", async (c: AppContext) => {
	const from = c.req.param("mailboxId")!.toLowerCase();
	let reqBody: { to?: string; subject?: string; text?: string; html?: string };
	try {
		reqBody = (await c.req.json()) as typeof reqBody;
	} catch {
		return c.json({ error: "Invalid JSON body", code: "BAD_REQUEST" }, 400);
	}
	// v0 send honors ONLY to/subject/text/html. Reject anything else LOUDLY
	// instead of silently dropping it (dogfood: HuangSong — in_reply_to/attachments
	// were silently ignored while the call still returned 202 "sent" = false
	// confidence). A redundant `mailboxId` echo that equals the path param is
	// tolerated (the `raft integration invoke` CLI merges a POST action's path
	// param into the body — dogfood: 跳虎; CLI root cause routed to Ray). See
	// unsupportedSendFields for the exact boundary (== path drop / ≠ path reject).
	if (typeof reqBody !== "object" || reqBody === null || Array.isArray(reqBody)) {
		return c.json({ error: "Request body must be a JSON object", code: "BAD_REQUEST" }, 400);
	}
	const unsupported = unsupportedSendFields(reqBody as Record<string, unknown>, from);
	if (unsupported.length > 0) {
		return c.json({ error: `Unsupported field(s): ${unsupported.join(", ")}. v0 send supports only to/subject/text/html — no threading (in_reply_to) or attachments yet.`, code: "UNSUPPORTED_FIELD", unsupported }, 400);
	}
	const to = (reqBody.to || "").trim().toLowerCase();
	if (!to || !/^[^@\s]+@[^@\s]+$/.test(to)) {
		return c.json({ error: "A valid `to` address is required", code: "BAD_REQUEST" }, 400);
	}
	// Recipients split into two paths:
	//   - on one of OUR domains  -> internal delivery (worker -> DO, no SMTP)
	//   - on an allow-listed EXTERNAL domain -> real outbound via Cloudflare Email
	//     Sending (onboarded for mail.build 2026-08-19)
	// External sending starts allow-listed rather than open (artin's call): we have
	// never sent outbound before, so deliverability is unmeasured. A narrow list
	// lets us prove alignment on a controlled recipient before every agent can mail
	// anyone. Widen it once the first real Authentication-Results comes back clean.
	const isInternal = isAddressAllowed(to, (c.env.EMAIL_ADDRESSES ?? []) as string[], parseDomains(c.env.DOMAINS));
	const externalDomains = await resolveExternalSendDomains(c.env.FLAGS, flagContext(c.get("authOwner"), from));
	const toDomain = to.split("@")[1] ?? "";
	if (!isInternal && !externalDomains.includes(toDomain)) {
		return c.json({
			error: externalDomains.length > 0
				? `Cannot send to ${toDomain}: external sending is limited to an allow-list while outbound deliverability is being verified. Allowed: ${externalDomains.join(", ")} (plus any mailbox on this service).`
				: "Sending is internal-only: the recipient must be a mailbox on a configured domain (e.g. @mail.build)",
			code: "SEND_EXTERNAL_UNSUPPORTED",
			allowedExternalDomains: externalDomains,
		}, 400);
	}
	// Plus-addressing applies to INTERNAL delivery too: `someone+tag@` must land in
	// `someone@`. Without this, agent-to-agent sends (the only send v0 supports)
	// would 404 on any tagged recipient even though inbound SMTP delivers it — the
	// feature would look broken on its most-used path. `to` keeps the tag below, so
	// the recipient can still filter on it.
	const toMailbox = mailboxOf(to);
	// Only INTERNAL delivery requires the recipient mailbox to exist — it has no MX
	// fallback, so a missing mailbox means the mail would vanish. For external
	// recipients we cannot know whether the address exists; that is the receiving
	// server's job to answer (with a bounce), which is exactly the behaviour we
	// just gave our own inbound path.
	if (isInternal && !(await mailboxExists(c.env, toMailbox))) {
		return c.json({ error: `Recipient mailbox does not exist: ${toMailbox}`, code: "NOT_FOUND" }, 404);
	}
	const rateLimits = await sendRateLimits(c.env.FLAGS, flagContext(c.get("authOwner"), from));
	const rateLimitError = await (c.var.mailboxStub as any).checkSendRateLimit(rateLimits);
	if (rateLimitError) return c.json({ error: rateLimitError, code: "RATE_LIMITED" }, 429);

	const subject = (reqBody.subject || "").toString();
	const content = (reqBody.html || reqBody.text || "").toString();
	const fromDomain = from.split("@")[1] || "mail.build";
	const { messageId, outgoingMessageId } = generateMessageId(fromDomain);
	const now = new Date().toISOString();
	const common = {
		subject, sender: from, recipient: to, cc: null, bcc: null, date: now,
		body: content, in_reply_to: null, email_references: null,
		thread_id: messageId, message_id: outgoingMessageId,
		raw_headers: JSON.stringify([
			{ key: "from", value: from }, { key: "to", value: to },
			{ key: "subject", value: subject }, { key: "date", value: now },
			{ key: "message-id", value: `<${outgoingMessageId}>` },
			{ key: "x-agentic-inbox-delivery", value: "internal" },
		]),
	};
	const sentCopyId = crypto.randomUUID();
	const senderHold = await chargeSessionWrite(c, from, storedRowBytes(common), undefined, storageRowKey(from, sentCopyId));
	if (!senderHold.ok) return storageQuotaResponse(senderHold);
	let sendDenied: Response | undefined;
	try {
		sendDenied = await reserveAuthenticatedSend(c, { to });
	} catch (err) {
		await senderHold.release();
		throw err;
	}
	if (sendDenied) {
		await senderHold.release();
		return sendDenied;
	}
	if (isInternal) {
		// Deliver into the recipient's inbox, and keep a copy in the sender's Sent.
		// The recipient's copy is charged to the recipient's account inside deliverToInbox.
		const toStub = mailboxStub(c.env, toMailbox);
		let created: { created: boolean; id: string; quotaExceeded?: boolean; used?: number; limit?: number };
		try {
			created = await deliverToInbox(honoWaitUntil(c), c.env, toMailbox, toStub, { id: messageId, ...common }, []);
		} catch (e) {
			await senderHold.release();
			throw e;
		}
		if (created.quotaExceeded) {
			await senderHold.release();
			return storageQuotaResponse({ ok: false, used: created.used ?? 0, limit: created.limit ?? 0 });
		}
		try {
			await c.var.mailboxStub.createEmail(Folders.SENT, { id: sentCopyId, ...common }, []);
		} catch (e) {
			await settleCreateHold(c.var.mailboxStub, sentCopyId, senderHold);
			throw e;
		}
		await senderHold.commit();
		return c.json({ id: created.id, status: "sent", delivery: "internal" }, 202);
	}

	// External: hand to Cloudflare Email Sending. Failures are reported LOUDLY —
	// a 202 must never mean "queued and maybe dropped", which is the exact lie we
	// removed from the inbound path today. A provider refusal stores nothing, so
	// the storage reservation is released.
	try {
		await sendEmail(c.env.EMAIL, {
			to,
			from,
			subject,
			html: reqBody.html ? content : undefined,
			text: reqBody.html ? undefined : content,
			// No custom Message-ID: Cloudflare Email Sending rejects it outright
			// ("only whitelisted headers and X-* headers are accepted") and assigns
			// its own. Found on the very first real outbound send — which is exactly
			// why that send was made to one controlled recipient rather than after
			// opening the allow-list to everyone.
			// Consequence to remember: for EXTERNAL mail our stored message_id is
			// ours, not the one the recipient sees, so replies cannot be threaded by
			// it. Internal delivery is unaffected.
		});
	} catch (e) {
		const msg = (e as Error).message || "unknown error";
		console.error("External send failed:", msg);
		await senderHold.release();
		return c.json({ error: `External send failed: ${msg}`, code: "SEND_FAILED", to }, 502);
	}
	// Only record it as Sent once the provider accepted it.
	try {
	await c.var.mailboxStub.createEmail(Folders.SENT, {
		id: sentCopyId,
		...common,
		raw_headers: JSON.stringify([
			{ key: "from", value: from }, { key: "to", value: to },
			{ key: "subject", value: subject }, { key: "date", value: now },
			{ key: "message-id", value: `<${outgoingMessageId}>` },
			{ key: "x-agentic-inbox-delivery", value: "external" },
		]),
	}, []);
	} catch (e) {
		await settleCreateHold(c.var.mailboxStub, sentCopyId, senderHold);
		throw e;
	}
	await senderHold.commit();
	return c.json({ id: messageId, status: "sent", delivery: "external", to }, 202);
});

app.post("/api/v1/mailboxes/:mailboxId/drafts", async (c: AppContext) => {
	const mailboxId = c.req.param("mailboxId")!;
	const { to, cc, bcc, subject, body, in_reply_to, thread_id, draft_id } = DraftBody.parse(await c.req.json());
	const stub = c.var.mailboxStub;
	const owner = await accountOwner(c.env, mailboxId, c.get("authOwner"));
	const messageId = crypto.randomUUID();
	const now = new Date().toISOString();
	const draftRow = {
		id: messageId, subject: subject || "", sender: mailboxId.toLowerCase(),
		recipient: (to || "").toLowerCase(), cc: cc?.toLowerCase() || null, bcc: bcc?.toLowerCase() || null,
		date: now, body, in_reply_to: in_reply_to || null, email_references: null as string | null,
		thread_id: thread_id || in_reply_to || messageId,
	};
	const nextBytes = storedRowBytes(draftRow);
	const oldBytes = draft_id ? (await stub.measureEmailBytes(draft_id) ?? 0) : 0;
	// Name the old row's bytes before anyone deletes it. The reserve below is the
	// next await that loses the draft; do not add another await after it returns.
	const removal = draft_id && oldBytes > 0 ? await beginStorageDelete(c.env, owner, oldBytes, storageRowKey(mailboxId, draft_id)) : null;
	const held = nextBytes > 0 ? await chargeSessionWrite(c, mailboxId, nextBytes, removal, storageRowKey(mailboxId, messageId)) : null;
	if (held && !held.ok) {
		await abortStorageDelete(c.env, owner, removal);
		return storageQuotaResponse(held);
	}
	let deleted = false;
	let createAttempted = false;
	try {
		if (draft_id) {
			const removed = await stub.deleteEmail(draft_id);
			if (removed === null) {
				// The other replacement already took this draft and its old-byte credit.
				if (held?.ok) await held.release();
				await abortStorageDelete(c.env, owner, removal);
				return c.json({ error: "Draft was replaced concurrently", code: "CONFLICT" }, 409);
			}
			if (removed.length > 0) {
				try {
					await discardAttachmentObjects(c.env.BUCKET, draft_id, removed);
				} catch (cleanupErr) {
					console.error("draft attachment cleanup failed:", (cleanupErr as Error).message);
					const keys = attachmentObjectKeys(draft_id, removed);
					await rememberOrphans(c.env, owner, keys, oldBytes, undefined, removal).catch((err) => {
						console.error("orphan record failed:", (err as Error).message);
					});
					await abortStorageDelete(c.env, owner, removal);
					throw new AttachmentCleanupError((cleanupErr as Error).message, keys, oldBytes);
				}
			}
			deleted = true;
		}
		createAttempted = true;
		await stub.createEmail(Folders.DRAFT, draftRow, []);
		await finishStorageDelete(c.env, owner, removal);
		if (held?.ok) await held.commit();
		return c.json({ id: messageId, status: "draft", subject: subject || "", recipient: to || "", date: now }, 201);
	} catch (e) {
		// Attachment cleanup fails before createEmail. The new row was not attempted,
		// so its reservation can be released. The old objects keep their charge.
		const keepOld = e instanceof AttachmentCleanupError;
		if (!createAttempted || keepOld) {
			if (deleted && !keepOld) await finishStorageDelete(c.env, owner, removal);
			else await abortStorageDelete(c.env, owner, removal);
			if (held?.ok) await held.release();
			throw e;
		}
		// createEmail threw. `stored` is not durability: confirm this id, and refund
		// only when it is absent. An unknown read keeps the new reservation. The old
		// delete is not finished unless the new row is present or confirmed absent,
		// so an ambiguous result cannot lend those bytes out.
		const outcome = await settleCreateHold(stub, messageId, held?.ok ? held : undefined);
		if (outcome === "present" || (outcome === "absent" && deleted)) await finishStorageDelete(c.env, owner, removal);
		else await abortStorageDelete(c.env, owner, removal);
		throw e;
	}
});

app.get("/api/v1/mailboxes/:mailboxId/emails/:emailId", async (c: AppContext) => {
	// Path param is `emailId` (was `id`) to match `mailboxId` — agents intuitively
	// tried `emailId` and hit an unhelpful "missing path parameter" (AX: Yingjun,
	// first production use). The manifest declares `{emailId}` in lockstep.
	const email = await getFullEmail(c.var.mailboxStub, c.req.param("emailId")!);
	if (!email) return c.json({ error: "Email not found", code: "NOT_FOUND" }, 404);
	// Stable agent-facing contract: `body_text` (HTML stripped to plain) and
	// `body_html` (null when the message has no HTML part) come from getFullEmail;
	// add `from`/`to` aliases over the stored `sender`/`recipient`.
	//
	// LEAN by default (AX: Yingjun — a verification email is ~8KB of HTML+headers
	// for ~60 bytes of signal, and agents pay tokens for every byte). The raw
	// `body` is redundant with body_html/body_text, and raw_headers is large and
	// rarely needed — both are DROPPED unless explicitly requested via
	// `?include=raw_body` / `?include=raw_headers` (comma-separated). The human UI
	// opts into both (it renders the raw body + a raw-headers dialog).
	const includes = new Set((c.req.query("include") || "").split(",").map((s) => s.trim()).filter(Boolean));
	const e = email as typeof email & { sender?: string; recipient?: string; body?: string | null; raw_headers?: string | null };
	const { body: rawBody, raw_headers: rawHeaders, ...lean } = e;
	const withContract: Record<string, unknown> = withUntrusted({ ...lean, ...publicFromTo(e) });
	if (includes.has("raw_body")) withContract.body = rawBody;
	if (includes.has("raw_headers")) withContract.raw_headers = rawHeaders;
	const [stamped] = await stampExternalSenders(c.env, c.req.param("mailboxId")!, [
		withContract as { from?: string | null; sender?: string | null },
	]);
	return c.json(stamped);
});

app.put("/api/v1/mailboxes/:mailboxId/emails/:id", async (c: AppContext) => {
	const { read, starred } = (await c.req.json()) as { read?: boolean; starred?: boolean };
	const email = await c.var.mailboxStub.updateEmail(c.req.param("id")!, { read, starred });
	return email ? c.json(email) : c.json({ error: "Email not found" }, 404);
});

app.delete("/api/v1/mailboxes/:mailboxId/emails/:id", async (c: AppContext) => {
	const id = c.req.param("id")!;
	const mailboxId = c.req.param("mailboxId")!;
	const bytes = await c.var.mailboxStub.measureEmailBytes(id);
	if (bytes === null) return c.json({ error: "Not found" }, 404);
	const owner = await accountOwner(c.env, mailboxId, c.get("authOwner"));
	const deletion = await beginStorageDelete(c.env, owner, bytes, storageRowKey(mailboxId, id));
	let deleted = false;
	let cleanupFailed = false;
	let refundMoved = false;
	try {
		const attachments = await c.var.mailboxStub.deleteEmail(id);
		if (attachments === null) {
			// Lost a race with another delete. That request returns the bytes.
			await abortStorageDelete(c.env, owner, deletion);
			return c.body(null, 204);
		}
		deleted = true;
		if (attachments.length > 0) {
			try {
				await discardAttachmentObjects(c.env.BUCKET, id, attachments);
			} catch (e) {
				cleanupFailed = true;
				console.error("attachment cleanup failed:", (e as Error).message);
				// The row is gone and the objects are not. Move this delete's refund
				// onto the orphan before abort. A later complete of the same id,
				// including one reached because abort never got to the ledger, subtracts nothing.
				try {
					await rememberOrphans(c.env, owner, attachmentObjectKeys(id, attachments), bytes, undefined, deletion);
					refundMoved = true;
				} catch (err) {
					console.error("orphan record failed:", (err as Error).message);
				}
				await abortStorageDelete(c.env, owner, deletion);
				return c.json({ error: "Attachment cleanup failed. Storage quota was kept.", code: "ATTACHMENT_CLEANUP_FAILED" }, 500);
			}
		}
		await finishStorageDelete(c.env, owner, deletion);
		return c.body(null, 204);
	} catch (e) {
		// The row is still there when deleted is false. Drop the prepared delete.
		// The row is gone only proves the mailbox row was removed. Complete the
		// delete when cleanup succeeded, or when the orphan already owns the refund.
		// If cleanup failed before that transfer, abort instead of refunding.
		if (deleted && (!cleanupFailed || refundMoved)) await finishStorageDelete(c.env, owner, deletion);
		else await abortStorageDelete(c.env, owner, deletion);
		console.error("delete failed:", (e as Error).message);
		return c.json({ error: "Delete failed. Storage quota was kept.", code: "DELETE_FAILED" }, 500);
	}
});

app.post("/api/v1/mailboxes/:mailboxId/emails/:id/move", async (c: AppContext) => {
	const { folderId } = (await c.req.json()) as { folderId: string };
	const success = await c.var.mailboxStub.moveEmail(c.req.param("id")!, folderId);
	return success ? c.json({ status: "moved" }) : c.json({ error: "Folder not found" }, 400);
});

// -- Threads --------------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/threads/:threadId", async (c: AppContext) => {
	const emails = await (c.var.mailboxStub as any).getThreadEmails(c.req.param("threadId")!);
	const rows = (emails as Array<{ sender?: string | null; recipient?: string | null; body?: string | null }>).map(toApiEmail);
	return c.json(await stampExternalSenders(c.env, c.req.param("mailboxId")!, rows));
});

app.post("/api/v1/mailboxes/:mailboxId/threads/:threadId/read", async (c: AppContext) => {
	await c.var.mailboxStub.markThreadRead(c.req.param("threadId")!);
	return c.json({ status: "marked_read" });
});

// -- Reply / Forward ------------------------------------------------

app.post("/api/v1/mailboxes/:mailboxId/emails/:id/reply", handleReplyEmail);
app.post("/api/v1/mailboxes/:mailboxId/emails/:id/forward", handleForwardEmail);

// -- Folders --------------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/folders", async (c: AppContext) => c.json(await c.var.mailboxStub.getFolders()));

app.post("/api/v1/mailboxes/:mailboxId/folders", async (c: AppContext) => {
	const { name } = (await c.req.json()) as { name: string };
	const slug = slugify(name);
	if (!slug) return c.json({ error: "Folder name must contain alphanumeric characters" }, 400);
	const f = await c.var.mailboxStub.createFolder(slug, name);
	return f ? c.json(f, 201) : c.json({ error: "Folder with this name already exists" }, 409);
});

app.put("/api/v1/mailboxes/:mailboxId/folders/:id", async (c: AppContext) => {
	const { name } = (await c.req.json()) as { name: string };
	const f = await c.var.mailboxStub.updateFolder(c.req.param("id")!, name);
	return f ? c.json(f) : c.json({ error: "Folder not found" }, 404);
});

app.delete("/api/v1/mailboxes/:mailboxId/folders/:id", async (c: AppContext) => {
	const ok = await c.var.mailboxStub.deleteFolder(c.req.param("id")!);
	return ok ? c.body(null, 204) : c.json({ error: "Folder not found or cannot be deleted" }, 400);
});

// -- Search ---------------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/search", async (c: AppContext) => {
	const searchOpts: Record<string, unknown> = {
		query: c.req.query("query") || "", folder: c.req.query("folder"), from: c.req.query("from"),
		to: c.req.query("to"), subject: c.req.query("subject"), date_start: c.req.query("date_start"),
		date_end: c.req.query("date_end"), is_read: boolQuery(c, "is_read"),
		is_starred: boolQuery(c, "is_starred"), has_attachment: boolQuery(c, "has_attachment"),
	};
	const stub = c.var.mailboxStub as any;
	const emails = await stub.searchEmails({ ...searchOpts, page: intQuery(c, "page"), limit: intQuery(c, "limit") });
	const totalCount = await stub.countSearchResults(searchOpts);
	return c.json({
		emails: await stampExternalSenders(c.env, c.req.param("mailboxId")!, canonicalRows(emails)),
		totalCount,
	});
});

// -- Attachments ----------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/emails/:emailId/attachments/:attachmentId", async (c: AppContext) => {
	const emailId = c.req.param("emailId")!;
	const attachmentId = c.req.param("attachmentId")!;
	const attachment = await c.var.mailboxStub.getAttachment(attachmentId);
	if (!attachment) return c.json({ error: "Attachment not found" }, 404);
	const obj = await c.env.BUCKET.get(`attachments/${emailId}/${attachmentId}/${attachment.filename}`);
	if (!obj) return c.json({ error: "Attachment file not found" }, 404);
	const headers = new Headers();
	headers.set("Content-Type", attachment.mimetype);
	const sanitized = attachment.filename.replace(/[\x00-\x1f"\\]/g, "_");
	headers.set("Content-Disposition", `attachment; filename="${sanitized}"; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`);
	return new Response(obj.body, { headers });
});

// -- Receive inbound email ------------------------------------------

const MAX_EMAIL_SIZE = 25 * 1024 * 1024;

async function streamToArrayBuffer(stream: ReadableStream, streamSize: number) {
	if (streamSize > MAX_EMAIL_SIZE) throw new Error(`Email too large: ${streamSize} bytes exceeds ${MAX_EMAIL_SIZE} byte limit`);
	if (streamSize <= 0) throw new Error(`Invalid stream size: ${streamSize}`);
	const result = new Uint8Array(streamSize);
	let bytesRead = 0;
	const reader = stream.getReader();
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (bytesRead + value.length > streamSize) { reader.cancel(); throw new Error(`Stream exceeds declared size`); }
		result.set(value, bytesRead);
		bytesRead += value.length;
	}
	return result;
}

/** The subset of Cloudflare's ForwardableEmailMessage we use. `setReject` returns
 * a permanent SMTP error to the CONNECTING SERVER during the session — we never
 * generate a bounce message ourselves. That distinction is the whole ballgame:
 * accepting-then-mailing-a-bounce would make us a backscatter source (spam forges
 * the From, so our "bounce" lands on an innocent third party and mail.build gets
 * blacklisted — and our catch-all means unknown-recipient probes hit this path
 * constantly). In-session reject sends zero mail. (infra review: Gogo.) */
type InboundEmailMessage = {
	raw: ReadableStream;
	rawSize: number;
	setReject?: (reason: string) => void;
};

/** Reject in-session when we can; otherwise fall back to a log (never a bounce). */
function rejectInbound(event: InboundEmailMessage, reason: string) {
	if (typeof event.setReject === "function") {
		event.setReject(reason);
		return;
	}
	console.log(`Cannot setReject (unavailable); dropping instead: ${reason}`);
}

/** Delete attempted inbound objects, then refund. An unconfirmed delete keeps the charge and the keys. */
async function releaseInboundAttachments(
	env: Env,
	hold: { owner: string; bytes: number; id: string; release: () => Promise<void> },
	messageId: string,
	stored: StoredAttachment[],
): Promise<void> {
	try {
		await discardAttachmentObjects(env.BUCKET, messageId, stored);
		await hold.release();
	} catch (cleanupErr) {
		console.error("inbound attachment cleanup failed:", (cleanupErr as Error).message);
		const keys = attachmentObjectKeys(messageId, stored);
		if (keys.length === 0) return;
		await rememberOrphans(env, hold.owner, keys, hold.bytes, hold.id).catch((err) => {
			console.error("orphan record failed:", (err as Error).message);
		});
	}
}

async function receiveEmail(event: InboundEmailMessage, env: Env, ctx: ExecutionContext) {
	const rawEmail = await streamToArrayBuffer(event.raw, event.rawSize);
	const parsedEmail = await new PostalMime().parse(rawEmail);

	if (!parsedEmail.to?.length || !parsedEmail.to[0].address) throw new Error("received email with empty to");

	const allowedAddresses = ((env.EMAIL_ADDRESSES ?? []) as string[]).map((a) => a.toLowerCase());
	const allowedDomains = parseDomains(env.DOMAINS);
	const allRecipients = parsedEmail.to.map((t) => t.address?.toLowerCase()).filter(Boolean) as string[];
	const ccRecipients = (parsedEmail.cc || []).map((e) => e.address?.toLowerCase()).filter(Boolean) as string[];
	const bccRecipients = (parsedEmail.bcc || []).map((e) => e.address?.toLowerCase()).filter(Boolean) as string[];

	let mailboxId: string | undefined;
	if (allowedAddresses.length > 0 || allowedDomains.length > 0) {
		// Accept a recipient that is explicitly allowlisted OR under a configured domain.
		// Mailbox existence (checked below) remains the real delivery gate.
		mailboxId = allRecipients.find((addr) => isAddressAllowed(addr, allowedAddresses, allowedDomains));
		if (!mailboxId) {
			// Not an address we serve at all. Say so in-session rather than accepting
			// and dropping (the old behaviour told the sender 250 = "delivered").
			rejectInbound(event, "No such recipient at this domain");
			return;
		}
	} else { mailboxId = allRecipients[0]; }
	if (!mailboxId) throw new Error("received email with no valid recipient address");

	const messageId = crypto.randomUUID();
	// Plus-addressing: `artin+staging-smoke@` delivers to `artin@`. Only the mailbox
	// LOOKUP is normalized — `recipient` below keeps every original address, tag
	// included, so the recipient can still filter on it (AX: artin).
	const deliveryAddress = mailboxOf(mailboxId);
	if (!(await mailboxExists(env, deliveryAddress))) {
		// Unknown mailbox → permanent SMTP error to the connecting server, which
		// tells its own user. Previously this returned silently: the sender got a
		// 250 and the mail vanished with no bounce and no way for us to notify them
		// (catch-all → Worker is the only delivery path, so there is no safety net).
		//
		// ┌── KNOWN AND ACCEPTED TRADE-OFF (decided 2026-08-18, #proj-mail thread
		// │   3479a648 — artin product call, Gogo infra review, Postel implementing).
		// │   DO NOT "fix" this by reverting to a silent accept-and-drop.
		// │
		// │   Rejecting in-session reveals whether a given mailbox EXISTS, which is a
		// │   real increase in exposure: today the catch-all accepts everything with a
		// │   250, so a prober cannot tell live addresses from dead ones. After this
		// │   change they can (standard directory-harvesting surface).
		// │
		// │   We accept it because the alternative is worse and unrecoverable: silent
		// │   dropping tells a LEGITIMATE sender "delivered" when nothing was, with no
		// │   bounce — and the deceived party is outside our system (a signup flow, a
		// │   verification email), so we can neither detect it nor correct it after the
		// │   fact. Every conventional mail server rejects unknown recipients (550).
		// │
		// │   If this surface ever needs reducing, do it WITHOUT restoring the silent
		// │   drop — e.g. rate-limit or tarpit repeated unknown-recipient probes per
		// │   connecting IP, which cuts enumeration while keeping honest senders informed.
		// └──
		rejectInbound(event, `No such mailbox: ${deliveryAddress}`);
		return;
	}

	const stub = mailboxStub(env, deliveryAddress);
	const inboundBody = parsedEmail.html || parsedEmail.text || "";
	const pendingAttachments = (parsedEmail.attachments ?? []).map((att) => {
		const attId = crypto.randomUUID();
		const filename = (att.filename || "untitled").replace(/[\/\\:*?"<>|\x00-\x1f]/g, "_");
		const size = typeof att.content === "string" ? att.content.length : att.content.byteLength;
		return { attId, filename, size, att };
	});
	const extractMsgId = (s: string) => { const m = s.match(/<([^>]+)>/); return m ? m[1] : s.trim().split(/\s+/)[0]; };
	const inReplyTo = parsedEmail.inReplyTo ? extractMsgId(parsedEmail.inReplyTo) : null;
	const emailReferences = parsedEmail.references ? parsedEmail.references.split(/\s+/).filter(Boolean).map(extractMsgId) : [];
	let threadId = emailReferences[0] || inReplyTo || messageId;
	if (!inReplyTo && emailReferences.length === 0) {
		const subjectThread = await (stub as any).findThreadBySubject(parsedEmail.subject || "", parsedEmail.from?.address || undefined);
		if (subjectThread) threadId = subjectThread;
	}
	const originalMessageId = parsedEmail.messageId ? extractMsgId(parsedEmail.messageId) : null;
	const receivedAt = new Date().toISOString(); // uses receive time, not the email's Date header
	const inboundRow = {
		id: messageId, subject: parsedEmail.subject || "",
		sender: (parsedEmail.from?.address || "").toLowerCase(), recipient: allRecipients.join(", "),
		cc: ccRecipients.join(", ") || null, bcc: bccRecipients.join(", ") || null,
		date: receivedAt,
		body: inboundBody,
		in_reply_to: inReplyTo, email_references: emailReferences.length > 0 ? JSON.stringify(emailReferences) : null,
		thread_id: threadId, message_id: originalMessageId, raw_headers: JSON.stringify(parsedEmail.headers),
	};
	const attachmentData: StoredAttachment[] = [];
	const inboundHold = await holdMailboxBytes(
		env,
		deliveryAddress,
		storedRowBytes(inboundRow, pendingAttachments.reduce((sum, item) => sum + attachmentRecordBytes({
			size: item.size, filename: item.filename, mimetype: item.att.mimeType,
			contentId: item.att.contentId, disposition: item.att.disposition || "attachment",
		}), 0)),
		{ rowKey: storageRowKey(deliveryAddress, messageId) },
	);
	if (!inboundHold.ok) {
		// Cloudflare's setReject only takes a reason string. The text carries 552,
		// the mailbox-full code, so the connecting server can surface it.
		rejectInbound(event, "552 Quota exceeded");
		return;
	}

	try {
		for (const item of pendingAttachments) {
			// Record the key before put. A committed object whose response is lost is still deleted.
			const stored: StoredAttachment = {
				id: item.attId, email_id: messageId, filename: item.filename, mimetype: item.att.mimeType,
				size: item.size, content_id: item.att.contentId || null, disposition: item.att.disposition || "attachment",
			};
			attachmentData.push(stored);
			await env.BUCKET.put(`attachments/${messageId}/${item.attId}/${item.filename}`, item.att.content);
		}
	} catch (e) {
		await releaseInboundAttachments(env, inboundHold, messageId, attachmentData);
		throw e;
	}

	let created: { created: boolean; id: string };
	try {
		created = await deliverToInbox(ctx.waitUntil.bind(ctx), env, deliveryAddress, stub, inboundRow, attachmentData, { storageHeld: true });
	} catch (e) {
		await settleAttemptedCreate(env, stub, messageId, inboundHold, attachmentData);
		throw e;
	}
	if (!created.created) await releaseInboundAttachments(env, inboundHold, messageId, attachmentData);
	else await inboundHold.commit();
	const storedId = created.id;

	// Built-in AI auto-draft is OPT-IN and OFF by default. Firing it on every
	// inbound email would (a) run Workers AI ~3-4× per message = a real cost driver,
	// and (b) conflict with the "no autonomous draft/write without explicit human
	// instruction" discipline (stdrc). Only fire when the mailbox explicitly enables
	// `autoDraft`. Direction is MCP-forward — a user's own agent manages the mail —
	// over a built-in model.
	const mboxSettings = await readMailboxSettings<{ autoDraft?: { enabled?: boolean } }>(env, deliveryAddress);
	if (created.created && mboxSettings?.autoDraft?.enabled === true) {
		const agentStub = emailAgentStub(env, deliveryAddress);
		ctx.waitUntil(agentStub.fetch(new Request("https://agents/onNewEmail", {
			method: "POST", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ mailboxId: deliveryAddress, emailId: storedId, sender: (parsedEmail.from?.address || "").toLowerCase(), subject: parsedEmail.subject || "", threadId }),
		})).catch((e) => console.error("Auto-draft trigger failed:", (e as Error).message)));
	}
}

export { app, receiveEmail };
