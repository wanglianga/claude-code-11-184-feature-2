import pg from 'pg';

const { Pool } = pg;

export const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL || 'postgres://ccdev:ccdev@127.0.0.1:5432/ccdev',
  max: 8,
});

/** 复试流程新增角色：接待员（核人 / 候场 / 换房确认 / 入场）。 */
export const ROLE_RECEPTION = 'reception' as const;

export async function query<T = any>(text: string, params?: any[]): Promise<T[]> {
  const res = await pool.query(text, params);
  return res.rows as T[];
}

export async function one<T = any>(text: string, params?: any[]): Promise<T | null> {
  const rows = await query<T>(text, params);
  return rows[0] ?? null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('actor','judge','reception')),
  display_name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS roles (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  prompts JSONB NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS submissions (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES users(id),
  role_key TEXT NOT NULL REFERENCES roles(key),
  version INT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing','ready','withdrawn','failed')),
  duration_sec REAL,
  original_path TEXT,
  hls_path TEXT,
  sprites JSONB,
  original_bytes BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(actor_id, role_key, version)
);
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES submissions(id),
  judge_id TEXT NOT NULL REFERENCES users(id),
  time_sec REAL NOT NULL,
  frame_time_sec REAL,
  text TEXT NOT NULL,
  frame_image_path TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES submissions(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  judge_id TEXT NOT NULL REFERENCES users(id),
  role_key TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ========== 复试报到 / 候场 / 入场 / 评委入口 ==========
-- 复试房间：code 为门上房号；预约房号只是计划，实际入场房间以 appointments.current_room_id 为准。
CREATE TABLE IF NOT EXISTS interview_rooms (
  id TEXT PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  sort_order INT NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 一场复试预约：候选人 + 本场试演材料（提交）+ 预约房间。
-- 状态机：booked(仅预约) -> checked_in(报到核人) -> waiting(安排候场)
--         -> admitted(真实入场，准入时点) -> completed；任一阶段可 cancelled。
CREATE TABLE IF NOT EXISTS appointments (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES interview_rooms(id),        -- 预约房号（计划）
  current_room_id TEXT NOT NULL REFERENCES interview_rooms(id), -- 当前/实际房间（换房后变化）
  candidate_id TEXT NOT NULL REFERENCES users(id),
  submission_id TEXT NOT NULL REFERENCES submissions(id),
  scheduled_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN
    ('booked','checked_in','waiting','admitted','completed','cancelled')),
  checked_in_at TIMESTAMPTZ,
  waiting_at TIMESTAMPTZ,
  admitted_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  checked_in_by TEXT REFERENCES users(id),
  admitted_by TEXT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 硬约束：一间房同时只许一位候选人处于“已入场”。
CREATE UNIQUE INDEX IF NOT EXISTS uq_room_admitted_one
  ON appointments(current_room_id) WHERE status = 'admitted';
CREATE INDEX IF NOT EXISTS idx_appointments_room_status
  ON appointments(current_room_id, status);
-- 本场复试的试演证据（真实帧 + 帧码时点）；评委仅在 admitted 后可取。
CREATE TABLE IF NOT EXISTS room_evidence (
  id TEXT PRIMARY KEY,
  appointment_id TEXT NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  submission_id TEXT NOT NULL REFERENCES submissions(id),
  seq INT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'frame',
  title TEXT NOT NULL,
  time_sec REAL NOT NULL,
  frame_no INT NOT NULL,
  image_path TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(appointment_id, seq)
);
-- 临时换房申请：必须由接待确认后才改写 appointments.current_room_id。
CREATE TABLE IF NOT EXISTS room_change_requests (
  id TEXT PRIMARY KEY,
  appointment_id TEXT NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  from_room_id TEXT NOT NULL REFERENCES interview_rooms(id),
  to_room_id TEXT NOT NULL REFERENCES interview_rooms(id),
  status TEXT NOT NULL CHECK (status IN ('pending','confirmed','cancelled','rejected')),
  reason TEXT NOT NULL DEFAULT '',
  requested_by TEXT NOT NULL REFERENCES users(id),
  confirmed_by TEXT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_room_change_pending
  ON room_change_requests(appointment_id) WHERE status = 'pending';
-- 评委在复试入口提交的评分；basis_* 把评分依据绑定到真实看到的证据帧。
CREATE TABLE IF NOT EXISTS room_scores (
  id TEXT PRIMARY KEY,
  appointment_id TEXT NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  judge_id TEXT NOT NULL REFERENCES users(id),
  overall_score INT NOT NULL CHECK (overall_score BETWEEN 1 AND 10),
  dimensions JSONB NOT NULL,
  basis_text TEXT NOT NULL,
  basis_evidence_id TEXT REFERENCES room_evidence(id),
  basis_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(appointment_id, judge_id)
);
`;

export async function migrate() {
  // 容器编排下数据库可能尚未就绪，重试等待
  let lastErr: unknown;
  for (let i = 0; i < 30; i++) {
    try {
      await pool.query(SCHEMA);
      // 旧库的 users_role_check 只允许 actor/judge，幂等扩展为含 reception。
      await pool.query(`
        ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
        ALTER TABLE users ADD CONSTRAINT users_role_check
          CHECK (role IN ('actor','judge','reception'));
      `);
      return;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw lastErr;
}
