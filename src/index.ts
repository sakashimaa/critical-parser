import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { load } from "cheerio";

type Config = {
  botToken?: string;
  botTokenEnv?: string;
  chatId?: string | number;
  chatIdEnv?: string;
  channels: string[];
  keywords: string[];
  caseSensitive?: boolean;
  processExistingOnFirstRun?: boolean;
  maxPostsPerChannel?: number;
  requestTimeoutMs?: number;
  sendSilent?: boolean;
  disableWebPagePreview?: boolean;
  stateFile?: string;
  lockFile?: string;
  lockStaleMs?: number;
};

type RuntimeConfig = Required<
  Pick<
    Config,
    | "channels"
    | "keywords"
    | "caseSensitive"
    | "processExistingOnFirstRun"
    | "maxPostsPerChannel"
    | "requestTimeoutMs"
    | "sendSilent"
    | "disableWebPagePreview"
  >
> & {
  botToken: string;
  chatId: string | number;
  stateFile: string;
  lockFile: string;
  lockStaleMs: number;
};

type ChannelState = {
  lastSeenPostId: number;
};

type State = {
  channels: Record<string, ChannelState>;
};

type TelegramPost = {
  channel: string;
  id: number;
  url: string;
  text: string;
  dateTime?: string;
};

type ChannelResult = {
  channel: string;
  fetched: number;
  newPosts: number;
  sent: number;
};

const DEFAULT_STATE_FILE = ".state/news-parser-state.json";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_POSTS_PER_CHANNEL = 30;
const DEFAULT_LOCK_STALE_MS = 10 * 60 * 1000;

async function main() {
  const configPath = path.resolve(process.argv[2] ?? process.env.CONFIG_PATH ?? "config.json");
  const config = loadConfig(configPath);
  const lock = acquireLock(config.lockFile, config.lockStaleMs);

  try {
    const state = loadState(config.stateFile);
    const errors: string[] = [];
    const results: ChannelResult[] = [];

    console.log(
      `Loaded ${config.channels.length} channels and ${config.keywords.length} keywords from ${configPath}`,
    );

    for (const rawChannel of config.channels) {
      const channel = normalizeChannelName(rawChannel);

      if (!channel) {
        errors.push(`Invalid channel value: ${rawChannel}`);
        continue;
      }

      try {
        const result = await processChannel(channel, config, state);
        results.push(result);
        console.log(
          `[${channel}] fetched=${result.fetched} new=${result.newPosts} sent=${result.sent}`,
        );
      } catch (error) {
        errors.push(`[${channel}] ${errorToMessage(error)}`);
      }
    }

    saveState(config.stateFile, state);

    const totalSent = results.reduce((sum, result) => sum + result.sent, 0);
    console.log(`Done. Sent ${totalSent} message(s). State saved to ${config.stateFile}`);

    if (errors.length > 0) {
      for (const error of errors) {
        console.error(error);
      }
      process.exitCode = 1;
    }
  } finally {
    lock.release();
  }
}

