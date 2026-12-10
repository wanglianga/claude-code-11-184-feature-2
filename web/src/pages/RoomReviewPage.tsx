import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, type EvidenceItem, type RoomReviewData, type RoomScore } from '../api';
import { formatTime } from '../framecode';

type DimKey = 'body' | 'rhythm' | 'expression' | 'fit';
const DIM_KEYS: DimKey[] = ['body', 'rhythm', 'expression', 'fit'];

export default function RoomReviewPage() {
  const { appointmentId = '' } = useParams();
  const [data, setData] = useState<RoomReviewData | null>(null);
  const [loadError, setLoadError] = useState('');
  const [activeId, setActiveId] = useState('');
  const [imgLoaded, setImgLoaded] = useState(false);
  const [overall, setOverall] = useState(8);
  const [dims, setDims] = useState<Record<DimKey, number>>({ body: 8, rhythm: 8, expression: 8, fit: 8 });
  const [basisText, setBasisText] = useState('');
  const [basisEvidenceId, setBasisEvidenceId] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [saved, setSaved] = useState<RoomScore | null>(null);
  const [toast, setToast] = useState('');

  const load = useCallback(async () => {
    const d: RoomReviewData = await api.get(`/api/rooms/appointments/${appointmentId}/review`);
    setData(d);
    const first = d.evidence[0];
    setActiveId(first?.id ?? '');
    if (d.score) {
      setSaved(d.score);
      setOverall(d.score.overallScore);
      setDims({ ...dims, ...(d.score.dimensions as Record<DimKey, number>) });
      setBasisText(d.score.basisText);
      setBasisEvidenceId(d.score.basisEvidenceId ?? '');
    }
  }, [appointmentId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setLoadError('');
    setData(null);
    setSaved(null);
    setImgLoaded(false);
    load().catch((e) => setLoadError((e as Error).message));
  }, [load]);

  const active: EvidenceItem | null = data?.evidence.find((e) => e.id === activeId) ?? data?.evidence[0] ?? null;
  const basisEvidence = data?.evidence.find((e) => e.id === basisEvidenceId) ?? null;

  const pickEvidence = (e: EvidenceItem) => {
    setActiveId(e.id);
    setImgLoaded(false);
  };

  const useAsBasis = (e: EvidenceItem) => {
    setBasisEvidenceId(e.id);
    setActiveId(e.id);
    setImgLoaded(false);
    if (!basisText.trim()) {
      setBasisText(`以证据帧 ${formatTime(e.timeSec)}「${e.title}」的真实画面为评分依据：`);
    }
    setToast(`已引用证据 ${e.seq}（${formatTime(e.timeSec)}）作为评分依据`);
    window.setTimeout(() => setToast(''), 2200);
  };

  const submit = async () => {
    if (!basisEvidenceId || !basisText.trim() || submitting) return;
    setSubmitting(true);
    try {
      const d = await api.post(`/api/rooms/appointments/${appointmentId}/scores`, {
        overallScore: overall,
        dimensions: dims,
        basisText: basisText.trim(),
        basisEvidenceId,
      });
      setSaved(d.score as RoomScore);
      setToast('评分已提交，评分依据已绑定证据帧');
      window.setTimeout(() => setToast(''), 2600);
    } catch (e) {
      setToast(`提交失败：${(e as Error).message}`);
      window.setTimeout(() => setToast(''), 3200);
    } finally {
      setSubmitting(false);
    }
  };

  if (loadError) {
    return (
      <div className="page">
        <section className="entry-gate entry-locked" data-testid="room-review-locked">
          <div className="gate-banner gate-banner-locked">{loadError}</div>
          <p className="muted">候选人真实入场后，评委才可从待办列表打开评分与试演证据。</p>
          <Link className="btn btn-primary" to="/todos">返回评委待办</Link>
        </section>
      </div>
    );
  }
  if (!data || !active) return <div className="loading" data-testid="room-review-loading">正在打开评分与试演证据…</div>;

  const a = data.appointment;

  return (
    <div className="page room-review-page">
      <div className="review-head">
        <h2 data-testid="room-review-title">
          复试评分 · {a.currentRoom.code} {a.currentRoom.name} · {a.candidate.displayName}
        </h2>
        <span className="muted">
          {a.submission.roleName} v{a.submission.version} ｜ 准入时点{' '}
          {a.admittedAt ? new Date(a.admittedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—'}
        </span>
        <Link className="btn btn-ghost" data-testid="open-full-review" to={data.material?.fullReviewUrl ?? `/review/${a.submission.id}`}>
          打开完整试演片（评阅台）
        </Link>
      </div>

      <div className="room-review-grid">
        <section className="evidence-panel">
          <h3>试演证据（真实帧 · 帧码时点）</h3>
          <div className="evidence-primary" data-testid="evidence-primary">
            <img
              key={active.id}
              data-testid="evidence-image"
              data-evidence-id={active.id}
              data-evidence-time={active.timeSec}
              data-loaded={imgLoaded ? 'true' : 'false'}
              src={active.imageUrl}
              alt={active.title}
              onLoad={() => setImgLoaded(true)}
            />
            <div className="evidence-caption" data-testid="evidence-caption">
              <b>证据 {active.seq}</b> · {active.title}
              <span className="muted">（帧号 {active.frameNo} / 帧码时点 {formatTime(active.timeSec)}）</span>
            </div>
            <button
              className={`btn btn-primary btn-small ${basisEvidenceId === active.id ? 'basis-active' : ''}`}
              data-testid={`use-evidence-${active.id}`}
              onClick={() => useAsBasis(active)}
            >
              {basisEvidenceId === active.id ? '✓ 已作为评分依据' : '引用此证据为评分依据'}
            </button>
          </div>

          <div className="evidence-thumbs" data-testid="evidence-list">
            {data.evidence.map((e) => (
              <div
                key={e.id}
                className={`evidence-thumb ${activeId === e.id ? 'active' : ''}`}
                data-testid="evidence-item"
                data-evidence-id={e.id}
                role="button"
                tabIndex={0}
                onClick={() => pickEvidence(e)}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter' || ev.key === ' ') {
                    ev.preventDefault();
                    pickEvidence(e);
                  }
                }}
              >
                <img src={e.imageUrl} alt={e.title} loading="lazy" />
                <span className="evidence-thumb-title">{e.title}</span>
                <button
                  type="button"
                  className="btn btn-small evidence-use"
                  data-testid={`use-evidence-${e.id}`}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    useAsBasis(e);
                  }}
                >
                  引用为依据
                </button>
              </div>
            ))}
          </div>
        </section>

        <section className="score-panel">
          <form
            className="score-form"
            data-testid="room-score-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <h3>评委评分</h3>
            <label className="score-overall-row">
              <span>总评（1-10）</span>
              <input
                type="number"
                min={1}
                max={10}
                data-testid="score-overall"
                value={overall}
                onChange={(e) => setOverall(Number(e.target.value))}
              />
            </label>
            <div className="dim-grid">
              {DIM_KEYS.map((k) => (
                <label className="dim-row" key={k}>
                  <span>{data.dimensions[k] ?? k}（1-10）</span>
                  <input
                    type="number"
                    min={1}
                    max={10}
                    data-testid={`score-dim-${k}`}
                    value={dims[k]}
                    onChange={(e) => setDims((d) => ({ ...d, [k]: Number(e.target.value) }))}
                  />
                </label>
              ))}
            </div>

            <div className="basis-ref" data-testid="basis-evidence" data-evidence-id={basisEvidenceId}>
              {basisEvidence ? (
                <>
                  评分依据证据：<b>{basisEvidence.title}</b>
                  <span className="muted">（{formatTime(basisEvidence.timeSec)} · {basisEvidence.id}）</span>
                </>
              ) : (
                <span className="muted">尚未绑定证据：请在左侧选择一条试演证据并“引用为评分依据”。</span>
              )}
            </div>

            <textarea
              data-testid="score-basis"
              rows={5}
              placeholder="按真实看到的证据画面写评分依据（动作、节奏、眼神、角色契合…）"
              value={basisText}
              onChange={(e) => setBasisText(e.target.value)}
            />
            <button
              type="submit"
              className="btn btn-primary btn-large"
              data-testid="room-score-submit"
              disabled={submitting || !basisEvidenceId || !basisText.trim()}
            >
              {submitting ? '提交中…' : saved ? '重新提交评分（覆盖本人本场）' : '提交评分'}
            </button>
            {saved && (
              <div className="score-saved" data-testid="score-saved" data-score-id={saved.id}>
                ✅ 已保存：总评 {saved.overallScore}/10；依据证据 {saved.basisEvidenceId ?? '—'}；
                依据快照时点 {saved.basisSnapshot.timeSec != null ? formatTime(Number(saved.basisSnapshot.timeSec)) : '—'}
              </div>
            )}
          </form>
        </section>
      </div>

      {toast && (
        <div className="toast" data-testid="toast" role="status">{toast}</div>
      )}
    </div>
  );
}
