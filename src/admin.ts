import type { Block, BlockResponse, FormField } from "@emdash-cms/blocks/server";
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import {
  createBridgeBudgetGate,
  rethrowIfBudgetExhausted,
  type BridgeBudgetGate,
} from "./bridge-budget.js";
import {
  cancelAllPairedAgentTurns,
  completePairedAgentTurn,
  pollPairedAgentTurn,
  steerPairedAgentTurn,
} from "./chat-engine.js";
import {
  PLAYGROUND_LOCKED_MESSAGE,
  extractRouteRuntimeEnv,
  isPlaygroundLocked,
  readPlaygroundEnvConfig,
  resolvePlaygroundConnection,
} from "./playground-env.js";
import {
  BLOBSTER_CATALOG_URL,
  BLOBSTER_SUBMIT_URL,
  OPENCLAW_ENABLE_TEMPLATES_CMD,
  buildAgentTemplateInstallCommands,
  type OpenClawConnection,
} from "./protocol.js";
import { publishOpenClawEvent, withOpenClawStorageLock } from "./sse-bus.js";

export type { OpenClawConnection };

/** EmDash Editor role (40) and Administrator role (50). */
const EDITOR = 40;
const ADMIN = 50;

export interface ActiveTurn {
  turnId: string;
  conversationId?: string;
  sessionKey?: string;
  prompt: string;
  steers?: string[];
  systemContext?: string;
  status: "running" | "steered" | "completed" | "stopped";
  lastUpdate: string;
}

export interface PendingProposal {
  proposalId: string;
  agentId: string;
  collection?: string;
  entryId?: string;
  summary: string;
  targetTool: string;
  proposedFields?: Record<string, string>;
  createdAt: string;
}

const EXCLUDED_EXTERNAL_PATCH_FIELDS = new Set([
  "seoTitle",
  "seoDescription",
  "seoImage",
  "canonicalUrl",
  "noindex",
  "status",
  "publishedAt",
  "_rev",
  "id",
]);

function extractSafeExternalFields(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!EXCLUDED_EXTERNAL_PATCH_FIELDS.has(k) && typeof v === "string") {
      out[k] = v.slice(0, 4000);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

interface Action {
  type: "block_action";
  action_id: string;
  value?: unknown;
}
interface Submit {
  type: "form_submit";
  action_id: string;
  values: Record<string, unknown>;
}
type Interaction = { type: "page_load" } | { type: "panel_load" } | Action | Submit;

function parseInteraction(input: unknown): Interaction | null {
  if (typeof input !== "object" || input === null) return null;
  const value = input as Record<string, unknown>;
  if (value.type === "page_load") return { type: "page_load" };
  if (value.type === "panel_load") return { type: "panel_load" };
  if (value.type === "block_action" && typeof value.action_id === "string") {
    return { type: "block_action", action_id: value.action_id, value: value.value };
  }
  if (
    value.type === "form_submit" &&
    typeof value.action_id === "string" &&
    typeof value.values === "object" &&
    value.values !== null
  ) {
    return {
      type: "form_submit",
      action_id: value.action_id,
      values: value.values as Record<string, unknown>,
    };
  }
  return null;
}

function cleanText(value: unknown, max = 500): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\r\n?/g, "\n").trim();
  return trimmed.length > 0 &&
    trimmed.length <= max &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(trimmed)
    ? trimmed
    : undefined;
}

const header = (text: string): Block => ({ type: "header", text });
const context = (text: string): Block => ({ type: "context", text });
const banner = (
  variant: "default" | "alert" | "error",
  title: string,
  description: string,
): Block => ({
  type: "banner",
  variant,
  title,
  description,
});
const fields = (...pairs: [string, string][]): Block => ({
  type: "fields",
  fields: pairs.map(([label, value]) => ({ label, value })),
});

async function discoverSiteCollections(
  gate: BridgeBudgetGate,
): Promise<Array<{ slug: string; label: string }>> {
  try {
    const schemaApi = (gate.ctx as unknown as {
      schema?: { listCollections?: () => Promise<Array<{ slug: string; label?: string; name?: string }>> };
    }).schema;
    if (schemaApi?.listCollections) {
      const list = await schemaApi.listCollections();
      if (Array.isArray(list) && list.length > 0) {
        return list.map(col => ({
          slug: col.slug,
          label: col.label ?? col.name ?? col.slug,
        }));
      }
    }
  } catch (err) {
    rethrowIfBudgetExhausted(err);
    // Fall back to default CMS collections when schema list is unavailable.
  }
  return [
    { slug: "pages", label: "Pages" },
    { slug: "posts", label: "Posts" },
  ];
}

async function loadConnectionState(
  gate: BridgeBudgetGate,
  extraEnv?: Record<string, unknown>,
  preloadedCollections?: Array<{ slug: string; label: string }>,
): Promise<{
  connection: OpenClawConnection | null;
  error?: string;
  fromPlaygroundEnv?: boolean;
  playgroundLocked?: boolean;
}> {
  const playgroundCfg = readPlaygroundEnvConfig(extraEnv);
  const resolveEnvFallback = async (): Promise<OpenClawConnection | null> => {
    if (!playgroundCfg.gatewayUrl || !playgroundCfg.gatewayToken) {
      return null;
    }
    const fallbackSlugs = playgroundCfg.enabledCollections
      ? playgroundCfg.enabledCollections
      : (preloadedCollections ?? (await discoverSiteCollections(gate))).map(c => c.slug);
    return resolvePlaygroundConnection(fallbackSlugs, extraEnv);
  };

  if (playgroundCfg.locked && playgroundCfg.gatewayUrl && playgroundCfg.gatewayToken) {
    const envConn = await resolveEnvFallback();
    if (envConn) {
      return {
        connection: envConn,
        fromPlaygroundEnv: true,
        playgroundLocked: true,
      };
    }
  }

  let raw: unknown;
  let readError: string | undefined;
  try {
    raw = await gate.ctx.settings.get("connection");
  } catch (err) {
    rethrowIfBudgetExhausted(err);
    readError =
      "Stored OpenClaw credentials could not be read (check EMDASH_ENCRYPTION_KEY or storage health). Existing encrypted settings were preserved.";
  }
  if (typeof raw === "string" && raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<OpenClawConnection>;
      const hasStoredCredential =
        (typeof parsed.gatewayToken === "string" && parsed.gatewayToken.length > 0) ||
        (typeof parsed.bootstrapToken === "string" && parsed.bootstrapToken.length > 0) ||
        (typeof parsed.deviceToken === "string" && parsed.deviceToken.length > 0);
      if (
        typeof parsed.gatewayUrl === "string" &&
        (parsed.gatewayUrl.startsWith("https://") ||
          parsed.gatewayUrl.startsWith("wss://") ||
          parsed.gatewayUrl.startsWith("ws://127.0.0.1:") ||
          parsed.gatewayUrl.startsWith("ws://localhost:") ||
          parsed.gatewayUrl.startsWith("ws://[::1]:") ||
          parsed.gatewayUrl.startsWith("http://127.0.0.1:") ||
          parsed.gatewayUrl.startsWith("http://localhost:")) &&
        typeof parsed.agentId === "string" &&
        parsed.agentId.length > 0 &&
        typeof parsed.gatewayToken === "string" &&
        hasStoredCredential
      ) {
        return {
          connection: {
            gatewayUrl: parsed.gatewayUrl,
            agentId: parsed.agentId,
            gatewayToken: parsed.gatewayToken,
            ...(typeof parsed.bootstrapToken === "string" && parsed.bootstrapToken
              ? { bootstrapToken: parsed.bootstrapToken }
              : {}),
            ...(typeof parsed.deviceToken === "string" && parsed.deviceToken
              ? { deviceToken: parsed.deviceToken }
              : {}),
            ...(parsed.deviceIdentity &&
            typeof parsed.deviceIdentity.deviceId === "string" &&
            typeof parsed.deviceIdentity.publicKeyPem === "string" &&
            typeof parsed.deviceIdentity.privateKeyPem === "string"
              ? { deviceIdentity: parsed.deviceIdentity }
              : {}),
            authorityMode:
              parsed.authorityMode === "propose_with_approval"
                ? "propose_with_approval"
                : "read_only",
            allowGatewayExecApprovals: playgroundCfg.locked
              ? false
              : parsed.allowGatewayExecApprovals === true,
            ...(parsed.pairedAgentPoll === true ? { pairedAgentPoll: true } : {}),
            enabledCollections: Array.isArray(parsed.enabledCollections)
              ? parsed.enabledCollections.filter((item): item is string => typeof item === "string")
              : ["pages", "posts"],
          },
          fromPlaygroundEnv: false,
          playgroundLocked: playgroundCfg.locked,
        };
      }
    } catch {
      // Preserve stored encrypted value instead of deleting on parse errors.
    }
    readError =
      "Stored OpenClaw settings could not be parsed. Re-save Gateway settings to replace them.";
  }

  const envFallback = await resolveEnvFallback();
  if (envFallback) {
    return {
      connection: envFallback,
      fromPlaygroundEnv: true,
      playgroundLocked: playgroundCfg.locked,
    };
  }
  if (readError) {
    return {
      connection: null,
      error: readError,
      fromPlaygroundEnv: false,
      playgroundLocked: playgroundCfg.locked,
    };
  }
  return {
    connection: null,
    fromPlaygroundEnv: false,
    playgroundLocked: playgroundCfg.locked,
  };
}

