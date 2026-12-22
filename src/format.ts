import type { CallToolResult } from "@modelcontextprotocol/server";

export const CHARACTER_LIMIT = 25_000;

const SECRET_NAME = /pass|pwd|secret|token|key|auth|cred|dsn|salt|cookie|private/i;
const HIDDEN = "[hidden]";

/** Best effort: hides values whose name suggests a secret, and passwords inside URLs. */
export function maskValue(name: string, value: string): string {
  if (value !== "" && SECRET_NAME.test(name)) return HIDDEN;
  return value.replace(/(\w+:\/\/[^\s:/@]*):[^\s@/]+@/g, `$1:${HIDDEN}@`);
}

export function maskCommand(args: string[]): string[] {
  let hideNext = false;
  return args.map(arg => {
    if (hideNext) {
      hideNext = false;
      return HIDDEN;
    }
    const pair = /^([^=\s]+)=(.*)$/s.exec(arg);
    if (pair) return `${pair[1]}=${maskValue(pair[1], pair[2])}`;
    if (/^--?\S+$/.test(arg) && SECRET_NAME.test(arg)) hideNext = true;
    return maskValue("", arg);
  });
}

/** Removes terminal escapes, control and text-direction characters, so shown text is what it seems. */
export function plain(text: string): string {
  return text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "");
}

export function text(value: string, isError = false): CallToolResult {
  return { content: [{ type: "text", text: value }], ...(isError ? { isError } : {}) };
}

export function json(value: unknown): CallToolResult {
  return text(JSON.stringify(value, null, 1));
}

/** One page of a list, shortened by whole items until it fits the character limit. */
export function page<T>(all: T[], limit: number, offset: number, extra: Record<string, unknown> = {}): CallToolResult {
  return pageOf(all.slice(offset, offset + limit), all.length, offset, extra);
}

/** The same for a page that was already cut to size upstream. */
export function pageOf<T>(items: T[], total: number, offset: number, extra: Record<string, unknown> = {}): CallToolResult {
  for (;;) {
    const next = offset + items.length;
    const result = json({ ...extra, total, offset, count: items.length, ...(next < total ? { next_offset: next } : {}), items });
    const block = result.content[0];
    if (items.length <= 1 || (block.type === "text" && block.text.length <= CHARACTER_LIMIT)) return result;
    items = items.slice(0, Math.ceil(items.length / 2));
  }
}
