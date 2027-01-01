import type { ImageReference } from "@mikan-utsushi/contracts";
import type { PiCompletionClient } from "@mikan-utsushi/model-provider";
import { describeImage, REJECTED_IMAGE } from "./describe-image";

export type StoredImage = { description: string | null; quoted?: true };
export type TurnImage = StoredImage | ImageReference;
function isPendingImage(value: unknown): value is ImageReference {
  return !!value && typeof value === "object" && "url" in value && typeof value.url === "string";
}

function stored(image: TurnImage, description: string | null): StoredImage {
  return image.quoted ? { description, quoted: true } : { description };
}

// Only an interrupted turn from the earlier, blocking implementation has this snapshot.
export const PENDING_IMAGES = JSON.stringify({ pendingImages: true });
export const IMAGE_BUDGET_MS = 45_000;
const PER_IMAGE_MS = 15_000;
const CONCURRENCY = 4;

function pendingSlots(sql: SqlStorage, turnId: number) {
  const rows = sql.exec<{ id: number; images_json: string }>(
    "SELECT id, images_json FROM qq_messages WHERE turn_id=? AND direction='inbound' AND images_json!='[]' ORDER BY batch_position",
    turnId,
  ).toArray();
  return rows.flatMap(row => {
    const images: unknown[] = JSON.parse(row.images_json);
    return images.flatMap((image, index) =>
      isPendingImage(image) ? [{ id: row.id, index, image }] : []);
  });
}

function saveSlot(sql: SqlStorage, slot: ReturnType<typeof pendingSlots>[number], description: string | null) {
  const path = `$[${slot.index}]`;
  return sql.exec(`UPDATE qq_messages SET images_json=json_set(images_json, ?, json(?))
    WHERE id=? AND json_extract(images_json, ?) = ?`,
    path, JSON.stringify(stored(slot.image, description)), slot.id, path + ".url", slot.image.url).rowsWritten;
}

export function discardPendingImages(sql: SqlStorage, turnId: number) {
  for (const slot of pendingSlots(sql, turnId)) saveSlot(sql, slot, null);
}

// Called in the same transaction that makes the messages visible. A crash
// cannot leave an unscheduled batch or cause a finished QQ reply to be retried.
export function scheduleImageDescriptions(sql: SqlStorage, turnId: number, now: number) {
  if (!pendingSlots(sql, turnId).length) return;
  sql.exec("INSERT OR IGNORE INTO qq_image_jobs(turn_id,deadline_at) VALUES(?,?)", turnId, now + IMAGE_BUDGET_MS);
}

