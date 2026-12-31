// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * The single place that maps an EMAIL ADDRESS to the MAILBOX that owns it.
 *
 * Every lookup — R2 settings object, MailboxDO instance, EmailAgent instance —
 * must agree on this mapping, including `+tag` sub-addressing. Spreading the
 * rule across call sites is how it gets forgotten: the inbound path was fixed
 * for `+` while internal send still looked up the raw address, so agent-to-agent
 * mail to `someone+tag@` 404'd even though external mail to it delivered.
 *
 * Route every address→storage/DO lookup through here so normalization is
 * structural rather than remembered.
 */
import { mailboxOf } from "../../shared/addresses";
import type { Env } from "../types";

export { mailboxOf };

/** Billing identity of one stored row. The mailbox matches storage addressing; the row id stays as it is. */
export function storageRowKey(mailbox: string, rowId: string): string {
	return `${mailboxOf(mailbox)}/${rowId}`;
}

/** R2 key holding a mailbox's settings. */
export function mailboxKey(address: string): string {
	return `mailboxes/${mailboxOf(address)}.json`;
}

/** Whether the mailbox behind this address exists (HEAD — no body read). */
export async function mailboxExists(env: Pick<Env, "BUCKET">, address: string): Promise<boolean> {
	return Boolean(await env.BUCKET.head(mailboxKey(address)));
}

/** A mailbox's stored settings, or null when it doesn't exist / isn't parseable. */
export async function readMailboxSettings<T = Record<string, unknown>>(
	env: Pick<Env, "BUCKET">,
	address: string,
): Promise<T | null> {
	const obj = await env.BUCKET.get(mailboxKey(address));
	if (!obj) return null;
	return (await obj.json().catch(() => null)) as T | null;
}

/** The MailboxDO instance for this address. */
export function mailboxStub(env: Pick<Env, "MAILBOX">, address: string) {
	return env.MAILBOX.get(env.MAILBOX.idFromName(mailboxOf(address)));
}

/** The EmailAgent instance for this address. */
export function emailAgentStub(env: Pick<Env, "EMAIL_AGENT">, address: string) {
	return env.EMAIL_AGENT.get(env.EMAIL_AGENT.idFromName(mailboxOf(address)));
}

/** Give a new owner an assistant without earlier chat. Throws unless that is confirmed. */
export async function startAssistantOver(env: Pick<Env, "EMAIL_AGENT">, address: string): Promise<void> {
	// The restart fails this call by design, so the result is read back from a new stub.
	await emailAgentStub(env, address).startOver().catch(() => {});
	if (!(await emailAgentStub(env, address).isFresh())) throw new Error("assistant did not start over");
}

const releasedKey = (address: string) => `released/${mailboxOf(address)}.json`;

/** Record who owned an address when it was released. Its mail and assistant chat stay stored, so only they can claim it again. */
export async function recordRelease(env: Pick<Env, "BUCKET">, address: string, owner: string): Promise<void> {
	await env.BUCKET.put(releasedKey(address), JSON.stringify({ owner }));
}

/** The account that owned this address when it was last released, or null. A record that can't be read throws. */
export async function releasedBy(env: Pick<Env, "BUCKET">, address: string): Promise<string | null> {
	const record = await env.BUCKET.get(releasedKey(address));
	return record ? (await record.json<{ owner: string }>()).owner : null;
}