function loadConfig(configPath: string): RuntimeConfig {
  if (!existsSync(configPath)) {
    throw new Error(`Config file not found: ${configPath}`);
  }

  const rawConfig = JSON.parse(readFileSync(configPath, "utf8")) as Config;
  const baseDir = path.dirname(configPath);
  const botTokenEnv = rawConfig.botTokenEnv ?? "TELEGRAM_BOT_TOKEN";
  const chatIdEnv = rawConfig.chatIdEnv ?? "TELEGRAM_CHAT_ID";
  const botToken = rawConfig.botToken ?? process.env[botTokenEnv];
  const chatId = rawConfig.chatId ?? process.env[chatIdEnv];

  if (!botToken) {
    throw new Error(`Bot token is missing. Set botToken or env ${botTokenEnv}`);
  }

  if (!chatId) {
    throw new Error(`Chat id is missing. Set chatId or env ${chatIdEnv}`);
  }

  if (!Array.isArray(rawConfig.channels) || rawConfig.channels.length === 0) {
    throw new Error("Config field channels must be a non-empty array");
  }

  if (!Array.isArray(rawConfig.keywords) || rawConfig.keywords.length === 0) {
    throw new Error("Config field keywords must be a non-empty array");
  }

  const keywords = rawConfig.keywords.map((keyword) => keyword.trim()).filter(Boolean);

  if (keywords.length === 0) {
    throw new Error("Config field keywords must contain at least one non-empty keyword");
  }

  const stateFile = resolveFromBase(baseDir, rawConfig.stateFile ?? DEFAULT_STATE_FILE);

  return {
    botToken,
    chatId,
    channels: rawConfig.channels,
    keywords,
    caseSensitive: rawConfig.caseSensitive ?? false,
    processExistingOnFirstRun: rawConfig.processExistingOnFirstRun ?? true,
    maxPostsPerChannel: rawConfig.maxPostsPerChannel ?? DEFAULT_MAX_POSTS_PER_CHANNEL,
    requestTimeoutMs: rawConfig.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    sendSilent: rawConfig.sendSilent ?? false,
    disableWebPagePreview: rawConfig.disableWebPagePreview ?? true,
    stateFile,
    lockFile: rawConfig.lockFile ? resolveFromBase(baseDir, rawConfig.lockFile) : `${stateFile}.lock`,
    lockStaleMs: rawConfig.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
  };
}

function loadState(stateFile: string): State {
  if (!existsSync(stateFile)) {
    return { channels: {} };
  }

  const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as Partial<State>;

  return {
    channels: parsed.channels ?? {},
  };
}

