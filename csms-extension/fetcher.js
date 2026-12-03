// CSMS 抓取邏輯（由 background.js 載入執行）。
// 在已登入的 CSMS 分頁內，以同源 GET 呼叫清單介面；只查詢，不呼叫會改變讀取狀態的介面。
// 結果只存在 chrome.storage.session（記憶體），關閉瀏覽器即清除。

const BASE = 'https://csms.mohw.gov.tw'

// 每個項目 = CSMS 某清單頁的查詢參數（取自 CA-LIST28 / CH-LIST100 / FH-LIST2 頁面原始碼）
const QUERIES = [
  { key: 'newInit', title: '新進初評個案（未消除 new!）', kind: 'ca', timeliness: true,
    path: '/lcms/ca/filter', params: { doQuery: 'true', qlist28: 'yes', qlist28read: 'false', ca110planType: '1' } },
  { key: 'newRe', title: '新進複評個案（未消除 new!）', kind: 'ca', timeliness: true,
    path: '/lcms/ca/filter', params: { doQuery: 'true', qlist28: 'yes', qlist28read: 'false', ca110planType: '2' } },
  { key: 'planReject', title: '照顧計畫被退件', kind: 'ca', hot: true,
    path: '/lcms/ca/filter', params: { doQuery: 'true', qlist28: 'yes', planReject: 'true' } },
  { key: 'ch', title: '異動通報待讀取', kind: 'ch', hot: true,
    path: '/lcms/ch/filter100', params: { doQuery: 'true', other: 'to', isread: '0',
      iframe_tab_params: 'cascade tabid=PORTAL', nextid: 'BOARD-CA-waitRead', format: '' } },
  { key: 'fh', title: '醫師意見書尚未讀取', kind: 'fh',
    path: '/lcms/fh/filter', params: { doQuery: 'true', qlist: 'list2', fh200HintPi400aHint: 'true' } },
]

const PAGE = 100
const GAP_MS = 4000 // CSMS 查詢按鈕本身有 3 秒冷卻，這裡每次請求間隔 4 秒

// ---- 以下兩個函式注入 CSMS 分頁執行，必須自成一體 ----

// 單一清單查詢（含分頁），遇 429 等待重試
async function fetchQueryInPage(q, pageSize, gap) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  async function get(url) {
    for (let i = 0; i < 3; i++) {
      const res = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      if (res.status !== 429) return res
      await sleep(15000 * (i + 1))
    }
    throw new Error('CSMS 回應請求過多（429），請稍後再抓')
  }
  try {
    let rows = [], total = null, offset = 0
    while (true) {
      if (offset > 0) await sleep(gap)
      const url = q.path + '?' + new URLSearchParams({ ...q.params, limit: String(pageSize), offset: String(offset) })
      const res = await get(url)
      const text = await res.text()
      let json
      try { json = JSON.parse(text) } catch {
        const snippet = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
        throw new Error(`回傳不是資料（HTTP ${res.status}，可能登入逾時）：${snippet}`)
      }
      const pageRows = Array.isArray(json) ? json : (json.rows || [])
      total = Array.isArray(json) ? pageRows.length : (json.total ?? pageRows.length)
      rows = rows.concat(pageRows)
      offset += pageSize
      if (Array.isArray(json) || pageRows.length === 0 || rows.length >= total) break
    }
    return { ok: true, total, rows }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
}

// 單一個案的送退審紀錄：個案頁 edit28 取最新計畫編號 → showCa110AunitSubmitL
async function fetchPlanFlowInPage(ca100id, gap) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  async function get(url) {
    for (let i = 0; i < 3; i++) {
      const res = await fetch(url, { credentials: 'same-origin' })
      if (res.status !== 429) return res
      await sleep(15000 * (i + 1))
    }
    throw new Error('CSMS 回應請求過多（429），請稍後再試')
  }
  try {
    const page = await (await get('/lcms/ca/edit28/' + encodeURIComponent(ca100id))).text()
    const plans = [...page.matchAll(/CA100-EDIT-CA110-(\d+)'[^}]*?title:\s*'[^']*?(\d{2,3}\/\d{1,2}\/\d{1,2})'/g)]
      .map((m) => ({ id: m[1], date: m[2] }))
    if (!plans.length) return { ok: false, error: '個案頁找不到計畫' }
    const key = (p) => p.date.split('/').map((x) => x.padStart(3, '0')).join('') + p.id.padStart(15, '0')
    const latest = plans.reduce((a, b) => (key(b) > key(a) ? b : a))
    await sleep(gap)
    const html = await (await get('/lcms/ca/showCa110AunitSubmitL?ca110id=' + encodeURIComponent(latest.id) + '&_=' + Date.now())).text()
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const rows = [...doc.querySelectorAll('tr')]
      .map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent.replace(/\s+/g, ' ').trim()))
      .filter((r) => r.length >= 2)
    return { ok: true, ca110id: latest.id, planDate: latest.date, rows }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
}

