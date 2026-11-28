import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = path.resolve(process.env.GLEAN_DATA_DIR ?? 'data');
// On 2026-11-13 a test runner that skipped server/test/setup.ts wrote into the real archive. Test
// runners set NODE_TEST_CONTEXT (node --test) or NODE_ENV=test (bun, vitest, jest).
if (!process.env.GLEAN_DATA_DIR && (process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test'))
  throw new Error('Tests must not open the real data folder: load server/test/setup.ts first, which sets GLEAN_DATA_DIR.');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const DB_PATH = path.join(DATA_DIR, 'glean.db');

// One-time move of the pre-rename database (with its WAL/SHM side files) before anything opens it.
const LEGACY_DB_PATH = path.join(DATA_DIR, 'sang.db');
if (!fs.existsSync(DB_PATH) && fs.existsSync(LEGACY_DB_PATH)) {
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(LEGACY_DB_PATH + suffix)) fs.renameSync(LEGACY_DB_PATH + suffix, DB_PATH + suffix);
  }
}

/** Tables of every store. The shared ones (users, settings, backups, sites) are used in the main store only. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS app_user (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  totp_secret TEXT,
  totp_pending_secret TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS refresh_token (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS forum (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS thread (
  id INTEGER PRIMARY KEY,
  forum_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  title_lc TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL,
  url TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_post_at TEXT,
  comment_count INTEGER NOT NULL DEFAULT 0,
  synced_comment_count INTEGER NOT NULL DEFAULT 0,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_thread_created ON thread(created_at DESC);
CREATE INDEX IF NOT EXISTS ix_thread_comments ON thread(comment_count DESC);
CREATE INDEX IF NOT EXISTS ix_thread_author ON thread(author COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS ix_thread_forum ON thread(forum_id);
CREATE INDEX IF NOT EXISTS ix_thread_deleted ON thread(is_deleted);

CREATE VIRTUAL TABLE IF NOT EXISTS thread_fts USING fts5(
  title, content='thread', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS thread_ai AFTER INSERT ON thread BEGIN
  INSERT INTO thread_fts(rowid, title) VALUES (new.id, new.title);
END;
CREATE TRIGGER IF NOT EXISTS thread_ad AFTER DELETE ON thread BEGIN
  INSERT INTO thread_fts(thread_fts, rowid, title) VALUES ('delete', old.id, old.title);
END;
CREATE TRIGGER IF NOT EXISTS thread_au AFTER UPDATE OF title ON thread BEGIN
  INSERT INTO thread_fts(thread_fts, rowid, title) VALUES ('delete', old.id, old.title);
  INSERT INTO thread_fts(rowid, title) VALUES (new.id, new.title);
END;

CREATE TABLE IF NOT EXISTS comment (
  id INTEGER PRIMARY KEY,
  thread_id INTEGER NOT NULL,
  post_no INTEGER NOT NULL,
  page INTEGER NOT NULL,
  author TEXT NOT NULL,
  content TEXT NOT NULL,
  content_lc TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  url TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_comment_thread ON comment(thread_id, post_no);
CREATE INDEX IF NOT EXISTS ix_comment_created ON comment(created_at DESC);
CREATE INDEX IF NOT EXISTS ix_comment_author ON comment(author COLLATE NOCASE);

CREATE VIRTUAL TABLE IF NOT EXISTS comment_fts USING fts5(
  content, content='comment', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS comment_ai AFTER INSERT ON comment BEGIN
  INSERT INTO comment_fts(rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER IF NOT EXISTS comment_ad AFTER DELETE ON comment BEGIN
  INSERT INTO comment_fts(comment_fts, rowid, content) VALUES ('delete', old.id, old.content);
END;
CREATE TRIGGER IF NOT EXISTS comment_au AFTER UPDATE OF content ON comment BEGIN
  INSERT INTO comment_fts(comment_fts, rowid, content) VALUES ('delete', old.id, old.content);
  INSERT INTO comment_fts(rowid, content) VALUES (new.id, new.content);
END;

CREATE TABLE IF NOT EXISTS search_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  keyword TEXT NOT NULL,
  result_count INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_search_history_kind ON search_history(kind, id DESC);

CREATE TABLE IF NOT EXISTS scrape (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id INTEGER NOT NULL,
  thread_title TEXT,
  thread_url TEXT NOT NULL,
  source TEXT NOT NULL,
  status INTEGER NOT NULL,
  total_pages INTEGER NOT NULL DEFAULT 0,
  current_page INTEGER NOT NULL DEFAULT 0,
  total_images INTEGER NOT NULL DEFAULT 0,
  total_videos INTEGER NOT NULL DEFAULT 0,
  total_comments INTEGER NOT NULL DEFAULT 0,
  total_links INTEGER NOT NULL DEFAULT 0,
  images_before_last_page INTEGER NOT NULL DEFAULT 0,
  videos_before_last_page INTEGER NOT NULL DEFAULT 0,
  comments_before_last_page INTEGER NOT NULL DEFAULT 0,
  links_before_last_page INTEGER NOT NULL DEFAULT 0,
  downloaded_images INTEGER NOT NULL DEFAULT 0,
  handling_seconds REAL,
  is_thread_deleted INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  is_marked_deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  expires_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_scrape_status ON scrape(status, id);

CREATE TABLE IF NOT EXISTS scrape_image (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scrape_id INTEGER NOT NULL REFERENCES scrape(id) ON DELETE CASCADE,
  page INTEGER NOT NULL,
  post_no INTEGER,
  origin_url TEXT NOT NULL,
  current_url TEXT,
  external_url TEXT,
  is_bin INTEGER NOT NULL DEFAULT 0,
  is_download_failed INTEGER NOT NULL DEFAULT 0,
  display_by_origin_url INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_scrape_image ON scrape_image(scrape_id, page, id);

CREATE TABLE IF NOT EXISTS scrape_video (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scrape_id INTEGER NOT NULL REFERENCES scrape(id) ON DELETE CASCADE,
  page INTEGER NOT NULL,
  post_no INTEGER,
  origin_url TEXT NOT NULL,
  kind TEXT NOT NULL,
  current_url TEXT,
  hls_url TEXT
);
CREATE INDEX IF NOT EXISTS ix_scrape_video ON scrape_video(scrape_id, page, id);

CREATE TABLE IF NOT EXISTS scrape_link (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scrape_id INTEGER NOT NULL REFERENCES scrape(id) ON DELETE CASCADE,
  page INTEGER NOT NULL,
  post_no INTEGER,
  url TEXT NOT NULL,
  text TEXT
);
CREATE INDEX IF NOT EXISTS ix_scrape_link ON scrape_link(scrape_id, page, id);

CREATE TABLE IF NOT EXISTS scrape_comment (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scrape_id INTEGER NOT NULL REFERENCES scrape(id) ON DELETE CASCADE,
  page INTEGER NOT NULL,
  post_no INTEGER,
  author TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT,
  url TEXT
);
CREATE INDEX IF NOT EXISTS ix_scrape_comment ON scrape_comment(scrape_id, page, id);

CREATE TABLE IF NOT EXISTS sync_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  trigger TEXT NOT NULL,
  forum INTEGER NOT NULL,
  forum_name TEXT NOT NULL,
  sync_count INTEGER NOT NULL DEFAULT 0,
  sync_started_at TEXT NOT NULL,
  sync_finished_at TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS ix_sync_history ON sync_history(type, id DESC);

CREATE TABLE IF NOT EXISTS sync_history_item (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  history_id INTEGER NOT NULL REFERENCES sync_history(id) ON DELETE CASCADE,
  thread_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  action TEXT NOT NULL,
  comment_delta INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_sync_history_item ON sync_history_item(history_id, id);

-- Earlier text of a comment, saved each time the forum version changes.
CREATE TABLE IF NOT EXISTS comment_revision (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id INTEGER NOT NULL,
  content TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  replaced_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_comment_revision ON comment_revision(comment_id, id);

CREATE TABLE IF NOT EXISTS backup_run (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  file TEXT,
  size_bytes INTEGER,
  media_copied INTEGER NOT NULL DEFAULT 0,
  media_bytes INTEGER NOT NULL DEFAULT 0,
  media_error TEXT,
  error TEXT
);

CREATE TABLE IF NOT EXISTS site (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  is_main INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  removed_at TEXT
);
`;

/** Adds a column when the table lacks it (CREATE TABLE IF NOT EXISTS never alters existing tables). */
export function ensureColumn(d: DatabaseSync, table: string, column: string, ddl: string): boolean {
  const info = d.prepare(`PRAGMA table_info(${table})`).all();
  if (info.length === 0 || info.some((c) => c.name === column)) return false;
  d.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  return true;
}

