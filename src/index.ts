import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// ==========================================
// ENVIRONMENT CONFIGURATION
// ==========================================

interface Env {
  TENNO_DB: KVNamespace;
  MCP_API_KEY: string;
  DASHBOARD_PASSWORD: string;
  ASSETS: Fetcher;
}

type Profile = Record<string, any>;
const PROFILE_KEY = "profile/current";

async function readProfile(env: Env): Promise<Profile> {
  const saved = await env.TENNO_DB.get(PROFILE_KEY);
  if (!saved) throw new Error("No saved Warframe profile found.");

  const parsed: unknown = JSON.parse(saved);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed)
  ) {
    throw new Error("Saved profile has an invalid format.");
  }
  return parsed as Profile;
}

async function writeProfile(env: Env, profile: Profile): Promise<void> {
  profile.updatedAt = new Date().toISOString();
  await env.TENNO_DB.put(PROFILE_KEY, JSON.stringify(profile));
}

const inventoryCategory = z.enum([
  "warframes",
  "weapons",
  "mods",
  "completedQuests",
  "goals"
]);

const dashboardUpdateSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("update_profile"),
    changes: z.object({
      playerName: z.string().max(50).optional(),
      platform: z.string().max(30).optional(),
      masteryRank: z.number().int().min(0).max(100).optional(),
      notes: z.string().max(3000).optional()
    }).refine((value) => Object.keys(value).length > 0)
  }),
  z.object({
    action: z.literal("add_inventory_item"),
    category: inventoryCategory,
    item: z.string().min(1).max(200)
  }),
  z.object({
    action: z.literal("update_resource"),
    resource: z.string().min(1).max(100),
    quantity: z.number().finite().min(0)
  })
]);

// ==========================================
// MCP SERVER
// ==========================================

