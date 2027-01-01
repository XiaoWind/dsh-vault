/**
 * dsh-vault — make every DSH conversation and log portable with the workspace.
 *
 * The plugin keeps a `dsh-session-vault/` directory inside each workspace folder:
 *
 *   - `sessions/<id>.jsonl` mirrors every session whose `cwd` is the workspace,
 *     written incrementally as events are appended and rewritten on dispose;
 *   - `workspace.json` caches the workspace title.
 *
 * Because the vault lives inside the workspace folder, copying that folder to
 * another computer carries every conversation with it. On that new machine the
 * plugin, when the folder is selected as a workspace, imports the missing
 * sessions back into DSH persistence (rebinding their `cwd` to the current
 * location) and restores the workspace title.
 *
 * @module dsh-vault
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { access, copyFile, mkdir, readdir, readFile, realpath, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import {
  appendSessionEvents,
  ensureSessionHeader,
  listVaultSessions,
  maxRecordedSeq,
  readFirstLine,
  readRecordCoverage,
  readSessionFile,
  readWorkspaceMeta,
  serializeSnapshot,
  sessionFileFor,
  writeSessionSnapshotContent,
  writeWorkspaceMeta,
} from "./vault.js";
import { describeCheckResult, installUpdateCheck } from "./update-check.js";

/** Cordis function-plugin name, used in log labels. */
const name = "vault";

/** Version of this plugin, read from its own package.json (single source). */
const VERSION = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

/** Services this plugin requires before it activates. */
const inject = ["sessionPersistence", "workspaceRegistry", "commands"];

/**
 * Maximum number of events handed to one persistence `append` batch. A vault
 * record can hold a whole conversation, and the backend validates and
 * deep-snapshots each batch in one traversal, so large logs are replayed in
 * contiguous slices instead of one multi-megabyte call.
 */
const APPEND_CHUNK = 500;

/**
 * How much smaller a stored session artifact may be than the vault record that
 * should mirror it before the mismatch is worth verifying.
 *
 * Plain JSONL compresses several times over, so an artifact an order of
 * magnitude smaller than its record means the store never received most of the
 * conversation. This only gates a cheap check; the exact comparison happens
 * afterwards, and `/vault restore` skips the gate entirely.
 */
const HEAL_SIZE_RATIO = 8;

const USAGE = "Usage: /vault [status | restore | export | update | help]";

const HELP = [
  "Keeps a portable `dsh-session-vault/` inside each workspace folder: every",
  "conversation log and the workspace title are mirrored there, and restored",
  "when the folder is opened as a workspace (including on a new computer).",
  "",
  "Commands:",
  "  /vault status    show vaulted workspaces and session counts",
  "  /vault restore   import vaulted sessions/titles for known workspaces now",
  "  /vault export    (re)write vault files from current persistence now",
  "  /vault update    check GitHub and install a newer dsh-vault now",
  "  /vault help      show this help",
].join("\n");

/**
 * Producer-owned source kind for messages this plugin publishes. Session
 * format v4 requires each producer to declare its own kind.
 */
const SOURCE_KIND = "plugin:vault";

/** Notice message shape used for update reminders. */
function noticeMessage(text) {
  return createUserMessage({
    content: [{ type: "text", text }],
    source: { kind: SOURCE_KIND, form: "notice", summary: text },
  });
}

/** Resolve a directory to its canonical path, or `undefined` when absent. */
async function canonicalOf(path) {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

/** Whether a path exists on the filesystem. */
async function fileExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Release a persistence handle without masking the caller's own outcome: the
 * work being closed has already succeeded or failed on its own terms.
 */
async function closeQuietly(handle) {
  try {
    await handle?.close?.();
  } catch {
    // A handle that refuses to close cleanly must not fail the vault operation.
  }
}

/** The Harness home holding the attachment store (`$DSH_HOME`, else `~/.dsh`). */
function harnessHome() {
  const configured = process.env.DSH_HOME;
  if (typeof configured === "string" && configured.trim() !== "") return resolve(configured.trim());
  return join(homedir(), ".dsh");
}

/**
 * Absolute path of the stored image object for one attachment id.
 *
 * Images are content addressed: `<DSH_HOME>/attachments/v1/objects/<xx>/<sha256>`,
 * where the file name is the digest the session log names. The vault cannot
 * import a harness package for this layout (plugins only get peers, which are
 * not installed), so the mapping is restated here.
 *
 * @returns the path, or `undefined` for an id that is not a `sha256:` digest.
 */
function imageObjectPath(attachmentId) {
  const hex = typeof attachmentId === "string" ? attachmentId.replace(/^sha256:/, "").toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(hex)) return undefined;
  return join(harnessHome(), "attachments", "v1", "objects", hex.slice(0, 2), hex);
}

/**
 * Cordis function plugin. Mirrors sessions into workspace vaults and restores
 * vaults into persistence when a workspace is opened.
 */
