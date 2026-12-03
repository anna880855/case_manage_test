// CSMS 每日待辦：在已登入的 CSMS 分頁內，以同源 GET 呼叫清單 JSON 介面。
// 只用查詢（GET）介面；不呼叫 readCa100ByPi400a / clearFlowRead / edit100 等會改變讀取狀態的介面。

const BASE = 'https://csms.mohw.gov.tw'

// 每個項目 = CSMS 某清單頁的查詢參數（取自 CA-LIST28 / CH-LIST100 / FH-LIST2 頁面原始碼）
const QUERIES = [
  { key: 'newInit', title: '新進初評個案（未消除 new!）', kind: 'ca', timeliness: true,
    path: '/lcms/ca/filter', params: { doQuery: 'true', qlist28: 'yes', qlist28read: 'false', ca110planType: '1' } },
  { key: 'newRe', title: '新進複評個案（未消除 new!）', kind: 'ca', timeliness: true,
    path: '/lcms/ca/filter', params: { doQuery: 'true', qlist28: 'yes', qlist28read: 'false', ca110planType: '2' } },
  { key: 'noteWait', title: '已照會未回復', kind: 'ca', hot: true,
    path: '/lcms/ca/filter', params: { doQuery: 'true', qlist28: 'yes', qd111Resp: 'true' } },
  { key: 'noteWaitCity', title: '已照會未回復（縣市自辦）', kind: 'ca', hot: true,
    path: '/lcms/ca/filter', params: { doQuery: 'true', qlist28: 'yes', qd1115Resp: 'true' } },
  { key: 'planReject', title: '照顧計畫被退件', kind: 'ca', hot: true,
    path: '/lcms/ca/filter', params: { doQuery: 'true', qlist28: 'yes', planReject: 'true' } },
  { key: 'ch', title: '異動通報待讀取', kind: 'ch', hot: true,
    // 參數完全照 CH-LIST100 頁面 data-url
    path: '/lcms/ch/filter100', params: { doQuery: 'true', other: 'to', isread: '0',
      iframe_tab_params: 'cascade tabid=PORTAL', nextid: 'BOARD-CA-waitRead', format: '' } },
  { key: 'fh', title: '醫師意見書尚未讀取', kind: 'fh',
    path: '/lcms/fh/filter', params: { doQuery: 'true', qlist: 'list2', fh200HintPi400aHint: 'true' } },
]

const PAGE = 100
const GAP_MS = 4000 // CSMS 查詢按鈕本身有 3 秒冷卻，這裡每次間隔 4 秒
let lastData = null
let lastFlows = {}

const $ = (id) => document.getElementById(id)
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

// 民國日期 "115/12/03" → Date
function rocToDate(s) {
  const m = /^(\d{2,3})\/(\d{1,2})\/(\d{1,2})/.exec(String(s || '').trim())
  if (!m) return null
  return new Date(Number(m[1]) + 1911, Number(m[2]) - 1, Number(m[3]))
}
function daysSince(roc) {
  const d = rocToDate(roc)
  if (!d) return null
  const today = new Date(); today.setHours(0, 0, 0, 0)
  return Math.round((today - d) / 86400000)
}
function fmtDate(v) {
  if (v == null || v === '') return ''
  if (typeof v === 'number') {
    const d = new Date(v)
    return `${d.getFullYear() - 1911}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`
  }
  return String(v)
}

// 這個函式會被注入到 CSMS 分頁執行（同源，自動帶登入狀態）
// CSMS 有流量限制（nginx 429），每次請求間隔 GAP 毫秒，遇 429 等待後重試
async function fetchInPage(queries, pageSize, gap) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  let first = true
  async function politeFetch(url) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!first) await sleep(gap)
      first = false
      const res = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      if (res.status !== 429) return res
      await sleep(15000 * (attempt + 1))
    }
    throw new Error('CSMS 回應請求過多（429），請過幾分鐘再抓')
  }
  const out = {}
  for (const q of queries) {
    try {
      let rows = [], total = null, offset = 0
      while (true) {
        const p = new URLSearchParams({ ...q.params, limit: String(pageSize), offset: String(offset) })
        const url = q.path + '?' + p.toString()
        const res = await politeFetch(url)
        const text = await res.text()
        let json
        try { json = JSON.parse(text) } catch {
          const snippet = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
          throw new Error(`回傳不是資料（HTTP ${res.status}）｜網址：${url}｜內容開頭：${snippet}`)
        }
        const pageRows = Array.isArray(json) ? json : (json.rows || [])
        total = Array.isArray(json) ? pageRows.length : (json.total ?? pageRows.length)
        rows = rows.concat(pageRows)
        offset += pageSize
        if (Array.isArray(json) || pageRows.length === 0 || rows.length >= total) break
      }
      out[q.key] = { ok: true, total, rows }
    } catch (e) {
      out[q.key] = { ok: false, error: String(e.message || e) }
    }
  }
  return out
}

