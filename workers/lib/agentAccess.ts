// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import type { Env } from "../types";
import { mailboxAccessAllowed } from "./auth";
import { mailboxOf, readMailboxSettings } from "./mailboxRef";

/** The one Durable Object binding served under `/agents/*`. */
const AGENT_BINDING = "EMAIL_AGENT";

/** The parts of `routeAgentRequest`'s lobby used here: the binding and instance it resolved. */
type Lobby = { className: string; name: string };

/**
 * Mailbox ownership check for `/agents/*`, as `routeAgentRequest` hooks
 * (WebSocket and HTTP). An agent instance is named after its mailbox, so it
 * follows the same rule as `/api/v1/mailboxes/:mailboxId`. Anything that can't
 * be confirmed is refused: another binding, a name that isn't the mailbox's
 * canonical address, a missing or ownerless mailbox, a failed read.
 */
export function agentAccess(
	env: Pick<Env, "BUCKET">,
	caller: { owner?: string; scope?: string },
) {
	const allowed = async ({ className, name }: Lobby): Promise<boolean> => {
		if (className !== AGENT_BINDING) return false;
		if (!caller.owner || !caller.scope) return false;
		if (!name || mailboxOf(name) !== name) return false;
		try {
			const settings = await readMailboxSettings<{ owner?: unknown }>(env, name);
			const owner = typeof settings?.owner === "string" ? settings.owner : null;
			return mailboxAccessAllowed({ owner: caller.owner, scope: caller.scope }, { id: name, owner });
		} catch {
			return false;
		}
	};
	const check = async (_request: Request, lobby: Lobby): Promise<Response | undefined> =>
		(await allowed(lobby)) ? undefined : new Response("Forbidden", { status: 403 });
	return { onBeforeConnect: check, onBeforeRequest: check };
}