function saveState(stateFile: string, state: State) {
  mkdirSync(path.dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
}

function acquireLock(lockFile: string, staleMs: number): { release: () => void } {
  mkdirSync(path.dirname(lockFile), { recursive: true });

  if (existsSync(lockFile)) {
    const ageMs = Date.now() - statSync(lockFile).mtimeMs;

    if (ageMs > staleMs) {
      unlinkSync(lockFile);
    } else {
      throw new Error(`Lock file exists: ${lockFile}. Another parser run is probably active.`);
    }
  }

  const fd = openSync(lockFile, "wx");

  try {
    writeFileSync(fd, `pid=${process.pid}\nstartedAt=${new Date().toISOString()}\n`);
  } catch (error) {
    closeSync(fd);
    unlinkSync(lockFile);
    throw error;
  }

  let released = false;

  return {
    release: () => {
      if (released) {
        return;
      }

      released = true;
      closeSync(fd);

      try {
        unlinkSync(lockFile);
      } catch (error) {
        console.error(`Failed to remove lock file ${lockFile}: ${errorToMessage(error)}`);
      }
    },
  };
}

async function processChannel(
  channel: string,
  config: RuntimeConfig,
  state: State,
): Promise<ChannelResult> {
  const posts = await fetchChannelPosts(channel, config.requestTimeoutMs);
  const limitedPosts = posts.slice(-config.maxPostsPerChannel);
  const channelState = state.channels[channel] ?? { lastSeenPostId: 0 };
  const currentMaxPostId = getMaxPostId(limitedPosts);

  if (channelState.lastSeenPostId === 0 && !config.processExistingOnFirstRun) {
    channelState.lastSeenPostId = currentMaxPostId;
    state.channels[channel] = channelState;

    return {
      channel,
      fetched: limitedPosts.length,
      newPosts: 0,
      sent: 0,
    };
  }

  let sent = 0;
  let newPosts = 0;

  for (const post of limitedPosts) {
    if (post.id <= channelState.lastSeenPostId) {
      continue;
    }

    newPosts += 1;

    const matchedKeywords = findMatchedKeywords(post.text, config.keywords, config.caseSensitive);

    if (matchedKeywords.length > 0) {
      await sendTelegramMessage(config, post, matchedKeywords);
      sent += 1;
    }

    channelState.lastSeenPostId = post.id;
  }

  state.channels[channel] = channelState;

  return {
    channel,
    fetched: limitedPosts.length,
    newPosts,
    sent,
  };
}

async function fetchChannelPosts(channel: string, timeoutMs: number): Promise<TelegramPost[]> {
  const url = `https://t.me/s/${encodeURIComponent(channel)}`;
  const response = await fetchWithTimeout(
    url,
    {
      headers: {
        "user-agent":
          "Mozilla/5.0 (compatible; critical-parser/1.0; +https://t.me/s)",
      },
    },
    timeoutMs,
  );

  if (!response.ok) {
    throw new Error(`Telegram preview request failed: ${response.status} ${response.statusText}`);
  }

  const html = await response.text();
  return parseTelegramPreview(html, channel);
}

function parseTelegramPreview(html: string, channel: string): TelegramPost[] {
  const $ = load(html);
  const posts: TelegramPost[] = [];

  $(".tgme_widget_message").each((_, element) => {
    const dataPost = $(element).attr("data-post");

    if (!dataPost) {
      return;
    }

    const [, postIdRaw] = dataPost.split("/");
    const postId = Number(postIdRaw);

    if (!Number.isInteger(postId)) {
      return;
    }

    const messageTextElement = $(element).find(".tgme_widget_message_text").first();
    const messageText = htmlToText(messageTextElement.html() ?? "");
    const previewText = $(element)
      .find(
        ".tgme_widget_message_link_preview_title, .tgme_widget_message_link_preview_description",
      )
      .map((_, previewElement) => $(previewElement).text().trim())
      .get()
      .filter(Boolean)
      .join("\n");
    const text = [messageText, previewText].filter(Boolean).join("\n\n").trim();
    const dateTime = $(element).find("time").first().attr("datetime");

    posts.push({
      channel,
      id: postId,
      url: `https://t.me/${channel}/${postId}`,
      text,
      dateTime,
    });
  });

  return posts.sort((left, right) => left.id - right.id);
}

function htmlToText(html: string): string {
  const withLineBreaks = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<\/div>/gi, "\n");
  const $ = load(`<div>${withLineBreaks}</div>`);

  return $("div")
    .text()
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function findMatchedKeywords(text: string, keywords: string[], caseSensitive: boolean): string[] {
  const haystack = caseSensitive ? text : text.toLocaleLowerCase();

  return keywords.filter((keyword) => {
    const needle = caseSensitive ? keyword : keyword.toLocaleLowerCase();
    return haystack.includes(needle);
  });
}

async function sendTelegramMessage(
  config: RuntimeConfig,
  post: TelegramPost,
  matchedKeywords: string[],
) {
  const response = await fetchWithTimeout(
    `https://api.telegram.org/bot${config.botToken}/sendMessage`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        chat_id: config.chatId,
        text: buildTelegramMessage(post, matchedKeywords),
        disable_notification: config.sendSilent,
        disable_web_page_preview: config.disableWebPagePreview,
      }),
    },
    config.requestTimeoutMs,
  );

  if (!response.ok) {
    const responseBody = await response.text();
    throw new Error(
      `sendMessage failed for ${post.url}: ${response.status} ${response.statusText} ${responseBody}`,
    );
  }
}

function buildTelegramMessage(post: TelegramPost, matchedKeywords: string[]): string {
  const lines = [
    `Keywords: ${matchedKeywords.join(", ")}`,
    `Channel: @${post.channel}`,
    `Post: ${post.url}`,
  ];

  if (post.dateTime) {
    lines.push(`Date: ${post.dateTime}`);
  }

  if (post.text) {
    lines.push("", trimForTelegram(post.text));
  }

  return lines.join("\n");
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

function normalizeChannelName(channel: string): string {
  return channel
    .trim()
    .replace(/^https?:\/\/t\.me\/s\//i, "")
    .replace(/^https?:\/\/t\.me\//i, "")
    .replace(/^@/, "")
    .split(/[/?#]/)[0]
    .trim();
}

function getMaxPostId(posts: TelegramPost[]): number {
  return posts.reduce((max, post) => Math.max(max, post.id), 0);
}

function trimForTelegram(text: string): string {
  const maxLength = 3500;

  if (text.length <= maxLength) {
    return text;
  }

  return `${text.slice(0, maxLength - 3)}...`;
}

function resolveFromBase(baseDir: string, filePath: string): string {
  return path.isAbsolute(filePath) ? filePath : path.resolve(baseDir, filePath);
}

function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

main().catch((error) => {
  console.error(errorToMessage(error));
  process.exitCode = 1;
});
