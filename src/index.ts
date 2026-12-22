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
// INTELLIGENCE HELPERS
// These analyze only information actually saved in the profile.
// They do not invent item values, market prices, or unlocks.
// ==========================================

function asArray(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function itemName(item: any): string {
  if (typeof item === "string") return item;
  if (!item || typeof item !== "object") return "";
  return String(
    item.name ??
    item.item ??
    item.weapon ??
    item.warframe ??
    item.mod ??
    item.title ??
    ""
  );
}

function itemRank(item: any): number | null {
  if (!item || typeof item !== "object") return null;
  const value = item.rank ?? item.level;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function summarizeInventory(profile: Profile) {
  const warframes = asArray(profile.warframes);
  const weapons = asArray(profile.weapons);
  const mods = asArray(profile.mods);
  const quests = asArray(profile.completedQuests);
  const goals = asArray(profile.goals);

  const ranked = [...warframes, ...weapons]
    .map((item) => ({ name: itemName(item), rank: itemRank(item) }))
    .filter((item) => item.name);

  const unmaxed = ranked.filter(
    (item) => item.rank !== null && item.rank < 30
  );

  const unknownRanks = ranked.filter((item) => item.rank === null);

  return {
    masteryRank: profile.masteryRank ?? null,
    platform: profile.platform ?? null,
    playerName: profile.playerName ?? null,
    counts: {
      warframes: warframes.length,
      weapons: weapons.length,
      mods: mods.length,
      completedQuests: quests.length,
      goals: goals.length,
      resources:
        profile.resources && typeof profile.resources === "object"
          ? Object.keys(profile.resources).length
          : 0
    },
    unmaxedEquipment: unmaxed,
    equipmentWithoutRecordedRank: unknownRanks,
    goals,
    completedQuests: quests,
    updatedAt: profile.updatedAt ?? null
  };
}

function makeEquipmentRecommendations(profile: Profile) {
  const warframes = asArray(profile.warframes);
  const weapons = asArray(profile.weapons);
  const mods = asArray(profile.mods);

  const unmaxed = [...warframes, ...weapons]
    .map((item) => ({ name: itemName(item), rank: itemRank(item) }))
    .filter((item) => item.name && item.rank !== null && item.rank < 30);

  const modNames = mods.map(itemName).filter(Boolean);
  const recommendations: string[] = [];

  if (unmaxed.length) {
    recommendations.push(
      `Continue ranking recorded equipment below rank 30: ${unmaxed
        .slice(0, 10)
        .map((item) => `${item.name} (${item.rank}/30)`)
        .join(", ")}.`
    );
  }

  if (!modNames.length) {
    recommendations.push(
      "Your profile does not contain recognizable mod names. Record your mods before requesting build-specific recommendations."
    );
  } else {
    recommendations.push(
      `Your profile contains ${modNames.length} recorded mod entries. Build advice should use the exact mod ranks and duplicates recorded in your inventory; avoid selling the only copy of a useful mod.`
    );
  }

  if (!recommendations.length) {
    recommendations.push(
      "No equipment below rank 30 was identified from the recorded ranks. Add missing ranks or equipment details for more precise recommendations."
    );
  }

  return {
    basedOn: "Saved profile only",
    recordedWarframes: warframes.map(itemName).filter(Boolean),
    recordedWeapons: weapons.map(itemName).filter(Boolean),
    recordedModCount: mods.length,
    recommendations
  };
}

function makeProgressionPlan(profile: Profile) {
  const mr = typeof profile.masteryRank === "number" ? profile.masteryRank : null;
  const completed = asArray(profile.completedQuests).map(itemName).filter(Boolean);
  const goals = asArray(profile.goals).map(itemName).filter(Boolean);

  const plan: string[] = [];

  if (mr !== null) {
    plan.push(
      "Continue gaining Mastery through equipment you have not yet mastered. Rank new gear to 30 where practical, and check the in-game Mastery screen for the next test."
    );
  }

  if (!completed.some((q) => q.toLowerCase().includes("second dream"))) {
    plan.push(
      "Check whether The Second Dream is completed. If not, review its Junction and quest prerequisites before treating later story content as available."
    );
  }

  if (!completed.some((q) => q.toLowerCase().includes("war within"))) {
    plan.push(
      "Check The War Within quest status and its prerequisites before planning content that depends on it."
    );
  }

  if (goals.length) {
    plan.push(
      `Keep the recorded goals in view: ${goals.slice(0, 8).join(", ")}. Prioritize one target at a time to avoid spreading resources too thinly.`
    );
  } else {
    plan.push(
      "Add a small number of concrete goals to the profile so future recommendations can be prioritized."
    );
  }

  plan.push(
    "Only plan missions on nodes confirmed as unlocked in the saved Star Chart data. If node progress is missing, update it before receiving node-specific routes."
  );

  return {
    masteryRank: mr,
    completedQuestCount: completed.length,
    recordedGoals: goals,
    plan
  };
}

function makePrimeFarmingPlan(profile: Profile) {
  const goals = asArray(profile.goals).map(itemName).filter(Boolean);
  const relics = asArray(profile.relics);
  const targetText = goals.filter((goal) =>
    /prime/i.test(goal)
  );

  return {
    recordedPrimeGoals: targetText,
    relicEntryCount: relics.length,
    relicsRecorded: relics,
    recommendations: [
      relics.length
        ? "Review the saved relic list and identify which relics contain parts for your recorded Prime goals. This tool does not assume relic contents or current vault status."
        : "No relic inventory was found under the profile field 'relics'. Add your owned Lith, Meso, Neo, and Axi relics to enable target-specific planning.",
      "Use public fissure missions to open the relics you actually own. Choose refinement based on the value of the target reward and your Void Trace budget.",
      "Before refining or selling a Prime part, verify current relic reward tables and player-market demand. This tool does not provide live prices."
    ],
    dataLimitations: [
      "Relic reward tables and Prime availability can change.",
      "No market value is estimated without a current market data source."
    ]
  };
}

function makePlatinumFarmingPlan(profile: Profile) {
  const relics = asArray(profile.relics);
  const resources =
    profile.resources && typeof profile.resources === "object"
      ? profile.resources
      : {};
  const platinum =
    typeof profile.platinum === "number" ? profile.platinum : null;
  const target =
    typeof profile.platinumGoal === "number" ? profile.platinumGoal : 250;

  return {
    currentPlatinum: platinum,
    platinumGoal: target,
    remaining:
      platinum === null ? null : Math.max(0, target - platinum),
    relicCount: relics.length,
    recommendations: [
      relics.length
        ? "Start by checking your owned relics against current Prime reward tables, then prioritize relics with tradable rewards that you still need or that have current buyer demand."
        : "Record your owned relics first. Relic farming is your preferred Platinum route, but the tracker needs your relic inventory to prioritize targets.",
      "Keep valuable Prime parts until you have checked current market demand and tradeability. Do not assume every Prime part has meaningful Platinum value.",
      "Avoid spending Platinum on items that can reasonably be farmed, especially while working toward your saved Platinum goal.",
      "Confirm current prices on a live player-market source before listing or trading. No prices are fabricated by this plan."
    ],
    recordedResourceCount: Object.keys(resources).length,
    dataLimitations: [
      "This plan does not fetch live market listings or guarantee sale prices.",
      "Trade eligibility, platform compatibility, and current market demand must be checked before trading."
    ]
  };
}

// ==========================================
// MCP SERVER
// ==========================================

function createServer(env: Env) {
  const server = new McpServer({
    name: "tennotracker",
    version: "1.7.0"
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

  // ==========================================
  // WARFRAME INTELLIGENCE TOOLS
  // ==========================================

  server.registerTool(
    "analyze_account",
    {
      description:
        "Analyze the saved Warframe profile, inventory counts, recorded equipment ranks, quests, and goals.",
      inputSchema: z.object({})
    },
    async () => {
      const profile = await readProfile(env);
      return {
        content: [{
          type: "text",
          text: JSON.stringify(summarizeInventory(profile), null, 2)
        }]
      };
    }
  );

  server.registerTool(
    "get_equipment_recommendations",
    {
      description:
        "Generate conservative equipment and mod-record recommendations from the saved inventory. Does not invent builds or assume unrecorded mods.",
      inputSchema: z.object({})
    },
    async () => {
      const profile = await readProfile(env);
      return {
        content: [{
          type: "text",
          text: JSON.stringify(makeEquipmentRecommendations(profile), null, 2)
        }]
      };
    }
  );

  server.registerTool(
    "get_progression_plan",
    {
      description:
        "Suggest progression checks based on saved Mastery Rank, completed quests, and goals. Does not assume unrecorded Star Chart unlocks.",
      inputSchema: z.object({})
    },
    async () => {
      const profile = await readProfile(env);
      return {
        content: [{
          type: "text",
          text: JSON.stringify(makeProgressionPlan(profile), null, 2)
        }]
      };
    }
  );

  server.registerTool(
    "get_prime_farming_plan",
    {
      description:
        "Organize Prime farming using saved Prime goals and relic inventory. Does not invent relic reward tables or market prices.",
      inputSchema: z.object({})
    },
    async () => {
      const profile = await readProfile(env);
      return {
        content: [{
          type: "text",
          text: JSON.stringify(makePrimeFarmingPlan(profile), null, 2)
        }]
      };
    }
  );

  server.registerTool(
    "get_platinum_farming_plan",
    {
      description:
        "Suggest a conservative Platinum farming workflow based on saved relics and Platinum goal. Does not claim live market prices.",
      inputSchema: z.object({})
    },
    async () => {
      const profile = await readProfile(env);
      return {
        content: [{
          type: "text",
          text: JSON.stringify(makePlatinumFarmingPlan(profile), null, 2)
        }]
      };
    }
  );

  // ==========================================
  // LIVE WARFRAME ACTIVITIES
  // ==========================================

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


    // Authenticated dashboard intelligence endpoint.
    // The MCP API key stays server-side; the dashboard uses its existing password.
    if (url.pathname === "/api/intelligence" && request.method === "POST") {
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
        const body = await request.json() as { tool?: string };
        const profile = await readProfile(env);
        let result: unknown;

        switch (body.tool) {
          case "analyze_account":
            result = summarizeInventory(profile);
            break;
          case "get_equipment_recommendations":
            result = makeEquipmentRecommendations(profile);
            break;
          case "get_progression_plan":
            result = makeProgressionPlan(profile);
            break;
          case "get_prime_farming_plan":
            result = makePrimeFarmingPlan(profile);
            break;
          case "get_platinum_farming_plan":
            result = makePlatinumFarmingPlan(profile);
            break;
          default:
            return Response.json(
              { error: "Unknown intelligence tool." },
              { status: 400, headers: { "Cache-Control": "no-store" } }
            );
        }

        return Response.json(result, {
          status: 200,
          headers: { "Cache-Control": "no-store" }
        });
      } catch {
        return Response.json(
          { error: "Intelligence request failed. Check that a profile is saved." },
          { status: 500, headers: { "Cache-Control": "no-store" } }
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