// 送退審紀錄（計畫頁最下方按鈕，GET，僅檢視）：解析成 [時間, 動作, 人員, 單位]
async function fetchFlowInPage(ca110id) {
  const res = await fetch('/lcms/ca/showCa110AunitSubmitL?ca110id=' + encodeURIComponent(ca110id) + '&_=' + Date.now(), { credentials: 'same-origin' })
  if (res.status === 429) throw new Error('CSMS 回應請求過多（429），請稍後再試')
  const html = await res.text()
  const doc = new DOMParser().parseFromString(html, 'text/html')
  return [...doc.querySelectorAll('tr')]
    .map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent.replace(/\s+/g, ' ').trim()))
    .filter((r) => r.length >= 2)
}

// 批次抓送退審紀錄（注入 CSMS 分頁執行，需自成一體），每筆間隔 gap 毫秒
async function fetchFlowsInPage(ids, gap) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const out = {}
  for (let i = 0; i < ids.length; i++) {
    await sleep(gap)
    try {
      let res = await fetch('/lcms/ca/showCa110AunitSubmitL?ca110id=' + encodeURIComponent(ids[i]) + '&_=' + Date.now(), { credentials: 'same-origin' })
      if (res.status === 429) { await sleep(15000); res = await fetch('/lcms/ca/showCa110AunitSubmitL?ca110id=' + encodeURIComponent(ids[i]) + '&_=' + Date.now(), { credentials: 'same-origin' }) }
      if (res.status === 429) { out[ids[i]] = { ok: false, error: '429 請求過多' }; continue }
      const doc = new DOMParser().parseFromString(await res.text(), 'text/html')
      out[ids[i]] = { ok: true, rows: [...doc.querySelectorAll('tr')]
        .map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent.replace(/\s+/g, ' ').trim()))
        .filter((r) => r.length >= 2) }
    } catch (e) {
      out[ids[i]] = { ok: false, error: String(e.message || e) }
    }
  }
  return out
}

// 上班時間 08:00–17:00（每天 9 小時）。
// 工作日判斷：優先用人事行政總處辦公日曆（含國定假日、補班日），再扣除手動加入的停班日（如颱風假）。
// 辦公日曆來源：ruyut/TaiwanCalendar（整理自政府資料開放平臺「中華民國政府行政機關辦公日曆表」）
const CAL_URL = (y) => `https://cdn.jsdelivr.net/gh/ruyut/TaiwanCalendar/data/${y}.json`
let calendar = {}      // 'YYYYMMDD' → true(放假) / false(上班)
let extraOff = new Set() // 手動停班日 'YYYYMMDD'
const ymd = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
function isWorkday(d) {
  const k = ymd(d)
  if (extraOff.has(k)) return false
  if (k in calendar) return !calendar[k]
  const dow = d.getDay()
  return dow !== 0 && dow !== 6
}

async function loadCalendar() {
  const now = new Date()
  const years = [now.getFullYear() - 1, now.getFullYear(), now.getFullYear() + 1]
  const loaded = [], failed = []
  const cache = (await chrome.storage.local.get('calCache')).calCache || {}
  for (const y of years) {
    let data = cache[y] && Date.now() - cache[y].at < 7 * 86400000 ? cache[y].data : null
    if (!data) {
      try {
        const res = await fetch(CAL_URL(y))
        if (!res.ok) throw new Error(res.status)
        const json = await res.json()
        data = {}
        for (const r of json) {
          const k = String(r.date || r['西元日期'] || '').replace(/\D/g, '')
          const h = r.isHoliday ?? (r['是否放假'] === '2' || r['是否放假'] === 2)
          if (k.length === 8) data[k] = !!h
        }
        if (!Object.keys(data).length) throw new Error('格式不符')
        cache[y] = { at: Date.now(), data }
      } catch (e) {
        data = cache[y] ? cache[y].data : null
      }
    }
    if (data) { Object.assign(calendar, data); loaded.push(y - 1911) } else failed.push(y - 1911)
  }
  await chrome.storage.local.set({ calCache: cache })
  $('calStatus').textContent = (loaded.length ? `已載入 ${loaded.join('、')} 年辦公日曆（含國定假日、補班）` : '') +
    (failed.length ? `；${failed.join('、')} 年未載入，該年只扣週末` : '')
}

