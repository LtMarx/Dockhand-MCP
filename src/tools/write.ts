import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { createTwoFilesPatch } from "diff";
import * as z from "zod/v4";
import { assertSelfContained } from "../compose.js";
import { type DockhandClient, DockhandError, type Environment } from "../dockhand.js";
import { json } from "../format.js";
import { environment, stackName } from "./read.js";

// Keeps a file small enough to be read back whole with dockhand_get_stack.
const MAX_COMPOSE = 20_000;
const compose = z.string().min(1).max(MAX_COMPOSE).describe("Full compose YAML. Pin image versions; keep secrets out and refer to them as ${NAME}");
export const writeAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

export const EnvVar = z.strictObject({
  key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  value: z.string().regex(/^[^\r\n]*$/, "one line only"),
  secret: z.boolean().default(false).describe("True for passwords, tokens and keys: stored by Dockhand instead of in the .env file")
});

export function bullets(title: string, lines: string[]): string {
  return lines.length ? `\n${title}:\n${lines.map(l => `- ${l}`).join("\n")}\n` : "";
}

export async function runChange(
  dockhand: DockhandClient,
  what: string,
  segments: string[],
  options: Parameters<DockhandClient["change"]>[1],
  extra: Record<string, unknown> = {}
): Promise<CallToolResult> {
  const result = await dockhand.change(segments, options);
  return json({
    result: result.finished ? `Done: ${what}` : `Still running: ${what}. Follow it with dockhand_get_job.`,
    job_id: result.finished ? undefined : result.jobId,
    ...extra,
    details: result.output
  });
}

