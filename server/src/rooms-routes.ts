import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SessionUser } from './auth.js';
import { one, pool, query } from './db.js';

/**
 * 复试房间工作流：报到（核人）→ 候场 → 入场（真实准入）→ 评委入口 / 评分。
 *
 * 权限与准入模型：
 * - reception（接待员）：只能办理报到/候场/换房确认/入场，工作台接口不返回任何试演材料或评分；
 * - judge（评委）：待办列表只列已入场场次；试演证据接口在 appointments.status='admitted' 后才放行；
 * - 预约房号 room_id 只是计划；current_room_id 才是实际房间，临时换房须经 room_change_requests
 *   由接待确认后才改写；
 * - uq_room_admitted_one 部分唯一索引 + 服务端占用检查共同保证一间房同时只许一位候选人入场。
 */

const DIM_KEYS = ['body', 'rhythm', 'expression', 'fit'] as const;
export const SCORE_DIMENSIONS: Record<(typeof DIM_KEYS)[number], string> = {
  body: '身段动作',
  rhythm: '节奏控制',
  expression: '眼神神态',
  fit: '角色契合',
};

const APPT_SELECT = `
  SELECT a.*, r.code AS room_code, r.name AS room_name,
         cr.code AS current_room_code, cr.name AS current_room_name,
         u.username AS candidate_username, u.display_name AS candidate_name,
         s.version AS sub_version, s.status AS sub_status,
         ro.name AS role_name
  FROM appointments a
  JOIN interview_rooms r ON r.id = a.room_id
  JOIN interview_rooms cr ON cr.id = a.current_room_id
  JOIN users u ON u.id = a.candidate_id
  JOIN submissions s ON s.id = a.submission_id
  JOIN roles ro ON ro.key = s.role_key
`;

const CHANGE_SELECT = `
  SELECT c.*, fr.code AS from_room_code, fr.name AS from_room_name,
         tr.code AS to_room_code, tr.name AS to_room_name
  FROM room_change_requests c
  JOIN interview_rooms fr ON fr.id = c.from_room_id
  JOIN interview_rooms tr ON tr.id = c.to_room_id
`;

function roomJson(r: any) {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    note: r.note,
    sortOrder: r.sort_order,
    active: r.active,
    occupant: r.occ_id
      ? {
          appointmentId: r.occ_id,
          status: r.occ_status,
          candidateName: r.occ_candidate_name,
          admittedAt: r.occ_admitted_at,
        }
      : null,
  };
}

function appointmentJson(a: any) {
  return {
    id: a.id,
    status: a.status,
    scheduledAt: a.scheduled_at,
    plannedRoom: { id: a.room_id, code: a.room_code, name: a.room_name },
    currentRoom: {
      id: a.current_room_id,
      code: a.current_room_code,
      name: a.current_room_name,
    },
    roomChanged: a.room_id !== a.current_room_id,
    candidate: {
      id: a.candidate_id,
      username: a.candidate_username,
      displayName: a.candidate_name,
    },
    submission: {
      id: a.submission_id,
      roleName: a.role_name,
      version: a.sub_version,
      status: a.sub_status,
    },
    checkedInAt: a.checked_in_at,
    waitingAt: a.waiting_at,
    admittedAt: a.admitted_at,
    checkedInBy: a.checked_in_by,
    admittedBy: a.admitted_by,
  };
}

function changeJson(c: any) {
  return {
    id: c.id,
    appointmentId: c.appointment_id,
    fromRoom: { id: c.from_room_id, code: c.from_room_code, name: c.from_room_name },
    toRoom: { id: c.to_room_id, code: c.to_room_code, name: c.to_room_name },
    status: c.status,
    reason: c.reason,
    requestedBy: c.requested_by,
    confirmedBy: c.confirmed_by,
    createdAt: c.created_at,
    confirmedAt: c.confirmed_at,
  };
}

function evidenceJson(e: any) {
  return {
    id: e.id,
    seq: e.seq,
    kind: e.kind,
    title: e.title,
    timeSec: e.time_sec,
    frameNo: e.frame_no,
    imageUrl: `/media/${e.image_path}`,
  };
}

