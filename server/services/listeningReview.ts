import { createHash, randomUUID } from 'node:crypto';
import type { DbClient } from '../db/database.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  validIntervals,
  type ListeningReview,
  type ReviewSegment,
  type TimeRange,
  type ReviewCue,
} from '../../shared/listeningReview.js';
import { validatePaperForPublish } from './workbenchService.js';

const range = z.object({ startMs: z.number().int(), endMs: z.number().int() });
const patch = range.extend({
  revision: z.string(),
  id: z.string(),
  editor: z.string().trim().min(1).max(80),
  cues: z.array(range.extend({ id: z.string() })),
  verify: z.boolean(),
  linkEdges: z.boolean().default(false),
  revokeStop: z.boolean().default(false),
  candidateMs: z.number().int().positive().optional(),
  stopMs: z.number().int().positive().optional(),
});

async function readReview(db: DbClient, paperId: string): Promise<ListeningReview | null> {
  const raw = (await db.queryOne('SELECT full_audio_json FROM papers WHERE paper_id=$1', [paperId]))?.full_audio_json;
  if (!raw) return null;
  let audio: Record<string, unknown>;
  try {
    const parsed = JSON.parse(String(raw));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    audio = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!Number.isFinite(Number(audio.durationMs)) || Number(audio.durationMs) <= 0) return null;
  const rows = await db.query('SELECT * FROM listening_segments WHERE paper_id=$1 ORDER BY start_ms', [paperId]);
  const segmentIds = rows.map((row) => String(row.segment_id));
  const itemRows = segmentIds.length
    ? await db.query(
        'SELECT segment_id,printed_no,payload_json FROM items WHERE segment_id = ANY($1::text[]) ORDER BY paper_order ASC',
        [segmentIds],
      )
    : [];
  const cueRows = segmentIds.length
    ? await db.query(
        'SELECT * FROM listening_cues WHERE segment_id = ANY($1::text[]) ORDER BY segment_id,order_index',
        [segmentIds],
      )
    : [];
  const itemsBySegment = new Map<string, Array<{ no: number; ids: string[] | undefined }>>();
  for (const i of itemRows) {
    const sid = String(i.segment_id);
    const parsed = JSON.parse(String(i.payload_json ?? '{}')) as { evidenceCueIds?: string[] };
    const list = itemsBySegment.get(sid) ?? [];
    list.push({ no: Number(i.printed_no), ids: parsed.evidenceCueIds });
    itemsBySegment.set(sid, list);
  }
  const cuesBySegment = new Map<string, Array<Record<string, unknown>>>();
  for (const c of cueRows) {
    const sid = String(c.segment_id);
    const list = cuesBySegment.get(sid) ?? [];
    list.push(c);
    cuesBySegment.set(sid, list);
  }
  const segments = rows.map((row) => {
    const sid = String(row.segment_id);
    const items = itemsBySegment.get(sid) ?? [];
    const cues = (cuesBySegment.get(sid) ?? []).map((c) => ({
      id: String(c.cue_id),
      kind: c.kind as ReviewCue['kind'],
      text: String(c.text),
      startMs: Number(c.start_ms),
      endMs: Number(c.end_ms),
      evidenceFor: items.filter((item) => item.ids?.includes(String(c.cue_id))).map((item) => item.no),
    }));
    return {
      id: sid,
      startMs: Number(row.start_ms),
      endMs: Number(row.end_ms),
      cues,
      verified: row.timing_source === 'human_verified' && row.review_state === 'reviewed',
      blocked: row.review_state === 'blocked' || audio.reviewState === 'blocked',
    };
  });
  const history = await db.query(`SELECT r.created_at AS date,r.editor,r.reason FROM material_revisions r
    JOIN materials m ON m.material_id=r.material_id WHERE m.paper_id=$1 AND r.reason LIKE '听校 %'
    ORDER BY r.created_at DESC LIMIT 12`, [paperId]) as ListeningReview['history'];
  const revision = createHash('sha256')
    .update(JSON.stringify([raw, segments, history]))
    .digest('hex');
  return {
    revision,
    durationMs: Number(audio.durationMs),
    candidateMs: typeof audio.candidateMs === 'number' ? audio.candidateMs : null,
    stopMs: audio.stopWritingVerified && typeof audio.stopWritingAtMs === 'number' ? audio.stopWritingAtMs : null,
    segments,
    history,
  };
}

