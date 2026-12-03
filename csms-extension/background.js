importScripts('fetcher.js')

// 每天 08:00、13:00 自動抓取（電腦睡眠中錯過的，喚醒後補跑）
const SCHEDULE = [{ name: 'am', hour: 8, label: '08:00 排程' }, { name: 'pm', hour: 13, label: '13:00 排程' }]

function nextTime(hour) {
  const d = new Date()
  d.setHours(hour, 0, 0, 0)
  if (d <= new Date()) d.setDate(d.getDate() + 1)
  return d.getTime()
}

async function ensureAlarms() {
  for (const s of SCHEDULE) {
    const a = await chrome.alarms.get(s.name)
    if (!a) chrome.alarms.create(s.name, { when: nextTime(s.hour), periodInMinutes: 1440 })
  }
}

chrome.runtime.onInstalled.addListener(ensureAlarms)
chrome.runtime.onStartup.addListener(ensureAlarms)

chrome.alarms.onAlarm.addListener((alarm) => {
  const s = SCHEDULE.find((x) => x.name === alarm.name)
  if (s) runFetch(s.label)
})

// 點擴充功能圖示 → 開啟整理頁
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') })
})

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'run') { runFetch('手動抓取'); sendResponse({ ok: true }); return }
  if (msg.type === 'flow') {
    fetchOneFlow(msg.id).then(sendResponse, (e) => sendResponse({ ok: false, error: e.message }))
    return true
  }
  if (msg.type === 'clear') {
    chrome.storage.session.clear().then(() => { chrome.action.setBadgeText({ text: '' }); sendResponse({ ok: true }) })
    return true
  }
})
