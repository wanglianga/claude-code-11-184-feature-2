import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { Link, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { api, type User } from './api';
import ActorPage from './pages/ActorPage';
import CommentPage from './pages/CommentPage';
import JudgePage from './pages/JudgePage';
import JudgeTodosPage from './pages/JudgeTodosPage';
import LoginPage from './pages/LoginPage';
import ReceptionPage from './pages/ReceptionPage';
import ReviewPage from './pages/ReviewPage';
import RoomEntryPage, { RoomDirectoryPage } from './pages/RoomEntryPage';
import RoomReviewPage from './pages/RoomReviewPage';

interface AuthCtx {
  user: User | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<User>;
  logout: () => Promise<void>;
}

const Ctx = createContext<AuthCtx>(null as never);
export const useAuth = () => useContext(Ctx);

function roleLabel(role: User['role']): string {
  if (role === 'actor') return '演员';
  if (role === 'reception') return '接待员';
  return '评委';
}

function NavLinks({ role }: { role: User['role'] }) {
  if (role === 'reception') {
    return (
      <nav className="topnav" data-testid="topnav">
        <Link className="nav-link" data-testid="nav-reception" to="/reception">
          接待工作台（报到 / 候场 / 入场 / 换房）
        </Link>
      </nav>
    );
  }
  if (role === 'judge') {
    return (
      <nav className="topnav" data-testid="topnav">
        <Link className="nav-link" data-testid="nav-todos" to="/todos">
          复试待办
        </Link>
        <Link className="nav-link" data-testid="nav-rooms" to="/rooms">
          房间入口
        </Link>
        <Link className="nav-link" data-testid="nav-judge-hall" to="/judge">
          评阅大厅
        </Link>
      </nav>
    );
  }
  return (
    <nav className="topnav" data-testid="topnav">
      <Link className="nav-link" data-testid="nav-actor" to="/actor">
        我的演员台
      </Link>
    </nav>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth();
  const nav = useNavigate();
  return (
    <div className="shell">
      <header className="topbar">
        <Link to="/" className="brand">试镜评阅台 · 复试房</Link>
        {user && <NavLinks role={user.role} />}
        <span className="topbar-right">
          {user && (
            <>
              <span className="who" data-testid="whoami">
                {user.displayName}（{roleLabel(user.role)}）
              </span>
              <button
                className="btn btn-ghost"
                onClick={async () => {
                  await logout();
                  nav('/login');
                }}
              >
                退出登录
              </button>
            </>
          )}
        </span>
      </header>
      <main>{children}</main>
    </div>
  );
}

function Home() {
  const { user } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  if (user.role === 'actor') return <Navigate to="/actor" replace />;
  if (user.role === 'reception') return <Navigate to="/reception" replace />;
  return <Navigate to="/judge" replace />;
}

/** 角色路由守卫：不匹配时回到各自首页。 */
function RoleGate({ role, children }: { role: User['role']; children: React.ReactNode }) {
  const { user } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  if (user.role !== role) return <Navigate to="/" replace />;
  return <>{children}</>;
}

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api
      .get('/api/auth/me')
      .then((d) => setUser(d.user))
      .finally(() => setLoading(false));
  }, []);

  const login = useCallback(async (username: string, password: string) => {
    const d = await api.post('/api/auth/login', { username, password });
    setUser(d.user);
    return d.user as User;
  }, []);

  const logout = useCallback(async () => {
    await api.post('/api/auth/logout');
    setUser(null);
  }, []);

  if (loading) return <div className="loading">加载中…</div>;

  return (
    <Ctx.Provider value={{ user, loading, login, logout }}>
      <Shell>
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/actor" element={<ActorPage />} />
          <Route path="/judge" element={<JudgePage />} />
          <Route path="/reception" element={
            <RoleGate role="reception"><ReceptionPage /></RoleGate>
          } />
          <Route path="/todos" element={
            <RoleGate role="judge"><JudgeTodosPage /></RoleGate>
          } />
          <Route path="/rooms" element={<RoomDirectoryPage />} />
          <Route path="/room/:roomId" element={<RoomEntryPage />} />
          <Route path="/room-review/:appointmentId" element={
            <RoleGate role="judge"><RoomReviewPage /></RoleGate>
          } />
          <Route path="/review/:id" element={<ReviewPage />} />
          <Route path="/comments/:id" element={<CommentPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Shell>
    </Ctx.Provider>
  );
}