function parseExtraOff(text) {
  const set = new Set()
  for (const line of text.split(/[\n,，、\s]+/)) {
    const m = /^(\d{2,4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})$/.exec(line.trim())
    if (!m) continue
    let y = +m[1]; if (y < 1911) y += 1911
    set.add(`${y}${String(+m[2]).padStart(2, '0')}${String(+m[3]).padStart(2, '0')}`)
  }
  return set
}
const WORK_START = 8, WORK_END = 17, WORK_HOURS_PER_DAY = WORK_END - WORK_START

// a→b 之間落在上班時間內的毫秒數
function businessMs(a, b) {
  if (b <= a) return 0
  let total = 0
  const d = new Date(a); d.setHours(0, 0, 0, 0)
  while (d < b) {
    if (isWorkday(d)) {
      const s = new Date(d); s.setHours(WORK_START, 0, 0, 0)
      const e = new Date(d); e.setHours(WORK_END, 0, 0, 0)
      const from = Math.max(s, a), to = Math.min(e, b)
      if (to > from) total += to - from
    }
    d.setDate(d.getDate() + 1)
  }
  return total
}

// 從 start 起加上 ms 的上班時間，回傳到期時刻
function addBusinessMs(start, ms) {
  let left = ms
  const d = new Date(start)
  while (true) {
    const s = new Date(d); s.setHours(WORK_START, 0, 0, 0)
    const e = new Date(d); e.setHours(WORK_END, 0, 0, 0)
    if (isWorkday(d) && d < e) {
      const from = d < s ? s : d
      const avail = e - from
      if (left <= avail) return new Date(from.getTime() + left)
      left -= avail
    }
    d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0)
  }
}

