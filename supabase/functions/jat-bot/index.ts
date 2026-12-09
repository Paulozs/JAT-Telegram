import { Bot, webhookCallback } from "grammy";

// Read the token from Supabase secrets, never from the code
const bot = new Bot(Deno.env.get("TELEGRAM_BOT_TOKEN")!);

// /start → reply
bot.command("start", (ctx) => ctx.reply("JAT is alive 👋"));

// Any other text → echo it back (just to prove it works)
bot.on("message:text", (ctx) => ctx.reply(`You said: ${ctx.message.text}`));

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