export function registerListeningReview(app: FastifyInstance, db: DbClient) {
  const url = '/api/workbench/:paperId/listening';
  app.get<{ Params: { paperId: string } }>(url, async (req, reply) => {
    const review = await readReview(db, req.params.paperId);
    if (!review) return reply.code(404).send({ message: '未找到整轨音频或音频登记信息。' });
    return reply.header('Cache-Control', 'no-store').send(review);
  });

  app.patch<{ Params: { paperId: string } }>(url, async (req, reply) => {
    const parsed = patch.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ message: '请填写校对人并使用整数毫秒。' });
    const d = parsed.data;
    const { paperId } = req.params;
    return await db.withTransaction(async (tx) => {
      const review = await readReview(tx, paperId);
      if (!review || review.revision !== d.revision)
        return reply.code(409).send({ message: '时间轴已更新，请重新加载核对。' });
      const idx = review.segments.findIndex((s) => s.id === d.id);
      const seg = review.segments[idx];
      const last = idx === review.segments.length - 1;
      if (
        !seg ||
        seg.blocked ||
        seg.cues.length !== d.cues.length ||
        d.cues.some((c, i) => c.id !== seg.cues[i].id)
      )
        return reply.code(409).send({ message: '段落已锁定或字幕清单不一致。' });
      const changes = [{ before: seg, after: d }];
      const timeline = [...review.segments] as TimeRange[];
      timeline[idx] = d;
      if (d.linkEdges) {
        for (const side of [-1, 1]) {
          const neighbor = review.segments[idx + side];
          const edge = side < 0 ? 'startMs' : 'endMs';
          const opposite = side < 0 ? 'endMs' : 'startMs';
          if (!neighbor || neighbor[opposite] !== seg[edge] || d[edge] === seg[edge]) continue;
          if (neighbor.blocked) return reply.code(409).send({ message: '相邻段已锁定。' });
          const adjacent = JSON.parse(JSON.stringify(neighbor)) as ReviewSegment;
          const boundary = side < 0 ? adjacent.cues.at(-1) : adjacent.cues[0];
          if (boundary && boundary[opposite] === seg[edge]) boundary[opposite] = d[edge];
          adjacent[opposite] = d[edge];
          timeline[idx + side] = adjacent;
          changes.push({
            before: neighbor,
            after: {
              ...adjacent,
              editor: d.editor,
              revision: d.revision,
              verify: false,
              linkEdges: true,
              revokeStop: false,
            },
          });
        }
      }
      const confirmed = d.stopMs ?? (d.revokeStop ? null : review.stopMs);
      if (
        last &&
        confirmed &&
        d.cues.length &&
        (confirmed < d.cues.at(-1)!.endMs || (d.candidateMs !== undefined && d.candidateMs !== confirmed))
      ) {
        return reply.code(409).send({ message: '请重新确认或明确撤销原停笔点。' });
      }
      if (
        !validIntervals(timeline, 0, review.durationMs) ||
        changes.some(({ after }) => !validIntervals(after.cues, after.startMs, after.endMs)) ||
        (d.candidateMs !== undefined && (!last || d.candidateMs > review.durationMs)) ||
        (d.stopMs !== undefined &&
          (!last || !d.verify || d.stopMs < d.cues.at(-1)!.endMs || d.stopMs > review.durationMs))
      )
        return reply.code(400).send({ message: '请检查片段范围、字幕顺序及停笔点，不得重叠或越界。' });

      const now = new Date().toISOString();
      for (const { before, after } of changes) await persistTiming(tx, before, after, review.stopMs, now);
      if (last) {
        const audio = JSON.parse(
          String((await tx.queryOne('SELECT full_audio_json FROM papers WHERE paper_id=$1', [paperId]))!.full_audio_json),
        );
        Object.assign(audio, {
          candidateMs: confirmed ?? d.candidateMs ?? review.candidateMs ?? review.stopMs,
          stopWritingAtMs: confirmed,
          stopWritingVerified: confirmed !== null,
          reviewState: confirmed ? 'reviewed' : 'draft',
        });
        await tx.execute('UPDATE papers SET full_audio_json=$1 WHERE paper_id=$2', [JSON.stringify(audio), paperId]);
      }
      await validatePaperForPublish(tx, paperId);
      return await readReview(tx, paperId);
    });
  });
}