function createServer(env: Env) {
  const server = new McpServer({
    name: "tennotracker",
    version: "1.6.0"
  });

  server.registerTool(
    "get_profile",
    {
      description: "Retrieve the complete saved Warframe profile.",
      inputSchema: z.object({})
    },
    async () => {
      const profile = await env.TENNO_DB.get(PROFILE_KEY);
      return {
        content: [{
          type: "text",
          text: profile ?? "No player profile saved yet."
        }]
      };
    }
  );

  // Safe merge: unspecified fields remain unchanged.
  server.registerTool(
    "save_profile",
    {
      description:
        "Update only supplied profile fields. Unspecified fields are preserved; resource entries are merged.",
      inputSchema: z.object({
        playerName: z.string().max(50).optional(),
        platform: z.string().max(30).optional(),
        masteryRank: z.number().int().min(0).max(100).optional(),
        warframes: z.array(z.unknown()).max(100).optional(),
        weapons: z.array(z.unknown()).max(300).optional(),
        mods: z.array(z.unknown()).max(500).optional(),
        resources: z.record(z.string(), z.number().finite().min(0)).optional(),
        completedQuests: z.array(z.unknown()).max(200).optional(),
        goals: z.array(z.unknown()).max(50).optional(),
        notes: z.string().max(3000).optional()
      })
    },
    async (changes) => {
      const profile = await readProfile(env);
      for (const [key, value] of Object.entries(changes)) {
        if (value === undefined) continue;
        if (key === "resources") {
          profile.resources = {
            ...(profile.resources ?? {}),
            ...(value as Record<string, number>)
          };
        } else {
          profile[key] = value;
        }
      }
      await writeProfile(env, profile);
      return {
        content: [{
          type: "text",
          text: "Profile updated. Unspecified fields and resources were preserved."
        }]
      };
    }
  );

  server.registerTool(
    "update_profile",
    {
      description: "Update basic profile fields without replacing inventory.",
      inputSchema: z.object({
        playerName: z.string().max(50).optional(),
        platform: z.string().max(30).optional(),
        masteryRank: z.number().int().min(0).max(100).optional(),
        notes: z.string().max(3000).optional()
      })
    },
    async (changes) => {
      const profile = await readProfile(env);
      for (const [key, value] of Object.entries(changes)) {
        if (value !== undefined) profile[key] = value;
      }
      await writeProfile(env, profile);
      return {
        content: [{
          type: "text",
          text: "Profile information updated. Inventory preserved."
        }]
      };
    }
  );

  server.registerTool(
    "add_inventory_item",
    {
      description: "Add one item to an inventory category without replacing existing items.",
      inputSchema: z.object({
        category: inventoryCategory,
        item: z.union([z.string().max(200), z.record(z.string(), z.unknown())])
      })
    },
    async ({ category, item }) => {
      const profile = await readProfile(env);
      if (profile[category] === undefined) profile[category] = [];
      if (!Array.isArray(profile[category])) {
        throw new Error(`The saved ${category} field is not an array.`);
      }
      const duplicate = profile[category].some(
        (existing: unknown) => JSON.stringify(existing) === JSON.stringify(item)
      );
      if (duplicate) {
        return {
          content: [{
            type: "text",
            text: "That exact item already exists. No changes made."
          }]
        };
      }
      profile[category].push(item);
      await writeProfile(env, profile);
      return {
        content: [{
          type: "text",
          text: `Item added to ${category}. Existing items preserved.`
        }]
      };
    }
  );

  server.registerTool(
    "update_inventory_item",
    {
      description: "Replace one inventory entry by its zero-based position.",
      inputSchema: z.object({
        category: inventoryCategory,
        index: z.number().int().min(0),
        item: z.union([z.string().max(200), z.record(z.string(), z.unknown())])
      })
    },
    async ({ category, index, item }) => {
      const profile = await readProfile(env);
      if (!Array.isArray(profile[category]) || index >= profile[category].length) {
        throw new Error("Inventory category or item position does not exist.");
      }
      profile[category][index] = item;
      await writeProfile(env, profile);
      return {
        content: [{
          type: "text",
          text: `Inventory entry ${index} in ${category} updated.`
        }]
      };
    }
  );

  server.registerTool(
    "update_resource",
    {
      description: "Update one resource quantity without replacing other resources.",
      inputSchema: z.object({
        resource: z.string().min(1).max(100),
        quantity: z.number().finite().min(0)
      })
    },
    async ({ resource, quantity }) => {
      const profile = await readProfile(env);
      if (profile.resources === undefined) profile.resources = {};
      if (
        typeof profile.resources !== "object" ||
        profile.resources === null ||
        Array.isArray(profile.resources)
      ) {
        throw new Error("Saved resource data has an invalid format.");
      }
      profile.resources[resource] = quantity;
      await writeProfile(env, profile);
      return {
        content: [{
          type: "text",
          text: `${resource} updated to ${quantity}. Other resources preserved.`
        }]
      };
    }
  );

  server.registerTool(
    "get_live_activities",
    {
      description: "Retrieve public Warframe world activities, fissures, alerts and events.",
      inputSchema: z.object({})
    },
    async () => {
      const response = await fetch("https://api.warframestat.us/pc?language=en", {
        headers: { Accept: "application/json" }
      });
      if (!response.ok) {
        throw new Error(`Warframe activity service returned ${response.status}`);
      }
      const world = await response.json() as Record<string, any>;
      const activities = {
        fetchedAt: new Date().toISOString(),
        source: "WarframeStatus API",
        alerts: (world.alerts ?? []).slice(0, 15),
        fissures: (world.fissures ?? []).slice(0, 30),
        invasions: (world.invasions ?? []).slice(0, 15),
        sortie: world.sortie ?? null,
        archonHunt: world.archonHunt ?? null,
        arbitration: world.arbitration ?? null,
        steelPath: world.steelPath ?? null,
        voidTrader: world.voidTrader ?? null,
        events: (world.events ?? []).slice(0, 15)
      };
      return {
        content: [{
          type: "text",
          text: JSON.stringify(activities, null, 2)
        }]
      };
    }
  );

  return server;
}

