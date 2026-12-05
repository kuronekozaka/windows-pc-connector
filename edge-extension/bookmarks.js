// ブラウザの保護されたルートや管理対象の制限は、bookmarks APIのエラーとして返す。
export async function runBookmarks(type, payload) {
  if (type === "read_bookmarks") {
    const nodes = payload.query ? await chrome.bookmarks.search(payload.query) : await chrome.bookmarks.getChildren(payload.parentId);
    const end = Math.min(payload.offset + payload.limit, nodes.length);
    return { bookmarks: nodes.slice(payload.offset, end), total: nodes.length, nextOffset: end < nodes.length ? end : null };
  }
  const { action, id, recursive, ...changes } = payload;
  if (action === "create") return { bookmark: await chrome.bookmarks.create(changes) };
  if (action === "update") {
    if (Object.keys(changes).length === 0) throw new Error("Specify title or url to update.");
    return { bookmark: await chrome.bookmarks.update(id, changes) };
  }
  if (action === "move") return { bookmark: await chrome.bookmarks.move(id, changes) };
  if (action === "remove") {
    if (recursive) await chrome.bookmarks.removeTree(id);
    else await chrome.bookmarks.remove(id);
    return { removed: id, recursive: Boolean(recursive) };
  }
  throw new Error("Unknown bookmark action.");
}
