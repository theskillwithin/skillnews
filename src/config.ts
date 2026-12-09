export type Feeds = {
  [k in string]: {
    url: string;
    refresh: number;
    // Titles to record without announcing.
    skip?: RegExp;
  };
};

const feeds = {
  nextjs: { url: "https://nextjs.org/feed.xml", refresh: 86_400_000 },
  remix: { url: "https://remix.run/blog/rss.xml", refresh: 600000 },
  react: { url: "https://react.dev/rss.xml", refresh: 600000 },
  typescript: {
    url: "https://devblogs.microsoft.com/typescript/feed/",
    refresh: 600000,
  },
  primate: { url: "https://primate.run/blog.rss", refresh: 600000 },
  reactnative: { url: "https://reactnative.dev/blog/rss.xml", refresh: 600000 },
  babel: { url: "https://babeljs.io/blog/rss.xml", refresh: 600000 },
  tailwindcss: {
    url: "https://tailwindcss.com/feeds/feed.xml",
    refresh: 600000,
  },
  vite: { url: "https://vite.dev/blog.rss", refresh: 600000 },
  node: {
    url: "https://nodejs.org/en/feed/blog.xml",
    refresh: 600000,
    // Alpha builds of the next major, e.g. "Node.js 27.0.0-alpha.1 (Alpha)".
    skip: /-alpha\b|\(Alpha\)/i,
  },
} satisfies Feeds;

type Channels = {
  [k in `#${string}`]: (keyof typeof feeds)[] | "*";
};

export default {
  channels: {
    "#nextjs": ["nextjs", "react", "remix"],
    "#reactjs": [
      "react",
      "remix",
      "nextjs",
      "vite",
      "tailwindcss",
      "babel",
      "reactnative",
      "node",
    ],
    "#typescript": ["typescript", "babel", "vite", "node"],
    "#gp": "*",
    "#primate": ["primate"],
  },
  server: "irc.libera.chat",
  user: {
    nick: "skillnews",
    name: "skillnews",
    password: "",
  },
  feeds,
  // enable hexip? Probably false unless you know what you're doing.
  hexip: false,
} satisfies {
  channels: Channels;
  server: string;
  user: {
    nick: string;
    name: string;
    password: string;
  };
  feeds: Feeds;
  hexip: boolean;
};
