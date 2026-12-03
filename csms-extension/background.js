// 點擴充功能圖示 → 開啟整理頁
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') })
})
