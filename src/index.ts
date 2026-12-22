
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

// ==========================================
// MCP SERVER FOR CLAUDE
// ==========================================

function createServer(env: Env) {
  const server = new McpServer({
    name: "tennotracker",
    version: "1.4.0"
  });

  // TOOL 1: GET PLAYER PROFILE

  server.registerTool(
    "get_profile",
    {
      description:
        "Retrieve the player's saved Warframe progression, equipment and goals.",
      inputSchema: z.object({})
    },
    async () => {
      const profile = await env.TENNO_DB.get("profile/current");

      return {
        content: [{
          type: "text",
          text: profile ?? "No player profile saved yet."
        }]
      };
    }
  );

  // TOOL 2: SAVE PLAYER PROFILE

  server.registerTool(
    "save_profile",
    {
      description:
        "Save or update the player's Warframe progression record.",
      inputSchema: z.object({
        playerName: z.string().max(50).optional(),
        platform: z.string().max(30).default("Android Mobile"),
        masteryRank: z.number().int().min(0).max(100),
        warframes: z.array(z.string().max(100)).max(100).default([]),
        weapons: z.array(z.string().max(100)).max(300).default([]),
        mods: z.array(z.string().max(100)).max(500).default([]),
        resources: z.record(z.string(), z.number().min(0)).default({}),
        completedQuests: z.array(z.string().max(150)).max(200).default([]),
        goals: z.array(z.string().max(200)).max(50).default([]),
        notes: z.string().max(3000).default("")
      })
    },
    async (data) => {
      const record = {
        ...data,
        updatedAt: new Date().toISOString()
      };

      await env.TENNO_DB.put(
        "profile/current",
        JSON.stringify(record)
      );

      return {
        content: [{
          type: "text",
          text: "Warframe profile successfully updated."
        }]
      };
    }
  );

  // TOOL 3: GET LIVE WARFRAME ACTIVITIES

  server.registerTool(
    "get_live_activities",
    {
      description:
        "Retrieve current public Warframe world activities, fissures, alerts, invasions and events.",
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
        const profile = await env.TENNO_DB.get("profile/current");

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

    // CHATGPT PROFILE EXPORT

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
          status: 401
        });
      }

      const profile = await env.TENNO_DB.get("profile/current");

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

    // MCP ENDPOINT FOR CLAUDE

    if (url.pathname === "/mcp") {
      if (
        !env.MCP_API_KEY ||
        request.headers.get("Authorization") !==
          `Bearer ${env.MCP_API_KEY}`
      ) {
        return new Response("Unauthorized", {
          status: 401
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

    // HOMEPAGE: OPEN INDEX.HTML AUTOMATICALLY

    if (url.pathname === "/") {
      return env.ASSETS.fetch(
        new URL("/index.html", request.url)
      );
    }

    // SERVE OTHER WEBSITE FILES

    return env.ASSETS.fetch(request);
  }
};