// ==========================================
// CLOUDFLARE WORKER
// ==========================================

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return new Response("TennoTracker is online.", {
        status: 200,
        headers: {
          "Content-Type": "text/plain",
          "Cache-Control": "no-store"
        }
      });
    }

    // Authenticated dashboard profile read.
    if (url.pathname === "/api/profile" && request.method === "GET") {
      if (
        !env.DASHBOARD_PASSWORD ||
        request.headers.get("X-Dashboard-Password") !== env.DASHBOARD_PASSWORD
      ) {
        return Response.json(
          { error: "Incorrect dashboard password." },
          { status: 401, headers: { "Cache-Control": "no-store" } }
        );
      }

      try {
        const profile = await env.TENNO_DB.get(PROFILE_KEY);
        if (!profile) {
          return Response.json(
            { error: "No profile saved yet." },
            { status: 404, headers: { "Cache-Control": "no-store" } }
          );
        }
        return new Response(profile, {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store"
          }
        });
      } catch {
        return Response.json(
          { error: "Could not read the Warframe profile." },
          { status: 500, headers: { "Cache-Control": "no-store" } }
        );
      }
    }

    // Authenticated dashboard incremental update.
    if (url.pathname === "/api/update" && request.method === "POST") {
      if (
        !env.DASHBOARD_PASSWORD ||
        request.headers.get("X-Dashboard-Password") !== env.DASHBOARD_PASSWORD
      ) {
        return Response.json(
          { error: "Incorrect dashboard password." },
          { status: 401, headers: { "Cache-Control": "no-store" } }
        );
      }

      try {
        const body = await request.json();
        const parsed = dashboardUpdateSchema.safeParse(body);
        if (!parsed.success) {
          return Response.json(
            { error: "Invalid update. Check the supplied fields." },
            { status: 400, headers: { "Cache-Control": "no-store" } }
          );
        }

        const profile = await readProfile(env);
        const update = parsed.data;

        if (update.action === "update_profile") {
          Object.assign(profile, update.changes);
        } else if (update.action === "add_inventory_item") {
          if (profile[update.category] === undefined) {
            profile[update.category] = [];
          }
          if (!Array.isArray(profile[update.category])) {
            return Response.json(
              { error: `Saved ${update.category} data is not an array.` },
              { status: 409, headers: { "Cache-Control": "no-store" } }
            );
          }
          const duplicate = profile[update.category].some(
            (existing: unknown) =>
              typeof existing === "string" &&
              existing.toLowerCase() === update.item.toLowerCase()
          );
          if (duplicate) {
            return Response.json(
              { message: "That item is already recorded.", profile },
              { status: 200, headers: { "Cache-Control": "no-store" } }
            );
          }
          profile[update.category].push(update.item);
        } else if (update.action === "update_resource") {
          if (profile.resources === undefined) profile.resources = {};
          if (
            typeof profile.resources !== "object" ||
            profile.resources === null ||
            Array.isArray(profile.resources)
          ) {
            return Response.json(
              { error: "Saved resource data has an invalid format." },
              { status: 409, headers: { "Cache-Control": "no-store" } }
            );
          }
          profile.resources[update.resource] = update.quantity;
        }

        await writeProfile(env, profile);
        return Response.json(
          { message: "Update saved successfully.", profile },
          { status: 200, headers: { "Cache-Control": "no-store" } }
        );
      } catch {
        return Response.json(
          { error: "Update failed. No success was confirmed." },
          { status: 400, headers: { "Cache-Control": "no-store" } }
        );
      }
    }

    // Authenticated profile export.
    if (url.pathname === "/export/profile" && request.method === "GET") {
      if (
        !env.MCP_API_KEY ||
        request.headers.get("Authorization") !== `Bearer ${env.MCP_API_KEY}`
      ) {
        return new Response("Unauthorized", {
          status: 401,
          headers: { "Cache-Control": "no-store" }
        });
      }

      const profile = await env.TENNO_DB.get(PROFILE_KEY);
      if (!profile) {
        return Response.json(
          { error: "No profile saved yet." },
          { status: 404, headers: { "Cache-Control": "no-store" } }
        );
      }
      return new Response(profile, {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store"
        }
      });
    }

    // Authenticated MCP endpoint.
    if (url.pathname === "/mcp") {
      if (
        !env.MCP_API_KEY ||
        request.headers.get("Authorization") !== `Bearer ${env.MCP_API_KEY}`
      ) {
        return new Response("Unauthorized", {
          status: 401,
          headers: { "Cache-Control": "no-store" }
        });
      }

      return createMcpHandler(
        () => createServer(env),
        { route: "/mcp", responseMode: "json" }
      )(request, env, ctx);
    }

    if (url.pathname === "/") {
      return env.ASSETS.fetch(new URL("/index.html", request.url));
    }

    return env.ASSETS.fetch(request);
  }
};
