import c from "irc-colors";

export type Announcement = {
  title: string;
  link: string;
  // Already formatted ("by A and B"), or "" when the feed names nobody.
  authors: string;
};

// Node.js posts one release note per release line, so a security release
// lands as several posts at once: "Node.js 22.24.0 (LTS)", "Node.js 24.24.0
// (LTS)", ...
const RELEASE = /^Node\.js (v?\d+\.\d+\.\d+(?:-[\w.]+)?) \(([^)]+)\)$/;

const single = ({ title, link, authors }: Announcement) =>
  `${c.blue(title)} - ${link} ${authors}`.trimEnd();

// Turn the new items of one poll, oldest first, into the lines to post.
// Release notes that arrive together become one line, placed where the first
// of them was; everything else keeps a line of its own.
export function format(items: Announcement[]): string[] {
  const releases = items.flatMap((item) => {
    const match = RELEASE.exec(item.title);
    return match === null
      ? []
      : [{ item, version: match[1], line: match[2] }];
  });

  if (releases.length < 2) {
    return items.map(single);
  }

  // "22.24.0, 24.24.0 (LTS)" when every line has the same label, otherwise
  // "24.24.0 (LTS), 25.3.0 (Current)".
  const labels = [...new Set(releases.map(({ line }) => line))];
  const versions =
    labels.length === 1
      ? `${releases.map(({ version }) => version).join(", ")} (${labels[0]})`
      : releases.map(({ version, line }) => `${version} (${line})`).join(", ");
  const links = releases.map(({ item }) => item.link).join(" ");
  const combined = `${c.blue(`Node.js ${versions}`)} - ${links}`;

  const grouped = new Set(releases.map(({ item }) => item));
  const first = releases[0].item;

  return items.flatMap((item) => {
    if (item === first) {
      return [combined];
    }
    return grouped.has(item) ? [] : [single(item)];
  });
}
