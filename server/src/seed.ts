import fs from 'node:fs';
import path from 'node:path';
import { hashPassword } from './auth.js';
import { one, query } from './db.js';
import { MEDIA_ROOT } from './media.js';
import { REPO_ROOT } from './paths.js';

const ROLE_DESCRIPTIONS: Record<string, { name: string; description: string }> = {
  xiake: {
    name: '侠客沈青',
    description:
      '男，二十八岁，游走江湖的剑客。外冷内热，剑法凌厉而克制。试镜重点：身段利落、' +
      '动静转换干净；提示词出现后须在一拍内入戏，饮酒一段（04:10 前后）要求眼神有戏，' +
      '动作与提示词严格对应，评委将按帧核对。',
  },
  laozhe: {
    name: '老者周翁',
    description:
      '男，七十岁，退隐的老镖头。步履迟缓但目光如炬。试镜重点：节奏沉稳、细节真实，' +
      '咳嗽与拄杖的层次要分明，动作与提示词严格对应。',
  },
};

/** 幂等种子：用户、角色、样片提交各自独立判断，缺什么补什么。 */
export async function seed() {
  const users = [
    { id: 'u-actor1', username: 'actor1', password: 'actor1', role: 'actor', name: '沈一舟' },
    { id: 'u-actor2', username: 'actor2', password: 'actor2', role: 'actor', name: '陆千寻' },
    { id: 'u-judge1', username: 'judge1', password: 'judge1', role: 'judge', name: '评委·周' },
    { id: 'u-judge2', username: 'judge2', password: 'judge2', role: 'judge', name: '评委·吴' },
    { id: 'u-reception1', username: 'reception1', password: 'reception1', role: 'reception', name: '接待·林' },
  ];
  for (const u of users) {
    await query(
      `INSERT INTO users(id, username, password_hash, role, display_name) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT (id) DO NOTHING`,
      [u.id, u.username, hashPassword(u.password), u.role, u.name],
    );
  }

  const promptsPath = path.join(REPO_ROOT, 'media-gen', 'prompts.json');
  const prompts = JSON.parse(fs.readFileSync(promptsPath, 'utf8')) as Record<
    string,
    { roleName: string; prompts: [number, string][] }
  >;
  for (const [key, info] of Object.entries(ROLE_DESCRIPTIONS)) {
    await query(
      `INSERT INTO roles(key, name, description, prompts) VALUES($1,$2,$3,$4)
       ON CONFLICT (key) DO NOTHING`,
      [key, info.name, info.description, JSON.stringify(prompts[key]?.prompts ?? [])],
    );
  }

  const manifestPath = path.join(MEDIA_ROOT, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    console.warn('[seed] media/manifest.json 不存在，跳过样片提交登记（请先运行 npm run gen:samples）');
    await seedRoomDomain();
    return;
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const actorIdByKey: Record<string, string> = { actor1: 'u-actor1', actor2: 'u-actor2' };
  for (const v of manifest.videos) {
    await query(
      `INSERT INTO submissions(id, actor_id, role_key, version, status, duration_sec,
        original_path, hls_path, sprites, original_bytes)
       VALUES($1,$2,$3,$4,'ready',$5,$6,$7,$8,$9)
       ON CONFLICT (id) DO NOTHING`,
      [
        v.id,
        actorIdByKey[v.actorKey],
        v.roleKey,
        v.version,
        v.durationSec,
        v.original,
        v.hls,
        JSON.stringify(v.sprites),
        v.originalBytes,
      ],
    );
  }
  console.log(`[seed] 写入 ${manifest.videos.length} 份样片提交`);
  await seedRoomDomain();
}

// ---------- 复试房间域种子（与 media-gen/make_room_evidence.py、e2e/rooms-verify.ts 同一契约） ----------

const ROOM_CATALOG = [
  { id: 'room-101', code: '101', name: '松风厅 · 复试一房', note: '两间复试房之一；预约房号只是计划', sortOrder: 1 },
  { id: 'room-102', code: '102', name: '竹影厅 · 复试二房', note: '两间复试房之一；预约房号只是计划', sortOrder: 2 },
  { id: 'room-103', code: '103', name: '梅香厅 · 临时备用房', note: '临时换房须由接待确认后启用', sortOrder: 3 },
];

const APPOINTMENT_CATALOG = [
  {
    id: 'apt-101-a', roomId: 'room-101', candidateId: 'u-actor1',
    submissionId: 'sub-xiake-a1-v1', scheduledAt: '2026-12-10T09:30:00+08:00',
  },
  {
    id: 'apt-102-b', roomId: 'room-102', candidateId: 'u-actor2',
    submissionId: 'sub-xiake-a2-v1', scheduledAt: '2026-12-10T10:00:00+08:00',
  },
];

/** 证据帧取自已生成样片的精确帧号（帧码烧录的帧 n 对应 t=n/30），文件由 make_room_evidence.py 产出。 */
const EVIDENCE_CATALOG: Record<string, Array<{
  id: string; seq: number; title: string; timeSec: number; frameNo: number; imagePath: string;
}>> = {
  'apt-101-a': [
    { id: 'ev-a101-1', seq: 1, title: '04:10.500 饮酒入喉 · 举杯后一拍（亚秒动作）', timeSec: 250.5, frameNo: 7515, imagePath: 'room-evidence/apt-101-a/e1-250.5.jpg' },
    { id: 'ev-a101-2', seq: 2, title: '04:11.000 掷杯于地', timeSec: 251.0, frameNo: 7530, imagePath: 'room-evidence/apt-101-a/e2-251.0.jpg' },
    { id: 'ev-a101-3', seq: 3, title: '02:14.000 收剑调息', timeSec: 134.0, frameNo: 4020, imagePath: 'room-evidence/apt-101-a/e3-134.0.jpg' },
  ],
  'apt-102-b': [
    { id: 'ev-a102-1', seq: 1, title: '04:10.000 举杯邀月', timeSec: 250.0, frameNo: 7500, imagePath: 'room-evidence/apt-102-b/e1-250.0.jpg' },
    { id: 'ev-a102-2', seq: 2, title: '04:10.500 饮酒入喉 · 亚秒动作', timeSec: 250.5, frameNo: 7515, imagePath: 'room-evidence/apt-102-b/e2-250.5.jpg' },
    { id: 'ev-a102-3', seq: 3, title: '04:11.000 掷杯于地', timeSec: 251.0, frameNo: 7530, imagePath: 'room-evidence/apt-102-b/e3-251.0.jpg' },
  ],
};

async function seedRoomDomain() {
  for (const r of ROOM_CATALOG) {
    await query(
      `INSERT INTO interview_rooms(id, code, name, note, sort_order, active)
       VALUES($1,$2,$3,$4,$5,true)
       ON CONFLICT (id) DO UPDATE SET
         code = EXCLUDED.code, name = EXCLUDED.name, note = EXCLUDED.note,
         sort_order = EXCLUDED.sort_order, active = true`,
      [r.id, r.code, r.name, r.note, r.sortOrder],
    );
  }
  for (const a of APPOINTMENT_CATALOG) {
    const sub = await one('SELECT id FROM submissions WHERE id = $1', [a.submissionId]);
    if (!sub) {
      console.warn(`[seed] 缺少样片提交 ${a.submissionId}，跳过复试预约 ${a.id}（先生成样片）`);
      continue;
    }
    await query(
      `INSERT INTO appointments(id, room_id, current_room_id, candidate_id, submission_id,
         scheduled_at, status)
       VALUES($1,$2,$2,$3,$4,$5,'booked')
       ON CONFLICT (id) DO NOTHING`,
      [a.id, a.roomId, a.candidateId, a.submissionId, a.scheduledAt],
    );
    for (const e of EVIDENCE_CATALOG[a.id] ?? []) {
      await query(
        `INSERT INTO room_evidence(id, appointment_id, submission_id, seq, kind,
            title, time_sec, frame_no, image_path)
         VALUES($1,$2,$3,$4,'frame',$5,$6,$7,$8)
         ON CONFLICT (id) DO NOTHING`,
        [e.id, a.id, a.submissionId, e.seq, e.title, e.timeSec, e.frameNo, e.imagePath],
      );
    }
  }
  console.log('[seed] 复试房间域就绪：3 间房 / 2 场预约 / 6 条试演证据');
}
