import { Bot, Context, InlineKeyboard, webhookCallback } from "grammy";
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

// ---- SESSIONS: the bot's short-term memory for multi-step flows ----
type Draft = {
  company?: string;
  role_title?: string;
  job_url?: string;
  description?: string;
};
type Session = {
  chat_id: number;
  step: string;
  draft: Draft;
  card_message_id: number | null;
  updated_at: string;
};

const SESSION_TTL_MIN = 30; // forget a half-finished /new after 30 minutes

async function getSession(chatId: number): Promise<Session | null> {
  const { data, error } = await db
    .from("bot_sessions").select("*").eq("chat_id", chatId).maybeSingle();
  if (error) throw error;
  if (!data) return null;

  const ageMin = (Date.now() - new Date(data.updated_at).getTime()) / 60000;
  if (ageMin > SESSION_TTL_MIN) { // stale → treat as if there's none
    await clearSession(chatId);
    return null;
  }
  return data as Session;
}

async function saveSession(
  chatId: number,
  step: string,
  draft: Draft,
  cardId: number | null,
) {
  const { error } = await db.from("bot_sessions").upsert({
    chat_id: chatId,
    step,
    draft,
    card_message_id: cardId,
    updated_at: new Date().toISOString(),
  });
  if (error) throw error;
}

async function clearSession(chatId: number) {
  const { error } = await db.from("bot_sessions").delete().eq(
    "chat_id",
    chatId,
  );
  if (error) throw error;
}

// ---- THE CARD ----
// The state machine as data: each typing step = which field, what's next, what to ask
const STEPS: Record<
  string,
  { field: keyof Draft; next: string; prompt: string }
> = {
  await_company: {
    field: "company",
    next: "await_role",
    prompt: "✏️ Type the company name",
  },
  await_role: {
    field: "role_title",
    next: "review",
    prompt: "✏️ Type the role title",
  },
  await_link: {
    field: "job_url",
    next: "review",
    prompt: "✏️ Paste the job link",
  },
  await_jd: {
    field: "description",
    next: "review",
    prompt: "✏️ Paste the job description",
  },
};
const REVIEW_PROMPT =
  "✅ Required fields done. Add optional details below.\n(Save comes in 4d.)";

function renderCard(draft: Draft, step: string): string {
  const show = (v?: string) => v ?? "—";
  const jd = draft.description
    ? `✓ added (${draft.description.length} chars)`
    : "—";
  return [
    "📝 New application",
    "",
    `Company: ${show(draft.company)}`,
    `Role: ${show(draft.role_title)}`,
    `Link: ${show(draft.job_url)}`,
    `JD: ${jd}`,
    "",
    STEPS[step]?.prompt ?? REVIEW_PROMPT,
  ].join("\n");
}

function cardKeyboard(step: string): InlineKeyboard {
  const kb = new InlineKeyboard();
  if (step === "review") {
    kb.text("+ Link", "goto:await_link").text("+ JD", "goto:await_jd").row();
  }
  return kb.text("❌ Cancel", "cancel"); // Cancel is always available
}

// Redraw the card: new text + new buttons, no link preview clutter
async function redraw(
  ctx: Context,
  cardId: number,
  draft: Draft,
  step: string,
) {
  await ctx.api.editMessageText(ctx.chat!.id, cardId, renderCard(draft, step), {
    reply_markup: cardKeyboard(step),
    link_preview_options: { is_disabled: true },
  });
}

// ---- COMMAND LIST: one source for /help AND Telegram's "/" menu ----
const COMMANDS = [
  { command: "start", description: "Welcome + what this bot does" },
  { command: "help", description: "List all commands" },
  { command: "count", description: "How many applications you've logged" },
  { command: "new", description: "Log a new application" },
  { command: "cancel", description: "Cancel what you're doing" },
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

bot.command("new", async (ctx) => {
  await ctx.deleteMessage().catch(() => {});
  const old = await getSession(ctx.chat.id);
  if (old?.card_message_id) {
    await ctx.api.deleteMessage(ctx.chat.id, old.card_message_id).catch(
      () => {},
    );
  }
  const card = await ctx.reply(renderCard({}, "await_company"), {
    reply_markup: cardKeyboard("await_company"),
  });
  await saveSession(ctx.chat.id, "await_company", {}, card.message_id);
});

// Shared by /cancel and the ❌ button
async function cancelFlow(ctx: Context) {
  const chatId = ctx.chat!.id;
  const s = await getSession(chatId);
  await clearSession(chatId);
  if (s?.card_message_id) {
    await ctx.api
      .editMessageText(
        chatId,
        s.card_message_id,
        "❌ Cancelled. Nothing was saved.",
      )
      .catch(() => {});
  }
}

bot.command("cancel", async (ctx) => {
  await ctx.deleteMessage().catch(() => {});
  await cancelFlow(ctx);
});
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

// ---- BUTTONS (callback queries) ----
// "+ Link" / "+ JD" → switch to that typing step
bot.callbackQuery(/^goto:(\w+)$/, async (ctx) => {
  await ctx.answerCallbackQuery(); // stop the button's spinner
  const target = ctx.match[1];
  const session = await getSession(ctx.chat!.id);
  if (!session?.card_message_id || !STEPS[target]) return; // old card or unknown step

  await saveSession(
    ctx.chat!.id,
    target,
    session.draft,
    session.card_message_id,
  );
  await redraw(ctx, session.card_message_id, session.draft, target);
});

// "❌ Cancel"
bot.callbackQuery("cancel", async (ctx) => {
  await ctx.answerCallbackQuery();
  await cancelFlow(ctx);
});

// ---- /new FLOW: typed answers, routed by the STEPS table ----
bot.on("message:text", async (ctx, next) => {
  const text = ctx.message.text.trim();
  if (text.startsWith("/")) return next();

  const session = await getSession(ctx.chat.id);
  const step = session ? STEPS[session.step] : undefined;
  if (!session?.card_message_id || !step) return next(); // not waiting for typing

  session.draft[step.field] = text;

  await ctx.deleteMessage().catch(() => {});
  await saveSession(
    ctx.chat.id,
    step.next,
    session.draft,
    session.card_message_id,
  );
  await redraw(ctx, session.card_message_id, session.draft, step.next);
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
