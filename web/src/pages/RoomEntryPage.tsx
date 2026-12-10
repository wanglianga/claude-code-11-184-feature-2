import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, type RoomEntryData, type RoomInfo } from '../api';

const STATUS_TEXT: Record<string, string> = {
  booked: '仅预约（候选人尚未报到入场）',
  checked_in: '已报到核人（尚未入场）',
  waiting: '候场中（尚未真实入场）',
  admitted: '候选人已真实入场',
  completed: '本场已结束',
  cancelled: '预约已取消',
};

/** 房间目录：评委从这里按房号进入“房间入口”。 */
export function RoomDirectoryPage() {
  const [rooms, setRooms] = useState<RoomInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const d = await api.get('/api/rooms');
    setRooms(d.rooms);
  }, []);

  useEffect(() => {
    load()
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [load]);

  if (loading) return <div className="loading">房间列表加载中…</div>;

  return (
    <div className="page rooms-page">
      <div className="review-head">
        <h2>复试房间入口</h2>
        <span className="muted">选择房间查看准入状态；只有候选人真实入场后，评委才能取得试演材料。</span>
      </div>
      {error && <p className="error">{error}</p>}
      <div className="room-board" data-testid="room-directory">
        {rooms.map((r) => (
          <article className="room-card room-entry-card" key={r.id} data-room-id={r.id}>
            <div className="room-code">
              <span className="room-code-num">{r.code}</span>
              <span className="room-code-name">{r.name}</span>
            </div>
            <p className="muted room-note">{r.note}</p>
            <div className={`room-occ ${r.occupant ? `occ-${r.occupant.status}` : 'occ-empty'}`}>
              {r.occupant ? (
                <>
                  <span className="dot" />
                  {r.occupant.candidateName} · {STATUS_TEXT[r.occupant.status] ?? r.occupant.status}
                </>
              ) : (
                '当前无流程中的候选人'
              )}
            </div>
            <Link
              className="btn btn-primary"
              data-testid={`room-entry-link-${r.id}`}
              to={`/room/${r.id}`}
            >
              进入 {r.code} 房间入口
            </Link>
          </article>
        ))}
      </div>
      <section className="room-directory-link">
        <Link className="btn" data-testid="goto-todos" to="/todos">
          或从评委待办列表进入已入场场次
        </Link>
      </section>
    </div>
  );
}

/** 单个房间入口：门禁页。锁定时只展示调度信息，不返回任何候选正文/媒体。 */
export default function RoomEntryPage() {
  const { roomId = '' } = useParams();
  const [data, setData] = useState<RoomEntryData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    api
      .get(`/api/rooms/${roomId}/entry`)
      .then((d: RoomEntryData) => alive && setData(d))
      .catch((e) => alive && setError(e.message))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [roomId]);

  if (loading) return <div className="loading">房间入口加载中…</div>;
  if (error) {
    return (
      <div className="page">
        <p className="error" data-testid="room-entry-error">{error}</p>
        <Link className="btn" to="/rooms">返回房间列表</Link>
      </div>
    );
  }
  if (!data) return null;

  const { room, appointment: a, gate } = data;

  return (
    <div className="page room-entry-page">
      <div className="entry-head">
        <Link className="link" to="/rooms">← 房间列表</Link>
        <h2>
          房间入口 · {room.code} {room.name}
        </h2>
      </div>

      {gate.materialsAvailable && a ? (
        <section className="entry-gate entry-open" data-testid="room-open" data-appointment-id={a.id}>
          <div className="gate-banner gate-banner-open">
            ✅ 候选人已真实入场（准入时点{' '}
            {a.admittedAt ? new Date(a.admittedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—'}
            ），试演材料已对评委开放。
          </div>
          <div className="entry-candidate">
            <b data-testid="entry-candidate-name">{a.candidate.displayName}</b>
            <span className="muted">
              {' '}· {a.submission.roleName} v{a.submission.version} · 预约房号 {a.plannedRoom.code}
              {a.roomChanged ? ` · 临时换至 ${a.currentRoom.code}（接待已确认）` : ''}
            </span>
          </div>
          <Link
            className="btn btn-primary btn-large"
            data-testid="room-enter-review"
            to={gate.reviewUrl ?? `/room-review/${a.id}`}
          >
            进入评分与试演证据
          </Link>
        </section>
      ) : (
        <section className="entry-gate entry-locked" data-testid="room-locked">
          <div className="gate-banner gate-banner-locked" data-testid="room-lock-reason">
            🔒 门禁未放行：候选人尚未在本房真实入场，试演材料（视频、证据帧、评分依据）暂不可取得。
          </div>
          {a ? (
            <div className="entry-schedule" data-testid="room-schedule">
              <h3>本场预约信息（仅调度）</h3>
              <table className="meta-table">
                <tbody>
                  <tr>
                    <td>候选人</td>
                    <td data-testid="locked-candidate-name">{a.candidate.displayName}</td>
                  </tr>
                  <tr>
                    <td>角色 / 版次</td>
                    <td>{a.submission.roleName} · v{a.submission.version}</td>
                  </tr>
                  <tr>
                    <td>预约房号</td>
                    <td>
                      {a.plannedRoom.code} · {a.plannedRoom.name}（预约只是计划）
                    </td>
                  </tr>
                  <tr>
                    <td>当前房间</td>
                    <td data-testid="locked-current-room">
                      {a.currentRoom.code} · {a.currentRoom.name}
                      {a.roomChanged ? '（临时换房已经接待确认）' : ''}
                    </td>
                  </tr>
                  <tr>
                    <td>状态</td>
                    <td data-testid="locked-status">{STATUS_TEXT[a.status] ?? a.status}</td>
                  </tr>
                  <tr>
                    <td>预约时间</td>
                    <td>{new Date(a.scheduledAt).toLocaleString('zh-CN', { hour12: false })}</td>
                  </tr>
                </tbody>
              </table>
              <p className="muted">
                请在候选人完成报到核人、候场并由接待员确认入场后，再从评委待办列表或本入口进入。
              </p>
            </div>
          ) : (
            <p className="muted">该房间当前没有预约安排。</p>
          )}
          <Link className="btn" to="/todos">查看评委待办（已入场场次）</Link>
        </section>
      )}
    </div>
  );
}
