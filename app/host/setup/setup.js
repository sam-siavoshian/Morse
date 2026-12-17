// The first-run window: asks the host how the Node.js download is going
// (setup_state) and shows it; Try again asks for another go (setup_retry).
(() => {
  "use strict";
  const tauri = window.__TAURI_INTERNALS__;
  if (!tauri || typeof tauri.invoke !== "function") return;
  const $ = (id) => document.getElementById(id);
  const status = $("status"), detail = $("detail"), fill = $("fill"), retry = $("retry");
  const bar = fill.parentElement;
  const mb = (n) => (n / 1048576).toFixed(1);

  function show(s) {
    document.body.classList.toggle("failed", s.state === "failed");
    retry.hidden = s.state !== "failed";
    if (s.state === "failed") {
      status.textContent = s.message || "The download didn't finish. Try again.";
      detail.textContent = "";
      bar.removeAttribute("data-busy");
      return;
    }
    status.textContent = "Downloading Node.js, which Morse runs on. This happens once.";
    if (s.state === "downloading" && s.total > 0) {
      const pct = Math.min(100, Math.round((s.done / s.total) * 100));
      bar.removeAttribute("data-busy");
      fill.style.width = pct + "%";
      bar.setAttribute("aria-valuenow", String(pct));
      detail.textContent = `${mb(s.done)} of ${mb(s.total)} MB`;
    } else if (s.state === "unpacking" || s.state === "done") {
      bar.removeAttribute("data-busy");
      fill.style.width = "100%";
      detail.textContent = "Setting it up…";
    } else {
      bar.setAttribute("data-busy", "");
      detail.textContent = "";
    }
  }

  async function poll() {
    try { show(await tauri.invoke("setup_state")); } catch {}
    setTimeout(poll, 250);
  }
  retry.addEventListener("click", () => { retry.hidden = true; tauri.invoke("setup_retry").catch(() => {}); });
  poll();
})();