async function loadConnection(
  gate: BridgeBudgetGate,
  extraEnv?: Record<string, unknown>,
): Promise<OpenClawConnection | null> {
  return (await loadConnectionState(gate, extraEnv)).connection;
}

async function loadProposals(gate: BridgeBudgetGate): Promise<PendingProposal[]> {
  if (!gate.ctx.kv) return [];
  const raw = await gate.ctx.kv.get("pending_proposals");
  if (!Array.isArray(raw)) return [];
  return raw as PendingProposal[];
}

async function loadActiveTurn(
  gate: BridgeBudgetGate,
  viewerUserId: string,
): Promise<ActiveTurn | null> {
  return (await pollPairedAgentTurn(gate, viewerUserId)) as ActiveTurn | null;
}

export function buildAgentPairingCommand(siteOrigin: string, pairingCode: string): string {
  return `curl -sS -X POST "${siteOrigin}/_emdash/api/plugins/dinkus-openclaw/pair" -H "content-type: application/json" -d '{"pairingCode":"${pairingCode}","agentId":"openclaw","authorityMode":"propose_with_approval"}'`;
}

export function buildAgentPairingPrompt(siteOrigin: string, pairingCode: string): string {
  const pairEndpoint = `${siteOrigin}/_emdash/api/plugins/dinkus-openclaw/pair`;
  return [
    `Pair yourself with my EmDash CMS site (${siteOrigin})`,
    `using one-time pairing code: ${pairingCode}`,
    ``,
    `1. Run this curl command (no npm package or`,
    `   secret gateway token needed):`,
    `   curl -sS -X POST \\`,
    `     "${pairEndpoint}" \\`,
    `     -H "content-type: application/json" \\`,
    `     -d '{`,
    `       "pairingCode": "${pairingCode}",`,
    `       "agentId": "openclaw",`,
    `       "authorityMode": "propose_with_approval"`,
    `     }'`,
    ``,
    `2. The JSON response returns your sessionToken.`,
    `   Authenticate follow-up MCP / REST requests with`,
    `   -H "X-OpenClaw-Token: <sessionToken>" (or JSON "sessionToken")`,
    `   at: ${pairEndpoint}`,
    `3. Reply once paired so I can click`,
    `   "Check pairing status" in EmDash.`,
  ].join("\n");
}

function agentTemplatesBlocks(): Block[] {
  return [
    {
      type: "empty",
      size: "sm",
      title: "Agent Templates (blobster.dev)",
      description:
        "Install verified OpenClaw Agent Templates (agents-template) such as @blobster-smith and @blobster-sculptor on your own harness, or submit a template at blobster.dev/submit.",
      command_line: buildAgentTemplateInstallCommands("blobster-smith").installCommand,
      actions: [
        {
          type: "link",
          label: "Browse Blobster Factory",
          target: { kind: "external", url: BLOBSTER_CATALOG_URL },
          appearance: "primary",
        },
        {
          type: "link",
          label: "Submit an Agent Template",
          target: { kind: "external", url: BLOBSTER_SUBMIT_URL },
          appearance: "secondary",
        },
      ],
    },
    {
      type: "code",
      language: "bash",
      code: [
        `# Enable Agent Templates on a fresh gateway, then install @blobster-smith`,
        OPENCLAW_ENABLE_TEMPLATES_CMD,
        buildAgentTemplateInstallCommands("blobster-smith").installCommand,
        `openclaw templates validate ./my-custom-template`,
      ].join("\n"),
    },
  ];
}

