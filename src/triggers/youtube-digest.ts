import { schedules, logger } from "@trigger.dev/sdk";
import Anthropic from "@anthropic-ai/sdk";
import axios from "axios";
import * as fs from "fs";
import * as path from "path";

// ─── Types ────────────────────────────────────────────────────────────────────

interface YouTubeVideo {
  id: string;
  title: string;
  publishedAt: string;
  videoUrl: string;
}

interface LastProcessed {
  videoId: string;
  title: string;
  processedAt: string;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const CHANNEL_ID = "UC0C-17n9iuUQPylguM1d-lQ";
const LAST_PROCESSED_FILE = path.join(process.cwd(), "last_processed.json");
const CLICKUP_SPACE_ID = "90171052124";
const CLICKUP_LIST_ID = "901712181843";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function readLastProcessed(): LastProcessed | null {
  try {
    if (!fs.existsSync(LAST_PROCESSED_FILE)) return null;
    const raw = fs.readFileSync(LAST_PROCESSED_FILE, "utf-8");
    return JSON.parse(raw) as LastProcessed;
  } catch {
    return null;
  }
}

function writeLastProcessed(data: LastProcessed): void {
  fs.writeFileSync(LAST_PROCESSED_FILE, JSON.stringify(data, null, 2), "utf-8");
}

interface YouTubeSearchResponse {
  items: Array<{
    id: { videoId: string };
    snippet: { title: string; publishedAt: string };
  }>;
}

async function fetchLatestVideo(): Promise<YouTubeVideo | null> {
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) throw new Error("YOUTUBE_API_KEY environment variable is not set");

  const response = await axios.get<YouTubeSearchResponse>(
    "https://www.googleapis.com/youtube/v3/search",
    {
      params: {
        key: apiKey,
        channelId: CHANNEL_ID,
        part: "snippet",
        order: "date",
        maxResults: 1,
        type: "video",
      },
      timeout: 15_000,
    }
  );

  const item = response.data.items[0];
  if (!item) return null;

  return {
    id: item.id.videoId,
    title: item.snippet.title,
    publishedAt: item.snippet.publishedAt,
    videoUrl: `https://www.youtube.com/watch?v=${item.id.videoId}`,
  };
}

interface VideoContent {
  text: string;
  source: "transcript" | "description";
}

interface YouTubeVideoResponse {
  items: Array<{ snippet: { description: string } }>;
}

