import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type Response } from "express";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  CANONICAL_REQUEST,
  DomainError,
  money,
  type MissionView,
  type Scenario,
} from "./domain.js";
import { WovenStore } from "./store.js";
import {
  connectedOffersForSpec,
  createOpenAIDependencies,
  missionSpecSchema,
  runOpenWorldMission,
} from "./open-world.js";
import { inlineWidgetAssets, WIDGET_REFRESH_META, WIDGET_URI } from "./widget.js";

const VERSION = "0.3.0";
const port = Number(process.env.PORT || 8787);
const baseUrl = (process.env.BASE_URL || `http://localhost:${port}`).replace(/\/$/, "");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webRoot = path.join(root, "dist", "web");
const widgetRoot = path.join(root, "dist", "widget");
const store = new WovenStore();

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  isError?: boolean;
};

function widgetHtml(): string {
  const filename = path.join(widgetRoot, "widget.html");
  if (!existsSync(filename)) {
    throw new Error(`Widget not built at ${filename}. Run npm run build first.`);
  }
  return inlineWidgetAssets(
    readFileSync(filename, "utf8"),
    (asset) => readFileSync(path.join(widgetRoot, asset), "utf8"),
  );
}

function viewResult(view: MissionView, text: string, meta?: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: "text", text }],
    structuredContent: { view },
    ...(meta ? { _meta: meta } : {}),
  };
}

function errorResult(error: unknown): ToolResult {
  const safe = error instanceof DomainError
    ? error
    : error instanceof z.ZodError
      ? new DomainError("INVALID_INPUT", error.issues[0]?.message || "Invalid request.")
      : new DomainError("INTERNAL_ERROR", "Woven could not complete that action. Try again.", true);
  if (!(error instanceof DomainError) && !(error instanceof z.ZodError)) console.error(error);
  return {
    isError: true,
    content: [{ type: "text", text: `${safe.code}: ${safe.message}` }],
    structuredContent: {
      error: { code: safe.code, message: safe.message, retryable: safe.retryable },
    },
  };
}

function attempt(work: () => ToolResult): ToolResult {
  try {
    return work();
  } catch (error) {
    return errorResult(error);
  }
}

async function attemptAsync(work: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await work();
  } catch (error) {
    return errorResult(error);
  }
}

function usesCampingEngine(input: { request: string; campers?: number }): boolean {
  return input.campers !== undefined || /\b(?:camp(?:ing|ers?)?|tent|sleeping\s+(?:bag|mat))\b/i.test(input.request);
}

async function startMission(input: { request: string; budgetCents?: number; campers?: number; pickupDate?: string }): Promise<MissionView> {
  if (usesCampingEngine(input)) return store.startMission(input);
  const catalog = store.getCatalog();
  const connectedCatalogFields = Object.fromEntries(
    [...Map.groupBy(catalog.filter((item) => item.attributes), (item) => item.category).entries()]
      .map(([category, items]) => [category, [...new Set(items.flatMap((item) => Object.keys(item.attributes || {})))]]),
  );
  const openai = createOpenAIDependencies(undefined, connectedCatalogFields);
  const dependencies = {
    ...openai,
    interpret: async (request: string, signal: AbortSignal) => {
      const interpreted = await openai.interpret(request, signal);
      return missionSpecSchema.parse({
        ...interpreted,
        ...(input.budgetCents === undefined ? {} : { budgetCents: input.budgetCents }),
        ...(input.pickupDate === undefined ? {} : { pickupDate: input.pickupDate }),
      });
    },
    discoverConnected: async (spec: Parameters<typeof connectedOffersForSpec>[0]) =>
      connectedOffersForSpec(spec, catalog),
  };
  const result = await runOpenWorldMission({ request: input.request, connectedOffers: [], dependencies });
  return store.startOpenWorldMission(input.request, result);
}