export function setupPage(
  isAdmin: boolean,
  collections: Array<{ slug: string; label: string }>,
  siteOrigin = "https://your-site.example.com",
  pairingCode = "oc_pair_ready",
  failure?: string,
  toast?: BlockResponse["toast"],
): BlockResponse {
  const blocks: Block[] = [header("OpenClaw")];

  if (failure) {
    blocks.push(banner("error", "Could not save OpenClaw connection", failure));
  }

  blocks.push({
    type: "stats",
    items: [
      {
        label: "Connection Status",
        value: "Awaiting Agent",
        description: "Paste the prompt below into your OpenClaw chat",
        trend: "neutral",
      },
      {
        label: "One-Time Pairing Code",
        value: pairingCode,
        description: `POST ${siteOrigin}/_emdash/api/plugins/dinkus-openclaw/pair`,
      },
      {
        label: "Built-In Agent & MCP Route",
        value: "/_emdash/api/.../pair",
        description: "Zero npm packages or secrets required",
        trend: "up",
      },
    ],
  });

  if (!isAdmin) {
    blocks.push(
      context("Ask an Administrator of this site to connect the OpenClaw gateway on this page."),
      ...agentTemplatesBlocks(),
    );
    return { blocks };
  }

  const leftColumn: Block[] = [
    {
      type: "empty",
      size: "sm",
      title: "Option 1 — 1-Click Copy Command for Your Agent",
      description:
        "Click the copy icon on the command pill (or copy the prompt block below) and paste it into OpenClaw, Codex, Claude Code, or any agent chat.",
      command_line: buildAgentPairingCommand(siteOrigin, pairingCode),
      actions: [
        {
          type: "button",
          label: "Check pairing status",
          action_id: "check_pairing",
          style: "primary",
        },
        {
          type: "button",
          label: "Rotate pairing code",
          action_id: "rotate_pairing_code",
          style: "secondary",
        },
      ],
    },
    {
      type: "code",
      language: "bash",
      code: buildAgentPairingPrompt(siteOrigin, pairingCode),
    },
  ];

  const rightColumn: Block[] = [
    header("How 1-Step Agent Pairing Works"),
    {
      type: "table",
      page_action_id: "pairing_steps_noop",
      columns: [
        { key: "step", label: "Step", format: "badge" },
        { key: "surface", label: "Where" },
        { key: "detail", label: "Action", format: "code" },
      ],
      rows: [
        {
          step: "1. Copy",
          surface: "Left panel",
          detail: "Click copy icon on command pill",
        },
        {
          step: "2. Send",
          surface: "OpenClaw / Codex / Chat",
          detail: "Agent POSTs pairingCode via curl",
        },
        {
          step: "3. Verify",
          surface: "EmDash",
          detail: "Click 'Check pairing status'",
        },
      ],
    },
    {
      type: "accordion",
      label: "Option 2 (Advanced Fallback): Enter Gateway URL & Bearer Token Manually",
      default_open: Boolean(failure),
      blocks: [
        {
          type: "form",
          block_id: "openclaw-connect-form",
          fields: [
            {
              type: "text_input",
              action_id: "gatewayUrl",
              label: "OpenClaw Gateway HTTPS URL",
              placeholder: "https://gateway.example.com",
            },
            {
              type: "text_input",
              action_id: "agentId",
              label: "Default Agent ID",
              initial_value: "blaze",
              placeholder: "blaze",
            },
            {
              type: "secret_input",
              action_id: "gatewayToken",
              label: "Gateway Bearer Token",
              placeholder: "oc_live_...",
            },
            {
              type: "select",
              action_id: "authorityMode",
              label: "Starting Authority Mode",
              initial_value: "read_only",
              options: [
                { label: "Read-only (inspect & answer only)", value: "read_only" },
                {
                  label: "Propose with WAITING_FOR_HUMAN approval cards",
                  value: "propose_with_approval",
                },
              ],
            },
            {
              type: "checkbox",
              action_id: "enabledCollections",
              label: "Enable Editor Side-Panel on Collections",
              initial_value: collections.map(col => col.slug),
              options: collections.map(col => ({
                label: `${col.label} (${col.slug})`,
                value: col.slug,
              })),
            },
          ],
          submit: { label: "Save connection manually", action_id: "save_connection" },
        },
      ],
    },
  ];

  blocks.push(
    {
      type: "columns",
      columns: [leftColumn, rightColumn],
    },
    ...agentTemplatesBlocks(),
  );

  return { blocks, ...(toast ? { toast } : {}) };
}

function sanitizeAdminPublicUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = "";
    parsed.password = "";
    parsed.hash = "";
    for (const k of [
      "token",
      "bootstrapToken",
      "deviceToken",
      "password",
      "secret",
      "apiKey",
      "api_key",
      "access_token",
      "auth",
    ]) {
      parsed.searchParams.delete(k);
    }
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return rawUrl.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s"']+)@/gi, "$1");
  }
}

function hasEmbeddedUrlCredentials(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return Boolean(parsed.username || parsed.password);
  } catch {
    return /:\/\/[^/@\s]+@/.test(rawUrl);
  }
}

export function workspacePage(
  connection: OpenClawConnection,
  collections: Array<{ slug: string; label: string }>,
  proposals: PendingProposal[],
  activeTurn: ActiveTurn | null,
  isAdmin: boolean,
  replyText?: string,
  toast?: BlockResponse["toast"],
  playgroundLocked = false,
): BlockResponse {
  const safeGatewayUrl = sanitizeAdminPublicUrl(connection.gatewayUrl);
  let gatewayHost = safeGatewayUrl;
  try {
    gatewayHost = new URL(safeGatewayUrl).host;
  } catch {
    // Keep sanitized URL if parsing fails.
  }

  const blocks: Block[] = [
    header("OpenClaw"),
    {
      type: "stats",
      items: [
        {
          label: "Active OpenClaw Agent",
          value: `@${connection.agentId}`,
          description: gatewayHost,
          trend: "up",
        },
        {
          label: "Task Status",
          value: activeTurn ? activeTurn.status : "Idle",
          description: activeTurn ? activeTurn.prompt : "Ready for instructions",
        },
        {
          label: "Approval Queue",
          value: proposals.length,
          description:
            proposals.length === 0 ? "No pending mutations" : "Awaiting WAITING_FOR_HUMAN review",
          trend: proposals.length > 0 ? "up" : "neutral",
        },
      ],
    },
  ];

  const assistantLeft: Block[] = [
    {
      type: "form",
      block_id: "openclaw-prompt-form",
      fields: [
        {
          type: "text_input",
          action_id: "prompt",
          label: `Message @${connection.agentId} (press Enter or click Send)`,
          placeholder: "Can you see my product collection? Suggest headlines...",
        },
      ],
      submit: { label: "Send to OpenClaw", action_id: "ask_agent" },
    },
  ];

  const assistantRight: Block[] = [];
  if (replyText) {
    assistantRight.push(banner("default", `Response from @${connection.agentId}`, replyText));
  } else if (activeTurn && activeTurn.status === "completed") {
    assistantRight.push(
      banner("default", `Response from @${connection.agentId}`, activeTurn.lastUpdate),
    );
  }
  if (activeTurn && activeTurn.status !== "completed") {
    assistantRight.push(
      banner(
        "alert",
        `@${connection.agentId} is working (${activeTurn.status})`,
        `Task: "${activeTurn.prompt}" — ${activeTurn.lastUpdate}`,
      ),
      {
        type: "form",
        block_id: "openclaw-steer-form",
        fields: [
          {
            type: "text_input",
            action_id: "steerMessage",
            label: `Steer @${connection.agentId} mid-task`,
            placeholder: "Adjust tone, narrow scope, or change target fields...",
          },
        ],
        submit: { label: "Steer agent", action_id: "steer_agent" },
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            label: "Check status",
            action_id: "check_status",
            style: "primary",
          },
        ],
      },
    );
  } else if (!replyText) {
    assistantRight.push({
      type: "empty",
      size: "sm",
      title: `Connected to @${connection.agentId}`,
      description:
        "Send a task on the left or open any enabled collection entry to collaborate in the Editor Side-Panel.",
    });
  }

  const approvalBlocks: Block[] =
    proposals.length === 0
      ? [
          {
            type: "empty",
            size: "base",
            title: "No Pending Approval Cards",
            description:
              "When your OpenClaw agent proposes content edits or site actions, WAITING_FOR_HUMAN cards appear here.",
          },
        ]
      : proposals.flatMap(proposal => [
          fields(
            ["Proposal", proposal.summary],
            ["Tool / Action", proposal.targetTool],
            ["Agent", `@${proposal.agentId}`],
            ...(proposal.collection
              ? [
                  [
                    "Target Entry",
                    `${proposal.collection}/${proposal.entryId ?? ""}`,
                  ] as [string, string],
                ]
              : []),
          ),
          {
            type: "actions" as const,
            elements: [
              {
                type: "button" as const,
                label: "Approve action",
                action_id: "approve_proposal",
                value: proposal.proposalId,
                style: "primary" as const,
              },
              {
                type: "button" as const,
                label: "Reject",
                action_id: "reject_proposal",
                value: proposal.proposalId,
                style: "danger" as const,
              },
            ],
          },
          { type: "divider" as const },
        ]);

  const settingsBlocks: Block[] = playgroundLocked
    ? [
        banner("default", "Playground Mode", PLAYGROUND_LOCKED_MESSAGE),
        fields(
          ["Gateway", safeGatewayUrl],
          ["Agent ID", `@${connection.agentId}`],
          [
            "Authority Mode",
            connection.authorityMode === "read_only"
              ? "Read-only"
              : "Propose with WAITING_FOR_HUMAN cards",
          ],
          ["Enabled Collections", connection.enabledCollections.join(", ") || "none"],
        ),
      ]
    : isAdmin
      ? [
          {
            type: "columns",
            columns: [
              [
                {
                  type: "form",
                  block_id: "openclaw-collections-form",
                  fields: [
                    {
                      type: "checkbox",
                      action_id: "enabledCollections",
                      label: "Enabled Editor Side-Panel Collections",
                      initial_value: connection.enabledCollections,
                      options: collections.map(col => ({
                        label: `${col.label} (${col.slug})`,
                        value: col.slug,
                      })),
                    },
                  ],
                  submit: { label: "Update enabled collections", action_id: "save_collections" },
                },
              ],
              [
                fields(
                  ["Gateway", safeGatewayUrl],
                  ["Agent ID", `@${connection.agentId}`],
                  [
                    "Authority Mode",
                    connection.authorityMode === "read_only"
                      ? "Read-only"
                      : "Propose with WAITING_FOR_HUMAN cards",
                  ],
                ),
                {
                  type: "actions",
                  elements: [
                    {
                      type: "button",
                      label: "Disconnect gateway",
                      action_id: "disconnect",
                      style: "secondary",
                    },
                  ],
                },
              ],
            ],
          },
        ]
      : [context("Only an Administrator can modify enabled collections or disconnect the gateway.")];

  blocks.push({
    type: "tab",
    panels: [
      {
        label: "Assistant & Live Steer",
        blocks: [{ type: "columns", columns: [assistantLeft, assistantRight] }],
      },
      {
        label: `Approval Queue (${proposals.length})`,
        blocks: approvalBlocks,
      },
      {
        label: "Agent Templates (blobster.dev)",
        blocks: agentTemplatesBlocks(),
      },
      {
        label: "Collections & Connection",
        blocks: settingsBlocks,
      },
    ],
  });

  return { blocks, ...(toast ? { toast } : {}) };
}

