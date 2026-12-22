import { createHash, randomBytes } from "node:crypto";
import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
  type McpServer,
  type ServerContext
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { WriteMode } from "./config.js";
import { plain, text } from "./format.js";

export interface Plan {
  /** What the human reads. Built by this server only, never by the model. */
  summary: string;
  /** Everything that will be sent, including what the summary masks. Approval is bound to it. */
  payload: unknown;
  execute: () => Promise<CallToolResult>;
}

const TTL_MS = 10 * 60_000;
const ApprovalForm = z.object({
  approve: z.boolean().meta({ title: "Approve this change", description: "Yes applies the change to your Docker host" })
});

/** Single-use, expiring tickets, each bound to one exact plan. */
export class ApprovalStore {
  private readonly tickets = new Map<string, { digest: string; expires: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  issue(plan: Plan): string {
    for (const [id, ticket] of this.tickets) if (ticket.expires <= this.now()) this.tickets.delete(id);
    const id = randomBytes(16).toString("hex");
    this.tickets.set(id, { digest: digest(plan), expires: this.now() + TTL_MS });
    return id;
  }

  redeem(id: string | undefined, plan: Plan): boolean {
    const ticket = id === undefined ? undefined : this.tickets.get(id);
    if (!id || !ticket) return false;
    this.tickets.delete(id);
    return ticket.expires > this.now() && ticket.digest === digest(plan);
  }
}

function digest(plan: Plan): string {
  return createHash("sha256").update(JSON.stringify([plan.summary, plan.payload])).digest("hex");
}

const STALE =
  "Nothing was changed: the approval expired, was already used, or the situation changed after the plan was shown. Call the tool again to get a fresh plan.";

export async function withApproval(
  mode: WriteMode,
  store: ApprovalStore,
  server: McpServer,
  ctx: ServerContext,
  plan: Plan,
  confirmationCode?: string
): Promise<CallToolResult | InputRequiredResult> {
  const summary = plain(plan.summary);

  if (mode === "client") {
    if (confirmationCode === undefined) {
      return text(
        `PREVIEW - nothing has been changed yet.\n\n${summary}\n\n` +
          "Show this preview to the user and ask for their explicit go-ahead. Only after they say yes, call this tool again " +
          `with exactly the same arguments plus confirmation_code="${store.issue(plan)}" (valid for 10 minutes, one use).`
      );
    }
    return store.redeem(confirmationCode, plan) ? plan.execute() : text(STALE, true);
  }
  if (mode !== "approve") return text("Changes are switched off (DOCKHAND_WRITE_MODE=off).", true);

  const answer = inputResponse(ctx.mcpReq.inputResponses, "approval");
  if (answer.kind === "missing") {
    const capabilities =
      ((ctx.mcpReq.envelope as Record<string, unknown> | undefined)?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined) ??
      server.server.getClientCapabilities();
    if (!capabilities?.elicitation) {
      return text(
        "Nothing was changed: this MCP client cannot show approval questions (elicitation), and changes require one. " +
          "Tell the user; they can read about DOCKHAND_WRITE_MODE=client in the README and decide for themselves.\n\n" +
          `The plan was:\n\n${summary}`,
        true
      );
    }
    return inputRequired({
      requestState: store.issue(plan),
      inputRequests: { approval: inputRequired.elicit({ message: summary, requestedSchema: ApprovalForm }) }
    });
  }

  if (acceptedContent(ctx.mcpReq.inputResponses, "approval", ApprovalForm)?.approve !== true) {
    return text("Nothing was changed: the user did not approve. Do not retry; ask what they want instead.", true);
  }
  return store.redeem(ctx.mcpReq.requestState<string>(), plan) ? plan.execute() : text(STALE, true);
}