// 時效：量表核過（最後一次）起算 days 個工作天（每天 9 小時上班時間）內須 A單位送審
function calcTimeliness(rows, days) {
  let passedIdx = -1
  rows.forEach((r, i) => { if (/量表核過/.test(r[1] || '')) passedIdx = i })
  if (passedIdx < 0) return { text: '無量表核過紀錄', overdue: false }
  const passedAt = rocDateTime(rows[passedIdx][0])
  if (!passedAt) return { text: '時間無法判讀', overdue: false }
  const deadline = addBusinessMs(passedAt, days * WORK_HOURS_PER_DAY * 3600000)
  const submitRow = rows.slice(passedIdx + 1).find((r) => /A單位送審/.test(r[1] || ''))
  const fmt = (d) => `${d.getFullYear() - 1911}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const hrs = (ms) => (ms / 3600000).toFixed(1)
  if (submitRow) {
    const at = rocDateTime(submitRow[0])
    if (!at) return { passed: fmt(passedAt), text: '已送審（時間無法判讀）', overdue: false }
    const late = at > deadline
    return { passed: fmt(passedAt), text: `已送審，費時 ${hrs(businessMs(passedAt, at))} 上班小時，期限 ${fmt(deadline)}${late ? '（逾期）' : ''}`, overdue: late }
  }
  const now = new Date()
  return now <= deadline
    ? { passed: fmt(passedAt), text: `未送審，期限 ${fmt(deadline)}，剩 ${hrs(businessMs(now, deadline))} 上班小時`, overdue: false, soon: businessMs(now, deadline) < WORK_HOURS_PER_DAY * 3600000 }
    : { passed: fmt(passedAt), text: `未送審，期限 ${fmt(deadline)}，已逾期 ${hrs(businessMs(deadline, now))} 上班小時`, overdue: true }
}

// 診斷：讀一位個案的個案頁 HTML，只回傳網址路徑與含 110 的識別字名稱（不含個資）
async function diagnoseCasePage(ca100id) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  let res
  for (let i = 0; i < 4; i++) {
    res = await fetch('/lcms/ca/edit28/' + encodeURIComponent(ca100id), { credentials: 'same-origin' })
    if (res.status !== 429) break
    await sleep(20000 * (i + 1)) // 遇限流等 20、40、60 秒再試
  }
  const html = await res.text()
  const paths = [...new Set((html.match(/\/lcms\/[A-Za-z0-9_\/]+/g) || []).map((p) => p.replace(/\/\d+/g, '/#')))]
  const idents = [...new Set(html.match(/[A-Za-z_]*110[A-Za-z_]*/g) || [])]
  // 計畫清單相關程式碼片段（數字改 #，中文改 ○，避免個資）
  const mask = (t) => t.replace(/\d{4,}/g, '#').replace(/[\u4e00-\u9fff]/g, '○').replace(/\s+/g, ' ').trim()
  const grab = (re, n) => [...html.matchAll(re)].slice(0, n).map((m) => mask(m[0]))
  const ctx = [
    ...grab(/function refreshCa110List[\s\S]{0,700}/g, 1),
    ...grab(/.{0,120}showCa110\/.{0,120}/g, 3),
    ...grab(/.{0,120}ca110List(?!Max|Div).{0,120}/g, 5),
    ...grab(/.{0,80}showCa110\(.{0,80}/g, 3),
  ]
  const snippet = res.status === 200 ? '' : html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)
  return { status: res.status, length: html.length, paths, idents, ctx, snippet, url: res.url.replace(/\d{4,}/g, '#') }
}

// 清單資料中找計畫編號欄位（欄位名稱未確認，先找含 ca110 且結尾為 id 的欄位）
function findCa110Id(row) {
  const key = Object.keys(row).find((k) => /ca110/i.test(k) && /id$/i.test(k))
  return key ? row[key] : null
}

// 民國日期時間 "115/12/02 17:38:47" → Date
function rocDateTime(s) {
  const m = /(\d{2,3})\/(\d{1,2})\/(\d{1,2})\s*(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(s || '')
  if (!m) return null
  return new Date(+m[1] + 1911, +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0))
}

function renderFlow(rows) {
  if (!rows.length) return '無紀錄'
  const t = `<table><tr><th>時間</th><th>執行動作</th><th>操作人員</th><th>操作單位</th></tr>${
    rows.map((r) => `<tr>${r.slice(0, 4).map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</table>`
  // 量表核過 → A單位送審 的經過時間（取最後一次）
  const passed = [...rows].reverse().find((r) => /量表核過/.test(r[1] || ''))
  const submit = [...rows].reverse().find((r) => /A單位送審/.test(r[1] || ''))
  let span = ''
  if (passed && submit) {
    const d1 = rocDateTime(passed[0]), d2 = rocDateTime(submit[0])
    if (d1 && d2 && d2 >= d1) {
      const h = (d2 - d1) / 3600000
      span = `<div>量表核過 → A單位送審：${h < 24 ? h.toFixed(1) + ' 小時' : (h / 24).toFixed(1) + ' 天'}</div>`
    }
  } else if (passed && !submit) {
    const d1 = rocDateTime(passed[0])
    if (d1) span = `<div>量表核過至今尚未送審：${((Date.now() - d1) / 86400000).toFixed(1)} 天</div>`
  }
  return span + t
}

async function findCsmsTab() {
  const tabs = await chrome.tabs.query({ url: BASE + '/*' })
  if (!tabs.length) throw new Error('找不到 CSMS 分頁，請先開啟並登入 https://csms.mohw.gov.tw')
  return tabs[0]
}

async function runInCsms(func, args) {
  const tab = await findCsmsTab()
  const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args })
  return r.result
}

async function refresh() {
  $('status').textContent = `抓取中…（為避免 CSMS 限流，每項間隔 ${GAP_MS / 1000} 秒，約需 ${QUERIES.length * GAP_MS / 1000} 秒）`
  $('refresh').disabled = true
  $('status').className = 'note'
  try {
    lastData = await runInCsms(fetchInPage, [QUERIES.map(({ key, path, params }) => ({ key, path, params })), PAGE, GAP_MS])
    lastFlows = {}
    render()
    // 新進初評／複評個案：自動抓送退審紀錄計算時效
    const ids = QUERIES.filter((q) => q.timeliness)
      .flatMap((q) => (lastData[q.key]?.ok ? lastData[q.key].rows : []))
      .map(findCa110Id).filter(Boolean)
    const uniq = [...new Set(ids)]
    if (uniq.length) {
      $('status').textContent = `抓取新進個案的送退審紀錄（${uniq.length} 筆，約 ${uniq.length * GAP_MS / 1000} 秒）…`
      lastFlows = await runInCsms(fetchFlowsInPage, [uniq, GAP_MS])
      render()
    }
    $('status').textContent = '更新時間 ' + new Date().toLocaleTimeString()
  } catch (e) {
    $('status').textContent = e.message
    $('status').className = 'err'
  } finally {
    $('refresh').disabled = false
  }
}

