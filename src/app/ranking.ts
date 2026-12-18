/**
 * Online ranking client (Cloudflare Worker + D1 backend in /ranking).
 *
 *  - identity: a random client id + secret key kept in localStorage (the key proves ownership of the name
 *    and entries on the server; it is never shown), plus a display name the player can change.
 *  - submit(): called automatically when a battle ends (victory or defeat). Failed submissions (offline,
 *    timeouts, 5xx) are queued and retried on the next start / when the browser comes back online.
 *  - board(): top entries (best score per player) + the player's own rank.
 *
 * Boards: c1…c12 = campaign stages, s0…s4 = skirmish difficulty presets.
 *
 * Served from localhost / 127.0.0.1 (development, automated tests) nothing is written to the public
 * ranking unless localStorage `sw.ranking.local` is '1'; boards are still read so the UI works.
 */
import { getLang, seedStrings, type Lang } from '../i18n';
import { ONLINE, ONLINE_API } from './online';
import { readJsonObject, safeStorage } from './settings';

export const RANKING_API: string = ONLINE_API;

const ID_KEY = 'sw.ranking';
const QUEUE_KEY = 'sw.ranking.queue';
const TIMEOUT_MS = 8000;
const MAX_QUEUE = 20;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEY_RE = /^[0-9a-f]{64}$/;
const LOCAL_KEY = 'sw.ranking.local';
const LOCAL = typeof location !== 'undefined' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
/** Whether this page may write to the public ranking (dev and test runs from localhost may not). */
function writable(): boolean {
  return ONLINE && (!LOCAL || safeStorage.get(LOCAL_KEY) === '1');
}

export type BoardId = string;

export interface RankRow {
  rank: number;
  name: string;
  result: 'victory' | 'defeat';
  score: number;
  stars: number;
  time: number;
  date: number;
  you: boolean;
}

export interface BoardView {
  board: BoardId;
  total: number;
  top: RankRow[];
  you: RankRow | null;
  /** Present on submit responses: this run's rank among every player's best. */
  entry?: { rank: number; score: number; result: 'victory' | 'defeat'; stars: number; time: number };
}

export interface RunRecord {
  board: BoardId;
  result: 'victory' | 'defeat';
  score: number;
  stars: number;
  time: number;
}

interface Identity {
  cid: string;
  key: string;
  name: string;
}

export function campaignBoard(stageId: number): BoardId {
  return 'c' + Math.max(1, Math.min(12, Math.round(stageId)));
}

/** Skirmish difficulty value (0.1 … 1) → board s0 … s4. */
export function skirmishBoard(difficulty: number, presets: readonly number[] = [0.1, 0.3, 0.5, 0.75, 1]): BoardId {
  let best = 0;
  for (let i = 1; i < presets.length; i++) if (Math.abs(presets[i] - difficulty) < Math.abs(presets[best] - difficulty)) best = i;
  return 's' + best;
}

function randomHex(bytes: number): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