const POST_ID_IN_URL = /(?:post-|\/posts\/)(\d+)/;

/**
 * Upgrades for databases created by earlier versions, run once each and in order. PRAGMA
 * user_version counts the steps a database has had. Add new steps at the end and never change a
 * step that has shipped. Each step must also be safe on a new database, which the CREATE TABLE
 * statements above already create in the latest shape (ensureColumn checks before it adds).
 */
const STEPS: ((d: DatabaseSync) => void)[] = [
  // 1: everything added before steps were counted.
  (d) => {
    ensureColumn(d, 'comment', 'edit_count', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn(d, 'comment', 'edited_at', 'TEXT');
    ensureColumn(d, 'comment', 'deleted_at', 'TEXT');
    ensureColumn(d, 'scrape', 'run_no', 'INTEGER NOT NULL DEFAULT 1');
    ensureColumn(d, 'backup_run', 'media_error', 'TEXT');
    ensureColumn(d, 'thread', 'view_count', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn(d, 'thread', 'like_count', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn(d, 'comment', 'like_count', 'INTEGER NOT NULL DEFAULT 0');
    if (d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread'").get())
      d.exec(`CREATE INDEX IF NOT EXISTS ix_thread_views ON thread(view_count DESC);
              CREATE INDEX IF NOT EXISTS ix_thread_likes ON thread(like_count DESC);`);
    const items = ['scrape_image', 'scrape_video', 'scrape_link', 'scrape_comment'];
    for (const t of items) {
      ensureColumn(d, t, 'post_id', 'INTEGER');
      ensureColumn(d, t, 'last_seen_run', 'INTEGER NOT NULL DEFAULT 1');
      ensureColumn(d, t, 'missing_since', 'TEXT');
      d.exec(`CREATE INDEX IF NOT EXISTS ix_${t}_post ON ${t}(scrape_id, post_id);
              CREATE INDEX IF NOT EXISTS ix_${t}_postno ON ${t}(scrape_id, post_no, post_id);`);
    }
    // Rows sieved before post ids were kept: take the id from the comment's link, then give it to
    // the media of the same post, so a later re-sieve matches them even when #n has shifted.
    const legacy = d.prepare('SELECT id, url FROM scrape_comment WHERE post_id IS NULL AND url IS NOT NULL').all() as { id: number; url: string }[];
    if (legacy.length) {
      const set = d.prepare('UPDATE scrape_comment SET post_id=? WHERE id=?');
      for (const r of legacy) {
        const m = POST_ID_IN_URL.exec(r.url);
        if (m) set.run(Number(m[1]), r.id);
      }
      for (const t of items.slice(0, 3))
        d.exec(`UPDATE ${t} SET post_id=(SELECT c.post_id FROM scrape_comment c WHERE c.scrape_id=${t}.scrape_id
                  AND c.post_no=${t}.post_no AND c.post_id IS NOT NULL LIMIT 1) WHERE post_id IS NULL`);
    }
  },
  // 2: chunked uploads were removed; no screen ever used them.
  (d) => d.exec('DROP TABLE IF EXISTS upload_session'),
  // 3: the sieve used to take the videos inside a reply's quote as the reply's own, so a quoted video
  // was listed again for every reply quoting it. Keep each video only on the earliest post of its job
  // (a downloaded copy of a dropped row stays in the job's folder).
  (d) => {
    const repeated = `FROM scrape_video r WHERE EXISTS (SELECT 1 FROM scrape_video o
                        WHERE o.scrape_id=r.scrape_id AND o.origin_url=r.origin_url AND o.post_no < r.post_no)`;
    const jobs = d.prepare(`SELECT DISTINCT r.scrape_id id ${repeated}`).all() as { id: number }[];
    if (!jobs.length) return;
    d.exec(`DELETE FROM scrape_video WHERE id IN (SELECT r.id ${repeated})`);
    const totals = d.prepare(`UPDATE scrape SET total_videos=(SELECT COUNT(*) FROM scrape_video v WHERE v.scrape_id=scrape.id),
                                videos_before_last_page=(SELECT COALESCE(SUM(v.page < scrape.total_pages),0) FROM scrape_video v WHERE v.scrape_id=scrape.id)
                              WHERE id=?`);
    for (const j of jobs) totals.run(j.id);
  },
  // 4: a backup run belongs to the site whose store it copied.
  (d) => ensureColumn(d, 'backup_run', 'site_code', 'TEXT'),
  // 5: every site takes the sync and sieve speeds measured on 2026-11-28 (see defaultConfig), its
  // own earlier choice included; the other settings stay. A store without settings yet gets them
  // from the defaults when it is first read.
  (d) => {
    if (!d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='config'").get()) return;
    const set = (key: string, change: (v: Record<string, Record<string, unknown>>) => void) => {
      const row = d.prepare('SELECT value FROM config WHERE key=?').get(key) as { value: string } | undefined;
      if (!row) return;
      const v = JSON.parse(row.value);
      change(v);
      d.prepare('UPDATE config SET value=?, updated_at=? WHERE key=?').run(JSON.stringify(v), new Date().toISOString(), key);
    };
    set('sync', (v) => {
      if (v.comments) v.comments.concurrentThreads = 32;
    });
    set('scraper', (v) => Object.assign(v, { concurrentPages: 32, concurrentImageDownloads: 50, batchDelayMs: 0 }));
  },
];

/** Runs the steps a database has not had yet, each in its own transaction with its version number. */
export function migrate(d: DatabaseSync, steps = STEPS) {
  const at = (d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  for (let v = at; v < steps.length; v++) {
    d.exec('BEGIN');
    try {
      steps[v](d);
      d.exec(`PRAGMA user_version = ${v + 1}`);
      d.exec('COMMIT');
    } catch (e) {
      d.exec('ROLLBACK');
      throw e;
    }
  }
}

/** Opens a store, creating its folder, tables and upgrades as needed. */
export function openStore(file: string): DatabaseSync {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = new DatabaseSync(file);
  d.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  d.exec(SCHEMA);
  migrate(d);
  return d;
}

/** The store at data/glean.db: the main site's data and the shared tables. */
export const mainDb = openStore(DB_PATH);
/** Older name of mainDb, kept for the tests that use it. */
export const db = mainDb;

/* ---------------- the current site ---------------- */

export interface StoreCtx {
  code: string;
  db: DatabaseSync;
}

/** A query on a site's store ran outside any site. There is no default site. */
export class NoSiteError extends Error {
  constructor() {
    super('No site: this query must run inside runInSite().');
    this.name = 'NoSiteError';
  }
}

const currentSite = new AsyncLocalStorage<StoreCtx>();
let testFallback: (() => StoreCtx) | null = null;

/** Runs `fn` for a site: all/get/run/tx inside it, and the async work and timers it starts, use that site's store. */
export function runInSite<T>(ctx: StoreCtx, fn: () => T): T {
  return currentSite.run(ctx, fn);
}

/** The site being worked on, or in tests the fallback site, or null. */
export function siteCtxOrNull(): StoreCtx | null {
  return currentSite.getStore() ?? testFallback?.() ?? null;
}

export function siteDb(): DatabaseSync {
  const ctx = siteCtxOrNull();
  if (!ctx) throw new NoSiteError();
  return ctx.db;
}

/** Tests only: the site used outside runInSite. Returns the previous one. */
export function setTestFallback(fn: (() => StoreCtx) | null): (() => StoreCtx) | null {
  if (!process.env.NODE_TEST_CONTEXT && process.env.NODE_ENV !== 'test') throw new Error('setTestFallback is only for tests.');
  const prev = testFallback;
  testFallback = fn;
  return prev;
}

export const now = () => new Date().toISOString();

type Row = Record<string, SQLInputValue>;

/**
 * Prepared statements by store and SQL text, so a query that runs often is compiled once. Some
 * queries are built per call (IN lists, table names), so only the most recently used ones are kept.
 */
const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
const STATEMENTS_KEPT = 300;
function prepared(d: DatabaseSync, sql: string) {
  let cache = statements.get(d);
  if (!cache) statements.set(d, (cache = new Map()));
  let s = cache.get(sql);
  if (s) cache.delete(sql);
  else {
    s = d.prepare(sql);
    if (cache.size >= STATEMENTS_KEPT) cache.delete(cache.keys().next().value!);
  }
  cache.set(sql, s);
  return s;
}

function inTx<T>(d: DatabaseSync, fn: () => T): T {
  d.exec('BEGIN');
  try {
    const r = fn();
    d.exec('COMMIT');
    return r;
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}

/* Queries on the store of the current site. They throw NoSiteError outside a site. */

export function all<T = Row>(sql: string, ...params: SQLInputValue[]): T[] {
  return prepared(siteDb(), sql).all(...params) as T[];
}
export function get<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined {
  return prepared(siteDb(), sql).get(...params) as T | undefined;
}
export function run(sql: string, ...params: SQLInputValue[]) {
  return prepared(siteDb(), sql).run(...params);
}
export function tx<T>(fn: () => T): T {
  return inTx(siteDb(), fn);
}

/* Queries on the main store, for the shared tables. */

export function mainAll<T = Row>(sql: string, ...params: SQLInputValue[]): T[] {
  return prepared(mainDb, sql).all(...params) as T[];
}
export function mainGet<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined {
  return prepared(mainDb, sql).get(...params) as T | undefined;
}
export function mainRun(sql: string, ...params: SQLInputValue[]) {
  return prepared(mainDb, sql).run(...params);
}
export function mainTx<T>(fn: () => T): T {
  return inTx(mainDb, fn);
}

/** snake_case row → camelCase object, 0/1 flag columns starting with is_/display_ become booleans. */
export function camel<T = Record<string, unknown>>(row: Record<string, unknown> | undefined): T {
  if (!row) return row as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    const key = k.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    out[key] = /^(is_|display_|totp_enabled)/.test(k) ? Boolean(v) : v;
  }
  return out as T;
}
export const camelAll = <T = Record<string, unknown>>(rows: Record<string, unknown>[]) => rows.map((r) => camel<T>(r));
