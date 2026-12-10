import { Bot, webhookCallback } from "grammy";
import { createClient } from "@supabase/supabase-js";

// Read the token from Supabase secrets, never from the code
const bot = new Bot(Deno.env.get("TELEGRAM_BOT_TOKEN")!);

const allowed = new Set(
  Deno.env.get("ALLOWED_TELEGRAM_IDS")?.split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => n > 0),
);

bot.use(async (ctx, next) => {
  if (ctx.from && allowed.has(ctx.from.id)) {
    await next(); // approved → continue to the commands
  } else if (ctx.from) {
    await ctx.reply(`This bot is private.\nYour ID: ${ctx.from.id}`);
  }
});
// ---- DATABASE: admin client (bypasses RLS — server-side only) ----
const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const adminKey = secretKeys.default ??
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const db = createClient(Deno.env.get("SUPABASE_URL")!, adminKey);

// ---- COMMAND LIST: one source for /help AND Telegram's "/" menu ----
const COMMANDS = [
  { command: "start", description: "Welcome + what this bot does" },
  { command: "help", description: "List all commands" },
  { command: "count", description: "How many applications you've logged" },
];

const helpText = () =>
  "Here's what I can do:\n\n" +
  COMMANDS.map((c) => `/${c.command} — ${c.description}`).join("\n");
// /start → reply and get tele id
bot.command(
  "start",
  (ctx) =>
    ctx.reply(
      `👋 Welcome to JAT, your job application tracker.\n\n${helpText()}`,
    ),
);

bot.command("help", (ctx) => ctx.reply(helpText()));

// Hidden: pushes COMMANDS to Telegram's "/" menu. Run once after changing the list.
bot.command("setup", async (ctx) => {
  await ctx.api.setMyCommands(COMMANDS);
  await ctx.reply("✅ Command menu updated.");
});
// /count → how many applications do I have?
bot.command("count", async (ctx) => {
  const { count, error } = await db
    .from("applications")
    .select("*", { count: "exact", head: true }) // count only, don't fetch rows
    .eq("telegram_user_id", ctx.from!.id); // ONLY the sender's rows

  if (error) {
    console.error(error);
    return ctx.reply("⚠️ Couldn't reach the database.");
  }
  await ctx.reply(`You have ${count} application(s).`);
});

// Anything not handled above
bot.on("message:text", (ctx) => ctx.reply("I didn't get that. Try /help"));

// Turns Telegram's request into something grammY understands,
// and rejects requests that don't carry our secret
const handleUpdate = webhookCallback(bot, "std/http", {
  secretToken: Deno.env.get("TELEGRAM_WEBHOOK_SECRET"),
});

Deno.serve(async (req) => {
  try {
    return await handleUpdate(req);
  } catch (err) {
    console.error(err);
    // Reply 200 anyway so Telegram doesn't resend.
    // (This is the "duplicate resends" pain point; we'll handle it properly later.)
    return new Response("ok");
  }
});