async function describeBefore(client: PiCompletionClient, url: string, deadline: number) {
  const remaining = Math.min(PER_IMAGE_MS, deadline - Date.now());
  if (remaining <= 0) return null;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(null); }, remaining);
    });
    return await Promise.race([describeImage(client, url, controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function nextImageJob(sql: SqlStorage) {
  return sql.exec<{ turn_id: number; deadline_at: number; model: string; vision_enabled: number }>(
    `SELECT j.turn_id,j.deadline_at,a.model,a.vision_enabled FROM qq_image_jobs j
     JOIN qq_turns t ON t.id=j.turn_id
     JOIN qq_attempts a ON a.turn_id=t.id AND a.attempt=t.attempt_count
     ORDER BY j.turn_id LIMIT 1`,
  ).toArray()[0];
}

export function expireImageFallbacks(sql: SqlStorage): number | null {
  sql.exec("DELETE FROM qq_image_fallbacks WHERE expires_at<=?", Date.now());
  return sql.exec<{ deadline: number | null }>("SELECT MIN(expires_at) AS deadline FROM qq_image_fallbacks").one().deadline;
}

// Only the description goes into the message. Finishing one image before a
// restart leaves that slot intact, even if others in this album are unfinished.
export async function describeTurnImages(
  sql: SqlStorage, job: NonNullable<ReturnType<typeof nextImageJob>>, client?: PiCompletionClient,
) {
  const pending = pendingSlots(sql, job.turn_id);
  const jobs = pending.values();
  async function processImages() {
    for (const slot of jobs) {
      const description = client ? await describeBefore(client, slot.image.url, job.deadline_at) : null;
      const saved = saveSlot(sql, slot, description === REJECTED_IMAGE ? null : description);
      if (saved && client && description === null && job.deadline_at > Date.now()) {
        sql.exec("INSERT OR REPLACE INTO qq_image_fallbacks(message_id,position,url,expires_at) VALUES(?,?,?,?)",
          slot.id, slot.index, slot.image.url, job.deadline_at);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, processImages));
  sql.exec("DELETE FROM qq_image_jobs WHERE turn_id=?", job.turn_id);
}

type PictureSource = { id: number; images_json: string; deadline_at: number | null };

// Never use a legacy URL just because it exists. A missing description can
// use a link only until the original job's deadline, including on a restart.
function sourcePictures(sql: SqlStorage, row: PictureSource, quoted: boolean): TurnImage[] {
  const images: unknown[] = JSON.parse(row.images_json);
  const now = Date.now();
  const fresh = row.deadline_at !== null && row.deadline_at > now;
  const fallbacks = sql.exec<{ position: number; url: string }>(
    "SELECT position,url FROM qq_image_fallbacks WHERE message_id=? AND expires_at>?", row.id, now,
  ).toArray();
  const result = images.slice(0, 10).map((image, index): TurnImage => {
    const source = quoted ? { quoted: true as const } : {};
    const description = image && typeof image === "object" && "description" in image
      && typeof image.description === "string" ? image.description.trim() : "";
    if (description) return { description, ...source };
    if (fresh && isPendingImage(image) && image.url.trim()) return { url: image.url, ...source };
    const fallback = fallbacks.find(link => link.position === index);
    if (fallback) return { url: fallback.url, ...source };
    return { description: null, ...source };
  });
  return result.some(image => "url" in image || image.description) ? result : [];
}

// For an unquoted follow-up, use only the sender's latest album in the
// immediately preceding chat batch. A bot reply may separate it from the question.
export function immediatePictures(sql: SqlStorage, userId: string): TurnImage[] {
  const row = sql.exec<PictureSource>(
    `SELECT m.id,m.images_json,j.deadline_at FROM qq_messages m
     JOIN qq_turns t ON t.id=m.turn_id
     LEFT JOIN qq_image_jobs j ON j.turn_id=m.turn_id
     WHERE m.turn_id=(SELECT turn_id FROM qq_messages WHERE direction='inbound' AND status='visible' ORDER BY id DESC LIMIT 1)
       AND m.direction='inbound' AND m.status='visible' AND m.user_id=? AND m.images_json!='[]'
       AND t.settled_at>?
     ORDER BY m.batch_position DESC LIMIT 1`,
    userId, Date.now() - IMAGE_BUDGET_MS,
  ).toArray()[0];
  return row ? sourcePictures(sql, row, false) : [];
}

// Never guess the source by filename or by quoted text.
export function resolveTurnImages(
  sql: SqlStorage, messageRowId: number, images: readonly TurnImage[], refIndex?: string, messageId?: string | null,
): readonly TurnImage[] {
  if (!refIndex && !messageId) return images;
  const rows = sql.exec<PictureSource>(
    `SELECT m.id,m.images_json,j.deadline_at FROM qq_messages m LEFT JOIN qq_image_jobs j ON j.turn_id=m.turn_id
     WHERE m.direction='inbound' AND m.status='visible'
       AND ${refIndex ? "m.quote_reference_id" : "m.platform_message_id"}=? LIMIT 2`, refIndex || messageId!,
  ).toArray();
  if (rows.length !== 1) return images;
  const saved = sourcePictures(sql, rows[0]!, true);
  if (!saved.length) return images;
  const quoted = images.filter(image => image.quoted);
  if (!quoted.length) return [...images, ...saved];
  // An ambiguous subset of an album cannot safely be paired by position.
  if (quoted.length !== saved.length) return images;
  let slot = 0;
  return images.map((image, index) => {
    if (!image.quoted) return image;
    const previous = saved[slot++]!;
    if (("description" in previous && !previous.description) || ("description" in image && image.description)) return image;
    // Keep the background read on the original row only. If QQ supplied a
    // refreshed link, prefer that for this request while the description runs.
    if (isPendingImage(image)) {
      saveSlot(sql, { id: messageRowId, index, image }, null);
      if (isPendingImage(previous)) return image;
    }
    return previous;
  });
}