function caseLink(row) {
  return `<a href="${BASE}/lcms/ca/edit28/${encodeURIComponent(row.id)}" target="_blank">${esc(row.name)}</a><br>${esc(row.idno)}`
}

function renderCa(q, data, planDays) {
  const head = `<tr><th>#</th><th>案號／狀態</th><th>姓名／身分證</th><th>CMS／福利身分</th><th>申請／開案</th>
    <th>評估</th><th>評估日期</th><th>核定日期</th><th>指派日期</th>${q.timeliness ? '<th>量表核過</th><th>時效</th>' : ''}<th>居住地</th><th>照專</th><th>送退審紀錄</th></tr>`
  const body = data.rows.map((r, i) => {
    const pid = findCa110Id(r)
    let tl = null
    if (q.timeliness) {
      const f = pid && lastFlows[pid]
      if (!pid) tl = { text: '清單無計畫編號' }
      else if (!f) tl = { text: '讀取中…' }
      else if (!f.ok) tl = { text: f.error }
      else tl = calcTimeliness(f.rows, Number(planDays) || 2)
    }
    const overdue = tl && tl.overdue
    return `<tr class="${overdue ? 'overdue' : tl && tl.soon ? 'soon' : ''}">
      <td>${i + 1}</td>
      <td>${esc(r.caseno)}<br>${esc(r.caseStatusCh)}</td>
      <td>${caseLink(r)}</td>
      <td>${esc(r.cmsLev)}<br>${esc(r.sptype)}</td>
      <td>${esc(r.applyDt)}<br>${esc(r.openDt)}</td>
      <td>${r.servStatus ? '✔' : '✖'}</td>
      <td>${esc(r.evalDt)}</td>
      <td>${esc(r.maxInstructDt)}</td>
      <td>${esc(r.toPi400aDt)}</td>
      ${q.timeliness ? `<td>${esc(tl.passed || '')}</td><td>${esc(tl.text)}</td>` : ''}
      <td>${esc(r.informTwnspname)}</td>
      <td>${esc(r.mainGb200)}<br>${esc(r.mainUser)}</td>
      <td>${findCa110Id(r) ? `<button data-flow="${esc(findCa110Id(r))}">查看</button><div class="flow" id="flow-${esc(findCa110Id(r))}"></div>` : '<span class="note">清單無計畫編號</span>'}</td>
    </tr>`
  }).join('')
  return `<table>${head}${body}</table>`
}

function renderCh(data) {
  const head = `<tr><th>#</th><th>通報日期</th><th>類型</th><th>主旨</th><th>通報目標</th><th>通報人</th><th>個案</th><th>狀態</th><th></th></tr>`
  const body = data.rows.map((r, i) => `<tr>
    <td>${i + 1}</td>
    <td>${esc(fmtDate(r.bullDt))}</td>
    <td>${esc(r.ptypeDesc)}</td>
    <td>${esc(r.title)}</td>
    <td>${esc(r.target)}</td>
    <td>${esc(r.to2)}-${esc(r.bullName)}</td>
    <td>${esc(r.ca100Name)}<br>${esc(r.ca100Idno)}</td>
    <td>${esc(r.isreadCh)}</td>
    <td><a href="${BASE}/lcms/ch/edit100/${encodeURIComponent(r.id)}" target="_blank" title="開啟後 CSMS 可能標記為已讀">開啟讀取</a></td>
  </tr>`).join('')
  return `<table>${head}${body}</table>`
}

