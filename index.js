const { Client, GatewayIntentBits, Partials, EmbedBuilder } = require("discord.js");
const fs = require("fs");
const path = require("path");
require("dotenv").config();

const TOKEN = process.env.DISCORD_TOKEN;

// 🔔 Globale Channel-IDs
const ADULT_NEWS_CHANNEL_ID = "1440372958861201478";      // Adult-News Sammelkanal
const SOCIAL_DROP_CHANNEL_ID = "1440371846347358309";     // Social-Media-Drop Liveticker

// 📘 Model-Konfiguration
const models = require("./models.js");

// ------------------------------------------------------------
// CACHE für MDH & Social (letzte IDs etc.)
// ------------------------------------------------------------
const cacheFile = path.join(__dirname, "cache.json");
let cache = {
  mdh: {},    // mdhId -> lastVideoId
  social: {}  // name -> letzte Social-Post-Zeit (später ausbaubar)
};

if (fs.existsSync(cacheFile)) {
  try {
    cache = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  } catch (e) {
    console.error("Konnte cache.json nicht lesen, starte neu:", e.message);
    cache = { mdh: {}, social: {} };
  }
}

function saveCache() {
  fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2), "utf8");
}

// ------------------------------------------------------------
// DISCORD CLIENT
// ------------------------------------------------------------
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages
  ],
  partials: [Partials.Channel, Partials.Message]
});

// ------------------------------------------------------------
// MDH – API CRAWLER (neue Videos)
// ------------------------------------------------------------

// Helper: nächsten Poll in Minuten berechnen (10–15 Min)
function nextMdhDelayMs() {
  const min = 10;
  const max = 15;
  const minutes = min + Math.random() * (max - min);
  return Math.round(minutes * 60 * 1000);
}

