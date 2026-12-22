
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

// ==========================================
// PROFILE STORAGE HELPERS
// ==========================================

async function readProfile(env: Env): Promise<Profile> {
  const saved = await env.TENNO_DB.get(PROFILE_KEY);

  if (!saved) {
    throw new Error("No saved Warframe profile found.");
  }

  const profile: unknown = JSON.parse(saved);

  if (
    typeof profile !== "object" ||
    profile === null ||
    Array.isArray(profile)
  ) {
    throw new Error("Saved profile has an invalid format.");
  }

  return profile as Profile;
}

async function writeProfile(
  env: Env,
  profile: Profile
): Promise<void> {
  profile.updatedAt = new Date().toISOString();

  await env.TENNO_DB.put(
    PROFILE_KEY,
    JSON.stringify(profile)
  );
}

// ==========================================
// MCP SERVER
// ==========================================

function createServer(env: Env) {
  const server = new McpServer({
    name: "tennotracker",
    version: "1.5.0"
  });

  // TOOL 1: GET PLAYER PROFILE

  server.registerTool(
    "get_profile",
    {
      description:
        "Retrieve the complete saved Warframe profile, including inventory, resources, quests and goals.",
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

  // TOOL 2: SAFE PROFILE SAVE / MERGE

  server.registerTool(
    "save_profile",
    {
      description:
        "Update specified profile fields. Unspecified fields are preserved. Resource changes are merged. Inventory arrays are replaced only when explicitly supplied.",
      inputSchema: z.object({
        playerName: z.string().max(50).optional(),
        platform: z.string().max(30).optional(),
        masteryRank: z.number().int().min(0).max(100).optional(),
        warframes: z.array(z.unknown()).max(100).optional(),
        weapons: z.array(z.unknown()).max(300).optional(),
        mods: z.array(z.unknown()).max(500).optional(),
        resources: z.record(
          z.string(),
          z.number().finite().min(0)
        ).optional(),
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

  // TOOL 3: UPDATE BASIC PROFILE INFORMATION

  server.registerTool(
    "update_profile",
    {
      description:
        "Change only specified basic profile information, such as Mastery Rank or platform. Inventory remains untouched.",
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
        if (value !== undefined) {
          profile[key] = value;
        }
      }

      await writeProfile(env, profile);

      return {
        content: [{
          type: "text",
          text: "Profile information updated. Inventory and resources preserved."
        }]
      };
    }
  );

  // TOOL 4: ADD AN INVENTORY ITEM

  server.registerTool(
    "add_inventory_item",
    {
      description:
        "Add one item to an inventory category without replacing existing items. Supports strings and structured item records.",
      inputSchema: z.object({
        category: z.enum([
          "warframes",
          "weapons",
          "mods",
          "completedQuests",
          "goals"
        ]),
        item: z.union([
          z.string().max(200),
          z.record(z.string(), z.unknown())
        ])
      })
    },
    async ({ category, item }) => {
      const profile = await readProfile(env);

      if (profile[category] === undefined) {
        profile[category] = [];
      }

      if (!Array.isArray(profile[category])) {
        throw new Error(
          `The saved ${category} field is not an array. No changes made.`
        );
      }

      const duplicate = profile[category].some(
        (existing: unknown) =>
          JSON.stringify(existing) === JSON.stringify(item)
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
          text: `Item successfully added to ${category}. Existing items preserved.`
        }]
      };
    }
  );

  // TOOL 5: UPDATE AN EXISTING INVENTORY ITEM

  server.registerTool(
    "update_inventory_item",
    {
      description:
        "Replace one existing inventory entry by its zero-based position. All other entries remain unchanged.",
      inputSchema: z.object({
        category: z.enum([
          "warframes",
          "weapons",
          "mods",
          "completedQuests",
          "goals"
        ]),
        index: z.number().int().min(0),
        item: z.union([
          z.string().max(200),
          z.record(z.string(), z.unknown())
        ])
      })
    },
    async ({ category, index, item }) => {
      const profile = await readProfile(env);

      if (!Array.isArray(profile[category])) {
        throw new Error(`Invalid inventory category: ${category}`);
      }

      if (index >= profile[category].length) {
        throw new Error("Item position does not exist. No changes made.");
      }

      profile[category][index] = item;

      await writeProfile(env, profile);

      return {
        content: [{
          type: "text",
          text: `Inventory entry ${index} in ${category} successfully updated.`
        }]
      };
    }
  );

  // TOOL 6: UPDATE ONE RESOURCE QUANTITY

  server.registerTool(
    "update_resource",
    {
      description:
        "Change the quantity of one resource without replacing other resource records.",
      inputSchema: z.object({
        resource: z.string().min(1).max(100),
        quantity: z.number().finite().min(0)
      })
    },
    async ({ resource, quantity }) => {
      const profile = await readProfile(env);

      if (profile.resources === undefined) {
        profile.resources = {};
      }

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

  // TOOL 7: GET LIVE WARFRAME ACTIVITIES

  server.registerTool(
    "get_live_activities",
    {
      description:
        "Retrieve current public Warframe alerts, fissures, invasions, sorties, events and other world activities.",
      inputSchema: z.object({})
    },
    async () => {
      const response = await fetch(
        "https://api.warframestat.us/pc?language=en",
        {
          headers: { Accept: "application/json" }
        }
      );

      if (!response.ok) {
        throw new Error(
          `Warframe activity service returned ${response.status}`
        );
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

    // PUBLIC HEALTH CHECK

    if (url.pathname === "/health") {
      return new Response("TennoTracker is online.", {
        status: 200,
        headers: {
          "Content-Type": "text/plain",
          "Cache-Control": "no-store"
        }
      });
    }

    // DASHBOARD PROFILE API

    if (
      url.pathname === "/api/profile" &&
      request.method === "GET"
    ) {
      if (
        !env.DASHBOARD_PASSWORD ||
        request.headers.get("X-Dashboard-Password") !==
          env.DASHBOARD_PASSWORD
      ) {
        return new Response(
          JSON.stringify({
            error: "Incorrect dashboard password."
          }),
          {
            status: 401,
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store"
            }
          }
        );
      }

      try {
        const profile = await env.TENNO_DB.get(PROFILE_KEY);

        if (!profile) {
          return new Response(
            JSON.stringify({
              error: "No profile saved yet."
            }),
            {
              status: 404,
              headers: {
                "Content-Type": "application/json",
                "Cache-Control": "no-store"
              }
            }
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
        return new Response(
          JSON.stringify({
            error: "Could not read the Warframe profile."
          }),
          {
            status: 500,
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store"
            }
          }
        );
      }
    }

    // AUTHENTICATED PROFILE EXPORT

    if (
      url.pathname === "/export/profile" &&
      request.method === "GET"
    ) {
      if (
        !env.MCP_API_KEY ||
        request.headers.get("Authorization") !==
          `Bearer ${env.MCP_API_KEY}`
      ) {
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "Cache-Control": "no-store"
          }
        });
      }

      const profile = await env.TENNO_DB.get(PROFILE_KEY);

      if (!profile) {
        return new Response(
          JSON.stringify({
            error: "No profile saved yet."
          }),
          {
            status: 404,
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store"
            }
          }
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

    // AUTHENTICATED MCP ENDPOINT

    if (url.pathname === "/mcp") {
      if (
        !env.MCP_API_KEY ||
        request.headers.get("Authorization") !==
          `Bearer ${env.MCP_API_KEY}`
      ) {
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "Cache-Control": "no-store"
          }
        });
      }

      return createMcpHandler(
        () => createServer(env),
        {
          route: "/mcp",
          responseMode: "json"
        }
      )(request, env, ctx);
    }

    // DASHBOARD HOMEPAGE

    if (url.pathname === "/") {
      return env.ASSETS.fetch(
        new URL("/index.html", request.url)
      );
    }

    // OTHER DASHBOARD ASSETS

    return env.ASSETS.fetch(request);
  }
};