/** Host-access risks of a standalone container; Dockhand's own checker only covers compose files. */
export function containerRisks(spec: { image: string; volumes: string[]; network?: string; ports: { host_ip?: string; host_port: number }[] }): string[] {
  const risks: string[] = [];
  for (const volume of spec.volumes) {
    const [source, , options] = volume.split(":");
    if (!source.startsWith("/")) continue;
    if (/\/(docker|podman)\.sock$/.test(source) || /^\/(var\/)?run\/?$/.test(source)) {
      risks.push(`HIGH: ${source} gives the container full control over Docker, and so over the host`);
    } else if (/^\/+(\.\/*)*$/.test(source) || source.includes("..") || /^\/+(etc|root|boot|dev|proc|sys|usr|bin|sbin|lib|var|home)\/?$/.test(source)) {
      risks.push(`HIGH: mounts the system folder ${source} of the host`);
    } else {
      risks.push(`Reads${options?.split(",").includes("ro") ? "" : " and writes"} the host folder ${source}`);
    }
  }
  if (spec.network === "host") risks.push("HIGH: shares the host's network without isolation");
  for (const port of spec.ports) if (!port.host_ip) risks.push(`Port ${port.host_port} is reachable from the whole network`);
  if (!/@sha256:/.test(spec.image) && /^[^:]+$|:latest$/.test(spec.image.split("/").pop() ?? "")) {
    risks.push("The image has no fixed version (latest)");
  }
  return risks;
}

export function registerWriteTools(server: McpServer, dockhand: DockhandClient): void {
  async function validation(env: Environment, stack: string, content: string, existing: boolean, envVars: Record<string, string>, signal: AbortSignal): Promise<string[]> {
    try {
      const { findings } = await dockhand.request<{ findings: { severity: string; service?: string; message: string }[] }>(
        ["stacks", stack, "validate"],
        { method: "POST", query: { env: env.id }, body: { compose: content, existing, envVars }, signal, timeoutMs: 60_000 }
      );
      const rank: Record<string, number> = { error: 0, warn: 1, info: 2 };
      return findings
        .sort((a, b) => (rank[a.severity] ?? 3) - (rank[b.severity] ?? 3))
        .map(f => `${f.severity.toUpperCase()}: ${f.message}`);
    } catch (error) {
      if (signal.aborted) throw error;
      return ["WARNING: Dockhand's checker did not work, so this file has not been checked."];
    }
  }

  /**
   * Creating a stack makes Dockhand wipe an existing folder of that name, data included.
   * Refuse unless Dockhand positively confirms that neither the stack nor its folder exists.
   */
  async function assertStackIsNew(env: Environment, name: string, signal: AbortSignal): Promise<void> {
    const [stacks, disk] = await Promise.all([
      dockhand.stacks(env, signal),
      dockhand.request<{ sourceType?: unknown; stackDir?: unknown; gitDir?: unknown }>(["stacks", name, "delete-preview"], { query: { env: env.id }, signal })
    ]);
    if (stacks.some(s => s.name === name) || disk.sourceType !== null) {
      throw new DockhandError(`Stack "${name}" already exists in ${env.name}. Use dockhand_update_stack to change it, or pick another name.`);
    }
    if (disk.stackDir !== null || disk.gitDir !== null) {
      throw new DockhandError(
        `Refused: the folder ${String(disk.stackDir ?? disk.gitDir)} already exists, and creating this stack would erase it. Pick another name, or let the user check that folder first.`
      );
    }
  }

  server.registerTool(
    "dockhand_create_stack",
    {
      title: "Create a stack",
      description: "Create a new compose stack and optionally start it. Never overwrites an existing stack.",
      inputSchema: z.strictObject({
        environment,
        name: stackName.describe("Name of the new stack"),
        compose,
        variables: z.array(EnvVar).max(100).default([]).describe("Variables for ${NAME} in the compose file"),
        start: z.boolean().default(true).describe("Start right away; false only saves the files")
      }),
      annotations: writeAnnotations
    },
    async (args, ctx) => {
      const signal = ctx.mcpReq.signal;
      assertSelfContained(args.compose);
      const env = await dockhand.environment(args.environment, signal);
      await assertStackIsNew(env, args.name, signal);
      const body = {
        name: args.name,
        compose: args.compose,
        envVars: args.variables.map(v => ({ key: v.key, value: v.value, isSecret: v.secret })),
        start: args.start
      };
      const findings = await validation(env, args.name, args.compose, false, Object.fromEntries(args.variables.map(v => [v.key, v.value])), signal);
      return runChange(dockhand, `stack ${args.name} created on ${env.name}`, ["stacks"], { method: "POST", query: { env: env.id }, body, signal }, { findings });
    }
  );

  server.registerTool(
    "dockhand_update_stack",
    {
      title: "Change a stack's compose file",
      description: "Replace the compose file of an existing stack and optionally redeploy it. Read the current file with dockhand_get_stack first and send the complete new file.",
      inputSchema: z.strictObject({
        environment,
        stack: stackName,
        compose,
        redeploy: z.boolean().default(true).describe("Apply right away; false only saves the file")
      }),
      annotations: writeAnnotations
    },
    async (args, ctx) => {
      const signal = ctx.mcpReq.signal;
      assertSelfContained(args.compose);
      const env = await dockhand.environment(args.environment, signal);
      const stack = await dockhand.stack(env, args.stack, signal);
      if (stack.ownStack) throw new DockhandError("Refused: Dockhand itself runs in this stack. Change it by hand.");
      if (stack.sourceType === "git") throw new DockhandError("Refused: this stack comes from Git; change the file in its repository, or the next sync undoes it.");
      const current = await dockhand.request<{ content: string; hash?: string }>(["stacks", args.stack, "compose"], { query: { env: env.id }, signal });
      if (!current.hash) throw new DockhandError("Refused: this Dockhand version does not report a file hash, so a change made in the meantime could be lost. Update Dockhand.");
      if (current.content === args.compose) throw new DockhandError("The new compose file is identical to the current one. To redeploy, use dockhand_stack_action with action=deploy.");

      const vars = await dockhand.request<{ variables: { key: string; value: string }[] }>(["stacks", args.stack, "env"], { query: { env: env.id }, signal });
      const findings = await validation(env, args.stack, args.compose, true, Object.fromEntries(vars.variables.map(v => [v.key, v.value])), signal);
      const diff = createTwoFilesPatch("current", "new", current.content, args.compose, "", "", { context: 3 });
      const body = { content: args.compose, expectedHash: current.hash, restart: args.redeploy };
      return runChange(
        dockhand,
        `stack ${args.stack} changed on ${env.name}`,
        ["stacks", args.stack, "compose"],
        { method: "PUT", query: { env: env.id }, body, signal },
        { findings, differences: diff }
      );
    }
  );

  server.registerTool(
    "dockhand_stack_action",
    {
      title: "Start, stop or redeploy a stack",
      description: "Start, stop, restart, deploy (compose up) or take down (compose down, keeps volumes and files) an existing stack. To update images use action=deploy with pull_images=true.",
      inputSchema: z.strictObject({
        environment,
        stack: stackName,
        action: z.enum(["start", "stop", "restart", "deploy", "down"]),
        pull_images: z.boolean().default(false).describe("Only for deploy: fetch newer images first")
      }),
      annotations: writeAnnotations
    },
    async (args, ctx) => {
      const signal = ctx.mcpReq.signal;
      if (args.pull_images && args.action !== "deploy") throw new DockhandError("pull_images only works with action=deploy.");
      const env = await dockhand.environment(args.environment, signal);
      const stack = await dockhand.stack(env, args.stack, signal);
      if (stack.ownStack) throw new DockhandError("Refused: Dockhand itself runs in this stack.");
      const body = args.action === "deploy" ? { pull: args.pull_images } : args.action === "down" ? { removeVolumes: false } : {};
      return runChange(dockhand, `${args.action} of stack ${args.stack} on ${env.name}`, ["stacks", args.stack, args.action], { method: "POST", query: { env: env.id }, body, signal });
    }
  );

  server.registerTool(
    "dockhand_create_container",
    {
      title: "Create a container",
      description: "Create a single container; the image is fetched if needed. Prefer dockhand_create_stack for anything that should last, as a compose file can be read and changed later. Privileged containers are not supported.",
      inputSchema: z.strictObject({
        environment,
        name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/).max(100),
        image: z.string().regex(/^[a-zA-Z0-9][\w./:@-]*$/).describe("Image with version, e.g. nginx:1.27"),
        ports: z
          .array(
            z.strictObject({
              host_port: z.number().int().min(1).max(65535),
              container_port: z.number().int().min(1).max(65535),
              protocol: z.enum(["tcp", "udp"]).default("tcp"),
              host_ip: z.union([z.ipv4(), z.ipv6()]).optional().describe("e.g. 127.0.0.1 to keep the port off the network")
            })
          )
          .max(50)
          .default([]),
        volumes: z
          .array(z.string().regex(/^[^:\s]+:\/[^:]*(:[a-zA-Z,]+)?$/))
          .max(50)
          .default([])
          .describe("volume_name:/path or /host/path:/path, optionally with :ro"),
        variables: z.array(EnvVar.omit({ secret: true })).max(100).default([]),
        command: z.array(z.string()).max(100).optional(),
        restart_policy: z.enum(["no", "unless-stopped", "always", "on-failure"]).default("unless-stopped"),
        network: z.string().regex(/^[a-zA-Z0-9][\w.-]*$/).optional().describe("Name of an existing network"),
        memory_mb: z.number().int().min(6).optional().describe("Memory limit in MB"),
        start: z.boolean().default(true)
      }),
      annotations: writeAnnotations
    },
    async (args, ctx) => {
      const signal = ctx.mcpReq.signal;
      const portKeys = args.ports.map(p => `${p.container_port}/${p.protocol}`);
      if (new Set(portKeys).size !== portKeys.length) throw new DockhandError("Each container port can be published only once here; use a stack for more.");
      const env = await dockhand.environment(args.environment, signal);
      if ((await dockhand.containers(env, signal)).some(c => c.name === args.name)) {
        throw new DockhandError(`A container named "${args.name}" already exists in ${env.name}.`);
      }
      const body = {
        name: args.name,
        image: args.image,
        ports: Object.fromEntries(args.ports.map((p, i) => [portKeys[i], { HostPort: String(p.host_port), ...(p.host_ip ? { HostIp: p.host_ip } : {}) }])),
        volumeBinds: args.volumes,
        env: args.variables.map(v => `${v.key}=${v.value}`),
        cmd: args.command,
        restartPolicy: args.restart_policy,
        networkMode: args.network,
        memory: args.memory_mb === undefined ? undefined : args.memory_mb * 1024 * 1024,
        startAfterCreate: args.start
      };
      return runChange(dockhand, `container ${args.name} created on ${env.name}`, ["containers"], { method: "POST", query: { env: env.id }, body, signal }, { points_of_attention: containerRisks(args) });
    }
  );

  server.registerTool(
    "dockhand_container_action",
    {
      title: "Start, stop or remove a container",
      description: "Start, stop, restart, pause, unpause or remove one container. A running container must be stopped before it can be removed. For containers of a stack, prefer dockhand_stack_action.",
      inputSchema: z.strictObject({
        environment,
        container: z.string().min(1).describe("Container name or id"),
        action: z.enum(["start", "stop", "restart", "pause", "unpause", "remove"])
      }),
      annotations: writeAnnotations
    },
    async (args, ctx) => {
      const signal = ctx.mcpReq.signal;
      const env = await dockhand.environment(args.environment, signal);
      const container = await dockhand.container(env, args.container, signal);
      if (container.ownContainer) throw new DockhandError("Refused: this is the container Dockhand itself runs in.");
      const remove = args.action === "remove";
      if (remove && ["running", "paused", "restarting"].includes(container.state)) {
        throw new DockhandError(`${container.name} is ${container.state}. Stop it first, then remove it.`);
      }
      return runChange(
        dockhand,
        `${args.action} of container ${container.name} on ${env.name}`,
        remove ? ["containers", container.id] : ["containers", container.id, args.action],
        { method: remove ? "DELETE" : "POST", query: { env: env.id }, signal }
      );
    }
  );
}