async function persistTiming(
  db: DbClient,
  seg: ReviewSegment,
  d: z.infer<typeof patch>,
  stopMs: number | null,
  now: string,
) {
  const row = (await db.queryOne(`SELECT m.material_id,m.transcript_version FROM materials m
        JOIN listening_segments s ON s.section_material_id=m.material_id WHERE s.segment_id=$1`, [d.id]))!;
  const version = Number(row.transcript_version);
  // Carry the pre-verification mapping across repeated reviews and restore it on draft.
  const previous = await db.queryOne(`SELECT before_json FROM material_revisions WHERE material_id=$1
    AND reason LIKE '听校 %' AND (after_json::jsonb ->> 'id')=$2 ORDER BY to_version DESC LIMIT 1`, [row.material_id, d.id]);
  const prior = JSON.parse(String(previous?.before_json ?? '{}')).draftMapping ?? {};
  const items = await db.query('SELECT item_id,audio_mapping FROM items WHERE segment_id=$1', [d.id]);
  const draftMapping = Object.fromEntries(
    items.map(({ item_id, audio_mapping }) => [
      String(item_id),
      audio_mapping === 'verified' ? (prior[String(item_id)] ?? 'verify_listed') : audio_mapping,
    ]),
  );
  const reason =
    '听校 ' + d.id + (d.verify ? ' · 人工确认' : ' · 保存草稿') + (d.stopMs ? ' · 停笔 ' + d.stopMs + ' ms' : '');
  await db.execute(`INSERT INTO material_revisions
        (revision_id,material_id,from_version,to_version,editor,reason,before_json,after_json,created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [randomUUID(), row.material_id, version, version + 1, d.editor, reason, JSON.stringify({ segment: seg, stopMs, draftMapping }), JSON.stringify(d), now]);
  await db.execute('UPDATE materials SET transcript_version=transcript_version+1 WHERE material_id=$1', [row.material_id]);
  await db.execute(`UPDATE listening_segments SET start_ms=$1,end_ms=$2,track_offset_ms=$3,timing_source=$4,review_state=$5,updated_at=$6
        WHERE segment_id=$7`, [d.startMs, d.endMs, d.startMs, d.verify ? 'human_verified' : 'auto_aligned', d.verify ? 'reviewed' : 'draft', now, d.id]);
  if (d.cues.length > 0) {
    await db.execute(
      `UPDATE listening_cues c
          SET start_ms = x.start_ms, end_ms = x.end_ms
         FROM unnest($1::text[], $2::bigint[], $3::bigint[]) AS x(cue_id, start_ms, end_ms)
        WHERE c.cue_id = x.cue_id AND c.segment_id = $4`,
      [d.cues.map((c) => c.id), d.cues.map((c) => c.startMs), d.cues.map((c) => c.endMs), d.id],
    );
  }
  if (items.length > 0) {
    await db.execute(
      `UPDATE items i
          SET audio_mapping = x.audio_mapping, updated_at = $3
         FROM unnest($1::text[], $2::text[]) AS x(item_id, audio_mapping)
        WHERE i.item_id = x.item_id
          AND i.audio_mapping IN ('verify_listed','verified','verify_shared_or_missing')`,
      [
        items.map((item) => String(item.item_id)),
        items.map((item) => (d.verify ? 'verified' : String(draftMapping[String(item.item_id)]))),
        now,
      ],
    );
  }
}