function createMcpServer(): McpServer {
  const server = new McpServer({ name: "woven", version: VERSION });

  registerAppTool(
    server,
    "start_mission",
    {
      title: "Build a complete Woven cart",
      description:
        "Use when a user asks Woven to compose a complete retail cart under hard requirements, compatibility, budget, availability, and Singapore pickup constraints. Camping uses the deterministic engine; other categories use the bounded open-world research workflow.",
      inputSchema: {
        request: z.string().min(1).max(1_000).describe("The user's complete shopping mission in natural language."),
        budgetCents: z.number().int().min(1_000).max(2_000_000).optional(),
        campers: z.number().int().min(1).max(6).optional(),
        pickupDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      _meta: {
        ui: { resourceUri: WIDGET_URI },
        "openai/outputTemplate": WIDGET_URI,
        "openai/widgetAccessible": true,
        "openai/toolInvocation/invoking": "Building compatible carts",
        "openai/toolInvocation/invoked": "Mission carts ready",
      },
    },
    async (input) =>
      attemptAsync(async () => {
        const view = await startMission(input);
        const summary = view.carts.length
          ? `Built ${view.carts.length} compatible carts under ${money(view.mission.budgetCents)}. The top match is ${view.carts[0]!.merchantName} at ${money(view.carts[0]!.totalCents)}.`
          : view.researchLeads?.length
            ? `No connected checkout cart is fully verified. Returned ${view.researchLeads.length} cited research lead${view.researchLeads.length === 1 ? "" : "s"}; checkout is disabled.`
            : "No complete cart currently satisfies every hard constraint.";
        return viewResult(view, summary);
      }),
  );

  registerAppTool(
    server,
    "build_carts",
    {
      title: "Refresh mission carts",
      description: "Refresh ranked carts for an existing Woven mission after price or inventory changes.",
      inputSchema: { missionId: z.string().min(5).max(80) },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      _meta: WIDGET_REFRESH_META,
    },
    async ({ missionId }) =>
      attempt(() => {
        const view = store.view(missionId);
        return viewResult(view, `Refreshed ${view.carts.length} compatible carts.`);
      }),
  );

  registerAppTool(
    server,
    "select_cart",
    {
      title: "Select cart",
      description: "Select one ranked cart in the Woven widget. App-only.",
      inputSchema: { missionId: z.string().min(5).max(80), cartId: z.string().min(5).max(80) },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ missionId, cartId }) =>
      attempt(() => viewResult(store.selectCart(missionId, cartId), "Cart selected.")),
  );

  registerAppTool(
    server,
    "swap_cart_item",
    {
      title: "Swap a compatible cart item",
      description: "Replace one item with an active merchant-approved alternative while preserving compatibility, pickup location, and budget. App-only.",
      inputSchema: {
        missionId: z.string().min(5).max(80),
        cartId: z.string().min(5).max(80),
        offerId: z.string().min(5).max(120),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ missionId, cartId, offerId }) =>
      attempt(() => viewResult(store.swapCartItem(missionId, cartId, offerId), "Compatible item swapped.")),
  );

  registerAppTool(
    server,
    "start_demo_identity",
    {
      title: "Verify demo identity",
      description: "Start Woven's simulated, server-enforced identity handoff before checkout. App-only.",
      inputSchema: { missionId: z.string().min(5).max(80) },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ missionId }) =>
      attempt(() => {
        const result = store.beginDemoIdentity(
          missionId,
          new URL("/auth/demo/callback", baseUrl).toString(),
        );
        return viewResult(
          result.view,
          "Demo identity handoff started. No Visa account, card, or payment credential is accessed.",
          { authorizationUrl: result.authorizationUrl },
        );
      }),
  );

  registerAppTool(
    server,
    "create_checkout_preview",
    {
      title: "Review checkout",
      description: "Require a verified demo identity, revalidate a selected cart, and create an expiring checkout mandate. App-only.",
      inputSchema: { missionId: z.string().min(5).max(80), cartId: z.string().min(5).max(80) },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ missionId, cartId }) =>
      attempt(() => {
        const { view, nonce } = store.checkoutPreview(missionId, cartId);
        return viewResult(
          view,
          "Checkout preview created. No purchase has occurred; the user must explicitly confirm the exact merchant and amount.",
          { confirmationNonce: nonce },
        );
      }),
  );

  registerAppTool(
    server,
    "confirm_purchase",
    {
      title: "Confirm simulated Visa purchase",
      description: "Execute an explicitly confirmed Woven checkout using the private one-time confirmation token. App-only.",
      inputSchema: {
        previewId: z.string().min(5).max(80),
        mandateHash: z.string().length(64),
        confirmationNonce: z.string().uuid(),
        idempotencyKey: z.string().min(8).max(128),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (input) =>
      attempt(() => {
        const { view, order } = store.confirmPurchase(input);
        const text = order.status === "confirmed"
          ? `Simulated Visa authorization approved. Order ${order.id} is confirmed for ${money(order.amountCents)}.`
          : order.status === "authorization_declined"
            ? "Simulated Visa authorization was declined. No order was placed."
            : "The merchant order failed after simulated authorization; reversal is in progress.";
        return viewResult(view, text);
      }),
  );

  registerAppTool(
    server,
    "get_order_status",
    {
      title: "Get Woven order status",
      description: "Check the latest checkout or order status for an existing Woven mission.",
      inputSchema: { missionId: z.string().min(5).max(80) },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { visibility: ["model"] } },
    },
    async ({ missionId }) =>
      attempt(() => {
        const view = store.view(missionId);
        return viewResult(view, view.order ? `Latest order status: ${view.order.status}.` : "No order exists for this mission.");
      }),
  );

  registerAppTool(
    server,
    "verify_receipt",
    {
      title: "Verify a Woven receipt",
      description: "Verify the server signature on a simulated Woven receipt and return its exact recorded mission, cart, merchant, pickup, and amount.",
      inputSchema: {
        receiptNumber: z.string().min(5).max(80),
        signature: z.string().length(64),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { visibility: ["model", "app"] } },
    },
    async ({ receiptNumber, signature }) =>
      attempt(() => {
        const verification = store.verifyReceipt(receiptNumber, signature);
        return {
          content: [{
            type: "text" as const,
            text: verification.valid
              ? `Receipt ${receiptNumber} has a valid Woven server signature. Payment mode: simulated.`
              : `Receipt ${receiptNumber} could not be verified.`,
          }],
          structuredContent: { verification },
        };
      }),
  );

  registerAppResource(
    server,
    "Woven checkout widget",
    WIDGET_URI,
    {
      mimeType: RESOURCE_MIME_TYPE,
      description: "Interactive ranked carts and explicit checkout confirmation.",
      _meta: { ui: { csp: { connectDomains: [baseUrl], resourceDomains: [baseUrl] } } },
    },
    async () => ({
      contents: [
        {
          uri: WIDGET_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: widgetHtml(),
          _meta: {
            ui: {
              prefersBorder: false,
              csp: { connectDomains: [baseUrl], resourceDomains: [baseUrl] },
            },
            "openai/widgetDescription": "Woven ranks compatible pickup-ready kits and keeps checkout confirmation inside the widget.",
            "openai/widgetPrefersBorder": false,
          },
        },
      ],
    }),
  );

  return server;
}

