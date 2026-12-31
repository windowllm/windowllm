// The worker verifies our unique URL and tab before sending any data.
const port = chrome.runtime.connect({ name: 'native-context' });
const timeout = setTimeout(closeContext, 10000);
let native;
port.onMessage.addListener(message => {
  if (native) return native.postMessage(message);
  if (!['org.windowllm.codex_prototype', 'org.windowllm.claude'].includes(message.host)) return;
  clearTimeout(timeout);
  try {
    native = chrome.runtime.connectNative(message.host);
  } catch (error) {
    port.postMessage({ error: error.message });
    return closeContext();
  }
  native.onMessage.addListener(value => port.postMessage(value));
  native.onDisconnect.addListener(() => {
    if (chrome.runtime.lastError) port.postMessage({ error: chrome.runtime.lastError.message });
    port.disconnect();
    closeContext();
  });
});
port.onDisconnect.addListener(() => {
  native?.disconnect();
  closeContext();
});
function closeContext() {
  if (window.frameElement) window.frameElement.remove();
  else window.close();
}
