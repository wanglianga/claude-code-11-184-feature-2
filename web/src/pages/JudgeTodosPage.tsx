import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type Appointment } from '../api';

/**
 * 评委入口一：复试待办列表。
 * 后端只返回 status='admitted' 的场次——候选人未真实入场的预约不会出现在这里。
 */
export default function JudgeTodosPage() {
  const [todos, setTodos] = useState<Appointment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const d = await api.get('/api/rooms/todos');
    setTodos(d.todos);
  }, []);

  useEffect(() => {
    load()
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [load]);

  if (loading) return <div className="loading">待办加载中…</div>;

  return (
    <div className="page todos-page">
      <div className="review-head">
        <h2>复试评委待办</h2>
        <span className="muted">仅列出候选人已真实入场的场次；从这里进入可直接打开评分与试演证据。</span>
      </div>
      {error && <p className="error" data-testid="todos-error">{error}</p>}

      <div className="todo-list" data-testid="todo-list">
        {todos.map((a) => (
          <article
            className="todo-card"
            key={a.id}
            data-testid="todo-item"
            data-appointment-id={a.id}
            data-room-id={a.currentRoom.id}
          >
            <div className="todo-main">
              <div className="todo-title">
                <span className="todo-room">{a.currentRoom.code} · {a.currentRoom.name}</span>
                <span className="todo-candidate" data-testid={`todo-candidate-${a.id}`}>
                  {a.candidate.displayName}
                </span>
                <span className="muted">
                  {a.submission.roleName} · v{a.submission.version}
                </span>
              </div>
              <div className="muted todo-meta">
                准入时点 {a.admittedAt ? new Date(a.admittedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—'}
                {' '}｜试演证据 {a.evidenceCount ?? 0} 条
                {a.myScore ? `｜已评分（${a.myScore.overallScore}/10），可修改` : '｜待评分'}
              </div>
            </div>
            <Link
              className="btn btn-primary todo-open"
              data-testid={`todo-open-${a.id}`}
              to={`/room-review/${a.id}`}
            >
              打开评分与证据
            </Link>
          </article>
        ))}
        {todos.length === 0 && (
          <div className="todo-empty" data-testid="todo-empty">
            暂无已入场的复试场次。候选人完成报到、候场并由接待确认入场后，待办会自动出现。
          </div>
        )}
      </div>

      <section className="room-directory-link">
        <Link className="btn" data-testid="goto-rooms" to="/rooms">
          或从房间入口进入（按房号查看门禁状态）
        </Link>
      </section>
    </div>
  );
}
