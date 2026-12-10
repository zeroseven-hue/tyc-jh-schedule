import {createHash, timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const token = process.env.TYC_SYNC_TOKEN;
const databasePath = process.env.TYC_SYNC_DB;
if (!token || token.length < 24 || !databasePath) {
  throw new Error('請設定 TYC_SYNC_TOKEN（至少 24 字元）及 TYC_SYNC_DB。');
}
const tokenDigest = digest('Bearer ' + token);
const db = new DatabaseSync(resolve(databasePath));
db.exec(`
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY, payload TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS actual_days (
    schedule_id TEXT NOT NULL, date TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (schedule_id, date)
  );
`);

const pages = new Map([['/', '../index.html'], ['/index.html', '../index.html'],
  ['/web/', '../web/index.html'], ['/web/index.html', '../web/index.html']]);
const slotPattern = /^[1-5]-[1-7]$/;
const idPattern = /^[A-Za-z0-9-]{1,100}$/;
const dayNames = ['日', '一', '二', '三', '四', '五', '六'];

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function lessons(data) {
  return Object.entries(data).flatMap(([classId, {grid}]) =>
    Object.entries(grid).map(([slot, lesson]) => ({classId, slot, lesson})));
}

function validateSchedule(schedule) {
  const rules = schedule?.swap_rules?.allowed_slots;
  if (!record(schedule) || schedule.status !== 'success' || schedule.schema_version !== 1 ||
      typeof schedule.result_id !== 'string' || !idPattern.test(schedule.result_id) ||
      !nonempty(schedule.semester) || !record(rules) ||
      !record(schedule.data) || !Object.keys(schedule.data).length) {
    throw new RequestError(400, '課表結果缺少班級或授課限制，請用新版引擎產出。');
  }
  for (const [classId, info] of Object.entries(schedule.data)) {
    if (!nonempty(classId) || !record(info) || !record(info.grid) || typeof info.homeroom !== 'string') {
      throw new RequestError(400, '班級課表格式錯誤。');
    }
  }
  const teacherSlots = new Map();
  const names = new Map();
  for (const {slot, lesson} of lessons(schedule.data)) {
    if (!slotPattern.test(slot) || !record(lesson) || lesson.substitution ||
        !nonempty(lesson.teacher_id) || !nonempty(lesson.teacher) ||
        !nonempty(lesson.course) || !Number.isInteger(lesson.assignment_id) ||
        !Object.hasOwn(rules, lesson.teacher_id) || !Array.isArray(rules[lesson.teacher_id]) ||
        !rules[lesson.teacher_id].every(value => typeof value === 'string' && slotPattern.test(value)) ||
        !rules[lesson.teacher_id].includes(slot)) {
      throw new RequestError(400, '基礎課表課節或教師限制有誤。');
    }
    const id = lesson.teacher_id;
    if (!teacherSlots.has(id)) teacherSlots.set(id, new Set());
    if (teacherSlots.get(id).has(slot) || (names.has(id) && names.get(id) !== lesson.teacher)) {
      throw new RequestError(400, '基礎課表教師衝堂或同一教師代碼對應不同姓名。');
    }
    teacherSlots.get(id).add(slot);
    names.set(id, lesson.teacher);
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!record(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

function registerSchedule(schedule) {
  validateSchedule(schedule);
  const payload = JSON.stringify(canonical(schedule));
  db.prepare('INSERT OR IGNORE INTO schedules VALUES (?, ?)').run(schedule.result_id, payload);
  const saved = db.prepare('SELECT payload FROM schedules WHERE id = ?').get(schedule.result_id);
  if (saved.payload !== payload) {
    throw new RequestError(409, '伺服器已有同版本課表，內容不一致。請確認匯入檔案。');
  }
  return {id: schedule.result_id};
}

function weekday(date) {
  const value = new Date(date + 'T00:00:00Z');
  if (!Number.isFinite(value.getTime()) || value.toISOString().slice(0, 10) !== date ||
      value.getUTCDay() < 1 || value.getUTCDay() > 5) {
    throw new RequestError(400, '請指定有效的週一至週五日期。');
  }
  return value.getUTCDay();
}

function getSchedule(id) {
  const row = db.prepare('SELECT payload FROM schedules WHERE id = ?').get(id);
  if (!row) throw new RequestError(404, '伺服器尚未登錄此課表版本。');
  return JSON.parse(row.payload);
}

function readDay(id, date, schedule) {
  const day = weekday(date);
  const found = db.prepare('SELECT payload FROM actual_days WHERE schedule_id = ? AND date = ?').get(id, date);
  if (found) return JSON.parse(found.payload);
  return {revision: 0, data: Object.fromEntries(Object.entries(schedule.data).map(([classId, info]) => [
    classId, {...info, grid: Object.fromEntries(Object.entries(info.grid).filter(([slot]) => slot.startsWith(day + '-')))}
  ]))};
}

function approve(id, date, choices) {
  if (!Array.isArray(choices) || !choices.length || choices.length > 7 ||
      !choices.every(draft => record(draft) && ['classId', 'slot', 'originalId', 'assignmentId', 'substituteId']
        .every(key => nonempty(draft[key])) && slotPattern.test(draft.slot))) {
    throw new RequestError(400, '請選取有效的原課節與代課教師。');
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const schedule = getSchedule(id);
    const day = readDay(id, date, schedule);
    const teachers = new Map(lessons(schedule.data).map(({lesson}) => [lesson.teacher_id, lesson.teacher]));
    const allowed = schedule.swap_rules.allowed_slots;
    const approvalTime = new Date().toISOString();

    for (const {classId, slot, originalId, assignmentId, substituteId} of choices) {
      const grid = Object.hasOwn(day.data, classId) ? day.data[classId].grid : null;
      const lesson = grid?.[slot];
      const [d, p] = slot.split('-');
      const label = classId + ' 班 星期' + dayNames[d] + '第' + p + '節';
      if (!lesson || lesson.substitution || lesson.teacher_id !== originalId ||
          String(lesson.assignment_id) !== assignmentId) {
        throw new RequestError(409, label + ' 已被異動，本次未核准。請讀取最新課表。');
      }
      const conflict = lessons(day.data).some(entry => entry.slot === slot &&
        (entry.lesson.teacher_id === substituteId || entry.lesson.substitution?.originalId === substituteId));
      if (substituteId === originalId || !teachers.has(substituteId) || conflict ||
          !allowed[substituteId]?.includes(slot)) {
        throw new RequestError(409, label + ' 的代課人選已不可排（衝堂、請假或禁排），本次未核准。');
      }
      grid[slot] = {
        ...lesson, teacher_id: substituteId, teacher: teachers.get(substituteId),
        substitution: {originalId, originalName: lesson.teacher, approvedAt: approvalTime}
      };
    }

    day.revision++;
    db.prepare(`INSERT INTO actual_days VALUES (?, ?, ?)
      ON CONFLICT(schedule_id, date) DO UPDATE SET payload = excluded.payload`)
      .run(id, date, JSON.stringify(day));
    db.exec('COMMIT');
    return day;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new RequestError(415, '請使用 JSON 格式。');
  }
  const parts = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 2_000_000) throw new RequestError(413, '上傳的課表資料過大。');
    parts.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw new RequestError(400, '無法讀取 JSON。');
  }
}

function sendJson(response, status, payload) {
  response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
  response.end(JSON.stringify(payload));
}

async function dispatch(request, response) {
  const path = new URL(request.url, 'http://localhost').pathname;
  const {method} = request;
  if (method === 'GET' && pages.has(path)) {
    const content = await readFile(new URL(pages.get(path), import.meta.url));
    response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache'});
    response.end(content);
    return;
  }
  if (!path.startsWith('/api/')) throw new RequestError(404, '找不到頁面。');
  if (!timingSafeEqual(tokenDigest, digest(request.headers.authorization || ''))) {
    throw new RequestError(401, '共用存取碼有誤或已失效。');
  }
  if (method === 'GET' && path === '/api/session') {
    sendJson(response, 200, {connected: true});
    return;
  }
  if (method === 'GET' && path === '/api/schedules') {
    const rows = db.prepare('SELECT payload FROM schedules ORDER BY rowid DESC').all();
    sendJson(response, 200, rows.map(({payload}) => {
      const {result_id, semester, generated_at} = JSON.parse(payload);
      return {id: result_id, semester, generated_at};
    }));
    return;
  }
  const schedulePath = path.match(/^\/api\/schedules\/([A-Za-z0-9-]{1,100})$/);
  if (method === 'GET' && schedulePath) {
    sendJson(response, 200, getSchedule(schedulePath[1]));
    return;
  }
  if (method === 'POST' && path === '/api/schedules') {
    sendJson(response, 200, registerSchedule(await readJson(request)));
    return;
  }
  const match = path.match(/^\/api\/schedules\/([A-Za-z0-9-]{1,100})\/days\/(\d{4}-\d{2}-\d{2})(\/approvals)?$/);
  if (match) {
    const [, id, date, approval] = match;
    if (!approval && method === 'GET') {
      sendJson(response, 200, readDay(id, date, getSchedule(id)));
      return;
    }
    if (approval && method === 'POST') {
      sendJson(response, 200, approve(id, date, await readJson(request)));
      return;
    }
  }
  throw new RequestError(404, '找不到此功能。');
}

const host = process.env.TYC_SYNC_HOST || '127.0.0.1';
const port = Number(process.env.TYC_SYNC_PORT || '8876');
createServer(async (request, response) => {
  try {
    await dispatch(request, response);
  } catch (error) {
    if (!(error instanceof RequestError)) console.error(error);
    if (!response.headersSent) sendJson(response, error.status || 500,
      error.status ? error.message : '同步服務暫時無法處理，請重新讀取課表。');
  }
}).listen(port, host, () => console.log('調代課同步測試服務 ' + host + ':' + port));