function scoreJson(sc: any) {
  return {
    id: sc.id,
    appointmentId: sc.appointment_id,
    judgeId: sc.judge_id,
    judgeName: sc.judge_name ?? null,
    overallScore: sc.overall_score,
    dimensions: sc.dimensions,
    basisText: sc.basis_text,
    basisEvidenceId: sc.basis_evidence_id,
    basisSnapshot: sc.basis_snapshot ?? {},
    createdAt: sc.created_at,
    updatedAt: sc.updated_at,
  };
}

async function loadAppointment(id: string) {
  return one<any>(`${APPT_SELECT} WHERE a.id = $1`, [id]);
}

/** 目标房间当前是否有处于 报到/候场/入场 状态的候选人（一间房同时只许一位）。 */
async function activeOccupant(roomId: string, excludeApptId?: string) {
  return one<any>(
    `SELECT a.id, a.status, u.display_name AS candidate_name, r.code AS room_code
       FROM appointments a
       JOIN users u ON u.id = a.candidate_id
       JOIN interview_rooms r ON r.id = a.current_room_id
      WHERE a.current_room_id = $1
        AND a.status IN ('checked_in','waiting','admitted')
        ${excludeApptId ? 'AND a.id <> $2' : ''}
      ORDER BY CASE a.status WHEN 'admitted' THEN 3 WHEN 'waiting' THEN 2 ELSE 1 END DESC
      LIMIT 1`,
    excludeApptId ? [roomId, excludeApptId] : [roomId],
  );
}