function uuid(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const h = randomHex(16).split('');
  h[12] = '4';
  h[16] = '89ab'[parseInt(h[16], 16) & 3];
  const s = h.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

/** Same rules as the server: NFC, no control / bidi characters or angle brackets, 1–16 code points. */
export function cleanName(v: unknown): string {
  const s = String(v ?? '')
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(s).slice(0, 16).join('');
}

function defaultName(): string {
  const n = String(1000 + (parseInt(randomHex(2), 16) % 9000));
  return `${STRINGS[getLang()]['ranking.defaultName'] ?? 'Captain'}-${n}`;
}

function loadIdentity(): Identity {
  const o = readJsonObject(ID_KEY);
  const cid = typeof o.cid === 'string' && UUID_RE.test(o.cid) ? o.cid : '';
  const key = typeof o.key === 'string' && KEY_RE.test(o.key) ? o.key : '';
  const name = cleanName(o.name);
  if (cid && key && name) return { cid, key, name };
  const id: Identity = { cid: cid && key ? cid : uuid(), key: cid && key ? key : randomHex(32), name: name || defaultName() };
  safeStorage.set(ID_KEY, JSON.stringify(id));
  return id;
}

function loadQueue(): RunRecord[] {
  try {
    const v = JSON.parse(safeStorage.get(QUEUE_KEY) || '[]') as unknown;
    return Array.isArray(v) ? (v.filter((r) => r && typeof r === 'object' && typeof (r as RunRecord).board === 'string') as RunRecord[]).slice(-MAX_QUEUE) : [];
  } catch {
    return [];
  }
}

function saveQueue(q: RunRecord[]): void {
  safeStorage.set(QUEUE_KEY, JSON.stringify(q.slice(-MAX_QUEUE)));
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super('http ' + status);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  if (!ONLINE) throw new Error('no ranking server');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(RANKING_API + path, { ...init, signal: ctl.signal, cache: 'no-store', credentials: 'omit' });
    if (!res.ok) throw new HttpError(res.status);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

/** Retry later only for transport failures, timeouts, rate limits and server errors (not for rejected data). */
function retriable(err: unknown): boolean {
  return !(err instanceof HttpError) || err.status === 429 || err.status >= 500;
}

let flushing: Promise<void> | null = null;

export const ranking = {
  name(): string {
    return loadIdentity().name;
  },

  /** Change the display name locally and on the server (best effort). Returns the cleaned name. */
  async setName(raw: string): Promise<string> {
    const id = loadIdentity();
    const name = cleanName(raw) || id.name;
    safeStorage.set(ID_KEY, JSON.stringify({ ...id, name }));
    if (!writable()) return name;
    try {
      await request('/v1/name', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cid: id.cid, key: id.key, name }) });
    } catch {
      /* the next submission carries the name anyway */
    }
    return name;
  },

  /** Submit a finished run and return the updated board (or null when it could not be sent now). */
  async submit(run: RunRecord, limit = 10): Promise<BoardView | null> {
    if (!writable()) return this.board(run.board, limit);
    const id = loadIdentity();
    const body = {
      cid: id.cid,
      key: id.key,
      name: id.name,
      board: run.board,
      result: run.result,
      score: Math.max(0, Math.round(run.score)),
      stars: run.result === 'victory' ? Math.max(0, Math.min(3, Math.round(run.stars))) : 0,
      time: Math.max(5, Math.round(run.time * 10) / 10),
      lang: getLang(),
      limit,
    };
    try {
      return await request<BoardView>('/v1/score', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch (err) {
      if (retriable(err)) saveQueue([...loadQueue(), { ...run, score: body.score, stars: body.stars, time: body.time }]);
      return null;
    }
  },

  async board(board: BoardId, limit = 20): Promise<BoardView | null> {
    try {
      const id = loadIdentity();
      return await request<BoardView>(`/v1/board/${encodeURIComponent(board)}?limit=${limit}&cid=${id.cid}`);
    } catch {
      return null;
    }
  },

  /** Send runs that could not be submitted earlier (spaced to respect the server's rate limit). */
  flush(): Promise<void> {
    if (flushing) return flushing;
    if (!writable()) return Promise.resolve();
    flushing = (async () => {
      let q = loadQueue();
      while (q.length && navigator.onLine !== false) {
        const run = q[0];
        const id = loadIdentity();
        try {
          await request('/v1/score', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cid: id.cid, key: id.key, name: id.name, lang: getLang(), ...run }),
          });
        } catch (err) {
          if (retriable(err)) break;
        }
        q = loadQueue().slice(1);
        saveQueue(q);
        if (q.length) await new Promise((r) => setTimeout(r, 5500));
      }
    })().finally(() => {
      flushing = null;
    });
    return flushing;
  },
};

if (typeof window !== 'undefined') window.addEventListener('online', () => void ranking.flush());

