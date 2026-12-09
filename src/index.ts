import store from "@primate/core/store";
import sqlite from "@primate/sqlite";
import IRC from "irc-framework";
import { networkInterfaces } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import p from "pema";
import RSSFeedEmitter from "rss-feed-emitter";
import { format } from "./announce.js";
import config, { type Feeds } from "./config.js";

const db = sqlite({ database: "./db.data" });

const Item = store({
  table: "item",
  db,
  schema: {
    id: store.key.primary(p.u32),
    link: p.string,
    feed: p.string,
    channel: p.string,
  },
});

await Item.create();

const bot = new IRC.Client();

// First non-internal IPv4 address of this host, or a loopback fallback.
function localAddress() {
  const addresses = Object.values(networkInterfaces()).flat();

  for (const address of addresses) {
    if (
      address !== undefined &&
      address.family === "IPv4" &&
      !address.internal
    ) {
      return address.address;
    }
  }

  return "127.0.0.1";
}

function ip2Hex(address: string) {
  return address
    .split(".")
    .map((octet: string) => {
      let hex = parseInt(octet, 10).toString(16);

      if (hex.length === 1) {
        hex = `0${hex}`;
      }

      return hex;
    })
    .join("");
}

type Author = {
  name: {
    "#": string;
  };
};

type FeedItem = {
  title: string;
  link: string;
  "rss:author"?: Author;
};

function getAuthors(item: FeedItem) {
  // Feed contents are not actually typed: `rss:author` may be absent, a single
  // author, or an array of them. Normalise to an array before formatting rather
  // than trusting the declared type.
  const author = item["rss:author"] as Author | Author[] | null | undefined;

  if (author === undefined || author === null) {
    return "";
  }

  const authors = (Array.isArray(author) ? author : [author]).map(
    (each) => each.name["#"],
  );

  if (authors.length === 0) {
    return "";
  }

  if (authors.length === 1) {
    return `by ${authors[0]}`;
  }

  const lastAuthor = authors.pop();
  return `by ${authors.join(", ")} and ${lastAuthor}`;
}

// Without a secret SASL cannot succeed, and sasl_disconnect_on_fail would turn
// that into a silent reconnect loop. Say so plainly instead.
const identify = process.env.IDENTIFY;

if (identify === undefined || identify === "") {
  console.error("IDENTIFY is not set - cannot authenticate, refusing to start");
  process.exit(1);
}

bot.connect({
  host: config.server,
  // TLS is required: SASL PLAIN sends the account password base64-encoded,
  // which is encoding, not encryption. irc-framework defaults to plaintext
  // 6667, so both have to be set explicitly.
  port: 6697,
  tls: true,
  rejectUnauthorized: true,
  nick: config.user.nick,
  gecos: config.user.name,
  username: (config.hexip /*upcast*/ as boolean)
    ? ip2Hex(localAddress())
    : config.user.nick,
  password: config.user.password,
  // Identify as part of connection registration rather than messaging NickServ
  // afterwards, so we are never joined to a channel while unidentified.
  account: { account: config.user.nick, password: identify },
  // Joining unidentified is the bug this replaces; fail loudly instead.
  sasl_disconnect_on_fail: true,
  auto_reconnect: true,
  auto_reconnect_wait: 4000,
  auto_reconnect_max_retries: 3,
  ping_interval: 30,
  ping_timeout: 120,
});

type Feed = keyof typeof config.feeds;

const match_channels = (feed: Feed) =>
  Object.entries(config.channels)
    .filter(([, feeds]) => feeds === "*" || (feeds as Feed[]).includes(feed))
    .map(([name]) => name);

// The feeder belongs to one IRC connection. `registered` fires again after
// every auto-reconnect, so without this each reconnect would start another set
// of pollers on top of the ones still running.
let feeder: RSSFeedEmitter | undefined;

// Bumped on every disconnect, so a `registered` handler that is still waiting
// to start the feeder can tell its connection has already gone.
let connection = 0;

const stop_feeder = () => {
  if (feeder === undefined) {
    return;
  }
  // destroy() only clears the poll intervals. A fetch already in flight still
  // emits when it lands, so drop the item listeners too (keeping a no-op error
  // listener, since an unhandled "error" event throws). It also leaves a
  // per-feed reset timer running for a full refresh period - 24h for nextjs -
  // which would keep the old emitter, and the process, alive.
  feeder.destroy();
  feeder.removeAllListeners();
  feeder.on("error", () => {});
  for (const { timeout } of Object.values(
    feeder.emittedUrlsPerEvent as Record<string, { timeout: NodeJS.Timeout }>,
  )) {
    clearTimeout(timeout);
  }
  feeder = undefined;
};