export function registerRoomRoutes(app: FastifyInstance) {
  const requireUser = (req: FastifyRequest, reply: FastifyReply): SessionUser | null => {
    if (!req.user) {
      reply.code(401).send({ error: '未登录' });
      return null;
    }
    return req.user;
  };
  const requireRole = (
    req: FastifyRequest,
    reply: FastifyReply,
    role: SessionUser['role'],
  ): SessionUser | null => {
    const u = requireUser(req, reply);
    if (!u) return null;
    if (u.role !== role) {
      reply.code(403).send({ error: role === 'reception' ? '仅接待员可办理' : '仅评委可操作' });
      return null;
    }
    return u;
  };

  // ---------- 房间目录（登录即可见，不含任何试演材料） ----------
  app.get('/api/rooms', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const rows = await query(
      `SELECT r.*, occ.id AS occ_id, occ.status AS occ_status, occ.admitted_at AS occ_admitted_at,
              u.display_name AS occ_candidate_name
         FROM interview_rooms r
         LEFT JOIN LATERAL (
           SELECT a.* FROM appointments a
            WHERE a.current_room_id = r.id
              AND a.status IN ('checked_in','waiting','admitted')
            ORDER BY CASE a.status WHEN 'admitted' THEN 3 WHEN 'waiting' THEN 2 ELSE 1 END DESC,
                     a.updated_at DESC
            LIMIT 1
         ) occ ON true
         LEFT JOIN users u ON u.id = occ.candidate_id
        WHERE r.active = true
        ORDER BY r.sort_order, r.code`,
    );
    return { rooms: rows.map(roomJson) };
  });

  // ---------- 房间入口：评委/任何人按房间号进入，门禁状态由“真实入场”决定 ----------
  app.get('/api/rooms/:roomId/entry', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const { roomId } = req.params as { roomId: string };
    const room = await one<any>('SELECT * FROM interview_rooms WHERE id = $1', [roomId]);
    if (!room) return reply.code(404).send({ error: '房间不存在' });
    const a = await one<any>(
      `${APPT_SELECT}
       WHERE a.current_room_id = $1 AND a.status <> 'cancelled'
       ORDER BY CASE a.status WHEN 'admitted' THEN 4 WHEN 'waiting' THEN 3
                              WHEN 'checked_in' THEN 2 ELSE 1 END DESC,
                a.scheduled_at DESC
       LIMIT 1`,
      [roomId],
    );
    const admitted = a?.status === 'admitted';
    // 锁定响应刻意不含 evidence / 媒体 URL / 评分等任何候选正文。
    return {
      room: roomJson({ ...room,
        occ_id: admitted ? a.id : null, occ_status: admitted ? a.status : null,
        occ_admitted_at: admitted ? a.admitted_at : null,
        occ_candidate_name: admitted ? a.candidate_name : null }),
      appointment: a ? appointmentJson(a) : null,
      gate: admitted
        ? { materialsAvailable: true, reason: 'admitted', reviewUrl: `/room-review/${a.id}` }
        : {
            materialsAvailable: false,
            reason: a ? `not_admitted:${a.status}` : 'no_appointment',
            reviewUrl: null,
          },
    };
  });

  // ---------- 接待工作台：两房预约/报到/候场/入场总览（绝不携带评委资料） ----------
  app.get('/api/rooms/reception/board', async (req, reply) => {
    const u = requireRole(req, reply, 'reception');
    if (!u) return;
    const rooms = await query<any>('SELECT * FROM interview_rooms ORDER BY sort_order, code');
    const appts = await query<any>(`${APPT_SELECT} ORDER BY a.scheduled_at, a.id`);
    const changes = await query<any>(`${CHANGE_SELECT} ORDER BY c.created_at, c.id`);
    const latestChange = new Map<string, any>();
    for (const c of changes) latestChange.set(c.appointment_id, c);
    return {
      receptionist: { id: u.id, displayName: u.displayName },
      rooms: rooms.map(roomJson),
      appointments: appts.map((a) => ({
        ...appointmentJson(a),
        latestChange: latestChange.get(a.id) ? changeJson(latestChange.get(a.id)) : null,
      })),
    };
  });

  // ---------- 报到 + 核人：预约 -> 已报到 ----------
  app.post('/api/rooms/appointments/:id/check-in', async (req, reply) => {
    const u = requireRole(req, reply, 'reception');
    if (!u) return;
    const { id } = req.params as { id: string };
    const a = await loadAppointment(id);
    if (!a) return reply.code(404).send({ error: '复试预约不存在' });
    if (a.status === 'cancelled') return reply.code(409).send({ error: '该预约已取消' });
    if (a.status === 'booked') {
      await query(
        `UPDATE appointments SET status='checked_in', checked_in_at=now(),
                checked_in_by=$2, updated_at=now() WHERE id=$1`,
        [id, u.id],
      );
    }
    return { appointment: appointmentJson(await loadAppointment(id)) };
  });

  // ---------- 安排候场：已报到 -> 候场中 ----------
  app.post('/api/rooms/appointments/:id/wait', async (req, reply) => {
    const u = requireRole(req, reply, 'reception');
    if (!u) return;
    const { id } = req.params as { id: string };
    const a = await loadAppointment(id);
    if (!a) return reply.code(404).send({ error: '复试预约不存在' });
    if (a.status === 'booked') {
      return reply.code(409).send({ error: '请先完成报到核人，再安排候场' });
    }
    if (a.status === 'checked_in') {
      await query(
        `UPDATE appointments SET status='waiting', waiting_at=now(), updated_at=now() WHERE id=$1`,
        [id],
      );
    }
    return { appointment: appointmentJson(await loadAppointment(id)) };
  });

  // ---------- 确认入场：候场/已报到 -> 已入场（准入时点；一房一人） ----------
  app.post('/api/rooms/appointments/:id/admit', async (req, reply) => {
    const u = requireRole(req, reply, 'reception');
    if (!u) return;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { roomId?: string };
    const a = await loadAppointment(id);
    if (!a) return reply.code(404).send({ error: '复试预约不存在' });
    if (a.status === 'admitted') {
      return { appointment: appointmentJson(a), idempotent: true };
    }
    if (a.status !== 'checked_in' && a.status !== 'waiting') {
      return reply.code(409).send({ error: '候选人尚未报到/候场，不能入场' });
    }
    const targetRoomId = body.roomId || a.current_room_id;
    const room = await one<any>('SELECT * FROM interview_rooms WHERE id=$1 AND active=true', [
      targetRoomId,
    ]);
    if (!room) return reply.code(400).send({ error: '入场房间不存在或已停用' });

    // 业务级一房一人检查（数据库还有部分唯一索引兜底并发）：
    // 目标房间若已有其他候选人处于 报到/候场/入场 流程，即拒绝本次入场。
    const occupant = await activeOccupant(targetRoomId, id);
    if (occupant) {
      return reply.code(409).send({
        error: `房间 ${room.code} 已有候选人 ${occupant.candidate_name} 在流程中（一间房同时只许一位候选人）`,
        code: 'ROOM_OCCUPIED',
      });
    }

    try {
      if (targetRoomId !== a.current_room_id) {
        // 入场时由接待当面确认的临时换房，留审计记录。
        const rid = `rcr-${crypto.randomUUID()}`;
        await query(
          `INSERT INTO room_change_requests(id, appointment_id, from_room_id, to_room_id,
             status, reason, requested_by, confirmed_by, confirmed_at)
           VALUES($1,$2,$3,$4,'confirmed','入场时接待确认换房',$5,$5,now())`,
          [rid, id, a.current_room_id, targetRoomId, u.id],
        );
      }
      await query(
        `UPDATE appointments
            SET status='admitted', admitted_at=now(), admitted_by=$2,
                current_room_id=$3, updated_at=now()
          WHERE id=$1`,
        [id, u.id, targetRoomId],
      );
    } catch (err: any) {
      if (err?.code === '23505') {
        return reply.code(409).send({ error: '该房间刚有候选人入场：一间房同时只许一位候选人', code: 'ROOM_OCCUPIED' });
      }
      throw err;
    }
    return { appointment: appointmentJson(await loadAppointment(id)) };
  });

  // ---------- 临时换房申请（待接待确认；不立即改房间） ----------
  app.post('/api/rooms/appointments/:id/room-change', async (req, reply) => {
    const u = requireRole(req, reply, 'reception');
    if (!u) return;
    const { id } = req.params as { id: string };
    const { toRoomId, reason } = (req.body ?? {}) as { toRoomId?: string; reason?: string };
    const a = await loadAppointment(id);
    if (!a) return reply.code(404).send({ error: '复试预约不存在' });
    if (a.status === 'admitted' || a.status === 'completed') {
      return reply.code(409).send({ error: '候选人已入场，不能再换房' });
    }
    if (a.status === 'cancelled') return reply.code(409).send({ error: '预约已取消' });
    const target = await one<any>('SELECT * FROM interview_rooms WHERE id=$1 AND active=true', [
      toRoomId,
    ]);
    if (!target) return reply.code(400).send({ error: '目标房间不存在或已停用' });
    if (target.id === a.current_room_id) {
      return reply.code(400).send({ error: '目标房间与当前房间相同' });
    }
    const occ = await activeOccupant(target.id, id);
    if (occ) {
      return reply.code(409).send({
        error: `目标房间 ${target.code} 已有候选人 ${occ.candidate_name} 在流程中`,
        code: 'ROOM_OCCUPIED',
      });
    }
    await query(`UPDATE room_change_requests SET status='cancelled'
                  WHERE appointment_id=$1 AND status='pending'`, [id]);
    const cid = `rcr-${crypto.randomUUID()}`;
    await query(
      `INSERT INTO room_change_requests(id, appointment_id, from_room_id, to_room_id,
         status, reason, requested_by)
       VALUES($1,$2,$3,$4,'pending',$5,$6)`,
      [cid, id, a.current_room_id, target.id, (reason ?? '').slice(0, 500), u.id],
    );
    const c = await one<any>(`${CHANGE_SELECT} WHERE c.id=$1`, [cid]);
    return reply.code(201).send({ change: changeJson(c) });
  });

  // ---------- 接待确认换房：事务内复核一房一人后才生效 ----------
  app.post('/api/rooms/room-changes/:reqId/confirm', async (req, reply) => {
    const u = requireRole(req, reply, 'reception');
    if (!u) return;
    const { reqId } = req.params as { reqId: string };
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cr = await client.query<any>(
        `SELECT * FROM room_change_requests WHERE id=$1 FOR UPDATE`,
        [reqId],
      );
      const c = cr.rows[0];
      if (!c) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: '换房申请不存在' });
      }
      if (c.status !== 'pending') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: `换房申请已${c.status === 'confirmed' ? '确认' : '处理'}` });
      }
      const occ = await client.query<any>(
        `SELECT a.id, u.display_name AS candidate_name, r.code AS room_code
           FROM appointments a
           JOIN users u ON u.id = a.candidate_id
           JOIN interview_rooms r ON r.id = a.current_room_id
          WHERE a.current_room_id=$1
            AND a.status IN ('checked_in','waiting','admitted')
            AND a.id <> $2
          LIMIT 1`,
        [c.to_room_id, c.appointment_id],
      );
      if (occ.rows[0]) {
        await client.query('ROLLBACK');
        return reply.code(409).send({
          error: `目标房间 ${occ.rows[0].room_code} 已有候选人 ${occ.rows[0].candidate_name}：一间房同时只许一位候选人`,
          code: 'ROOM_OCCUPIED',
        });
      }
      await client.query(
        `UPDATE room_change_requests SET status='confirmed', confirmed_by=$2, confirmed_at=now()
          WHERE id=$1`,
        [reqId, u.id],
      );
      await client.query(
        `UPDATE appointments SET current_room_id=$2, updated_at=now() WHERE id=$1`,
        [c.appointment_id, c.to_room_id],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    const c = await one<any>(`${CHANGE_SELECT} WHERE c.id=$1`, [reqId]);
    const a = await loadAppointment(c.appointment_id);
    return { change: changeJson(c), appointment: appointmentJson(a) };
  });

  app.post('/api/rooms/room-changes/:reqId/cancel', async (req, reply) => {
    const u = requireRole(req, reply, 'reception');
    if (!u) return;
    const { reqId } = req.params as { reqId: string };
    await query(`UPDATE room_change_requests SET status='cancelled' WHERE id=$1 AND status='pending'`, [
      reqId,
    ]);
    const c = await one<any>(`${CHANGE_SELECT} WHERE c.id=$1`, [reqId]);
    if (!c) return reply.code(404).send({ error: '换房申请不存在' });
    return { change: changeJson(c) };
  });

  // ---------- 评委待办列表：只有真实入场的场次才进入待办 ----------
  app.get('/api/rooms/todos', async (req, reply) => {
    const u = requireRole(req, reply, 'judge');
    if (!u) return;
    const rows = await query<any>(
      `${APPT_SELECT}
       WHERE a.status='admitted'
       ORDER BY a.admitted_at, a.scheduled_at`,
    );
    const todos = [];
    for (const a of rows) {
      const evCount = await one<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM room_evidence WHERE appointment_id=$1`,
        [a.id],
      );
      const my = await one<any>(
        `SELECT id, overall_score FROM room_scores WHERE appointment_id=$1 AND judge_id=$2`,
        [a.id, u.id],
      );
      todos.push({
        ...appointmentJson(a),
        evidenceCount: Number(evCount?.n ?? 0),
        myScore: my ? { id: my.id, overallScore: my.overall_score } : null,
      });
    }
    return { todos };
  });

  // ---------- 评委评分台数据：准入门禁 + 试演证据 + 完整材料链接 ----------
  app.get('/api/rooms/appointments/:id/review', async (req, reply) => {
    const u = requireRole(req, reply, 'judge');
    if (!u) return;
    const { id } = req.params as { id: string };
    const a = await loadAppointment(id);
    if (!a) return reply.code(404).send({ error: '复试安排不存在' });
    if (a.status !== 'admitted') {
      // 核心门禁：候选人未真实入场，评委拿不到任何试演材料。
      return reply.code(409).send({
        error: '候选人尚未真实入场，试演材料暂不可用',
        code: 'NOT_ADMITTED',
        status: a.status,
      });
    }
    const evidenceRows = await query<any>(
      `SELECT * FROM room_evidence WHERE appointment_id=$1 ORDER BY seq`,
      [id],
    );
    const sub = await one<any>(
      `SELECT s.*, r.name AS role_name
         FROM submissions s JOIN roles r ON r.key = s.role_key WHERE s.id=$1`,
      [a.submission_id],
    );
    const scoreRow = await one<any>(
      `SELECT * FROM room_scores WHERE appointment_id=$1 AND judge_id=$2`,
      [id, u.id],
    );
    return {
      appointment: appointmentJson(a),
      evidence: evidenceRows.map(evidenceJson),
      material: sub
        ? {
            submissionId: sub.id,
            roleName: sub.role_name,
            version: sub.version,
            status: sub.status,
            durationSec: sub.duration_sec,
            hlsUrl: sub.hls_path ? `/media/${sub.hls_path}` : null,
            originalUrl: sub.original_path ? `/media/${sub.original_path}` : null,
            fullReviewUrl: `/review/${sub.id}`,
          }
        : null,
      dimensions: SCORE_DIMENSIONS,
      score: scoreRow ? scoreJson(scoreRow) : null,
    };
  });

  // ---------- 评委提交评分：评分依据必须绑定本场真实证据 ----------
  app.post('/api/rooms/appointments/:id/scores', async (req, reply) => {
    const u = requireRole(req, reply, 'judge');
    if (!u) return;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as {
      overallScore?: number;
      dimensions?: Record<string, number>;
      basisText?: string;
      basisEvidenceId?: string | null;
    };
    const a = await loadAppointment(id);
    if (!a) return reply.code(404).send({ error: '复试安排不存在' });
    if (a.status !== 'admitted') {
      return reply.code(409).send({ error: '候选人尚未真实入场，不能评分', code: 'NOT_ADMITTED' });
    }
    const overall = Number(body.overallScore);
    if (!Number.isInteger(overall) || overall < 1 || overall > 10) {
      return reply.code(400).send({ error: '总评须为 1-10 的整数' });
    }
    const dims: Record<string, number> = {};
    for (const k of DIM_KEYS) {
      const v = Number(body.dimensions?.[k]);
      if (!Number.isInteger(v) || v < 1 || v > 10) {
        return reply.code(400).send({ error: `维度「${SCORE_DIMENSIONS[k]}」须为 1-10 的整数` });
      }
      dims[k] = v;
    }
    const basisText = String(body.basisText ?? '').trim().slice(0, 4000);
    if (!basisText) return reply.code(400).send({ error: '评分依据内容为空' });

    let basisEvidenceId: string | null = null;
    let basisSnapshot: Record<string, unknown> = {};
    if (body.basisEvidenceId) {
      const ev = await one<any>(
        `SELECT * FROM room_evidence WHERE id=$1 AND appointment_id=$2`,
        [body.basisEvidenceId, id],
      );
      if (!ev) return reply.code(400).send({ error: '评分依据证据不属于本场复试' });
      basisEvidenceId = ev.id;
      basisSnapshot = {
        evidenceId: ev.id,
        seq: ev.seq,
        title: ev.title,
        timeSec: ev.time_sec,
        frameNo: ev.frame_no,
        imagePath: ev.image_path,
        imageUrl: `/media/${ev.image_path}`,
        submissionId: ev.submission_id,
      };
    }

    const sid = `rs-${crypto.randomUUID()}`;
    const row = await one<any>(
      `INSERT INTO room_scores(id, appointment_id, judge_id, overall_score, dimensions,
            basis_text, basis_evidence_id, basis_snapshot)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (appointment_id, judge_id) DO UPDATE SET
         overall_score = EXCLUDED.overall_score,
         dimensions = EXCLUDED.dimensions,
         basis_text = EXCLUDED.basis_text,
         basis_evidence_id = EXCLUDED.basis_evidence_id,
         basis_snapshot = EXCLUDED.basis_snapshot,
         updated_at = now()
       RETURNING *`,
      [sid, id, u.id, overall, JSON.stringify(dims), basisText, basisEvidenceId,
        JSON.stringify(basisSnapshot)],
    );
    const full = await one<any>(
      `SELECT sc.*, ju.display_name AS judge_name
         FROM room_scores sc JOIN users ju ON ju.id = sc.judge_id WHERE sc.id=$1`,
      [row.id],
    );
    return reply.code(201).send({ score: scoreJson(full) });
  });

  // ---------- 查看本场评分（仅评委；接待无权访问） ----------
  app.get('/api/rooms/appointments/:id/scores', async (req, reply) => {
    const u = requireRole(req, reply, 'judge');
    if (!u) return;
    const { id } = req.params as { id: string };
    const rows = await query<any>(
      `SELECT sc.*, ju.display_name AS judge_name
         FROM room_scores sc JOIN users ju ON ju.id = sc.judge_id
        WHERE sc.appointment_id=$1 ORDER BY sc.created_at`,
      [id],
    );
    return { scores: rows.map(scoreJson) };
  });

  // ---------- 演示/验证重置：把两场种子预约恢复到“仅预约”，清空评分与换房 ----------
  app.post('/api/rooms/demo/reset', async (req, reply) => {
    const u = requireRole(req, reply, 'reception');
    if (!u) return;
    await query(`DELETE FROM room_scores`);
    await query(`DELETE FROM room_change_requests`);
    await query(
      `UPDATE appointments
         SET status='booked', checked_in_at=NULL, waiting_at=NULL, admitted_at=NULL,
             completed_at=NULL, checked_in_by=NULL, admitted_by=NULL,
             current_room_id = room_id, updated_at=now()`,
    );
    const appts = await query<any>(`${APPT_SELECT} ORDER BY a.scheduled_at`);
    return { ok: true, appointments: appts.map(appointmentJson) };
  });
}