async function fetchTranscript(videoId: string): Promise<VideoContent> {
  // Primary: youtubetranscript.com
  try {
    const response = await fetch(`https://youtubetranscript.com/?server_vid2=${videoId}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const xml = await response.text();
    const matches = [...xml.matchAll(/<text[^>]*>([^<]*)<\/text>/g)];
    if (matches.length === 0) throw new Error("No transcript segments in response");

    const text = matches
      .map((m) =>
        m[1]
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .trim()
      )
      .filter(Boolean)
      .join(" ");

    return { text, source: "transcript" };
  } catch (err) {
    logger.warn("Transcript fetch failed, falling back to video description", {
      videoId,
      error: String(err),
    });
  }

  // Fallback: YouTube Data API v3 video description
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) throw new Error("YOUTUBE_API_KEY environment variable is not set");

  const response = await axios.get<YouTubeVideoResponse>(
    "https://www.googleapis.com/youtube/v3/videos",
    {
      params: { key: apiKey, id: videoId, part: "snippet" },
      timeout: 15_000,
    }
  );

  const description = response.data.items[0]?.snippet?.description ?? "";
  if (!description) throw new Error(`No description available for video ${videoId}`);

  return { text: description, source: "description" };
}

async function analyzeWithClaude(content: VideoContent, videoTitle: string): Promise<string> {
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  const sourceLabel = content.source === "transcript" ? "Transcripción" : "Descripción del video";

  const message = await client.messages.create({
    model: "claude-haiku-4-5-20251001",
    max_tokens: 2048,
    messages: [
      {
        role: "user",
        content: `Título del video: "${videoTitle}"\n\nFuente del texto: ${sourceLabel}\n\n${sourceLabel}:\n${content.text}\n\nAnaliza este video de AI news y crea un resumen estructurado con: (1) Puntos clave del video - top 5 ideas, (2) Herramientas de IA mencionadas con descripción breve. Responde en español.`,
      },
    ],
  });

  const block = message.content[0];
  if (block.type !== "text") throw new Error("Unexpected response type from Claude");
  return block.text;
}

async function createClickUpDoc(title: string, content: string): Promise<string> {
  const apiKey = process.env.CLICKUP_API_KEY;
  if (!apiKey) throw new Error("CLICKUP_API_KEY environment variable is not set");

  // Create a task (ClickUp's basic unit) with the summary as the description
  const response = await axios.post<{ id: string; url: string }>(
    `https://api.clickup.com/api/v2/list/${CLICKUP_LIST_ID}/task`,
    {
      name: title,
      description: content,
      status: "to do",
      tags: ["ai-news", "youtube-digest"],
    },
    {
      headers: {
        Authorization: apiKey,
        "Content-Type": "application/json",
      },
      timeout: 15_000,
    }
  );

  return response.data.url;
}

// ─── Scheduled Task ───────────────────────────────────────────────────────────

export const youtubeDigest = schedules.task({
  id: "youtube-ai-digest",
  // Every 12 hours
  cron: "0 */12 * * *",
  retry: {
    maxAttempts: 3,
    factor: 2,
    minTimeoutInMs: 5_000,
    maxTimeoutInMs: 30_000,
  },
  run: async (payload) => {
    logger.info("Starting YouTube AI digest run", { scheduledAt: payload.timestamp });

    // 1. Fetch latest video via YouTube Data API v3
    logger.info("Fetching latest video via YouTube Data API", { channelId: CHANNEL_ID });
    const video = await fetchLatestVideo();

    if (!video) {
      logger.warn("No videos found on channel");
      return { skipped: true, reason: "No video found on channel" };
    }

    logger.info("Latest video found", { id: video.id, title: video.title });

    // 2. Check if already processed
    const lastProcessed = readLastProcessed();
    if (lastProcessed?.videoId === video.id) {
      logger.info("Video already processed, skipping", { videoId: video.id, processedAt: lastProcessed.processedAt });
      return { skipped: true, reason: "Video already processed", videoId: video.id };
    }

    // 3. Fetch transcript (falls back to description if transcript unavailable)
    logger.info("Fetching video content", { videoId: video.id });
    const content = await fetchTranscript(video.id);
    logger.info("Video content fetched", { source: content.source, chars: content.text.length });

    // Truncate to avoid huge prompts (Claude haiku context limit)
    const truncatedContent: VideoContent = {
      source: content.source,
      text: content.text.length > 12_000 ? content.text.slice(0, 12_000) + "..." : content.text,
    };

    // 4. Analyze with Claude
    logger.info("Sending content to Claude claude-haiku-4-5 for analysis", { source: content.source });
    const summary = await analyzeWithClaude(truncatedContent, video.title);
    logger.info("Claude analysis complete", { summaryChars: summary.length });

    // 5. Create ClickUp task
    const publishDate = new Date(video.publishedAt).toLocaleDateString("es-ES", {
      year: "numeric",
      month: "long",
      day: "numeric",
    });
    const docTitle = `AI News: ${video.title} — ${publishDate}`;
    const fullContent = `${summary}\n\n---\n🎬 Video original: ${video.videoUrl}\n📅 Publicado: ${publishDate}\n🤖 Generado automáticamente por YouTube AI Digest`;

    logger.info("Creating ClickUp task", { title: docTitle, listId: CLICKUP_LIST_ID });
    const clickUpUrl = await createClickUpDoc(docTitle, fullContent);
    logger.info("ClickUp task created", { url: clickUpUrl });

    // 6. Persist last processed
    writeLastProcessed({
      videoId: video.id,
      title: video.title,
      processedAt: new Date().toISOString(),
    });
    logger.info("Saved last processed video", { videoId: video.id });

    return {
      skipped: false,
      videoId: video.id,
      videoTitle: video.title,
      clickUpUrl,
      summaryChars: summary.length,
    };
  },
});