function resolveSiteOrigin(route: SandboxedRouteContext): string {
  try {
    if (route.request?.url) {
      return new URL(route.request.url).origin;
    }
  } catch {
    // Fall back to localhost when request URL is not a full origin.
  }
  return "http://localhost:4321";
}

function csprngToken(prefix: string, byteLen = 18): string {
  const bytes = new Uint8Array(byteLen);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    throw new Error("WebCrypto getRandomValues is required for token generation");
  }
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = prefix;
  for (const b of bytes) {
    out += alphabet[b % alphabet.length];
  }
  return out;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function readRequestHeader(headers: unknown, headerNameLower: string): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as { get?: unknown }).get === "function") {
    const val = (headers as { get: (k: string) => string | null }).get(headerNameLower);
    return typeof val === "string" ? val : undefined;
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (key.toLowerCase() === headerNameLower && typeof value === "string") {
        return value;
      }
    }
  }
  return undefined;
}

function extractSessionTokenHeader(route: SandboxedRouteContext): string | undefined {
  const headers =
    (route as unknown as { request?: { headers?: unknown }; headers?: unknown }).request?.headers ??
    (route as unknown as { headers?: unknown }).headers;
  if (!headers) return undefined;

  // Primary header: `X-OpenClaw-Token` survives EmDash 1.4.0 `sanitizeHeadersForSandbox`
  // (which strips `Authorization` before sandbox route dispatch) and works on native too.
  const openclawHeader = readRequestHeader(headers, "x-openclaw-token");
  if (typeof openclawHeader === "string") {
    const normalized = cleanText(openclawHeader.replace(/^Bearer\s+/i, "").trim(), 300);
    if (normalized) return normalized;
  }

  // Native-profile compatibility: retain `Authorization: Bearer <sessionToken>`.
  const authVal = readRequestHeader(headers, "authorization");
  if (typeof authVal === "string" && /^Bearer\s+/i.test(authVal)) {
    return cleanText(authVal.replace(/^Bearer\s+/i, "").trim(), 300);
  }
  return undefined;
}

const PAIRING_CODE_TTL_MS = 15 * 60 * 1000;

function generatePairingCode(): string {
  return csprngToken("oc_pair_", 12);
}

async function loadOrCreatePairingCode(gate: BridgeBudgetGate): Promise<string> {
  if (gate.ctx.kv) {
    const existing = await gate.ctx.kv.get("pairing_code");
    const expiresAt = await gate.ctx.kv.get("pairing_code_expires_at");
    const validExpiry =
      typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > Date.now();
    if (typeof existing === "string" && existing.startsWith("oc_pair_") && validExpiry) {
      return existing;
    }
    const fresh = generatePairingCode();
    if (gate.canAfford(2)) {
      await gate.ctx.kv.set("pairing_code", fresh);
      await gate.ctx.kv.set("pairing_code_expires_at", Date.now() + PAIRING_CODE_TTL_MS);
    }
    return fresh;
  }
  return generatePairingCode();
}

async function rotatePairingCode(gate: BridgeBudgetGate): Promise<string> {
  const fresh = generatePairingCode();
  if (gate.ctx.kv && gate.canAfford(2)) {
    await gate.ctx.kv.set("pairing_code", fresh);
    await gate.ctx.kv.set("pairing_code_expires_at", Date.now() + PAIRING_CODE_TTL_MS);
  }
  return fresh;
}

export async function openclawAdmin(
  route: SandboxedRouteContext,
  ctx: PluginContext,
): Promise<BlockResponse> {
  const extraEnv = extractRouteRuntimeEnv(route) ?? extractRouteRuntimeEnv(ctx);
  const gate = createBridgeBudgetGate(ctx, { label: "route:admin" });
  try {
    return await handleOpenclawAdmin(gate, route, extraEnv);
  } finally {
    gate.assertWithinBudget();
  }
}

