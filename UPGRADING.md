# Upgrading a running skillnews deployment

## Late December 2026: Primate 0.15

Dependency updates only: the database and the Node.js requirement (26.8 or
newer) are unchanged. Check which Node the bot runs on with
`pm2 describe skillnews` (see `interpreter`). If it is older than 26.8, follow
the "Node.js 26" section below instead; it installs this release too.
Otherwise:

```bash
pm2 stop skillnews   # don't let a crash or cron restart run a half-installed build
cd ~/skillnews
git pull
npm ci
npm run build
pm2 restart skillnews
```

To roll back, `git checkout b412e90` and repeat the steps without `git pull`.
Stay on Node 26: that release needs it too.

---

## December 2026: Node.js 26

This release upgrades Primate to 0.14 and rss-feed-emitter to 4.0, and
requires **Node.js 26.8 or newer**. The database is unchanged.

**Do the Node step before pulling.** `@primate/sqlite` 0.15+ calls
`statement.close()` from `node:sqlite`, which Node 26 only has from 26.8 on.
On older Node the bot crashes at startup with
`this[#statement].close is not a function`, and PM2 will restart it straight
into the same crash.

These steps are for the nvm + PM2 setup production uses. With NodeSource
and systemd instead, install with `setup_26.x` and update `ExecStart` as in
the August section below, then `systemctl daemon-reload`.

### 1. Install Node 26 and point PM2 at it

PM2 stores the absolute path of the Node binary it was started with (see
`interpreter` in `pm2 describe skillnews`), so installing a new Node with nvm
is not enough on its own.

```bash
nvm install 26 --reinstall-packages-from=24   # nvm globals are per version: brings pm2 along
nvm use 26
node --version   # expect v26.8 or newer
pm2 update       # restart the PM2 daemon itself under Node 26
```

### 2. Pull, reinstall, build

```bash
pm2 stop skillnews   # don't let a crash or cron restart run Node 24 against the new build
cd ~/skillnews
git pull
npm ci
npm run build
```

`npm ci` is needed this time: the dependency tree changed.

### 3. Restart under the new Node

```bash
pm2 delete skillnews
IDENTIFY=... pm2 start lib/index.js --name skillnews \
  --interpreter "$(command -v node)" --cron-restart "0 6,18 * * *"
pm2 describe skillnews   # interpreter must be .../v26.x/bin/node before saving
pm2 save
pm2 logs skillnews
```

`pm2 restart` alone keeps the old interpreter path. Re-creating the process
also re-reads `IDENTIFY` from the environment, so make sure it is set (or
start from your ecosystem file if you use one).

### 4. Boot hook (only if you use `pm2 startup`)

The systemd unit `pm2 startup` generated still points at Node 24. After step
3's `pm2 save`, run `pm2 unstartup` and then `pm2 startup`, and run the `sudo`
command each one prints. The first of those stops the PM2 service, and the bot
with it, so bring it back and check:

```bash
sudo systemctl start pm2-$USER
pm2 list   # skillnews should be online
```

### What else changed

- Feed failures are now logged (`feed error: <reason>`) instead of being
  silently dropped.
- A feed the bot has no history for (a newly added feed, or after deleting
  `db.data`) stays silent for its first one and a half refresh periods, not
  just its first poll. Posts published in that window are recorded but not
  announced.
- Feeds are fetched with Node's built-in `fetch`. It ignores `HTTP_PROXY` /
  `HTTPS_PROXY` unless `NODE_USE_ENV_PROXY=1` is set, so set that if the box
  reaches the internet through a proxy.
- The bot exits with status 1 when the IRC connection is lost for good, so PM2
  restarts it.

To roll back to Node 24, `git checkout fb90db5` (the last commit that supports
it), `nvm use 24`, `npm ci`, `npm run build`, and re-create the PM2 process under Node 24 the same way.

---

## August 2026: Primate 0.9, Node.js 24

This release upgrades Primate from 0.3 to 0.9 and requires **Node.js 24**.
Read the database note before restarting the bot.

## 0. Authentication moved to SASL

