import { useCallback, useEffect, useState } from 'react';
import { api, type Appointment, type RoomInfo } from '../api';

const STATUS_LABEL: Record<Appointment['status'], string> = {
  booked: '仅预约',
  checked_in: '已报到 · 已核人',
  waiting: '候场中',
  admitted: '已入场',
  completed: '已完成',
  cancelled: '已取消',
};

const STATUS_CLASS: Record<Appointment['status'], string> = {
  booked: 'st-booked',
  checked_in: 'st-checked',
  waiting: 'st-waiting',
  admitted: 'st-admitted',
  completed: 'st-done',
  cancelled: 'st-cancel',
};

function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
}

export default function ReceptionPage() {
  const [rooms, setRooms] = useState<RoomInfo[]>([]);
  const [appointments, setAppointments] = useState<Appointment[]>([]);
  const [receptionist, setReceptionist] = useState<{ displayName: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [busyId, setBusyId] = useState<string>('');
  const [changeOpen, setChangeOpen] = useState<string>('');
  const [changeTarget, setChangeTarget] = useState<Record<string, string>>({});

  const flash = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(''), 2600);
  }, []);

  const load = useCallback(async () => {
    const d = await api.get('/api/rooms/reception/board');
    setRooms(d.rooms);
    setAppointments(d.appointments);
    setReceptionist(d.receptionist);
  }, []);

  useEffect(() => {
    load()
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [load]);

  const run = async (key: string, fn: () => Promise<unknown>, okMsg: string) => {
    setBusyId(key);
    setError('');
    try {
      await fn();
      await load();
      flash(okMsg);
    } catch (e) {
      setError((e as Error).message);
      flash(`办理失败：${(e as Error).message}`);
    } finally {
      setBusyId('');
    }
  };

  const resetDemo = () =>
    run('reset', async () => {
      await api.post('/api/rooms/demo/reset');
      setChangeOpen('');
    }, '演示数据已重置为两房仅预约状态');

  if (loading) return <div className="loading">接待工作台加载中…</div>;
  if (error && appointments.length === 0) {
    return (
      <div className="page">
        <p className="error" data-testid="rec-error">{error}</p>
      </div>
    );
  }

  const count = (s: Appointment['status']) => appointments.filter((a) => a.status === s).length;

  return (
    <div className="page reception-page">
      <div className="rec-head">
        <div>
          <h2>复试接待台</h2>
          <p className="muted">
            {receptionist ? `${receptionist.displayName} 当班 · ` : ''}
            核人报到 → 安排候场 → 确认入场；预约房号仅为计划，临时换房须由接待确认，一间房同时只许一位候选人。
          </p>
        </div>
        <div className="rec-head-actions">
          <button className="btn" data-testid="rec-refresh" onClick={() => load().catch((e) => setError(e.message))}>
            刷新状态
          </button>
          <button className="btn btn-ghost" data-testid="rec-reset" onClick={resetDemo} disabled={busyId === 'reset'}>
            重置演示
          </button>
        </div>
      </div>

      <div className="rec-stats" data-testid="rec-stats">
        <div className="stat"><b data-testid="stat-booked">{count('booked')}</b><span>仅预约</span></div>
        <div className="stat"><b data-testid="stat-checked">{count('checked_in')}</b><span>已报到核人</span></div>
        <div className="stat"><b data-testid="stat-waiting">{count('waiting')}</b><span>候场中</span></div>
        <div className="stat stat-live"><b data-testid="stat-admitted">{count('admitted')}</b><span>已入场</span></div>
      </div>

      <section>
        <h3>复试房间</h3>
        <div className="room-board">
          {rooms.map((r) => (
            <div className="room-card" key={r.id} data-room-id={r.id} data-testid={`room-card-${r.id}`}>
              <div className="room-code">
                <span className="room-code-num">{r.code}</span>
                <span className="room-code-name">{r.name}</span>
              </div>
              <p className="muted room-note">{r.note}</p>
              <div className={`room-occ ${r.occupant ? `occ-${r.occupant.status}` : 'occ-empty'}`}>
                {r.occupant ? (
                  <>
                    <span className="dot" />
                    {r.occupant.candidateName} · {STATUS_LABEL[r.occupant.status]}
                    {r.occupant.status === 'admitted' && r.occupant.admittedAt
                      ? `（准入 ${fmtTime(r.occupant.admittedAt)}）`
                      : ''}
                  </>
                ) : (
                  <>空闲</>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>

      <section>
        <h3>今日复试预约与办理</h3>
        <div className="appt-list">
          {appointments.map((a) => {
            const change = a.latestChange;
            const panelOpen = changeOpen === a.id;
            const target = changeTarget[a.id] ?? rooms.find((r) => r.id !== a.currentRoom.id)?.id ?? '';
            const actionable = a.status === 'booked' || a.status === 'checked_in' || a.status === 'waiting';
            return (
              <article
                className="appt-card"
                key={a.id}
                data-testid="appt-row"
                data-appointment-id={a.id}
                data-status={a.status}
                data-current-room={a.currentRoom.id}
                data-planned-room={a.plannedRoom.id}
                data-admitted-at={a.admittedAt ?? ''}
              >
                <div className="appt-main">
                  <div className="appt-id">
                    <span className={`status-badge ${STATUS_CLASS[a.status]}`} data-testid={`status-${a.id}`}>
                      {STATUS_LABEL[a.status]}
                    </span>
                    <span className="appt-candidate" data-testid={`candidate-${a.id}`}>
                      {a.candidate.displayName}
                      <span className="muted">（{a.candidate.username}）</span>
                    </span>
                    <span className="muted appt-role">
                      {a.submission.roleName} · v{a.submission.version} · 预约 {new Date(a.scheduledAt).toLocaleString('zh-CN', { hour12: false })}
                    </span>
                  </div>

                  <div className="appt-rooms">
                    <span className="room-pill" data-testid={`planned-room-${a.id}`}>
                      预约房号（计划）：{a.plannedRoom.code} · {a.plannedRoom.name}
                    </span>
                    <span className="room-arrow">→</span>
                    <span
                      className={`room-pill room-pill-current ${a.roomChanged ? 'room-changed' : ''}`}
                      data-testid={`current-room-${a.id}`}
                    >
                      实际房间：{a.currentRoom.code} · {a.currentRoom.name}
                      {a.roomChanged && <b className="change-tag">已接待确认换房</b>}
                    </span>
                  </div>

                  <div className="appt-times muted" data-testid={`times-${a.id}`}>
                    报到核人 {fmtTime(a.checkedInAt)} ｜ 安排候场 {fmtTime(a.waitingAt)} ｜ 准入时点{' '}
                    <b data-testid={`admitted-time-${a.id}`}>{fmtTime(a.admittedAt)}</b>
                  </div>

                  {change && (
                    <div
                      className={`change-box change-${change.status}`}
                      data-testid={`change-box-${a.id}`}
                      data-request-id={change.id}
                      data-change-status={change.status}
                    >
                      {change.status === 'pending' && (
                        <>
                          换房申请待接待确认：{change.fromRoom.code} → {change.toRoom.code}
                          {change.reason ? `（事由：${change.reason}）` : ''}
                          <button
                            className="btn btn-primary btn-small"
                            data-testid={`change-confirm-${change.id}`}
                            disabled={busyId === `confirm-${change.id}`}
                            onClick={() =>
                              run(
                                `confirm-${change.id}`,
                                () => api.post(`/api/rooms/room-changes/${change.id}/confirm`),
                                `已确认换房：${a.candidate.displayName} 移至 ${change.toRoom.code}`,
                              )
                            }
                          >
                            接待确认换房
                          </button>
                          <button
                            className="btn btn-small"
                            data-testid={`change-cancel-${change.id}`}
                            onClick={() =>
                              run(`cancel-${change.id}`, () => api.post(`/api/rooms/room-changes/${change.id}/cancel`), '换房申请已撤销')
                            }
                          >
                            撤销申请
                          </button>
                        </>
                      )}
                      {change.status === 'confirmed' && (
                        <>
                          ✅ 换房已确认：{change.fromRoom.code} → {change.toRoom.code}
                          （确认时间 {fmtTime(change.confirmedAt)}）。预约房号 {a.plannedRoom.code} 仍为计划记录。
                        </>
                      )}
                      {change.status === 'cancelled' && <>换房申请已撤销。</>}
                      {change.status === 'rejected' && <>换房申请被拒绝（目标房间占用）。</>}
                    </div>
                  )}

                  {panelOpen && (
                    <div className="change-panel" data-testid={`change-panel-${a.id}`}>
                      <label>
                        临时换至
                        <select
                          data-testid={`change-target-${a.id}`}
                          value={target}
                          onChange={(e) => setChangeTarget((m) => ({ ...m, [a.id]: e.target.value }))}
                        >
                          {rooms
                            .filter((r) => r.id !== a.currentRoom.id)
                            .map((r) => (
                              <option key={r.id} value={r.id}>
                                {r.code} · {r.name}
                                {r.occupant ? `（当前：${r.occupant.candidateName}·${STATUS_LABEL[r.occupant.status]}）` : '（空闲）'}
                              </option>
                            ))}
                        </select>
                      </label>
                      <button
                        className="btn btn-primary btn-small"
                        data-testid={`change-request-${a.id}`}
                        disabled={busyId === `change-${a.id}`}
                        onClick={() =>
                          run(
                            `change-${a.id}`,
                            () =>
                              api.post(`/api/rooms/appointments/${a.id}/room-change`, {
                                toRoomId: target,
                                reason: '现场临时调整',
                              }),
                            '换房申请已提交，待接待确认',
                          ).then(() => setChangeOpen(''))
                        }
                      >
                        发起换房申请
                      </button>
                      <button className="btn btn-small" onClick={() => setChangeOpen('')}>
                        取消
                      </button>
                    </div>
                  )}
                </div>

                <div className="appt-actions">
                  {a.status === 'booked' && (
                    <button
                      className="btn btn-primary"
                      data-testid={`rec-checkin-${a.id}`}
                      disabled={busyId === `checkin-${a.id}`}
                      onClick={() =>
                        run(`checkin-${a.id}`, () => api.post(`/api/rooms/appointments/${a.id}/check-in`),
                          `已完成 ${a.candidate.displayName} 的报到核人`)
                      }
                    >
                      报到 · 核人
                    </button>
                  )}
                  {a.status === 'checked_in' && (
                    <button
                      className="btn btn-primary"
                      data-testid={`rec-wait-${a.id}`}
                      disabled={busyId === `wait-${a.id}`}
                      onClick={() =>
                        run(`wait-${a.id}`, () => api.post(`/api/rooms/appointments/${a.id}/wait`),
                          `${a.candidate.displayName} 已安排候场`)
                      }
                    >
                      安排候场
                    </button>
                  )}
                  {(a.status === 'checked_in' || a.status === 'waiting') && (
                    <button
                      className="btn btn-primary btn-admit"
                      data-testid={`rec-admit-${a.id}`}
                      disabled={busyId === `admit-${a.id}`}
                      onClick={() =>
                        run(`admit-${a.id}`, () => api.post(`/api/rooms/appointments/${a.id}/admit`, {}),
                          `${a.candidate.displayName} 已真实入场（准入时点已记录）`)
                      }
                    >
                      确认入场
                    </button>
                  )}
                  {actionable && (
                    <button
                      className="btn"
                      data-testid={`rec-change-${a.id}`}
                      onClick={() => {
                        setChangeOpen((v) => (v === a.id ? '' : a.id));
                        if (!changeTarget[a.id]) {
                          setChangeTarget((m) => ({
                            ...m,
                            [a.id]: rooms.find((r) => r.id !== a.currentRoom.id)?.id ?? '',
                          }));
                        }
                      }}
                    >
                      临时换房
                    </button>
                  )}
                  {a.status === 'admitted' && (
                    <span className="muted admit-done" data-testid={`rec-admitted-note-${a.id}`}>
                      评委此刻起可取得本场试演材料
                    </span>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {error && <p className="error rec-error-banner" data-testid="rec-error-banner">{error}</p>}
      {toast && (
        <div className="toast" data-testid="toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}