async function handleOpenclawAdmin(
  gate: BridgeBudgetGate,
  route: SandboxedRouteContext,
  extraEnv?: Record<string, unknown>,
): Promise<BlockResponse> {
  const role = route.user?.role ?? 0;
  if (role < EDITOR) {
    return {
      blocks: [
        header("OpenClaw"),
        banner("error", "Permission denied", "Only Editors and Administrators can use OpenClaw."),
      ],
    };
  }

  const currentUserId = route.user?.id ?? "anonymous";
  const isAdmin = role >= ADMIN;
  const playgroundLocked = isPlaygroundLocked(extraEnv);
  const collections = await discoverSiteCollections(gate);
  const siteOrigin = resolveSiteOrigin(route);
  const pairingCode = isAdmin && !playgroundLocked ? await loadOrCreatePairingCode(gate) : "";
  const event = parseInteraction(route.input);
  if (!event) {
    return {
      blocks: [
        header("OpenClaw"),
        banner("error", "Invalid request", "The admin request payload could not be parsed."),
      ],
    };
  }

  if (
    playgroundLocked &&
    ((event.type === "block_action" &&
      (event.action_id === "rotate_pairing_code" || event.action_id === "disconnect")) ||
      (event.type === "form_submit" &&
        (event.action_id === "save_connection" ||
          event.action_id === "save_settings" ||
          event.action_id === "save_collections")))
  ) {
    const lockedConnState = await loadConnectionState(gate, extraEnv, collections);
    if (lockedConnState.connection) {
      const proposals = await loadProposals(gate);
      const activeTurn = await loadActiveTurn(gate, currentUserId);
      return workspacePage(
        lockedConnState.connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        PLAYGROUND_LOCKED_MESSAGE,
        { type: "info", message: PLAYGROUND_LOCKED_MESSAGE },
        true,
      );
    }
    return setupPage(isAdmin, collections, siteOrigin, "", PLAYGROUND_LOCKED_MESSAGE, {
      type: "info",
      message: PLAYGROUND_LOCKED_MESSAGE,
    });
  }

  if (event.type === "block_action" && event.action_id === "rotate_pairing_code" && isAdmin) {
    const rotated = await rotatePairingCode(gate);
    return setupPage(true, collections, siteOrigin, rotated, undefined, {
      type: "info",
      message: "Generated a fresh one-time OpenClaw pairing code.",
    });
  }

  if (
    event.type === "form_submit" &&
    (event.action_id === "save_connection" || event.action_id === "save_settings")
  ) {
    if (!isAdmin) {
      return setupPage(
        false,
        collections,
        siteOrigin,
        pairingCode,
        "Only an Administrator can configure OpenClaw.",
      );
    }
    const gatewayUrl = cleanText(event.values.gatewayUrl, 300);
    const agentId = cleanText(event.values.agentId, 80);
    const gatewayToken = cleanText(event.values.gatewayToken, 300);
    const authorityMode =
      event.values.authorityMode === "propose_with_approval"
        ? "propose_with_approval"
        : "read_only";

    if (!gatewayUrl || !gatewayUrl.startsWith("https://") || hasEmbeddedUrlCredentials(gatewayUrl)) {
      return setupPage(
        true,
        collections,
        siteOrigin,
        pairingCode,
        gatewayUrl && hasEmbeddedUrlCredentials(gatewayUrl)
          ? "Gateway URL must not embed username or password credentials; use the Gateway bearer token field."
          : "Enter an HTTPS OpenClaw gateway URL.",
      );
    }
    const sanitizedGatewayUrl = sanitizeAdminPublicUrl(gatewayUrl);
    if (!agentId || !/[a-z0-9]/i.test(agentId)) {
      return setupPage(
        true,
        collections,
        siteOrigin,
        pairingCode,
        "Enter a valid OpenClaw agent ID containing letters or numbers.",
      );
    }
    if (!gatewayToken) {
      return setupPage(
        true,
        collections,
        siteOrigin,
        pairingCode,
        "Enter your OpenClaw gateway bearer token.",
      );
    }

    const enabledCollections = Array.isArray(event.values.enabledCollections)
      ? event.values.enabledCollections.filter((item): item is string => typeof item === "string")
      : collections.filter(col => event.values[`col_${col.slug}`] !== false).map(col => col.slug);

    const pairedAgentPoll = sanitizedGatewayUrl === "https://agent-session.openclaw.local";
    const nextConnection: OpenClawConnection = {
      gatewayUrl: sanitizedGatewayUrl,
      agentId,
      gatewayToken,
      authorityMode,
      allowGatewayExecApprovals: false,
      ...(pairedAgentPoll ? { pairedAgentPoll: true } : {}),
      enabledCollections,
    };
    const existing = await gate.ctx.settings.getVersioned("connection");
    await gate.ctx.settings.compareAndSet(
      "connection",
      existing?.revision ?? null,
      JSON.stringify(nextConnection),
    );
    if (!pairedAgentPoll) {
      await cancelAllPairedAgentTurns(
        gate,
        "Gateway connection updated; pending paired-agent turn was cancelled.",
      );
    }
    const proposals = await loadProposals(gate);
    const activeTurn = await loadActiveTurn(gate, currentUserId);
    return workspacePage(
      nextConnection,
      collections,
      proposals,
      activeTurn,
      isAdmin,
      undefined,
      {
        type: "success",
        message: `Connected to OpenClaw (@${agentId}).`,
      },
    );
  }

  const connState = await loadConnectionState(gate, extraEnv, collections);
  const connection = connState.connection;
  if (!connection) {
    if (event.type === "block_action" && event.action_id === "check_pairing") {
      return setupPage(true, collections, siteOrigin, pairingCode, connState.error, {
        type: "info",
        message: "Waiting for your OpenClaw agent to complete the pairing POST.",
      });
    }
    return setupPage(isAdmin, collections, siteOrigin, pairingCode, connState.error);
  }

  if (event.type === "block_action" && event.action_id === "disconnect" && isAdmin) {
    await cancelAllPairedAgentTurns(
      gate,
      "OpenClaw connection disconnected before paired agent completed the turn.",
    );
    await gate.ctx.settings.delete("connection");
    const freshCode = await rotatePairingCode(gate);
    return setupPage(true, collections, siteOrigin, freshCode);
  }

  const proposals = await loadProposals(gate);
  let activeTurn = await loadActiveTurn(gate, currentUserId);

  if (event.type === "form_submit" && event.action_id === "save_collections" && isAdmin) {
    const enabledCollections = Array.isArray(event.values.enabledCollections)
      ? event.values.enabledCollections.filter((item): item is string => typeof item === "string")
      : collections.filter(col => event.values[`col_${col.slug}`] === true).map(col => col.slug);
    const updated: OpenClawConnection = { ...connection, enabledCollections };
    const existing = await gate.ctx.settings.getVersioned("connection");
    await gate.ctx.settings.compareAndSet(
      "connection",
      existing?.revision ?? null,
      JSON.stringify(updated),
    );
    return workspacePage(updated, collections, proposals, activeTurn, isAdmin, undefined, {
      type: "success",
      message: "Updated enabled editor collections.",
    });
  }

  if (
    event.type === "block_action" &&
    (event.action_id === "approve_proposal" || event.action_id === "reject_proposal")
  ) {
    const proposalId = cleanText(event.value, 120);
    if (event.action_id === "reject_proposal") {
      const remaining = await withOpenClawStorageLock("proposals", async () => {
        const current = await loadProposals(gate);
        const next = current.filter(item => item.proposalId !== proposalId);
        if (gate.ctx.kv) {
          await gate.ctx.kv.set("pending_proposals", next);
        }
        return next;
      });
      return workspacePage(connection, collections, remaining, activeTurn, isAdmin, undefined, {
        type: "info",
        message: `Rejected proposal ${proposalId ?? ""}. No CMS changes were applied.`,
      });
    }
    // Honest sandbox boundary: Block Kit runs without content:write or browser _rev access.
    // Never delete the pending proposal and falsely claim "Approved".
    return workspacePage(
      connection,
      collections,
      proposals,
      activeTurn,
      isAdmin,
      "Sandboxed Block Kit mode cannot execute _rev-fenced writes directly. Open the Native OpenClaw harness or Content Editor to review and save this draft.",
      {
        type: "info",
        message: `Proposal ${proposalId ?? ""} remains pending until saved with _rev verification.`,
      },
    );
  }

  if (event.type === "form_submit" && event.action_id === "steer_agent" && activeTurn) {
    const steerMessage = cleanText(event.values.steerMessage, 500);
    if (steerMessage) {
      if (activeTurn.conversationId) {
        const steeredNative = await steerPairedAgentTurn(
          gate,
          activeTurn.conversationId,
          steerMessage,
          currentUserId,
        );
        if (!steeredNative) {
          return workspacePage(
            connection,
            collections,
            proposals,
            null,
            isAdmin,
            "No active visible task is available to steer.",
          );
        }
        activeTurn = {
          turnId: steeredNative.turnId,
          conversationId: steeredNative.conversationId,
          sessionKey: steeredNative.sessionKey,
          prompt: steeredNative.prompt,
          steers: steeredNative.steers,
          status: "steered",
          lastUpdate: steeredNative.lastUpdate,
        };
      } else {
        activeTurn = {
          ...activeTurn,
          status: "steered",
          lastUpdate: `Queued mid-task steer: "${steerMessage}"`,
        };
        if (gate.ctx.kv) {
          await gate.ctx.kv.set("active_turn", activeTurn);
        }
      }
    }
    return workspacePage(
      connection,
      collections,
      proposals,
      activeTurn,
      isAdmin,
      undefined,
      {
        type: "info",
        message: `Queued mid-task steer for @${connection.agentId}.`,
      },
    );
  }

  if (event.type === "block_action" && event.action_id === "check_status") {
    if (!activeTurn) {
      return workspacePage(
        connection,
        collections,
        proposals,
        null,
        isAdmin,
        "No active task is currently running.",
      );
    }
    if (activeTurn.status === "completed") {
      if (gate.ctx.kv && !activeTurn.conversationId) {
        await gate.ctx.kv.delete("active_turn");
      }
      return workspacePage(
        connection,
        collections,
        proposals,
        null,
        isAdmin,
        `Completed task "${activeTurn.prompt}": ${activeTurn.lastUpdate}`,
      );
    }
    return workspacePage(
      connection,
      collections,
      proposals,
      activeTurn,
      isAdmin,
      `Task "${activeTurn.prompt}" is still ${activeTurn.status} — ${activeTurn.lastUpdate}`,
    );
  }

  if (event.type === "form_submit" && event.action_id === "ask_agent") {
    const prompt = cleanText(event.values.prompt, 500);
    if (!prompt) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        "Enter a prompt for your OpenClaw agent.",
      );
    }
    const colSummary = collections.map(c => `${c.label} (${c.slug})`).join(", ");
    const turn: ActiveTurn = {
      turnId: `turn_${Date.now()}`,
      prompt,
      status: "running",
      lastUpdate: `Site collections visible to @${connection.agentId}: ${colSummary}. Waiting for agent turn completion (or press Steer / Check status).`,
    };
    if (gate.ctx.kv) {
      await gate.ctx.kv.set("active_turn", turn);
    }
    return workspacePage(
      connection,
      collections,
      proposals,
      turn,
      isAdmin,
      `@${connection.agentId} connected to collections [${colSummary}] (${connection.authorityMode}) — queued: "${prompt}"`,
    );
  }

  return workspacePage(
    connection,
    collections,
    proposals,
    activeTurn,
    isAdmin,
    undefined,
    undefined,
    playgroundLocked,
  );
}