function renderFh(data) {
  const head = `<tr><th>#</th><th>案號</th><th>姓名／身分證</th><th>CMS</th><th>居家醫師院所</th><th>派案日期</th><th>醫師</th><th>個管師</th><th>意見書數(當年度)</th></tr>`
  const body = data.rows.map((r, i) => `<tr>
    <td>${i + 1}</td>
    <td>${esc(r.caseno)}<br>${esc(r.caseStatusCh)}</td>
    <td><a href="${BASE}/lcms/fh/editCaseDetail/${encodeURIComponent(r.id)}" target="_blank">${esc(r.name)}</a><br>${esc(r.idno)}</td>
    <td>${esc(r.cmsLev)}</td>
    <td>${esc(r.orgName)}</td>
    <td>${esc(r.toPi400FhDt)}</td>
    <td>${esc(r.doctorName)}</td>
    <td>${esc(r.nursingName)}</td>
    <td>${esc(r.fh200cnt)}</td>
  </tr>`).join('')
  return `<table>${head}${body}</table>`
}

function render() {
  if (!lastData) return
  const planDays = $('planDays').value
  $('summary').innerHTML = QUERIES.map((q) => {
    const d = lastData[q.key]
    const n = d && d.ok ? d.total : '錯誤'
    const hot = q.hot && d && d.ok && d.total > 0
    return `<div class="card ${hot ? 'hot' : ''}" data-jump="${q.key}"><b>${esc(n)}</b>${esc(q.title)}</div>`
  }).join('')
  $('content').innerHTML = QUERIES.map((q) => {
    const d = lastData[q.key]
    let inner
    if (!d || !d.ok) inner = `<div class="err">${esc(d ? d.error : '無資料')}</div>`
    else if (!d.rows.length) inner = '<div class="note">無</div>'
    else if (q.kind === 'ca') inner = renderCa(q, d, planDays)
    else if (q.kind === 'ch') inner = renderCh(d)
    else inner = renderFh(d)
    return `<section id="sec-${q.key}"><h2>${esc(q.title)}（${d && d.ok ? d.total : '-'}）</h2>${inner}</section>`
  }).join('')
}

document.addEventListener('click', async (e) => {
  const jump = e.target.closest('[data-jump]')
  if (jump) { $('sec-' + jump.dataset.jump)?.scrollIntoView({ behavior: 'smooth' }); return }
  const btn = e.target.closest('[data-flow]')
  if (btn) {
    const id = btn.dataset.flow
    const box = $('flow-' + id)
    box.textContent = '讀取中…'
    try {
      const rows = await runInCsms(fetchFlowInPage, [id])
      box.innerHTML = renderFlow(rows)
    } catch (err) {
      box.textContent = err.message
    }
  }
})

$('refresh').addEventListener('click', refresh)
$('diagCase').addEventListener('click', async () => {
  const row = lastData && QUERIES.filter((q) => q.kind === 'ca').map((q) => lastData[q.key]).find((d) => d && d.ok && d.rows.length)?.rows[0]
  if (!row) { $('keys').textContent = '請先抓取，且至少一份個案清單有資料'; return }
  $('keys').textContent = '讀取個案頁中…（若遇 CSMS 限流會自動等待重試，最久約 2 分鐘）'
  try {
    const r = await runInCsms(diagnoseCasePage, [row.id])
    $('keys').textContent = `HTTP ${r.status}，長度 ${r.length}\n網址：${r.url}\n回傳內容：${r.snippet}\n【網址路徑】\n${r.paths.join('\n')}\n【含110識別字】\n${r.idents.join(', ')}\n【ca110id 上下文】\n${r.ctx.join('\n')}`
  } catch (e) { $('keys').textContent = e.message }
})
$('showKeys').addEventListener('click', () => {
  if (!lastData) { $('keys').textContent = '請先抓取'; return }
  $('keys').textContent = QUERIES.map((q) => {
    const d = lastData[q.key]
    const row = d && d.ok && d.rows[0]
    return q.title + '：' + (row ? Object.keys(row).join(', ') : '（無資料）')
  }).join('\n')
})
chrome.storage.local.get(['planDays', 'extraOff']).then(({ planDays, extraOff: eo }) => {
  $('planDays').value = planDays || 2
  $('extraOff').value = eo || ''
  extraOff = parseExtraOff(eo || '')
})
loadCalendar().then(render)
$('extraOff').addEventListener('change', () => {
  chrome.storage.local.set({ extraOff: $('extraOff').value })
  extraOff = parseExtraOff($('extraOff').value)
  render()
})
$('planDays').addEventListener('change', () => { chrome.storage.local.set({ planDays: $('planDays').value }); render() })