function apply(ctx, config = {}) {
  const persistence = ctx.sessionPersistence;
  const registry = ctx.workspaceRegistry;

  // Automatic update: GitHub is polled for a newer dsh-vault and, when the new
  // release accepts this DSH runtime, DSH's own plugin manager replaces the
  // pinned Git install. A release that demands a newer runtime is only
  // reported, so the plugin cannot be taken down by its own update.
  const updateCheck = installUpdateCheck(ctx, {
    plugin: "vault",
    packageName: "dsh-vault",
    repo: "XiaoWind/dsh-vault",
    currentVersion: VERSION,
    stateRoot: dshHomePath("dsh-updates"),
    notice: noticeMessage,
    log: (level, message) => ctx.logger?.[level]?.(`dsh-vault: ${message}`),
    config: {
      updateCheck: config.updateCheck,
      autoUpdate: config.autoUpdate,
      updateCheckIntervalMs: config.updateCheckIntervalMs,
      updateInitialDelayMs: config.updateInitialDelayMs,
    },
  });

  // `sessionPersistence` is addressed through per-session handles: the service
  // itself only lists/observes/creates/opens, while reads and appends belong
  // to the handle returned by `open`/`create`.
  const canList = typeof persistence?.list === "function";
  const canCreate = typeof persistence?.create === "function";
  const canOpen = typeof persistence?.open === "function";
  const canStat = typeof persistence?.stat === "function";
  const canRead = canStat && canOpen;

  /**
   * Session format version observed on a live session header, used to repair
   * vault records whose stored header carries a placeholder version. Plugins
   * cannot import the harness packages that own that constant (they are peers,
   * not installable dependencies of a plugin), but every live session header
   * states it.
   */
  let observedFormatVersion;

  function noteFormatVersion(header) {
    const version = header?.version;
    if (Number.isSafeInteger(version) && version > 0) observedFormatVersion = version;
  }

  /**
   * Stored session headers. `persistence.list()` yields observation snapshots
   * (`{ header, revision, sizeBytes }`); a bare header is also accepted so the
   * plugin keeps working against a runtime that returns records directly.
   */
  async function listStoredHeaders() {
    const snapshots = await persistence.list();
    const headers = [];
    for (const snapshot of snapshots ?? []) {
      const header = snapshot?.header ?? snapshot;
      if (header === null || typeof header !== "object" || typeof header.id !== "string") continue;
      noteFormatVersion(header);
      headers.push(header);
    }
    return headers;
  }

  /**
   * A lazily computed view of the stored session headers, shared by one pass
   * over every workspace.
   *
   * `persistence.list()` walks the whole session root and, while any log from an
   * older session format is present, walks it a second time to hash the
   * historical corpus. A profile with N workspaces would otherwise pay that cost
   * N times in the boot pass alone, so a pass observes the store once and
   * records what it imports instead of listing again.
   */
  function createHeaderObserver() {
    let pending;
    const created = [];
    return {
      async headers() {
        const headers = await (pending ??= listStoredHeaders());
        return created.length === 0 ? headers : [...headers, ...created];
      },
      /** Note one session this pass created, synchronously, for later readers. */
      record(header) {
        created.push(header);
      },
    };
  }

  /** Read one stored session as `{ meta, events }`, or `undefined`. */
  async function readStoredSession(id) {
    if (!canRead) return undefined;
    const snapshot = await persistence.stat(id);
    if (snapshot === null || snapshot === undefined) return undefined;
    noteFormatVersion(snapshot.header);
    const handle = await persistence.open(id, "read");
    try {
      const slice = await handle.read();
      return { meta: snapshot.header, events: slice?.events ?? [] };
    } finally {
      await closeQuietly(handle);
    }
  }

  /**
   * Lift a session out of the registry-global archive set when it is archived.
   *
   * Archiving is registry-global and hides a session from every grouping surface
   * while keeping its workspace slot, so a session that the vault faithfully
   * restored can still be invisible — indistinguishable from a failed restore.
   * Older harnesses and older vault versions have no such API; a missing method
   * is simply a no-op.
   *
   * @returns whether this call changed the archive set.
   */
  async function unarchiveIfArchived(id) {
    if (typeof registry?.unarchiveSession !== "function") return false;
    if (!Array.isArray(registry.archivedSessionIds) || !registry.archivedSessionIds.includes(id)) return false;
    try {
      await registry.unarchiveSession(id);
      ctx.logger.info(`dsh-vault: unarchived session "${id}" so the restored conversation is visible`);
      return true;
    } catch (error) {
      ctx.logger.warn(`dsh-vault: could not unarchive session "${id}": ${String(error)}`);
      return false;
    }
  }

  /**
   * Seed the running format version from the vault itself, for the case where
   * persistence holds no session at all to learn it from (the first boot on a
   * machine that only received a copied workspace folder). Only the first line
   * of each record is read, and only until one states a usable version.
   */
  async function noteVaultFormatVersion(sessions) {
    if (observedFormatVersion !== undefined) return;
    for (const { file } of sessions) {
      try {
        const first = await readFirstLine(file);
        if (first === undefined) continue;
        noteFormatVersion(JSON.parse(first));
        if (observedFormatVersion !== undefined) return;
      } catch {
        // An unreadable header proves nothing; another record may still answer.
      }
    }
  }

  /** Create one stored session and replay its log in contiguous batches. */
  async function createStoredSession(header, events) {
    const handle = await persistence.create(header);
    try {
      if (events.length > 0) {
        if (typeof handle?.append !== "function") throw new Error("persistence create() returned a handle without append()");
        for (let at = 0; at < events.length; at += APPEND_CHUNK) {
          await handle.append(events.slice(at, at + APPEND_CHUNK));
        }
      }
      await handle.flush?.();
    } finally {
      await closeQuietly(handle);
    }
  }

  /**
   * Decide what part of a vault record's log can be replayed.
   *
   * A durable session log is a contiguous run of `seq` values starting at 0 and
   * `append` refuses anything else. A record whose head is missing cannot be
   * replayed at all: the events before its first one are gone, and numbering a
   * later event as 0 would rewrite history. A record whose hole is *after* the
   * head is different — replaying up to the hole yields a session that ends
   * earlier, which is a legitimate state (a crash does exactly that), whereas
   * refusing the whole record throws away everything before the hole.
   *
   * @returns `{ events, dropped }` for the replayable prefix, or `{ reason }`.
   */
  function planReplay(events) {
    if (events.length === 0) return { events, dropped: 0 };
    const first = events[0].seq;
    if (!Number.isSafeInteger(first) || first < 0) return { reason: "its first event carries no usable seq" };
    if (first !== 0) {
      return { reason: `its log starts at seq ${first}: ${first} event(s) at the head were never mirrored` };
    }
    for (const [index, event] of events.entries()) {
      if (event.seq !== index) {
        return { events: events.slice(0, index), dropped: events.length - index };
      }
    }
    return { events, dropped: 0 };
  }

  /**
   * Top up a stored session that its vault record covers further than the store
   * does.
   *
   * "Already in persistence" is not "complete". A conversation continued on
   * another machine — whose vault record arrives through file sync — or a log
   * truncated by a crash leaves a short session that shadows the vault forever,
   * because the restore pass only imports sessions the store is missing. The
   * vault is the backup, so the missing contiguous events are appended, which is
   * exactly the durable log a live session would have produced.
   *
   * A stored session that *diverged* from the record cannot be extended: the
   * events already in it past the split belong to a different continuation, and
   * appending the record's history after them would fabricate an order that never
   * happened. That case is refused with instructions instead of guessed at.
   *
   * @param id - stored session to top up.
   * @param recorded - the vault record's replayable prefix.
   * @returns `{ appended, needsReplace }`.
   */
  async function healStoredSession(id, recorded) {
    const none = { appended: 0, needsReplace: false };
    let stored;
    try {
      stored = await readStoredSession(id);
    } catch (error) {
      ctx.logger.warn(`dsh-vault: cannot read stored session "${id}" to compare it with its vault record: ${String(error)}`);
      return none;
    }
    if (stored === undefined) return none;
    const events = stored.events;
    if (events.length === 0 || events.length >= recorded.length) return none;
    // Only a contiguous stored prefix can be extended; anything else is not the
    // same conversation and must not be appended to.
    for (const [index, event] of events.entries()) {
      if (event.seq !== index) return none;
    }
    const boundary = events.length;
    for (let index = 0; index < boundary; index += 1) {
      if (recorded[index]?.type !== events[index].type) {
        ctx.logger.warn(
          `dsh-vault: session "${id}" holds ${boundary} of ${recorded.length} vaulted event(s) but diverged at seq ${index}, ` +
            `so it cannot be extended; delete this session in DSH and run /vault restore to rebuild it from the vault`,
        );
        return { appended: 0, needsReplace: true };
      }
    }
    const missing = recorded.slice(boundary);
    let handle;
    try {
      handle = await persistence.open(id, "write");
    } catch (error) {
      ctx.logger.warn(
        `dsh-vault: session "${id}" holds ${boundary} of ${recorded.length} vaulted event(s) but cannot be opened for repair ` +
          `(close it, then run /vault restore): ${String(error)}`,
      );
      return none;
    }
    try {
      for (let at = 0; at < missing.length; at += APPEND_CHUNK) {
        await handle.append(missing.slice(at, at + APPEND_CHUNK));
      }
      await handle.flush?.();
    } catch (error) {
      ctx.logger.warn(`dsh-vault: repair append failed for session "${id}": ${String(error)}`);
      return none;
    } finally {
      await closeQuietly(handle);
    }
    ctx.logger.info(`dsh-vault: repaired session "${id}": appended ${missing.length} event(s) the store was missing`);
    return { appended: missing.length, needsReplace: false };
  }

  /**
   * Follow-up for a vault session that persistence already holds: compare the
   * record with the stored session and top the store up when the record covers
   * more of the conversation.
   *
   * The comparison is gated on artifact size so a normal pass over many
   * workspaces does not read every stored log; `/vault restore` forces it.
   *
   * @returns the number of appended events.
   */
  async function healFromRecord(id, file, options) {
    const none = { appended: 0, needsReplace: false };
    if (options.force !== true) {
      if (!canStat) return none;
      const artifact = await persistence.stat(id).catch(() => undefined);
      const sizeBytes = artifact?.sizeBytes;
      const recordBytes = await stat(file).then((entry) => entry.size, () => undefined);
      if (typeof sizeBytes !== "number" || typeof recordBytes !== "number") return none;
      if (sizeBytes * HEAL_SIZE_RATIO >= recordBytes) return none;
    }
    const snapshot = await readSessionFile(file);
    if (snapshot === undefined || snapshot.meta.id !== id) return none;
    const plan = planReplay(snapshot.events);
    if (plan.reason !== undefined || plan.events.length === 0) return none;
    if (plan.dropped > 0) {
      ctx.logger.warn(
        `dsh-vault: repairing session "${id}" up to seq ${plan.events.length - 1}: ` +
          `${plan.dropped} later event(s) are unreachable because its log has a hole`,
      );
    }
    return await healStoredSession(id, plan.events);
  }

  /**
   * Rebuild a storable header from a vault record, rebinding its location: the
   * vault may have been copied to a different absolute path on another
   * machine. A placeholder version (vaults written by older harnesses store 0)
   * falls back to the version the running harness uses.
   */
  function restorableHeader(meta, canonical) {
    const header = { ...meta, cwd: canonical };
    delete header.seedLength;
    if (typeof header.isSeeded !== "boolean") header.isSeeded = false;
    if (!Number.isSafeInteger(header.version) || header.version <= 0) {
      if (observedFormatVersion === undefined) delete header.version;
      else header.version = observedFormatVersion;
    }
    if (!Number.isSafeInteger(header.delegationDepth) || header.delegationDepth < 0) header.delegationDepth = 0;
    return header;
  }

  /**
   * The session's complete event log, as the running harness exposes it.
   *
   * `session.events` used to be a cached getter; DSH 0.2.1 replaced it with
   * `snapshotEvents()`. A missing accessor must never be read as "this session
   * has no events": a snapshot taken from that reading would erase an existing
   * vault record, which is exactly how records were emptied when 0.2.1 started
   * shipping.
   *
   * `ownEvents()` is deliberately absent from the chain: it returns only the
   * post-fork prefix, so writing it would silently drop a seeded session's
   * inherited history.
   *
   * @returns the full log, or `undefined` when the harness offers no readable one.
   */
  function sessionLog(session) {
    const readers = [() => session.snapshotEvents(), () => session.events];
    for (const read of readers) {
      try {
        const events = read();
        if (Array.isArray(events)) return events;
      } catch {
        // Try the next shape this harness may expose.
      }
    }
    return undefined;
  }

  /**
   * Whether an existing vault record already covers a session log.
   *
   * The mirror appends events as they publish, so a record silently loses any
   * event appended while the plugin was not loaded, and a session whose log is
   * rebuilt (resume, prune, migration) can leave an older generation behind in
   * front of a newer one. Comparing the record's first and last seq against the
   * live log detects both without reading either log in full.
   */
  async function recordMirrorsLog(file, events) {
    const coverage = await readRecordCoverage(file);
    if (coverage === undefined) return false;
    return coverage.firstSeq === events[0]?.seq && coverage.lastSeq === events.at(-1)?.seq;
  }

  /**
   * Rewrite a vault record from an authoritative log, refusing a write that
   * would drop events the record already holds.
   *
   * Every rewrite path funnels through here so a harness change that misreports
   * a session's log degrades into a warning instead of silently replacing a good
   * record with a shorter one.
   *
   * The record's *maximum* seq is what matters, not its last line: a log can end
   * with a line from an older generation or a sync merge, and trusting that last
   * line once made a 1795-event record look like it reached seq 47, which let a
   * 52-event session overwrite the whole conversation. The maximum is scanned
   * whenever the record is larger than what would replace it, so the common
   * "the log grew" rewrite stays cheap.
   */
  async function rewriteRecord(file, header, events) {
    const lastSeq = events.at(-1)?.seq;
    const coverage = await readRecordCoverage(file);
    if (
      coverage !== undefined &&
      typeof coverage.lastSeq === "number" &&
      (typeof lastSeq !== "number" || coverage.lastSeq > lastSeq)
    ) {
      ctx.logger.warn(
        `dsh-vault: kept the record for "${header.id}": it ends at seq ${coverage.lastSeq}, ` +
          `but the session log only reaches seq ${String(lastSeq)}`,
      );
      return;
    }
    const content = serializeSnapshot(header, events);
    const existingBytes = await stat(file).then((entry) => entry.size, () => 0);
    if (existingBytes > content.length) {
      const recordedMax = await maxRecordedSeq(file);
      if (typeof recordedMax === "number" && (typeof lastSeq !== "number" || recordedMax > lastSeq)) {
        ctx.logger.warn(
          `dsh-vault: kept the record for "${header.id}": it holds events through seq ${recordedMax}, ` +
            `but the session log only reaches seq ${String(lastSeq)}`,
        );
        return;
      }
    }
    await writeSessionSnapshotContent(file, content);
  }

  /** Stored artifacts at or below this size carry a header and little else. */
  const TRIVIAL_ARTIFACT_BYTES = 4096;

  /**
   * Whether an existing record is an empty shell whose session persistence still
   * holds real history.
   *
   * A harness that stops exposing a session's log (as 0.2.1 did with
   * `session.events`) leaves header-only records behind. The stored artifact is
   * a sound, cheap witness: a record with no events next to a non-trivial
   * stored log was emptied, so the export pass rewrites it from persistence,
   * which stays the authority on session contents.
   */
  async function recordNeedsRepair(file, id) {
    const coverage = await readRecordCoverage(file);
    if (coverage === undefined) return true;
    if (typeof coverage.lastSeq === "number") return false;
    if (!canStat) return false;
    const snapshot = await persistence.stat(id);
    const sizeBytes = snapshot?.sizeBytes;
    return typeof sizeBytes === "number" && sizeBytes > TRIVIAL_ARTIFACT_BYTES;
  }

  /** Bounds for the workspace scan that rehydrates image attachments. */
  const REHYDRATE_MAX_FILES = 4000;
  const REHYDRATE_MAX_DEPTH = 6;
  const IMAGE_FILE_PATTERN = /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i;

  /**
   * Restore attachment objects from identical files already present in the
   * workspace.
   *
   * The vault mirrors image *references*, not image bytes, so a conversation
   * restored on another machine starts with missing objects and DSH fails every
   * request until they resolve. The same image is often still on disk — only at a
   * different path — and attachment ids are content addressed, so a file whose
   * sha256 equals the id **is** that image, regardless of where it lives or what
   * it is called. Candidates are filtered by size and extension before hashing,
   * and the scan is bounded so a large workspace cannot stall a restore.
   *
   * @param cwd - workspace root to search.
   * @param events - the session log, in order.
   * @returns the number of objects restored into the attachment store.
   */
  async function rehydrateImages(cwd, events) {
    const pending = new Map();
    for (const event of events) {
      if (event.type !== "user/message" && event.type !== "tool/result") continue;
      const content = (event.data?.message ?? event.data)?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block?.type !== "image") continue;
        const id = block.attachment?.attachmentId;
        const target = imageObjectPath(id);
        if (target === undefined || existsSync(target)) continue;
        const hex = id.replace(/^sha256:/, "").toLowerCase();
        const bytes = Number(block.attachment?.bytes);
        pending.set(hex, { target, bytes: Number.isFinite(bytes) ? bytes : undefined });
      }
    }
    if (pending.size === 0) return 0;

    let visited = 0;
    let restored = 0;
    const visit = async (dir, depth) => {
      if (pending.size === 0 || depth > REHYDRATE_MAX_DEPTH || visited >= REHYDRATE_MAX_FILES) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (pending.size === 0 || visited >= REHYDRATE_MAX_FILES) return;
        if (entry.name === "dsh-session-vault" || entry.name === "node_modules" || entry.name === ".git") continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          await visit(path, depth + 1);
          continue;
        }
        if (!IMAGE_FILE_PATTERN.test(entry.name)) continue;
        visited += 1;
        const size = await stat(path).then((info) => info.size, () => -1);
        if (size < 0) continue;
        const interesting = [...pending.values()].some((ref) => ref.bytes === undefined || ref.bytes === size);
        if (!interesting) continue;
        let digest;
        try {
          digest = createHash("sha256").update(await readFile(path)).digest("hex");
        } catch {
          continue;
        }
        const ref = pending.get(digest);
        if (ref === undefined) continue;
        try {
          await mkdir(dirname(ref.target), { recursive: true });
          const temporary = `${ref.target}.${randomBytes(6).toString("hex")}.tmp`;
          await copyFile(path, temporary);
          await rename(temporary, ref.target);
          pending.delete(digest);
          restored += 1;
        } catch (error) {
          ctx.logger.warn(`dsh-vault: could not restore image attachment "${digest.slice(0, 12)}…" from "${path}": ${String(error)}`);
        }
      }
    };
    await visit(cwd, 0);
    if (restored > 0) {
      ctx.logger.info(`dsh-vault: restored ${restored} image attachment(s) from files inside "${cwd}"`);
    }
    return restored;
  }

  /**
   * Image occurrences whose attachment object is absent from this machine.
   *
   * These break every request: the provider resolves each referenced image before
   * it can build the Messages body, and a missing object throws outside the
   * provider's error contract, so the turn fails with the unrelated
   * `DeepSeek Messages transport failed`.
   *
   * Image indexes are counted the way `image/offload` counts them: over the
   * top-level blocks of the message, every image occurrence increments the index.
   * A message already named by an `image/offload` target is skipped, so a second
   * pass never re-marks the same occurrence.
   *
   * @param events - the session log, in order.
   * @returns `{ targets, missing }` in `image/offload` shape.
   */
  function missingImageTargets(events) {

    const covered = new Set();
    for (const event of events) {
      if (event.type !== "image/offload") continue;
      for (const target of event.data?.targets ?? []) {
        if (Number.isSafeInteger(target?.seq)) covered.add(target.seq);
      }
    }
    const targets = [];
    let missing = 0;
    for (const event of events) {
      if (event.type !== "user/message" && event.type !== "tool/result") continue;
      if (covered.has(event.seq)) continue;
      const content = (event.data?.message ?? event.data)?.content;
      if (!Array.isArray(content)) continue;
      const imageIndexes = [];
      let imageIndex = 0;
      for (const block of content) {
        if (block?.type !== "image") continue;
        const path = imageObjectPath(block.attachment?.attachmentId);
        if (path === undefined || !existsSync(path)) imageIndexes.push(imageIndex);
        imageIndex += 1;
      }
      if (imageIndexes.length === 0) continue;
      targets.push({ seq: event.seq, imageIndexes });
      missing += imageIndexes.length;
    }
    return { targets, missing };
  }

  /**
   * Make a session usable whose log references images this machine cannot resolve.
   *
   * The vault mirrors session logs, not attachment objects, so a conversation
   * copied from another machine keeps its image references but not their bytes.
   * Identical bytes found inside the workspace are put back into the store first,
   * because that recovers the image exactly. Whatever is still missing is
   * represented by an `image/offload` event, DSH's own way to say "this image
   * cannot be sent": the projection turns it into text, so the rest of the
   * conversation keeps working instead of failing every turn.
   *
   * @param session - the session being entered.
   * @param events - its log, already resolved by the caller.
   * @param cwd - workspace root scanned for identical image files.
   */
  async function repairMissingImages(session, events, cwd) {
    if (typeof session?.append !== "function") return;
    if (missingImageTargets(events).targets.length === 0) return;
    await rehydrateImages(cwd, events);
    const { targets, missing } = missingImageTargets(events);
    if (targets.length === 0) return;
    try {
      session.append("image/offload", { targets });
      ctx.logger.warn(
        `dsh-vault: session "${session.id}" references ${missing} image(s) whose attachment data is not on this machine; ` +
          `marked them as offloaded so the conversation stays usable`,
      );
    } catch (error) {
      ctx.logger.warn(`dsh-vault: could not mark missing images in "${session.id}": ${String(error)}`);
    }
  }

  // ── workspace directories ─────────────────────────────────────────────────

  /**
   * A workspace's main directory, read from the workspace domain.
   *
   * DSH 0.4 replaced `Workspace.path` with `defaultEnvironmentId`: a workspace
   * record no longer stores a directory, and the directories live in the
   * domain's `environments` table, whose first resource is the main directory
   * (`ctx.workspaceRegistry.environments.mainDirectory(id)`). That read throws
   * `EnvironmentUnknownError` for an id the registry does not hold — a
   * workspace deleted while a pass is running is exactly that — so a record
   * with no readable directory is skipped instead of failing the pass.
   *
   * @param workspace - a workspace entity, or a stored workspace record.
   * @param label - what the warning names when the directory cannot be read.
   * @returns the main directory, or `undefined` when it has none.
   */
  function mainDirectoryOf(workspace, label = `workspace "${workspace?.title ?? workspace?.id ?? "?"}"`) {
    const environmentId = workspace?.defaultEnvironmentId;
    if (typeof environmentId !== "string" || environmentId.length === 0) return undefined;
    try {
      const directory = registry.environments.mainDirectory(environmentId);
      return typeof directory === "string" && directory.length > 0 ? directory : undefined;
    } catch (error) {
      ctx.logger.warn(`dsh-vault: cannot read the main directory of ${label}: ${String(error)}`);
      return undefined;
    }
  }

  /**
   * The first registered workspace whose main directory is `canonical`.
   *
   * Several workspaces may start in one directory since 0.4, so this is a scan
   * for the first match rather than a lookup by path; it performs no
   * persistence I/O and keeps the registry's display order.
   */
  function workspaceIn(canonical) {
    for (const candidate of registry.list()) {
      if (mainDirectoryOf(candidate) === canonical) return candidate;
    }
    return undefined;
  }

  // Per-session write serialization, so header creation and event appends
  // never interleave for the same session.
  const chains = new Map();
  function chainFor(sessionId, task) {
    const prior = chains.get(sessionId) ?? Promise.resolve();
    const next = prior.then(task, task);
    chains.set(sessionId, next.then(() => {}, () => {}));
    return next;
  }

  // 鈹€鈹€ mirror: write session logs + title into the workspace vault 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  function sessionCwd(session) {
    const cwd = session?.header?.cwd;
    return typeof cwd === "string" && cwd.length > 0 ? cwd : undefined;
  }

  function mirrorHeader(session) {
    const cwd = sessionCwd(session);
    if (cwd === undefined) return;
    noteFormatVersion(session.header);
    // Capture the log now, at publish time, not inside the queued write: an
    // event published between this hook and its turn on the chain is mirrored by
    // its own `session/event` task, and a snapshot taken later would write it a
    // second time.
    const events = sessionLog(session);
    chainFor(session.id, async () => {
      // Repair before the first request is built: a referenced image this machine
      // cannot resolve fails every turn until it is restored or marked
      // unavailable. Awaited here so the store is settled before any mirror write.
      if (events !== undefined) await repairMissingImages(session, events, cwd);
      try {
        const file = sessionFileFor(cwd, session.id);
        // Entering a session is the one moment its whole log is in memory
        // without an event having just published, so a record that does not
        // cover that log (missed events, or a rebuilt log resumed on top of an
        // older generation) is repaired here rather than left silently short.
        if (events === undefined) {
          // No readable log: creating a missing header is safe, rewriting from
          // an unknown log is not.
          await ensureSessionHeader(file, session.header);
        } else if (await recordMirrorsLog(file, events)) {
          await ensureSessionHeader(file, session.header);
        } else {
          await rewriteRecord(file, session.header, events);
        }
        await writeWorkspaceMeta(cwd, basename(cwd), { onlyIfMissing: true });
      } catch (error) {
        ctx.logger.warn(`dsh-vault: mirror header failed for "${session.id}": ${String(error)}`);
      }
    });
  }

  function mirrorEvents(session, events) {
    const cwd = sessionCwd(session);
    if (cwd === undefined || events.length === 0) return;
    noteFormatVersion(session.header);
    chainFor(session.id, async () => {
      try {
        const file = sessionFileFor(cwd, session.id);
        await ensureSessionHeader(file, session.header);
        await appendSessionEvents(file, events);
      } catch (error) {
        ctx.logger.warn(`dsh-vault: mirror append failed for "${session.id}": ${String(error)}`);
      }
    });
  }

  function mirrorSnapshot(session) {
    const cwd = sessionCwd(session);
    if (cwd === undefined) return;
    noteFormatVersion(session.header);
    // Capture before queuing for the same reason as `mirrorHeader`: the record
    // must reflect the session as it was when it was disposed.
    const events = sessionLog(session);
    chainFor(session.id, async () => {
      try {
        // Without a readable log the only safe action is to leave the record
        // alone: a "snapshot" of an unknown log would destroy what it holds.
        if (events === undefined) return;
        await rewriteRecord(sessionFileFor(cwd, session.id), session.header, events);
        await writeWorkspaceMeta(cwd, basename(cwd), { onlyIfMissing: true });
      } catch (error) {
        ctx.logger.warn(`dsh-vault: mirror snapshot failed for "${session.id}": ${String(error)}`);
      }
    });
  }

  // 鈹€鈹€ restore: import vault sessions + title into persistence/registry 鈹€鈹€鈹€鈹€鈹€

  const restoredPaths = new Set();
  const inflight = new Map();

  async function restoreWorkspace(cwd, options = {}) {
    const canonical = await canonicalOf(cwd);
    if (canonical === undefined) return { imported: 0, healed: 0, needsReplace: 0, unarchived: 0, title: undefined };
    // An explicit `/vault restore` re-scans a workspace the boot pass already
    // covered, so vault files copied in while the harness is running import
    // without a restart.
    if (options.force === true) restoredPaths.delete(canonical);
    if (restoredPaths.has(canonical)) return { imported: 0, healed: 0, needsReplace: 0, unarchived: 0, title: undefined };
    const prior = inflight.get(canonical);
    if (prior !== undefined) return prior;

    const observe = options.observe ?? createHeaderObserver();

    const run = (async () => {
      let imported = 0;
      const vaultMeta = await readWorkspaceMeta(canonical);
      const title =
        vaultMeta !== undefined && typeof vaultMeta.title === "string" && vaultMeta.title.trim() !== ""
          ? vaultMeta.title.trim()
          : undefined;

      let present = new Set();
      try {
        present = new Set((await observe.headers()).map((header) => header.id));
      } catch (error) {
        ctx.logger.warn(`dsh-vault: cannot list persisted sessions: ${String(error)}`);
      }

      const sessions = await listVaultSessions(canonical);

      let healed = 0;
      let needsReplace = 0;
      let unarchived = 0;
      if (canCreate) {
        await noteVaultFormatVersion(sessions);
        for (const { id, file } of sessions) {
          if (present.has(id)) {
            const outcome = await healFromRecord(id, file, options);
            healed += outcome.appended;
            if (outcome.needsReplace) needsReplace += 1;
            continue;
          }
          const snapshot = await readSessionFile(file);
          if (snapshot === undefined) {
            ctx.logger.warn(`dsh-vault: vault file for "${id}" has no readable header; skipping it`);
            continue;
          }
          if (snapshot.meta.id !== id) {
            ctx.logger.warn(
              `dsh-vault: vault file for "${id}" carries header id "${String(snapshot.meta.id)}"; skipping it`,
            );
            continue;
          }
          const plan = planReplay(snapshot.events);
          if (plan.reason !== undefined) {
            ctx.logger.warn(`dsh-vault: cannot restore session "${id}": ${plan.reason}`);
            continue;
          }
          if (plan.dropped > 0) {
            ctx.logger.warn(
              `dsh-vault: restoring session "${id}" up to seq ${plan.events.length - 1}: ` +
                `${plan.dropped} later event(s) are unreachable because its log has a hole`,
            );
          }
          try {
            const header = restorableHeader(snapshot.meta, canonical);
            // Resolve image attachments from identical workspace files before the
            // session exists, so a restore never has to degrade a recoverable image.
            await rehydrateImages(canonical, plan.events);
            await createStoredSession(header, plan.events);
            present.add(id);
            // Later workspaces in this pass share the observation, so they must
            // learn about this import without walking the session root again.
            observe.record(header);
            imported += 1;
            // A restored conversation that stays archived is invisible on every
            // grouping surface, which reads exactly like "the restore did nothing".
            if (await unarchiveIfArchived(id)) unarchived += 1;
          } catch (error) {
            ctx.logger.warn(`dsh-vault: import failed for session "${id}": ${String(error)}`);
          }
        }
      }

      // Ensure the workspace exists with the vaulted title (create-or-reuse).
      let workspace;
      try {
        workspace = await registry.create(canonical, title ?? basename(canonical));
        if (title !== undefined && workspace.title !== title) await workspace.setTitle(title);
      } catch (error) {
        ctx.logger.warn(`dsh-vault: workspace restore failed for "${canonical}": ${String(error)}`);
      }

      // Attach the vault sessions that persistence now holds (idempotent).
      if (workspace !== undefined) {
        for (const { id } of sessions) {
          if (!present.has(id)) continue;
          try {
            await workspace.attachSession(id);
          } catch (error) {
            ctx.logger.warn(`dsh-vault: attach failed for session "${id}": ${String(error)}`);
          }
          // An explicit `/vault restore` is a request to bring vaulted sessions
          // back into view, so it also lifts an archive the user (or a deleted
          // store entry) left behind. The boot pass only unarchives what it
          // imports, so a deliberate archive is never silently undone.
          if (options.unarchive === true && (await unarchiveIfArchived(id))) unarchived += 1;
        }
      }

      if (imported > 0) {
        ctx.logger.info(`dsh-vault: imported ${imported} session(s) from "${canonical}"`);
      }
      return { imported, healed, needsReplace, unarchived, title };
    })();

    inflight.set(canonical, run);
    try {
      return await run;
    } finally {
      inflight.delete(canonical);
      restoredPaths.add(canonical);
    }
  }

  async function syncWorkspace(cwd, options = {}) {
    const canonical = await canonicalOf(cwd);
    if (canonical === undefined) return;
    try {
      const workspace = workspaceIn(canonical);
      const title = workspace?.title ?? basename(canonical);
      await writeWorkspaceMeta(canonical, title);
      if (!canList || !canRead) return;
      const observe = options.observe ?? createHeaderObserver();
      const headers = await observe.headers();
      for (const header of headers) {
        if (typeof header.cwd !== "string") continue;
        const headerCwd = await canonicalOf(header.cwd);
        if (headerCwd !== canonical) continue;
        const file = sessionFileFor(canonical, header.id);
        if (options.force !== true && (await fileExists(file)) && !(await recordNeedsRepair(file, header.id))) continue;
        const snapshot = await readStoredSession(header.id);
        if (snapshot === undefined) continue;
        // Even the explicit export goes through the guard: persistence can be the
        // truncated side (a store that lost most of a conversation), and letting
        // that overwrite a longer record is the one mistake the vault must not
        // make. To deliberately accept the shorter log, delete the record first.
        await rewriteRecord(file, snapshot.meta, snapshot.events);
      }
    } catch (error) {
      ctx.logger.warn(`dsh-vault: export failed for "${cwd}": ${String(error)}`);
    }
  }

  /**
   * Every registered workspace's main directory, deduplicated.
   *
   * Several workspaces may start in one directory since DSH 0.4, and the vault
   * is keyed by directory, so a directory is restored or exported once even
   * when two workspaces name it.
   */
  function workspaceDirectories(label) {
    const directories = [];
    for (const workspace of registry.list()) {
      const directory = mainDirectoryOf(workspace, label(workspace));
      if (directory === undefined || directories.includes(directory)) continue;
      directories.push(directory);
    }
    return directories;
  }

  async function restoreAll(options = {}) {
    const paths = workspaceDirectories((workspace) => `workspace "${workspace.title}"`);
    const observe = options.observe ?? createHeaderObserver();
    const results = [];
    for (const path of paths) results.push(await restoreWorkspace(path, { ...options, observe }));
    return results;
  }

  async function exportAll(options = {}) {
    const paths = workspaceDirectories((workspace) => `workspace "${workspace.title}" while exporting`);
    const observe = options.observe ?? createHeaderObserver();
    for (const path of paths) await syncWorkspace(path, { ...options, observe });
    return paths.length;
  }

  /**
   * React to a durable workspace write: restore the directory's vault, then
   * propagate the authoritative registry title into it.
   *
   * DSH 0.4 removed `path` from the stored workspace record (the workspace
   * domain is version 3: `{ title, defaultEnvironmentId, sessionIds }`, with
   * directories in the domain's `environments` table), so the directory is
   * resolved from the record's `defaultEnvironmentId`.
   *
   * Creation and a directory change both write the environment, and the
   * registry stores the environment *before* the workspace record so that a
   * listener of the workspace write can already read it — which is what makes
   * the `environments` put the event that announces a workspace at a new
   * directory. Renames write only the workspace record, so that put is matched
   * by key as well: `change.key` is the environment id, and a workspace naming
   * it is the one to sync.
   *
   * The vault pass is gated exactly as before: it runs when the directory is
   * not already being restored and was not restored in this process, so the
   * boot pass and a rename-triggered sync do not re-import.
   */
  function onDomainChanged(change) {
    if (change?.domain !== "workspace") return;
    if (change?.operation !== "put") return;

    let path;
    if (change.table === "environments") {
      // A new environment, or new resources for an existing one: read the main
      // directory from the committed record rather than from the event value.
      const key = change.key;
      if (typeof key !== "string") return;
      let owner;
      for (const candidate of registry.list()) {
        if (candidate.defaultEnvironmentId === key) owner = candidate;
      }
      path = mainDirectoryOf(owner ?? { defaultEnvironmentId: key }, `environment "${key}"`);
    } else if (change.table === "workspaces") {
      // A rename (or any other record write): resolve the directory the record
      // names. A record without a readable environment is not actionable.
      path = mainDirectoryOf(change.value, `workspace "${change.key ?? "?"}"`);
    } else {
      return;
    }
    if (path === undefined) return;

    void (async () => {
      const canonical = await canonicalOf(path);
      if (canonical === undefined) return;
      if (!inflight.has(canonical) && !restoredPaths.has(canonical)) {
        await restoreWorkspace(canonical);
      }
      // Propagate the authoritative registry title to the vault (covers renames).
      const workspace = workspaceIn(canonical);
      if (workspace !== undefined) {
        await writeWorkspaceMeta(canonical, workspace.title).catch(() => {});
      }
    })();
  }

  // 鈹€鈹€ /vault command 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  async function statusText() {
    const lines = [];
    const workspaces = registry.list();
    lines.push(`Vaulted workspaces: ${workspaces.length}`);
    for (const workspace of workspaces) {
      const directory = mainDirectoryOf(workspace, `workspace "${workspace.title}"`);
      if (directory === undefined) {
        lines.push(`- ${workspace.title} — main directory unavailable`);
        continue;
      }
      const sessions = await listVaultSessions(directory);
      lines.push(`- ${workspace.title} (${directory}) — ${sessions.length} session(s)`);
    }
    if (workspaces.length === 0) {
      lines.push("No workspaces are registered yet. Open a folder as a workspace to vault it.");
    }
    return { kind: "success", text: lines.join("\n") };
  }

  async function runCommand(invocation) {
    const input = (invocation.rawInput ?? "").trim().toLowerCase();
    if (input === "" || input === "status") return await statusText();
    if (input === "help") return { kind: "success", text: HELP };
    if (input === "restore") {
      const results = await restoreAll({ force: true, unarchive: true });
      const total = results.reduce((sum, result) => sum + result.imported, 0);
      const repaired = results.reduce((sum, result) => sum + (result.healed ?? 0), 0);
      const divergent = results.reduce((sum, result) => sum + (result.needsReplace ?? 0), 0);
      const lifted = results.reduce((sum, result) => sum + (result.unarchived ?? 0), 0);
      const parts = [];
      if (total > 0) parts.push(`Restored ${total} session(s) from workspace vaults.`);
      if (repaired > 0) parts.push(`Repaired ${repaired} stored event(s) that a vault record covered but the store was missing.`);
      if (lifted > 0) parts.push(`Unarchived ${lifted} session(s) so they are visible again.`);
      if (divergent > 0) {
        parts.push(
          `${divergent} stored session(s) diverged from their vault record and must be rebuilt: ` +
            `delete ${divergent === 1 ? "it" : "them"} in DSH and run /vault restore again (the log names ${divergent === 1 ? "it" : "them"}).`,
        );
      }
      return {
        kind: "success",
        text: parts.length > 0 ? parts.join(" ") : "No new sessions to restore.",
      };
    }
    if (input === "export") {
      const count = await exportAll({ force: true });
      return { kind: "success", text: `Exported vault files for ${count} workspace(s).` };
    }
    if (input === "update") {
      const result = await updateCheck.checkNow({ manual: true });
      return {
        kind: result.status === "error" ? "error" : "success",
        text: describeCheckResult(result, "dsh-vault"),
      };
    }
    return { kind: "error", text: USAGE };
  }

  ctx.effect(() => {
    const offEvent = ctx.on("session/event", (session, event) => mirrorEvents(session, [event]));
    const offCreated = ctx.on("session/created", (session) => mirrorHeader(session));
    const offDisposed = ctx.on("session/disposed", (session) => mirrorSnapshot(session));
    const offDomain = ctx.on("domain/changed", onDomainChanged);
    const disposeCommand = ctx.commands.register({
      name: "vault",
      description: "portable workspace vault: session logs + title saved into the workspace folder",
      input: { hint: "status | restore | export | help" },
      handler: (invocation) => runCommand(invocation),
    });

    // Boot: restore known workspaces first (apply vault titles), then export
    // current state back to the vault (backfill sessions created before the
    // plugin was installed). Both phases share one observation of the stored
    // headers, so a profile with many workspaces does not re-walk the session
    // root for each of them.
    void (async () => {
      try {
        const observe = createHeaderObserver();
        const initial = registry.list();
        for (const workspace of initial) {
          const directory = mainDirectoryOf(workspace, `workspace "${workspace.title}" at boot`);
          if (directory !== undefined) await restoreWorkspace(directory, { observe });
        }
        for (const workspace of registry.list()) {
          const directory = mainDirectoryOf(workspace, `workspace "${workspace.title}" at boot`);
          if (directory !== undefined) await syncWorkspace(directory, { observe });
        }
      } catch (error) {
        ctx.logger.warn(`dsh-vault: boot restore failed: ${String(error)}`);
      }
    })();

    return () => {
      offEvent();
      offCreated();
      offDisposed();
      offDomain();
      disposeCommand();
      updateCheck.dispose();
    };
  });
}

export { apply, inject, name };