// ───────────────────────────────────────────────────────────── strings (seeded into the translator)
const STRINGS: Record<Lang, Record<string, string>> = {
  en: {
    'ranking.menuSub': 'Top commanders on every stage',
    'ranking.defaultName': 'Captain',
    'ranking.title': 'Ranking',
    'ranking.global': 'World ranking',
    'ranking.loading': 'Loading ranking…',
    'ranking.offline': 'Could not reach the ranking server. Your result will be sent automatically later.',
    'ranking.error': 'The ranking is unavailable right now.',
    'ranking.empty': 'No entries yet — be the first.',
    'ranking.thisRun': 'This battle: #{rank} of {total}',
    'ranking.yourBest': 'Your best: #{rank}',
    'ranking.you': 'You',
    'ranking.rank': 'Rank',
    'ranking.player': 'Commander',
    'ranking.score': 'Score',
    'ranking.time': 'Time',
    'ranking.victory': 'Victory',
    'ranking.defeat': 'Defeat',
    'ranking.name': 'Commander name',
    'ranking.saveName': 'Save',
    'ranking.nameSaved': 'Name saved',
    'ranking.board.campaign': 'Stage {n}',
    'ranking.board.skirmish': 'Skirmish · {level}',
    'ranking.level.0': 'Recruit',
    'ranking.level.1': 'Easy',
    'ranking.level.2': 'Normal',
    'ranking.level.3': 'Hard',
    'ranking.level.4': 'Admiral',
    'ranking.chooseBoard': 'Board',
    'ranking.close': 'Close',
    'ranking.note': 'Every finished battle is registered automatically (best score per commander).',
  },
  ja: {
    'ranking.menuSub': 'ステージごとの上位指揮官',
    'ranking.defaultName': '艦長',
    'ranking.title': 'ランキング',
    'ranking.global': 'ワールドランキング',
    'ranking.loading': 'ランキングを読み込み中…',
    'ranking.offline': 'ランキングサーバーに接続できませんでした。結果はあとで自動的に送信されます。',
    'ranking.error': '現在ランキングを表示できません。',
    'ranking.empty': 'まだ記録がありません。最初の記録を残しましょう。',
    'ranking.thisRun': '今回の戦闘：{total}人中 {rank}位',
    'ranking.yourBest': '自己ベスト：{rank}位',
    'ranking.you': 'あなた',
    'ranking.rank': '順位',
    'ranking.player': '指揮官',
    'ranking.score': 'スコア',
    'ranking.time': 'タイム',
    'ranking.victory': '勝利',
    'ranking.defeat': '敗北',
    'ranking.name': '指揮官名',
    'ranking.saveName': '保存',
    'ranking.nameSaved': '名前を保存しました',
    'ranking.board.campaign': 'ステージ {n}',
    'ranking.board.skirmish': 'スカーミッシュ・{level}',
    'ranking.level.0': '新兵',
    'ranking.level.1': 'イージー',
    'ranking.level.2': 'ノーマル',
    'ranking.level.3': 'ハード',
    'ranking.level.4': '提督',
    'ranking.chooseBoard': 'ボード',
    'ranking.close': '閉じる',
    'ranking.note': '戦闘が終わるたびに自動で登録されます（指揮官ごとの最高スコア）。',
  },
  zh: {
    'ranking.menuSub': '各关卡的顶尖指挥官',
    'ranking.defaultName': '舰长',
    'ranking.title': '排行榜',
    'ranking.global': '全球排行榜',
    'ranking.loading': '正在加载排行榜…',
    'ranking.offline': '无法连接排行榜服务器。结果将在稍后自动提交。',
    'ranking.error': '排行榜暂时无法显示。',
    'ranking.empty': '还没有记录——来留下第一条吧。',
    'ranking.thisRun': '本场战斗：第 {rank} 名（共 {total} 人）',
    'ranking.yourBest': '个人最佳：第 {rank} 名',
    'ranking.you': '你',
    'ranking.rank': '名次',
    'ranking.player': '指挥官',
    'ranking.score': '得分',
    'ranking.time': '用时',
    'ranking.victory': '胜利',
    'ranking.defeat': '失败',
    'ranking.name': '指挥官名称',
    'ranking.saveName': '保存',
    'ranking.nameSaved': '名称已保存',
    'ranking.board.campaign': '第 {n} 关',
    'ranking.board.skirmish': '遭遇战 · {level}',
    'ranking.level.0': '新兵',
    'ranking.level.1': '简单',
    'ranking.level.2': '普通',
    'ranking.level.3': '困难',
    'ranking.level.4': '提督',
    'ranking.chooseBoard': '榜单',
    'ranking.close': '关闭',
    'ranking.note': '每场战斗结束后都会自动登记（每位指挥官取最高分）。',
  },
  ko: {
    'ranking.menuSub': '스테이지별 상위 지휘관',
    'ranking.defaultName': '함장',
    'ranking.title': '랭킹',
    'ranking.global': '월드 랭킹',
    'ranking.loading': '랭킹을 불러오는 중…',
    'ranking.offline': '랭킹 서버에 연결할 수 없습니다. 결과는 나중에 자동으로 전송됩니다.',
    'ranking.error': '지금은 랭킹을 표시할 수 없습니다.',
    'ranking.empty': '아직 기록이 없습니다. 첫 기록을 남겨 보세요.',
    'ranking.thisRun': '이번 전투: {total}명 중 {rank}위',
    'ranking.yourBest': '개인 최고: {rank}위',
    'ranking.you': '나',
    'ranking.rank': '순위',
    'ranking.player': '지휘관',
    'ranking.score': '점수',
    'ranking.time': '시간',
    'ranking.victory': '승리',
    'ranking.defeat': '패배',
    'ranking.name': '지휘관 이름',
    'ranking.saveName': '저장',
    'ranking.nameSaved': '이름을 저장했습니다',
    'ranking.board.campaign': '스테이지 {n}',
    'ranking.board.skirmish': '스커미시 · {level}',
    'ranking.level.0': '신병',
    'ranking.level.1': '쉬움',
    'ranking.level.2': '보통',
    'ranking.level.3': '어려움',
    'ranking.level.4': '제독',
    'ranking.chooseBoard': '보드',
    'ranking.close': '닫기',
    'ranking.note': '전투가 끝날 때마다 자동으로 등록됩니다(지휘관별 최고 점수).',
  },
  vi: {
    'ranking.menuSub': 'Chỉ huy hàng đầu ở mỗi màn',
    'ranking.defaultName': 'Thuyền trưởng',
    'ranking.title': 'Bảng xếp hạng',
    'ranking.global': 'Xếp hạng toàn cầu',
    'ranking.loading': 'Đang tải bảng xếp hạng…',
    'ranking.offline': 'Không kết nối được máy chủ xếp hạng. Kết quả sẽ được tự động gửi sau.',
    'ranking.error': 'Hiện chưa thể hiển thị bảng xếp hạng.',
    'ranking.empty': 'Chưa có kỷ lục nào — hãy là người đầu tiên.',
    'ranking.thisRun': 'Trận này: hạng {rank}/{total}',
    'ranking.yourBest': 'Thành tích tốt nhất: hạng {rank}',
    'ranking.you': 'Bạn',
    'ranking.rank': 'Hạng',
    'ranking.player': 'Chỉ huy',
    'ranking.score': 'Điểm',
    'ranking.time': 'Thời gian',
    'ranking.victory': 'Chiến thắng',
    'ranking.defeat': 'Thất bại',
    'ranking.name': 'Tên chỉ huy',
    'ranking.saveName': 'Lưu',
    'ranking.nameSaved': 'Đã lưu tên',
    'ranking.board.campaign': 'Màn {n}',
    'ranking.board.skirmish': 'Giao tranh · {level}',
    'ranking.level.0': 'Tân binh',
    'ranking.level.1': 'Dễ',
    'ranking.level.2': 'Thường',
    'ranking.level.3': 'Khó',
    'ranking.level.4': 'Đô đốc',
    'ranking.chooseBoard': 'Bảng',
    'ranking.close': 'Đóng',
    'ranking.note': 'Mỗi trận kết thúc đều được ghi nhận tự động (điểm cao nhất của mỗi chỉ huy).',
  },
};

for (const lang of Object.keys(STRINGS) as Lang[]) seedStrings(lang, STRINGS[lang]);