// ---- 以下在 background 執行 ----

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function findCsmsTab() {
  const tabs = await chrome.tabs.query({ url: BASE + '/*' })
  if (!tabs.length) throw new Error('找不到 CSMS 分頁，請先開啟並登入 CSMS')
  return tabs[0]
}

async function exec(tabId, func, args) {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func, args })
  return r.result
}

// 送退審紀錄已有「量表核過」且之後已「A單位送審」→ 時效已定，不必重抓
function flowSettled(f) {
  if (!f || !f.ok) return false
  let passed = -1
  f.rows.forEach((r, i) => { if (/量表核過/.test(r[1] || '')) passed = i })
  return passed >= 0 && f.rows.slice(passed + 1).some((r) => /A單位送審/.test(r[1] || ''))
}

async function setStatus(text, extra = {}) {
  await chrome.storage.session.set({ status: { text, at: Date.now(), ...extra } })
}

let running = false

async function runFetch(trigger) {
  if (running) return
  running = true
  // service worker 保活：長時間等待時定期呼叫 API
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), 20000)
  try {
    const tab = await findCsmsTab()
    const data = {}
    for (let i = 0; i < QUERIES.length; i++) {
      const q = QUERIES[i]
      if (i > 0) await sleep(GAP_MS)
      await setStatus(`抓取中（${i + 1}/${QUERIES.length}）：${q.title}`, { running: true })
      data[q.key] = await exec(tab.id, fetchQueryInPage, [{ path: q.path, params: q.params }, PAGE, GAP_MS])
    }
    // 新進個案的送退審紀錄；本次瀏覽器開啟期間已確定時效的個案沿用，不重抓
    const prev = (await chrome.storage.session.get('result')).result
    const prevFlows = (prev && prev.flows) || {}
    const flows = {}
    const ids = [...new Set(QUERIES.filter((q) => q.timeliness)
      .flatMap((q) => (data[q.key] && data[q.key].ok ? data[q.key].rows : [])).map((r) => r.id))]
    const todo = ids.filter((id) => !flowSettled(prevFlows[id]))
    ids.forEach((id) => { if (flowSettled(prevFlows[id])) flows[id] = prevFlows[id] })
    for (let i = 0; i < todo.length; i++) {
      await sleep(GAP_MS)
      await setStatus(`抓取送退審紀錄（${i + 1}/${todo.length}）`, { running: true })
      flows[todo[i]] = await exec(tab.id, fetchPlanFlowInPage, [todo[i], GAP_MS])
    }
    await chrome.storage.session.set({ result: { data, flows, at: Date.now(), trigger } })
    const hot = QUERIES.filter((q) => q.hot).reduce((n, q) => n + (data[q.key] && data[q.key].ok ? data[q.key].total : 0), 0)
    const errs = QUERIES.some((q) => !(data[q.key] && data[q.key].ok))
    chrome.action.setBadgeText({ text: errs ? '!' : hot ? String(hot) : '' })
    chrome.action.setBadgeBackgroundColor({ color: errs ? '#888' : '#d33' })
    await setStatus(`${trigger}完成`, { running: false, ok: true })
  } catch (e) {
    chrome.action.setBadgeText({ text: '!' })
    chrome.action.setBadgeBackgroundColor({ color: '#888' })
    await setStatus(`${trigger}未完成：${e.message}`, { running: false, ok: false })
  } finally {
    clearInterval(keepAlive)
    running = false
  }
}

// 手動查看單一個案的送退審紀錄
async function fetchOneFlow(ca100id) {
  const tab = await findCsmsTab()
  return exec(tab.id, fetchPlanFlowInPage, [ca100id, GAP_MS])
}
