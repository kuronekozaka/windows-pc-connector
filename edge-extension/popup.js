const server = document.getElementById("server");
const auth = document.getElementById("auth");
const endpoint = document.getElementById("endpoint");
const error = document.getElementById("error");

chrome.runtime.sendMessage({ type: "get_status" }, (status) => {
  if (chrome.runtime.lastError) {
    showBad(chrome.runtime.lastError.message);
    return;
  }

  server.textContent = status?.connected ? "Connected" : "Disconnected";
  server.className = status?.connected ? "ok" : "bad";
  auth.textContent = status?.authenticated ? "Authenticated" : "Not authenticated";
  auth.className = status?.authenticated ? "ok" : "bad";
  endpoint.textContent = status?.wsUrl || "-";
  error.textContent = status?.lastError || "";
});

function showBad(message) {
  server.textContent = "Error";
  server.className = "bad";
  auth.textContent = "-";
  endpoint.textContent = "-";
  error.textContent = message;
}