const init_feeder = async (current: number) => {
  // A feed with no stored items is new: record its existing backlog silently
  // instead of announcing it. This is decided once, up front, rather than per
  // item - the first poll emits every item at once, and a per-item check would
  // only stay silent as long as every check happened to finish before the
  // first insert.
  const seeded = new Map<string, boolean>();
  for (const feed of Object.keys(config.feeds)) {
    seeded.set(feed, (await Item.count({ where: { feed } })) > 0);
  }

  // Everything from here on is synchronous, so the connection cannot drop
  // between this check and the feeder being recorded.
  if (current !== connection) {
    return;
  }
  stop_feeder();
  const next = new RSSFeedEmitter();
  feeder = next;
  const settling = new Set<string>();

  // New items waiting to be announced, per feed and channel. A poll emits all
  // of its new items in the same tick, so a short quiet period is enough to
  // gather the whole poll and post related items (several Node.js releases
  // published together) as one message.
  const pending = new Map<
    string,
    { feed: string; channel: string; items: FeedItem[]; timer?: NodeJS.Timeout }
  >();

  // Links queued or being posted, per channel. An item is only recorded once
  // its batch is posted, so without this the same link arriving from two
  // feeds bound for one channel would pass both duplicate checks and be
  // posted twice.
  const claimed = new Map<string, Set<string>>();

  const flush = async (key: string) => {
    const batch = pending.get(key);
    pending.delete(key);
    if (batch === undefined) {
      return;
    }
    const { feed, channel, items } = batch;
    try {
      // The connection may have dropped while the batch was gathering. Leave
      // it unrecorded so the next connection announces it.
      if (feeder !== next) {
        return;
      }
      // Post first and record after, with no check in between: a connection
      // check between inserts could stop with some items recorded but never
      // posted, and the next connection would then skip them for good.
      for (const line of format(
        items.map((item) => ({
          title: item.title,
          link: item.link,
          authors: getAuthors(item),
        })),
      )) {
        bot.say(channel, line);
      }
      for (const item of items) {
        await Item.insert({ link: item.link, feed, channel });
      }
    } finally {
      for (const item of items) {
        claimed.get(channel)?.delete(item.link);
      }
    }
  };

  const queue = (feed: string, channel: string, item: FeedItem) => {
    let links = claimed.get(channel);
    if (links === undefined) {
      links = new Set();
      claimed.set(channel, links);
    }
    if (links.has(item.link)) {
      return;
    }
    links.add(item.link);

    const key = `${feed} ${channel}`;
    let batch = pending.get(key);
    if (batch === undefined) {
      batch = { feed, channel, items: [] };
      pending.set(key, batch);
    }
    batch.items.push(item);
    clearTimeout(batch.timer);
    batch.timer = setTimeout(() => {
      // A failed insert must not take the bot down; the unrecorded items are
      // announced again on a later connection.
      flush(key).catch((error: Error) => {
        console.error(`could not record announced items: ${error.message}`);
      });
    }, 1000);
  };

  for (const [feed, { url, refresh, skip }] of Object.entries(
    config.feeds as Feeds,
  )) {
    next.on(feed, async (item) => {
      // Read before any await, so every item of the first batch is captured
      // as unannounced. That batch may not be the whole backlog, though:
      // rss-feed-emitter 4 passes on the items of a fetch cut off mid-body as
      // an ordinary poll (3.x reported it as an error and emitted nothing),
      // so the rest would arrive next poll and be announced. A new feed
      // therefore stays silent until its second poll has landed too. Posts
      // published within that window are recorded but not announced.
      const announce = seeded.get(feed) === true;
      if (!announce && !settling.has(feed)) {
        settling.add(feed);
        setTimeout(() => seeded.set(feed, true), refresh * 1.5).unref();
      }
      const channels = match_channels(feed as Feed);

      for (const channel of channels) {
        const found =
          (await Item.count({ where: { link: item.link, channel } })) > 0;
        // The connection may have dropped while this handler was awaiting.
        // Leave the item unrecorded so the next connection announces it.
        if (feeder !== next) {
          return;
        }
        if (found) {
          continue;
        }
        if (announce && skip?.test(item.title) !== true) {
          // Recorded when the batch is posted, not here.
          queue(feed, channel, item);
        } else {
          await Item.insert({ link: item.link, feed, channel });
        }
      }
    });
    next.add({ url, refresh, eventName: feed });
  }

  // A failing feed must not take the bot down. rss-feed-emitter 4 no longer
  // logs these itself, so log here - otherwise a dead feed goes unnoticed.
  next.on("error", (error: Error & { feed?: string }) => {
    // The message already names the feed URL.
    console.error(`feed error: ${error.message}`);
  });
};

bot.on("registered", async () => {
  const current = connection;

  // SASL identifies us during CAP negotiation, before registration completes,
  // so the server already knows who we are by the time we get here and it is
  // safe to join immediately.
  //
  // This previously fired IDENTIFY at NickServ and then joined on a fixed
  // 10-second timer, which is a guess rather than a confirmation. Whenever
  // services lagged, the joins went out unidentified and +r channels rejected
  // them silently.
  Object.keys(config.channels).forEach((channel) => {
    bot.join(channel);
  });

  // Give the joins a moment to be acknowledged before the first feed poll can
  // try to post into them.
  await sleep(5000);
  await init_feeder(current);
});

// Stop polling while disconnected rather than recording items as announced
// when bot.say has nowhere to send them. The next `registered` starts a fresh
// feeder, whose first poll catches up on anything published in between.
bot.on("socket close", () => {
  connection++;
  stop_feeder();
});

// irc-framework has given up: retries exhausted, a drop within 5s of
// registering, or a SASL failure. Exit non-zero so a supervisor restarts the
// bot, rather than idling with no connection or exiting 0 as if it were done.
bot.on("close", () => {
  console.error("IRC connection closed and will not reconnect - exiting");
  process.exit(1);
});

// With sasl_disconnect_on_fail the client drops the connection rather than
// carrying on unidentified, so surface why before it reconnects.
bot.on("sasl failed", (event: { reason: string }) => {
  console.error(
    `SASL authentication failed (${event.reason}) - check the IDENTIFY secret`,
  );
});