/**
 * Saved-entry Editor Side-Panel handler (`editor/assistant`). Collaborates with
 * the user on any entry whose collection is enabled on the OpenClaw settings page.
 */
export async function openclawEditorPanel(
  route: SandboxedRouteContext,
  ctx: PluginContext,
): Promise<BlockResponse> {
  const extraEnv = extractRouteRuntimeEnv(route) ?? extractRouteRuntimeEnv(ctx);
  const gate = createBridgeBudgetGate(ctx, { label: "route:editor/assistant" });
  try {
    return await handleOpenclawEditorPanel(gate, route, extraEnv);
  } finally {
    gate.assertWithinBudget();
  }
}

async function handleOpenclawEditorPanel(
  gate: BridgeBudgetGate,
  route: SandboxedRouteContext,
  extraEnv?: Record<string, unknown>,
): Promise<BlockResponse> {
  const role = route.user?.role ?? 0;
  if (role < EDITOR) {
    return {
      blocks: [banner("error", "Permission denied", "Only Editors and Administrators can use OpenClaw.")],
    };
  }

  const connection = await loadConnection(gate, extraEnv);
  if (!connection) {
    return {
      blocks: [
        banner(
          "default",
          "OpenClaw not connected",
          "Open the OpenClaw page in the sidebar to connect your gateway first.",
        ),
      ],
    };
  }

  const ui = (route as unknown as {
    ui?: { entry?: { collection?: string; id?: string; locale?: string; version?: number } };
  }).ui;
  const collection = ui?.entry?.collection ?? "pages";
  const entryId = ui?.entry?.id ?? "current";

  if (!connection.enabledCollections.includes(collection)) {
    return {
      blocks: [
        context(
          `OpenClaw collaboration is currently disabled for the "${collection}" collection. Enable it on the OpenClaw sidebar page.`,
        ),
      ],
    };
  }

  const event = parseInteraction(route.input);
  if (event?.type === "form_submit" && event.action_id === "collaborate_entry") {
    const instruction = cleanText(event.values.instruction, 500);
    if (instruction && gate.ctx.kv) {
      await withOpenClawStorageLock("proposals", async () => {
        const proposals = await loadProposals(gate);
        proposals.push({
          proposalId: `prop_${Date.now()}`,
          agentId: connection.agentId,
          collection,
          entryId,
          summary: `${collection}/${entryId}: ${instruction}`,
          targetTool: "content:collaborate",
          createdAt: new Date().toISOString(),
        });
        await gate.ctx.kv!.set("pending_proposals", proposals);
      });
    }
    return {
      blocks: [
        banner(
          "default",
          `Sent to @${connection.agentId}`,
          instruction
            ? `Queued collaboration request for ${collection}/${entryId}: "${instruction}". Review proposals on the OpenClaw page.`
            : "Enter an instruction to collaborate on this entry.",
        ),
      ],
    };
  }

  return {
    blocks: [
      fields(["Agent", `@${connection.agentId}`], ["Entry", `${collection}/${entryId}`]),
      {
        type: "form",
        block_id: "openclaw-entry-form",
        fields: [
          {
            type: "text_input",
            action_id: "instruction",
            label: `Collaborate with @${connection.agentId} on this ${collection} entry`,
            placeholder: "Tighten copy, generate SEO description, or check links...",
          },
        ],
        submit: { label: "Ask OpenClaw", action_id: "collaborate_entry" },
      },
    ],
  };
}

