// Only the extension worker may ask Settings to host a fresh native context.
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== 'native_frame' || sender.id !== chrome.runtime.id || sender.tab ||
      sender.url !== chrome.runtime.getURL('background.js') ||
      !message.url?.startsWith(chrome.runtime.getURL('native-context.html') + '#')) return;
  chrome.tabs.getCurrent().then(tab => {
    if (tab?.id !== message.tabId) return;
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.src = message.url;
    document.body.append(frame);
    respond(true);
  });
  return true;
});