const app = express();
const missionInputSchema = z.object({
  request: z.string().min(1).max(1_000).optional(),
  budgetCents: z.number().int().min(1_000).max(100_000).optional(),
  campers: z.number().int().min(1).max(6).optional(),
  pickupDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
const cartActionSchema = z.object({
  missionId: z.string().min(5).max(80),
  cartId: z.string().min(5).max(80),
});
const swapActionSchema = cartActionSchema.extend({ offerId: z.string().min(5).max(120) });
const alternativeActionSchema = z.object({
  fromOfferId: z.string().min(5).max(120),
  toOfferId: z.string().min(5).max(120),
  active: z.boolean(),
});
const confirmSchema = z.object({
  previewId: z.string().min(5).max(80),
  mandateHash: z.string().length(64),
  confirmationNonce: z.string().uuid(),
  idempotencyKey: z.string().min(8).max(128),
});
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader("Origin-Agent-Cluster", "?1");
  res.setHeader("Permissions-Policy", "tools=(self)");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "content-type, mcp-session-id");
  res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: "256kb" }));
app.use("/assets", express.static(path.join(webRoot, "assets"), { immutable: true, maxAge: "1y" }));

app.get("/healthz", (_req, res) => res.json({ ok: true, service: "woven", version: VERSION, paymentMode: "simulated" }));
app.get("/favicon.ico", (_req, res) => res.sendStatus(204));
app.get("/", (_req, res) => res.sendFile("landing.html", { root: webRoot }));
app.get("/demo", (_req, res) => res.sendFile("demo.html", { root: webRoot }));
app.get("/webmcp", (_req, res) => res.sendFile("demo.html", { root: webRoot }));
app.get("/merchant", (_req, res) => res.sendFile("merchant.html", { root: webRoot }));
app.get("/install", (_req, res) => res.sendFile("install.html", { root: webRoot }));
app.get("/identity", (_req, res) => res.sendFile("identity.html", { root: webRoot }));
app.get("/architecture", (_req, res) => res.sendFile("architecture.html", { root: webRoot }));