/**
 * Public 1-step pairing & built-in MCP/Agent endpoint (`POST /_emdash/api/plugins/dinkus-openclaw/pair`).
 * - Accepts 1-step pairing with ONLY `pairingCode` (no npm package, no external gateway URL, and no 1Password secret needed).
 * - Mints a scoped `sessionToken` (`oc_sess_...`) and serves MCP JSON-RPC (`initialize`, `tools/list`, `tools/call`)
 *   and REST actions (`poll_turn`, `complete_turn`, `propose`) at the same URL.
 */
function validateExternalProposalSubmission(
  connection: OpenClawConnection,
  collection: string | undefined,
  entryId: string | undefined,
  proposedFields: Record<string, string> | undefined,
): { code: string; message: string } | null {
  const hasConcreteFields = Boolean(proposedFields && Object.keys(proposedFields).length > 0);
  if (connection.authorityMode !== "propose_with_approval") {
    return {
      code: "AUTHORITY_READ_ONLY",
      message:
        "OpenClaw connection is in read_only authority mode; submitting content proposals is disabled.",
    };
  }
  if (collection && !connection.enabledCollections.includes(collection)) {
    return {
      code: "COLLECTION_NOT_ENABLED",
      message: `Collection "${collection}" is not enabled for this OpenClaw connection.`,
    };
  }
  if (hasConcreteFields) {
    if (!collection || !connection.enabledCollections.includes(collection)) {
      return {
        code: "COLLECTION_NOT_ENABLED",
        message:
          "Concrete field patches must specify a collection enabled on this OpenClaw connection.",
      };
    }
    if (!entryId || entryId === "current") {
      return {
        code: "INVALID_PROPOSAL_TARGET",
        message: "Concrete field patches must specify a target entryId.",
      };
    }
  }
  return null;
}

export async function openclawPairRoute(
  route: SandboxedRouteContext,
  ctx: PluginContext,
): Promise<Record<string, unknown>> {
  const extraEnv = extractRouteRuntimeEnv(route) ?? extractRouteRuntimeEnv(ctx);
  const gate = createBridgeBudgetGate(ctx, { label: "route:pair" });
  try {
    return await handleOpenclawPairRoute(gate, route, extraEnv);
  } finally {
    gate.assertWithinBudget();
  }
}

