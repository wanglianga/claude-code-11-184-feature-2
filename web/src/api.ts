export interface User {
  id: string;
  username: string;
  role: 'actor' | 'judge' | 'reception';
  displayName: string;
}

export interface Role {
  key: string;
  name: string;
  description: string;
  prompts: [number, string][];
}

export interface SpriteMeta {
  interval: number;
  cols: number;
  rows: number;
  perSheet: number;
  w: number;
  h: number;
  sheets: number;
  urlPattern: string;
}

export interface Submission {
  id: string;
  roleKey: string;
  roleName: string;
  version: number;
  status: 'processing' | 'ready' | 'withdrawn' | 'failed';
  durationSec: number | null;
  originalBytes: number | null;
  createdAt: string;
  actor: { username: string; displayName: string };
  commentCount?: number;
  hlsUrl: string | null;
  originalUrl: string | null;
  sprites: SpriteMeta | null;
}

export interface CommentItem {
  id: string;
  submissionId: string;
  timeSec: number;
  frameTimeSec: number | null;
  text: string;
  frameUrl: string;
  createdAt: string;
  judge: { username?: string; displayName: string };
  roleName?: string;
  version?: number;
  actorName?: string;
}

export interface Invitation {
  id: string;
  message: string;
  created_at: string;
  role_name: string;
  version: number;
  judge?: { displayName: string };
  actor_name?: string;
}

// ---------- 复试房间工作流 ----------

export type AppointmentStatus =
  | 'booked'
  | 'checked_in'
  | 'waiting'
  | 'admitted'
  | 'completed'
  | 'cancelled';

export interface RoomRef {
  id: string;
  code: string;
  name: string;
}

export interface RoomInfo extends RoomRef {
  note: string;
  sortOrder: number;
  active: boolean;
  occupant: {
    appointmentId: string;
    status: AppointmentStatus;
    candidateName: string;
    admittedAt: string | null;
  } | null;
}

export interface ChangeRequest {
  id: string;
  appointmentId: string;
  fromRoom: RoomRef;
  toRoom: RoomRef;
  status: 'pending' | 'confirmed' | 'cancelled' | 'rejected';
  reason: string;
  requestedBy: string;
  confirmedBy: string | null;
  createdAt: string;
  confirmedAt: string | null;
}

export interface Appointment {
  id: string;
  status: AppointmentStatus;
  scheduledAt: string;
  plannedRoom: RoomRef;
  currentRoom: RoomRef;
  roomChanged: boolean;
  candidate: { id: string; username: string; displayName: string };
  submission: { id: string; roleName: string; version: number; status: string };
  checkedInAt: string | null;
  waitingAt: string | null;
  admittedAt: string | null;
  checkedInBy: string | null;
  admittedBy: string | null;
  latestChange?: ChangeRequest | null;
  evidenceCount?: number;
  myScore?: { id: string; overallScore: number } | null;
}

export interface EvidenceItem {
  id: string;
  seq: number;
  kind: string;
  title: string;
  timeSec: number;
  frameNo: number;
  imageUrl: string;
}

export interface ScoreDimensionMeta {
  [key: string]: string;
}

export interface RoomScore {
  id: string;
  appointmentId: string;
  judgeId: string;
  judgeName: string | null;
  overallScore: number;
  dimensions: Record<string, number>;
  basisText: string;
  basisEvidenceId: string | null;
  basisSnapshot: {
    evidenceId?: string;
    seq?: number;
    title?: string;
    timeSec?: number;
    frameNo?: number;
    imagePath?: string;
    imageUrl?: string;
    submissionId?: string;
  };
  createdAt: string;
  updatedAt: string;
}

export interface RoomReviewData {
  appointment: Appointment;
  evidence: EvidenceItem[];
  material: {
    submissionId: string;
    roleName: string;
    version: number;
    status: string;
    durationSec: number | null;
    hlsUrl: string | null;
    originalUrl: string | null;
    fullReviewUrl: string;
  } | null;
  dimensions: ScoreDimensionMeta;
  score: RoomScore | null;
}

export interface RoomEntryData {
  room: RoomInfo;
  appointment: Appointment | null;
  gate: { materialsAvailable: boolean; reason: string; reviewUrl: string | null };
}

async function request(path: string, init?: RequestInit) {
  const res = await fetch(path, { credentials: 'same-origin', ...init });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(body.error || `请求失败 ${res.status}`);
  }
  return res.json();
}

export const api = {
  get: (path: string) => request(path),
  post: (path: string, body?: unknown) =>
    request(path, {
      method: 'POST',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  postForm: (path: string, form: FormData) =>
    request(path, { method: 'POST', body: form }),
};
