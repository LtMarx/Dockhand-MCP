import { parse } from "yaml";

/**
 * Refuses files that pull in other files. Docker fetches those, even from the internet, while
 * merely checking the file, and nobody reading this file can see what they contain.
 */
export function assertSelfContained(compose: string): void {
  let file: unknown;
  try {
    file = parse(compose, { merge: true });
  } catch (error) {
    throw new Error(`The compose file is not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(file) || !isRecord(file.services)) throw new Error("The compose file needs a services section.");
  if ("include" in file) throw new Error("Refused: include pulls in files that are not visible here. Put everything in one compose file.");
  for (const [name, service] of Object.entries(file.services)) {
    if (isRecord(service) && isRecord(service.extends) && "file" in service.extends) {
      throw new Error(`Refused: service ${name} extends another file, which is not visible here.`);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
