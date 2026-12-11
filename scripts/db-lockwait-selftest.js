'use strict';
/**
 * 数据库锁等待采集自测
 *
 * 守五件事：
 *   1) 口径不回退 —— SQL 里不许出现 dm_exec_connections / client_net_address / connect_time
 *      （连接数、连接存活时长冒充锁等待是本次要修的根因），也不许用 waittype 魔法数字
 *      把 latch / IO 等非锁等待混进「锁等待」指标。
 *   2) 只认真锁 —— blocking_session_id > 0（负值不是会话）+ wait_type LIKE 'LCK_M_%' / enq%。
 *   3) 解析不产出 NaN / 负数；空行、NULL、缺列都不能炸。
 *   4) 报告里「未采集」必须显示未采集，不能被兜底成「正常」。
 *   5) 老数据（没有 lock_source / lock_blockers / lock_wait_stats）渲染不能崩。
 *
 * 不连真库：tedious / oracledb 用 stub 顶掉，只校验口径常量、纯函数与报告渲染。
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');

// ---- 顶掉数据库驱动（自测不连真库） ----
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'tedious') return { Connection: function () {}, Request: function () {} };
  if (request === 'oracledb') return { OUT_FORMAT_OBJECT: 4002, getConnection: function () {} };
  return origLoad.apply(this, arguments);
};
const dbLib = require('../src/inspection/lib/database.js');
const { renderReport, evaluateResult } = require('../src/inspection/lib/report.js');
Module._load = origLoad;

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) pass++;
  else { fail++; console.error('  x ' + msg); }
}
function section(t) { console.log('\n' + t); }

const S = dbLib.SQL;
const { pickLockAgg, pickBlockerRow, pickWaitStats } = dbLib;

// ---------------------------------------------------------------
section('A. SQL 口径不回退');
// ---------------------------------------------------------------
const allSql = Object.keys(S).map((k) => S[k]).join('\n');
ok(!/dm_exec_connections/i.test(allSql), '任何 SQL 都不许查 dm_exec_connections（连接数不是锁等待）');
ok(!/client_net_address/i.test(allSql), '任何 SQL 都不许用 client_net_address');
ok(!/connect_time/i.test(allSql), '任何 SQL 都不许用 connect_time（连接存活时长不是等待时长）');
ok(!/DATEDIFF\s*\(\s*ms/i.test(allSql), '任何 SQL 都不许用 DATEDIFF(ms, ...) 冒充等待时长');
// 2026-12-11 实测踩坑：dm_exec_requests.wait_time 是「请求自启动以来跨所有等待类型累加」，
// 长事务会堆到 25313357708 ms（≈293 天）这种数，读起来像锁等了九个月。
ok(!/MAX\s*\(\s*wait_time\s*\)/i.test(allSql), '不许用 MAX(wait_time)：那是请求累计等待，不是本次锁等待时长');
ok(/dm_os_waiting_tasks/.test(S.MSSQL_LOCK_SQL), 'SQL Server 侧必须走 sys.dm_os_waiting_tasks');
ok(/MAX\s*\(\s*wait_duration_ms\s*\)/i.test(S.MSSQL_LOCK_SQL), '等待时长必须取 wait_duration_ms（本次真实等待）');
ok(/COUNT\s*\(\s*DISTINCT\s+session_id\s*\)/i.test(S.MSSQL_LOCK_SQL), '必须 COUNT(DISTINCT session_id)：并行查询一个会话占多个 task');

ok(/blocking_session_id\s*>\s*0/.test(S.MSSQL_LOCK_SQL), '阻塞会话必须用 > 0（负值不是会话）');
ok(!/<>\s*0/.test(S.MSSQL_LOCK_SQL), '不许用 <> 0：会把 -2/-3/-4/-5 也算成会话');
ok(/LCK_M_%/.test(S.MSSQL_LOCK_SQL), '必须限定 wait_type LIKE LCK_M_%，只留锁等待');
ok(/ISNULL\s*\(\s*MAX\s*\(\s*wait_duration_ms\s*\)/i.test(S.MSSQL_LOCK_SQL), 'MAX 无行时返回 NULL，必须 ISNULL 兜底');

ok(/sysprocesses/.test(S.MSSQL_LOCK_SQL_2000), '2000 降级走 sysprocesses');
ok(/blocked\s*>\s*0/.test(S.MSSQL_LOCK_SQL_2000), '2000 降级只认 blocked > 0');
ok(!/0x0200|0x0400|0x0800/i.test(S.MSSQL_LOCK_SQL_2000), '不许用 waittype 魔法数字（0x0200/0x0400/0x0800 是非锁等待）');
ok(!/\bOR\b/i.test(S.MSSQL_LOCK_SQL_2000), '2000 降级口径不许用 OR 把非阻塞等待混进来');

ok(/TOP\s+5/.test(S.MSSQL_BLOCKER_SQL), '阻塞源头取 TOP 5');
ok(/ORDER BY\s+w\.wait_duration_ms\s+DESC/i.test(S.MSSQL_BLOCKER_SQL), '阻塞源头按本次等待时长倒序');
ok(/blocking_session_id\s*>\s*0/.test(S.MSSQL_BLOCKER_SQL), '阻塞源头同样只认真会话');
ok(/LCK_M_%/.test(S.MSSQL_BLOCKER_SQL), '阻塞源头同样只取锁等待');
// 现场实测：open_transaction_count / most_recent_sql_handle 是 SQL Server 2008 才有的列，
// 2005 上查这两列直接报「列名无效」，整条 blocker 查询失败。
ok(!/open_transaction_count/i.test(allSql), '不许用 open_transaction_count（SQL 2008+ 才有，2005 会报列名无效）');
ok(!/most_recent_sql_handle/i.test(allSql), '不许用 most_recent_sql_handle（SQL 2008+ 才有）');

ok(/dm_os_wait_stats/.test(S.MSSQL_WAITSTAT_SQL), '累积计数走 dm_os_wait_stats（快照会漏采，累计不会）');
ok(/LCK_M_%/.test(S.MSSQL_WAITSTAT_SQL), '累积计数同样只统计锁等待');

ok(!/WAIT_CLASS/i.test(S.ORA_LOCK_SQL), 'Oracle 不许整类算 WAIT_CLASS（里面混着非锁等待）');
ok(/EVENT LIKE 'enq%'/.test(S.ORA_LOCK_SQL), 'Oracle 用 enq% 认锁等待');
ok(/BLOCKING_SESSION IS NOT NULL/.test(S.ORA_LOCK_SQL), 'Oracle 认被阻塞会话');
ok(/ROWNUM\s*<=\s*5/.test(S.ORA_BLOCKER_SQL), 'Oracle 阻塞源头限 5 行');
ok(/\*\s*10/.test(S.ORA_WAITSTAT_SQL), 'Oracle TIME_WAITED 是厘秒，必须 x10 换毫秒');

// ---------------------------------------------------------------
section('B. 行解析不产出 NaN / 负数');
// ---------------------------------------------------------------
ok(pickLockAgg(null, 'waiters', 'max_wait') === null, 'null 行返回 null（调用方据此保持未采集）');
ok(pickLockAgg(undefined, 'waiters', 'max_wait') === null, 'undefined 行返回 null');

let a = pickLockAgg({ waiters: 3, max_wait: 12500 }, 'waiters', 'max_wait');
ok(a.waiters === 3 && a.max_wait_ms === 12500, '正常行原样取值');

a = pickLockAgg({ waiters: 0, max_wait: null }, 'waiters', 'max_wait');
ok(a.waiters === 0 && a.max_wait_ms === 0, 'MAX 返回 NULL 时归 0，不报错');

a = pickLockAgg({ waiters: 'abc', max_wait: 'x' }, 'waiters', 'max_wait');
ok(a.waiters === 0 && a.max_wait_ms === 0, '非数字归 0');
ok(!Number.isNaN(a.max_wait_ms), '不产出 NaN');

a = pickLockAgg({ waiters: -5, max_wait: -100 }, 'waiters', 'max_wait');
ok(a.waiters === 0 && a.max_wait_ms === 0, '负数钳到 0');

a = pickLockAgg({}, 'waiters', 'max_wait');
ok(a.waiters === 0 && a.max_wait_ms === 0, '缺列归 0');

a = pickLockAgg({ WAITERS: 2, MAX_WAIT: 7 }, 'WAITERS', 'MAX_WAIT', 1000);
ok(a.max_wait_ms === 7000, 'Oracle 秒转毫秒（scale 1000）');

ok(pickBlockerRow(null) === null, '阻塞源头 null 行返回 null');
const b = pickBlockerRow({
  victim_spid: 55, blocker_spid: 61, wait_type: 'LCK_M_S', wait_time: 30000,
  wait_resource: 'KEY: 5:72057594043039744', victim_login: 'his', victim_host: 'APP01',
  victim_program: 'his.exe', blocker_login: 'sa', blocker_host: 'DBA01', blocker_program: 'ssms.exe'
});
ok(b.blocker_spid === 61 && b.victim_spid === 55, '阻塞/被阻塞 spid 正确');
ok(b.wait_ms === 30000, '等待时长正确');
const b2 = pickBlockerRow({ blocker_spid: 61 });
ok(b2.wait_type === '' && b2.victim_login === '' && b2.wait_ms === 0, '缺列兜底成空串 / 0');
ok(b2.victim_spid === null, '缺列的 spid 是 null 而不是 NaN');
ok(pickBlockerRow({ blocker_spid: null, wait_time: null }).blocker_spid === null, 'NULL spid 保持 null');

ok(pickWaitStats(null, 'tasks', 'wait_ms', 'max_ms') === null, '累计 null 行返回 null');
const w = pickWaitStats({ tasks: 120, wait_ms: 45000, max_ms: 8000 }, 'tasks', 'wait_ms', 'max_ms');
ok(w.tasks === 120 && w.wait_ms === 45000 && w.max_ms === 8000, '累计值正确');
ok(typeof w.at === 'number' && w.at > 0, '带采样时间戳（趋势层差分要用）');
ok(pickWaitStats({ tasks: null, wait_ms: null }, 'tasks', 'wait_ms', 'max_ms') === null, '全 NULL 返回 null（未采集）');
ok(pickWaitStats({ TASKS: 7, WAIT_MS: 900 }, 'TASKS', 'WAIT_MS', null).max_ms === null, '无 max 列时 max_ms 为 null');

// ---------------------------------------------------------------
section('C. 报告渲染');
// ---------------------------------------------------------------
// 阈值抄自 inspect.js DEFAULT_THRESHOLDS（A 节另有一条断言守它没被顺手改掉）
const TH = {
  cpu_percent_warn: 70, cpu_percent_critical: 90,
  memory_percent_warn: 80, memory_percent_critical: 95,
  disk_percent_warn: 80, disk_percent_critical: 90,
  load_per_core_warn: 1.0,
  db_conn_percent_warn: 80, db_conn_percent_critical: 90,
  db_space_percent_warn: 90, db_space_percent_critical: 95,
  db_buffer_hit_warn: 95, db_buffer_hit_critical: 90,
  db_backup_age_warn_h: 24, db_backup_age_critical_h: 72,
  db_lock_wait_warn_ms: 10000, db_lock_wait_critical_ms: 60000,
  switch_temp_warn: 55, switch_temp_critical: 70,
  log_error_warn: 20, log_error_critical: 100
};
const meta = { date: '2026-12-10 17:00', version: 'selftest', thresholds: TH };
function dbResult(db) {
  return {
    ok: true, kind: 'database', name: 'HIS', host: '10.0.0.9',
    os: 'windows', osLabel: 'Windows', connectLabel: 'TDS连接',
    db: Object.assign({ engine: 'mssql', engineLabel: 'SQL Server', databases: [] }, db),
    metrics: {}, services: [], customs: []
  };
}
// evaluateResult 的第二个参数是阈值表，漏传会在 database 分支炸 TypeError
function ev(db) { return evaluateResult(dbResult(db), TH); }
function lockRowOf(html) {
  const m = html.match(/<tr><td>锁等待会话（本次快照）<\/td><td>([\s\S]*?)<\/td><td>([\s\S]*?)<\/td><\/tr>/);
  return m ? { value: m[1], judge: m[2] } : null;
}

// C1 未采集必须显示未采集（原实现会兜底成「正常」）
let html = renderReport([ev({ lock_waiters: null, max_wait_ms: null })], meta);
let row = lockRowOf(html);
ok(row !== null, '锁等待行存在');
ok(row && row.value === '—', '未采集时数值为 —');
ok(row && row.judge.includes('未采集'), '未采集时判定显示「未采集」');
ok(row && !row.judge.includes('b-normal'), '未采集绝不能显示成「正常」');

// C2 有阻塞：口径来源 / 阻塞源头表 / 累计行 / reasons 指到人
const r2 = ev({
  lock_waiters: 4, max_wait_ms: 75000, lock_source: 'dm_exec_requests',
  lock_blockers: [{
    victim_spid: 55, blocker_spid: 61, wait_type: 'LCK_M_S', wait_ms: 75000,
    wait_resource: 'KEY: 5:1', victim_login: 'his', victim_host: 'APP01', victim_program: 'his.exe',
    blocker_login: 'sa', blocker_host: 'DBA01', blocker_program: 'ssms.exe'
  }],
  lock_wait_stats: { tasks: 120, wait_ms: 4500000, max_ms: 75000, at: Date.now() }
});
html = renderReport([r2], meta);
ok(r2.status === 'critical', '最长等待 75s 超过严重线 60s 判 critical');
ok(html.includes('阻塞源头'), '报告出现阻塞源头表');
ok(html.includes('DBA01') && html.includes('ssms.exe'), '阻塞源头表带出主机与程序');
ok(html.includes('口径 DMV 实时（2005+）'), '锁等待行标注口径来源');
ok(html.includes('实例启动以来累计'), '报告出现累计行');
ok(r2.reasons.some((x) => x.text.includes('阻塞源头会话 61')), 'reasons 指到阻塞源头会话');
ok(r2.reasons.every((x) => typeof x.text === 'string'), 'reasons 元素是字符串（拼接不会出 [object Object]）');

// C3 快照为 0 但有累计：必须提示漏采
html = renderReport([ev({
  lock_waiters: 0, max_wait_ms: 0, lock_source: 'dm_exec_requests',
  lock_wait_stats: { tasks: 12, wait_ms: 30000, max_ms: 5000, at: Date.now() }
})], meta);
ok(html.includes('瞬时快照'), '快照为 0 时给出漏采提示');
ok(html.includes('脉冲式阻塞可能漏采'), '漏采提示文案到位');

// C4 老数据回归：没有新字段也不能崩
let threw = false;
try {
  html = renderReport([ev({ lock_waiters: 2, max_wait_ms: 12000 })], meta);
} catch (e) { threw = true; console.error(e); }
ok(!threw, '老数据（无 lock_source / lock_blockers / lock_wait_stats）渲染不崩');
ok(html.includes('2 个（最长 12000 ms）'), '老数据仍按旧口径渲染数值');

// C5 阈值没被顺手改掉
const inspectSrc = fs.readFileSync(path.join(__dirname, '../src/inspection/inspect.js'), 'utf8');
ok(/db_lock_wait_warn_ms:\s*10000/.test(inspectSrc), '警告阈值仍是 10000 ms');
ok(/db_lock_wait_critical_ms:\s*60000/.test(inspectSrc), '严重阈值仍是 60000 ms');

console.log('\n' + (fail === 0 ? 'PASS' : 'FAIL') + '  通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail === 0 ? 0 : 1);
