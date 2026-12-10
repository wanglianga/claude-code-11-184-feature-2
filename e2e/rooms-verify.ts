/**
 * 复试房间工作流端到端验证（独立 Chromium 会话，4 Mbps 下行 / 110ms RTT）。
 *
 * 场景契约（对应本题要求）：
 * - 两间复试房（101 松风厅 / 102 竹影厅）各有一场预约：A=沈一舟(sub-xiake-a1-v1)、
 *   B=陆千寻(sub-xiake-a2-v1)；另有 103 梅香厅作临时换房目标。
 * - 接待员在接待台对 A 完成 报到核人 → 安排候场 → 确认入场（每步计时，要求 ≤1.2s）；
 *   B 始终保持“仅预约”，直到头条并发核对结束后的规则阶段才办理。
 * - 两位评委使用各自独立的 Chromium（独立浏览器实例 + 独立 CDP 节流 4Mbps/110ms）同时进入：
 *   · judge1 从【复试待办列表】点入 A 的评分台：点击起 1.6s 内评分表单与首条试演证据就绪；
 *   · judge2 从【房间入口】进入 102：门禁锁定，拿不到 B 的候选正文（API 409 / 无媒体字节 / DOM 无内容）。
 * - judge1 引用首条证据（ev-a101-1，帧码 250.500s）提交评分；回读持久化评分，
 *   核对 basisEvidenceId / basisSnapshot 与页面实际解码帧码三者一致（实际评分依据）。
 * - 规则阶段：B 报到+候场（≤1.2s）；B 强入 101 被“一房一人”拒绝；
 *   换房申请在接待确认前不生效，确认后 预约房号 102 不变、实际房间变 103；
 *   占用冲突换房被拒；B 在 103 入场成功。
 * - 全程核对两房状态快照、准入时点、首份证据等待与接待员资料隔离。
 *
 * 报告：e2e/report/rooms-report.md / rooms-report.json
 */
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const ROOT = path.resolve(import.meta.dirname, '..');
const REPORT_DIR = path.join(ROOT, 'e2e', 'report');

const ROOM_A = 'room-101';
const ROOM_B = 'room-102';
const ROOM_C = 'room-103';
const APT_A = 'apt-101-a';
const APT_B = 'apt-102-b';
const EVID_A1 = 'ev-a101-1'; // A 的首条证据：250.500s 饮酒入喉
const EVID_A1_TIME = 250.5;

const JUDGE_SLA_MS = 1600;
const RECEPTION_SLA_MS = 1200;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mib = (n: number) => (n / 1024 / 1024).toFixed(2);

// 与 e2e/verify.ts / web/src/framecode.ts 同规范的独立帧码解码器（证据图为 1280x720，drawImage 回 1920x1080）。
const DECODE_INIT = `(() => {
  const FC = { x: 648, y: 996, block: 48, count: 26, fps: 30 };
  function decodeFrom(source) {
    const c = document.createElement('canvas');
    c.width = 1920; c.height = 1080;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, 1920, 1080);
    const bits = [];
    for (let i = 0; i < FC.count; i++) {
      const d = ctx.getImageData(FC.x + i * FC.block + 20, FC.y + 20, 8, 8).data;
      let sum = 0;
      for (let j = 0; j < d.length; j += 4) sum += (d[j] + d[j+1] + d[j+2]) / 3;
      bits.push(sum / (d.length / 4) > 128 ? 1 : 0);
    }
    if (bits[0] !== 1 || bits[1] !== 0) return null;
    let f = 0;
    for (let i = 2; i < bits.length; i++) f = f * 2 + bits[i];
    return f / FC.fps;
  }
  window.__fcDecodeImage = (img) => { try { return decodeFrom(img); } catch (e) { return null; } };
})();`;