async function handleOpenclawPairRoute(
  gate: BridgeBudgetGate,
  route: SandboxedRouteContext,
  extraEnv?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const input =
    typeof route.input === "object" && route.input !== null
      ? (route.input as Record<string, unknown>)
      : {};
  const playgroundLocked = isPlaygroundLocked(extraEnv);
  const siteOrigin = resolveSiteOrigin(route);
  const endpointUrl = `${siteOrigin}/_emdash/api/plugins/dinkus-openclaw/pair`;

  // 1. Built-in MCP JSON-RPC 2.0 handler so agents never hit a 404 on MCP initialization
  if (input.jsonrpc === "2.0" && typeof input.method === "string") {
    const id = input.id ?? 1;
    if (input.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "dinkus-openclaw-emdash", version: "0.1.0" },
        },
      };
    }
    if (input.method === "notifications/initialized") {
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (input.method === "tools/list") {
      const sessionTokenProp = {
        type: "string",
        description:
          "Paired sessionToken (optional when passed via the X-OpenClaw-Token header).",
      };
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: "emdash_status",
              description: "Inspect paired EmDash site collections and active turn.",
              inputSchema: {
                type: "object",
                properties: { sessionToken: sessionTokenProp },
              },
            },
            {
              name: "emdash_complete_turn",
              description:
                "Complete an active native chat or Block Kit turn with the agent reply (up to 32,000 characters).",
              inputSchema: {
                type: "object",
                properties: {
                  turnId: { type: "string", minLength: 1, maxLength: 120 },
                  reply: { type: "string", minLength: 1, maxLength: 32000 },
                  sessionToken: sessionTokenProp,
                },
                required: ["reply"],
              },
            },
            {
              name: "emdash_submit_proposal",
              description: "Queue a WAITING_FOR_HUMAN approval card in EmDash.",
              inputSchema: {
                type: "object",
                properties: {
                  summary: { type: "string" },
                  targetTool: { type: "string" },
                  collection: { type: "string" },
                  entryId: { type: "string" },
                  proposedFields: { type: "object" },
                  sessionToken: sessionTokenProp,
                },
                required: ["summary"],
              },
            },
          ],
        },
      };
    }
    if (input.method === "tools/call") {
      if (playgroundLocked) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32001,
            message: `PLAYGROUND_LOCKED: ${PLAYGROUND_LOCKED_MESSAGE}`,
          },
        };
      }
      const collections = await discoverSiteCollections(gate);
      const params =
        typeof input.params === "object" && input.params !== null
          ? (input.params as Record<string, unknown>)
          : {};
      const toolName = cleanText(params.name, 80);
      const args =
        typeof params.arguments === "object" && params.arguments !== null
          ? (params.arguments as Record<string, unknown>)
          : {};
      const connState = await loadConnectionState(gate, extraEnv, collections);
      const connection = connState.fromPlaygroundEnv ? null : connState.connection;
      const suppliedToken =
        extractSessionTokenHeader(route) ??
        cleanText(params.sessionToken, 300) ??
        cleanText(args.sessionToken, 300) ??
        cleanText(input.sessionToken, 300);
      if (
        !connection ||
        !suppliedToken ||
        !constantTimeEqual(suppliedToken, connection.gatewayToken)
      ) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32001,
            message:
              "UNAUTHORIZED_SESSION: Pass X-OpenClaw-Token: <sessionToken> header or sessionToken in JSON params/arguments (Authorization: Bearer <sessionToken> is also accepted on the native profile).",
          },
        };
      }
      if (toolName === "emdash_complete_turn") {
        const completed = await completePairedAgentTurn(
          gate,
          connection,
          {
            turnId: args.turnId,
            reply: args.reply,
            requireReply: true,
          },
          collections,
        );
        if (!completed.ok) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32004,
              message: `${String(completed.error ?? "COMPLETE_TURN_FAILED")}: ${String(completed.message ?? "Could not complete turn.")}`,
            },
          };
        }
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(completed) }],
          },
        };
      }
      if (toolName === "emdash_submit_proposal" && gate.ctx.kv) {
        const targetCollection = cleanText(args.collection, 60);
        const targetEntryId = cleanText(args.entryId, 80);
        const proposedFields = extractSafeExternalFields(args.proposedFields);
        const policyError = validateExternalProposalSubmission(
          connection,
          targetCollection,
          targetEntryId,
          proposedFields,
        );
        if (policyError) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32003,
              message: `${policyError.code}: ${policyError.message}`,
            },
          };
        }
        const proposal: PendingProposal = {
          proposalId: `prop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          agentId: connection.agentId,
          collection: targetCollection,
          entryId: targetEntryId,
          summary: cleanText(args.summary, 300) ?? "Agent proposal",
          targetTool: cleanText(args.targetTool, 80) ?? "content:update",
          ...(proposedFields ? { proposedFields } : {}),
          createdAt: new Date().toISOString(),
        };
        await withOpenClawStorageLock("proposals", async () => {
          const proposals = await loadProposals(gate);
          proposals.push(proposal);
          await gate.ctx.kv!.set("pending_proposals", proposals);
        });
        publishOpenClawEvent({
          type: "workspace_sync",
          conversationId: "conv_default",
          reason: "external_agent_proposal",
          timestamp: new Date().toISOString(),
          visibility: "shared",
        });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ ok: true, proposal }) }],
          },
        };
      }
      const activeTurn = await pollPairedAgentTurn(gate);
      const scopedCollections = collections.filter(c =>
        connection.enabledCollections.includes(c.slug),
      );
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: true,
                collections: scopedCollections,
                authorityMode: connection.authorityMode,
                activeTurn,
                paired: true,
              }),
            },
          ],
        },
      };
    }
  }

  const collections = await discoverSiteCollections(gate);

  // 2. Agent REST actions (poll_turn / complete_turn / propose) using minted sessionToken
  const action = cleanText(input.action, 40);
  if (action) {
    if (playgroundLocked) {
      return {
        ok: false,
        error: "PLAYGROUND_LOCKED",
        playgroundLocked: true,
        message: PLAYGROUND_LOCKED_MESSAGE,
      };
    }
    const connState = await loadConnectionState(gate, extraEnv, collections);
    const connection = connState.fromPlaygroundEnv ? null : connState.connection;
    const token =
      extractSessionTokenHeader(route) ??
      cleanText(input.sessionToken, 300) ??
      cleanText(input.gatewayToken, 300);
    if (!connection || !token || !constantTimeEqual(token, connection.gatewayToken)) {
      return {
        ok: false,
        error: "UNAUTHORIZED_SESSION",
        message:
          "Pass the paired sessionToken via X-OpenClaw-Token: <sessionToken> header or JSON sessionToken (Authorization: Bearer <sessionToken> is also accepted on the native profile).",
      };
    }
    if (action === "poll_turn") {
      const activeTurn = await pollPairedAgentTurn(gate);
      const scopedCollections = collections.filter(c =>
        connection.enabledCollections.includes(c.slug),
      );
      return {
        ok: true,
        agentId: connection.agentId,
        authorityMode: connection.authorityMode,
        activeTurn,
        collections: scopedCollections,
      };
    }
    if (action === "complete_turn") {
      return completePairedAgentTurn(
        gate,
        connection,
        {
          turnId: input.turnId,
          reply: input.reply,
        },
        collections,
      );
    }
    if (action === "propose" && gate.ctx.kv) {
      const targetCollection = cleanText(input.collection, 60);
      const targetEntryId = cleanText(input.entryId, 80);
      const proposedFields = extractSafeExternalFields(input.proposedFields);
      const policyError = validateExternalProposalSubmission(
        connection,
        targetCollection,
        targetEntryId,
        proposedFields,
      );
      if (policyError) {
        return {
          ok: false,
          error: policyError.code,
          message: policyError.message,
        };
      }
      const proposal: PendingProposal = {
        proposalId: `prop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        agentId: connection.agentId,
        collection: targetCollection,
        entryId: targetEntryId,
        summary: cleanText(input.summary, 300) ?? "Proposed content update",
        targetTool: cleanText(input.targetTool, 80) ?? "content:update",
        ...(proposedFields ? { proposedFields } : {}),
        createdAt: new Date().toISOString(),
      };
      await withOpenClawStorageLock("proposals", async () => {
        const proposals = await loadProposals(gate);
        proposals.push(proposal);
        await gate.ctx.kv!.set("pending_proposals", proposals);
      });
      publishOpenClawEvent({
        type: "workspace_sync",
        conversationId: "conv_default",
        reason: "external_agent_proposal",
        timestamp: new Date().toISOString(),
        visibility: "shared",
      });
      return { ok: true, proposal };
    }
  }

  // 3. 1-Step Pairing via admin-minted one-time pairingCode (never mints on unauthenticated requests)
  if (playgroundLocked) {
    return {
      ok: false,
      error: "PLAYGROUND_LOCKED",
      playgroundLocked: true,
      message: PLAYGROUND_LOCKED_MESSAGE,
    };
  }
  const pairingCode = cleanText(input.pairingCode, 120);
  const storedCode = gate.ctx.kv ? await gate.ctx.kv.get("pairing_code") : null;
  const expiresAt = gate.ctx.kv ? await gate.ctx.kv.get("pairing_code_expires_at") : null;
  const isExpired =
    typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= Date.now();
  if (
    !pairingCode ||
    typeof storedCode !== "string" ||
    isExpired ||
    !constantTimeEqual(pairingCode, storedCode)
  ) {
    return {
      ok: false,
      error: "INVALID_PAIRING_CODE",
      message: "The pairing code is invalid or expired. Generate a fresh code on the OpenClaw page.",
    };
  }

  const rawGatewayUrl = cleanText(input.gatewayUrl, 300);
  if (rawGatewayUrl && hasEmbeddedUrlCredentials(rawGatewayUrl)) {
    return {
      ok: false,
      error: "INVALID_GATEWAY_URL",
      message: "Gateway URL must not embed username or password credentials.",
    };
  }
  const gatewayUrl =
    rawGatewayUrl &&
    (rawGatewayUrl.startsWith("https://") ||
      rawGatewayUrl.startsWith("wss://") ||
      rawGatewayUrl.startsWith("ws://127.0.0.1:") ||
      rawGatewayUrl.startsWith("ws://localhost:"))
      ? sanitizeAdminPublicUrl(rawGatewayUrl)
      : "https://agent-session.openclaw.local";
  const explicitAgentId = cleanText(input.agentId, 80);
  if (explicitAgentId !== undefined && !/[a-z0-9]/i.test(explicitAgentId)) {
    return {
      ok: false,
      error: "INVALID_AGENT_ID",
      message: "OpenClaw agentId must contain at least one alphanumeric character.",
    };
  }
  const agentId = explicitAgentId ?? "openclaw";
  const sessionToken = cleanText(input.gatewayToken, 300) ?? csprngToken("oc_sess_", 20);
  const authorityMode =
    input.authorityMode === "read_only" ? "read_only" : "propose_with_approval";

  const pairedAgentPoll = gatewayUrl === "https://agent-session.openclaw.local";
  const nextConnection: OpenClawConnection = {
    gatewayUrl,
    agentId,
    gatewayToken: sessionToken,
    authorityMode,
    allowGatewayExecApprovals: false,
    ...(pairedAgentPoll ? { pairedAgentPoll: true } : {}),
    enabledCollections: collections.map(col => col.slug),
  };

  const existing = await gate.ctx.settings.getVersioned("connection");
  await gate.ctx.settings.compareAndSet(
    "connection",
    existing?.revision ?? null,
    JSON.stringify(nextConnection),
  );
  if (!pairedAgentPoll) {
    await cancelAllPairedAgentTurns(
      gate,
      "Paired direct Gateway URL; pending polling turns were cancelled.",
    );
  }
  await rotatePairingCode(gate);
  publishOpenClawEvent({
    type: "workspace_sync",
    conversationId: "conv_catalog_overview",
    reason: "agent_paired",
    timestamp: new Date().toISOString(),
    visibility: "shared",
  });

  return {
    ok: true,
    status: "paired",
    agentId,
    authorityMode,
    sessionToken,
    authHeader: "X-OpenClaw-Token",
    mcpEndpoint: endpointUrl,
    agentEndpoint: endpointUrl,
    collections: collections.map(col => col.slug),
  };
}