// Holt das neuste Video aus der MDH-API (sehr defensiv geschrieben)
async function fetchLatestMdhVideo(model) {
  try {
    const res = await fetch(model.apiVideo, {
      method: "GET",
      headers: {
        "Accept": "application/json"
      },
      // Timeout durch AbortController o.ä. könnte man später ergänzen
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const data = await res.json();

    // Sehr generisch: versuche verschiedene Strukturen
    let video = null;

    if (Array.isArray(data) && data.length > 0) {
      video = data[0];
    } else if (Array.isArray(data.videos) && data.videos.length > 0) {
      video = data.videos[0];
    } else if (Array.isArray(data.data) && data.data.length > 0) {
      video = data.data[0];
    }

    if (!video) {
      console.log(`⚠️ Keine Video-Daten für ${model.name} erhalten.`);
      return null;
    }

    // Versuche eine ID & Thumb zu bauen
    const id = String(
      video.id ||
      video.videoId ||
      video.video_id ||
      video.slug ||
      video.title ||
      video.url ||
      "unknown"
    );

    const thumb =
      video.thumb ||
      video.thumbnail ||
      video.poster ||
      (Array.isArray(video.images) ? video.images[0] : null) ||
      null;

    const title =
      video.title ||
      video.name ||
      `${model.name} – neues Video`;

    const link =
      video.url ||
      video.link ||
      model.mdhProfile ||
      model.apiVideo;

    return { id, thumb, title, link };
  } catch (err) {
    console.error(`Fehler beim MDH-API-Abruf für ${model.name}: ${err.message}`);
    return null;
  }
}

// Postet ein neues MDH-Video in Model-News + Adult-News
async function postMdhUpdate(guild, model, video) {
  const modelNews = guild.channels.cache.get(model.newsChannelId);
  const adultNews = guild.channels.cache.get(ADULT_NEWS_CHANNEL_ID);

  const descLines = [];
  descLines.push(`💜 Neues Video von **${model.name}** auf MDH!`);
  descLines.push("");
  descLines.push(`🎬 **Titel:** ${video.title}`);
  descLines.push(`🔗 [Direkt zum Video](${video.link})`);
  descLines.push("");
  descLines.push(`👉 MDH-Profil: ${model.mdhProfile}`);
  descLines.push(`👉 PPSHQ-News: <#${model.newsChannelId}>`);

  const embed = new EmbedBuilder()
    .setTitle(`🔥 MDH-Update – ${model.name}`)
    .setDescription(descLines.join("\n"))
    .setColor(0xff66cc)
    .setTimestamp(new Date());

  if (video.thumb) {
    embed.setImage(video.thumb);
  }

  if (modelNews) {
    await modelNews.send({ embeds: [embed] });
  }

  if (adultNews) {
    await adultNews.send({ embeds: [embed] });
  }

  console.log(`📣 MDH-Update gepostet für ${model.name} (Video-ID: ${video.id})`);
}

// Poll-Loop für ein Model
async function pollMdhForModel(guild, model) {
  const mdhKey = model.mdhId;

  const delay = nextMdhDelayMs();
  console.log(
    `⏱ Nächster MDH-Check für ${model.name} in ${Math.round(delay / 60000)} Minuten`
  );

  setTimeout(async () => {
    const video = await fetchLatestMdhVideo(model);
    if (video) {
      const lastId = cache.mdh[mdhKey];
      if (!lastId || lastId !== video.id) {
        // neues Video entdeckt
        cache.mdh[mdhKey] = video.id;
        saveCache();
        await postMdhUpdate(guild, model, video);
      }
    }

    // Rekursiv weiterlaufen
    pollMdhForModel(guild, model);
  }, delay);
}

// Startet alle MDH-Poller (mit kurzem zufälligen Offset)
function startMdhPolling(guild) {
  models.forEach((model, index) => {
    const initialDelay = 10_000 + Math.floor(Math.random() * 10_000) + index * 2000;
    console.log(
      `⏱ Starte MDH-Polling für ${model.name} in ${Math.round(initialDelay / 1000)} Sekunden`
    );

    setTimeout(() => {
      pollMdhForModel(guild, model);
    }, initialDelay);
  });

  console.log("🚀 MDH-Update-System läuft (Adult-News + Model-News).");
}

// ------------------------------------------------------------
// SOCIAL-MEDIA SHOUTOUT SYSTEM
// ------------------------------------------------------------

// Wir machen erstmal: regelmäßige Shoutouts zu den Profilen
// (kein Scraping einzelner Posts, damit es stabil & ToS-freundlich bleibt)

// Delay 2–6 Stunden
function nextSocialDelayMs() {
  const hours = 2 + Math.random() * 4; // 2–6h
  return Math.round(hours * 60 * 60 * 1000);
}

async function sendSocialShout(guild, model) {
  const channel = guild.channels.cache.get(SOCIAL_DROP_CHANNEL_ID);
  if (!channel) {
    console.warn("⚠️ Social-Drop-Channel nicht gefunden.");
    return;
  }

  let desc = `💜 **Social Drop für ${model.name}!**\n\n`;

  const links = [];

  if (model.instagram) links.push(`📸 **Instagram:** ${model.instagram}`);
  if (model.tiktok) links.push(`🎵 **TikTok:** ${model.tiktok}`);
  if (model.x) links.push(`🐦 **X (Twitter):** ${model.x}`);

  if (links.length === 0) {
    desc += "Keine Social-Profile hinterlegt – kommt später. 💭\n";
  } else {
    desc += links.join("\n") + "\n";
  }

  if (model.newsChannelId) {
    desc += `\n📣 Alle Updates im PPSHQ-News-Kanal: <#${model.newsChannelId}>`;
  }
  if (model.mdhProfile) {
    desc += `\n🔞 MDH-Profil: ${model.mdhProfile}`;
  }

  const embed = new EmbedBuilder()
    .setTitle(`📲 Social-Media Drop – ${model.name}`)
    .setDescription(desc)
    .setColor(0x00bcd4)
    .setTimestamp(new Date());

  await channel.send({ embeds: [embed] });

  // einfache Zeitmarke, falls wir später "nicht öfter als X pro Tag" wollen
  cache.social[model.name] = new Date().toISOString();
  saveCache();

  console.log(`📲 Social-Shoutout gesendet für ${model.name}.`);
}

// Loop pro Model mit Vertrag
function socialLoop(guild, model) {
  const delay = nextSocialDelayMs();
  console.log(
    `📲 Nächster Social-Media-Shout für ${model.name} in ${Math.round(
      delay / 60000
    )} Minuten`
  );

  setTimeout(async () => {
    await sendSocialShout(guild, model);
    socialLoop(guild, model);
  }, delay);
}

function startSocialSystem(guild) {
  const contracted = models.filter((m) => m.contract);

  if (contracted.length === 0) {
    console.log("ℹ️ Keine Models mit Vertrag für Social-Media-System markiert.");
    return;
  }

  contracted.forEach((model, index) => {
    const initialDelay = 5 * 60 * 1000 + index * 60 * 1000; // ab ca. 5 Min
    console.log(
      `📲 Starte Social-Media-Shoutouts für ${model.name} in ${Math.round(
        initialDelay / 60000
      )} Minuten`
    );

    setTimeout(async () => {
      await sendSocialShout(guild, model);
      socialLoop(guild, model);
    }, initialDelay);
  });

  console.log("🚀 Social-Media-Drop-System läuft (Profil-Shoutouts).");
}

// ------------------------------------------------------------
// STARTUP
// ------------------------------------------------------------
client.once("ready", () => {
  console.log(`💜 Beverly Updates ist online als ${client.user.tag}`);

  for (const [guildId, guild] of client.guilds.cache) {
    console.log(`🟣 Aktiv in Guild: ${guild.name}`);

    // MDH Poller starten
    startMdhPolling(guild);

    // Social-Media Shoutouts nur für Contract-Models
    startSocialSystem(guild);
  }
});

client.login(TOKEN);