The bot now identifies with **SASL** during connection registration instead of
messaging NickServ after connecting, and connects over **TLS on port 6697**
(it previously used plaintext 6667, which meant the account password crossed
the wire in the clear).

Nothing new to configure — the same `IDENTIFY` secret is reused as the SASL
password. It is now required at startup: the bot exits immediately with
`IDENTIFY is not set` rather than silently running unidentified.

Why: the old flow sent `IDENTIFY` and then joined channels on a fixed
10-second timer. A timer is a guess, not a confirmation — whenever services
lagged, the joins went out before identification completed and `+r` channels
rejected them silently, leaving the bot in fewer channels with nothing in the
logs. SASL completes before registration finishes, so joining while
unidentified is no longer possible.

If authentication fails the bot now disconnects and logs
`SASL authentication failed (<reason>)` rather than carrying on unidentified.
Check that first if it starts looping on reconnect after this upgrade.

## 1. Node.js 24

The bot now needs Node 24 or newer. `@primate/sqlite` uses the built-in
`node:sqlite`, which is stable in 24 (it was experimental in 22 and printed a
warning on every start).

With nvm:

```bash
nvm install 24
nvm use 24
node --version   # expect v24.x
```

Or from NodeSource on Debian/Ubuntu:

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
```

If the bot runs under systemd with an absolute path to the old Node binary,
update `ExecStart` to the new one (`which node`) and `systemctl daemon-reload`.

## 2. Pull and reinstall

The dependency tree changed substantially and the old `node_modules` will not
work. Delete it rather than installing on top:

```bash
cd /path/to/skillnews
git pull
rm -rf node_modules
npm ci
npm run build
```

Use `npm ci`, not `yarn`. There is no `yarn.lock` in this repo, so yarn would
re-resolve every dependency range from scratch and could pull a different tree
than the one that was tested.

## 3. Check the database before restarting

**Read this even if everything above went fine.**

`Item.create()` issues `CREATE TABLE IF NOT EXISTS`. It does not migrate an
existing table and it does not warn if the table on disk has a different shape
— you would only find out minutes later, when the first feed poll throws
`no such column` inside an async handler and takes the process down.

The current schema is unchanged by this upgrade, so an existing `db.data`
should just work. Confirm it:

```bash
node -e "const {DatabaseSync} = require('node:sqlite');
const db = new DatabaseSync('./db.data');
console.log(db.prepare(\"select sql from sqlite_master where name='item'\").get()?.sql);"
```

Expect all four columns — `id`, `link`, `feed`, `channel`:

```
CREATE TABLE `item` (`id` INTEGER PRIMARY KEY, `link` TEXT, `feed` TEXT, `channel` TEXT)
```

`id INTEGER PRIMARY KEY` and `id INTEGER PRIMARY KEY AUTOINCREMENT` are both
fine — new databases get `AUTOINCREMENT`, older ones do not, and the store
works either way.

If `channel` is missing, the database predates the per-channel tracking change
and the bot will crash on the first feed poll. Either add the column:

```bash
node -e "const {DatabaseSync} = require('node:sqlite');
const db = new DatabaseSync('./db.data');
db.exec('alter table item add column channel TEXT');"
```

...or just delete it and let the bot rebuild:

```bash
rm db.data
```

Deleting is safe and quiet. On an empty database the bot treats every feed as
unseeded: it records the current items without announcing them, and only starts
posting once genuinely new items appear. It will not spam the channels with a
backlog.

## 4. Restart and watch

```bash
sudo systemctl restart skillnews    # or: pm2 restart skillnews
journalctl -u skillnews -f          # or: pm2 logs skillnews
```

The bot identifies with NickServ, waits 10 seconds, joins its channels, then
starts polling feeds 5 seconds later. Nothing is posted on the first poll of a
feed it has never seen.

## Rolling back

```bash
git checkout <previous-commit>
rm -rf node_modules
npm ci
npm run build
```

Note that the previous release **cannot be installed any more**: it depends on
`@rcompat/stdio@0.12.2`, which has been unpublished from npm, so `npm ci` on the
old lockfile fails. A rollback only works if the old `node_modules` still exists
on the box — so consider moving it aside rather than deleting it:

```bash
mv node_modules node_modules.bak
```
