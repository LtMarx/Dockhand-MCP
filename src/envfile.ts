/**
 * Changes single variables in a .env file and leaves comments, order and all other lines alone.
 * Values are written so that they are read back literally, without ${...} being filled in.
 */
export function editEnvFile(content: string, set: { key: string; value: string }[], remove: string[]): string {
  const values = new Map(set.map(v => [v.key, v.value]));
  const drop = new Set(remove);
  const written = new Set<string>();
  const lines: string[] = [];
  for (const line of content.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    // An open quote means the value continues on the next lines; editing around that would corrupt the file.
    const quoted = match && /^\s*(["'])(.*)$/.exec(match[2]);
    if (quoted && !quoted[2].includes(quoted[1])) throw new Error("Refused: the .env file has a value of several lines. Change it by hand in Dockhand.");
    const key = match?.[1];
    if (key === undefined || !(values.has(key) || drop.has(key))) {
      lines.push(line);
    } else if (values.has(key) && !written.has(key)) {
      lines.push(`${key}=${quote(values.get(key)!)}`);
      written.add(key);
    }
  }
  for (const [key, value] of values) if (!written.has(key)) lines.push(`${key}=${quote(value)}`);
  const result = lines.join("\n").replace(/^\n+/, "");
  return result.trim() === "" ? "" : `${result}\n`;
}

function quote(value: string): string {
  if (/^[\w./:@%+,=-]*$/.test(value)) return value;
  if (value.includes("'")) throw new Error("A value that is not secret cannot contain a single quote (') here.");
  return `'${value}'`;
}