interface Assertion { name: string; ok: boolean; detail: string }
const assertions: Assertion[] = [];
const assert = (name: string, ok: boolean, detail: string | number | boolean = '') => {
  assertions.push({ name, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? '✓' : '✗'} ${name}: ${detail}`);
};

interface MediaRec { url: string; bytes: number }
interface ApiCall { url: string; status: number | undefined; bytes: number }
interface Session {
  name: string;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  cdp: CDPSession;
  media: MediaRec[];
  api: ApiCall[];
}

async function newSession(name: string): Promise<Session> {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  await context.addInitScript(DECODE_INIT);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);

  const pending = new Map<string, string>();
  const statusByReq = new Map<string, number>();
  const media: MediaRec[] = [];
  const api: ApiCall[] = [];
  cdp.on('Network.requestWillBeSent', (e: any) => pending.set(e.requestId, e.request.url));
  cdp.on('Network.responseReceived', (e: any) => statusByReq.set(e.requestId, e.response.status));
  cdp.on('Network.loadingFinished', (e: any) => {
    const url = pending.get(e.requestId);
    pending.delete(e.requestId);
    const status = statusByReq.get(e.requestId);
    statusByReq.delete(e.requestId);
    if (!url) return;
    const bytes: number = e.encodedDataLength || 0;
    if (url.includes('/media/')) media.push({ url, bytes });
    if (url.includes('/api/rooms')) api.push({ url: url.replace(BASE, ''), status, bytes });
  });

  // 本题网络条件：4 Mbps 下行 / 110ms RTT（独立 CDP 会话，每个浏览器实例各自施加）。
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 110,
    downloadThroughput: (4 * 1024 * 1024) / 8,
    uploadThroughput: (2 * 1024 * 1024) / 8,
  });
  return { name, browser, context, page, cdp, media, api };
}

async function login(s: Session, username: string, password: string) {
  await s.page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await s.page.fill('[data-testid="login-username"]', username);
  await s.page.fill('[data-testid="login-password"]', password);
  await s.page.click('[data-testid="login-submit"]');
  await s.page.waitForSelector('[data-testid="whoami"]', { timeout: 30000 });
}

/** 点击后等待某个状态选择器出现，返回点击到出现的毫秒数（含节流网络往返）。 */
async function timeClickUntil(
  s: Session,
  clickSelector: string,
  wait: () => Promise<unknown>,
): Promise<number> {
  const t0 = Date.now();
  await s.page.click(clickSelector);
  await wait();
  return Date.now() - t0;
}

const rowStatus = (id: string, status: string) =>
  `[data-appointment-id="${id}"][data-status="${status}"]`;

async function boardSnapshot(s: Session) {
  return s.page.evaluate(async () => {
    const r = await fetch('/api/rooms/reception/board', { credentials: 'same-origin' });
    return r.json();
  });
}

/** 用某浏览器会话的 Cookie 在 Node 侧发请求（不污染该会话的 CDP 流量记录）。 */
async function nodeApi(
  s: Session,
  method: 'GET' | 'POST',
  p: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const cookies = await s.context.cookies(BASE);
  const cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { Cookie: cookie, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  return { status: res.status, json };
}

async function main() {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const timings: Record<string, number> = {};
  const snapshots: any[] = [];
  const judgeTiming: any = {};
  const judge2Probe: any = {};
  let reception: Session | null = null;
  let judge1: Session | null = null;
  let judge2: Session | null = null;
  const sessions: Session[] = [];

  try {
    // ========== 0. 接待员会话：登录并重置到确定性初始态 ==========
    console.log('== [R] 接待员登录并重置演示状态 ==');
    reception = await newSession('reception');
    sessions.push(reception);
    await login(reception, 'reception1', 'reception1');
    await reception.page.waitForSelector('[data-testid="appt-row"]', { timeout: 30000 });
    await reception.page.evaluate(async () => {
      await fetch('/api/rooms/demo/reset', { method: 'POST', credentials: 'same-origin' });
    });
    await reception.page.goto(`${BASE}/reception`, { waitUntil: 'domcontentloaded' });
    await reception.page.waitForSelector(rowStatus(APT_A, 'booked'), { timeout: 30000 });
    await reception.page.waitForSelector(rowStatus(APT_B, 'booked'), { timeout: 30000 });
    await reception.page.waitForSelector(`[data-testid="room-card-${ROOM_C}"]`, { timeout: 10000 });

    const snap0 = await boardSnapshot(reception);
    snapshots.push({ phase: 'S0-初始', at: new Date().toISOString(), appointments: snap0.appointments });
    const a0 = snap0.appointments.find((x: any) => x.id === APT_A);
    const b0 = snap0.appointments.find((x: any) => x.id === APT_B);
    assert('初始两房均为仅预约',
      a0.status === 'booked' && b0.status === 'booked' &&
      a0.plannedRoom.id === ROOM_A && a0.currentRoom.id === ROOM_A &&
      b0.plannedRoom.id === ROOM_B && b0.currentRoom.id === ROOM_B,
      `A=${a0.status}@${a0.currentRoom.code}；B=${b0.status}@${b0.currentRoom.code}；房间数=${snap0.rooms.length}`);

    // ========== 1. A 房：报到核人 → 候场 → 入场（每步计时 ≤1.2s） ==========
    console.log('== [R] A 房（101 沈一舟）报到核人 ==');
    timings.recCheckinA = await timeClickUntil(
      reception, `[data-testid="rec-checkin-${APT_A}"]`,
      () => reception!.page.waitForSelector(rowStatus(APT_A, 'checked_in'), { timeout: 5000 }),
    );
    assert('接待·报到核人 ≤1.2s', timings.recCheckinA <= RECEPTION_SLA_MS, `${timings.recCheckinA}ms`);

    console.log('== [R] A 房安排候场 ==');
    timings.recWaitA = await timeClickUntil(
      reception, `[data-testid="rec-wait-${APT_A}"]`,
      () => reception!.page.waitForSelector(rowStatus(APT_A, 'waiting'), { timeout: 5000 }),
    );
    assert('接待·安排候场 ≤1.2s', timings.recWaitA <= RECEPTION_SLA_MS, `${timings.recWaitA}ms`);

    // ========== 1b. 准入前门禁探针：评委此时取不到 A 的材料，待办也不出现 ==========
    console.log('== [J1] 准入前探针（A 仍在候场） ==');
    judge1 = await newSession('judge1-todo');
    sessions.push(judge1);
    await login(judge1, 'judge1', 'judge1');
    const preGate = await judge1.page.evaluate(async (id) => {
      const r = await fetch(`/api/rooms/appointments/${id}/review`, { credentials: 'same-origin' });
      const body = await r.text();
      return { status: r.status, body };
    }, APT_A);
    assert('未入场评委取材料被拒(409)', preGate.status === 409 && preGate.body.includes('NOT_ADMITTED'),
      `HTTP ${preGate.status} ${preGate.body.slice(0, 120)}`);
    assert('拒绝响应不含证据/媒体字段',
      !preGate.body.includes('room-evidence') && !preGate.body.includes('imageUrl') && !preGate.body.includes('hlsUrl'),
      '锁定响应无材料 URL');
    await judge1.page.goto(`${BASE}/todos`, { waitUntil: 'domcontentloaded' });
    await judge1.page.waitForSelector('[data-testid="todo-list"]', { timeout: 30000 });
    const todoABefore = await judge1.page.$$eval(
      `[data-testid="todo-item"][data-appointment-id="${APT_A}"]`, (els) => els.length,
    );
    assert('候场中不进评委待办', todoABefore === 0, `待办中 A 条目数=${todoABefore}`);

    // ========== 1c. 接待确认 A 入场（准入时点） ==========
    console.log('== [R] A 房确认入场 ==');
    timings.recAdmitA = await timeClickUntil(
      reception, `[data-testid="rec-admit-${APT_A}"]`,
      async () => {
        await reception!.page.waitForSelector(rowStatus(APT_A, 'admitted'), { timeout: 5000 });
        await reception!.page.waitForSelector(
          `[data-appointment-id="${APT_A}"][data-admitted-at]:not([data-admitted-at=""])`,
          { timeout: 5000 },
        );
      },
    );
    assert('接待·确认入场 ≤1.2s', timings.recAdmitA <= RECEPTION_SLA_MS, `${timings.recAdmitA}ms`);

    const snap1 = await boardSnapshot(reception);
    snapshots.push({ phase: 'S1-头条并发前', at: new Date().toISOString(), appointments: snap1.appointments });
    const a1 = snap1.appointments.find((x: any) => x.id === APT_A);
    const b1 = snap1.appointments.find((x: any) => x.id === APT_B);
    const tOrder =
      a1.checkedInAt && a1.waitingAt && a1.admittedAt &&
      new Date(a1.checkedInAt).getTime() <= new Date(a1.waitingAt).getTime() &&
      new Date(a1.waitingAt).getTime() <= new Date(a1.admittedAt).getTime();
    assert('A 房状态=已入场且准入时点时序正确',
      a1.status === 'admitted' && !!a1.admittedAt && tOrder && a1.currentRoom.id === ROOM_A,
      `checkedIn=${a1.checkedInAt} waiting=${a1.waitingAt} admitted=${a1.admittedAt}`);
    assert('另一间 B 房仍只有预约',
      b1.status === 'booked' && !b1.checkedInAt && !b1.admittedAt && b1.plannedRoom.id === ROOM_B,
      `B status=${b1.status} checkedIn=${b1.checkedInAt} admitted=${b1.admittedAt}`);

    // ========== 1d. 接待资料隔离：会话内无评委资料请求/媒体，cookie 直连评委接口 403 ==========
    const recForbiddenCalls = reception.api.filter(
      (c) => c.url.includes('/review') || c.url.includes('/scores') || c.url.includes('/todos'),
    );
    const recMediaBytes = reception.media.reduce((a, r) => a + r.bytes, 0);
    assert('接待会话不请求评委材料/评分接口', recForbiddenCalls.length === 0,
      recForbiddenCalls.map((c) => c.url).join(', ') || '仅 board 与办理动作');
    assert('接待会话零 /media 流量（不拿试演资料）', recMediaBytes === 0, `接待会话 /media 字节=${recMediaBytes}`);
    const recProbe: Record<string, number> = {};
    for (const p of [
      `/api/rooms/appointments/${APT_A}/review`,
      `/api/rooms/appointments/${APT_A}/scores`,
      '/api/rooms/todos',
    ]) {
      recProbe[p] = (await nodeApi(reception, 'GET', p)).status;
    }
    assert('接待 cookie 直连评委接口全部 403',
      Object.values(recProbe).every((s) => s === 403), JSON.stringify(recProbe));

    // ========== 2. 两位评委独立会话同时进入（待办 vs 房间入口） ==========
    console.log('== [J1] 就位待办列表；[J2] 登录并就位房间目录 ==');
    await judge1.page.goto(`${BASE}/todos`, { waitUntil: 'domcontentloaded' });
    await judge1.page.waitForSelector(`[data-testid="todo-open-${APT_A}"]`, { timeout: 30000 });

    judge2 = await newSession('judge2-room');
    sessions.push(judge2);
    await login(judge2, 'judge2', 'judge2');
    await judge2.page.goto(`${BASE}/rooms`, { waitUntil: 'domcontentloaded' });
    await judge2.page.waitForSelector(`[data-testid="room-entry-link-${ROOM_B}"]`, { timeout: 30000 });

    let releaseEntry: () => void = () => {};
    const entryGate = new Promise<void>((resolve) => {
      releaseEntry = resolve;
    });

    const jAPromise = (async () => {
      await entryGate;
      const t0 = Date.now();
      await judge1!.page.click(`[data-testid="todo-open-${APT_A}"]`);
      await judge1!.page.waitForSelector('[data-testid="room-score-form"]', { timeout: 5000 });
      const formMs = Date.now() - t0;
      await judge1!.page.waitForFunction(
        () => {
          const img = document.querySelector('[data-testid="evidence-image"]') as HTMLImageElement | null;
          return !!img && img.complete && img.naturalWidth > 0 && img.getAttribute('data-loaded') === 'true';
        },
        undefined,
        { timeout: 5000 },
      );
      const evidenceMs = Date.now() - t0;
      const meta = await judge1!.page.evaluate(() => {
        const img = document.querySelector('[data-testid="evidence-image"]') as HTMLImageElement | null;
        return {
          id: img?.getAttribute('data-evidence-id') ?? null,
          time: Number(img?.getAttribute('data-evidence-time')),
          src: img?.getAttribute('src') ?? null,
        };
      });
      const resTiming = await judge1!.page.evaluate(() =>
        performance
          .getEntriesByType('resource')
          .filter((e) => e.name.includes('/room-evidence/'))
          .map((e) => ({ name: e.name.split('/').pop(), duration: Math.round(e.duration), transferSize: (e as any).transferSize })),
      );
      return { formMs, evidenceMs, meta, resTiming };
    })();

    const jBPromise = (async () => {
      await entryGate;
      const t0 = Date.now();
      await judge2!.page.click(`[data-testid="room-entry-link-${ROOM_B}"]`);
      await judge2!.page.waitForSelector('[data-testid="room-locked"]', { timeout: 5000 });
      const lockMs = Date.now() - t0;
      // 门禁 API 直探
      const reviewProbe = await judge2!.page.evaluate(async (id) => {
        const r = await fetch(`/api/rooms/appointments/${id}/review`, { credentials: 'same-origin' });
        const body = await r.text();
        return { status: r.status, body };
      }, APT_B);
      const entryB = await judge2!.page.evaluate(async (room) => {
        const r = await fetch(`/api/rooms/${room}/entry`, { credentials: 'same-origin' });
        return r.json();
      }, ROOM_B);
      const entryAAsJudge2 = await judge2!.page.evaluate(async (room) => {
        const r = await fetch(`/api/rooms/${room}/entry`, { credentials: 'same-origin' });
        return r.json();
      }, ROOM_A);
      // DOM / 网络内容扫描
      await sleep(600); // 给潜在的延迟请求一点窗口
      const domScan = await judge2!.page.evaluate(() => {
        const root = document.querySelector('.room-entry-page') ?? document.body;
        const html = root.innerHTML;
        const imgs = Array.from(document.querySelectorAll('img')).map((i) => i.src);
        return {
          hasEvidencePath: html.includes('room-evidence'),
          hasMediaUrl: html.includes('/media/'),
          hasActionContent: html.includes('饮酒入喉') || html.includes('举杯邀月') || html.includes('掷杯于地'),
          mediaImgs: imgs.filter((u) => u.includes('/media/')),
          text: root.textContent?.slice(0, 600) ?? '',
        };
      });
      return { lockMs, reviewProbe, entryB, entryAAsJudge2, domScan };
    })();

    await sleep(80); // 让两个例程都挂到 gate 上
    const concurrentT0 = Date.now();
    releaseEntry();
    const [jA, jB] = await Promise.all([jAPromise, jBPromise]);
    const concurrentWallMs = Date.now() - concurrentT0;
    Object.assign(judgeTiming, jA);
    Object.assign(judge2Probe, jB);
    judgeTiming.concurrentWallMs = concurrentWallMs;
    console.log(`  [J1 待办] 评分表单 ${jA.formMs}ms，首份证据 ${jA.evidenceMs}ms；证据=${jA.meta.id}@${jA.meta.time}s`);
    console.log(`  [J2 房入口] 锁定面板 ${jB.lockMs}ms；并发墙钟 ${concurrentWallMs}ms`);

    assert('评委A 1.6s 内打开评分表单', jA.formMs <= JUDGE_SLA_MS, `${jA.formMs}ms（上限 ${JUDGE_SLA_MS}ms，4Mbps/110ms）`);
    assert('评委A 1.6s 内打开首条试演证据', jA.evidenceMs <= JUDGE_SLA_MS,
      `${jA.evidenceMs}ms（首证据 ${jA.meta.id}，${jA.meta.time}s）`);
    assert('首份证据正是 A 的第 1 条证据(250.5s)',
      jA.meta.id === EVID_A1 && Math.abs(jA.meta.time - EVID_A1_TIME) < 1e-6,
      `${jA.meta.id} @ ${jA.meta.time}s`);

    assert('评委B 房间入口显示锁定门禁', !!jB.lockMs && jB.entryB.gate?.materialsAvailable === false &&
      jB.entryB.appointment?.status === 'booked',
      `lock=${jB.lockMs}ms gate=${JSON.stringify(jB.entryB.gate)}`);
    assert('评委B 直连 APT_B 评分材料被拒(409)',
      jB.reviewProbe.status === 409 && jB.reviewProbe.body.includes('NOT_ADMITTED'),
      `HTTP ${jB.reviewProbe.status}`);
    assert('B 锁定响应不含候选正文/媒体字段',
      !jB.reviewProbe.body.includes('room-evidence') && !jB.reviewProbe.body.includes('imageUrl') &&
      !JSON.stringify(jB.entryB).includes('room-evidence') && !JSON.stringify(jB.entryB).includes('/media/'),
      'entry/review 响应均无证据或媒体 URL');
    assert('B 房间入口 DOM 无证据内容/媒体图',
      !jB.domScan.hasEvidencePath && !jB.domScan.hasMediaUrl && !jB.domScan.hasActionContent &&
      jB.domScan.mediaImgs.length === 0,
      `evidencePath=${jB.domScan.hasEvidencePath} media=${jB.domScan.hasMediaUrl} action=${jB.domScan.hasActionContent} mediaImgs=${jB.domScan.mediaImgs.length}`);
    const bMediaBytes = judge2.media.filter((r) => r.url.includes(`/${APT_B}/`) || r.url.includes('sub-xiake-a2-v1')).reduce((a, r) => a + r.bytes, 0);
    const bAllMediaBytes = judge2.media.reduce((a, r) => a + r.bytes, 0);
    assert('评委B 独立会话零候选媒体下载', bMediaBytes === 0 && bAllMediaBytes === 0,
      `B 相关媒体 ${bMediaBytes}B；会话全部 /media ${bAllMediaBytes}B；请求 ${judge2.media.length} 个`);
    assert('门禁按房间状态而非评委身份放行（J2 看 A 房为开放）',
      jB.entryAAsJudge2.gate?.materialsAvailable === true &&
      jB.entryAAsJudge2.gate?.reviewUrl === `/room-review/${APT_A}`,
      `A 房 gate=${JSON.stringify(jB.entryAAsJudge2.gate)}`);

    // ========== 3. 实际评分依据：解码证据帧码 → 引用 → 提交 → 回读核对 ==========
    console.log('== [J1] 帧码核对 + 引用证据 + 提交评分 ==');
    const decoded = await judge1.page.evaluate((eid) => {
      const img = document.querySelector(`[data-testid="evidence-image"][data-evidence-id="${eid}"]`) as HTMLImageElement | null;
      return img ? (window as any).__fcDecodeImage(img) : null;
    }, EVID_A1);
    assert('首份证据图帧码可解码且==记录时点',
      decoded !== null && Math.abs(decoded - EVID_A1_TIME) <= 0.25,
      `解码帧码 ${decoded?.toFixed(3) ?? 'null'}s vs 记录 ${EVID_A1_TIME}s（1280x720 抽取 JPEG 放大解码）`);

    await judge1.page.click(`[data-testid="evidence-primary"] [data-testid="use-evidence-${EVID_A1}"]`);
    await judge1.page.waitForSelector(`[data-testid="basis-evidence"][data-evidence-id="${EVID_A1}"]`, { timeout: 5000 });
    await judge1.page.fill('[data-testid="score-overall"]', '9');
    await judge1.page.fill('[data-testid="score-dim-body"]', '9');
    await judge1.page.fill('[data-testid="score-dim-rhythm"]', '8');
    await judge1.page.fill('[data-testid="score-dim-expression"]', '9');
    await judge1.page.fill('[data-testid="score-dim-fit"]', '8');
    const basisText = `复试评分依据（ROOM-E2E 核对标记）：引用证据 ${EVID_A1}，帧码 T+04:10.500=250.500s「饮酒入喉」——` +
      '承接 250.000s 举杯邀月的动作，半拍内完成饮酒入喉，喉头与眼神层次准确，动作与提示词严格对应；身段利落、角色契合。总评 9 分。';
    await judge1.page.fill('[data-testid="score-basis"]', basisText);
    await judge1.page.click('[data-testid="room-score-submit"]');
    await judge1.page.waitForSelector('[data-testid="score-saved"]', { timeout: 15000 });
    await judge1.page.waitForSelector('[data-testid="toast"]', { timeout: 5000 });

    const scoreData = await judge1.page.evaluate(async (id) => {
      const r = await fetch(`/api/rooms/appointments/${id}/scores`, { credentials: 'same-origin' });
      return r.json();
    }, APT_A);
    const myScore = scoreData.scores.find((s: any) => s.judgeId === 'u-judge1');
    assert('评分已持久化（评委周 / judge1）', !!myScore && myScore.overallScore === 9,
      myScore ? `scoreId=${myScore.id} overall=${myScore.overallScore} judge=${myScore.judgeName}` : '未找到 judge1 评分');
    assert('实际评分依据绑定到所见证据',
      !!myScore && myScore.basisEvidenceId === EVID_A1 &&
      myScore.basisSnapshot?.timeSec === EVID_A1_TIME &&
      myScore.basisSnapshot?.imageUrl?.includes(`room-evidence/apt-101-a/e1-250.5.jpg`) &&
      myScore.basisText.includes('ROOM-E2E 核对标记'),
      `basisEvidence=${myScore?.basisEvidenceId} snapshotTime=${myScore?.basisSnapshot?.timeSec} img=${myScore?.basisSnapshot?.imageUrl}`);
    assert('评分维度完整落库',
      !!myScore && myScore.dimensions?.body === 9 && myScore.dimensions?.rhythm === 8 &&
      myScore.dimensions?.expression === 9 && myScore.dimensions?.fit === 8,
      JSON.stringify(myScore?.dimensions));
    const displayedSrc = jA.meta.src ?? '';
    assert('评分依据快照图==页面实际解码的证据图',
      !!myScore?.basisSnapshot?.imageUrl && displayedSrc.endsWith(myScore.basisSnapshot.imageUrl.split('/').slice(-3).join('/')) ||
      displayedSrc.includes('room-evidence/apt-101-a/e1-250.5.jpg'),
      `页面 src=${displayedSrc}；快照=${myScore?.basisSnapshot?.imageUrl}`);

    // ========== 4. 规则阶段：B 报到/候场（两间同时报到能力） ==========
    console.log('== [R] B 房（102 陆千寻）报到核人 + 候场 ==');
    timings.recCheckinB = await timeClickUntil(
      reception, `[data-testid="rec-checkin-${APT_B}"]`,
      () => reception!.page.waitForSelector(rowStatus(APT_B, 'checked_in'), { timeout: 5000 }),
    );
    assert('接待·B 报到核人 ≤1.2s', timings.recCheckinB <= RECEPTION_SLA_MS, `${timings.recCheckinB}ms`);
    timings.recWaitB = await timeClickUntil(
      reception, `[data-testid="rec-wait-${APT_B}"]`,
      () => reception!.page.waitForSelector(rowStatus(APT_B, 'waiting'), { timeout: 5000 }),
    );
    assert('接待·B 安排候场 ≤1.2s', timings.recWaitB <= RECEPTION_SLA_MS, `${timings.recWaitB}ms`);

    // ========== 4b. 一房一人：B 试图强入已被 A 占用的 101 → 409，状态不变 ==========
    const dup = await reception.page.evaluate(async ({ id, roomA }) => {
      const r = await fetch(`/api/rooms/appointments/${id}/admit`, {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: roomA }),
      });
      return { status: r.status, body: await r.json() };
    }, { id: APT_B, roomA: ROOM_A });
    assert('一间房同时只许一位候选人（强入 101 被拒）',
      dup.status === 409 && dup.body.code === 'ROOM_OCCUPIED',
      `HTTP ${dup.status} ${dup.body.error ?? dup.body.code}`);
    const snapAfterDup = await boardSnapshot(reception);
    const aDup = snapAfterDup.appointments.find((x: any) => x.id === APT_A);
    const bDup = snapAfterDup.appointments.find((x: any) => x.id === APT_B);
    assert('拒绝后两房状态未被破坏',
      aDup.status === 'admitted' && aDup.currentRoom.id === ROOM_A &&
      bDup.status === 'waiting' && bDup.currentRoom.id === ROOM_B,
      `A=${aDup.status}@${aDup.currentRoom.code}；B=${bDup.status}@${bDup.currentRoom.code}`);

    // ========== 4c. 临时换房：申请 → 未生效 → 接待确认 → 生效（预约房号不变） ==========
    console.log('== [R] B 临时换房 102 → 103：申请与接待确认 ==');
    await reception.page.click(`[data-testid="rec-change-${APT_B}"]`);
    await reception.page.waitForSelector(`[data-testid="change-panel-${APT_B}"]`, { timeout: 5000 });
    await reception.page.selectOption(`[data-testid="change-target-${APT_B}"]`, ROOM_C);
    await reception.page.click(`[data-testid="change-request-${APT_B}"]`);
    await reception.page.waitForSelector(
      `[data-testid="change-box-${APT_B}"][data-change-status="pending"]`, { timeout: 10000 },
    );
    const reqId = await reception.page.getAttribute(`[data-testid="change-box-${APT_B}"]`, 'data-request-id');
    const snapChangePending = await boardSnapshot(reception);
    const bPending = snapChangePending.appointments.find((x: any) => x.id === APT_B);
    assert('换房申请提交后、接待确认前房间不变',
      bPending.plannedRoom.id === ROOM_B && bPending.currentRoom.id === ROOM_B &&
      bPending.latestChange?.status === 'pending' && bPending.latestChange?.toRoom.id === ROOM_C,
      `planned=${bPending.plannedRoom.code} current=${bPending.currentRoom.code} change=${bPending.latestChange?.status}→${bPending.latestChange?.toRoom?.code}`);

    await reception.page.click(`[data-testid="change-confirm-${reqId}"]`);
    await reception.page.waitForSelector(
      `[data-testid="change-box-${APT_B}"][data-change-status="confirmed"]`, { timeout: 10000 },
    );
    await reception.page.waitForSelector(rowStatus(APT_B, 'waiting') + `[data-current-room="${ROOM_C}"]`, { timeout: 10000 });
    const snapChangeDone = await boardSnapshot(reception);
    snapshots.push({ phase: 'S2-换房确认后', at: new Date().toISOString(), appointments: snapChangeDone.appointments });
    const bChanged = snapChangeDone.appointments.find((x: any) => x.id === APT_B);
    assert('接待确认换房后实际房间变为 103，预约房号 102 仍为计划',
      bChanged.plannedRoom.id === ROOM_B && bChanged.currentRoom.id === ROOM_C && bChanged.roomChanged === true &&
      bChanged.latestChange?.status === 'confirmed' && !!bChanged.latestChange.confirmedAt,
      `planned=${bChanged.plannedRoom.code} current=${bChanged.currentRoom.code} confirmedAt=${bChanged.latestChange?.confirmedAt}`);

    // ========== 4d. 换房目标占用冲突：B(在103) 申请换去 A 已入场的 101 → 拒绝 ==========
    const conflict = await reception.page.evaluate(async ({ id, roomA }) => {
      const r = await fetch(`/api/rooms/appointments/${id}/room-change`, {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toRoomId: roomA, reason: '冲突探测' }),
      });
      return { status: r.status, body: await r.json() };
    }, { id: APT_B, roomA: ROOM_A });
    assert('换房到占用房间被拒（一房一人）',
      conflict.status === 409 && conflict.body.code === 'ROOM_OCCUPIED',
      `HTTP ${conflict.status} ${conflict.body.error ?? conflict.body.code}`);
    const snapConflict = await boardSnapshot(reception);
    const bConflict = snapConflict.appointments.find((x: any) => x.id === APT_B);
    assert('冲突拒绝后 B 仍在 103', bConflict.currentRoom.id === ROOM_C, `current=${bConflict.currentRoom.code}`);

    // ========== 4e. B 在实际房间 103 入场；最终两房状态快照 ==========
    timings.recAdmitB = await timeClickUntil(
      reception!, `[data-testid="rec-admit-${APT_B}"]`,
      async () => {
        await reception!.page.waitForSelector(rowStatus(APT_B, 'admitted'), { timeout: 5000 });
        await reception!.page.waitForSelector(`[data-appointment-id="${APT_B}"][data-current-room="${ROOM_C}"]`, { timeout: 5000 });
      },
    );
    assert('接待·B 在换房后的 103 确认入场 ≤1.2s', timings.recAdmitB <= RECEPTION_SLA_MS, `${timings.recAdmitB}ms`);
    const snapFinal = await boardSnapshot(reception);
    snapshots.push({ phase: 'S3-最终', at: new Date().toISOString(), appointments: snapFinal.appointments });
    const aFinal = snapFinal.appointments.find((x: any) => x.id === APT_A);
    const bFinal = snapFinal.appointments.find((x: any) => x.id === APT_B);
    const admittedRooms = snapFinal.appointments.filter((x: any) => x.status === 'admitted').map((x: any) => x.currentRoom.id);
    assert('最终：A 入场于 101、B 入场于换后的 103，无同房双人',
      aFinal.status === 'admitted' && aFinal.currentRoom.id === ROOM_A &&
      bFinal.status === 'admitted' && bFinal.currentRoom.id === ROOM_C &&
      new Set(admittedRooms).size === admittedRooms.length,
      `admittedRooms=${admittedRooms.join(',')}`);

    // 评委 A 会话的证据流量记录（证据 ID 不落 URL，按证据帧文件名匹配）
    const evidenceRec = judge1.media.filter((r) =>
      r.url.includes('room-evidence/apt-101-a/e1-250.5.jpg'),
    );
    judgeTiming.evidenceBytes = evidenceRec.reduce((a, r) => a + r.bytes, 0);
    judgeTiming.totalMediaBytes = judge1.media.reduce((a, r) => a + r.bytes, 0);
    judgeTiming.mediaRequests = judge1.media.length;

    // ========== 5. 报告 ==========
    const failed = assertions.filter((a) => !a.ok);
    const report = {
      generatedAt: new Date().toISOString(),
      network: '独立 Chromium 会话 ×3（reception/judge1/judge2 各自浏览器实例）；4 Mbps 下行 / 110ms RTT（CDP emulateNetworkConditions）',
      baseUrl: BASE,
      thresholds: { judgeOpenMs: JUDGE_SLA_MS, receptionActionMs: RECEPTION_SLA_MS },
      timings,
      judgeEntry: judgeTiming,
      judge2: {
        lockMs: judge2Probe.lockMs,
        reviewStatus: judge2Probe.reviewProbe?.status,
        entryBGate: judge2Probe.entryB?.gate,
        entryAGateAsJudge2: judge2Probe.entryAAsJudge2?.gate,
        domScan: judge2Probe.domScan,
        mediaBytes: judge2.media.reduce((a, r) => a + r.bytes, 0),
        mediaRequests: judge2.media.length,
      },
      scoreBasisCheck: {
        evidenceId: EVID_A1,
        recordedTimeSec: EVID_A1_TIME,
        decodedFrameTime: decoded,
        saved: myScore ? {
          scoreId: myScore.id, overallScore: myScore.overallScore, dimensions: myScore.dimensions,
          basisEvidenceId: myScore.basisEvidenceId, basisSnapshot: myScore.basisSnapshot,
        } : null,
      },
      receptionIsolation: {
        forbiddenApiCalls: reception.api.filter((c) => c.url.includes('/review') || c.url.includes('/scores') || c.url.includes('/todos')),
        mediaBytes: reception.media.reduce((a, r) => a + r.bytes, 0),
        probeStatus: recProbe,
      },
      snapshots,
      assertions,
    };
    fs.writeFileSync(path.join(REPORT_DIR, 'rooms-report.json'), JSON.stringify(report, null, 2));

    const md = [
      '# 复试房间工作流 E2E 验证报告',
      '',
      `- 时间：${report.generatedAt}`,
      `- 网络与会话：${report.network}`,
      `- 阈值：评委打开评分+首证据 ≤ ${JUDGE_SLA_MS}ms；接待单次办理 ≤ ${RECEPTION_SLA_MS}ms`,
      '',
      '## 断言总览',
      ...assertions.map((a) => `- ${a.ok ? '✅' : '❌'} **${a.name}** — ${a.detail}`),
      '',
      '## 关键计时',
      '| 环节 | 耗时(ms) | 阈值(ms) | 结果 |',
      '|---|---|---|---|',
      `| 评委A 待办点击 → 评分表单 | ${judgeTiming.formMs ?? '—'} | ${JUDGE_SLA_MS} | ${(judgeTiming.formMs ?? 99999) <= JUDGE_SLA_MS ? '✅' : '❌'} |`,
      `| 评委A 待办点击 → 首条证据加载 | ${judgeTiming.evidenceMs ?? '—'} | ${JUDGE_SLA_MS} | ${(judgeTiming.evidenceMs ?? 99999) <= JUDGE_SLA_MS ? '✅' : '❌'} |`,
      ...Object.entries(timings).map(([k, v]) =>
        `| 接待 ${k} | ${v} | ${RECEPTION_SLA_MS} | ${v <= RECEPTION_SLA_MS ? '✅' : '❌'} |`),
      `| 两评委并发入口墙钟 | ${judgeTiming.concurrentWallMs ?? '—'} | — | 独立会话同时触发 |`,
      '',
      '## 首份证据与实际评分依据',
      `- 首证据：${judgeTiming.meta?.id}，记录帧码时点 ${judgeTiming.meta?.time}s；页面图像解码帧码 ${decoded?.toFixed(3) ?? 'null'}s`,
      `- 证据图资源计时：${JSON.stringify(judgeTiming.resTiming ?? [])}；证据响应体 ${mib(judgeTiming.evidenceBytes ?? 0)} MiB`,
      `- 持久化评分：总评 ${myScore?.overallScore ?? '—'}/10，维度 ${JSON.stringify(myScore?.dimensions ?? {})}`,
      `- 评分绑定证据：${myScore?.basisEvidenceId ?? '—'}；快照时点 ${myScore?.basisSnapshot?.timeSec ?? '—'}s；图 ${myScore?.basisSnapshot?.imageUrl ?? '—'}`,
      '',
      '## 评委B（房间入口·锁定房）',
      `- 锁定面板出现：${judge2Probe.lockMs ?? '—'}ms；review 直探 HTTP ${judge2Probe.reviewProbe?.status ?? '—'}`,
      `- 102 门禁：${JSON.stringify(judge2Probe.entryB?.gate ?? null)}`,
      `- 以 judge2 身份看 101 门禁：${JSON.stringify(judge2Probe.entryAAsJudge2?.gate ?? null)}`,
      `- DOM 扫描：${JSON.stringify(judge2Probe.domScan ?? null)}`,
      `- 会话 /media 字节：${report.judge2.mediaBytes}（${report.judge2.mediaRequests} 请求）`,
      '',
      '## 接待资料隔离',
      `- 越权接口直连状态：${JSON.stringify(recProbe)}`,
      `- 接待会话越权 API 调用：${report.receptionIsolation.forbiddenApiCalls.length} 个；/media 字节：${report.receptionIsolation.mediaBytes}`,
      '',
      '## 两房状态快照',
      ...snapshots.map((s) => {
        const lines = [`### ${s.phase}（${s.at}）`, '| 预约 | 状态 | 预约房(计划) | 实际房 | 报到 | 候场 | 准入 |', '|---|---|---|---|---|---|---|'];
        for (const a of s.appointments) {
          lines.push(`| ${a.id} ${a.candidate.displayName} | ${a.status} | ${a.plannedRoom.code} | ${a.currentRoom.code} | ${a.checkedInAt ? new Date(a.checkedInAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—'} | ${a.waitingAt ? new Date(a.waitingAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—'} | ${a.admittedAt ? new Date(a.admittedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—'} |`);
        }
        return lines.join('\n');
      }),
      '',
    ].join('\n');
    fs.writeFileSync(path.join(REPORT_DIR, 'rooms-report.md'), md);

    console.log(`\n== 完成：${assertions.length - failed.length}/${assertions.length} 断言通过 ==`);
    console.log(`报告: ${path.join(REPORT_DIR, 'rooms-report.md')}`);
    await Promise.all(sessions.map((s) => s.browser.close().catch(() => undefined)));
    process.exit(failed.length ? 1 : 0);
  } catch (e) {
    console.error('房间 E2E 失败:', e);
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    for (const s of sessions) {
      try {
        await s.page.screenshot({ path: path.join(REPORT_DIR, `rooms-failure-${s.name}.png`), fullPage: true });
      } catch { /* ignore */ }
      await s.browser.close().catch(() => undefined);
    }
    try {
      fs.writeFileSync(path.join(REPORT_DIR, 'rooms-error.json'), JSON.stringify({ error: String(e), at: new Date().toISOString() }, null, 2));
    } catch { /* ignore */ }
    process.exit(2);
  }
}

main();