app.post("/api/demo/start", async (req, res) => apiAsync(res, async () => {
  const input = missionInputSchema.parse(req.body);
  return { view: await startMission({ ...input, request: input.request || CANONICAL_REQUEST }) };
}));
app.get("/api/missions/:missionId", (req, res) => api(res, () => ({ view: store.view(req.params.missionId) })));
app.post("/api/tools/build_carts", (req, res) => api(res, () => {
  const missionId = z.string().min(5).max(80).parse(req.body.missionId);
  return { view: store.view(missionId) };
}));
app.post("/api/tools/select_cart", (req, res) => api(res, () => {
  const input = cartActionSchema.parse(req.body);
  return { view: store.selectCart(input.missionId, input.cartId) };
}));
app.post("/api/tools/swap_cart_item", (req, res) => api(res, () => {
  const input = swapActionSchema.parse(req.body);
  return { view: store.swapCartItem(input.missionId, input.cartId, input.offerId) };
}));
app.post("/api/tools/start_demo_identity", (req, res) => api(res, () => {
  const missionId = z.string().min(5).max(80).parse(req.body.missionId);
  const result = store.beginDemoIdentity(missionId, new URL("/auth/demo/callback", baseUrl).toString());
  return { view: result.view, _meta: { authorizationUrl: result.authorizationUrl } };
}));
app.post("/api/tools/create_checkout_preview", (req, res) =>
  api(res, () => {
    const input = cartActionSchema.parse(req.body);
    const result = store.checkoutPreview(input.missionId, input.cartId);
    return { view: result.view, _meta: { confirmationNonce: result.nonce } };
  }),
);
app.post("/api/tools/confirm_purchase", (req, res) => api(res, () => store.confirmPurchase(confirmSchema.parse(req.body))));
app.post("/api/tools/verify_receipt", (req, res) => api(res, () => ({
  verification: store.verifyReceipt(
    z.string().min(5).max(80).parse(req.body.receiptNumber),
    z.string().length(64).parse(req.body.signature),
  ),
})));
app.get("/api/demo-identity/requests/:requestId", (req, res) => api(res, () => ({
  request: store.demoIdentityRequest(
    z.string().min(5).max(80).parse(req.params.requestId),
    z.string().min(32).max(128).parse(req.query.state),
  ),
})));
app.post("/api/demo-identity/authorize", (req, res) => api(res, () => store.authorizeDemoIdentity(
  z.string().min(5).max(80).parse(req.body.requestId),
  z.string().min(32).max(128).parse(req.body.state),
)));
app.get("/auth/demo/callback", (req, res) => {
  try {
    store.completeDemoIdentity(
      z.string().min(32).max(128).parse(req.query.code),
      z.string().min(32).max(128).parse(req.query.state),
    );
    res.redirect(303, "/identity?complete=1");
  } catch (error) {
    const safe = error instanceof DomainError
      ? error
      : new DomainError("IDENTITY_CALLBACK_FAILED", "The demo identity callback failed. Start again from Woven.");
    res.redirect(303, `/identity?error=${encodeURIComponent(safe.message)}`);
  }
});
app.get("/api/merchant/dashboard", (_req, res) => api(res, () => store.dashboard()));
app.post("/api/merchant/scenario", (req, res) =>
  api(res, () => {
    const scenario = z.enum(["normal", "stockout", "price-change", "auth-decline", "order-fail"]).parse(req.body.scenario) as Scenario;
    store.setScenario(scenario);
    return store.dashboard();
  }),
);
app.post("/api/merchant/alternative", (req, res) => api(res, () => {
  const input = alternativeActionSchema.parse(req.body);
  store.setAlternative(input.fromOfferId, input.toOfferId, input.active);
  return store.dashboard();
}));
app.post("/api/merchant/catalog", (req, res) => api(res, () => store.updateCatalogCsv(z.string().max(200_000).parse(req.body.csv))));
app.get("/api/merchant/catalog.csv", (_req, res) => {
  res.type("text/csv").attachment("woven-catalog.csv").send(store.catalogCsv());
});
app.post("/api/merchant/reset", (_req, res) => api(res, () => {
  store.reset();
  return store.dashboard();
}));

app.all("/mcp", async (req, res) => {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("MCP error", error);
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
  }
});

function api(res: Response, work: () => unknown): void {
  try {
    res.json(work());
  } catch (error) {
    const status = error instanceof DomainError ? 400 : error instanceof z.ZodError ? 422 : 500;
    const result = errorResult(error);
    res.status(status).json(result.structuredContent);
  }
}

async function apiAsync(res: Response, work: () => Promise<unknown>): Promise<void> {
  try {
    res.json(await work());
  } catch (error) {
    const status = error instanceof DomainError ? 400 : error instanceof z.ZodError ? 422 : 500;
    const result = errorResult(error);
    res.status(status).json(result.structuredContent);
  }
}

// HOST limits which network interface the HTTP server accepts connections on.
// The local Codex plugin sets 127.0.0.1; unset keeps all interfaces for Docker.
const host = process.env.HOST?.trim() || undefined;
const stdioMode = process.argv.includes("--stdio");
// Express 5 also calls this callback when the bind fails (for example, a busy port or an
// address this machine does not have), so check for an error before announcing readiness.
const onListen = (error?: Error) => {
  if (error) {
    console.error(`Woven HTTP server could not listen on ${host ?? "all interfaces"}, port ${port}: ${error.message}`);
    // In stdio mode the MCP tools still work without the HTTP pages, so keep running.
    if (!stdioMode) process.exit(1);
    return;
  }
  console.error(`Woven ready: ${baseUrl}/mcp · ${baseUrl}/webmcp · ${baseUrl}/demo · ${baseUrl}/identity · ${baseUrl}/merchant`);
};
const httpServer = host ? app.listen(port, host, onListen) : app.listen(port, onListen);

if (stdioMode) {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    httpServer.close(() => {
      store.close();
      process.exit(0);
    });
  });
}
