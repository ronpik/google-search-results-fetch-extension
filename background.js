/**
 * background.js — MV3 service worker.
 *
 * The only job here is to write JSON payloads to the user's Downloads folder
 * using chrome.downloads. The content script could in theory click a hidden
 * <a download> element, but going through chrome.downloads:
 *   - Creates a real entry in the user's Downloads list (so files are
 *     findable from chrome://downloads).
 *   - Lets Chrome pick a unique filename automatically if a clash happens.
 *
 * Service workers can't use Blob URLs reliably across browser restarts,
 * so the payload is encoded as a `data:` URL. JSON dumps are small enough
 * that this is fine (URL-encoded, base64 is not needed).
 */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'download') return; // not for us; let other listeners handle

  const dataUrl =
    'data:application/json;charset=utf-8,' + encodeURIComponent(msg.json);

  chrome.downloads.download(
    {
      url:      dataUrl,
      filename: msg.name,           // must already end in `.json` (content.js handles that)
      saveAs:   false,              // silent download into the default folder
    },
    (id) => {
      const err = chrome.runtime.lastError;
      sendResponse({ ok: !err, id, error: err?.message });
    }
  );

  // Return true so the async sendResponse above stays valid until the
  // chrome.downloads callback fires.
  return true;
});
